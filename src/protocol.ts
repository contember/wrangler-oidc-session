/**
 * What the action uses of `@actions/core`: every way it can print or persist anything. The entries pass the module's
 * functions, tests a recorder. The OIDC token is requested without `getIDToken`, whose client follows redirects.
 */
export type Core = {
	getInput(name: string): string
	setSecret(secret: string): void
	exportVariable(name: string, value: string): void
	saveState(name: string, value: string): void
	getState(name: string): string
	setFailed(message: string): void
	warning(message: string): void
	info(message: string): void
}

export type Env = Readonly<Record<string, string | undefined>>

/** Test-only switches. The entries pass none, so no input can turn one on. */
export type Seams = {
	/** Accepts `http://127.0.0.1:<port>` as the broker's origin and as the OIDC token endpoint, for local stubs. */
	readonly allowLoopbackHttp?: boolean
	/** Replaces the wait before a retry, so a test does not sleep. */
	readonly wait?: (milliseconds: number) => Promise<void>
}

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }

// The broker's protocol: its exchange paths, Wrangler's base path on it, and the shape and lifetime of its session.
export const ASSUME_ROLE_PATH = '/v1/assume-role'
export const REVOKE_PATH = '/v1/revoke'
export const API_BASE_PATH = '/cf/client/v4'
const SESSION_TOKEN = /^cel_[A-Za-z0-9_-]{43}$/
export const SESSION_TTL_MINUTES = 10

export const STATE_SESSION = 'session'
export const STATE_ORIGIN = 'origin'

export const REQUEST_TIMEOUT_MS = 15_000
export const MAX_ANSWER_BYTES = 16_384

/**
 * Every error `type` the broker's `/v1` answers, the only ones printed: its refusals of an exchange or a revoke, its
 * `not_found` and `method_not_allowed`, and the generic envelope in front of it: `auth`, `bad_request`, `conflict`,
 * `forbidden`, `internal`, `not_found`, `rate_limited`, `too_large`, `unavailable`, `validation`.
 */
export const ERROR_TYPES: readonly string[] = [
	'malformed_request',
	'bad_request',
	'malformed_token',
	'wrong_alg',
	'bad_signature',
	'wrong_issuer',
	'wrong_audience',
	'expired',
	'not_yet_valid',
	'too_old',
	'invalid_claims',
	'jwks_unavailable',
	'replayed_token',
	'rate_limited',
	'unknown_application',
	'repository_mismatch',
	'owner_mismatch',
	'environment_mismatch',
	'ref_mismatch',
	'workflow_mismatch',
	'grant_inactive',
	'trust_changed',
	'not_authorized',
	'unavailable',
	'unknown_session',
	'not_found',
	'method_not_allowed',
	'auth',
	'conflict',
	'forbidden',
	'internal',
	'too_large',
	'validation',
]
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/
// A compact JWS, no longer than the broker reads one.
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const MAX_JWT_LENGTH = 8192

/** The broker's origin as the OIDC audience names it: `https:`, no credentials, no path but `/`, no query or fragment. */
export function parseOrigin(input: string, seams: Seams): Parsed<string> {
	const url = URL.parse(input)
	if (url === null) {
		return { ok: false, message: 'broker-url is not a URL' }
	}
	if (url.protocol !== 'https:' && !isLoopbackHttp(url, seams)) {
		return { ok: false, message: 'broker-url must be an https: URL' }
	}
	if (url.username !== '' || url.password !== '') {
		return { ok: false, message: 'broker-url must not carry credentials' }
	}
	if (url.pathname !== '/') {
		return { ok: false, message: 'broker-url must be an origin, with no path' }
	}
	if (url.search !== '' || input.includes('?')) {
		return { ok: false, message: 'broker-url must not have a query' }
	}
	if (url.hash !== '' || input.includes('#')) {
		return { ok: false, message: 'broker-url must not have a fragment' }
	}
	return { ok: true, value: url.origin }
}

export function isSessionToken(value: string): boolean {
	return SESSION_TOKEN.test(value)
}

