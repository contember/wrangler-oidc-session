import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
	API_BASE_PATH,
	ASSUME_ROLE_PATH,
	type Called,
	type Core,
	describeRefusal,
	type Env,
	type Parsed,
	parseErrorType,
	parseOrigin,
	credentialedRequest,
	idTokenUrl,
	parseIdToken,
	parseSession,
	type Seams,
	STATE_ORIGIN,
	STATE_SESSION,
} from './protocol'

type Version = readonly [major: number, minor: number, patch: number]

/** The oldest Wrangler the broker serves. */
export const WRANGLER_OLDEST: Version = [4, 176, 0]
/** The newest Wrangler minor the broker's call table is recorded against, any patch of it. */
export const WRANGLER_NEWEST_RECORDED: readonly [major: number, minor: number] = [4, 176]

// The broker's application name: `<app>@<env>`.
const APPLICATION = /^[a-z0-9][a-z0-9_-]{0,62}@[a-z0-9][a-z0-9_-]{0,31}$/
const ACCOUNT_ID = /^[0-9a-f]{32}$/
// semver.org's grammar: no leading zeros, dot-separated non-empty prerelease and build identifiers.
const NUMERIC = '0|[1-9]\\d*'
const PRERELEASE_ID = `(?:${NUMERIC}|\\d*[A-Za-z-][0-9A-Za-z-]*)`
const SEMVER = new RegExp(
	`^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})(-${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
)

type Inputs = {
	readonly origin: string
	readonly application: string
	readonly accountId: string
	readonly workingDirectory: string
}

export const UNEXPECTED_FAILURE = 'The action failed unexpectedly'

/** The waits before each retry of a 503 `unavailable`: the broker could not load the key set of GitHub's OIDC issuer. */
export const UNAVAILABLE_RETRY_WAITS_MS: readonly number[] = [45_000, 90_000]
const UNAVAILABLE_ATTEMPTS = UNAVAILABLE_RETRY_WAITS_MS.length + 1
export const UNAVAILABLE_FAILURE = `The broker refused the session: HTTP 503, unavailable, ${UNAVAILABLE_ATTEMPTS} times. `
	+ "It could not load the key set of GitHub's OIDC issuer; a re-run later should pass"

/** Exchanges the run's OIDC token for a broker session and points Wrangler at the broker. */
export async function main(core: Core, env: Env, seams: Seams = {}): Promise<void> {
	try {
		await openSession(core, env, seams)
	} catch {
		// A fixed message: an exception's own may carry what it was handling.
		core.setFailed(UNEXPECTED_FAILURE)
	}
}

async function openSession(core: Core, env: Env, seams: Seams): Promise<void> {
	const inputs = readInputs(core, seams)
	if (!inputs.ok) {
		core.setFailed(inputs.message)
		return
	}
	const { origin, application, accountId, workingDirectory } = inputs.value
	const requestUrl = env['ACTIONS_ID_TOKEN_REQUEST_URL']
	const requestToken = env['ACTIONS_ID_TOKEN_REQUEST_TOKEN']
	if (requestUrl === undefined || requestUrl === '' || requestToken === undefined || requestToken === '') {
		core.setFailed('GitHub offers this job no OIDC token: the workflow or job needs `permissions: id-token: write`')
		return
	}
	core.setSecret(requestToken)
	const wrangler = await checkWrangler(workingDirectory)
	if (!wrangler.ok) {
		core.setFailed(wrangler.message)
		return
	}
	if (wrangler.value !== null) {
		core.warning(wrangler.value)
	}

	const wait = seams.wait ?? sleep
	let called: Called
	for (let attempt = 1;; attempt += 1) {
		// Every attempt sends a fresh token, never one the broker has already received.
		const oidcToken = await requestIdToken(requestUrl, requestToken, origin, seams)
		if (!oidcToken.ok) {
			core.setFailed(oidcToken.message)
			return
		}
		core.setSecret(oidcToken.value)

		called = await credentialedRequest(`${origin}${ASSUME_ROLE_PATH}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ token: oidcToken.value, application }),
		})
		if (!isUnavailable(called)) {
			break
		}
		const delay = UNAVAILABLE_RETRY_WAITS_MS[attempt - 1]
		if (delay === undefined) {
			core.setFailed(UNAVAILABLE_FAILURE)
			return
		}
		core.info(`The broker is temporarily unavailable (attempt ${attempt} of ${UNAVAILABLE_ATTEMPTS}); retrying in ${delay / 1000} s`)
		await wait(delay)
	}
	if (called.kind === 'unreachable') {
		core.setFailed(`The broker could not be reached: ${called.reason}`)
		return
	}
	if (called.kind === 'redirect') {
		core.setFailed(`The broker refused the session: HTTP ${called.status}, a redirect, which is not followed`)
		return
	}
	if (called.status !== 200) {
		core.setFailed(`The broker refused the session: ${describeRefusal(called.status, called.body)}`)
		return
	}
	const session = parseSession(called.body)
	if (session === null) {
		core.setFailed('The broker answered HTTP 200 without a session in the expected shape')
		return
	}
	core.setSecret(session.token)

	// Saved first, so the post step revokes the session even if an export fails.
	core.saveState(STATE_ORIGIN, origin)
	core.saveState(STATE_SESSION, session.token)
	core.exportVariable('CLOUDFLARE_API_TOKEN', session.token)
	core.exportVariable('CLOUDFLARE_ACCOUNT_ID', accountId)
	core.exportVariable('CLOUDFLARE_API_BASE_URL', `${origin}${API_BASE_PATH}`)
	core.info(`Broker session for ${application} open until ${session.expiresAt}; Wrangler goes through ${origin}${API_BASE_PATH}`)
}

