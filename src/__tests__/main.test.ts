import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main, UNAVAILABLE_FAILURE, UNEXPECTED_FAILURE } from '../main'
import { post } from '../post'
import {
	ACCOUNT_ID,
	FRESH_OIDC_TOKEN,
	json,
	loopback,
	OIDC_TOKEN,
	projectWithWrangler,
	recordingCore,
	REQUEST_TOKEN,
	runMain,
	SECRETS,
	sessionAnswer,
	SESSION_TOKEN,
	stopStubs,
	stub,
	writeWrangler,
} from './support'

afterEach(stopStubs)

const expectNoSecret = (printed: string) => {
	for (const secret of SECRETS) expect(printed).not.toContain(secret)
}

describe('a session the broker opens', () => {
	test('is exported as the three Wrangler variables, with every token masked before anything else uses it', async () => {
		const { calls, events, state, printed, github, broker } = await runMain({})

		expect(calls('setFailed')).toEqual([])
		expect(calls('exportVariable')).toEqual([
			{ call: 'exportVariable', name: 'CLOUDFLARE_API_TOKEN', value: SESSION_TOKEN },
			{ call: 'exportVariable', name: 'CLOUDFLARE_ACCOUNT_ID', value: ACCOUNT_ID },
			{ call: 'exportVariable', name: 'CLOUDFLARE_API_BASE_URL', value: `${broker.origin}/cf/client/v4` },
		])
		expect(state.get('session')).toBe(SESSION_TOKEN)
		expect(state.get('origin')).toBe(broker.origin)

		// The token request keeps the runner's own query and adds the audience: the broker's origin.
		expect(github.received).toHaveLength(1)
		expect(github.received[0]?.path).toBe('/_apis/token')
		const query = new URLSearchParams(github.received[0]?.search)
		expect(query.get('api-version')).toBe('2.0')
		expect(query.get('audience')).toBe(broker.origin)
		expect(github.received[0]?.headers.get('authorization')).toBe(`Bearer ${REQUEST_TOKEN}`)

		expect(broker.received.map((request) => request.path)).toEqual(['/v1/assume-role'])
		expect(broker.received[0]?.headers.get('content-type')).toBe('application/json')
		// The runner's request token goes to GitHub only.
		expect(broker.received[0]?.headers.get('authorization')).toBeNull()
		expect(JSON.parse(broker.received[0]?.body ?? '')).toEqual({ token: OIDC_TOKEN, application: 'site@production' })

		const order = events.map((event) => ('secret' in event ? `setSecret ${event.secret}` : 'server' in event ? `fetch ${event.server}` : event.call))
		for (const secret of [REQUEST_TOKEN, OIDC_TOKEN, SESSION_TOKEN]) expect(order).toContain(`setSecret ${secret}`)
		expect(order.indexOf(`setSecret ${REQUEST_TOKEN}`)).toBeLessThan(order.indexOf('fetch github'))
		expect(order.indexOf(`setSecret ${OIDC_TOKEN}`)).toBe(order.indexOf('fetch github') + 1)
		expect(order.indexOf(`setSecret ${SESSION_TOKEN}`)).toBe(order.indexOf('fetch broker') + 1)
		expect(order.indexOf(`setSecret ${SESSION_TOKEN}`)).toBeLessThan(order.indexOf('saveState'))
		// Both states are saved before the first export, so the post step can revoke whatever happens next.
		expect(order.lastIndexOf('saveState')).toBeLessThan(order.indexOf('exportVariable'))
		expect(order.filter((call) => call === 'saveState')).toHaveLength(2)

		expectNoSecret(printed())
	})

	test('an export that throws fails the step with a fixed message, and the saved session is still revoked', async () => {
		const state = new Map<string, string>()
		const { calls, printed, broker } = await runMain({
			throwOn: 'exportVariable',
			state,
			broker: (request) => (new URL(request.url).pathname === '/v1/revoke' ? json(200, { revoked: true }) : json(200, { token: SESSION_TOKEN, expiresAt: '2026-12-22T10:10:00.000Z' })),
		})
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: UNEXPECTED_FAILURE }])
		expect(state.get('session')).toBe(SESSION_TOKEN)
		expectNoSecret(printed())

		const after = recordingCore({ state })
		await post(after.core, loopback)
		expect(broker.received.map((request) => request.path)).toEqual(['/v1/assume-role', '/v1/revoke'])
		expect(after.calls('info')).toEqual([{ call: 'info', message: 'Broker session revoked' }])
	})

	test('a 200 without a session in the expected shape fails without printing the body', async () => {
		const { calls, printed } = await runMain({ broker: () => json(200, { token: 'not-a-session', expiresAt: 'tomorrow', note: 'BODY-TEXT' }) })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker answered HTTP 200 without a session in the expected shape' }])
		expect(printed()).not.toContain('BODY-TEXT')
		expect(calls('exportVariable')).toEqual([])
		expect(calls('saveState')).toEqual([])
	})

	test('an answer past the read bound is not taken', async () => {
		const { calls } = await runMain({
			broker: () => json(200, { token: SESSION_TOKEN, expiresAt: '2026-12-22T10:10:00.000Z', padding: 'x'.repeat(20_000) }),
		})
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker answered HTTP 200 without a session in the expected shape' }])
		expect(calls('exportVariable')).toEqual([])
	})
})

