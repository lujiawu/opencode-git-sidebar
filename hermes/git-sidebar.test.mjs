import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openWithSystem } from './git-sidebar.mjs'

function tmp() {
  return mkdtempSync(join(tmpdir(), 'git-sidebar-test-'))
}

// BROWSER command = node + a temporary script that records argv in a file.
function recorder(dir, envName) {
  const script = join(dir, 'record.mjs')
  const out = join(dir, 'args.json')
  writeFileSync(script, `
    import { writeFileSync } from 'node:fs'
    writeFileSync(process.env.${envName}, JSON.stringify(process.argv.slice(2)))
  `)
  process.env.BROWSER = `${process.execPath} ${script}`
  process.env[envName] = out
  return out
}

test('passes a file:// absolute URL with escaped Chinese and spaces as the final argument', async () => {
  const dir = tmp()
  const prior = { browser: process.env.BROWSER, out: process.env.SIDEBAR_ARGS }
  try {
    const out = recorder(dir, 'SIDEBAR_ARGS')
    const name = '中文 文件 name.txt'
    const target = join(dir, name)
    openWithSystem(pathToFileURL(target).href)

    // The child writes asynchronously; poll briefly for the recorded args.
    let args
    for (let i = 0; i < 50 && !args; i++) {
      try { args = JSON.parse(readFileSync(out, 'utf8')) } catch { await new Promise(r => setTimeout(r, 20)) }
    }
    assert(args, 'recorder script did not run')
    assert.deepEqual(args, [pathToFileURL(resolve(dir, name)).href])
    assert(args[0].startsWith('file://'))
    assert(args[0].includes(encodeURIComponent('中文 文件 name.txt')))
    assert(!args[0].includes(' '))
  } finally {
    if (prior.browser === undefined) delete process.env.BROWSER
    else process.env.BROWSER = prior.browser
    if (prior.out === undefined) delete process.env.SIDEBAR_ARGS
    else process.env.SIDEBAR_ARGS = prior.out
    rmSync(dir, { recursive: true, force: true })
  }
})

test('spawn failure is reported through onNotice', async () => {
  const prior = process.env.BROWSER
  try {
    process.env.BROWSER = join(tmpdir(), 'definitely-not-a-browser-binary')
    const notices = []
    openWithSystem('file:///tmp/x', message => notices.push(message))
    for (let i = 0; i < 50 && !notices.length; i++) await new Promise(r => setTimeout(r, 20))
    assert.equal(notices.length, 1)
    assert.match(notices[0], /^open failed: /)
  } finally {
    if (prior === undefined) delete process.env.BROWSER
    else process.env.BROWSER = prior
  }
})
