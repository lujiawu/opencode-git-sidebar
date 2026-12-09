import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitMessage, quickCommit } from './git-commit.mjs'

const execFileAsync = promisify(execFile)

async function newRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'git-commit-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const git = (...args) => execFileAsync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args], { cwd: dir })
  await git('init', '-q')
  await writeFile(join(dir, 'seed.txt'), 'seed\n')
  await git('add', '.')
  await git('commit', '-qm', 'init')
  await unlink(join(dir, 'seed.txt'))
  await git('add', '-A')
  await git('commit', '-qm', 'cleanup')
  return { dir, git }
}

const status = files => ({ files })

test('commitMessage: all additions produce feat', () => {
  assert.equal(commitMessage(status([{ status: 'A', path: 'a' }, { status: '?', path: 'b' }])), 'feat: add 2 files')
})

test('commitMessage: all deletions produce chore remove', () => {
  assert.equal(commitMessage(status([{ status: 'D', path: 'a' }, { status: 'D', path: 'b' }, { status: 'D', path: 'c' }])), 'chore: remove 3 files')
})

test('commitMessage: mixed reports only nonzero buckets', () => {
  assert.equal(commitMessage(status([{ status: 'A', path: 'a' }, { status: 'M', path: 'b' }, { status: 'D', path: 'c' }])), 'chore: update 3 files (1 added, 1 removed)')
  assert.equal(commitMessage(status([{ status: 'M', path: 'a' }, { status: 'D', path: 'b' }])), 'chore: update 2 files (1 removed)')
  assert.equal(commitMessage(status([{ status: 'M', path: 'a' }, { status: 'A', path: 'b' }])), 'chore: update 2 files (1 added)')
})

test('commitMessage: empty status and safety caps', () => {
  assert.equal(commitMessage(status([])), 'chore: update 0 files')
  assert.equal(commitMessage(status()), 'chore: update 0 files')
  const many = status(Array.from({ length: 1000 }, (_, i) => ({ status: 'M', path: `p${i}` })))
  const msg = commitMessage(many)
  assert(msg.length <= 60)
  assert(!msg.includes('\n'))
  assert.equal(commitMessage(status([{ status: 'A\nB', path: 'a' }])).includes('\n'), false)
})

test('quickCommit: adds and commits with derived message', async t => {
  const { dir, git } = await newRepo(t)
  await writeFile(join(dir, 'new.txt'), 'new\n')
  await mkdir(join(dir, 'sub'))
  await writeFile(join(dir, 'sub', 'other.txt'), 'other\n')
  const result = await quickCommit(dir, status([{ status: '?', path: 'new.txt' }, { status: '?', path: 'sub/other.txt' }]))
  assert.equal(result.ok, true)
  const { stdout } = await git('log', '-1', '--pretty=%s')
  assert.equal(stdout.trim(), 'feat: add 2 files')
  const { stdout: files } = await git('show', '--pretty=', '--name-only', 'HEAD')
  assert.deepEqual(files.trim().split('\n').sort(), ['new.txt', 'sub/other.txt'])
})

test('quickCommit: no changes returns reason without running git', async t => {
  const { dir } = await newRepo(t)
  const result = await quickCommit(dir, status([]))
  assert.deepEqual(result, { ok: false, reason: 'no changes' })
})