describe('inputs', () => {
	const APPLICATION_RULE = 'application must be <app>@<env>, in lowercase letters, digits, - and _'
	const ACCOUNT_RULE = 'account-id must be 32 lowercase hex characters'
	const malformed: [string, Record<string, string>, string][] = [
		['a missing broker-url', { 'broker-url': '' }, 'broker-url is required'],
		['a broker-url that is no URL', { 'broker-url': 'broker.example.com' }, 'broker-url is not a URL'],
		['an http: broker-url', { 'broker-url': 'http://broker.example.com' }, 'broker-url must be an https: URL'],
		['a broker-url on localhost', { 'broker-url': 'http://localhost:8080' }, 'broker-url must be an https: URL'],
		['a broker-url with credentials', { 'broker-url': 'https://user:secret@broker.example.com' }, 'broker-url must not carry credentials'],
		['a broker-url with a path', { 'broker-url': 'https://broker.example.com/v1' }, 'broker-url must be an origin, with no path'],
		['a broker-url with a query', { 'broker-url': 'https://broker.example.com/?a=1' }, 'broker-url must not have a query'],
		['a broker-url with an empty query', { 'broker-url': 'https://broker.example.com/?' }, 'broker-url must not have a query'],
		['a broker-url with a fragment', { 'broker-url': 'https://broker.example.com/#top' }, 'broker-url must not have a fragment'],
		['an application without an environment', { application: 'site' }, APPLICATION_RULE],
		['an application in upper case', { application: 'Site@production' }, APPLICATION_RULE],
		['an application with an empty environment', { application: 'site@' }, APPLICATION_RULE],
		['a missing application', { application: '' }, APPLICATION_RULE],
		['a short account-id', { 'account-id': 'abc123' }, ACCOUNT_RULE],
		['an account-id in upper case', { 'account-id': ACCOUNT_ID.toUpperCase() }, ACCOUNT_RULE],
		['an account-id of 33 characters', { 'account-id': `${ACCOUNT_ID}0` }, ACCOUNT_RULE],
		['an account-id that is not hex', { 'account-id': 'g123456789abcdef0123456789abcdef' }, ACCOUNT_RULE],
	]
	test.each(malformed)('%s fails before any token is requested', async (_name, inputs, message) => {
		const { calls, github, broker } = await runMain({ inputs })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message }])
		expect(github.received).toEqual([])
		expect(broker.received).toEqual([])
	})

	test('the loopback seam admits 127.0.0.1 over http: and nothing else', async () => {
		const broker = stub('other', () => json(500, {}))
		const { calls } = await runMain({ inputs: { 'broker-url': broker.origin.replace('127.0.0.1', 'localhost') } })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'broker-url must be an https: URL' }])
	})

	test('without the seam, http://127.0.0.1 is refused like any http: URL', async () => {
		const broker = stub('broker', () => json(500, {}))
		const { core, calls } = recordingCore({
			inputs: { 'broker-url': broker.origin, application: 'site@production', 'account-id': ACCOUNT_ID, 'working-directory': await projectWithWrangler('4.176.0') },
		})
		await main(core, { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/x', ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'broker-url must be an https: URL' }])
		expect(broker.received).toEqual([])
	})
})

