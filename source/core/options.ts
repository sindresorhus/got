import {
	promisify,
	inspect,
	isDeepStrictEqual,
	type InspectOptions,
} from 'node:util';
import {checkServerIdentity, type SecureContextOptions, type DetailedPeerCertificate} from 'node:tls';
// DO NOT use destructuring for `https.request` and `http.request` as it's not compatible with `nock`.
import https, {
	type RequestOptions as HttpsRequestOptions,
	type Agent as HttpsAgent,
} from 'node:https';
import http, {
	type Agent as HttpAgent,
	type ClientRequest,
} from 'node:http';
import type {Readable} from 'node:stream';
import {isIP, type Socket, type LookupFunction} from 'node:net';
import type {ClientHttp2Session} from 'node:http2';
import is, {assert} from '@sindresorhus/is';
import lowercaseKeys from 'lowercase-keys';
import type {KeyvStoreAdapter} from 'keyv';
import type KeyvType from 'keyv';
import type ResponseLike from 'responselike';
import type {LiteralUnion} from 'type-fest';
import type {RequestPromise} from '../as-promise/types.js';
import type {IncomingMessageWithTimings} from './utils/timer.js';
import parseLinkHeader from './parse-link-header.js';
import {decodeUint8Array, type PlainResponse, type Response} from './response.js';
import {normalizeError, type RequestError} from './errors.js';
import {isArmableTimerDelay, type Delays} from './timed-out.js';
import {getUnixSocketPath} from './utils/is-unix-socket-url.js';
import DnsCache, {type DnsCacheLookup} from './utils/dns-cache.js';
import http2Client from './utils/http2-client.js';

type StorageAdapter = KeyvStoreAdapter | KeyvType | Map<unknown, unknown>;

type Promisable<T> = T | Promise<T>;

export type DnsLookupIpVersion = undefined | 4 | 6;

type Except<ObjectType, KeysType extends keyof ObjectType> = Pick<ObjectType, Exclude<keyof ObjectType, KeysType>>;

export type NativeRequestOptions = HttpsRequestOptions & CacheOptions & {
	checkServerIdentity?: CheckServerIdentityFunction;
};

type AcceptableResponse = IncomingMessageWithTimings | ResponseLike;
type AcceptableRequestResult = Promisable<AcceptableResponse | ClientRequest | undefined>;
export type RequestFunction = (url: URL, options: NativeRequestOptions, callback?: (response: AcceptableResponse) => void) => AcceptableRequestResult;

type RequestFallbackContext = {
	url: URL;
	options: NativeRequestOptions;
	callback?: (response: AcceptableResponse) => void;
};

const isAgentObject = (agent: unknown): agent is Agents => is.object(agent) && ('http' in agent || 'https' in agent || 'http2' in agent);

const getNativeAgent = (url: URL, agent: NativeRequestOptions['agent']): NativeRequestOptions['agent'] => {
	if (!isAgentObject(agent)) {
		return agent;
	}

	return url.protocol === 'https:' ? agent.https : agent.http;
};

export type Agents = {
	http?: HttpAgent | false;
	https?: HttpsAgent | false;
	http2?: false;
};

export type Headers = Record<string, string | string[] | undefined>;

// Numbers are accepted like in Node's `OutgoingHttpHeaders`, and stored as strings so reads keep the `Headers` type.
type HeadersInit = Record<string, string | string[] | number | undefined>;
export type CrossOriginState = {
	headers: Headers;
	hadCookieJar: boolean;
	cookieWasExplicitlySet: boolean;
	username: string;
	password: string;
	body: unknown;
	json: unknown;
	form: unknown;
	bodySnapshot: unknown;
	jsonSnapshot: unknown;
	formSnapshot: unknown;
};

// Header names can match option names, so their mutation intent must stay separate.
export type StateMutations = {
	options: Set<string>;
	headers: Set<string>;
};

export type ToughCookieJar = {
	getCookieString: ((currentUrl: string, options: Record<string, unknown>, callback: (error: Error | undefined, cookies: string) => void) => void)
		& ((url: string, callback: (error: Error | undefined, cookieHeader: string) => void) => void);
	setCookie: ((cookieOrString: unknown, currentUrl: string, options: Record<string, unknown>, callback: (error: Error | undefined, cookie: unknown) => void) => void)
		& ((rawCookie: string, url: string, callback: (error: Error | undefined, result: unknown) => void) => void);
};

export type PromiseCookieJar = {
	getCookieString: (url: string) => Promise<string>;
	setCookie: (rawCookie: string, url: string) => Promise<unknown>;
};

/**
Utility type to override specific properties in a type.

Uses `Omit` to remove properties before adding them back to ensure proper type replacement rather than intersection, which handles edge cases with optional/required properties correctly.
*/
type OverrideProperties<T, U> = Omit<T, keyof U> & U;

/**
Represents the runtime state of Options as seen by hooks after normalization.

Some Options properties accept multiple input types but are normalized to a single type internally by the Options class setters. This type reflects the actual runtime types that hooks receive, ensuring type safety when accessing options within hook functions.
*/
export type NormalizedOptions = OverrideProperties<Options, {
	// The URL is always normalized to a URL instance (or undefined) by the time hooks execute.
	get url(): URL | undefined;
	set url(value: string | URL | undefined);

	// When set to `true`, dnsCache is normalized to a DNS cache instance. When set to `false`, it becomes `undefined`.
	get dnsCache(): DnsCacheLookup | undefined;
	set dnsCache(value: DnsCacheLookup | boolean | undefined);

	// When set to `true`, cache is normalized to the global cache Map. When set to `false`, it becomes `undefined`. Storage URI strings are preserved.
	get cache(): string | StorageAdapter | undefined;
	set cache(value: string | StorageAdapter | boolean | undefined);

	// The prefix URL is always normalized to a string.
	get prefixUrl(): string;
	set prefixUrl(value: string | URL);

	// Search parameters are normalized to URLSearchParams, including after assignment.
	get searchParams(): URLSearchParams;
	set searchParams(value: string | SearchParameters | URLSearchParams | undefined);
}>;

export type InitHook = (init: OptionsInit, self: Options) => void;

export type BeforeRequestHookContext = {
	/**
	The current retry count.

	It will be `0` for the initial request and increment for each retry.
	*/
	retryCount: number;
};

export type BeforeRequestHook = (options: NormalizedOptions, context: BeforeRequestHookContext) => Promisable<void | AcceptableResponse | ClientRequest>;
export type BeforeRedirectHook = (updatedOptions: NormalizedOptions, plainResponse: PlainResponse) => Promisable<void>;
export type BeforeErrorHook = (error: RequestError) => Promisable<Error>;
export type BeforeRetryHook = (error: RequestError, retryCount: number) => Promisable<void>;
export type BeforeCacheHook = (response: Pick<PlainResponse, 'headers' | 'statusCode' | 'statusMessage'>) => false | void;
export type AfterResponseHook<ResponseType = unknown> = (response: Response<ResponseType>, retryWithMergedOptions: (options: OptionsInit) => Promise<never>) => Promisable<Response | RequestPromise<Response>>;

/**
All available hooks of Got.
*/
export type Hooks = {
	/**
	Called with the plain request options, right before their normalization.

	The second argument represents the current `Options` instance.

	@default []

	Note:
	> - This hook must be synchronous.

	Note:
	> - This is called every time options are merged.

	Note:
	> - The `options` object may not have the `url` property. To modify it, use a `beforeRequest` hook instead.

	Note:
	> - This hook is called when a new instance of `Options` is created.
	> - Do not confuse this with the creation of `Request` or `got(…)`.

	Note:
	> - When using `got(url)` or `got(url, undefined, defaults)` this hook will **not** be called.

	This is especially useful in conjunction with `got.extend()` when the input needs custom handling.

	For example, this can be used to fix typos to migrate from older versions faster.

	@example
	```
	import got from 'got';

	const instance = got.extend({
		hooks: {
			init: [
				plain => {
					if ('followRedirects' in plain) {
						plain.followRedirect = plain.followRedirects;
						delete plain.followRedirects;
					}
				}
			]
		}
	});

	// Normally, the following would throw:
	const response = await instance(
		'https://example.com',
		{
			followRedirects: true
		}
	);

	// There is no option named `followRedirects`, but we correct it in an `init` hook.
	```

	Or you can create your own option and store it in a context:

	```
	import got from 'got';

	const instance = got.extend({
		hooks: {
			init: [
				(plain, options) => {
					if ('secret' in plain) {
						options.context.secret = plain.secret;
						delete plain.secret;
					}
				}
			],
			beforeRequest: [
				options => {
					options.headers.secret = options.context.secret;
				}
			]
		}
	});

	const {headers} = await instance(
		'https://httpbin.org/anything',
		{
			secret: 'passphrase'
		}
	).json();

	console.log(headers.Secret);
	//=> 'passphrase'
	```
	*/
	init: InitHook[];

	/**
	Called right before making the request with `options.createNativeRequestOptions()`.

	The second argument is a context object containing request state information.

	This hook is especially useful in conjunction with `got.extend()` when you want to sign your request.

	@default []

	Note:
	> - Got will make no further changes to the request before it is sent.

	Note:
	> - Changing `options.json` or `options.form` has no effect on the request. You should change `options.body` instead. If needed, update the `options.headers` accordingly.

	@example
	```
	import got from 'got';

	const response = await got.post(
		'https://httpbin.org/anything',
		{
			json: {payload: 'old'},
			hooks: {
				beforeRequest: [
					(options, context) => {
						options.body = JSON.stringify({payload: 'new'});
						options.headers['content-length'] = options.body.length.toString();
					}
				]
			}
		}
	);
	```

	Example using `context.retryCount`:

	```
	import got from 'got';

	await got('https://httpbin.org/status/500', {
		retry: {
			limit: 2
		},
		hooks: {
			beforeRequest: [
				(options, context) => {
					// Only log on the initial request, not on retries
					if (context.retryCount === 0) {
						console.log('Making initial request');
					}
				}
			]
		}
	});
	```

	Tip:
	> - You can indirectly override the `request` function by early returning a [`ClientRequest`-like](https://nodejs.org/api/http.html#http_class_http_clientrequest) instance or a [`IncomingMessage`-like](https://nodejs.org/api/http.html#http_class_http_incomingmessage) instance. This is very useful when creating a custom cache mechanism.
	> - [Read more about this tip](https://github.com/sindresorhus/got/blob/main/documentation/cache.md#advanced-caching-mechanisms).
	*/
	beforeRequest: BeforeRequestHook[];

	/**
	The equivalent of `beforeRequest` but when redirecting.

	@default []

	Tip:
	> - This is especially useful when you want to avoid dead sites.

	@example
	```
	import got from 'got';

	const response = await got('https://example.com', {
		hooks: {
			beforeRedirect: [
				(options, response) => {
					if (options.url.hostname === 'dead-site.example') {
						options.url = 'https://fallback-site.example';
					}
				}
			]
		}
	});
	```
	*/
	beforeRedirect: BeforeRedirectHook[];

	/**
	Called with a `RequestError` instance. The error is passed to the hook right before it's thrown.

	This hook can return any `Error` instance, allowing you to:
	- Return custom error classes for better error handling in your application
	- Extend `RequestError` with additional properties
	- Return plain `Error` instances when you don't need Got-specific error information

	This is especially useful when you want to have more detailed errors or maintain backward compatibility with existing error handling code.

	@default []

	@example
	```
	import got from 'got';

	// Modify and return the error
	await got('https://api.github.com/repos/sindresorhus/got/commits', {
		responseType: 'json',
		hooks: {
			beforeError: [
				error => {
					const {response} = error;
					if (response && response.body) {
						error.name = 'GitHubError';
						error.message = `${response.body.message} (${response.statusCode})`;
					}

					return error;
				}
			]
		}
	});

	// Return a custom error class
	class CustomAPIError extends Error {
		constructor(message, statusCode) {
			super(message);
			this.name = 'CustomAPIError';
			this.statusCode = statusCode;
		}
	}

	await got('https://api.example.com/endpoint', {
		hooks: {
			beforeError: [
				error => {
					// Return a custom error for backward compatibility with your application
					return new CustomAPIError(
						error.message,
						error.response?.statusCode
					);
				}
			]
		}
	});
	```
	*/
	beforeError: BeforeErrorHook[];

	/**
	The equivalent of `beforeError` but when retrying. Additionally, there is a second argument `retryCount`, the current retry number.

	@default []

	Note:
	> - When using the Stream API, this hook is ignored.

	Note:
	> - When retrying, the `beforeRequest` hook is called afterwards.

	Note:
	> - If no retry occurs, the `beforeError` hook is called instead.

	This hook is especially useful when you want to retrieve the cause of a retry.

	@example
	```
	import got from 'got';

	await got('https://httpbin.org/status/500', {
		hooks: {
			beforeRetry: [
				(error, retryCount) => {
					console.log(`Retrying [${retryCount}]: ${error.code}`);
					// Retrying [1]: ERR_NON_2XX_3XX_RESPONSE
				}
			]
		}
	});
	```
	*/
	beforeRetry: BeforeRetryHook[];

	/**
	Called right before the response is cached. Allows you to control caching behavior by directly modifying the response or preventing caching.

	This is especially useful when you want to prevent caching of specific responses or modify cache headers.

	@default []

	Return value:
	> - `false` - Prevent caching (remaining hooks are skipped)
	> - `void`/`undefined` - Use default caching behavior (mutations take effect)

	Modifying the response:
	> - Hooks can directly mutate response properties like `headers`, `statusCode`, and `statusMessage`
	> - Mutations to `response.headers` affect how the caching layer decides whether to cache the response and for how long
	> - Changes are applied to what gets cached

	Note:
	> - This hook is only called when the `cache` option is enabled.

	Note:
	> - This hook must be synchronous. It cannot return a Promise. If you need async logic to determine caching behavior, use a `beforeRequest` hook instead.

	Note:
	> - When returning `false`, remaining hooks are skipped and the response will not be cached.

	Note:
	> - Returning anything other than `false` or `undefined` will throw a TypeError.

	Note:
	> - If a hook throws an error, it will be propagated and the request will fail. This is consistent with how other hooks in Got handle errors.

	Note:
	> - At this stage, the response body has not been read yet - it's still a stream. Properties like `response.body` and `response.rawBody` are not available. You can only inspect/modify response headers and status code.

	@example
	```
	import got from 'got';

	// Simple: Don't cache errors
	const instance = got.extend({
		cache: new Map(),
		hooks: {
			beforeCache: [
				(response) => response.statusCode >= 400 ? false : undefined
			]
		}
	});

	// Advanced: Modify headers for fine control
	const instance2 = got.extend({
		cache: new Map(),
		hooks: {
			beforeCache: [
				(response) => {
					// Force caching with explicit duration
					// Mutations work directly - no need to return
					response.headers['cache-control'] = 'public, max-age=3600';
				}
			]
		}
	});

	await instance('https://example.com');
	```
	*/
	beforeCache: BeforeCacheHook[];

	/**
	Each function should return the response. This is especially useful when you want to refresh an access token.

	The retry callback returns a Promise that rejects with `RetryError` to signal the retry. Return or await it from the hook so Got can handle the signal.

	@default []

	Note:
	> - When using the Stream API, this hook is ignored.

	Note:
	> - Calling the `retryWithMergedOptions` function will trigger `beforeRetry` hooks. By default, remaining `afterResponse` hooks are removed to prevent duplicate execution. To preserve remaining hooks on retry, set `preserveHooks: true` in the options passed to `retryWithMergedOptions`. In case of an error, `beforeRetry` hooks will be called instead.
	Meanwhile the `init`, `beforeRequest` , `beforeRedirect` as well as already executed `afterResponse` hooks will be skipped.

	Note:
	> - To preserve remaining `afterResponse` hooks after calling `retryWithMergedOptions`, set `preserveHooks: true` in the options passed to `retryWithMergedOptions`. This is useful when you want hooks to run on retried requests.

	Warning:
	> - Be cautious when using `preserveHooks: true`. If a hook unconditionally calls `retryWithMergedOptions` with `preserveHooks: true`, it will create an infinite retry loop. Always ensure hooks have proper conditional logic to avoid infinite retries.

	@example
	```
	import got from 'got';

	const instance = got.extend({
		hooks: {
			afterResponse: [
				(response, retryWithMergedOptions) => {
					// Unauthorized
					if (response.statusCode === 401) {
						// Refresh the access token
						const updatedOptions = {
							headers: {
								token: getNewToken()
							}
						};

						// Update the defaults
						instance.defaults.options.merge(updatedOptions);

						// Make a new retry
						return retryWithMergedOptions(updatedOptions);
					}

					// No changes otherwise
					return response;
				}
			],
			beforeRetry: [
				error => {
					// This will be called on `retryWithMergedOptions(...)`
				}
			]
		},
		mutableDefaults: true
	});
	```

	@example
	```
	// Example with preserveHooks
	import got from 'got';

	const instance = got.extend({
		hooks: {
			afterResponse: [
				(response, retryWithMergedOptions) => {
					if (response.statusCode === 401) {
						return retryWithMergedOptions({
							headers: {
								authorization: getNewToken()
							},
							preserveHooks: true  // Keep remaining hooks
						});
					}

					return response;
				},
				(response) => {
					// This hook will run on the retried request
					// (the original request is interrupted when the first hook triggers a retry)
					console.log('Response received:', response.statusCode);
					return response;
				}
			]
		}
	});
	```
	*/
	afterResponse: AfterResponseHook[];
};