export type Session = { readonly token: string; readonly expiresAt: string }

/** The body of a `200` from assume-role: `{ token, expiresAt }`. */
/** The body of a `200` from GitHub's OIDC token endpoint: `{ value }`, a compact JWT. */
export function parseIdToken(body: unknown): string | null {
	if (!isRecord(body)) {
		return null
	}
	const { value } = body
	return typeof value === 'string' && value.length <= MAX_JWT_LENGTH && JWT.test(value) ? value : null
}

/** The body of a `200` from revoke: `{ revoked: true }`. */
export function parseRevoked(body: unknown): boolean {
	return isRecord(body) && body['revoked'] === true
}

export function parseSession(body: unknown): Session | null {
	if (!isRecord(body)) {
		return null
	}
	const { token, expiresAt } = body
	if (typeof token !== 'string' || !isSessionToken(token) || typeof expiresAt !== 'string' || !INSTANT.test(expiresAt)) {
		return null
	}
	return { token, expiresAt }
}

/**
 * The `type` of an error answer `{ error: { type } }` when it is one of `ERROR_TYPES`, `unrecognized` for any other, or
 * null without one. Anything else in the body is never read; an unlisted type may be a token echoed back.
 */
export function parseErrorType(body: unknown): string | null {
	if (!isRecord(body) || !isRecord(body['error']) || !('type' in body['error'])) {
		return null
	}
	const type = body['error']['type']
	return typeof type === 'string' && ERROR_TYPES.includes(type) ? type : 'unrecognized'
}

export type Called =
	| { readonly kind: 'unreachable'; readonly reason: 'timed out' | 'network error' }
	| { readonly kind: 'redirect'; readonly status: number }
	| { readonly kind: 'answer'; readonly status: number; readonly body: unknown }

/**
 * One request that carries a credential, so it never follows a redirect; within `REQUEST_TIMEOUT_MS`, reading at most
 * `MAX_ANSWER_BYTES`. A body that is not JSON, too long or unreadable is `undefined`.
 */
export async function credentialedRequest(
	url: string,
	init: { readonly method: 'GET' | 'POST'; readonly headers: Record<string, string>; readonly body?: string },
): Promise<Called> {
	const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	let response: Response
	try {
		response = await fetch(url, { method: init.method, headers: init.headers, body: init.body, redirect: 'manual', signal })
	} catch (error) {
		return { kind: 'unreachable', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'network error' }
	}
	if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
		void response.body?.cancel().catch(() => undefined)
		return { kind: 'redirect', status: response.status }
	}
	return { kind: 'answer', status: response.status, body: await readJson(response.body) }
}

/** The token endpoint URL the runner hands the job, with `audience` added to the query it already carries. */
export function idTokenUrl(requestUrl: string, audience: string, seams: Seams): string | null {
	const url = URL.parse(requestUrl)
	if (url === null || url.username !== '' || url.password !== '') {
		return null
	}
	if (url.protocol !== 'https:' && !isLoopbackHttp(url, seams)) {
		return null
	}
	url.searchParams.set('audience', audience)
	return url.href
}

/** How a refusal is reported: the HTTP status and the broker's error type, never the rest of the body. */
export function describeRefusal(status: number, body: unknown): string {
	const type = parseErrorType(body)
	return type === null ? `HTTP ${status}, no error type` : `HTTP ${status}, ${type}`
}

async function readJson(body: ReadableStream<Uint8Array> | null): Promise<unknown> {
	if (body === null) {
		return undefined
	}
	const chunks: Uint8Array[] = []
	let total = 0
	try {
		const reader = body.getReader()
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}
			total += value.byteLength
			if (total > MAX_ANSWER_BYTES) {
				void reader.cancel().catch(() => undefined)
				return undefined
			}
			chunks.push(value)
		}
	} catch {
		return undefined
	}
	const bytes = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} catch {
		return undefined
	}
}

function isLoopbackHttp(url: URL, seams: Seams): boolean {
	return seams.allowLoopbackHttp === true && url.protocol === 'http:' && url.hostname === '127.0.0.1'
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
