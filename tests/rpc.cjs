const rpc = require('vscode-jsonrpc/node'),
  { spawn } = require('node:child_process'),
  { once } = require('node:events'),
  fs = require('node:fs'),
  path = require('node:path'),
  { pathToFileURL } = require('node:url')
const uri = (p) => pathToFileURL(path.resolve(p)).href
const norm = (u) => {
  const decoded = decodeURIComponent(u)
  return process.platform === 'win32' ? decoded.toLowerCase() : decoded
}
const pos = (text, index) => {
  const head = text.slice(0, index)
  return { line: head.split('\n').length - 1, character: head.length - 1 - head.lastIndexOf('\n') }
}
async function client(root) {
  const start = performance.now()
  const child = spawn(path.resolve('bin/shaderlab-lsp'), [], { windowsHide: true, stdio: 'pipe' })
  const exit = once(child, 'exit')
  child.stderr.on('data', (b) => process.stderr.write(b))
  const conn = rpc.createMessageConnection(
    new rpc.StreamMessageReader(child.stdout),
    new rpc.StreamMessageWriter(child.stdin),
  )
  conn.listen()
  const request = (...a) => conn.sendRequest(...a),
    notify = (...a) => conn.sendNotification(...a)
  const diagnostics = new Map(),
    waiters = [],
    updates = []
  conn.onNotification('textDocument/publishDiagnostics', (p) =>
    diagnostics.set(norm(p.uri), p.diagnostics),
  )
  conn.onNotification('shaderlab/status', (s) => {
    updates.push(s)
    const i = waiters.findIndex(
      (w) => norm(s.uri) === norm(w.u) && s.state !== 'analyzing' && w.closed === (s.state === 'closed'),
    )
    if (i !== -1) waiters.splice(i, 1)[0].done(s)
  })
  const wait = (u, closed = false) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        child.kill()
        reject(new Error('Timeout ' + u))
      }, 30000)
      waiters.push({
        u,
        closed,
        done: (s) => {
          clearTimeout(t)
          if (s.state === 'failed') reject(new Error('Analysis failed'))
          else resolve(s)
        },
      })
    })
  const { serverInfo } = await request('initialize', { rootUri: uri(root), capabilities: {} })
  const startup = performance.now() - start
  await notify('initialized', {})
  function open(p, text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''), version = 1) {
    const u = uri(p),
      done = wait(u)
    notify('textDocument/didOpen', { textDocument: { uri: u, text, version, languageId: 'shaderlab' } })
    return done
  }
  function close(p) {
    const u = uri(p),
      done = wait(u, true)
    notify('textDocument/didClose', { textDocument: { uri: u } })
    return done
  }
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      await request('shutdown', null)
      await notify('exit')
      await exit
    }
    conn.dispose()
  }
  function ask(p, method, position, extra = {}) {
    return request('textDocument/' + method, { textDocument: { uri: uri(p) }, position, ...extra })
  }
  return {
    serverInfo,
    child,
    request,
    notify,
    open,
    close,
    stop,
    ask,
    wait,
    diagnostics,
    updates,
    startup,
  }
}
module.exports = { client, uri, norm, pos }
