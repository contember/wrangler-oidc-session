// The committed bundles under Node, with the real @actions/core and its environment-file protocol.
import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACCOUNT_ID } from './support'

// The runner has Node; so must a machine that runs these tests.
const node = Bun.which('node') ?? 'node'
const dist = join(import.meta.dir, '..', '..', 'dist')

async function runBundle(entry: string, env: Record<string, string>) {
	const files = await mkdtemp(join(tmpdir(), 'broker-action-files-'))
	const fileEnv = { GITHUB_ENV: join(files, 'env'), GITHUB_STATE: join(files, 'state'), GITHUB_OUTPUT: join(files, 'output') }
	for (const path of Object.values(fileEnv)) await writeFile(path, '')
	// PATH and what is named here only: none of the runner's own GITHUB_* or ACTIONS_* variables reach the bundle.
	const child = Bun.spawn([node, join(dist, entry)], { env: { PATH: process.env['PATH'] ?? '', ...fileEnv, ...env }, stdout: 'pipe', stderr: 'pipe' })
	const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
	return { stdout, exitCode, exported: await readFile(fileEnv.GITHUB_ENV, 'utf8') }
}

describe('the bundles under Node', () => {
	test('main reads its inputs and fails the step through @actions/core', async () => {
		const result = await runBundle('main.js', {
			'INPUT_BROKER-URL': 'https://broker.example.com',
			INPUT_APPLICATION: 'site@production',
			'INPUT_ACCOUNT-ID': ACCOUNT_ID,
			'INPUT_WORKING-DIRECTORY': '.',
		})
		expect(result.exitCode).toBe(1)
		expect(result.stdout).toContain('::error::GitHub offers this job no OIDC token: the workflow or job needs `permissions: id-token: write`')
		expect(result.exported).toBe('')
	})

	test('main refuses an http: origin, which no input can make the test seam admit', async () => {
		const result = await runBundle('main.js', {
			'INPUT_BROKER-URL': 'http://127.0.0.1:9',
			INPUT_APPLICATION: 'site@production',
			'INPUT_ACCOUNT-ID': ACCOUNT_ID,
		})
		expect(result.exitCode).toBe(1)
		expect(result.stdout).toContain('::error::broker-url must be an https: URL')
	})

	test('post without a saved session does nothing and succeeds', async () => {
		const result = await runBundle('post.js', {})
		expect(result.exitCode).toBe(0)
		expect(result.stdout).toBe('')
	})
})
