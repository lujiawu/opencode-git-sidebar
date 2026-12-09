import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { openInBrowser } from './browser.mjs'

const url = pathToFileURL('/tmp/中文 file.txt').href

test('openInBrowser creates a CDP target with the file:// URL', async () => {
  const sends = []
  const originalFetch = globalThis.fetch
  const OriginalWebSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/x' }) })
  globalThis.WebSocket = class {
    static instance
    constructor(address) { assert.equal(address, 'ws://127.0.0.1:9222/devtools/browser/x'); WebSocket.instance = this }
    onopen = null
    onerror = null
    onmessage = null
    send(message) { sends.push(JSON.parse(message)) }
    close() {}
  }
  const notices = []
  try {
    openInBrowser(url, message => notices.push(message))
    // Let the async IIFE reach ws.onopen and fire the queued message.
    await new Promise(r => setImmediate(r))
    const ws = globalThis.WebSocket.instance
    assert.ok(ws, 'WebSocket was not constructed')
    ws.onopen()
    assert.equal(sends.length, 1)
    assert.equal(sends[0].method, 'Target.createTarget')
    assert.equal(sends[0].params.url, url)
    ws.onmessage({ data: JSON.stringify({ id: 1, result: { targetId: 'abc' } }) })
    assert.deepEqual(notices, [])
  } finally {
    globalThis.fetch = originalFetch
    globalThis.WebSocket = OriginalWebSocket
  }
})

test('openInBrowser reports CDP errors through onNotice', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('port down') }
  const notices = []
  try {
    openInBrowser(url, message => notices.push(message))
    for (let i = 0; i < 50 && !notices.length; i++) await new Promise(r => setTimeout(r, 20))
    assert.equal(notices.length, 1)
    assert.match(notices[0], /CDP open failed: port down/)
  } finally {
    globalThis.fetch = originalFetch
  }
})