export type ParseJsonFunction = (text: string) => unknown;
export type StringifyJsonFunction = (object: unknown) => string;

/**
HTTP request methods, including custom methods.
*/
export type Method = LiteralUnion<
	| 'GET'
	| 'POST'
	| 'PUT'
	| 'PATCH'
	| 'HEAD'
	| 'DELETE'
	| 'OPTIONS'
	| 'TRACE'
	| 'QUERY'
	| 'get'
	| 'post'
	| 'put'
	| 'patch'
	| 'head'
	| 'delete'
	| 'options'
	| 'trace'
	| 'query',
	string
>;

export type RetryObject = {
	attemptCount: number;
	retryOptions: RetryOptions;
	error: RequestError;
	computedValue: number;
	retryAfter?: number;
};

export type RetryFunction = (retryObject: RetryObject) => Promisable<number>;

/**
An object representing `limit`, `calculateDelay`, `methods`, `statusCodes`, `maxRetryAfter` and `errorCodes` fields for maximum retry count, retry handler, allowed methods, allowed status codes, maximum [`Retry-After`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Retry-After) time and allowed error codes.

Delays between retries are calculated with `Math.max(1, Math.min((2 ** (attemptCount - 1)) * 1000, backoffLimit) + noise)`, where `attemptCount` starts at 1 and `noise` is the randomized retry noise. Setting both `backoffLimit` and `noise` to `0` requests an immediate retry; returning `0` from `calculateDelay` still aborts the retry.

The `calculateDelay` property is a `function` that receives an object with `attemptCount`, `retryOptions`, `error` and `computedValue` properties for current retry count, the retry options, error and default computed value.
The function must return a delay in milliseconds (or a Promise resolving with it) (`0` return value cancels retry).

Delays above `2_147_483_647` milliseconds (Node.js's timer limit), including `Infinity`, abort the retry instead of triggering an immediate retry. This also applies to delays computed from `Retry-After`.

The `enforceRetryRules` property is a `boolean` that, when set to `true` (default), enforces the `limit`, `methods`, `statusCodes`, and `errorCodes` options before calling `calculateDelay`. Your `calculateDelay` function is only invoked when a retry is allowed based on these criteria. When `false`, `calculateDelay` receives the computed value but can override all retry logic.

__Note:__ When `enforceRetryRules` is `false`, you must check `computedValue` in your `calculateDelay` function to respect retry rules. When `true` (default), the retry rules are enforced automatically.

By default, a request is retried only when its method is in `methods` and either the response status code is in `statusCodes` or the error code is in `errorCodes`. These network errors are included by default:
- `ETIMEDOUT`: One of the [timeout](#timeout) limits were reached.
- `ECONNRESET`: Connection was forcibly closed by a peer.
- `EADDRINUSE`: Could not bind to any free port.
- `ECONNREFUSED`: Connection was refused by the server.
- `EPIPE`: The remote side of the stream being written has been closed.
- `ENOTFOUND`: Couldn't resolve the hostname to an IP address.
- `ENETUNREACH`: No internet connection.
- `EAI_AGAIN`: DNS lookup timed out.

__Note:__ Got does not retry on `POST` by default.
__Note:__ If `maxRetryAfter` is set to `undefined`, it will use `options.timeout`.
__Note:__ If [`Retry-After`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Retry-After) header is greater than `maxRetryAfter`, it will cancel the request.
*/
export type RetryOptions = {
	/**
	The maximum retry count.

	@default 2
	*/
	limit: number;

	/**
	The allowed methods to retry on. This also applies to network errors.

	__Note:__ By default, Got does not retry on `POST`.

	@default ['GET', 'PUT', 'HEAD', 'DELETE', 'OPTIONS', 'TRACE', 'QUERY']
	*/
	methods: Method[];

	/**
	The allowed [HTTP status codes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Status) to retry on.

	__Note:__ Only unsuccessful requests are retried. In order to retry successful requests, use an `afterResponse` hook.

	@default [408, 413, 429, 500, 502, 503, 504, 521, 522, 524]
	*/
	statusCodes: number[];

	/**
	The allowed error codes to retry on.

	@default ['ETIMEDOUT', 'ECONNRESET', 'EADDRINUSE', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'ENETUNREACH', 'EAI_AGAIN']
	*/
	errorCodes: string[];

	/**
	The function used to calculate the delay in milliseconds before the next request is made. Returning `0` aborts the retry.

	@default ({computedValue}) => computedValue
	*/
	calculateDelay: RetryFunction;

	/**
	The upper limit of the exponential backoff in milliseconds. The `noise` is added after this limit is applied.

	@default Infinity
	*/
	backoffLimit: number;

	/**
	The maximum acceptable retry noise in milliseconds, in the range of `-100` to `+100`.

	@default 100
	*/
	noise: number;

	/**
	The upper limit of the [`Retry-After`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Retry-After) header in milliseconds. If the limit is exceeded, the request is not retried.

	@default options.timeout.request
	*/
	maxRetryAfter?: number;

	/**
	Whether to enforce `limit`, `methods`, `statusCodes`, and `errorCodes` before calling `calculateDelay`. When `false`, `calculateDelay` has full control of the retry behavior.

	@default true
	*/
	enforceRetryRules?: boolean;
};

export type CreateConnectionFunction = (options: NativeRequestOptions, oncreate: (error: NodeJS.ErrnoException | null, socket?: Socket) => void) => Socket | void; // eslint-disable-line @typescript-eslint/no-restricted-types
export type CheckServerIdentityFunction = (hostname: string, certificate: DetailedPeerCertificate) => NodeJS.ErrnoException | void;

export type CacheOptions = {
	shared?: boolean;
	cacheHeuristic?: number;
	immutableMinTimeToLive?: number;
	ignoreCargoCult?: boolean;
};

type PfxObject = {
	buffer: string | Uint8Array;
	passphrase?: string | undefined;
};

type PfxType = string | Uint8Array | Array<string | Uint8Array | PfxObject> | undefined;

export type HttpsOptions = {
	alpnProtocols?: string[];

	// From `http.RequestOptions` and `tls.CommonConnectionOptions`
	rejectUnauthorized?: NativeRequestOptions['rejectUnauthorized'];

	// From `tls.ConnectionOptions`
	checkServerIdentity?: CheckServerIdentityFunction;

	/**
	Server name for the [Server Name Indication (SNI)](https://en.wikipedia.org/wiki/Server_Name_Indication) TLS extension.

	This is useful when requesting to servers that don't have a proper domain name but use a certificate with a known CN/SAN.

	@example
	```
	import got from 'got';

	// Request to IP address with specific servername for TLS
	await got('https://192.168.1.100', {
		https: {
			serverName: 'example.com'
		}
	});
	```
	*/
	serverName?: string;

	// From `tls.SecureContextOptions`
	/**
	Override the default Certificate Authorities ([from Mozilla](https://ccadb-public.secure.force.com/mozilla/IncludedCACertificateReport)).

	@example
	```
	// Single Certificate Authority
	await got('https://example.com', {
		https: {
			certificateAuthority: fs.readFileSync('./my_ca.pem')
		}
	});
	```
	*/
	certificateAuthority?: SecureContextOptions['ca'];

	/**
	Private keys in [PEM](https://en.wikipedia.org/wiki/Privacy-Enhanced_Mail) format.

	[PEM](https://en.wikipedia.org/wiki/Privacy-Enhanced_Mail) allows the option of private keys being encrypted.
	Encrypted keys will be decrypted with `options.https.passphrase`.

	Multiple keys with different passphrases can be provided as an array of `{pem: <string | Uint8Array>, passphrase: <string>}`
	*/
	key?: SecureContextOptions['key'];

	/**
	[Certificate chains](https://en.wikipedia.org/wiki/X.509#Certificate_chains_and_cross-certification) in [PEM](https://en.wikipedia.org/wiki/Privacy-Enhanced_Mail) format.

	One cert chain should be provided per private key (`options.https.key`).

	When providing multiple cert chains, they do not have to be in the same order as their private keys in `options.https.key`.

	If the intermediate certificates are not provided, the peer will not be able to validate the certificate, and the handshake will fail.
	*/
	certificate?: SecureContextOptions['cert'];

	/**
	The passphrase to decrypt the `options.https.key` (if different keys have different passphrases refer to `options.https.key` documentation).
	*/
	passphrase?: SecureContextOptions['passphrase'];
	pfx?: PfxType;

	ciphers?: SecureContextOptions['ciphers'];
	honorCipherOrder?: SecureContextOptions['honorCipherOrder'];
	minVersion?: SecureContextOptions['minVersion'];
	maxVersion?: SecureContextOptions['maxVersion'];
	signatureAlgorithms?: SecureContextOptions['sigalgs'];
	tlsSessionLifetime?: SecureContextOptions['sessionTimeout'];
	dhparam?: SecureContextOptions['dhparam'];
	ecdhCurve?: SecureContextOptions['ecdhCurve'];
	certificateRevocationLists?: SecureContextOptions['crl'];

	/**
	Optionally affect the OpenSSL protocol behavior, which is not usually necessary. This should be used carefully if at all!

	The value is a numeric bitmask of the `SSL_OP_*` options from OpenSSL.

	For example, to allow connections to legacy servers that do not support secure renegotiation, you can use `crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT`.

	@example
	```
	import crypto from 'node:crypto';
	import got from 'got';

	// Allow connections to servers with legacy renegotiation
	await got('https://legacy-server.com', {
		https: {
			secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT
		}
	});
	```
	*/
	secureOptions?: number;
};

export type PaginateData<BodyType, ElementType> = {
	response: Response<BodyType>;
	currentItems: ElementType[];
	allItems: ElementType[];
};

export type FilterData<ElementType> = {
	item: ElementType;
	currentItems: ElementType[];
	allItems: ElementType[];
};

/**
All options accepted by `got.paginate()`.
*/
export type PaginationOptions<ElementType, BodyType> = {
	/**
	A function that transforms [`Response`](#response) into an array of items.
	This is where you should do the parsing.

	@default Parses text and buffer responses as JSON using the configured encoding, and returns JSON responses unchanged.
	*/
	transform?: (response: Response<BodyType>) => Promise<ElementType[]> | ElementType[];

	/**
	Checks whether the item should be emitted or not.

	@default ({item, currentItems, allItems}) => true
	*/
	filter?: (data: FilterData<ElementType>) => boolean;

	/**
	By default, links with an `anchor` parameter are ignored, as permitted by [RFC 8288, section 3.2](https://www.rfc-editor.org/rfc/rfc8288#section-3.2).

	The function takes an object with the following properties:
	- `response` - The current response object.
	- `currentItems` - Items from the current response.
	- `allItems` - An empty array, unless `pagination.stackAllItems` is set to `true`, in which case, it's an array of the emitted items.

	It should return an object representing Got options pointing to the next page. The options are merged automatically with the previous request, therefore the options returned `pagination.paginate(...)` must reflect changes only. The returned `url` can be a string or URL instance. Relative string URLs resolve against the current request URL, which after a cross-origin redirect is the final redirected URL rather than the original `prefixUrl`. If there are no more pages, `false` should be returned. The function may also be async and return a promise for either value.

	When pagination navigates to a different origin, Got strips inherited sensitive headers such as `authorization`, `cookie`, and `proxy-authorization`. If you trust the next-page URL and want to forward a sensitive header, return it explicitly from `pagination.paginate(...)`.

	The default function throws if the `Link` header points to a different UNIX socket than the current request. If you use a custom function with `enableUnixSockets` enabled, validate server-provided URLs yourself.

	@example
	```
	import got from 'got';

	const limit = 10;

	const items = await got.paginate.all('https://example.com/items', {
		searchParams: {
			limit,
			offset: 0
		},
		pagination: {
			paginate: ({response, currentItems}) => {
				const previousSearchParams = response.request.options.searchParams;
				const previousOffset = previousSearchParams.get('offset');

				if (currentItems.length < limit) {
					return false;
				}

				return {
					searchParams: {
						...previousSearchParams,
						offset: Number(previousOffset) + limit,
					}
				};
			}
		}
	});

	console.log('Items from all pages:', items);
	```
	*/
	paginate?: (data: PaginateData<BodyType, ElementType>) => Promisable<OptionsInit | false>;

	/**
	Checks whether the pagination should continue.

	For example, if you need to stop **before** emitting an entry with some flag, you should use `({item}) => !item.flag`.

	If you want to stop **after** emitting the entry, set `stackAllItems: true` and use `({allItems}) => !allItems.some(item => item.flag)` instead.

	@default ({item, currentItems, allItems}) => true
	*/
	shouldContinue?: (data: FilterData<ElementType>) => boolean;

	/**
	The maximum amount of items that should be emitted.

	@default Infinity
	*/
	countLimit?: number;

	/**
	Milliseconds to wait before the next request is triggered.

	@default 0
	*/
	backoff?: number;

	/**
	The maximum amount of request that should be triggered.
	Retries on failure are not counted towards this limit.

	For example, it can be helpful during development to avoid an infinite number of requests.

	@default 10000
	*/
	requestLimit?: number;

	/**
	Defines how the property `allItems` in `pagination.paginate`, `pagination.filter` and `pagination.shouldContinue` is managed.

	By default, the property `allItems` is always an empty array. This setting can be helpful to save on memory usage when working with a large dataset.

	When set to `true`, the property `allItems` is an array of the emitted items.

	@default false
	*/
	stackAllItems?: boolean;
};

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- Null represents an empty search parameter value.
export type SearchParameters = Record<string, string | number | boolean | null | undefined>;

/**
Generic helper that wraps any assertion function to add context to error messages.
*/
function wrapAssertionWithContext(optionName: string, assertionFn: () => void): void {
	try {
		assertionFn();
	} catch (error) {
		if (error instanceof Error) {
			error.message = `Option '${optionName}': ${error.message}`;
		}

		throw error;
	}
}

/**
Helper function that wraps assert.any() to provide better error messages.
When assertion fails, it includes the option name in the error message.
*/
function assertAny(optionName: string, validators: Array<(value: unknown) => boolean>, value: unknown): void {
	wrapAssertionWithContext(optionName, () => {
		assert.any(validators, value);
	});
}

// A count. `Infinity` stays a valid "never" value.
function assertCount(optionName: string, value: unknown): void {
	if (value === Infinity) {
		return;
	}

	assertAny(optionName, [is.nonNegativeInteger], value);
}

/**
Helper function that wraps assert.plainObject() to provide better error messages.
When assertion fails, it includes the option name in the error message.
*/
function assertPlainObject(optionName: string, value: unknown): void {
	wrapAssertionWithContext(optionName, () => {
		assert.plainObject(value);
	});
}

export function isSameOrigin(previousUrl: URL, nextUrl: URL): boolean {
	return previousUrl.origin === nextUrl.origin
		&& getUnixSocketPath(previousUrl) === getUnixSocketPath(nextUrl);
}

export const crossOriginStripHeaders = ['host', 'cookie', 'cookie2', 'authorization', 'proxy-authorization'] as const;
const bodyHeaderNames = ['content-length', 'content-encoding', 'content-language', 'content-location', 'content-type', 'transfer-encoding', 'digest', 'content-digest', 'repr-digest', 'last-modified'] as const;

function usesUnixSocket(url: URL): boolean {
	return url.protocol === 'unix:' || getUnixSocketPath(url) !== undefined;
}

// Requests and prefix comparisons must use the same HTTP representation of Unix aliases.
export function normalizeUnixSocketUrl(url: URL): void {
	if (url.protocol === 'unix:') {
		url.href = `http://unix${url.pathname}${url.search}${url.hash}`;
	}
}

function hasCredentialInUrl(url: string | URL | undefined, credential: 'username' | 'password'): boolean {
	if (url instanceof URL) {
		return url[credential] !== '';
	}

	if (!is.string(url)) {
		return false;
	}

	try {
		// A credential-free base supports network-path references without inheriting credentials.
		return new URL(url, 'http://localhost')[credential] !== '';
	} catch {
		return false;
	}
}

export const hasExplicitCredentialInUrlChange = (changedState: StateMutations, url: URL | undefined, credential: 'username' | 'password'): boolean => (
	changedState.options.has(credential)
	|| ((changedState.options.has('url') || changedState.options.has('prefixUrl')) && url?.[credential] !== '')
);

export const hasBodyOptionChanged = (changedState: StateMutations): boolean => changedState.options.has('body') || changedState.options.has('json') || changedState.options.has('form');