/** A 503 `unavailable`, the only answer worth retrying: a short outage of GitHub's key set. */
function isUnavailable(called: Called): boolean {
	return called.kind === 'answer' && called.status === 503 && parseErrorType(called.body) === 'unavailable'
}

/** The job's OIDC token for `audience`, from the endpoint the runner names, which `id-token: write` turns on. */
async function requestIdToken(requestUrl: string, requestToken: string, audience: string, seams: Seams): Promise<Parsed<string>> {
	const url = idTokenUrl(requestUrl, audience, seams)
	if (url === null) {
		return { ok: false, message: 'ACTIONS_ID_TOKEN_REQUEST_URL is not an https: URL' }
	}
	const called = await credentialedRequest(url, { method: 'GET', headers: { authorization: `Bearer ${requestToken}`, accept: 'application/json' } })
	if (called.kind === 'unreachable') {
		return { ok: false, message: `GitHub's OIDC token endpoint could not be reached: ${called.reason}` }
	}
	if (called.kind === 'redirect') {
		return { ok: false, message: `GitHub's OIDC token endpoint answered HTTP ${called.status}, a redirect, which is not followed` }
	}
	if (called.status !== 200) {
		return { ok: false, message: `GitHub did not issue an OIDC token for this job: HTTP ${called.status}` }
	}
	const token = parseIdToken(called.body)
	return token === null ? { ok: false, message: 'GitHub answered HTTP 200 without an OIDC token in the expected shape' } : { ok: true, value: token }
}

function readInputs(core: Core, seams: Seams): Parsed<Inputs> {
	const url = core.getInput('broker-url')
	const application = core.getInput('application')
	const accountId = core.getInput('account-id')
	const workingDirectory = core.getInput('working-directory')
	if (url === '') {
		return { ok: false, message: 'broker-url is required' }
	}
	const origin = parseOrigin(url, seams)
	if (!origin.ok) {
		return origin
	}
	if (!APPLICATION.test(application)) {
		return { ok: false, message: 'application must be <app>@<env>, in lowercase letters, digits, - and _' }
	}
	if (!ACCOUNT_ID.test(accountId)) {
		return { ok: false, message: 'account-id must be 32 lowercase hex characters' }
	}
	return { ok: true, value: { origin: origin.value, application, accountId, workingDirectory: workingDirectory === '' ? '.' : workingDirectory } }
}

/** The installed Wrangler's version against the broker's bounds, read from its package.json; Wrangler itself never runs. */
export async function checkWrangler(workingDirectory: string): Promise<Parsed<string | null>> {
	const directory = resolve(workingDirectory)
	let path: string
	let text: string
	try {
		// Node's own resolution, as Wrangler's launch from this directory finds it: hoisted, nested or a pnpm symlink.
		path = createRequire(join(directory, 'package.json')).resolve('wrangler/package.json')
		text = await readFile(path, 'utf8')
	} catch {
		return { ok: false, message: `Wrangler is not installed where ${directory} resolves packages. Install the project's dependencies before this step` }
	}
	const version = readVersion(text)
	if (version === null) {
		return { ok: false, message: `${path} names no version the broker can compare` }
	}
	const { shown, release, prerelease } = version
	const toOldest = compare(release, WRANGLER_OLDEST)
	// A prerelease comes before its release.
	if (toOldest < 0 || (toOldest === 0 && prerelease)) {
		return { ok: false, message: `Wrangler ${shown} is older than ${WRANGLER_OLDEST.join('.')}, the oldest the broker serves` }
	}
	const [major, minor] = release
	const [newestMajor, newestMinor] = WRANGLER_NEWEST_RECORDED
	if (major > newestMajor || (major === newestMajor && minor > newestMinor)) {
		return {
			ok: true,
			value: `Wrangler ${shown} is newer than ${newestMajor}.${newestMinor}.x, the newest the broker's call table is recorded against; the broker refuses calls it does not know`,
		}
	}
	return { ok: true, value: null }
}

function readVersion(packageJson: string): { readonly shown: string; readonly release: Version; readonly prerelease: boolean } | null {
	let parsed: unknown
	try {
		parsed = JSON.parse(packageJson)
	} catch {
		return null
	}
	if (typeof parsed !== 'object' || parsed === null || !('version' in parsed) || typeof parsed.version !== 'string') {
		return null
	}
	const match = SEMVER.exec(parsed.version)
	if (match === null) {
		return null
	}
	const release: Version = [Number(match[1]), Number(match[2]), Number(match[3])]
	if (!release.every((component) => Number.isSafeInteger(component))) {
		return null
	}
	return { shown: parsed.version, release, prerelease: match[4] !== undefined }
}

function compare(a: Version, b: Version): number {
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}
