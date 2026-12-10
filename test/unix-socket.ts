import process from 'node:process';
import {Buffer} from 'node:buffer';
import http, {type IncomingMessage, type ServerResponse} from 'node:http';
import http2 from 'node:http2';
import {join} from 'node:path';
import {format, promisify} from 'node:util';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import getStream from 'get-stream';
import pem from 'pem';
import {temporaryDirectory} from 'tempy';
import baseGot, {Options, RequestError} from '../source/index.js';
import {rejects} from './helpers/rejects.js';
import {errorMatching} from './helpers/error-matching.js';
import test from './helpers/test.js';
import withServer, {withSocketServer} from './helpers/with-server.js';
import type {ExtendedHttpServer} from './helpers/types.js';
import type {CreateCertificate} from './types/pem.js';

const got = baseGot.extend({enableUnixSockets: true});

const okHandler = (_request: IncomingMessage, response: ServerResponse): void => {
	response.end('ok');
};

const redirectHandler = (_request: IncomingMessage, response: ServerResponse): void => {
	response.writeHead(302, {
		location: 'foo',
	});
	response.end();
};

function socketUrl(socketPath: string, path = '/'): string {
	return format('http://unix:%s:%s', socketPath, path);
}

function attachRetryUrlResponse(server: ExtendedHttpServer, socketPath: string, path = '/target'): void {
	server.on('/', (_request, response) => {
		response.setHeader('content-type', 'application/json');
		response.end(JSON.stringify({
			retryUrl: socketUrl(socketPath, path),
		}));
	});
}

function readRetryUrl(responseBody: string): URL {
	return new URL(JSON.parse(responseBody).retryUrl);
}

function withDisabledHttpAgent(): {agent: {http: false}} {
	return {
		agent: {
			http: false,
		},
	};
}

function captureRequest(server: ExtendedHttpServer, path: string, responseBody: string): {body: () => string; contentType: () => string | undefined} {
	let requestBody = '';
	let contentType: string | undefined;

	server.on(path, (request, response) => {
		void (async () => {
			requestBody = await getStream(request);
			contentType = request.headers['content-type'];
			response.end(responseBody);
		})();
	});

	return {
		body: () => requestBody,
		contentType: () => contentType,
	};
}