describe('the installed Wrangler', () => {
	test('missing fails and names the directory it resolved from', async () => {
		const workingDirectory = await projectWithWrangler(null)
		const { calls, github } = await runMain({ workingDirectory })
		expect(calls('setFailed')).toEqual([{
			call: 'setFailed',
			message: `Wrangler is not installed where ${workingDirectory} resolves packages. Install the project's dependencies before this step`,
		}])
		expect(github.received).toEqual([])
	})

	test.each(['4.175.9', '3.200.0', '4.176.0-beta.1', '4.176.0-0'])('%s is too old', async (version) => {
		const { calls, github, broker } = await runMain({ wrangler: version })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: `Wrangler ${version} is older than 4.176.0, the oldest the broker serves` }])
		expect(github.received).toEqual([])
		expect(broker.received).toEqual([])
	})

	test.each([
		'latest',
		'v4.176.0',
		'4.176',
		'04.176.0',
		'4.0176.0',
		'4.176.00',
		'4.176.0-',
		'4.176.0-01',
		'4.176.0-beta..1',
		'4.176.0-beta.',
		'4.176.0+',
		'4.176.0+build..1',
		'4.176.0-be_ta',
		'9007199254740993.0.0',
	])('%s is not a version the broker can compare', async (version) => {
		const { calls, github } = await runMain({ wrangler: version })
		expect(calls('setFailed')).toHaveLength(1)
		expect(calls('setFailed')[0]).toMatchObject({ message: expect.stringContaining('names no version the broker can compare') })
		expect(github.received).toEqual([])
	})

	test.each(['4.177.0', '5.0.0', '4.177.0-rc.1+build.5'])('%s is newer than the call table: a warning, and the session still opens', async (version) => {
		const { calls } = await runMain({ wrangler: version })
		expect(calls('warning')).toEqual([{
			call: 'warning',
			message: `Wrangler ${version} is newer than 4.176.x, the newest the broker's call table is recorded against; the broker refuses calls it does not know`,
		}])
		expect(calls('setFailed')).toEqual([])
		expect(calls('exportVariable')).toHaveLength(3)
	})

	test.each(['4.176.0', '4.176.12', '4.176.3+build.7'])('%s passes without a warning', async (version) => {
		const { calls } = await runMain({ wrangler: version })
		expect(calls('warning')).toEqual([])
		expect(calls('setFailed')).toEqual([])
	})

	describe('resolved as Node resolves it from the working directory', () => {
		async function workspace() {
			const root = await mkdtemp(join(tmpdir(), 'broker-action-workspace-'))
			await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'workspace', private: true }))
			const app = join(root, 'packages', 'app')
			await mkdir(app, { recursive: true })
			await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'app', private: true }))
			return { root, app }
		}

		test('hoisted to the workspace root', async () => {
			const { root, app } = await workspace()
			await writeWrangler(join(root, 'node_modules', 'wrangler'), '4.175.0')
			const { calls } = await runMain({ workingDirectory: app })
			expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'Wrangler 4.175.0 is older than 4.176.0, the oldest the broker serves' }])
		})

		test('nested in the package, ahead of a hoisted one', async () => {
			const { root, app } = await workspace()
			await writeWrangler(join(root, 'node_modules', 'wrangler'), '4.175.0')
			await writeWrangler(join(app, 'node_modules', 'wrangler'), '4.176.2')
			const { calls } = await runMain({ workingDirectory: app })
			expect(calls('setFailed')).toEqual([])
			expect(calls('exportVariable')).toHaveLength(3)
		})

		test('a pnpm symlink into the store', async () => {
			const { root, app } = await workspace()
			const stored = join(root, 'node_modules', '.pnpm', 'wrangler@4.177.1', 'node_modules', 'wrangler')
			await writeWrangler(stored, '4.177.1')
			await mkdir(join(app, 'node_modules'), { recursive: true })
			await symlink(stored, join(app, 'node_modules', 'wrangler'), 'dir')
			const { calls } = await runMain({ workingDirectory: app })
			expect(calls('warning')).toEqual([expect.objectContaining({ message: expect.stringContaining('Wrangler 4.177.1 is newer than 4.176.x') })])
			expect(calls('setFailed')).toEqual([])
		})
	})
})