// The URL parser leaves malformed percent-escapes untouched, so decoding must not throw.
function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

const hasProtocolSlashes = (value: string): boolean => /^[a-z][\d+\-.a-z]*:\/\//iv.test(value);

const hasHttpProtocolWithoutSlashes = (value: string): boolean => /^https?:(?!\/\/)/iv.test(value);

const hasUnixProtocolWithoutSlashes = (value: string): boolean => /^unix:/iv.test(value);

const isAbsoluteUrl = (url: string | URL): boolean => is.urlInstance(url) || (is.string(url) && (hasProtocolSlashes(url) || url.startsWith('//')));

const isSlashOrBackslash = (character: string): boolean => character === '/' || character === '\\';

const startsWithSchemeRelativeSeparators = (value: string): boolean => value.length > 1 && isSlashOrBackslash(value[0]!) && isSlashOrBackslash(value[1]!);

const stripLeadingC0ControlOrSpace = (value: string): string => {
	let index = 0;

	while (index < value.length && value.codePointAt(index)! <= 0x20) {
		index++;
	}

	return value.slice(index);
};

const removeAsciiTabOrNewline = (value: string): string => {
	let result = '';

	for (const character of value) {
		const codePoint = character.codePointAt(0)!;

		if (codePoint !== 0x09 && codePoint !== 0x0A && codePoint !== 0x0D) {
			result += character;
		}
	}

	return result;
};

const assertRelativeUrlIfNeeded = (options: Options, url: string | URL): void => {
	if (!options.prefixUrl || options.allowAbsoluteUrls) {
		return;
	}

	const normalizedUrl = is.string(url) ? stripLeadingC0ControlOrSpace(removeAsciiTabOrNewline(url)) : url;

	const isDisallowed = isAbsoluteUrl(normalizedUrl)
		|| (is.string(normalizedUrl) && (
			hasHttpProtocolWithoutSlashes(normalizedUrl)
			|| startsWithSchemeRelativeSeparators(normalizedUrl)
			|| (options.enableUnixSockets && hasUnixProtocolWithoutSlashes(normalizedUrl))
		));

	if (isDisallowed) {
		throw new Error('The `url` option must be relative when `allowAbsoluteUrls` is false and `prefixUrl` is set');
	}
};

export const assertUrlHasSameOriginAsPrefixUrlIfNeeded = (options: Options, url: URL): void => {
	if (!options.prefixUrl || options.allowAbsoluteUrls) {
		return;
	}

	let prefixUrl: URL;

	try {
		prefixUrl = new URL(options.prefixUrl);
	} catch {
		return;
	}

	normalizeUnixSocketUrl(prefixUrl);

	if (isSameOrigin(prefixUrl, url)) {
		return;
	}

	throw new Error('The `url` option must stay on the same origin as `prefixUrl` when `allowAbsoluteUrls` is false');
};

export type UrlPrefixBoundary = {
	url?: URL;
	prefixUrl?: string;
	allowAbsoluteUrls?: boolean;
};

export const getUrlPrefixBoundary = (options: Options): UrlPrefixBoundary => ({
	url: options.url instanceof URL ? new URL(options.url) : undefined,
	prefixUrl: options.prefixUrl,
	allowAbsoluteUrls: options.allowAbsoluteUrls,
});

export const hasUrlOrPrefixUrlBoundaryChanged = (options: Options, currentUrl: URL, previous: UrlPrefixBoundary): boolean => (
	currentUrl.href !== previous.url?.href
	|| options.prefixUrl !== previous.prefixUrl
	|| options.allowAbsoluteUrls !== previous.allowAbsoluteUrls
);

export function applyUrlOverride(options: Options, url: string | URL, {username, password, baseUrl}: {username?: string; password?: string; baseUrl?: URL} = {}): URL {
	assertRelativeUrlIfNeeded(options, url);

	if (is.string(url) && options.url) {
		const currentUrl = baseUrl ?? options.url;
		const resolvedUrl = new URL(url, currentUrl);

		// The socket path is part of the URL path, so a relative URL with `..` can move to a different socket.
		if (options.prefixUrl && !options.allowAbsoluteUrls && !isSameOrigin(currentUrl, resolvedUrl)) {
			throw new Error('The `url` option must stay on the same origin as `prefixUrl` when `allowAbsoluteUrls` is false');
		}

		url = resolvedUrl.href;
	}

	if (options.allowAbsoluteUrls) {
		options.prefixUrl = '';
		options.url = url;
	} else {
		const {allowAbsoluteUrls} = options;
		try {
			options.allowAbsoluteUrls = true;
			options.url = url;
		} finally {
			options.allowAbsoluteUrls = allowAbsoluteUrls;
		}
	}

	if (username !== undefined) {
		options.username = username;
	}

	if (password !== undefined) {
		options.password = password;
	}

	return options.url!;
}

function assertValidHeaderName(name: string): void {
	if (name.startsWith(':')) {
		throw new TypeError(`HTTP/2 pseudo-headers are not supported in \`options.headers\`: ${name}`);
	}

	// Assigning it would re-prototype the live headers object instead of adding a header.
	if (name === '__proto__') {
		throw new TypeError('The `__proto__` header name is not supported in `options.headers`');
	}
}

/**
Safely assign own properties from source to target, skipping `__proto__` to prevent prototype pollution from JSON.parse'd input.
*/
function safeObjectAssign<Target extends Record<string, unknown>, Source extends Record<string, unknown>>(target: Target, source: Source): void {
	for (const [key, value] of Object.entries(source)) {
		if (key === '__proto__') {
			continue;
		}

		Reflect.set(target, key, value);
	}
}

// `__proto__` is skipped like in `safeObjectAssign`, which never assigns it.
function assertKnownKeys(value: Record<string, unknown>, knownOptions: Record<string, unknown>, createError: (key: string) => Error): void {
	for (const key of Object.keys(value)) {
		if (key === '__proto__') {
			continue;
		}

		if (!Object.hasOwn(knownOptions, key)) {
			throw createError(key);
		}
	}
}

const isToughCookieJar = (cookieJar: PromiseCookieJar | ToughCookieJar): cookieJar is ToughCookieJar => cookieJar.setCookie.length === 4 && cookieJar.getCookieString.length === 0;

function validateSearchParameters(searchParameters: Record<string, unknown>): asserts searchParameters is SearchParameters {
	for (const [key, value] of Object.entries(searchParameters)) {
		if (key === '__proto__') {
			continue;
		}

		assertAny(`searchParams.${key}`, [is.string, is.number, is.boolean, is.null, is.undefined], value);
	}
}

/**
All parsing methods supported by Got.
*/
export type ResponseType = 'json' | 'buffer' | 'text';

type OptionsToSkip =
	| 'toJSON'
	| 'merge'
	| 'isHeaderExplicitlySet'
	| 'shouldCopyPipedHeader'
	| 'setPipedHeader'
	| 'getInternalHeaders'
	| 'setInternalHeader'
	| 'setGeneratedHeader'
	| 'deleteInternalHeader'
	| 'trackStateMutations'
	| 'clearBody'
	| 'resetUnchangedBodyHeaders'
	| 'clearUnchangedCookieHeader'
	| 'restoreCookieHeader'
	| 'syncCookieHeaderAfterMerge'
	| 'applyNextRequestMutations'
	| 'stripUnchangedCrossOriginState'
	| 'stripSensitiveHeaders'
	| 'mergeNextRequestOptions'
	| 'createNativeRequestOptions'
	| 'getRequestFunction'
	| 'freeze';

export type InternalsType = OverrideProperties<Except<Options, OptionsToSkip>, {
	// The storage keeps the not-yet-attached state; the getter always returns a live instance.
	searchParams: URLSearchParams | undefined;
}>;

export type OptionsError = NodeJS.ErrnoException & {options?: Options};

export type OptionsInit =
	OverrideProperties<Except<Partial<InternalsType>, 'hooks' | 'retry' | 'isStream'>, {
		url?: string | URL | undefined;
		prefixUrl?: string | URL | undefined;
		cache?: string | StorageAdapter | boolean | undefined;
		dnsCache?: DnsCacheLookup | boolean | undefined;

		// The getter always returns a live `URLSearchParams`, but the input keeps the write shape.
		searchParams?: string | SearchParameters | URLSearchParams | undefined;

		headers?: HeadersInit;
	}>
	& {
		hooks?: Partial<Hooks>;
		retry?: Partial<RetryOptions>;
		preserveHooks?: boolean;
	};

const globalCache = new Map();
const dnsCacheLookups = new WeakMap<DnsCacheLookup, LookupFunction>();
const adaptedDnsLookups = new WeakMap<LookupFunction, LookupFunction>();
let globalDnsCache: DnsCache;

const getGlobalDnsCache = (): DnsCache => {
	globalDnsCache ??= new DnsCache();
	return globalDnsCache;
};

// Node asks a lookup for every address when it selects a family itself, so a lookup written
// against the documented single-result shape has to be adapted.
const getAdaptedLookup = (lookup: LookupFunction): LookupFunction => {
	let adapted = adaptedDnsLookups.get(lookup);

	if (!adapted) {
		adapted = (hostname, options, callback) => {
			lookup(hostname, options, (error, address, family) => {
				if (error) {
					callback(error, address, family);
					return;
				}

				callback(null, options.all && !Array.isArray(address) ? [{address, family: family!}] : address, family);
			});
		};

		adaptedDnsLookups.set(lookup, adapted);
	}

	return adapted;
};

const getDnsCacheLookup = (cache: DnsCacheLookup): LookupFunction => {
	let lookup = dnsCacheLookups.get(cache);
	if (!lookup) {
		// Preserve the cache receiver and stable lookup identity for HTTP/2 session reuse.
		lookup = getAdaptedLookup((hostname, options, callback) => {
			cache.lookup(hostname, options, callback);
		});

		dnsCacheLookups.set(cache, lookup);
	}

	return lookup;
};

// Detects and wraps QuickLRU v7+ instances to make them compatible with the StorageAdapter interface
const wrapQuickLruIfNeeded = (value: any): any => {
	// Check if this is QuickLRU v7+ using Symbol.toStringTag and the evict method (added in v7)
	if (value?.[Symbol.toStringTag] === 'QuickLRU' && typeof value.evict === 'function') {
		// QuickLRU v7+ uses set(key, value, {maxAge: number}) but StorageAdapter expects set(key, value, ttl)
		// Wrap it to translate the interface
		return {
			get(key: string) {
				return value.get(key);
			},
			set(key: string, cacheValue: any, ttl?: number) {
				if (ttl === undefined) {
					value.set(key, cacheValue);
				} else {
					value.set(key, cacheValue, {maxAge: ttl});
				}

				return true;
			},
			delete(key: string) {
				return value.delete(key);
			},
			clear() {
				return value.clear();
			},
			has(key: string) {
				return value.has(key);
			},
		};
	}

	// QuickLRU v5 and other caches work as-is
	return value;
};

const defaultInternals: OverrideProperties<InternalsType, {
	username: string | undefined;
	password: string | undefined;
}> = {
	request: undefined,
	agent: {
		http: undefined,
		https: undefined,
		http2: undefined,
	},
	h2session: undefined,
	decompress: true,
	timeout: {
		connect: undefined,
		lookup: undefined,
		read: undefined,
		request: undefined,
		response: undefined,
		secureConnect: undefined,
		send: undefined,
		socket: undefined,
	},
	prefixUrl: '',
	body: undefined,
	form: undefined,
	json: undefined,
	cookieJar: undefined,
	ignoreInvalidCookies: false,
	searchParams: undefined,
	dnsLookup: undefined,
	dnsCache: undefined,
	context: {},
	hooks: {
		init: [],
		beforeRequest: [],
		beforeError: [],
		beforeRedirect: [],
		beforeRetry: [],
		beforeCache: [],
		afterResponse: [],
	},
	followRedirect: true,
	maxRedirects: 10,
	cache: undefined,
	throwHttpErrors: true,
	// Missing pending credentials preserve URL userinfo; empty strings explicitly clear it.
	username: undefined,
	password: undefined,
	http2: false,
	allowGetBody: false,
	allowAbsoluteUrls: true,
	copyPipedHeaders: false,
	headers: {
		'user-agent': 'got (https://github.com/sindresorhus/got)',
	},
	methodRewriting: false,
	dnsLookupIpVersion: undefined,
	parseJson: JSON.parse,
	stringifyJson: JSON.stringify,
	retry: {
		limit: 2,
		methods: [
			'GET',
			'PUT',
			'HEAD',
			'DELETE',
			'OPTIONS',
			'TRACE',
			'QUERY',
		],
		statusCodes: [
			408,
			413,
			429,
			500,
			502,
			503,
			504,
			521,
			522,
			524,
		],
		errorCodes: [
			'ETIMEDOUT',
			'ECONNRESET',
			'EADDRINUSE',
			'ECONNREFUSED',
			'EPIPE',
			'ENOTFOUND',
			'ENETUNREACH',
			'EAI_AGAIN',
		],
		maxRetryAfter: undefined,
		calculateDelay: ({computedValue}) => computedValue,
		backoffLimit: Infinity,
		noise: 100,
		enforceRetryRules: true,
	},
	localAddress: undefined,
	method: 'GET',
	createConnection: undefined,
	cacheOptions: {
		shared: undefined,
		cacheHeuristic: undefined,
		immutableMinTimeToLive: undefined,
		ignoreCargoCult: undefined,
	},
	https: {
		alpnProtocols: undefined,
		rejectUnauthorized: undefined,
		checkServerIdentity: undefined,
		serverName: undefined,
		certificateAuthority: undefined,
		key: undefined,
		certificate: undefined,
		passphrase: undefined,
		pfx: undefined,
		ciphers: undefined,
		honorCipherOrder: undefined,
		minVersion: undefined,
		maxVersion: undefined,
		signatureAlgorithms: undefined,
		tlsSessionLifetime: undefined,
		dhparam: undefined,
		ecdhCurve: undefined,
		certificateRevocationLists: undefined,
		secureOptions: undefined,
	},
	encoding: undefined,
	resolveBodyOnly: false,
	isStream: false,
	responseType: 'text',
	url: undefined,
	pagination: {
		transform(response: Response) {
			if (response.request.options.responseType === 'json') {
				return response.body as unknown[];
			}

			const body = response.request.options.responseType === 'buffer'
				? decodeUint8Array(response.body as Uint8Array, response.request.options.encoding)
				: response.body as string;

			return response.request.options.parseJson(body) as unknown[];
		},
		paginate({response}) {
			const rawLinkHeader = response.headers.link;
			if (typeof rawLinkHeader !== 'string' || rawLinkHeader.trim() === '') {
				return false;
			}

			const parsed = parseLinkHeader(rawLinkHeader);
			// The `rel` parameter is a space-separated list of relation types compared case-insensitively. See https://www.rfc-editor.org/rfc/rfc8288#section-3.3
			// Ignore links with an anchor instead of changing their context (RFC 8288, section 3.2).
			const next = parsed.find(entry => {
				if (Object.hasOwn(entry.parameters, 'anchor')) {
					return false;
				}

				let relation = entry.parameters.rel;
				if (relation?.startsWith('"') && relation.endsWith('"')) {
					relation = relation.slice(1, -1).replaceAll(/\\(?<character>.)/gv, '$<character>');
				}

				return relation?.toLowerCase().split(/\s+/v).includes('next');
			});

			if (next) {
				const currentUrl = response.request.options.url!;
				const nextUrl = new URL(next.reference, currentUrl);
				normalizeUnixSocketUrl(nextUrl);
				const nextUnixSocketPath = getUnixSocketPath(nextUrl);

				// The server controls this URL, so like a redirect, it must not switch to a different local socket.
				if (nextUnixSocketPath !== undefined && nextUnixSocketPath !== getUnixSocketPath(currentUrl)) {
					throw new Error('Cannot paginate to UNIX socket');
				}

				return {
					url: next.reference,
				};
			}

			return false;
		},
		filter: () => true,
		shouldContinue: () => true,
		countLimit: Infinity,
		backoff: 0,
		requestLimit: 10_000,
		stackAllItems: false,
	},
	setHost: true,
	maxHeaderSize: undefined,
	signal: undefined,
	enableUnixSockets: false,
	strictContentLength: true,
};

const cloneHeaderValue = (value: HeadersInit[string]): Headers[string] => {
	if (Array.isArray(value)) {
		return [...value];
	}

	return typeof value === 'number' ? String(value) : value;
};

// `__proto__` is skipped so a `JSON.parse`d headers object cannot become a request header.
const cloneHeaders = (headers: HeadersInit): Headers => Object.fromEntries(Object.entries(headers).filter(([name]) => name !== '__proto__').map(([name, value]) => [name, cloneHeaderValue(value)]));

