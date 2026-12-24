import { afterEach, describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { post, UNEXPECTED_POST_FAILURE } from '../post'
import { json, loopback, recordingCore, runMain, SECRETS, SESSION_TOKEN, SENTINEL_MESSAGE, stopStubs, stub } from './support'

const expires = 'it expires on its own within 10 minutes'

afterEach(stopStubs)

const saved = (origin: string) =>
	new Map([
		['origin', origin],
		['session', SESSION_TOKEN],
	])

describe('the post step', () => {
	test('revokes the session the main step opened', async () => {
		const state = new Map<string, string>()
		const { broker } = await runMain({
			state,
			broker: (request) => (new URL(request.url).pathname === '/v1/revoke' ? json(200, { revoked: true }) : json(200, { token: SESSION_TOKEN, expiresAt: '2026-12-22T10:10:00.000Z' })),
		})

		const { core, calls, printed } = recordingCore({ state })
		await post(core, loopback)

		expect(broker.received.map((request) => request.path)).toEqual(['/v1/assume-role', '/v1/revoke'])
		expect(broker.received[1]?.headers.get('authorization')).toBe(`Bearer ${SESSION_TOKEN}`)
		expect(calls('setSecret')).toEqual([{ call: 'setSecret', secret: SESSION_TOKEN }])
		expect(calls('info')).toEqual([{ call: 'info', message: 'Broker session revoked' }])
		expect(calls('warning')).toEqual([])
		expect(calls('setFailed')).toEqual([])
		expect(printed()).not.toContain(SESSION_TOKEN)
	})

	test('does nothing when no session was saved', async () => {
		const broker = stub('broker', () => json(200, { revoked: true }))
		const { core, events } = recordingCore({})
		await post(core, loopback)
		expect(events).toEqual([])
		expect(broker.received).toEqual([])
	})

	test.each([
		['an empty body', {}],
		['revoked: false', { revoked: false }],
		['revoked as a string', { revoked: 'true' }],
	])('a 200 with %s is no revocation, only a warning', async (_name, body) => {
		const broker = stub('broker', () => json(200, body))
		const { core, calls } = recordingCore({ state: saved(broker.origin) })
		await post(core, loopback)
		expect(calls('warning')).toEqual([{ call: 'warning', message: `The broker answered the revoke with HTTP 200 but did not confirm it; ${expires}` }])
		expect(calls('info')).toEqual([])
		expect(calls('setFailed')).toEqual([])
	})

	test('a refused revoke only warns, and says the session expires on its own', async () => {
		const broker = stub('broker', () => json(401, { error: { type: 'unknown_session' }, detail: 'BODY-DETAIL' }))
		const { core, calls, printed } = recordingCore({ state: saved(broker.origin) })
		await post(core, loopback)
		expect(calls('warning')).toEqual([{ call: 'warning', message: `The broker did not revoke the session (HTTP 401, unknown_session); ${expires}` }])
		expect(calls('setFailed')).toEqual([])
		expect(printed()).not.toContain('BODY-DETAIL')
	})

	test('a session echoed back as the error type is never printed', async () => {
		// A valid session made of lowercase letters, digits and `_` only, as a word-shaped type check would take.
		const lowercase = `cel_${'k3_x'.repeat(10)}abc`
		expect(lowercase).toMatch(/^[a-z][a-z0-9_]{0,63}$/)
		const broker = stub('broker', (request) => json(401, { error: { type: request.headers.get('authorization')?.slice('Bearer '.length) } }))
		const { core, calls, printed } = recordingCore({ state: new Map([['origin', broker.origin], ['session', lowercase]]) })
		await post(core, loopback)
		expect(calls('warning')).toEqual([{ call: 'warning', message: `The broker did not revoke the session (HTTP 401, unrecognized); ${expires}` }])
		expect(printed()).not.toContain(lowercase)
	})

	test('an unreachable the broker only warns', async () => {
		const broker = stub('broker', () => json(200, { revoked: true }))
		broker.stop()
		const { core, calls } = recordingCore({ state: saved(broker.origin) })
		await post(core, loopback)
		expect(calls('warning')).toEqual([{ call: 'warning', message: `The broker could not be reached to revoke the session (network error); ${expires}` }])
		expect(calls('setFailed')).toEqual([])
	})

	test('a redirect is not followed and only warns', async () => {
		const elsewhere = stub('elsewhere', () => json(200, { revoked: true }))
		const broker = stub('broker', () => new Response(null, { status: 307, headers: { location: `${elsewhere.origin}/v1/revoke` } }))
		const { core, calls } = recordingCore({ state: saved(broker.origin) })
		await post(core, loopback)
		expect(broker.received.map((request) => request.path)).toEqual(['/v1/revoke'])
		expect(elsewhere.received).toEqual([])
		expect(calls('warning')).toEqual([{ call: 'warning', message: `The broker answered the revoke with a redirect, HTTP 307, which is not followed; ${expires}` }])
		expect(calls('setFailed')).toEqual([])
	})

	test('a saved origin outside the rules is not called', async () => {
		const broker = stub('broker', () => json(200, { revoked: true }))
		const { core, calls } = recordingCore({ state: saved(broker.origin) })
		await post(core)
		expect(broker.received).toEqual([])
		expect(calls('warning')).toEqual([{ call: 'warning', message: `The saved broker session could not be read, so it was not revoked; ${expires}` }])
	})

	test('an exception only warns, with a fixed message', async () => {
		const { core, calls, printed } = recordingCore({ state: saved('https://broker.example.com'), throwOn: 'getState' })
		await post(core, loopback)
		expect(calls('warning')).toEqual([{ call: 'warning', message: UNEXPECTED_POST_FAILURE }])
		expect(calls('setFailed')).toEqual([])
		expect(printed()).not.toContain(SENTINEL_MESSAGE)
		for (const secret of SECRETS) expect(printed()).not.toContain(secret)
	})
})

describe('action.yml', () => {
	test('runs the post step on Node 24 whatever the job did: succeeded, failed or cancelled', async () => {
		const parsed: unknown = Bun.YAML.parse(await readFile(join(import.meta.dir, '..', '..', 'action.yml'), 'utf8'))
		expect(parsed).toMatchObject({ runs: { using: 'node24', main: 'dist/main.js', post: 'dist/post.js', 'post-if': 'always()' } })
	})
})
