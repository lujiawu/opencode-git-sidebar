// OpenCode-only copy of the Hermes CDP opener. Kept separate so hermes/ stays
// untouched; unify into a shared module when both sides need changing.
// shortcut: duplicated with hermes/git-sidebar.mjs#openInRunningChrome,
// merge when Hermes is next edited.
export function openInBrowser(file, onNotice) {
  let ws
  const done = error => {
    ws?.close()
    if (error) onNotice?.(`CDP open failed: ${error.message}`)
  }
  const timer = setTimeout(() => done(new Error('CDP timed out')), 3000)
  timer.unref?.()
  ;(async () => {
    const version = await (await fetch('http://127.0.0.1:9222/json/version')).json()
    ws = new WebSocket(version.webSocketDebuggerUrl)
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: file } }))
    ws.onerror = () => done(new Error('CDP socket error'))
    ws.onmessage = event => {
      clearTimeout(timer)
      const message = JSON.parse(event.data)
      done(message.error ? new Error(message.error.message) : null)
    }
  })().catch(error => { clearTimeout(timer); done(error) })
}