// TLS option lists and key/PFX descriptors must not be shared between requests.
const cloneHttps = (https: HttpsOptions): HttpsOptions => Object.fromEntries(Object.entries(https).map(([key, value]) => [key, Array.isArray(value) ? value.map(item => is.plainObject(item) ? {...item} : item) : value]));

const cloneInternals = (internals: typeof defaultInternals) => {
	const {hooks, retry} = internals;

	const result: typeof defaultInternals = {
		...internals,
		url: internals.url ? new URL(internals.url) : undefined,
		context: {...internals.context},
		cacheOptions: {...internals.cacheOptions},
		https: cloneHttps(internals.https),
		agent: {...internals.agent},
		headers: cloneHeaders(internals.headers),
		retry: {
			...retry,
			errorCodes: [...retry.errorCodes!],
			methods: [...retry.methods!],
			statusCodes: [...retry.statusCodes!],
		},
		timeout: {...internals.timeout},
		hooks: Object.fromEntries(Object.entries(hooks).map(([event, handlers]) => [event, [...handlers]])) as Hooks,
		searchParams: internals.searchParams ? new URLSearchParams(internals.searchParams) : undefined,
		pagination: {...internals.pagination},
	};

	return result;
};

export const cloneRawOptions = <OptionsType extends OptionsInit>(raw: OptionsType): OptionsType => {
	// Capture getters once so nested cloning uses one coherent options snapshot.
	const result: OptionsType = {...raw};
	// Nested option groups and separately inspected follow-up controls also support non-enumerable own properties.
	for (const key of ['https', 'context', 'cacheOptions', 'agent', 'timeout', 'pagination', 'headers', 'retry', 'hooks', 'searchParams', 'url', 'preserveHooks'] as const) {
		if (Object.hasOwn(result, key) || !Object.hasOwn(raw, key)) {
			continue;
		}

		const value = raw[key];
		if (key === 'url' || key === 'preserveHooks' || is.object(value) || (key === 'searchParams' && value)) {
			Reflect.set(result, key, value);
		}
	}

	// The result is a copy that is meant to be filled in, so assigning onto it is the point.

	if (Object.hasOwn(result, 'https') && is.object(result.https)) {
		result.https = cloneHttps(result.https);
	}

	for (const key of ['context', 'cacheOptions', 'agent', 'timeout', 'pagination'] as const) {
		if (Object.hasOwn(result, key) && is.object(result[key])) {
			result[key] = {...result[key]};
		}
	}

	if (Object.hasOwn(result, 'headers') && is.object(result.headers)) {
		result.headers = cloneHeaders(result.headers);
	}

	if (Object.hasOwn(result, 'retry') && is.object(result.retry)) {
		const sourceRetry = result.retry;
		const retry = {...sourceRetry};
		result.retry = retry;

		for (const key of ['errorCodes', 'methods', 'statusCodes'] as const) {
			const value = Object.hasOwn(retry, key) ? retry[key] : sourceRetry[key];
			if (is.array(value)) {
				Reflect.set(retry, key, [...value]);
			}
		}
	}

	if (Object.hasOwn(result, 'hooks') && is.object(result.hooks)) {
		const sourceHooks = result.hooks;
		const hooks = {...sourceHooks};
		result.hooks = hooks;

		for (const event of Object.keys(defaultInternals.hooks) as Array<keyof Hooks>) {
			const handlers = Object.hasOwn(hooks, event) ? hooks[event] : sourceHooks[event];

			if (is.array(handlers)) {
				// Reflect.set retains the hook-name correlation that a union index cannot express.
				Reflect.set(hooks, event, [...handlers]);
			}
		}
	}

	const {searchParams} = result;
	if (Object.hasOwn(result, 'searchParams') && searchParams) {
		if (is.string(searchParams)) {
			result.searchParams = searchParams;
		} else if (searchParams instanceof URLSearchParams) {
			result.searchParams = new URLSearchParams(searchParams);
		} else {
			// A `URL`, `Map` or `Set` is an object without enumerable own keys, so it has to be
			// rejected before the spread turns it into an empty object.
			assertPlainObject('searchParams', searchParams);
			result.searchParams = {...searchParams};
		}
	}

	return result;
};

// The HTTP/2 client uses one timer for these phases, so the smallest value decides both when
// it fires and which phase the resulting error reports. Delays Node.js cannot arm mean no
// constraint and are excluded instead of winning the minimum.
const getHttp2Timeout = (internals: typeof defaultInternals, url: URL): {timeout: number; phase: 'lookup' | 'connect' | 'secureConnect' | 'request'} | undefined => {
	const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
	// IP literals and UNIX sockets have no DNS lookup phase.
	const lookupTimeout = usesUnixSocket(url) || isIP(hostname) !== 0 ? undefined : internals.timeout.lookup;
	const delays: Array<['lookup' | 'connect' | 'secureConnect' | 'request', number]> = [
		['lookup', lookupTimeout],
		['connect', internals.timeout.connect],
		['secureConnect', internals.timeout.secureConnect],
		['request', internals.timeout.request],
	].filter((entry): entry is ['lookup' | 'connect' | 'secureConnect' | 'request', number] => typeof entry[1] === 'number' && isArmableTimerDelay(entry[1]));

	if (delays.length === 0) {
		return undefined;
	}

	let lowest = delays[0]!;

	for (const entry of delays) {
		if (entry[1] < lowest[1]) {
			lowest = entry;
		}
	}

	return {timeout: lowest[1], phase: lowest[0]};
};

const usesHttp2Alpn = (internals: typeof defaultInternals, url: URL): boolean => {
	const usesCustomHttpsAgent = internals.agent.https !== undefined
		&& internals.agent.https !== false
		&& internals.createConnection === undefined;

	return internals.http2
		&& url.protocol === 'https:'
		&& !internals.h2session
		&& !usesCustomHttpsAgent;
};

const trackReplacedHeaderMutations = (trackedStateMutations: StateMutations | undefined, previousHeaders: Headers, nextHeaders: Headers): void => {
	if (!trackedStateMutations) {
		return;
	}

	for (const header of new Set([...Object.keys(previousHeaders), ...Object.keys(nextHeaders)])) {
		if (previousHeaders[header] !== nextHeaders[header]) {
			trackedStateMutations.headers.add(header);
		}
	}
};

const init = (options: OptionsInit, withOptions: OptionsInit, self: Options): void => {
	const initHooks = options.hooks?.init;
	if (initHooks) {
		for (const hook of initHooks) {
			hook(withOptions, self);
		}
	}
};

// Keys never merged: got.extend() internals, url (passed as first arg), control flags, security
const nonMergeableKeys: ReadonlySet<string> = new Set(['mutableDefaults', 'handlers', 'url', 'preserveHooks', 'isStream', '__proto__']);
// Options where an explicit `undefined` resets the inherited value instead of keeping it.
const resettableByUndefined: ReadonlySet<string> = new Set(['searchParams', 'cookieJar']);

// Whether the options supply a body, JSON, or form payload explicitly.
const hasExplicitBodyOption = (options: OptionsInit): boolean =>
	(Object.hasOwn(options, 'body') && options.body !== undefined)
	|| (Object.hasOwn(options, 'json') && options.json !== undefined)
	|| (Object.hasOwn(options, 'form') && options.form !== undefined);

export default class Options {
	readonly #internals: typeof defaultInternals;
	#headersProxy: Headers;
	#merging = false;
	readonly #init: OptionsInit[];
	readonly #explicitHeaders: Set<string>;
	#trackedStateMutations?: StateMutations;

	constructor(input?: string | URL | OptionsInit, options?: OptionsInit, defaults?: Options) {
		assertAny('input', [is.string, is.urlInstance, is.object, is.undefined], input);
		assertAny('options', [is.object, is.undefined], options);
		assertAny('defaults', [is.object, is.undefined], defaults);

		if (input instanceof Options || options instanceof Options) {
			throw new TypeError('The defaults must be passed as the third argument');
		}

		if (defaults) {
			this.#internals = cloneInternals(defaults.#internals);
			this.#init = [...defaults.#init];
			this.#explicitHeaders = new Set(defaults.#explicitHeaders);
		} else {
			this.#internals = cloneInternals(defaultInternals);
			this.#init = [];
			this.#explicitHeaders = new Set();
		}

		this.#headersProxy = this.#createHeadersProxy();

		// This rule allows `finally` to be considered more important.
		// Meaning no matter the error thrown in the `try` block,
		// if `finally` throws then the `finally` error will be thrown.
		//
		// Yes, we want this. If we set `url` first, then the `url.searchParams`
		// would get merged. Instead we set the `searchParams` first, then
		// `url.searchParams` is overwritten as expected.
		//
		/* eslint-disable no-unsafe-finally -- `finally` is used intentionally here to ensure `url` is always set last, overwriting any merged searchParams */
		try {
			if (is.plainObject(input)) {
				// The plain object carries the url, so one in the second argument would be
				// silently ignored, the same conflict the string input reports.
				if (options?.url !== undefined) {
					throw new TypeError('The `url` option is mutually exclusive with the `input` argument');
				}

				try {
					this.merge(input);
					this.merge(options);
				} finally {
					this.url = input.url;
				}
			} else {
				try {
					this.merge(options);
				} finally {
					if (options?.url !== undefined) {
						if (input === undefined) {
							this.url = options.url;
						} else {
							throw new TypeError('The `url` option is mutually exclusive with the `input` argument');
						}
					} else if (input !== undefined) {
						this.url = input;
					}
				}
			}
		} catch (error) {
			const optionsError = normalizeError(error) as OptionsError;
			optionsError.options = this;

			throw optionsError;
		}
		/* eslint-enable no-unsafe-finally */
	}

