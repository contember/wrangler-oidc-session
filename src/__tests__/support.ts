import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Core } from '../protocol'
import { main } from '../main'

export type Event =
	| { readonly call: 'setSecret'; readonly secret: string }
	| { readonly call: 'exportVariable'; readonly name: string; readonly value: string }
	| { readonly call: 'saveState'; readonly name: string; readonly value: string }
	| { readonly call: 'setFailed' | 'warning' | 'info'; readonly message: string }
	| { readonly call: 'fetch'; readonly server: string; readonly path: string }
	| { readonly call: 'waitStart' | 'waitEnd'; readonly milliseconds: number }

/**
 * An `@actions/core` that records every call into `events`, with the inputs given and the state it was given or saved.
 * `throwOn` makes one call throw an error whose message is `SENTINEL_MESSAGE`.
 */
export function recordingCore(options: {
	readonly inputs?: Readonly<Record<string, string>>
	readonly state?: Map<string, string>
	readonly events?: Event[]
	readonly throwOn?: 'exportVariable' | 'getState'
}) {
	const events = options.events ?? []
	const state = options.state ?? new Map<string, string>()
	const core: Core = {
		getInput: (name) => options.inputs?.[name] ?? '',
		setSecret: (secret) => events.push({ call: 'setSecret', secret }),
		exportVariable: (name, value) => {
			if (options.throwOn === 'exportVariable') throw new Error(SENTINEL_MESSAGE)
			events.push({ call: 'exportVariable', name, value })
		},
		saveState: (name, value) => {
			events.push({ call: 'saveState', name, value })
			state.set(name, value)
		},
		getState: (name) => {
			if (options.throwOn === 'getState') throw new Error(SENTINEL_MESSAGE)
			return state.get(name) ?? ''
		},
		setFailed: (message) => events.push({ call: 'setFailed', message }),
		warning: (message) => events.push({ call: 'warning', message }),
		info: (message) => events.push({ call: 'info', message }),
	}
	/** Everything the action would have printed to the job log. */
	const printed = () => events.flatMap((event) => ('message' in event ? [event.message] : [])).join('\n')
	const calls = (name: Event['call']) => events.filter((event) => event.call === name)
	return { core, events, state, printed, calls }
}

export const OIDC_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ0ZXN0In0.c2lnbmF0dXJlLW9mLXRoZS1vaWRjLXRva2Vu'
/** The token GitHub issues on a second request, for a retry. */
export const FRESH_OIDC_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJmcmVzaCJ9.c2lnbmF0dXJlLW9mLWEtZnJlc2gtdG9rZW4'
export const REQUEST_TOKEN = 'runner-request-token-SENTINEL-7f3a9c'
export const SESSION_TOKEN = `cel_${'A'.repeat(20)}-_${'z'.repeat(21)}`
export const SENTINEL_MESSAGE = `thrown while holding ${REQUEST_TOKEN} ${OIDC_TOKEN} ${SESSION_TOKEN}`
/** Every secret a test hands the action; none may reach the job log. */
export const SECRETS = [REQUEST_TOKEN, OIDC_TOKEN, FRESH_OIDC_TOKEN, SESSION_TOKEN]
export const ACCOUNT_ID = '0123456789abcdef0123456789abcdef'

/** A stub server on 127.0.0.1 (the broker, or GitHub's token endpoint); every request it receives is recorded. */
export function stubServer(name: string, answer: (request: Request, body: string) => Response | Promise<Response>, events?: Event[]) {
	const received: { readonly path: string; readonly search: string; readonly headers: Headers; readonly body: string }[] = []
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const url = new URL(request.url)
			const body = await request.text()
			received.push({ path: url.pathname, search: url.search, headers: request.headers, body })
			events?.push({ call: 'fetch', server: name, path: url.pathname })
			return await answer(request, body)
		},
	})
	return { origin: `http://127.0.0.1:${server.port}`, received, stop: () => server.stop(true) }
}

/** Wrangler's package.json as 4.176 ships it, its `exports` included, at `version`. */
export async function writeWrangler(directory: string, version: string): Promise<void> {
	await mkdir(directory, { recursive: true })
	const exports = { '.': { default: './wrangler-dist/cli.js' }, './package.json': './package.json' }
	await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'wrangler', version, main: 'wrangler-dist/cli.js', exports }))
}

/** A working directory whose node_modules holds a Wrangler of `version`, or none when `version` is null. */
export async function projectWithWrangler(version: string | null): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'broker-action-project-'))
	await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'project', private: true }))
	if (version !== null) {
		await writeWrangler(join(dir, 'node_modules', 'wrangler'), version)
	}
	return dir
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

type Answer = Parameters<typeof stubServer>[1]
const running: (() => void)[] = []

/** Stops every stub `stub` started; each test file calls it after each test. */
export function stopStubs(): void {
	for (const stop of running.splice(0)) stop()
}

export function stub(name: string, answer: Answer, events?: Event[]) {
	const started = stubServer(name, answer, events)
	running.push(started.stop)
	return started
}

export const sessionAnswer = () => json(200, { token: SESSION_TOKEN, expiresAt: '2026-12-22T10:10:00.000Z' })
export const idTokenAnswer = () => json(200, { value: OIDC_TOKEN })
export const loopback = { allowLoopbackHttp: true }

/**
 * Runs the main step against a GitHub token endpoint stub and a the broker stub, both on 127.0.0.1. `env` replaces the
 * runner's variables, which by default name the GitHub stub with a query of its own, as the runner's URL carries one.
 * A wait before a retry returns at once; `waits` records each one asked for.
 */
export async function runMain(options: {
	readonly broker?: Answer
	readonly github?: Answer
	readonly wrangler?: string | null
	readonly workingDirectory?: string
	readonly inputs?: Readonly<Record<string, string>>
	readonly env?: (github: string) => Readonly<Record<string, string>>
	readonly throwOn?: 'exportVariable'
	readonly state?: Map<string, string>
}) {
	const events: Event[] = []
	const github = stub('github', options.github ?? idTokenAnswer, events)
	const broker = stub('broker', options.broker ?? sessionAnswer, events)
	const workingDirectory = options.workingDirectory ?? (await projectWithWrangler(options.wrangler === undefined ? '4.176.0' : options.wrangler))
	const recorder = recordingCore({
		inputs: { 'broker-url': broker.origin, application: 'site@production', 'account-id': ACCOUNT_ID, 'working-directory': workingDirectory, ...options.inputs },
		events,
		state: options.state,
		throwOn: options.throwOn,
	})
	const env = options.env?.(github.origin) ?? {
		ACTIONS_ID_TOKEN_REQUEST_URL: `${github.origin}/_apis/token?api-version=2.0`,
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
	}
	const waits: number[] = []
	// Resolves on a later timer, so a wait the action does not await lets its next request start before `waitEnd`.
	const wait = async (milliseconds: number) => {
		waits.push(milliseconds)
		events.push({ call: 'waitStart', milliseconds })
		await new Promise((resolve) => setTimeout(resolve, 50))
		events.push({ call: 'waitEnd', milliseconds })
	}
	await main(recorder.core, env, { ...loopback, wait })
	return { ...recorder, github, broker, waits }
}
