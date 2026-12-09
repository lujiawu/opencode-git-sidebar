import { opendir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Run a git command with NUL-delimited output. Resolves null if git is absent
// or the directory is not inside a repository.
function runGit(args, cwd, { signal, input } = {}) {
  return new Promise(resolveResult => {
    const child = spawn('git', args, { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', abort);
      resolveResult(result);
    };
    const abort = () => {
      child.kill('SIGKILL');
      finish(null);
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    if (input) child.stdin.end(input);
    else child.stdin.end();
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) finish(null);
      else chunks.push(chunk);
    });
    child.on('error', () => finish(null));
    child.on('close', code => finish(code === 0 ? Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean) : null));
  });
}

function statusPaths(output, prefix) {
  const ignored = new Set();
  for (const entry of output) {
    // Porcelain v1: XY status (2 chars), space, then a path. Rename targets are
    // extra NUL-separated entries without a status; skip those.
    if (entry[2] !== ' ') continue;
    const status = entry.slice(0, 2);
    let path = entry.slice(3);
    if (prefix && path.startsWith(prefix)) path = path.slice(prefix.length);
    if (status.includes('!') && path) ignored.add(path.replace(/\/$/, ''));
  }
  return ignored;
}

export async function scanFiles(dir, { signal } = {}) {
  const root = dir && (await runGit(['rev-parse', '--show-toplevel'], dir, { signal }))?.[0]?.trim();
  let ignored = new Set();
  let ignoreRoots = [];
  if (root) {
    const prefix = (await runGit(['rev-parse', '--show-prefix'], dir, { signal }))?.[0]?.trim() || '';
    const status = await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--', '.'], dir, { signal });
    if (status) ignored = statusPaths(status, prefix);
    // A whole directory may be ignored by a rule in a .gitignore/.git/info/exclude;
    // git status then lists only the directory, not its children. Batch-check all
    // candidate paths once so nested files are filtered too.
    ignoreRoots = [...ignored];
  }

  const warnings = [];
  const pending = [''];
  const candidates = [];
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
        else if (entry.isFile()) {
          candidates.push(path);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      warnings.push(`${subdir || '.'}: ${error.code || 'Unable to read directory'}`);
    }
  }

  if (root && ignoreRoots.length) {
    // Files under an ignored directory are not listed by git status. Batch-check
    // those candidates in a single call; NUL separation handles exotic filenames.
    const inputs = candidates.filter(path => ignoreRoots.some(prefix => path.startsWith(`${prefix}/`)));
    if (inputs.length) {
      const marked = await runGit(['check-ignore', '--stdin', '-z', '--no-index'], dir, { signal, input: inputs.join('\0') + '\0' });
      if (marked) for (const path of marked) ignored.add(path);
    }
  }
  return { files: candidates.filter(path => !ignored.has(path)).sort(), warnings };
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