	merge(options?: OptionsInit | Options) {
		if (!options) {
			return;
		}

		// Reject before init hooks or mutation tracking can change an immutable target.
		if (Object.isFrozen(this.#internals)) {
			throw new TypeError('Cannot merge options into a frozen instance');
		}

		if (options instanceof Options) {
			// Create a copy of the #init array to avoid infinite loop
			// when merging an Options instance with itself
			const initArray = [...options.#init];
			for (const init of initArray) {
				this.merge(init);
			}

			return;
		}

		options = cloneRawOptions(options);

		init(this, options, this);
		init(options, options, this);

		this.#merging = true;

		try {
			let push = false;

			for (const key of Object.keys(options)) {
				if (nonMergeableKeys.has(key)) {
					continue;
				}

				if (!optionNames.has(key)) {
					throw new Error(`Unexpected option: ${key}`);
				}

				// @ts-expect-error Type 'unknown' is not assignable to type 'never'.
				const value = options[key as keyof Options];
				if (value === undefined && !resettableByUndefined.has(key)) {
					continue;
				}

				// @ts-expect-error Type 'unknown' is not assignable to type 'never'.
				this[key as keyof Options] = value;

				push = true;
			}

			if (push) {
				this.#init.push(options);
			}
		} finally {
			this.#merging = false;
		}
	}

	/**
	Custom request function.

	Returning `undefined` (or resolving to `undefined`) will fall back to Got's native request implementation.

	An asynchronous function that returns a `ClientRequest` must resolve before its `response` event. If the function waits for a response, return the `IncomingMessage` instead and do not also invoke the supplied response callback. Responses returned directly bypass Got's cache storage.

	@default Got's built-in HTTP/1.1 or HTTP/2 request implementation

	@example
	```
	import https from 'node:https';
	import {once} from 'node:events';
	import got from 'got';

	await got('https://example.com', {
		async request(url, options) {
			const request = https.get(url, options);
			const [response] = await once(request, 'response');
			return response;
		}
	});
	```
	*/
	get request(): RequestFunction | undefined {
		return this.#internals.request;
	}

	set request(value: RequestFunction | undefined) {
		assertAny('request', [is.function, is.undefined], value);

		this.#internals.request = value;
	}

	/**
	An object representing `http`, `https` and `http2` keys for [`http.Agent`](https://nodejs.org/api/http.html#http_class_http_agent), [`https.Agent`](https://nodejs.org/api/https.html#https_class_https_agent), and Got's internal HTTP/2 session pool.
	This is necessary because a request to one protocol might redirect to another.
	In such a scenario, Got will switch over to the right protocol agent for you.
	When `http2` is enabled, a custom `agent.https` instance makes Got use the native HTTP/1.1 request path because Got's built-in HTTP/2 session pool does not support custom HTTPS agents.

	If a key is not present, it will default to a global agent.

	@example
	```
	import got from 'got';
	import HttpAgent from 'agentkeepalive';

	const {HttpsAgent} = HttpAgent;

	await got('https://sindresorhus.com', {
		agent: {
			http: new HttpAgent(),
			https: new HttpsAgent()
		}
	});
	```
	*/
	get agent(): Agents {
		return this.#internals.agent;
	}

	set agent(value: Agents) {
		assertPlainObject('agent', value);

		for (const key of Object.keys(value)) {
			if (key === '__proto__') {
				continue;
			}

			if (!Object.hasOwn(defaultInternals.agent, key)) {
				throw new TypeError(`Unexpected agent option: ${key}`);
			}

			const validators = key === 'http2'
				? [is.undefined, (v: unknown) => v === false]
				: [is.object, is.undefined, (v: unknown) => v === false];

			assertAny(`agent.${key}`, validators, value[key as keyof Agents]);
		}

		this.#mergeOrReplace('agent', value);
	}

	get h2session(): ClientHttp2Session | undefined {
		return this.#internals.h2session;
	}

	set h2session(value: ClientHttp2Session | undefined) {
		assertAny('h2session', [is.object, is.undefined], value);

		this.#internals.h2session = value;
	}

	/**
	Decompress the response automatically.

	This will set the `accept-encoding` header to `gzip, deflate, br` unless you set it yourself.

	If this is disabled, a compressed response is returned as a `Uint8Array`.
	This may be useful if you want to handle decompression yourself or stream the raw compressed data.

	When decoding, `identity` and empty list elements are ignored. Unsupported codings are not decoded; a list with more than five codings throws a `RequestError` to prevent resource exhaustion. The error's `response` has no `body` or `rawBody`.

	@default true
	*/
	get decompress(): boolean {
		return this.#internals.decompress;
	}

	set decompress(value: boolean) {
		assert.boolean(value);

		this.#internals.decompress = value;
	}

	/**
	Milliseconds to wait for the server to end the response before aborting the request with `got.TimeoutError` error (a.k.a. `request` property).
	By default, there's no timeout.

	This also accepts an `object` with the following fields to constrain the duration of each phase of the request lifecycle:

	- `lookup` starts when a socket is assigned and ends when the hostname has been resolved.
		Does not apply when using a Unix domain socket.
	- `connect` starts when `lookup` completes (or when the socket is assigned if lookup does not apply to the request) and ends when the socket is connected.
	- `secureConnect` starts when `connect` completes and ends when the handshaking process completes (HTTPS only).
	- `socket` starts when the socket is connected. See [request.setTimeout](https://nodejs.org/api/http.html#http_request_settimeout_timeout_callback).
	- `response` starts when the request has been written to the socket and ends when the response headers are received.
	- `send` starts when the socket is connected and ends with the request has been written to the socket.
	- `request` starts when the request is initiated and ends when the response's end event fires.
	*/
	get timeout(): Delays {
		// We always return `Delays` here.
		// It has to be `Delays | number`, otherwise TypeScript will error because the getter and the setter have incompatible types.
		return this.#internals.timeout;
	}

	set timeout(value: Delays) {
		assertPlainObject('timeout', value);

		for (const key of Object.keys(value)) {
			if (key === '__proto__') {
				continue;
			}

			if (!Object.hasOwn(defaultInternals.timeout, key)) {
				throw new Error(`Unexpected timeout option: ${key}`);
			}

			assertAny(`timeout.${key}`, [is.number, is.undefined], value[key as keyof Delays]);
		}

		this.#mergeOrReplace('timeout', value);
	}

	/**
	When specified, `prefixUrl` will be prepended to relative string `url` input.
	The prefix must be an absolute URL, since Got has no base to resolve it against. It must not contain a query string or a fragment.
	A trailing slash `/` is optional - one will be added automatically.

	__Note__: Absolute string URLs and URL instances bypass `prefixUrl` by default. Other instance defaults, including headers, still apply. For untrusted URLs, set `allowAbsoluteUrls` to `false`.

	__Note__: Got cannot know which custom headers are sensitive. If you use headers like `x-api-key`, only pass trusted URLs or use `allowAbsoluteUrls: false`.

	__Note__: Leading slashes in `input` are disallowed when using this option to enforce consistency and avoid confusion.
	For example, when the prefix URL is `https://example.com/foo` and the input is `/bar`, there's ambiguity whether the resulting URL would become `https://example.com/foo/bar` or `https://example.com/bar`.
	The latter is used by browsers.

	__Tip__: Useful when used with `got.extend()` to create niche-specific Got instances.

	__Tip__: You can change `prefixUrl` using hooks as long as the URL still includes the `prefixUrl`.
	If the URL doesn't include it anymore, it will throw.

	@example
	```
	import got from 'got';

	await got('unicorn', {prefixUrl: 'https://cats.com'});
	//=> 'https://cats.com/unicorn'

	const instance = got.extend({
		prefixUrl: 'https://google.com'
	});

	await instance('unicorn', {
		hooks: {
			beforeRequest: [
				options => {
					options.prefixUrl = 'https://cats.com';
				}
			]
		}
	});
	//=> 'https://cats.com/unicorn'
	```
	*/
	get prefixUrl(): string {
		// The stored prefix is always a string.
		// The setter accepts URL inputs and normalizes them before storage.
		return this.#internals.prefixUrl;
	}

	set prefixUrl(value: string | URL) {
		assertAny('prefixUrl', [is.string, is.urlInstance], value);

		if (Object.isFrozen(this.#internals)) {
			throw new TypeError('Cannot assign to read only option `prefixUrl`');
		}

		if (value === '') {
			this.#internals.prefixUrl = '';
			return;
		}

		value = value.toString();
		const normalizedValue = stripLeadingC0ControlOrSpace(removeAsciiTabOrNewline(value));

		if (hasProtocolSlashes(normalizedValue) || hasUnixProtocolWithoutSlashes(normalizedValue)) {
			// The prefix is concatenated with the path, so a query or a fragment would swallow it.
			// A scheme-relative prefix has no base to parse against and fails at request time.
			const prefix = new URL(value);
			// The search and hash getters omit bare delimiters, but those still swallow the path.
			if (prefix.href.includes('?') || prefix.href.includes('#')) {
				throw new TypeError('The `prefixUrl` option must not contain a query string or a fragment');
			}
		}

		if (!value.endsWith('/')) {
			value += '/';
		}

		if (this.#internals.prefixUrl && this.#internals.url) {
			const {url} = this.#internals;
			const previousUrl = new URL(url);
			const {username, password} = url;
			const urlWithoutCredentials = new URL(url);
			urlWithoutCredentials.username = '';
			urlWithoutCredentials.password = '';
			let prefixUrlWithoutCredentials = this.#internals.prefixUrl;

			let hasNewPrefixCredentials = false;

			if (isAbsoluteUrl(normalizedValue) || hasUnixProtocolWithoutSlashes(normalizedValue)) {
				const nextPrefixUrl = new URL(value);
				hasNewPrefixCredentials = nextPrefixUrl.username !== '' || nextPrefixUrl.password !== '';
			}

			const normalizedPrefixUrl = stripLeadingC0ControlOrSpace(removeAsciiTabOrNewline(prefixUrlWithoutCredentials));
			if (isAbsoluteUrl(normalizedPrefixUrl) || hasUnixProtocolWithoutSlashes(normalizedPrefixUrl)) {
				const prefixUrl = new URL(this.#internals.prefixUrl);
				normalizeUnixSocketUrl(prefixUrl);
				prefixUrl.username = '';
				prefixUrl.password = '';
				prefixUrlWithoutCredentials = prefixUrl.href;
			}

			if (!urlWithoutCredentials.href.startsWith(prefixUrlWithoutCredentials)) {
				throw new Error('The `url` option must include the `prefixUrl` option');
			}

			url.href = value + urlWithoutCredentials.href.slice(prefixUrlWithoutCredentials.length);
			normalizeUnixSocketUrl(url);
			const isSameOriginUrl = isSameOrigin(previousUrl, url);

			if (username && !url.username && isSameOriginUrl && !hasNewPrefixCredentials) {
				url.username = username;
			}

			if (password && !url.password && isSameOriginUrl && !hasNewPrefixCredentials) {
				url.password = password;
			}
		}

		this.#internals.prefixUrl = value;
		this.#trackedStateMutations?.options.add('prefixUrl');
	}

	/**
	__Note #1__: The `body` option cannot be used with the `json` or `form` option.

	__Note #2__: If you provide this option, `got.stream()` will be read-only.

	__Note #3__: If you provide a payload with the `GET` or `HEAD` method, it will throw a `TypeError` unless the method is `GET` and the `allowGetBody` option is set to `true`.

	__Note #4__: This option is not enumerable and will not be merged with the instance defaults.

	The `content-length` header will be automatically set if `body` is a `string` or an `ArrayBufferView` (including `Uint8Array`, other typed arrays, and `DataView`), and `content-length` and `transfer-encoding` are not manually set in `options.headers`.

	Since Got 12, the `content-length` is not automatically set when `body` is a `fs.createReadStream`.

	You can use `Iterable` and `AsyncIterable` objects as request body, including Web [`ReadableStream`](https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream):

	@example
	```
	import got from 'got';

	// Using an async generator
	async function* generateData() {
		yield 'Hello, ';
		yield 'world!';
	}

	await got.post('https://httpbin.org/anything', {
		body: generateData()
	});
	```
	*/
	get body(): string | Uint8Array | Readable | Generator | AsyncGenerator | Iterable<unknown> | AsyncIterable<unknown> | FormData | ArrayBufferView | undefined {
		return this.#internals.body;
	}

	set body(value: string | Uint8Array | Readable | Generator | AsyncGenerator | Iterable<unknown> | AsyncIterable<unknown> | FormData | ArrayBufferView | undefined) {
		assertAny('body', [is.string, is.buffer, is.nodeStream, is.generator, is.asyncGenerator, is.iterable, is.asyncIterable, ArrayBuffer.isView, is.undefined], value);

		if (is.nodeStream(value)) {
			assert.truthy(value.readable);
		}

		if (value !== undefined) {
			assert.undefined(this.#internals.form);
			assert.undefined(this.#internals.json);
		}

		this.#internals.body = value;
		this.#trackedStateMutations?.options.add('body');
	}

	/**
	The form body is converted to a query string using [`(new URLSearchParams(object)).toString()`](https://nodejs.org/api/url.html#url_constructor_new_urlsearchparams_obj).

	If the `Content-Type` header is not present, it will be set to `application/x-www-form-urlencoded`.

	__Note #1__: If you provide this option, `got.stream()` will be read-only.

	__Note #2__: This option is not enumerable and will not be merged with the instance defaults.
	*/
	get form(): Record<string, any> | undefined {
		return this.#internals.form;
	}

	set form(value: Record<string, any> | undefined) {
		assertAny('form', [is.plainObject, is.undefined], value);

		if (value !== undefined) {
			assert.undefined(this.#internals.body);
			assert.undefined(this.#internals.json);
		}

		this.#internals.form = value;
		this.#trackedStateMutations?.options.add('form');
	}

	/**
	JSON request body. If the `content-type` header is not set, it will be set to `application/json`.

	__Important__: This option only affects the request body you send to the server. To parse the response as JSON, you must either call `.json()` on the promise or set `responseType: 'json'` in the options.

	__Note #1__: If you provide this option, `got.stream()` will be read-only.

	__Note #2__: This option is not enumerable and will not be merged with the instance defaults.
	*/
	get json(): unknown {
		return this.#internals.json;
	}

	set json(value: unknown) {
		if (value !== undefined) {
			assert.undefined(this.#internals.body);
			assert.undefined(this.#internals.form);
		}

		this.#internals.json = value;
		this.#trackedStateMutations?.options.add('json');
	}

	/**
	The URL to request, as a string or a [WHATWG `URL`](https://nodejs.org/api/url.html#url_class_url).

	Pass it as the first argument to `got(url, options)`. Setting `url` inside an options object is not supported.

	Properties from `options` will override properties in the parsed `url`.

	If no protocol is specified, it will throw a `TypeError`.

	__Note__: The query string is **not** parsed as search params.

	@example
	```
	await got('https://example.com/?query=a b'); //=> https://example.com/?query=a%20b
	await got('https://example.com/', {searchParams: {query: 'a b'}}); //=> https://example.com/?query=a+b

	// The query string is overridden by `searchParams`
	await got('https://example.com/?query=a b', {searchParams: {query: 'a b'}}); //=> https://example.com/?query=a+b
	```
	*/
	get url(): URL | undefined {
		const {url} = this.#internals;
		// A frozen instance must not expose a writable URL internal slot.
		return url !== undefined && Object.isFrozen(this.#internals) ? new URL(url) : url;
	}

	set url(value: string | URL | undefined) {
		assertAny('url', [is.string, is.urlInstance, is.undefined], value);

		if (value === undefined) {
			this.#internals.url = undefined;
			this.#trackedStateMutations?.options.add('url');
			return;
		}

		if (is.string(value) && value.startsWith('/')) {
			throw new Error('`url` must not start with a slash');
		}

		const valueString = value.toString();
		const normalizedValue = is.string(value) ? stripLeadingC0ControlOrSpace(removeAsciiTabOrNewline(value)) : value;

		if (
			is.string(normalizedValue)
			&& !this.prefixUrl
			// The URL parser strips leading C0 control characters and spaces, so the guard has
			// to see the normalized string or whitespace would smuggle a protocol past it.
			&& hasHttpProtocolWithoutSlashes(normalizedValue)
		) {
			throw new Error('`url` protocol must be followed by `//`');
		}

		// Detect if URL is already absolute.
		const isAbsolute = isAbsoluteUrl(normalizedValue);
		assertRelativeUrlIfNeeded(this, value);

		// Only concatenate prefixUrl if the URL is relative
		const urlString = isAbsolute ? valueString : `${this.prefixUrl}${valueString}`;
		const url = new URL(urlString);

		// Validate before storing, so a rejected url never stays on the instance.
		if (usesUnixSocket(url) && !this.#internals.enableUnixSockets) {
			throw new Error('Using UNIX domain sockets but option `enableUnixSockets` is not enabled');
		}

		normalizeUnixSocketUrl(url);

		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			const error: NodeJS.ErrnoException = new Error(`Unsupported protocol: ${url.protocol}`);
			error.code = 'ERR_UNSUPPORTED_PROTOCOL';

			throw error;
		}

		// The socket path is part of the URL path, so a relative URL with `..` can move to a different socket.
		assertUrlHasSameOriginAsPrefixUrlIfNeeded(this, url);

		this.#internals.url = url;
		this.#trackedStateMutations?.options.add('url');

		if (this.#internals.username !== undefined) {
			url.username = this.#internals.username;
			this.#internals.username = undefined;
		}

		if (this.#internals.password !== undefined) {
			url.password = this.#internals.password;
			this.#internals.password = undefined;
		}

		if (this.#internals.searchParams) {
			url.search = this.#internals.searchParams.toString();
			this.#internals.searchParams = undefined;
		}
	}

	/**
	Cookie support. You don't have to care about parsing or how to store them.

	__Note__: If you provide this option, `options.headers.cookie` will be overridden.
	*/
	get cookieJar(): PromiseCookieJar | ToughCookieJar | undefined {
		return this.#internals.cookieJar;
	}

	set cookieJar(value: PromiseCookieJar | ToughCookieJar | undefined) {
		assertAny('cookieJar', [is.object, is.undefined], value);

		if (value === undefined) {
			this.#internals.cookieJar = undefined;
			return;
		}

		const {setCookie, getCookieString} = value;

		assert.function(setCookie);
		assert.function(getCookieString);

		/* istanbul ignore next: Horrible `tough-cookie` v3 check */
		if (isToughCookieJar(value)) {
			this.#internals.cookieJar = {
				setCookie: promisify(value.setCookie.bind(value)),
				getCookieString: promisify(value.getCookieString.bind(value)),
			};
		} else {
			this.#internals.cookieJar = value;
		}
	}

	/**
	You can abort the `request` using [`AbortController`](https://developer.mozilla.org/en-US/docs/Web/API/AbortController).

	@example
	```
	import got from 'got';

	const abortController = new AbortController();

	const request = got('https://httpbin.org/anything', {
		signal: abortController.signal
	});

	setTimeout(() => {
		abortController.abort();
	}, 100);
	```
	*/
	get signal(): AbortSignal | undefined {
		return this.#internals.signal;
	}

	set signal(value: AbortSignal | undefined) {
		assertAny('signal', [is.object, is.undefined], value);

		this.#internals.signal = value;
	}

	/**
	Ignore invalid cookies instead of throwing an error.
	Only useful when the `cookieJar` option has been set. Not recommended.

	@default false
	*/
	get ignoreInvalidCookies(): boolean {
		return this.#internals.ignoreInvalidCookies;
	}

	set ignoreInvalidCookies(value: boolean) {
		assert.boolean(value);

		this.#internals.ignoreInvalidCookies = value;
	}

	/**
	Query string that will be added to the request URL.
	This will override the query string in `url`.

	If you need to pass in an array, you can do it using a `URLSearchParams` instance.

	@example
	```
	import got from 'got';

	const searchParams = new URLSearchParams([['key', 'a'], ['key', 'b']]);

	await got('https://example.com', {searchParams});

	console.log(searchParams.toString());
	//=> 'key=a&key=b'
	```
	*/
	get searchParams(): URLSearchParams {
		if (Object.isFrozen(this.#internals)) {
			// A frozen instance is read-only, so a copy is handed out. Writing to it is
			// discarded instead of reaching the live parameters or the url they belong to.
			const {url} = this.#internals;
			return new URLSearchParams(url ? url.searchParams : this.#internals.searchParams);
		}

		if (this.#internals.url) {
			return this.#internals.url.searchParams;
		}

		this.#internals.searchParams ??= new URLSearchParams();

		return this.#internals.searchParams;
	}

	set searchParams(value: string | SearchParameters | URLSearchParams | undefined) {
		assertAny('searchParams', [is.string, is.object, is.undefined], value);

		// A frozen instance is read-only, and the url it holds is part of that state. Without
		// this the assignment below would rewrite the query string of a frozen url instead of
		// failing like every other frozen option does.
		if (Object.isFrozen(this.#internals)) {
			throw new TypeError('Cannot assign to read only option `searchParams`');
		}

		const {url} = this.#internals;

		if (value === undefined) {
			this.#internals.searchParams = undefined;

			if (url) {
				url.search = '';
			}

			return;
		}

		const searchParameters = this.searchParams;
		let updated;

		if (is.string(value) || value instanceof URLSearchParams) {
			// A `URLSearchParams` is cloned so the caller-owned object is not stored by reference.
			updated = new URLSearchParams(value);
		} else {
			// A `URL`, `Map` or `Set` is an object without enumerable own keys, which would
			// silently erase the query string instead of being reported.
			assertPlainObject('searchParams', value);
			validateSearchParameters(value);

			updated = new URLSearchParams();

			for (const [key, entry] of Object.entries(value)) {
				if (key === '__proto__') {
					continue;
				}

				if (entry === null) {
					updated.append(key, '');
				} else if (entry === undefined) {
					searchParameters.delete(key);
				} else {
					updated.append(key, entry as string);
				}
			}
		}

		if (this.#merging) {
			// These keys will be replaced
			for (const key of updated.keys()) {
				searchParameters.delete(key);
			}

			for (const [key, value] of updated) {
				searchParameters.append(key, value);
			}
		} else if (url) {
			// Overrides the query string in the URL.
			url.search = updated.toString();
		} else {
			this.#internals.searchParams = updated;
		}
	}

	get dnsLookup(): LookupFunction | undefined {
		return this.#internals.dnsLookup;
	}

	set dnsLookup(value: LookupFunction | undefined) {
		assertAny('dnsLookup', [is.function, is.undefined], value);

		this.#internals.dnsLookup = value;
	}

	/**
	A DNS cache instance used for making DNS lookups.
	Useful when making lots of requests to different *public* hostnames.
	Set to `true` to use Got's shared DNS cache.
	When using `got.extend()`, set to `false` to opt out of a DNS cache configured by the parent instance.

	Got's built-in DNS cache uses `dns.resolve4(…)` and `dns.resolve6(…)` under the hood and falls back to `dns.lookup(…)` when no DNS records are found, which may lead to additional delay.
	Because it resolves A and AAAA records separately, it cannot preserve OS-specific `verbatim` address ordering from `dns.lookup(…)`.
	If present, `clear(hostname?)` can be called by user code to clear cached entries.

	__Note__: This should stay disabled when making requests to internal hostnames such as `localhost`, `database.local` etc.

	@default undefined
	*/
	get dnsCache(): DnsCacheLookup | undefined {
		return this.#internals.dnsCache;
	}

	set dnsCache(value: DnsCacheLookup | boolean | undefined) {
		assertAny('dnsCache', [is.object, is.boolean, is.undefined], value);

		if (value === true) {
			this.#internals.dnsCache = getGlobalDnsCache();
		} else if (value === false) {
			this.#internals.dnsCache = undefined;
		} else {
			if (value !== undefined) {
				assertAny('dnsCache.lookup', [is.function], value.lookup);
				assertAny('dnsCache.clear', [is.function, is.undefined], value.clear);
			}

			this.#internals.dnsCache = value;
		}
	}

	/**
	User data. `context` is shallow merged and enumerable. If it contains non-enumerable properties they will NOT be merged.

	@example
	```
	import got from 'got';

	const instance = got.extend({
		hooks: {
			beforeRequest: [
				options => {
					if (!options.context || !options.context.token) {
						throw new Error('Token required');
					}

					options.headers.token = options.context.token;
				}
			]
		}
	});

	const context = {
		token: 'secret'
	};

	const response = await instance('https://httpbin.org/headers', {context});

	// Let's see the headers
	console.log(response.body);
	```
	*/
	get context(): Record<string, unknown> {
		return this.#internals.context;
	}

	set context(value: Record<string, unknown>) {
		assert.object(value);

		this.#mergeOrReplace('context', value);
	}

	/**
	Hooks allow modifications during the request lifecycle.
	Hook functions may be async and are run serially.
	*/
	get hooks(): Hooks {
		return this.#internals.hooks;
	}

	set hooks(value: Hooks) {
		assert.object(value);

		for (const knownHookEvent of Object.keys(value)) {
			if (knownHookEvent === '__proto__') {
				continue;
			}

			if (!Object.hasOwn(this.#internals.hooks, knownHookEvent)) {
				throw new Error(`Unexpected hook event: ${knownHookEvent}`);
			}

			const typedKnownHookEvent = knownHookEvent as keyof Hooks;
			const hooks = value[typedKnownHookEvent];

			assertAny(`hooks.${knownHookEvent}`, [is.array, is.undefined], hooks);

			// An `undefined` value is ignored, matching every other option.
			if (!hooks) {
				continue;
			}

			for (const hook of hooks) {
				assert.function(hook);
			}

			if (this.#merging) {
				// @ts-expect-error Indexing by a widened `keyof Hooks` loses the correlation to `hooks`'s specific array type.
				this.#internals.hooks[typedKnownHookEvent].push(...hooks);
			} else {
				// @ts-expect-error Indexing by a widened `keyof Hooks` loses the correlation to `hooks`'s specific array type.
				this.#internals.hooks[knownHookEvent] = [...hooks];
			}
		}
	}

	/**
	Whether redirect responses should be followed automatically.

	Optionally, pass a function to dynamically decide based on the response object. The function is only called for 3xx responses, and an unchanged function is evaluated only once per response.

	Note that if a `303` is sent by the server in response to any request type (`POST`, `DELETE`, etc.), Got will automatically request the resource pointed to in the location header via `GET`.
	This is in accordance with [the spec](https://tools.ietf.org/html/rfc7231#section-6.4.4). You can optionally turn on this behavior also for other redirect codes - see `methodRewriting`.
	On cross-origin redirects, Got strips `host`, `cookie`, `cookie2`, `authorization`, and `proxy-authorization`. When a redirect rewrites the request to `GET`, Got also strips request body headers. Use `hooks.beforeRedirect` for app-specific sensitive headers.

	@default true
	*/
	get followRedirect(): boolean | ((response: PlainResponse) => boolean) {
		return this.#internals.followRedirect;
	}

	set followRedirect(value: boolean | ((response: PlainResponse) => boolean)) {
		assertAny('followRedirect', [is.boolean, is.function], value);

		this.#internals.followRedirect = value;
	}

	/**
	If exceeded, the request will be aborted and a `MaxRedirectsError` will be thrown.

	@default 10
	*/
	get maxRedirects(): number {
		return this.#internals.maxRedirects;
	}

	set maxRedirects(value: number) {
		assertCount('maxRedirects', value);

		this.#internals.maxRedirects = value;
	}

	/**
	A cache adapter instance for storing cached response data.

	@default undefined
	*/
	get cache(): string | StorageAdapter | undefined {
		return this.#internals.cache;
	}

	set cache(value: string | StorageAdapter | boolean | undefined) {
		assertAny('cache', [is.object, is.string, is.boolean, is.undefined], value);

		if (value === true) {
			this.#internals.cache = globalCache;
		} else if (value === false) {
			this.#internals.cache = undefined;
		} else {
			this.#internals.cache = wrapQuickLruIfNeeded(value);
		}
	}

	/**
	Determines if a `got.HTTPError` is thrown for unsuccessful responses.

	If this is disabled, requests that encounter an error status code will be resolved with the `response` instead of throwing.
	This may be useful if you are checking for resource availability and are expecting error responses.

	@default true
	*/
	get throwHttpErrors(): boolean {
		return this.#internals.throwHttpErrors;
	}

	set throwHttpErrors(value: boolean) {
		assert.boolean(value);

		this.#internals.throwHttpErrors = value;
	}

	get username(): string {
		return this.#getCredential('username');
	}

	set username(value: string) {
		assert.string(value);

		this.#setCredential('username', value);
	}

	get password(): string {
		return this.#getCredential('password');
	}

	set password(value: string) {
		assert.string(value);

		this.#setCredential('password', value);
	}

	/**
	If set to `true`, Got will additionally accept HTTP/2 requests.

	It will choose either HTTP/1.1 or HTTP/2 depending on the ALPN protocol. When a custom `agent.https` instance is set, Got uses that native HTTPS agent directly and skips HTTP/2 negotiation.

	__Note__: If `options.request` returns a request or response, it controls the transport and Got's HTTP/2 client is bypassed. Return `undefined` to fall back to Got's built-in transport.

	@default false

	@example
	```
	import got from 'got';

	const {headers} = await got('https://nghttp2.org/httpbin/anything', {http2: true});

	console.log(headers.via);
	//=> '2 nghttpx'
	```
	*/
	get http2(): boolean {
		return this.#internals.http2;
	}

	set http2(value: boolean) {
		assert.boolean(value);

		this.#internals.http2 = value;
	}

	/**
	Set this to `true` to allow sending body for the `GET` method.
	This option is only meant to interact with non-compliant servers when you have no other choice.

	__Note__: The [RFC 7231](https://tools.ietf.org/html/rfc7231#section-4.3.1) doesn't specify any particular behavior for the GET method having a payload, therefore __it's considered an [anti-pattern](https://en.wikipedia.org/wiki/Anti-pattern)__.

	@default false
	*/
	get allowGetBody(): boolean {
		return this.#internals.allowGetBody;
	}

	set allowGetBody(value: boolean) {
		assert.boolean(value);

		this.#internals.allowGetBody = value;
	}

	/**
	Allow absolute URLs to bypass `prefixUrl`.

	When set to `false` with `prefixUrl`, passing an absolute `url` will throw. This also rejects scheme-relative URL strings like `//example.com/path` in retry and pagination URL overrides. Use this when untrusted URL input must stay on the same origin as the configured `prefixUrl`. This is not a path sandbox: relative paths like `../other` still follow standard URL resolution on the same origin. Set `prefixUrl` to an empty string for a request that intentionally needs an absolute URL.

	__Note__: This guards the `url` you pass. It does not block cross-origin redirects issued by the server, though inherited sensitive headers are still stripped when a redirect changes origin.

	__Note__: The check is defeated if the same hook or `pagination.paginate(…)` return also sets `prefixUrl` or `allowAbsoluteUrls`. Do not populate those options from untrusted data.

	@default true
	*/
	get allowAbsoluteUrls(): boolean {
		return this.#internals.allowAbsoluteUrls;
	}

	set allowAbsoluteUrls(value: boolean) {
		assert.boolean(value);

		this.#internals.allowAbsoluteUrls = value;
	}

	/**
	Automatically copy headers from piped streams.

	When piping a request into a Got stream (e.g., `request.pipe(got.stream(url))`), this controls whether headers from the source stream are automatically merged into the Got request headers.

	Note: Explicitly set headers take precedence over piped headers. Piped headers are only copied when a header is not already explicitly set.

	Useful for proxy scenarios when explicitly enabled. Got automatically omits `host`, `authorization`, `cookie`, `cookie2`, `set-cookie`, `set-cookie2`, hop-by-hop headers, and headers nominated by `Connection`/`Proxy-Connection`. Got cannot know which app-specific headers are sensitive. Leave `copyPipedHeaders` disabled and copy only safe headers manually, or explicitly omit those headers before piping. If you trust the upstream and want to forward credentials, pass them explicitly in `headers`.

	@default false

	@example
	```
	import got from 'got';
	import {pipeline} from 'node:stream/promises';

	// Opt in to automatic header copying for proxy scenarios
	server.get('/proxy', async (request, response) => {
		const gotStream = got.stream('https://example.com', {
			copyPipedHeaders: true,
			// Explicit headers win over piped headers.
			// Add credentials here only when the upstream is trusted.
			headers: {
				host: 'example.com',
			}
		});

		await pipeline(request, gotStream, response);
	});
	```

	@example
	```
	import got from 'got';
	import {pipeline} from 'node:stream/promises';

	// Keep it disabled and manually copy only safe headers
	server.get('/proxy', async (request, response) => {
		const gotStream = got.stream('https://example.com', {
			headers: {
				'user-agent': request.headers['user-agent'],
				'accept': request.headers['accept'],
				// Explicitly NOT copying host, connection, authorization, etc.
			}
		});

		await pipeline(request, gotStream, response);
	});
	```
	*/
	get copyPipedHeaders(): boolean {
		return this.#internals.copyPipedHeaders;
	}

	set copyPipedHeaders(value: boolean) {
		assert.boolean(value);

		this.#internals.copyPipedHeaders = value;
	}

	isHeaderExplicitlySet(name: string): boolean {
		return this.#explicitHeaders.has(name.toLowerCase());
	}

	shouldCopyPipedHeader(name: string): boolean {
		return !this.isHeaderExplicitlySet(name);
	}

	setPipedHeader(name: string, value: string | string[] | undefined): void {
		assertValidHeaderName(name);
		this.#internals.headers[name.toLowerCase()] = value;
	}

	getInternalHeaders(): Headers {
		return this.#internals.headers;
	}

	setInternalHeader(name: string, value: string | string[] | undefined): void {
		if (value === undefined) {
			this.deleteInternalHeader(name);
			return;
		}

		assertValidHeaderName(name);
		this.#internals.headers[name.toLowerCase()] = value;
	}

	/**
	Store a generated header without retaining the explicit intent of an undefined input placeholder.
	*/
	setGeneratedHeader(name: string, value: string): void {
		this.setInternalHeader(name, value);
		this.#explicitHeaders.delete(name.toLowerCase());
	}

	deleteInternalHeader(name: string): void {
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
		delete this.#internals.headers[name.toLowerCase()];
	}

	async trackStateMutations<Value>(operation: (changedState: StateMutations) => Promisable<Value>): Promise<Value> {
		const changedState: StateMutations = {options: new Set(), headers: new Set()};
		this.#trackedStateMutations = changedState;

		try {
			return await operation(changedState);
		} finally {
			this.#trackedStateMutations = undefined;
		}
	}

	clearBody(): void {
		this.body = undefined;
		this.json = undefined;
		this.form = undefined;

		for (const header of bodyHeaderNames) {
			this.deleteInternalHeader(header);
		}
	}

	clearUnchangedCookieHeader(previousState: CrossOriginState | undefined, changedState?: StateMutations): void {
		if (
			previousState?.hadCookieJar
			&& this.cookieJar === undefined
			&& !this.isHeaderExplicitlySet('cookie')
			&& !changedState?.headers.has('cookie')
			&& isDeepStrictEqual(this.headers.cookie, previousState.headers.cookie)
		) {
			this.deleteInternalHeader('cookie');
		}
	}

	restoreCookieHeader(previousState: CrossOriginState | undefined, headers?: HeadersInit): void {
		if (!previousState || Object.keys(headers ?? {}).some(name => name.toLowerCase() === 'cookie')) {
			return;
		}

		if (previousState.cookieWasExplicitlySet) {
			this.headers.cookie = previousState.headers.cookie;
			return;
		}

		delete this.headers.cookie;

		if (previousState.headers.cookie !== undefined) {
			this.setInternalHeader('cookie', previousState.headers.cookie);
		}
	}

	syncCookieHeaderAfterMerge(previousState: CrossOriginState | undefined, headers?: HeadersInit): void {
		this.restoreCookieHeader(previousState, headers);
		this.clearUnchangedCookieHeader(previousState);
	}

	/**
	Apply cookie and origin rules after mutating the current request's options. Returns whether the origin changed, so callers can apply their own prefix policy.
	*/
	applyNextRequestMutations(previousBoundary: UrlPrefixBoundary, previousState: CrossOriginState | undefined, changedState: StateMutations): boolean {
		this.clearUnchangedCookieHeader(previousState, changedState);
		const previousUrl = previousBoundary.url;
		const nextUrl = this.url;
		if (!previousUrl || !previousState || !(nextUrl instanceof URL)) {
			return false;
		}

		if (hasUrlOrPrefixUrlBoundaryChanged(this, nextUrl, previousBoundary)) {
			assertUrlHasSameOriginAsPrefixUrlIfNeeded(this, nextUrl);
		}

		if (isSameOrigin(previousUrl, nextUrl)) {
			return false;
		}

		this.stripUnchangedCrossOriginState(previousState, changedState);
		return true;
	}

	/**
	Reset headers derived from an earlier payload before the next request serializes its replacement.
	*/
	resetUnchangedBodyHeaders(changedState: StateMutations): void {
		if (!changedState.headers.has('content-length')) {
			this.deleteInternalHeader('content-length');
		}

		if (!this.isHeaderExplicitlySet('content-type') && (this.json !== undefined || this.form !== undefined || this.body instanceof FormData)) {
			this.deleteInternalHeader('content-type');
		}
	}

	stripUnchangedCrossOriginState(previousState: CrossOriginState, changedState: StateMutations, {clearBody = true}: {clearBody?: boolean} = {}): void {
		const headers = this.getInternalHeaders();
		const {url} = this.#internals;

		for (const header of crossOriginStripHeaders) {
			if (!changedState.headers.has(header) && isDeepStrictEqual(headers[header], previousState.headers[header])) {
				this.deleteInternalHeader(header);
			}
		}

		for (const credential of ['username', 'password'] as const) {
			// Editing a live URL field bypasses the option setters, so compare its current value with the snapshot too.
			if (!hasExplicitCredentialInUrlChange(changedState, url, credential) && this[credential] === previousState[credential]) {
				this[credential] = '';
			}
		}

		if (clearBody && !hasBodyOptionChanged(changedState) && isBodyUnchanged(this, previousState)) {
			this.clearBody();
		}
	}

	/**
	Strip sensitive headers and credentials when navigating to a different origin.
	Headers and credentials explicitly provided in `userOptions` are preserved.
	*/
	stripSensitiveHeaders(previousUrl: URL, nextUrl: URL, userOptions: OptionsInit): void {
		if (isSameOrigin(previousUrl, nextUrl)) {
			return;
		}

		const headers = lowercaseKeys(userOptions.headers ?? {});

		for (const header of crossOriginStripHeaders) {
			if (headers[header] === undefined) {
				this.deleteInternalHeader(header);
			}
		}

		for (const credential of ['username', 'password'] as const) {
			const hasExplicitCredential = (Object.hasOwn(userOptions, credential) && userOptions[credential] !== undefined)
				|| hasCredentialInUrl(userOptions.url, credential)
				|| hasCredentialInUrl(userOptions.prefixUrl, credential)
				|| isCrossOriginCredentialChanged(previousUrl, nextUrl, credential);

			if (!hasExplicitCredential && this[credential] !== '') {
				this[credential] = '';
			}
		}
	}

	/**
	Merge the options for a follow-up request into `this` and apply the cross-origin rules. This is shared by `afterResponse` retries (when the hook passes a new options object) and by pagination.

	Returns the resolved `nextUrl` when `updatedOptions.url` was supplied, so callers can run their own checks on it, and whether the caller supplied an explicit body.
	*/
	mergeNextRequestOptions(
		updatedOptions: OptionsInit,
		{
			previousUrl,
			previousState,
			previousBoundary,
			baseUrl,
		}: {
			previousUrl: URL | undefined;
			previousState: CrossOriginState | undefined;
			previousBoundary: UrlPrefixBoundary;
			baseUrl?: URL;
		},
	): {nextUrl: URL | undefined; hasExplicitBody: boolean} {
		if (updatedOptions instanceof Options) {
			// A complete options snapshot owns its payload state, including an absent body.
			updatedOptions = updatedOptions.toJSON();
			this.clearBody();
		}

		const hasExplicitBody = hasExplicitBodyOption(updatedOptions);
		const clearsCookieJar = Object.hasOwn(updatedOptions, 'cookieJar') && updatedOptions.cookieJar === undefined;

		if (hasExplicitBody) {
			const contentType = this.isHeaderExplicitlySet('content-type') ? this.headers['content-type'] : undefined;
			this.clearBody();
			this.setInternalHeader('content-type', contentType);
		}

		if (clearsCookieJar) {
			this.cookieJar = undefined;
		}

		const {url, ...updatedOptionsWithoutUrl} = updatedOptions;
		this.merge(updatedOptionsWithoutUrl);
		this.syncCookieHeaderAfterMerge(previousState, updatedOptionsWithoutUrl.headers);

		const currentUrl = this.url;
		if (
			previousUrl
			&& currentUrl instanceof URL
			&& hasUrlOrPrefixUrlBoundaryChanged(this, currentUrl, previousBoundary)
		) {
			assertUrlHasSameOriginAsPrefixUrlIfNeeded(this, currentUrl);
		}

		let nextUrl: URL | undefined;
		if (url !== undefined) {
			nextUrl = applyUrlOverride(this, url, {...updatedOptions, baseUrl});

			// Explicit search parameters override the query string in the new URL.
			if (updatedOptions.searchParams !== undefined) {
				this.searchParams = updatedOptions.searchParams;
			}
		}

		const finalUrl = this.url;
		if (
			previousUrl
			&& finalUrl instanceof URL
			&& !isSameOrigin(previousUrl, finalUrl)
		) {
			this.stripSensitiveHeaders(previousUrl, finalUrl, updatedOptions);

			if (!hasExplicitBody) {
				this.clearBody();
			}
		}

		return {nextUrl, hasExplicitBody};
	}

	/**
	Request headers.

	Existing headers will be overwritten. Headers set to `undefined` will be omitted. Number values are stored and sent as strings.

	@default {'user-agent': 'got (https://github.com/sindresorhus/got)'}
	*/
	get headers(): Headers {
		return this.#headersProxy;
	}

	set headers(value: HeadersInit) {
		assertPlainObject('headers', value);
		const normalizedHeaders = lowercaseKeys(cloneHeaders(value));
		for (const header of Object.keys(normalizedHeaders)) {
			assertValidHeaderName(header);
		}

		if (this.#merging) {
			safeObjectAssign(this.#internals.headers, normalizedHeaders);
		} else {
			const previousHeaders = this.#internals.headers;
			this.#internals.headers = normalizedHeaders;
			this.#headersProxy = this.#createHeadersProxy();
			this.#explicitHeaders.clear();
			trackReplacedHeaderMutations(this.#trackedStateMutations, previousHeaders, normalizedHeaders);
		}

		for (const header of Object.keys(normalizedHeaders)) {
			this.#explicitHeaders.add(header);

			if (this.#merging) {
				this.#trackedStateMutations?.headers.add(header);
			}
		}
	}

	/**
	Specifies if the HTTP request method should be [rewritten as `GET`](https://tools.ietf.org/html/rfc7231#section-6.4) on redirects.

	As the [specification](https://tools.ietf.org/html/rfc7231#section-6.4) prefers to rewrite the HTTP method only on `303` responses, this is Got's default behavior. Cross-origin `301` and `302` redirects also rewrite `POST` requests to `GET` by default to avoid forwarding request bodies to another origin.
	Setting `methodRewriting` to `true` will also rewrite same-origin `301` and `302` responses, as allowed by the spec. This is the behavior followed by `curl` and browsers.

	__Note__: Got never performs method rewriting on `307` and `308` responses, as this is [explicitly prohibited by the specification](https://www.rfc-editor.org/rfc/rfc7231#section-6.4.7).

	@default false
	*/
	get methodRewriting(): boolean {
		return this.#internals.methodRewriting;
	}

	set methodRewriting(value: boolean) {
		assert.boolean(value);

		this.#internals.methodRewriting = value;
	}

	/**
	Indicates which DNS record family to use.

	Values:
	- `undefined`: IPv4 (if present) or IPv6
	- `4`: Only IPv4
	- `6`: Only IPv6

	@default undefined
	*/
	get dnsLookupIpVersion(): DnsLookupIpVersion {
		return this.#internals.dnsLookupIpVersion;
	}

	set dnsLookupIpVersion(value: DnsLookupIpVersion) {
		if (value !== undefined && value !== 4 && value !== 6) {
			throw new TypeError(`Invalid DNS lookup IP version: ${value as string}`);
		}

		this.#internals.dnsLookupIpVersion = value;
	}

	/**
	A function used to parse JSON responses.

	@example
	```
	import got from 'got';
	import {parse} from '@hapi/bourne';

	// Preventing prototype pollution by using Bourne
	const parsed = await got('https://example.com', {
		parseJson: text => parse(text)
	}).json();

	console.log(parsed);
	```
	*/
	get parseJson(): ParseJsonFunction {
		return this.#internals.parseJson;
	}

	set parseJson(value: ParseJsonFunction) {
		assert.function(value);

		this.#internals.parseJson = value;
	}

	/**
	A function used to stringify the body of JSON requests.

	@example
	```
	import got from 'got';

	await got.post('https://example.com', {
		stringifyJson: object => JSON.stringify(object, (key, value) => {
			if (key.startsWith('_')) {
				return;
			}

			return value;
		}),
		json: {
			some: 'payload',
			_ignoreMe: 1234
		}
	});
	```

	@example
	```
	import got from 'got';

	await got.post('https://example.com', {
		stringifyJson: object => JSON.stringify(object, (key, value) => {
			if (typeof value === 'number') {
				return value.toString();
			}

			return value;
		}),
		json: {
			some: 'payload',
			number: 1
		}
	});
	```
	*/
	get stringifyJson(): StringifyJsonFunction {
		return this.#internals.stringifyJson;
	}

	set stringifyJson(value: StringifyJsonFunction) {
		assert.function(value);

		this.#internals.stringifyJson = value;
	}

	/**
	An object representing `limit`, `calculateDelay`, `methods`, `statusCodes`, `maxRetryAfter` and `errorCodes` fields for maximum retry count, retry handler, allowed methods, allowed status codes, maximum [`Retry-After`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Retry-After) time and allowed error codes.

	Undefined settings preserve inherited values, except `maxRetryAfter`, where `undefined` restores the request timeout fallback.

	Delays between retries are calculated with `Math.max(1, Math.min((2 ** (attemptCount - 1)) * 1000, backoffLimit) + noise)`, where `attemptCount` starts at 1 and `noise` is the randomized retry noise. Setting both `backoffLimit` and `noise` to `0` requests an immediate retry; returning `0` from `calculateDelay` still aborts the retry.

	The `calculateDelay` property is a `function` that receives an object with `attemptCount`, `retryOptions`, `error` and `computedValue` properties for current retry count, the retry options, error and default computed value.
	The function must return a delay in milliseconds (or a Promise resolving with it) (`0` return value cancels retry).

	Delays above `2_147_483_647` milliseconds (Node.js's timer limit), including `Infinity`, abort the retry instead of triggering an immediate retry. This also applies to delays computed from `Retry-After`.

	The `enforceRetryRules` property is a `boolean` that, when set to `true` (default), enforces the `limit`, `methods`, `statusCodes`, and `errorCodes` options before calling `calculateDelay`. Your `calculateDelay` function is only invoked when a retry is allowed based on these criteria. When `false`, `calculateDelay` receives the computed value but can override all retry logic.

	__Note:__ When `enforceRetryRules` is `false`, you must check `computedValue` in your `calculateDelay` function to respect retry rules. When `true` (default), the retry rules are enforced automatically.

	By default, a request is retried only when its method is in `methods` and either the response status code is in `statusCodes` or the error code is in `errorCodes`. These network errors are included by default:

	- `ETIMEDOUT`: One of the [timeout](#timeout) limits were reached.
	- `ECONNRESET`: Connection was forcibly closed by a peer.
	- `EADDRINUSE`: Could not bind to any free port.
	- `ECONNREFUSED`: Connection was refused by the server.
	- `EPIPE`: The remote side of the stream being written has been closed.
	- `ENOTFOUND`: Couldn't resolve the hostname to an IP address.
	- `ENETUNREACH`: No internet connection.
	- `EAI_AGAIN`: DNS lookup timed out.

	__Note__: Got does not retry on `POST` by default.
	__Note__: If `maxRetryAfter` is set to `undefined`, it will use `options.timeout`.
	__Note__: If [`Retry-After`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Retry-After) header is greater than `maxRetryAfter`, it will cancel the request.
	*/
	get retry(): Partial<RetryOptions> {
		return this.#internals.retry;
	}

	set retry(value: Partial<RetryOptions>) {
		assertPlainObject('retry', value);

		assertAny('retry.calculateDelay', [is.function, is.undefined], value.calculateDelay);
		assertAny('retry.maxRetryAfter', [is.number, is.undefined], value.maxRetryAfter);
		// `undefined` restores the inherited limit, so only a defined value is a count.
		if (!is.undefined(value.limit)) {
			assertCount('retry.limit', value.limit);
		}

		assertAny('retry.methods', [is.array, is.undefined], value.methods);
		assertAny('retry.statusCodes', [is.array, is.undefined], value.statusCodes);
		assertAny('retry.errorCodes', [is.array, is.undefined], value.errorCodes);
		assertAny('retry.noise', [is.number, is.undefined], value.noise);
		assertAny('retry.backoffLimit', [is.number, is.undefined], value.backoffLimit);
		assertAny('retry.enforceRetryRules', [is.boolean, is.undefined], value.enforceRetryRules);

		// The members are compared against a method name and a numeric status code, so a
		// wrong type would silently disable the retry instead of being reported here.
		for (const [key, predicate] of [['methods', is.string], ['statusCodes', is.number], ['errorCodes', is.string]] as const) {
			for (const [index, member] of (value[key] ?? []).entries()) {
				assertAny(`retry.${key}[${index}]`, [predicate], member);
			}
		}

		if (value.noise && Math.abs(value.noise) > 100) {
			throw new Error(`The maximum acceptable retry noise is +/- 100ms, got ${value.noise}`);
		}

		assertKnownKeys(value, this.#internals.retry, key => new Error(`Unexpected retry option: ${key}`));

		// Keep the undefined reset for maxRetryAfter, which falls back to the request timeout.
		const updatedRetry = Object.fromEntries(Object.entries(value).filter(([key, option]) => option !== undefined || key === 'maxRetryAfter'));

		if (this.#merging) {
			safeObjectAssign(this.#internals.retry, updatedRetry);
		} else {
			// A partial object must not drop the other retry settings, as the normalization below and the retry logic require them.
			this.#internals.retry = {...this.#internals.retry, ...updatedRetry};
		}

		const {retry} = this.#internals;

		retry.methods = [...new Set(retry.methods!.map(method => method.toUpperCase()))];
		retry.statusCodes = [...new Set(retry.statusCodes)];
		retry.errorCodes = [...new Set(retry.errorCodes)];
	}

	/**
	From `http.RequestOptions`.

	The IP address used to send the request from.
	*/
	get localAddress(): string | undefined {
		return this.#internals.localAddress;
	}

	set localAddress(value: string | undefined) {
		assertAny('localAddress', [is.string, is.undefined], value);

		this.#internals.localAddress = value;
	}

	/**
	The HTTP method used to make the request.
	Custom methods such as `PROPFIND` are supported. Method names are normalized to uppercase.

	@default 'GET'
	*/
	get method(): Method {
		return this.#internals.method;
	}

	set method(value: Method) {
		// An empty method would be sent as the default `GET`, hiding the mistake.
		assertAny('method', [is.nonEmptyString], value);

		this.#internals.method = value.toUpperCase();
		// A hook that switches to a method without a body slot has to drop or replace the body.
		this.#trackedStateMutations?.options.add('method');
	}

	/**
	The function used to retrieve a `net.Socket` instance when the `agent` option is not used.

	For HTTP/1, either return the socket synchronously or call `callback(null, socket)` asynchronously. Call `callback(error)` if socket creation fails.

	When `http2` is enabled for HTTPS, this function must synchronously return a `tls.TLSSocket`. Callback-based creation is not supported by HTTP/2 negotiation.
	An already connected socket must use the same TLS options as the request.
	*/
	get createConnection(): CreateConnectionFunction | undefined {
		return this.#internals.createConnection;
	}

	set createConnection(value: CreateConnectionFunction | undefined) {
		assertAny('createConnection', [is.function, is.undefined], value);

		this.#internals.createConnection = value;
	}

	/**
	From `http-cache-semantics`

	@default {}
	*/
	get cacheOptions(): CacheOptions {
		return this.#internals.cacheOptions;
	}

	set cacheOptions(value: CacheOptions) {
		assertPlainObject('cacheOptions', value);

		assertAny('cacheOptions.shared', [is.boolean, is.undefined], value.shared);
		assertAny('cacheOptions.cacheHeuristic', [is.number, is.undefined], value.cacheHeuristic);
		assertAny('cacheOptions.immutableMinTimeToLive', [is.number, is.undefined], value.immutableMinTimeToLive);
		assertAny('cacheOptions.ignoreCargoCult', [is.boolean, is.undefined], value.ignoreCargoCult);

		assertKnownKeys(value, defaultInternals.cacheOptions, key => new Error(`Cache option \`${key}\` does not exist`));

		this.#mergeOrReplace('cacheOptions', value);
	}

	/**
	Options for the advanced HTTPS API.
	*/
	get https(): HttpsOptions {
		return this.#internals.https;
	}

	set https(value: HttpsOptions) {
		assertPlainObject('https', value);

		assertAny('https.rejectUnauthorized', [is.boolean, is.undefined], value.rejectUnauthorized);
		assertAny('https.checkServerIdentity', [is.function, is.undefined], value.checkServerIdentity);
		assertAny('https.serverName', [is.string, is.undefined], value.serverName);
		assertAny('https.certificateAuthority', [is.string, is.object, is.array, is.undefined], value.certificateAuthority);
		assertAny('https.key', [is.string, is.object, is.array, is.undefined], value.key);
		assertAny('https.certificate', [is.string, is.object, is.array, is.undefined], value.certificate);
		assertAny('https.passphrase', [is.string, is.undefined], value.passphrase);
		assertAny('https.pfx', [is.string, is.uint8Array, is.array, is.undefined], value.pfx);
		assertAny('https.alpnProtocols', [is.array, is.undefined], value.alpnProtocols);
		assertAny('https.ciphers', [is.string, is.undefined], value.ciphers);
		assertAny('https.dhparam', [is.string, is.buffer, is.undefined], value.dhparam);
		assertAny('https.signatureAlgorithms', [is.string, is.undefined], value.signatureAlgorithms);
		assertAny('https.minVersion', [is.string, is.undefined], value.minVersion);
		assertAny('https.maxVersion', [is.string, is.undefined], value.maxVersion);
		assertAny('https.honorCipherOrder', [is.boolean, is.undefined], value.honorCipherOrder);
		assertAny('https.tlsSessionLifetime', [is.number, is.undefined], value.tlsSessionLifetime);
		assertAny('https.ecdhCurve', [is.string, is.undefined], value.ecdhCurve);
		assertAny('https.certificateRevocationLists', [is.string, is.buffer, is.array, is.undefined], value.certificateRevocationLists);
		assertAny('https.secureOptions', [is.number, is.undefined], value.secureOptions);

		assertKnownKeys(value, defaultInternals.https, key => new Error(`HTTPS option \`${key}\` does not exist`));

		this.#mergeOrReplace('https', cloneHttps(value));
	}

	/**
	[Encoding](https://nodejs.org/api/buffer.html#buffer_buffers_and_character_encodings) to be used on `setEncoding` of the response data.

	To get a [`Uint8Array`](https://developer.mozilla.org/docs/Web/JavaScript/Reference/Global_Objects/Uint8Array), you need to set `responseType` to `buffer` instead.
	Don't set this option to `null`.

	__Note__: This doesn't affect streams! Instead, you need to do `got.stream(...).setEncoding(encoding)`.

	@default undefined, which decodes the response as UTF-8
	*/
	get encoding(): BufferEncoding | undefined {
		return this.#internals.encoding;
	}

	set encoding(value: BufferEncoding | undefined) {
		if (value === null) {
			throw new TypeError('To get a Uint8Array, set `options.responseType` to `buffer` instead');
		}

		assertAny('encoding', [is.string, is.undefined], value);

		this.#internals.encoding = value;
	}

	/**
	When set to `true` the promise will return the Response body instead of the Response object.

	@default false
	*/
	get resolveBodyOnly(): boolean {
		return this.#internals.resolveBodyOnly;
	}

	set resolveBodyOnly(value: boolean) {
		assert.boolean(value);

		this.#internals.resolveBodyOnly = value;
	}

	/**
	Returns a `Stream` instead of a `Promise`.
	Set internally by `got.stream()`.

	@default false
	@internal
	*/
	get isStream(): boolean {
		return this.#internals.isStream;
	}

	set isStream(value: boolean) {
		assert.boolean(value);

		this.#internals.isStream = value;
	}

	/**
	The parsing method.

	The promise also has `.text()`, `.json()` and `.buffer()` methods which return another Got promise for the parsed body.

	It's like setting the options to `{responseType: 'json', resolveBodyOnly: true}` but without affecting the main Got promise.

	`.json()` also accepts a [Standard Schema](https://standardschema.dev) validator, in which case the promise resolves with the output of the schema.

	__Note__: When using streams, this option is ignored.

	@example
	```
	const responsePromise = got(url);
	const bufferPromise = responsePromise.buffer();
	const jsonPromise = responsePromise.json();

	const [response, buffer, json] = await Promise.all([responsePromise, bufferPromise, jsonPromise]);
	// `response` is an instance of Got Response
	// `buffer` is an instance of Uint8Array
	// `json` is an object
	```

	@example
	```
	// This
	const body = await got(url).json();

	// is semantically the same as this
	const body = await got(url, {responseType: 'json', resolveBodyOnly: true});
	```
	*/
	get responseType(): ResponseType {
		return this.#internals.responseType;
	}

	set responseType(value: ResponseType) {
		if (value !== 'text' && value !== 'buffer' && value !== 'json') {
			throw new Error(`Invalid \`responseType\` option: ${value as string}`);
		}

		this.#internals.responseType = value;
	}

	get pagination(): PaginationOptions<unknown, unknown> {
		return this.#internals.pagination;
	}

	set pagination(value: PaginationOptions<unknown, unknown>) {
		assert.object(value);

		const updatedPagination = Object.fromEntries(Object.entries(value).filter(([, option]) => option !== undefined));

		if (this.#merging) {
			safeObjectAssign(this.#internals.pagination, updatedPagination);
		} else {
			// A partial object must not drop the other pagination settings, as the pagination logic requires them.
			this.#internals.pagination = {...this.#internals.pagination, ...updatedPagination};
		}
	}

	get setHost() {
		return this.#internals.setHost;
	}

	set setHost(value: boolean) {
		assert.boolean(value);

		this.#internals.setHost = value;
	}

	get maxHeaderSize() {
		return this.#internals.maxHeaderSize;
	}

	set maxHeaderSize(value: number | undefined) {
		assertAny('maxHeaderSize', [is.number, is.undefined], value);

		this.#internals.maxHeaderSize = value;
	}

	/**
	Allow requests to UNIX domain sockets with `http://unix:SOCKET:PATH` URLs.

	__Deprecated__: This option will be removed in the next major version. Use [an agent with the `socketPath` option](https://github.com/sindresorhus/got/blob/main/documentation/tips.md#unix) instead.

	@default false
	*/
	get enableUnixSockets() {
		return this.#internals.enableUnixSockets;
	}

	set enableUnixSockets(value: boolean) {
		assert.boolean(value);

		this.#internals.enableUnixSockets = value;
	}

	/**
	Throw an error if the server response's `content-length` header value doesn't match the number of bytes received.

	This is useful for detecting truncated responses and follows RFC 9112 requirements for message completeness.

	__Note__: Responses without a `content-length` header are not validated.
	__Note__: When enabled and validation fails, a `ReadError` with code `ERR_HTTP_CONTENT_LENGTH_MISMATCH` will be thrown.
	__Note__: Keep custom native responses in byte mode for exact validation. Calling `setEncoding()` on the native response can lose the original byte count when decoding malformed input.

	@default true
	*/
	get strictContentLength() {
		return this.#internals.strictContentLength;
	}

	set strictContentLength(value: boolean) {
		assert.boolean(value);

		this.#internals.strictContentLength = value;
	}

	// eslint-disable-next-line @typescript-eslint/naming-convention
	toJSON() {
		// A copy of the nested state, so editing the result cannot change these options.
		// Preserve pending credential absence; attached credentials already belong to the URL.
		return {
			...cloneInternals(this.#internals),
			username: this.#internals.username === undefined ? undefined : safeDecode(this.#internals.username),
			password: this.#internals.password === undefined ? undefined : safeDecode(this.#internals.password),
		};
	}

	[Symbol.for('nodejs.util.inspect.custom')](_depth: number, options: InspectOptions) {
		return inspect(this.#internals, options);
	}

	createNativeRequestOptions() {
		const internals = this.#internals;
		const url = internals.url!;
		const usesAlpn = usesHttp2Alpn(internals, url);
		const socketTimeout = usesAlpn ? internals.timeout.socket : undefined;
		const http2Timeout = usesAlpn ? getHttp2Timeout(internals, url) : undefined;

		let agent;
		if (url.protocol === 'https:') {
			if (internals.http2) {
				// Ensure HTTP/2 pooling is configured for connection reuse.
				// If agent.http2 is unset, use the global agent for connection pooling.
				// Keep every protocol slot after hook or handler replacement; HTTP/1 fallback uses the HTTPS slot to recognize the map.
				agent = {
					http: internals.agent.http,
					https: internals.agent.https,
					http2: internals.agent.http2 ?? http2Client.globalAgent,
				};
			} else {
				agent = internals.agent.https;
			}
		} else {
			agent = internals.agent.http;
		}

		const {https} = internals;
		let {pfx} = https;

		if (is.array(pfx)) {
			pfx = pfx.map(entry => is.plainObject(entry)
				? {
					buf: entry.buffer,
					passphrase: entry.passphrase,
				}
				: entry) as any;
		}

		const unixSocketPath = getUnixSocketPath(url);

		if (usesUnixSocket(url) && !internals.enableUnixSockets) {
			throw new Error('Using UNIX domain sockets but option `enableUnixSockets` is not enabled');
		}

		// A URL with a socket path must never fall back to a network request, so an empty request path means the root path.
		const unixOptions = unixSocketPath === undefined
			? undefined
			// The URL parser percent-encodes the path, but the socket path is a filesystem path.
			: {socketPath: safeDecode(unixSocketPath), path: `${url.pathname}${url.search}`.slice(unixSocketPath.length + 1) || '/', host: ''};

		const nativeRequestOptions = {
			...internals.cacheOptions,
			...unixOptions,

			// HTTPS options
			// eslint-disable-next-line @typescript-eslint/naming-convention
			ALPNProtocols: https.alpnProtocols,
			ca: https.certificateAuthority,
			cert: https.certificate,
			key: https.key,
			passphrase: https.passphrase,
			pfx,
			rejectUnauthorized: https.rejectUnauthorized,
			checkServerIdentity: https.checkServerIdentity ?? checkServerIdentity,
			servername: https.serverName,
			ciphers: https.ciphers,
			honorCipherOrder: https.honorCipherOrder,
			minVersion: https.minVersion,
			maxVersion: https.maxVersion,
			sigalgs: https.signatureAlgorithms,
			sessionTimeout: https.tlsSessionLifetime,
			dhparam: https.dhparam,
			ecdhCurve: https.ecdhCurve,
			crl: https.certificateRevocationLists,
			secureOptions: https.secureOptions,

			// HTTP options
			lookup: internals.dnsLookup ? getAdaptedLookup(internals.dnsLookup) : (internals.dnsCache ? getDnsCacheLookup(internals.dnsCache) : undefined),
			family: internals.dnsLookupIpVersion,
			agent,
			setHost: internals.setHost,
			method: internals.method,
			maxHeaderSize: internals.maxHeaderSize,
			localAddress: internals.localAddress,
			// A copy, so a caller editing the native options cannot change these options.
			headers: cloneHeaders(internals.headers),
			createConnection: internals.createConnection,
			signal: internals.http2 ? internals.signal : undefined,
			timeout: http2Timeout?.timeout,
			...(http2Timeout !== undefined && {_timeoutPhase: http2Timeout.phase}),
			...(socketTimeout !== undefined && {_socketTimeout: socketTimeout}),

			// HTTP/2 options
			h2session: internals.h2session,
		};

		return nativeRequestOptions as Except<typeof nativeRequestOptions, '_socketTimeout' | '_timeoutPhase'>;
	}

	getRequestFunction() {
		const {request: customRequest} = this.#internals;

		if (!customRequest) {
			return this.#getFallbackRequestFunction();
		}

		const requestWithFallback: RequestFunction = (url, options, callback?) => {
			const nativeAgent = getNativeAgent(url, options.agent);
			const hasInternalSocketTimeout = Object.hasOwn(options, '_socketTimeout');
			const hasInternalTimeoutPhase = Object.hasOwn(options, '_timeoutPhase');
			const customRequestOptions = options.timeout !== undefined || hasInternalSocketTimeout || nativeAgent !== options.agent
				? {
					...options,
					agent: nativeAgent,
					timeout: undefined,
				}
				: options;

			if (hasInternalSocketTimeout) {
				Reflect.deleteProperty(customRequestOptions, '_socketTimeout');
			}

			if (hasInternalTimeoutPhase) {
				Reflect.deleteProperty(customRequestOptions, '_timeoutPhase');
			}

			const result = customRequest(url, customRequestOptions, callback);

			if (is.promise(result)) {
				return this.#resolveRequestWithFallback(result, {
					url,
					options,
					callback,
				});
			}

			return result ?? this.#callFallbackRequest(url, options, callback);
		};

		return requestWithFallback;
	}

	freeze() {
		const options = this.#internals;

		// Detach mutable URL values handed out before freezing their owner.
		if (!Object.isFrozen(options)) {
			options.url = options.url ? new URL(options.url) : undefined;
			options.searchParams = options.searchParams ? new URLSearchParams(options.searchParams) : undefined;
		}

		Object.freeze(options);
		Object.freeze(options.hooks);

		for (const handlers of Object.values(options.hooks)) {
			Object.freeze(handlers);
		}

		Object.freeze(options.https);

		for (const value of Object.values(options.https)) {
			if (!Array.isArray(value)) {
				continue;
			}

			for (const item of value) {
				if (is.plainObject(item)) {
					Object.freeze(item);
				}
			}

			Object.freeze(value);
		}

		Object.freeze(options.cacheOptions);
		Object.freeze(options.agent);
		Object.freeze(options.headers);
		Object.freeze(options.timeout);
		Object.freeze(options.pagination);
		Object.freeze(options.retry);
		Object.freeze(options.retry.errorCodes);
		Object.freeze(options.retry.methods);
		Object.freeze(options.retry.statusCodes);

		for (const value of Object.values(options.headers)) {
			Object.freeze(value);
		}
	}

	#getCredential(credential: 'username' | 'password'): string {
		const {url} = this.#internals;

		const value = url ? url[credential] : (this.#internals[credential] ?? '');

		return safeDecode(value);
	}

	#setCredential(credential: 'username' | 'password', value: string): void {
		if (Object.isFrozen(this.#internals)) {
			throw new TypeError(`Cannot assign to read only option \`${credential}\``);
		}

		const {url} = this.#internals;
		const fixedValue = encodeURIComponent(value);

		if (url) {
			url[credential] = fixedValue;
		} else {
			this.#internals[credential] = fixedValue;
		}

		this.#trackedStateMutations?.options.add(credential);
	}

	// Merging assigns into the existing object, while a direct assignment replaces it with a copy.
	#mergeOrReplace<Key extends 'agent' | 'timeout' | 'context' | 'cacheOptions' | 'https'>(key: Key, value: InternalsType[Key]): void {
		if (this.#merging) {
			safeObjectAssign(this.#internals[key], value);
		} else {
			this.#internals[key] = {...value};
		}
	}

	#createHeadersProxy(): Headers {
		// Replaced proxies can still mutate their detached object, but only the current target owns header intent.
		return new Proxy(this.#internals.headers, {
			get(target, property, receiver): unknown {
				if (typeof property === 'string') {
					// Only own properties are headers, so an inherited `Object.prototype` member
					// must not read as one.
					if (Object.hasOwn(target, property)) {
						return Reflect.get(target, property, receiver);
					}

					const normalizedProperty = property.toLowerCase();
					return Object.hasOwn(target, normalizedProperty) ? Reflect.get(target, normalizedProperty, receiver) : undefined;
				}

				return Reflect.get(target, property, receiver);
			},
			set: (target, property, value): boolean => {
				if (typeof property === 'string') {
					const normalizedProperty = property.toLowerCase();
					assertValidHeaderName(normalizedProperty);
					const isSuccess = Reflect.set(target, normalizedProperty, typeof value === 'number' ? String(value) : value);

					if (isSuccess && target === this.#internals.headers) {
						this.#explicitHeaders.add(normalizedProperty);
						this.#trackedStateMutations?.headers.add(normalizedProperty);
					}

					return isSuccess;
				}

				return Reflect.set(target, property, value);
			},
			deleteProperty: (target, property): boolean => {
				if (typeof property === 'string') {
					const normalizedProperty = property.toLowerCase();
					const isSuccess = Reflect.deleteProperty(target, normalizedProperty);

					if (isSuccess && target === this.#internals.headers) {
						this.#explicitHeaders.delete(normalizedProperty);
						this.#trackedStateMutations?.headers.add(normalizedProperty);
					}

					return isSuccess;
				}

				return Reflect.deleteProperty(target, property);
			},
		});
	}

	#getFallbackRequestFunction() {
		const {url} = this.#internals;

		if (!url) {
			return;
		}

		if (this.#internals.h2session) {
			return http2Client.auto as RequestFunction;
		}

		if (url.protocol === 'https:') {
			return this.#internals.http2 ? (http2Client.auto as RequestFunction) : https.request;
		}

		return http.request;
	}

	#callFallbackRequest(
		url: URL,
		options: NativeRequestOptions,
		callback?: (response: AcceptableResponse) => void,
	): AcceptableResponse | ClientRequest | Promise<AcceptableResponse | ClientRequest> {
		const fallbackRequest = this.#getFallbackRequestFunction();

		if (!fallbackRequest) {
			throw new TypeError('The request function must return a value');
		}

		const fallbackResult = fallbackRequest(url, options, callback);

		if (fallbackResult === undefined) {
			throw new TypeError('The request function must return a value');
		}

		return is.promise(fallbackResult) ? this.#resolveFallbackRequestResult(fallbackResult) : fallbackResult;
	}

	async #resolveRequestWithFallback(
		requestResult: Promise<AcceptableResponse | ClientRequest | undefined>,
		{url, options, callback}: RequestFallbackContext,
	): Promise<AcceptableResponse | ClientRequest> {
		const result = await requestResult;

		return result ?? this.#callFallbackRequest(url, options, callback);
	}

	async #resolveFallbackRequestResult(fallbackResult: Promise<AcceptableResponse | ClientRequest | undefined>): Promise<AcceptableResponse | ClientRequest> {
		const resolvedFallbackResult = await fallbackResult;

		if (resolvedFallbackResult === undefined) {
			throw new TypeError('The request function must return a value');
		}

		return resolvedFallbackResult;
	}
}

/**
The option names are the accessor properties. Everything else on the prototype chain is a
method or an `Object.prototype` member, neither of which is an option.
*/
const optionDescriptors = Object.getOwnPropertyDescriptors(Options.prototype);
const optionNames: ReadonlySet<string> = new Set(Object.entries(optionDescriptors).filter(([, descriptor]) => descriptor.get !== undefined && descriptor.set !== undefined).map(([name]) => name));

export const snapshotCrossOriginState = (options: Options): CrossOriginState => ({
	headers: cloneHeaders(options.getInternalHeaders()),
	hadCookieJar: options.cookieJar !== undefined,
	cookieWasExplicitlySet: options.isHeaderExplicitlySet('cookie'),
	username: options.username,
	password: options.password,
	body: options.body,
	json: options.json,
	form: options.form,
	bodySnapshot: cloneCrossOriginBodyValue(options.body),
	jsonSnapshot: cloneCrossOriginBodyValue(options.json),
	formSnapshot: cloneCrossOriginBodyValue(options.form),
});

const cloneCrossOriginBodyValue = (value: unknown): unknown => {
	if (value === undefined || value === null || typeof value !== 'object') {
		return value;
	}

	try {
		// Snapshot the view's bytes, without retaining or copying its larger backing store.
		// `structuredClone` normalizes nested Buffer and class prototypes, so comparisons use the same canonical representation.
		return ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice() : structuredClone(value);
	} catch {
		return undefined;
	}
};

const isUnchangedCrossOriginBodyValue = (currentValue: unknown, previousValue: unknown, previousSnapshot: unknown): boolean => {
	if (currentValue !== previousValue) {
		return false;
	}

	if (currentValue === undefined || currentValue === null || typeof currentValue !== 'object' || previousSnapshot === undefined) {
		return true;
	}

	try {
		// Comparison is synchronous, so the current view can share its bytes while the saved snapshot remains owned.
		const comparableValue = ArrayBuffer.isView(currentValue) ? new Uint8Array(currentValue.buffer, currentValue.byteOffset, currentValue.byteLength) : cloneCrossOriginBodyValue(currentValue);
		return isDeepStrictEqual(comparableValue, previousSnapshot);
	} catch {
		// A detached view cannot match the bytes saved before the hook ran.
		return false;
	}
};

export const isCrossOriginCredentialChanged = (previousUrl: URL, nextUrl: URL, credential: 'username' | 'password'): boolean => (
	nextUrl[credential] !== '' && nextUrl[credential] !== previousUrl[credential]
);

export const isBodyUnchanged = (options: Options, previousState: CrossOriginState): boolean =>
	isUnchangedCrossOriginBodyValue(options.body, previousState.body, previousState.bodySnapshot)
	&& isUnchangedCrossOriginBodyValue(options.json, previousState.json, previousState.jsonSnapshot)
	&& isUnchangedCrossOriginBodyValue(options.form, previousState.form, previousState.formSnapshot);