describe("The broker's refusal", () => {
	test.each([301, 302, 307, 308])('a %i from assume-role is not followed', async (status) => {
		const elsewhere = stub('elsewhere', () => json(200, { token: SESSION_TOKEN, expiresAt: '2026-12-22T10:10:00.000Z' }))
		const { calls, broker } = await runMain({
			broker: () => new Response(null, { status, headers: { location: `${elsewhere.origin}/followed` } }),
		})
		expect(broker.received.map((request) => request.path)).toEqual(['/v1/assume-role'])
		expect(elsewhere.received).toEqual([])
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: `The broker refused the session: HTTP ${status}, a redirect, which is not followed` }])
		expect(calls('exportVariable')).toEqual([])
		expect(calls('saveState')).toEqual([])
	})

	test('a 4xx is reported by its error type and status, never its body', async () => {
		const { calls, printed } = await runMain({ broker: (_request, body) => json(403, { error: { type: 'not_authorized', detail: 'BODY-DETAIL' }, echo: body }) })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker refused the session: HTTP 403, not_authorized' }])
		expect(printed()).not.toContain('BODY-DETAIL')
		expect(calls('exportVariable')).toEqual([])
	})

	test('an error type outside the protocol is printed as unrecognized', async () => {
		const { calls } = await runMain({ broker: () => json(401, { error: { type: `leaked ${OIDC_TOKEN}` } }) })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker refused the session: HTTP 401, unrecognized' }])
	})

	test('a lowercase token echoed back as the error type is never printed', async () => {
		// Lowercase letters, digits and `_` only: a word-shaped type check would have taken it for a type.
		const lowercase = `cel_${'k3_x'.repeat(10)}abc`
		expect(lowercase).toMatch(/^[a-z][a-z0-9_]{0,63}$/)
		const { calls, printed } = await runMain({ broker: () => json(403, { error: { type: lowercase } }) })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker refused the session: HTTP 403, unrecognized' }])
		expect(printed()).not.toContain(lowercase)
	})

	test('a 5xx that is not JSON is reported by its status', async () => {
		const { calls, printed } = await runMain({ broker: () => new Response('<html>BODY-DETAIL</html>', { status: 502 }) })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker refused the session: HTTP 502, no error type' }])
		expect(printed()).not.toContain('BODY-DETAIL')
	})

	test('an unreachable the broker fails the step', async () => {
		const gone = stub('gone', () => json(500, {}))
		gone.stop()
		const { calls } = await runMain({ inputs: { 'broker-url': gone.origin } })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker could not be reached: network error' }])
	})
})

