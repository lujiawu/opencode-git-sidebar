import { opendir, realpath, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, relative, isAbsolute, sep, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

export async function scanFiles(dir, { signal } = {}) {
  const files = [];
  const warnings = [];
  const pending = [''];
  while (pending.length) {
    signal?.throwIfAborted();
    const subdir = pending.pop();
    try {
      const entries = await opendir(resolve(dir, subdir));
      for await (const entry of entries) {
        signal?.throwIfAborted();
        if (entry.name === '.git' || entry.isSymbolicLink()) continue;
        const path = subdir ? `${subdir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile()) files.push(path);
      }
    } catch (error) {
      signal?.throwIfAborted();
      warnings.push(`${subdir || '.'}: ${error.code || 'Unable to read directory'}`);
    }
  }
  return { files: files.sort(), warnings };
}

export async function searchFiles(files, query, { signal } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolveResult, reject) => {
    const child = spawn('fzf', ['--read0', '--print0', `--filter=${query}`], {
      env: { ...process.env, FZF_DEFAULT_OPTS: '', FZF_DEFAULT_OPTS_FILE: '' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (error, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) {
        child.kill('SIGKILL');
        reject(error);
      } else resolveResult(result);
    };
    const abort = () => finish(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => finish(new Error('fzf timed out after 10 seconds')), 10_000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.on('error', error => finish(error));
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) finish(new Error('fzf output exceeded 32 MiB'));
      else chunks.push(chunk);
    });
    child.stdout.on('error', error => finish(error));
    child.on('close', code => {
      if (code === 1) finish(null, []);
      else if (code !== 0) finish(new Error(`fzf exited with code ${code}`));
      else finish(null, Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean));
    });
    pipeline(Readable.from((function* () {
      for (const file of files) yield Buffer.from(`${file}\0`);
    })()), child.stdin).catch(error => {
      // fzf may close stdin before consuming all input (including no matches).
      if (!['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) finish(error);
    });
  });
}

const escapeHTML = value => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function createFilePreview(dir) {
  const token = randomBytes(24).toString('hex');
  const sockets = new Set();
  let server;
  let starting;
  let closed = false;
  let root;
  let origin;

  async function checkedPath(path) {
    if (typeof path !== 'string' || isAbsolute(path) || path.includes('\0')) {
      throw Object.assign(new Error('Invalid path'), { status: 403 });
    }
    const target = resolve(root, path);
    if (!inside(root, target)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const actual = await realpath(target).catch(error => {
      throw Object.assign(new Error('Unable to access requested file'), { code: error.code });
    });
    if (!inside(root, actual)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    return actual;
  }

  async function handle(req, res) {
    let file;
    try {
      res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox");
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const requested = new URL(req.url, 'http://localhost');
      if (requested.pathname !== `/${token}`) {
        res.writeHead(404).end('Not found');
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed');
        return;
      }
      const path = requested.searchParams.get('path');
      const actual = await checkedPath(path);
      file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      // O_NOFOLLOW protects only the final component. Check the opened handle
      // as well, because a parent directory may have changed since realpath.
      const openedPath = await realpath(`/proc/self/fd/${file.fd}`);
      if (!inside(root, openedPath)) {
        throw Object.assign(new Error('Forbidden'), { status: 403 });
      }
      const stat = await file.stat();
      if (!stat.isFile()) {
        res.writeHead(404).end('Not a regular file');
        return;
      }
      const limit = 1024 * 1024;
      const buffer = Buffer.alloc(Math.min(stat.size, limit + 1));
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const bytes = buffer.subarray(0, length);
      let text;
      try {
        if (bytes.includes(0)) throw new Error('Binary');
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, limit), { stream: length > limit });
      } catch { /* Download non-UTF-8 and NUL-containing files. */ }
      if (text !== undefined) {
        const html = `<!doctype html><meta charset="utf-8"><title>File preview</title><h1>${escapeHTML(basename(path))}</h1>${length > limit ? '<p>Truncated: showing the first 1 MiB.</p>' : ''}<pre>${escapeHTML(text)}</pre>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
        res.end(req.method === 'HEAD' ? undefined : html);
      } else {
        const name = basename(path);
        const fallback = name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'download';
        const encoded = encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
          'Content-Length': stat.size,
        });
        if (req.method === 'HEAD') res.end();
        else {
          const stream = file.createReadStream({ start: 0 });
          file = undefined;
          await pipeline(stream, res);
        }
      }
    } catch (error) {
      if (res.headersSent) res.destroy();
      else {
        const status = error.status || (['ENOENT', 'ENOTDIR'].includes(error.code) ? 404 : ['EACCES', 'EPERM', 'ELOOP'].includes(error.code) ? 403 : 500);
        res.writeHead(status).end(status === 404 ? 'Not found' : status === 403 ? 'Forbidden' : 'Unable to preview file');
      }
    } finally {
      await file?.close().catch(() => {});
    }
  }

  async function start() {
    root = await realpath(dir).catch(error => {
      throw Object.assign(new Error('Unable to open preview directory'), { code: error.code });
    });
    if (closed) throw new Error('File preview is closed');
    server = createServer((req, res) => { void handle(req, res); });
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    if (closed) {
      await new Promise(resolveClose => server.close(resolveClose));
      throw new Error('File preview is closed');
    }
    origin = `http://127.0.0.1:${server.address().port}`;
  }

  return {
    async url(path) {
      if (closed) throw new Error('File preview is closed');
      await (starting ??= start());
      if (closed) throw new Error('File preview is closed');
      await checkedPath(path);
      const url = new URL(`/${token}`, origin);
      url.searchParams.set('path', path);
      return url.href;
    },
    async close() {
      closed = true;
      for (const socket of sockets) socket.destroy();
      if (starting) await starting.catch(() => {});
      for (const socket of sockets) socket.destroy();
      if (server?.listening) await new Promise(resolveClose => server.close(resolveClose));
    },
  };
}
