// `build` bundles each entry into dist/; `check` bundles into a temporary directory and fails when dist/ differs from it.
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const committed = join(root, 'dist')
const entries = ['src/bin/main.ts', 'src/bin/post.ts']

// `bun build --target=node`, one self-contained bundle per entry.
async function bundle(outdir: string): Promise<void> {
	const built = await Bun.build({ entrypoints: entries.map((entry) => join(root, entry)), target: 'node', outdir, root: join(root, 'src/bin') })
	if (!built.success) {
		throw new AggregateError(built.logs, 'bun build failed')
	}
}

async function files(dir: string): Promise<Map<string, string>> {
	const found = new Map<string, string>()
	for (const name of (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())) {
		const path = join(name.parentPath, name.name)
		found.set(path.slice(dir.length + 1), await readFile(path, 'utf8'))
	}
	return found
}

const mode = process.argv[2]
if (mode === 'build') {
	await rm(committed, { recursive: true, force: true })
	await bundle(committed)
} else if (mode === 'check') {
	const scratch = await mkdtemp(join(tmpdir(), 'wrangler-oidc-session-dist-'))
	try {
		await bundle(scratch)
		const [expected, actual] = await Promise.all([files(scratch), files(committed).catch(() => new Map<string, string>())])
		const differing = [...new Set([...expected.keys(), ...actual.keys()])].filter((name) => expected.get(name) !== actual.get(name)).sort()
		if (differing.length > 0) {
			console.error(`dist/ is not the build of the source (Bun ${Bun.version}); run \`bun run build\` and commit dist/. Differing: ${differing.join(', ')}`)
			process.exit(1)
		}
		console.log(`dist/ matches the build of the source (Bun ${Bun.version})`)
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
} else {
	console.error('usage: bun scripts/dist.ts build|check')
	process.exit(2)
}