describe("a the broker that cannot load the key set of GitHub's OIDC issuer", () => {
	const unavailable = () => json(503, { error: { type: 'unavailable' } })
	/** GitHub's token endpoint, issuing `tokens` in order and refusing once they run out. */
	const issuing = (...tokens: string[]) => {
		let next = 0
		return () => {
			const value = tokens[next]
			next += 1
			return value === undefined ? json(500, {}) : json(200, { value })
		}
	}
	/** The broker answering `answers` in order, the last one again once they run out. */
	const answering = (...answers: (() => Response)[]) => {
		let next = 0
		return () => {
			const answer = answers[Math.min(next, answers.length - 1)] ?? unavailable
			next += 1
			return answer()
		}
	}
	const sentTokens = (received: readonly { readonly body: string }[]) => received.map((request) => JSON.parse(request.body).token)
	const indexOfNth = (order: readonly string[], label: string, nth: number) => order.reduce<number[]>((found, value, index) => (value === label ? [...found, index] : found), [])[nth] ?? Number.NaN
	const RETRY_1 = 'The broker is temporarily unavailable (attempt 1 of 3); retrying in 45 s'
	const RETRY_2 = 'The broker is temporarily unavailable (attempt 2 of 3); retrying in 90 s'

	test('a 503 unavailable is retried with a fresh token, masked before it is sent, and the session opens', async () => {
		const { calls, events, printed, github, broker, waits } = await runMain({
			github: issuing(OIDC_TOKEN, FRESH_OIDC_TOKEN),
			broker: answering(unavailable, sessionAnswer),
		})
		expect(calls('setFailed')).toEqual([])
		expect(calls('exportVariable')).toHaveLength(3)
		expect(github.received).toHaveLength(2)
		expect(broker.received.map((request) => request.path)).toEqual(['/v1/assume-role', '/v1/assume-role'])
		expect(sentTokens(broker.received)).toEqual([OIDC_TOKEN, FRESH_OIDC_TOKEN])
		expect(waits).toEqual([45_000])
		expect(calls('info')[0]).toEqual({ call: 'info', message: RETRY_1 })

		const order = events.map((event) => ('secret' in event ? `setSecret ${event.secret}` : 'server' in event ? `fetch ${event.server}` : event.call))
		expect(order.indexOf(`setSecret ${FRESH_OIDC_TOKEN}`)).toBe(order.lastIndexOf('fetch github') + 1)
		expect(order.indexOf(`setSecret ${FRESH_OIDC_TOKEN}`)).toBeLessThan(order.lastIndexOf('fetch broker'))
		expectNoSecret(printed())
	})

	test('fails after exactly three attempts, each with a fresh token, waiting 45 s and then 90 s', async () => {
		const third = `${FRESH_OIDC_TOKEN}3`
		const { calls, events, printed, github, broker, waits } = await runMain({ github: issuing(OIDC_TOKEN, FRESH_OIDC_TOKEN, third), broker: unavailable })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: UNAVAILABLE_FAILURE }])
		expect(UNAVAILABLE_FAILURE).toBe(
			"The broker refused the session: HTTP 503, unavailable, 3 times. It could not load the key set of GitHub's OIDC issuer; a re-run later should pass",
		)
		expect(github.received).toHaveLength(3)
		expect(sentTokens(broker.received)).toEqual([OIDC_TOKEN, FRESH_OIDC_TOKEN, third])
		expect(waits).toEqual([45_000, 90_000])
		expect(calls('info')).toEqual([{ call: 'info', message: RETRY_1 }, { call: 'info', message: RETRY_2 }])
		expect(calls('exportVariable')).toEqual([])
		expect(calls('saveState')).toEqual([])
		expectNoSecret(printed())

		// Each attempt: the wait ends, GitHub issues a token, the token is masked, and only then the broker is asked.
		const order = events.map((event) => ('secret' in event ? `setSecret ${event.secret}` : 'server' in event ? `fetch ${event.server}` : event.call))
		const attempts = [OIDC_TOKEN, FRESH_OIDC_TOKEN, third].map((token, attempt) => ({
			waitEnd: attempt === 0 ? -1 : indexOfNth(order, 'waitEnd', attempt - 1),
			github: indexOfNth(order, 'fetch github', attempt),
			masked: order.indexOf(`setSecret ${token}`),
			broker: indexOfNth(order, 'fetch broker', attempt),
		}))
		for (const { waitEnd, github: issued, masked, broker: asked } of attempts) {
			expect(issued).toBeGreaterThan(waitEnd)
			expect(masked).toBeGreaterThan(issued)
			expect(asked).toBeGreaterThan(masked)
		}
	})

	test('a retry the broker then refuses otherwise fails with that refusal', async () => {
		const { calls, broker, waits } = await runMain({
			github: issuing(OIDC_TOKEN, FRESH_OIDC_TOKEN),
			broker: answering(unavailable, () => json(403, { error: { type: 'not_authorized' } })),
		})
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker refused the session: HTTP 403, not_authorized' }])
		expect(broker.received).toHaveLength(2)
		expect(waits).toEqual([45_000])
	})

	test('a fresh token GitHub then refuses fails the step without another assume-role', async () => {
		const { calls, broker, waits } = await runMain({ github: issuing(OIDC_TOKEN), broker: unavailable })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'GitHub did not issue an OIDC token for this job: HTTP 500' }])
		expect(broker.received).toHaveLength(1)
		expect(waits).toEqual([45_000])
	})

	test.each<[number, unknown, string]>([
		[503, { error: { type: 'internal' } }, 'HTTP 503, internal'],
		[503, { error: { type: 'jwks_unavailable' } }, 'HTTP 503, jwks_unavailable'],
		[503, {}, 'HTTP 503, no error type'],
		[500, { error: { type: 'unavailable' } }, 'HTTP 500, unavailable'],
		[502, { error: { type: 'unavailable' } }, 'HTTP 502, unavailable'],
		[429, { error: { type: 'rate_limited' } }, 'HTTP 429, rate_limited'],
		[400, { error: { type: 'malformed_request' } }, 'HTTP 400, malformed_request'],
		[401, { error: { type: 'expired' } }, 'HTTP 401, expired'],
		[403, { error: { type: 'not_authorized' } }, 'HTTP 403, not_authorized'],
	])('a %i with %j is not retried', async (status, body, described) => {
		const { calls, github, broker, waits } = await runMain({ broker: () => json(status, body) })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: `The broker refused the session: ${described}` }])
		expect(github.received).toHaveLength(1)
		expect(broker.received).toHaveLength(1)
		expect(waits).toEqual([])
		expect(calls('info')).toEqual([])
	})

	test('a redirect or an unreachable the broker is not retried', async () => {
		const redirected = await runMain({ broker: () => new Response(null, { status: 307, headers: { location: '/elsewhere' } }) })
		expect(redirected.broker.received).toHaveLength(1)
		expect(redirected.waits).toEqual([])

		const gone = stub('gone', () => json(500, {}))
		gone.stop()
		const unreachable = await runMain({ inputs: { 'broker-url': gone.origin } })
		expect(unreachable.calls('setFailed')).toEqual([{ call: 'setFailed', message: 'The broker could not be reached: network error' }])
		expect(unreachable.github.received).toHaveLength(1)
		expect(unreachable.waits).toEqual([])
	})
})

