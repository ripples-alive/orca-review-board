import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const lock = JSON.parse(await readFile(join(root, 'scripts/orca-test-sdk.lock.json'), 'utf8'))
const sdkDir = join(root, '.orca', 'sdk', lock.commit)
const args = process.argv.slice(2)
const offline = args.includes('--offline')
const chosen = args.filter((arg) => arg !== '--offline')
const testFile = /\.test\.(?:tsx?|mts|jsx?|mjs)$/i
const ignored = new Set(['node_modules', '.orca', '.git', 'dist', 'out', 'coverage'])

function verify(bytes, expected, name) {
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (bytes.length !== expected.bytes || digest !== expected.sha256) {
    throw new Error(`Orca SDK integrity check failed for ${name}. No tests were started.`)
  }
}

async function ensureSdkFile(name, expected) {
  const file = join(sdkDir, name)
  if (existsSync(file)) {
    verify(await readFile(file), expected, name)
    return
  }
  if (offline) {
    throw new Error(`Missing pinned Orca SDK file ${name}; run npm test once with network access.`)
  }
  const url = `https://raw.githubusercontent.com/${lock.repository}/${lock.commit}/${lock.directory}/${name}`
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`Cannot download ${name}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  verify(bytes, expected, name)
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, bytes, { flag: 'wx' })
  await rename(temporary, file)
}

async function findTests(dir) {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && !ignored.has(entry.name) && !entry.name.startsWith('.')) {
      files.push(...await findTests(path))
    } else if (entry.isFile() && testFile.test(entry.name)) {
      files.push(relative(root, path))
    }
  }
  return files.sort()
}

function selectedTest(path) {
  const absolute = resolve(root, path)
  const within = relative(root, absolute)
  if (isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`) || !testFile.test(within)) {
    throw new Error(`Expected a test file inside this repository, received ${path}`)
  }
  if (!existsSync(absolute)) throw new Error(`Test file does not exist: ${path}`)
  return within
}

try {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 20 || (major === 20 && minor < 6)) {
    throw new Error('Orca test hooks require Node >=20.6.0.')
  }
  const files = chosen.length ? chosen.map(selectedTest) : await findTests(root)
  if (files.length === 0) throw new Error('No test files found.')
  await mkdir(sdkDir, { recursive: true })
  await Promise.all(Object.entries(lock.files).map(([name, expected]) => ensureSdkFile(name, expected)))
  console.log(`Testing ${files.length} files with official Orca SDK ${lock.commit.slice(0, 12)} (mock host).`)
  const child = spawn(process.execPath, [
    '--enable-source-maps',
    '--import', pathToFileURL(join(sdkDir, 'orca-test-register.mjs')).href,
    '--test',
    ...files
  ], {
    cwd: root,
    env: { ...process.env, ORCA_PLUGIN_TEST_ROOT: root, ORCA_BACKGROUND_LAUNCH: '1' },
    stdio: 'inherit'
  })
  child.on('error', (error) => {
    console.error(error.message)
    process.exitCode = 1
  })
  child.on('exit', (code, signal) => {
    if (signal) console.error(`Tests ended on signal ${signal}.`)
    process.exitCode = code ?? 1
  })
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
