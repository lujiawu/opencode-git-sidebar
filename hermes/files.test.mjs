import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanFiles, searchFiles } from './files.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(t, dir, ...args) {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function gitRepo(t) {
  const dir = await fixture(t);
  git(t, dir, 'init', '-q');
  return dir;
}

test('scan includes hidden files, excludes .git and symlinks', async t => {
  const dir = await gitRepo(t);
  await mkdir(join(dir, '.hidden'));
  await mkdir(join(dir, 'tracked'));
  for (const path of ['.hidden/a', 'tracked/b', '.gitignore', 'line\nbreak', 'space name']) {
    await writeFile(join(dir, path), 'content');
  }
  git(t, dir, 'add', '.');
  await symlink(dir, join(dir, 'loop'));
  await symlink(join(dir, '.gitignore'), join(dir, 'file-link'));
  assert.deepEqual(await scanFiles(dir), {
    files: ['.gitignore', '.hidden/a', 'line\nbreak', 'space name', 'tracked/b'], warnings: [],
  });
});

test('scan skips files and directories ignored by .gitignore', async t => {
  const dir = await gitRepo(t);
  await writeFile(join(dir, '.gitignore'), 'ignored/\n*.log\nignored-file.txt\n');
  await mkdir(join(dir, 'ignored'));
  await writeFile(join(dir, 'ignored/nested.txt'), 'x');
  await writeFile(join(dir, 'ignored-file.txt'), 'x');
  await writeFile(join(dir, 'keep.log.txt'), 'x');
  await writeFile(join(dir, 'keep.txt'), 'x');
  assert.deepEqual((await scanFiles(dir)).files, ['.gitignore', 'keep.log.txt', 'keep.txt']);
});

test('scan skips paths in .git/info/exclude and nested .gitignore', async t => {
  const dir = await gitRepo(t);
  await writeFile(join(dir, '.git/info/exclude'), 'excluded.txt\nexcluded-dir/\n');
  await writeFile(join(dir, 'excluded.txt'), 'x');
  await mkdir(join(dir, 'excluded-dir'));
  await writeFile(join(dir, 'excluded-dir/x'), 'x');
  await mkdir(join(dir, 'sub'));
  await writeFile(join(dir, 'sub/.gitignore'), 'nested.txt\n');
  await writeFile(join(dir, 'sub/nested.txt'), 'x');
  await writeFile(join(dir, 'sub/kept.txt'), 'x');
  assert.deepEqual((await scanFiles(dir)).files, ['sub/.gitignore', 'sub/kept.txt']);
});

test('scan skips ignored files with spaces and newlines in their names', async t => {
  const dir = await gitRepo(t);
  await writeFile(join(dir, '.gitignore'), '*.tmp\n');
  await writeFile(join(dir, 'odd name\nline.tmp'), 'x');
  await writeFile(join(dir, '中文 name.tmp'), 'x');
  await writeFile(join(dir, 'kept.txt'), 'x');
  assert.deepEqual((await scanFiles(dir)).files, ['.gitignore', 'kept.txt']);
});

test('scan honors ignore rules when dir is a repository subdirectory', async t => {
  const dir = await gitRepo(t);
  await mkdir(join(dir, 'sub'));
  await writeFile(join(dir, 'sub/.gitignore'), '*.log\n');
  await writeFile(join(dir, 'sub/a.log'), 'x');
  await writeFile(join(dir, 'sub/keep.txt'), 'x');
  assert.deepEqual((await scanFiles(join(dir, 'sub'))).files, ['.gitignore', 'keep.txt']);
});

test('scan includes all files in a non-git directory', async t => {
  const dir = await fixture(t);
  for (const path of ['.gitignore', 'a.log', 'b.txt']) await writeFile(join(dir, path), 'x');
  assert.deepEqual((await scanFiles(dir)).files, ['.gitignore', 'a.log', 'b.txt']);
});