describe('the OIDC token', () => {
	const NO_PERMISSION = 'GitHub offers this job no OIDC token: the workflow or job needs `permissions: id-token: write`'

	test.each([
		['no variables', {}],
		['no request URL', { ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN }],
		['no request token', { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/x' }],
	])('a job without `id-token: write` (%s) fails and says so, before any request', async (_name, env) => {
		const { calls, github, broker } = await runMain({ env: () => env })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: NO_PERMISSION }])
		expect(github.received).toEqual([])
		expect(broker.received).toEqual([])
	})

	test.each([301, 302, 307, 308])('a %i from the token endpoint is not followed, and its Location gets no request', async (status) => {
		const elsewhere = stub('elsewhere', () => json(200, { value: OIDC_TOKEN }))
		const { calls, github, broker, printed } = await runMain({
			github: () => new Response(null, { status, headers: { location: `${elsewhere.origin}/token` } }),
		})
		expect(github.received).toHaveLength(1)
		expect(elsewhere.received).toEqual([])
		expect(broker.received).toEqual([])
		expect(calls('setFailed')).toEqual([{
			call: 'setFailed',
			message: `GitHub's OIDC token endpoint answered HTTP ${status}, a redirect, which is not followed`,
		}])
		expectNoSecret(printed())
	})

	test('a non-200 is reported by its status, never its body', async () => {
		const { calls, printed, broker } = await runMain({ github: (request) => json(403, { message: `refused ${request.headers.get('authorization')}` }) })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'GitHub did not issue an OIDC token for this job: HTTP 403' }])
		expect(broker.received).toEqual([])
		expectNoSecret(printed())
	})

	test.each([
		['no value', {}],
		['a value that is no JWT', { value: 'not a jwt' }],
		['a value that is no string', { value: 42 }],
		['a value past the length bound', { value: `${'a'.repeat(9000)}.b.c` }],
	])('a 200 with %s fails', async (_name, body) => {
		const { calls, broker } = await runMain({ github: () => json(200, body) })
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'GitHub answered HTTP 200 without an OIDC token in the expected shape' }])
		expect(broker.received).toEqual([])
	})

	test('a token endpoint that is not https: is refused', async () => {
		const { calls } = await runMain({
			env: () => ({ ACTIONS_ID_TOKEN_REQUEST_URL: 'http://token.example/x', ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN }),
		})
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: 'ACTIONS_ID_TOKEN_REQUEST_URL is not an https: URL' }])
	})

	test('an unreachable token endpoint fails the step', async () => {
		const gone = stub('gone', () => json(500, {}))
		gone.stop()
		const { calls } = await runMain({
			env: () => ({ ACTIONS_ID_TOKEN_REQUEST_URL: `${gone.origin}/token`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN }),
		})
		expect(calls('setFailed')).toEqual([{ call: 'setFailed', message: "GitHub's OIDC token endpoint could not be reached: network error" }])
	})
})