if (process.platform !== 'win32') {
	test('cached Unix requests keep the HTTP target separate from the socket path', withSocketServer, async (_t, server) => {
		let requests = 0;
		server.removeAllListeners('request');
		server.on('request', (request, response) => {
			requests++;
			response.setHeader('cache-control', 'public, max-age=60');
			response.end(request.url);
		});
		const cache = new Map();
		const url = socketUrl(server.socketPath, '/resource?x=1');
		const first = await got(url, {cache, retry: {limit: 0}});
		assert.strictEqual(first.body, '/resource?x=1');
		const second = await got(url, {cache, retry: {limit: 0}});
		assert.strictEqual(second.body, '/resource?x=1');
		assert.strictEqual(second.isFromCache, true);
		assert.strictEqual(requests, 1);
	});

	test('cached Unix requests keep different socket identities separate', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			const requests = [0, 0];
			const servers = [firstServer, secondServer];
			for (const [index, server] of servers.entries()) {
				server.removeAllListeners('request');
				server.on('request', (request, response) => {
					requests[index]!++;
					response.setHeader('cache-control', 'public, max-age=60');
					response.end(`${index}:${request.url}`);
				});
			}

			const cache = new Map();
			for (const index of [0, 1, 0, 1]) {
				// A completed response must populate its own physical socket's cache entry first.
				// eslint-disable-next-line no-await-in-loop
				const response = await got(socketUrl(servers[index]!.socketPath, '/same?x=1'), {cache});
				assert.strictEqual(response.body, `${index}:/same?x=1`);
			}

			assert.deepStrictEqual(requests, [1, 1]);
		});
	});

	test('cached Unix redirects preserve encoded targets and replacement queries', withSocketServer, async (_t, server) => {
		const targets: string[] = [];
		server.removeAllListeners('request');
		server.on('request', (request, response) => {
			targets.push(request.url!);
			response.setHeader('cache-control', 'public, max-age=60');
			if (request.url === '/start?old=1') {
				response.writeHead(302, {location: 'files/a%2Fb?x=1&x=2'});
				response.end();
				return;
			}

			response.end(request.url);
		});
		const cache = new Map();
		const url = socketUrl(server.socketPath, '/start?old=1');
		const first = await got(url, {cache});
		assert.strictEqual(first.body, '/files/a%2Fb?x=1&x=2');
		const second = await got(url, {cache});
		assert.strictEqual(second.body, first.body);
		assert.strictEqual(second.isFromCache, true);
		assert.deepStrictEqual(targets, ['/start?old=1', '/files/a%2Fb?x=1&x=2']);
	});

	test('cached Unix revalidation restores the target and retains conditional headers', withSocketServer, async (_t, server) => {
		const requests: Array<{target: string | undefined; etag: string | undefined}> = [];
		server.removeAllListeners('request');
		server.on('request', (request, response) => {
			requests.push({target: request.url, etag: request.headers['if-none-match']});
			response.setHeader('cache-control', 'public, max-age=0');
			response.setHeader('etag', '"version-1"');
			if (request.headers['if-none-match']) {
				response.writeHead(304);
				response.end();
				return;
			}

			response.end('cached body');
		});
		const cache = new Map();
		const url = socketUrl(server.socketPath, '/revalidate?x=%2F');
		await got(url, {cache});
		const response = await got(url, {cache});
		assert.strictEqual(response.body, 'cached body');
		assert.strictEqual(response.isFromCache, true);
		assert.deepStrictEqual(requests, [
			{target: '/revalidate?x=%2F', etag: undefined},
			{target: '/revalidate?x=%2F', etag: '"version-1"'},
		]);
	});

	test('cached HTTP/2 Unix requests preserve the target and reuse the cached response', async t => {
		const certificate = await promisify(pem.createCertificate as CreateCertificate)({days: 1, selfSigned: true});
		const server = http2.createSecureServer({key: certificate.serviceKey, cert: certificate.certificate});
		const sessions = new Set<http2.ServerHttp2Session>();
		let requests = 0;
		server.on('session', session => {
			sessions.add(session);
		});
		server.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
			requests++;
			stream.respond({':status': 200, 'cache-control': 'public, max-age=60'});
			stream.end(headers[':path']);
		});
		t.after(async () => {
			for (const session of sessions) {
				session.destroy();
			}

			await new Promise<void>((resolve, reject) => {
				server.close(error => {
					if (error) {
						reject(error);
						return;
					}

					resolve();
				});
			});
		});
		const socketPath = join(temporaryDirectory(), 'cache socket');
		server.listen(socketPath);
		await once(server, 'listening');
		const cache = new Map();
		const options = {
			enableUnixSockets: true, http2: true, cache, retry: {limit: 0}, https: {rejectUnauthorized: false},
		};
		const url = `https://unix${socketPath}:/files/a%2Fb?x=%2F`;
		const first = await got(url, options);
		assert.strictEqual(first.body, '/files/a%2Fb?x=%2F');
		assert.strictEqual(first.httpVersion, '2.0');
		const second = await got(url, options);
		assert.strictEqual(second.body, first.body);
		assert.strictEqual(second.isFromCache, true);
		assert.strictEqual(requests, 1);
	});

	test('works', withSocketServer, async (_t, server) => {
		void server.on('/', okHandler);

		const url = socketUrl(server.socketPath);
		assert.strictEqual((await got(url, {})).body, 'ok');
	});

	test('protocol-less works', withSocketServer, async (_t, server) => {
		void server.on('/', okHandler);

		const url = format('unix:%s:%s', server.socketPath, '/');
		assert.strictEqual((await got(url)).body, 'ok');
	});

	test('works with a socket path that needs percent-encoding', async t => {
		const socketPath = join(temporaryDirectory(), 'a b.sock');
		const server = http.createServer(okHandler);
		// @ts-expect-error TypeScript doesn't accept `callback` with no arguments
		await promisify<any>(server.listen.bind(server))(socketPath);
		t.after(async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close(error => {
					if (error) {
						reject(error);
						return;
					}

					resolve();
				});
			});
		});

		assert.strictEqual((await got(socketUrl(socketPath))).body, 'ok');
		assert.strictEqual((await got(format('unix:%s:%s', socketPath, '/'))).body, 'ok');
	});

	test('address with : works', withSocketServer, async (_t, server) => {
		void server.on('/foo:bar', okHandler);

		const url = format('unix:%s:%s', server.socketPath, '/foo:bar');
		assert.strictEqual((await got(url)).body, 'ok');
	});

	test('throws on invalid URL', async _t => {
		const error = await rejects(got('unix:', {retry: {limit: 0}}));
		assert.match(error?.code ?? '', /ENOTFOUND|EAI_AGAIN/v);
	});

	test('works when extending instances', withSocketServer, async (_t, server) => {
		void server.on('/', okHandler);

		const url = format('unix:%s:%s', server.socketPath, '/');
		const instance = got.extend({prefixUrl: url});
		assert.strictEqual((await instance('')).body, 'ok');
	});

	test('passes search params', withSocketServer, async (_t, server) => {
		void server.on('/?a=1', okHandler);

		const url = socketUrl(server.socketPath, '/?a=1');
		assert.strictEqual((await got(url)).body, 'ok');
	});

	test('redirects work', withSocketServer, async (_t, server) => {
		void server.on('/', redirectHandler);
		void server.on('/foo', okHandler);

		const url = socketUrl(server.socketPath);
		assert.strictEqual((await got(url)).body, 'ok');
	});

	test('redirects to a different UNIX socket fail', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			firstServer.on('/', (_request, response) => {
				response.writeHead(302, {
					location: format('unix:%s:%s', secondServer.socketPath, '/foo'),
				});
				response.end();
			});

			void secondServer.on('/foo', okHandler);

			const url = socketUrl(firstServer.socketPath);
			await assert.rejects(got(url), errorMatching(RequestError, {message: 'Cannot redirect to UNIX socket'}));
		});
	});

	test('an agent with `socketPath` works without `enableUnixSockets`', withSocketServer, async (_t, server) => {
		server.on('/', (_request, response) => {
			response.writeHead(302, {location: '/items'});
			response.end();
		});

		server.on('/items', (_request, response) => {
			response.setHeader('link', '</items?page=2>; rel="next"');
			response.end('[1]');
		});

		server.on('/items?page=2', (_request, response) => {
			response.end('[2]');
		});

		const agent = new http.Agent({socketPath: server.socketPath} as http.AgentOptions);
		const client = baseGot.extend({prefixUrl: 'http://localhost', agent: {http: agent}});

		assert.deepStrictEqual(await client.paginate.all<number>(''), [1, 2]);
	});

	test('a UNIX socket URL with an empty path requests the root path on the socket', withSocketServer, async (_t, server) => {
		server.on('/', okHandler);

		const {body} = await got(`unix:${server.socketPath}:`, {retry: {limit: 0}});
		assert.strictEqual(body, 'ok');
	});

	test('redirects cannot use backslashes to move to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			let targetRequestCount = 0;
			secondServer.on('/target', (_request, response) => {
				targetRequestCount++;
				response.end('secret');
			});

			firstServer.on('/', (_request, response) => {
				// Backslashes are not separators in a `unix:` URL, but they are in the `http:` URL it is normalized to.
				response.writeHead(302, {
					location: `unix:${firstServer.socketPath}:${String.raw`\..`.repeat(20)}${secondServer.socketPath}:/target`,
				});
				response.end();
			});

			await assert.rejects(got(socketUrl(firstServer.socketPath)), errorMatching(RequestError, {message: 'Cannot redirect to UNIX socket'}));
			assert.strictEqual(targetRequestCount, 0);
		});
	});

	for (const parent of ['../', '..\\', '%2e%2e/']) {
		for (const phase of ['request', 'afterResponse', 'pagination'] as const) {
			test(`allowAbsoluteUrls false rejects leaving the UNIX socket with ${parent} in ${phase}`, withSocketServer, async (t, firstServer) => {
				await withSocketServer(t, async (_t, secondServer) => {
					let targetRequestCount = 0;
					secondServer.on('/target', (_request, response) => {
						targetRequestCount++;
						response.end('[2]');
					});

					firstServer.on('/api/resource', (_request, response) => {
						response.end('[1]');
					});

					const url = `${parent.repeat(20)}${secondServer.socketPath.slice(1)}:/target`;
					const client = got.extend({
						prefixUrl: `unix:${firstServer.socketPath}:/api`,
						allowAbsoluteUrls: false,
						hooks: {
							afterResponse: phase === 'afterResponse' ? [(_response, retryWithMergedOptions) => retryWithMergedOptions({url})] : [],
						},
					});

					await assert.rejects(async () => phase === 'pagination'
						? client.paginate.all('resource', {pagination: {requestLimit: 2, paginate: () => ({url})}})
						: client(phase === 'request' ? url : 'resource'), {message: 'The `url` option must stay on the same origin as `prefixUrl` when `allowAbsoluteUrls` is false'});
					assert.strictEqual(targetRequestCount, 0);
				});
			});
		}
	}

	test('allowAbsoluteUrls false allows parent paths on the same UNIX socket', withSocketServer, async (_t, server) => {
		server.on('/other', okHandler);

		const {body} = await got('../other', {prefixUrl: `unix:${server.socketPath}:/api`, allowAbsoluteUrls: false});
		assert.strictEqual(body, 'ok');
	});

	for (const prefix of ['http://unix', 'http://unix:', 'unix:', 'unix::']) {
		test(`default pagination cannot move to a UNIX socket using ${prefix}`, withSocketServer, async (t, socketServer) => {
			let socketRequestCount = 0;
			socketServer.on('/target', (_request, response) => {
				socketRequestCount++;
				response.end('["secret"]');
			});

			const link = `<${prefix}${socketServer.socketPath}:/target>; rel="next"`;

			await withServer(t, async (_t, server) => {
				server.get('/', (_request, response) => {
					response.setHeader('link', link);
					response.end('[1]');
				});

				await assert.rejects(got.paginate.all(server.url), {message: 'Cannot paginate to UNIX socket'});
			});

			await withSocketServer(t, async (_t, firstSocketServer) => {
				firstSocketServer.on('/', (_request, response) => {
					response.setHeader('link', link);
					response.end('[1]');
				});

				await assert.rejects(got.paginate.all(socketUrl(firstSocketServer.socketPath)), {message: 'Cannot paginate to UNIX socket'});
			});

			assert.strictEqual(socketRequestCount, 0);
		});
	}

	test('default pagination follows links on the same UNIX socket', withSocketServer, async (_t, server) => {
		server.on('/', (_request, response) => {
			response.setHeader('link', '<second>; rel="next"');
			response.end('[1]');
		});

		server.on('/second', (_request, response) => {
			response.setHeader('link', `<unix:${server.socketPath}:/third>; rel="next"`);
			response.end('[2]');
		});

		server.on('/third', (_request, response) => {
			response.end('[3]');
		});

		assert.deepStrictEqual(await got.paginate.all<number>(socketUrl(server.socketPath)), [1, 2, 3]);
	});

	test('`unix:` fails when UNIX sockets are not enabled', async _t => {
		const gotUnixSocketsDisabled = got.extend({enableUnixSockets: false});

		assert.strictEqual(gotUnixSocketsDisabled.defaults.options.enableUnixSockets, false);
		await assert.rejects(
			gotUnixSocketsDisabled('unix:'),
			{
				message: 'Using UNIX domain sockets but option `enableUnixSockets` is not enabled',
			},
		);
	});

	test('`http://unix/path.sock:/` fails when UNIX sockets are not enabled', async _t => {
		const gotUnixSocketsDisabled = got.extend({enableUnixSockets: false});

		assert.strictEqual(gotUnixSocketsDisabled.defaults.options.enableUnixSockets, false);

		await assert.rejects(
			gotUnixSocketsDisabled('http://unix/tmp/test.sock:/'),
			{
				message: 'Using UNIX domain sockets but option `enableUnixSockets` is not enabled',
			},
		);
	});

	test('mutating the URL to a UNIX socket in place still requires opt-in', _t => {
		const options = new Options('http://example.com');
		options.url!.href = 'http://unix:/tmp/test.sock:/';

		assert.throws(() => {
			options.createNativeRequestOptions();
		}, {
			message: 'Using UNIX domain sockets but option `enableUnixSockets` is not enabled',
		});
	});

	test('allowAbsoluteUrls false rejects in-place mutation to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			void firstServer.on('/', okHandler);

			const client = got.extend({
				allowAbsoluteUrls: false,
				prefixUrl: socketUrl(firstServer.socketPath),
			});

			await assert.rejects(client('', {
				hooks: {
					beforeRequest: [
						options => {
							options.url!.pathname = `${secondServer.socketPath}:/`;
						},
					],
				},
			}), errorMatching(RequestError, {message: 'The `url` option must stay on the same origin as `prefixUrl` when `allowAbsoluteUrls` is false'}));
		});
	});

	test('allowAbsoluteUrls false rejects retryWithMergedOptions string URL to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			firstServer.on('/', (_request, response) => {
				response.end('first');
			});

			void secondServer.on('/target', okHandler);

			const client = got.extend({
				allowAbsoluteUrls: false,
				prefixUrl: socketUrl(firstServer.socketPath),
			});

			await assert.rejects(client('', {
				hooks: {
					afterResponse: [
						(_response, retryWithMergedOptions) => retryWithMergedOptions({
							url: format('unix:%s:%s', secondServer.socketPath, '/target'),
						}),
					],
				},
			}), errorMatching(RequestError, {message: 'The `url` option must be relative when `allowAbsoluteUrls` is false and `prefixUrl` is set'}));
		});
	});

	test('allowAbsoluteUrls false rejects retryWithMergedOptions backslash URL to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			firstServer.on('/', (_request, response) => {
				response.end('first');
			});

			void secondServer.on('/target', okHandler);

			const client = got.extend({
				allowAbsoluteUrls: false,
				prefixUrl: socketUrl(firstServer.socketPath),
			});

			await assert.rejects(client('', {
				hooks: {
					afterResponse: [
						(_response, retryWithMergedOptions) => retryWithMergedOptions({
							url: format(String.raw`\\unix:%s:%s`, secondServer.socketPath, '/target'),
						}),
					],
				},
			}), errorMatching(RequestError, {message: 'The `url` option must be relative when `allowAbsoluteUrls` is false and `prefixUrl` is set'}));
		});
	});

	test('retryWithMergedOptions strips sensitive headers when moving to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			attachRetryUrlResponse(firstServer, secondServer.socketPath);

			secondServer.on('/target', (request, response) => {
				response.end(JSON.stringify({
					authorization: request.headers.authorization,
					cookie: request.headers.cookie,
				}));
			});

			const url = socketUrl(firstServer.socketPath);
			const result = await got(url, {
				headers: {
					authorization: 'Bearer secret',
					cookie: 'session=abc',
				},
				hooks: {
					afterResponse: [
						(response, retryWithMergedOptions) => retryWithMergedOptions({
							url: readRetryUrl(response.body as string),
						}),
					],
				},
			}).json<{authorization: string | undefined; cookie: string | undefined}>();

			assert.strictEqual(result.authorization, undefined);
			assert.strictEqual(result.cookie, undefined);
		});
	});

	test('pagination strips sensitive headers when moving to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			let authorization: string | undefined;
			let cookie: string | undefined;
			firstServer.on('/', (_request, response) => {
				response.end('[1]');
			});

			secondServer.on('/target', (request, response) => {
				authorization = request.headers.authorization;
				cookie = request.headers.cookie;
				response.end('[]');
			});

			const url = socketUrl(firstServer.socketPath);
			const result = await got.paginate.all<number>(url, {
				headers: {
					authorization: 'Bearer secret',
					cookie: 'session=abc',
				},
				pagination: {
					requestLimit: 2,
					paginate({response}) {
						if (response.body === '[1]') {
							return {
								url: new URL(socketUrl(secondServer.socketPath, '/target')),
							};
						}

						return false;
					},
				},
			});

			assert.deepStrictEqual(result, [1]);
			assert.strictEqual(authorization, undefined);
			assert.strictEqual(cookie, undefined);
		});
	});

	test('retryWithMergedOptions drops body when moving to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			attachRetryUrlResponse(firstServer, secondServer.socketPath);
			const capturedRequest = captureRequest(secondServer, '/target', 'ok');
			const url = socketUrl(firstServer.socketPath);
			await got.post(url, {
				...withDisabledHttpAgent(),
				json: {secret: 'payload'},
				hooks: {
					afterResponse: [
						(response, retryWithMergedOptions) => retryWithMergedOptions({
							url: readRetryUrl(response.body as string),
						}),
					],
				},
			});

			assert.strictEqual(capturedRequest.body(), '');
			assert.strictEqual(capturedRequest.contentType(), undefined);
		});
	});

	test('pagination drops body when moving to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			firstServer.on('/', (_request, response) => {
				response.end('[1]');
			});

			const capturedRequest = captureRequest(secondServer, '/target', '[]');
			const url = socketUrl(firstServer.socketPath);
			const result = await got.paginate.all<number>(url, {
				...withDisabledHttpAgent(),
				method: 'POST',
				json: {secret: 'payload'},
				pagination: {
					requestLimit: 2,
					paginate({response}) {
						if (response.body === '[1]') {
							return {
								url: new URL(socketUrl(secondServer.socketPath, '/target')),
							};
						}

						return false;
					},
				},
			});

			assert.deepStrictEqual(result, [1]);
			assert.strictEqual(capturedRequest.body(), '');
			assert.strictEqual(capturedRequest.contentType(), undefined);
		});
	});

	test('retryWithMergedOptions preserves explicit replacement body when moving to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			attachRetryUrlResponse(firstServer, secondServer.socketPath);
			const capturedRequest = captureRequest(secondServer, '/target', 'ok');
			const url = socketUrl(firstServer.socketPath);
			await got.post(url, {
				...withDisabledHttpAgent(),
				json: {secret: 'old-payload'},
				hooks: {
					afterResponse: [
						(response, retryWithMergedOptions) => retryWithMergedOptions({
							url: readRetryUrl(response.body as string),
							json: {secret: 'new-payload'},
						}),
					],
				},
			});

			assert.strictEqual(JSON.parse(capturedRequest.body()).secret, 'new-payload');
			assert.strictEqual(capturedRequest.contentType(), 'application/json');
		});
	});

	test('pagination preserves explicit replacement body when moving to a different UNIX socket', withSocketServer, async (t, firstServer) => {
		await withSocketServer(t, async (_t, secondServer) => {
			firstServer.on('/', (_request, response) => {
				response.end('[1]');
			});

			const capturedRequest = captureRequest(secondServer, '/target', '[2]');
			const url = socketUrl(firstServer.socketPath);
			const result = await got.paginate.all<number>(url, {
				...withDisabledHttpAgent(),
				method: 'POST',
				json: {secret: 'old-payload'},
				pagination: {
					requestLimit: 2,
					paginate({response}) {
						if (response.body === '[1]') {
							return {
								url: new URL(socketUrl(secondServer.socketPath, '/target')),
								json: {secret: 'new-payload'},
							};
						}

						return false;
					},
				},
			});

			assert.deepStrictEqual(result, [1, 2]);
			assert.strictEqual(JSON.parse(capturedRequest.body()).secret, 'new-payload');
			assert.strictEqual(capturedRequest.contentType(), 'application/json');
		});
	});

	test('retryWithMergedOptions preserves body and headers on the same UNIX socket', withSocketServer, async (_t, server) => {
		let requestNumber = 0;
		let secondAuthorization: string | undefined;
		server.on('/', (request, response) => {
			void (async () => {
				requestNumber++;
				const body = await getStream(request);

				if (requestNumber === 1) {
					response.setHeader('content-type', 'application/json');
					response.end(JSON.stringify({
						retryUrl: format('http://unix:%s:%s', server.socketPath, '/'),
					}));
					return;
				}

				secondAuthorization = request.headers.authorization;
				response.end(body);
			})();
		});

		const url = socketUrl(server.socketPath);
		const response = await got.post(url, {
			...withDisabledHttpAgent(),
			headers: {
				authorization: 'Bearer secret',
			},
			json: {secret: 'payload'},
			hooks: {
				afterResponse: [
					(response, retryWithMergedOptions) => retryWithMergedOptions({
						url: readRetryUrl(response.body as string),
					}),
				],
			},
		});

		assert.strictEqual(JSON.parse(response.body).secret, 'payload');
		assert.strictEqual(secondAuthorization, 'Bearer secret');
	});

	test('pagination preserves body on the same UNIX socket', withSocketServer, async (_t, server) => {
		const payloads: string[] = [];
		const handler = (request: IncomingMessage, response: ServerResponse): void => {
			void (async () => {
				payloads.push(await getStream(request));
				response.end(JSON.stringify([payloads.length]));
			})();
		};

		server.on('/', handler);
		server.on('/?page=2', handler);

		const url = socketUrl(server.socketPath);
		const result = await got.paginate.all<number>(url, {
			...withDisabledHttpAgent(),
			method: 'POST',
			json: {secret: 'payload'},
			pagination: {
				requestLimit: 2,
				paginate({response}) {
					if (response.body === '[1]') {
						return {
							url: new URL(socketUrl(server.socketPath, '/?page=2')),
						};
					}

					return false;
				},
			},
		});

		assert.deepStrictEqual(result, [1, 2]);
		assert.deepStrictEqual(payloads.map(payload => JSON.parse(payload).secret), ['payload', 'payload']);
	});

	test('the searchParams option reaches the socket request path', withSocketServer, async (_t, server) => {
		server.on('/items?a=1&b=two+words', okHandler);

		const {body} = await got(socketUrl(server.socketPath, '/items'), {
			searchParams: {
				a: 1,
				b: 'two words',
			},
		});

		assert.strictEqual(body, 'ok');
	});

	test('a prefixUrl with a socket and a base path joins relative URLs', withSocketServer, async (_t, server) => {
		server.on('/api/users?active=true', okHandler);

		const instance = got.extend({prefixUrl: format('unix:%s:%s', server.socketPath, '/api')});

		assert.strictEqual((await instance('users?active=true')).body, 'ok');
	});

	test('a percent-encoded request path reaches the socket without being decoded', withSocketServer, async (_t, server) => {
		server.on('/files/a%2Fb%20c', okHandler);

		assert.strictEqual((await got(socketUrl(server.socketPath, '/files/a%2Fb c'))).body, 'ok');
	});

	test('the stream API works over a UNIX socket', withSocketServer, async (_t, server) => {
		server.on('/stream', okHandler);

		const chunks = await got.stream(socketUrl(server.socketPath, '/stream')).toArray();

		assert.strictEqual(Buffer.concat(chunks).toString(), 'ok');
	});

	test('retries reach the same UNIX socket', withSocketServer, async (_t, server) => {
		let attempts = 0;
		server.on('/flaky', (_request: IncomingMessage, response: ServerResponse) => {
			attempts++;
			response.statusCode = attempts === 1 ? 503 : 200;
			response.end(`attempt ${attempts}`);
		});

		const response = await got(socketUrl(server.socketPath, '/flaky'), {
			retry: {
				limit: 1,
				calculateDelay: ({computedValue}) => Math.min(computedValue, 1),
			},
		});

		assert.strictEqual(response.body, 'attempt 2');
		assert.strictEqual(response.retryCount, 1);
	});
}