test('scan reports directory failures and honors cancellation', async t => {
  const dir = await fixture(t);
  const missing = await scanFiles(join(dir, 'missing'));
  assert.deepEqual(missing.files, []);
  assert.match(missing.warnings[0], /ENOENT/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(scanFiles(dir, { signal: controller.signal }), { name: 'AbortError' });
  await mkdir(join(dir, 'private'));
  await chmod(join(dir, 'private'), 0);
  t.after(() => chmod(join(dir, 'private'), 0o700).catch(() => {}));
  if (process.getuid?.() !== 0) {
    assert.match((await scanFiles(dir)).warnings.join('\n'), /private: EACCES/);
  }
});

const hasFzf = spawnSync('fzf', ['--version']).status === 0;
test('real fzf filters paths, preserves newlines, ignores user defaults and returns no matches', { skip: !hasFzf }, async t => {
  const dir = await fixture(t);
  const opts = join(dir, 'fzf-options');
  await writeFile(opts, '--invalid-option-from-user\n');
  const oldOpts = process.env.FZF_DEFAULT_OPTS;
  const oldFile = process.env.FZF_DEFAULT_OPTS_FILE;
  t.after(() => {
    if (oldOpts === undefined) delete process.env.FZF_DEFAULT_OPTS;
    else process.env.FZF_DEFAULT_OPTS = oldOpts;
    if (oldFile === undefined) delete process.env.FZF_DEFAULT_OPTS_FILE;
    else process.env.FZF_DEFAULT_OPTS_FILE = oldFile;
  });
  process.env.FZF_DEFAULT_OPTS = '--invalid-option-from-user';
  process.env.FZF_DEFAULT_OPTS_FILE = opts;
  const files = ['src/alpha.js', 'src/beta.js', 'odd\nalpha name.js'];
  assert.deepEqual(new Set(await searchFiles(files, 'alpha')), new Set([files[0], files[2]]));
  assert.deepEqual(await searchFiles(files, 'no-such-path'), []);
  assert.deepEqual(new Set(await searchFiles(files, '')), new Set(files));
});

async function fakeFzf(t, source) {
  const dir = await fixture(t);
  await writeFile(join(dir, 'fzf'), `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${oldPath || ''}`;
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  });
}

test('fzf early exit tolerates EPIPE from large input', async t => {
  await fakeFzf(t, 'process.exit(1)');
  assert.deepEqual(await searchFiles(Array(100_000).fill('x'.repeat(100)), 'none'), []);
});

test('fzf rejects process errors and oversized output', async t => {
  await fakeFzf(t, 'process.stdout.write(Buffer.alloc(33 * 1024 * 1024, 97))');
  await assert.rejects(searchFiles([], ''), /exceeded 32 MiB/);
  await writeFile(join(process.env.PATH.split(delimiter)[0], 'fzf'), `#!${process.execPath}\nprocess.exit(2)\n`);
  await assert.rejects(searchFiles([], ''), /code 2/);
  await rm(join(process.env.PATH.split(delimiter)[0], 'fzf'));
  const oldPath = process.env.PATH;
  process.env.PATH = oldPath.split(delimiter)[0];
  await assert.rejects(searchFiles([], ''), { code: 'ENOENT' });
  process.env.PATH = oldPath;
});

test('fzf supports cancellation before and during execution', async t => {
  await fakeFzf(t, 'process.stdin.resume(); setInterval(() => {}, 1000)');
  const controller = new AbortController();
  const search = searchFiles([], '', { signal: controller.signal });
  controller.abort();
  await assert.rejects(search, { name: 'AbortError' });
  await assert.rejects(searchFiles([], '', { signal: controller.signal }), { name: 'AbortError' });
});

test('fzf times out after ten seconds', { timeout: 15_000 }, async t => {
  await fakeFzf(t, 'process.stdin.resume(); setInterval(() => {}, 1000)');
  await assert.rejects(searchFiles([], ''), /timed out after 10 seconds/);
});