describe('no failure path prints a token', () => {
	// Each stub echoes every secret it can see into its answer; the action prints none of it.
	const echo = (status: number, type = 'not_authorized') => (request: Request, body: string) =>
		json(status, { error: { type }, echo: [request.headers.get('authorization'), body, ...SECRETS] })
	const paths: [string, Parameters<typeof runMain>[0]][] = [
		['a malformed input', { inputs: { application: 'site' } }],
		['no id-token permission', { env: () => ({}) }],
		['Wrangler missing', { wrangler: null }],
		['Wrangler too old', { wrangler: '4.0.0' }],
		['a token endpoint refusal', { github: echo(401) }],
		['a token endpoint redirect', { github: () => new Response(JSON.stringify(SECRETS), { status: 302, headers: { location: '/x' } }) }],
		['a malformed token answer', { github: (request) => json(200, { value: request.headers.get('authorization') }) }],
		['an unreachable token endpoint', { env: () => ({ ACTIONS_ID_TOKEN_REQUEST_URL: 'https://127.0.0.1:1/token', ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN }) }],
		['a the broker 401', { broker: echo(401) }],
		['a the broker 403', { broker: echo(403) }],
		['a the broker 429', { broker: echo(429) }],
		['a the broker 503', { broker: echo(503) }],
		['a the broker 503 unavailable on every attempt', { broker: echo(503, 'unavailable') }],
		['a the broker redirect', { broker: () => new Response(JSON.stringify(SECRETS), { status: 307, headers: { location: '/x' } }) }],
		['a malformed session answer', { broker: (_request, body) => json(200, { token: body, expiresAt: SESSION_TOKEN }) }],
		['an unreachable the broker', { inputs: { 'broker-url': 'http://127.0.0.1:1' } }],
		['an exception after the session opened', { throwOn: 'exportVariable' }],
	]
	test.each(paths)('%s', async (_name, options) => {
		const { calls, printed } = await runMain(options)
		expect(calls('setFailed')).toHaveLength(1)
		expectNoSecret(printed())
	})
})
