import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { once } from 'node:events';
import { scanFiles, searchFiles, createFilePreview } from './files.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('scan includes hidden and ignored files, excludes .git and symlinks', async t => {
  const dir = await fixture(t);
  await mkdir(join(dir, '.git'));
  await mkdir(join(dir, '.hidden'));
  await mkdir(join(dir, 'ignored'));
  for (const path of ['.git/config', '.hidden/a', 'ignored/b', '.gitignore', 'line\nbreak', 'space name']) {
    await writeFile(join(dir, path), path === '.gitignore' ? 'ignored/\n' : 'content');
  }
  await symlink(dir, join(dir, 'loop'));
  await symlink(join(dir, '.gitignore'), join(dir, 'file-link'));
  assert.deepEqual(await scanFiles(dir), {
    files: ['.gitignore', '.hidden/a', 'ignored/b', 'line\nbreak', 'space name'], warnings: [],
  });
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

async function previewFixture(t) {
  const dir = await fixture(t);
  const preview = createFilePreview(dir);
  t.after(() => preview.close());
  return { dir, preview };
}

test('preview escapes HTML, sends restrictive CSP, supports HEAD and rejects other methods', async t => {
  const { dir, preview } = await previewFixture(t);
  const name = '<script>.txt';
  await writeFile(join(dir, name), '<script>alert("x")</script>&\'');
  const url = await preview.url(name);
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(response.headers.get('content-security-policy'), /sandbox/);
  const html = await response.text();
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;'));
  assert.ok(!html.includes('<script>'));
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('content-length'), response.headers.get('content-length'));
  const post = await fetch(url, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
});

test('preview blocks traversal, absolute paths, external symlinks and wrong tokens without root disclosure', async t => {
  const { dir, preview } = await previewFixture(t);
  const outside = await fixture(t);
  await writeFile(join(outside, 'secret'), 'secret');
  await writeFile(join(dir, 'safe'), 'safe');
  await symlink(outside, join(dir, 'escape'));
  await symlink(join(dir, 'safe'), join(dir, 'internal'));
  const valid = await preview.url('safe');
  for (const path of ['../secret', join(outside, 'secret'), 'escape/secret', '../' + dir.split('/').at(-1) + '-sibling/secret']) {
    await assert.rejects(preview.url(path));
    const forged = new URL(valid);
    forged.searchParams.set('path', path);
    const response = await fetch(forged);
    assert.equal(response.status, 403);
    assert.ok(!(await response.text()).includes(dir));
  }
  assert.equal((await fetch(await preview.url('internal'))).status, 200);
  const missing = new URL(valid);
  missing.searchParams.set('path', 'missing');
  await assert.rejects(preview.url('missing'), error => !error.message.includes(dir) && error.code === 'ENOENT');
  const response = await fetch(missing);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'Not found');
  assert.equal((await fetch(new URL('/wrong-token', valid))).status, 404);
  // Revalidate at request time after a URL has already been issued.
  await rm(join(dir, 'safe'));
  await symlink(join(outside, 'secret'), join(dir, 'safe'));
  assert.equal((await fetch(valid)).status, 403);
  // O_NOFOLLOW alone does not protect a parent swapped after realpath().
  await rm(join(dir, 'safe'));
  await writeFile(join(dir, 'safe'), 'safe');
  const swapped = join(dir, 'swapped');
  await mkdir(swapped);
  await writeFile(join(swapped, 'safe'), 'safe');
  const request = preview.url('swapped/safe');
  await rm(swapped, { recursive: true });
  await symlink(outside, swapped);
  await writeFile(join(outside, 'safe'), 'OUTSIDE_SECRET');
  const swappedResponse = await fetch(await request);
  assert.ok(swappedResponse.status === 403 || !(await swappedResponse.text()).includes('OUTSIDE_SECRET'));
});

test('preview caps text at 1 MiB and streams full binary with safe download headers', async t => {
  const { dir, preview } = await previewFixture(t);
  await writeFile(join(dir, 'large.txt'), 'a'.repeat(1024 * 1024) + 'HIDDEN_SUFFIX');
  const text = await (await fetch(await preview.url('large.txt'))).text();
  assert.match(text, /Truncated: showing the first 1 MiB/);
  assert.ok(!text.includes('HIDDEN_SUFFIX'));
  const name = 'binary"\r\n文件.bin';
  const binary = Buffer.alloc(2 * 1024 * 1024, 255);
  binary[0] = 0;
  await writeFile(join(dir, name), binary);
  const response = await fetch(await preview.url(name));
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.match(response.headers.get('content-disposition'), /^attachment; filename="binary___/);
  assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), binary);
});

test('preview close works before startup, during startup and with active connections', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'file'), 'text');
  const unused = createFilePreview(dir);
  await unused.close();
  await assert.rejects(unused.url('file'), /closed/);
  const racing = createFilePreview(dir);
  const starting = racing.url('file');
  const rejected = assert.rejects(starting, /closed/);
  await racing.close();
  await rejected;
  const preview = createFilePreview(dir);
  t.after(() => preview.close());
  const urls = await Promise.all([preview.url('file'), preview.url('file')]);
  assert.equal(urls[0], urls[1]);
  const url = new URL(urls[0]);
  const socket = connect(Number(url.port), url.hostname);
  await once(socket, 'connect');
  socket.on('error', error => assert.equal(error.code, 'ECONNRESET'));
  const disconnected = new Promise(resolveClose => socket.once('close', resolveClose));
  socket.write('GET / HTTP/1.1\r\n');
  await preview.close();
  await disconnected;
  await preview.close();
  await assert.rejects(preview.url('file'), /closed/);
  await assert.rejects(fetch(urls[0]));
});
