const v = require('vscode'),
  assert = require('node:assert/strict'),
  path = require('node:path'),
  fs = require('node:fs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function checkLanguageContributions(extension) {
  const icons = new Set()
  const { languages, grammars } = extension.packageJSON.contributes
  const ids = ['shaderlab', 'hlsl', 'unity-compute', 'unity-raytrace']
  assert.equal(languages.length, ids.length)
  for (const { language } of grammars)
    assert.ok(ids.includes(language), 'unexpected grammar ' + language)
  for (const id of ids) {
    const mode = languages.find((l) => l.id === id)
    assert.ok(mode?.filenamePatterns?.length, 'missing static association for ' + id)
    assert.deepEqual(
      mode.extensions,
      mode.filenamePatterns.map((pattern) => pattern.slice(1)),
      'File Extensions must match filename patterns for ' + id,
    )
    for (const theme of ['light', 'dark']) {
      const file = path.join(extension.extensionPath, mode.icon[theme])
      assert.match(fs.readFileSync(file, 'utf8'), /<svg\b/, file)
      icons.add(file)
    }
  }
  assert.equal(icons.size, 8)
}
async function until(condition, desc) {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return
    await sleep(50)
  }
  throw new Error('Timeout ' + desc)
}
async function changeWorkspaceFolder({ index, uri }, change) {
  // VS Code may expose the new folders before it accepts another update.
  let confirmed = false
  const listener = v.workspace.onDidChangeWorkspaceFolders((event) => {
    if (event[change].some((folder) => folder.uri.toString() === uri.toString())) confirmed = true
  })
  try {
    const started =
      change === 'removed'
        ? v.workspace.updateWorkspaceFolders(index, 1)
        : v.workspace.updateWorkspaceFolders(index, 0, { uri })
    assert.ok(started, `Workspace update rejected: ${change} ${uri.fsPath}`)
    await until(() => confirmed, `waiting for workspace folder ${change}: ${uri.fsPath}`)
  } finally {
    listener.dispose()
  }
}
function installedServerPid() {
  const { execFileSync } = require('node:child_process')
  const options = { encoding: 'utf8', windowsHide: true }
  if (process.platform === 'win32') {
    const query = `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='shaderlab-lsp.exe'").ProcessId`
    return Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', query], options))
  }
  const children = execFileSync('ps', ['-axww', '-o', 'ppid=,pid=,comm='], options).trim().split('\n')
  const server = children
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([parent, , ...cmd]) =>
        Number(parent) === process.pid && path.basename(cmd.join(' ')) === 'shaderlab-lsp',
    )
  assert.equal(server.length, 1)
  return Number(server[0][1])
}
async function testScope(scope, extension, results) {
  const open = async (file) => {
    const doc = await v.workspace.openTextDocument(file)
    await v.window.showTextDocument(doc, { preview: false })
    return doc
  }
  const definition = (doc) =>
    v.commands.executeCommand(
      'vscode.executeDefinitionProvider',
      doc.uri,
      doc.positionAt(doc.getText().lastIndexOf('direction') + 1),
    )
  const inspect = () => extension.exports?.inspect?.()
  const sandbox = path.dirname(process.env.SHADERLAB_TEST_RESULT)
  if (scope !== 'scope') {
    const dir = path.join(sandbox, 'unity', 'Assets')
    if (scope === 'loose') assert.equal(v.workspace.workspaceFolders?.length ?? 0, 0)
    else assert.equal(path.basename(v.workspace.workspaceFolders[0].uri.fsPath), 'Assets')
    const doc = await open(path.join(dir, 'Example.shader'))
    assert.equal((await definition(doc))?.length ?? 0, 0)
    const h = await open(path.join(dir, 'Unrelated.hlsl'))
    const compute = await open(path.join(dir, 'Kernels.compute'))
    const languages = [doc.languageId, h.languageId, compute.languageId]
    assert.deepEqual(languages, ['shaderlab', 'hlsl', 'unity-compute'])
    await sleep(400)
    assert.equal(inspect(), undefined, 'language associations alone must not create a Unity service')
    results.outside = { scope, active: extension.isActive, languages }
    return
  }
  const [plain, incomplete, unity] = v.workspace.workspaceFolders.map((folder) => folder.uri.fsPath)
  assert.equal(path.relative(path.dirname(sandbox), path.resolve(__dirname, '../.vscode-test')), '')
  for (const [folder, name] of [
    [plain, 'ordinary'],
    [incomplete, 'incomplete'],
    [unity, 'unity'],
  ]) {
    assert.equal(path.relative(fs.realpathSync(folder), fs.realpathSync(path.join(sandbox, name))), '')
    assert.equal(path.relative(path.dirname(fs.realpathSync(folder)), fs.realpathSync(sandbox)), '')
  }
  await until(() => extension.isActive && inspect()?.roots.length === 1, 'one valid project')
  assert.equal(inspect().roots[0], unity)
  for (const dir of [plain, path.join(incomplete, 'Assets')]) {
    const file = path.join(dir, 'Ignored.shader')
    fs.writeFileSync(file, 'float direction; float f(){return direction;}')
    const d = await open(file)
    assert.equal((await definition(d))?.length ?? 0, 0)
    await sleep(150)
    assert.equal(inspect().pid, undefined)
    assert.equal(inspect().activeEditor, false)
  }
  const doc = await open(path.join(unity, 'Assets/Example.shader'))
  const marker = path.join(unity, 'ProjectSettings/ProjectVersion.txt')
  const shaderState = () => inspect()?.states.find((s) => s.uri.endsWith('/Example.shader'))
  async function checkShader(stage) {
    try {
      await until(() => shaderState()?.units === 2, stage)
      assert.equal((await definition(doc))?.length, 1, stage)
    } catch (error) {
      const service = inspect()
      results.project = {
        stage,
        markerExists: fs.existsSync(marker),
        roots: service?.roots ?? [],
        pid: service?.pid,
        tabs: service?.tabs,
        shader: shaderState(),
      }
      throw error
    }
  }
  await checkShader('valid project ready')
  assert.equal(inspect().tabs, 1)
  const pid = inspect().pid
  const vstuc = process.env.SHADERLAB_VSTUC === '1'
  const outsideCompute = path.join(plain, 'Outside.compute')
  fs.writeFileSync(outsideCompute, 'float value;')
  const outsideMode = (await open(outsideCompute)).languageId
  assert.equal(outsideMode, 'unity-compute')
  results.outsideCompute = outsideMode
  const outside = await open(path.join(plain, 'Ignored.shader'))
  assert.equal((await definition(outside))?.length ?? 0, 0)
  await sleep(100)
  assert.equal(inspect().activeEditor, false)
  assert.equal(inspect().tabs, 1)
  assert.equal(inspect().pid, pid)
  const modes = {
    'Example.shader': 'shaderlab',
    'Unrelated.hlsl': 'hlsl',
    'Test.hlsli': 'hlsl',
    'Test.hlslinc': 'hlsl',
    'Test.cg': 'hlsl',
    'Test.cginc': 'hlsl',
    'Kernels.compute': 'unity-compute',
    'Test.raytrace': 'unity-raytrace',
    'Keep.compute': 'hlsl',
    'Keep.cg': 'plaintext',
    ...(vstuc ? { 'Keep.hlsl': 'UnityShader' } : {}),
  }
  const docs = {}
  for (const name of Object.keys(modes)) {
    const file = path.join(unity, 'Assets', name)
    if (!fs.existsSync(file)) fs.writeFileSync(file, 'float test;')
    docs[name] = await v.workspace.openTextDocument(file)
    assert.equal(docs[name].languageId, modes[name], name + ' before showing a tab')
    await v.window.showTextDocument(docs[name], { preview: false })
  }
  await until(() => inspect()?.tabs === Object.keys(modes).length, 'all language modes opened')
  const languages = () =>
    Object.fromEntries(Object.entries(docs).map(([name, d]) => [name, d.languageId]))
  results.languages = languages()
  assert.deepEqual(results.languages, modes)
  const saved = fs.readFileSync(marker)
  fs.unlinkSync(marker)
  await until(() => !inspect(), 'project marker removed')
  assert.deepEqual(languages(), modes, 'removing Unity markers must not change language modes')
  await until(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }, 'project removed, server exited')
  fs.writeFileSync(marker, saved)
  await checkShader('marker restored')
  assert.deepEqual(languages(), modes)
  const unityFolder = v.workspace.workspaceFolders[2]
  await changeWorkspaceFolder(unityFolder, 'removed')
  await until(() => !inspect(), 'Unity root removed')
  assert.equal((await definition(doc))?.length ?? 0, 0)
  await changeWorkspaceFolder(unityFolder, 'added')
  await checkShader('Unity root added')
  await v.commands.executeCommand('workbench.action.closeAllEditors')
  await until(() => !inspect()?.pid, 'scope test final close')
  results.mixed = 'only full Unity root served; version marker and workspace removal/re-add verified'
}
exports.run = async () => {
  const root = v.workspace.workspaceFolders?.[0]?.uri.fsPath
  const cmd = (...a) => v.commands.executeCommand(...a)
  const { publisher, name } = require('../package.json')
  const extension = v.extensions.getExtension(`${publisher}.${name}`)
  assert.ok(extension)
  const results = {}
  try {
    checkLanguageContributions(extension)
    if (process.env.SHADERLAB_SCOPE) {
      await testScope(process.env.SHADERLAB_SCOPE, extension, results)
      fs.writeFileSync(process.env.SHADERLAB_TEST_RESULT, JSON.stringify(results, null, 2))
      return
    }
    await until(() => extension.isActive, 'automatic activation on opening a full Unity workspace')
    const { commands, menus } = extension.packageJSON.contributes
    const registered = new Set(await v.commands.getCommands())
    for (const { command } of commands) {
      assert.match(command, /^unityshader\./)
      assert.ok(registered.has(command), 'missing command ' + command)
      assert.ok(
        menus.commandPalette.some((item) => item.command === command),
        'missing menu for ' + command,
      )
    }
    const installed = process.env.SHADERLAB_INSTALLED === '1'
    const inspect = extension.exports?.inspect
    if (!installed) assert.equal(inspect().pid, undefined)
    const start = Date.now()
    const d = await v.workspace.openTextDocument(path.join(root, 'Assets', 'Example.shader'))
    const e = await v.window.showTextDocument(d, { preview: false })
    assert.equal(d.languageId, 'shaderlab')
    results.language = d.languageId
    const point = d.positionAt(d.getText().indexOf('direction') + 3)
    if (installed) {
      assert.equal(inspect, undefined, 'installed extension must run in production mode')
      const dir = path.join(path.dirname(process.env.SHADERLAB_TEST_RESULT), 'extensions')
      assert.equal(fs.realpathSync(path.dirname(extension.extensionPath)), fs.realpathSync(dir))
      assert.equal(extension.packageJSON.version, require('../package.json').version)
      const { exe } = require('../scripts/platform.cjs').platform()
      fs.accessSync(path.join(extension.extensionPath, 'bin', exe), fs.constants.X_OK)
      results.installed = extension.extensionPath
      await until(
        async () => (await cmd('vscode.executeDefinitionProvider', d.uri, point))?.length,
        'installed service',
      )
    } else {
      await until(() => inspect().states.some((s) => s.units === 2), 'ready')
      results.displayMs = inspect().shown[0] - start
    }
    const pid = installed ? installedServerPid() : inspect().pid
    assert.ok(pid > 0)
    const defs = await cmd('vscode.executeDefinitionProvider', d.uri, point)
    assert.equal(defs.length, 1)
    assert.equal(path.basename(defs[0].uri.fsPath), 'Light.hlsl')
    const source = fs.readFileSync(path.join(root, 'Packages/demo/Light.hlsl'), 'utf8')
    const declaration = source.split(/\r?\n/)[defs[0].range.start.line]
    assert.equal(declaration.slice(defs[0].range.start.character), 'direction;')
    results.definition = defs[0].range.start
    const hover = await cmd('vscode.executeHoverProvider', d.uri, point)
    const hoverText = hover.flatMap((h) => h.contents.map((x) => x.value)).join(' ')
    assert.match(hoverText, /half3/)
    assert.match(hoverText, /float3/)
    const refs = await cmd('vscode.executeReferenceProvider', d.uri, point)
    assert.equal(refs.length, 2)
    const comp = await cmd('vscode.executeCompletionItemProvider', d.uri, point.translate(0, -3))
    assert.ok(comp.items.some((x) => x.label === 'intensity'))
    results.providers = ['definition', 'hover', 'references', 'completion']
    if (installed) {
      await require('./variant-editor.cjs').choose('unityshader.stage', 1)
      await until(async () => {
        const h = await cmd('vscode.executeHoverProvider', d.uri, point)
        const text = h.flatMap((x) => x.contents.map((y) => y.value)).join(' ')
        return text.includes('half3') && !text.includes('float3')
      }, 'installed vertex variant')
      await cmd('workbench.action.closeAllEditors')
      await until(() => {
        try {
          process.kill(pid, 0)
          return false
        } catch (error) {
          return error.code === 'ESRCH'
        }
      }, 'installed server exit')
      results.lifecycle = 'vertex variant switched, last tab closed and server exited'
      fs.writeFileSync(process.env.SHADERLAB_TEST_RESULT, JSON.stringify(results, null, 2))
      return
    }
    const begin = d.positionAt(d.getText().indexOf('direction'))
    await e.edit((b) => b.delete(new v.Range(begin, begin.translate(0, 9))))
    const incomplete = await cmd('vscode.executeCompletionItemProvider', d.uri, begin)
    assert.ok(incomplete.items.some((x) => x.label === 'direction'))
    await cmd('undo')
    await cmd('workbench.action.splitEditorRight')
    await sleep(180)
    await cmd('workbench.action.closeActiveEditor')
    await sleep(200)
    assert.equal(inspect().pid, pid)
    e.selection = new v.Selection(point, point)
    await cmd('editor.action.revealDefinition')
    await until(() => inspect().tabs === 2, 'F12 header')
    const header = v.window.activeTextEditor.document
    results.headerTitle = v.window.tabGroups.activeTabGroup.activeTab.label
    assert.equal(results.headerTitle, 'Light.hlsl')
    assert.equal(header.languageId, 'hlsl')
    results.headerLanguage = header.languageId
    await cmd('workbench.action.closeActiveEditor')
    await until(() => inspect().tabs === 1, 'preview closed')
    assert.equal(inspect().pid, pid)
    const compute = await v.workspace.openTextDocument(path.join(root, 'Assets', 'Kernels.compute'))
    assert.equal(compute.languageId, 'unity-compute')
    await v.window.showTextDocument(compute, { preview: true })
    await until(() => inspect().tabs === 2, 'compute opened')
    assert.equal(compute.languageId, 'unity-compute')
    results.computeLanguage = compute.languageId
    await cmd('workbench.action.closeActiveEditor')
    await until(() => inspect().tabs === 1, 'compute closed')
    await cmd('unityshader.restart')
    await until(
      () => inspect().pid && inspect().pid !== pid && inspect().states.some((s) => s.units === 2),
      'restart',
    )
    const final = inspect().pid
    await cmd('workbench.action.closeAllEditors')
    await until(() => !inspect().pid, 'final close')
    await until(() => {
      try {
        process.kill(final, 0)
        return false
      } catch {
        return true
      }
    }, 'process exit')
    results.lifecycle = 'split, preview, restart, exit'
    results.variants = await require('./variant-editor.cjs')(root, inspect, until)
    if (process.env.SHADERLAB_PROBE) {
      const doc = await v.workspace.openTextDocument(process.env.SHADERLAB_PROBE)
      await v.window.showTextDocument(doc, { preview: false })
      await until(() => inspect().states.some((s) => s.units > 0), 'shader probe ready')
      await until(() => doc.languageId === 'shaderlab', 'probe language mode')
      const match = /#pragma\s+vertex\s+(\w+)/.exec(doc.getText())
      assert.ok(match)
      const at = doc.positionAt(match.index + match[0].length - 1)
      const targets = await cmd('vscode.executeDefinitionProvider', doc.uri, at)
      assert.ok(targets.length > 0)
      const dest = await v.workspace.openTextDocument(targets[0].uri)
      assert.equal(dest.getText(targets[0].range), match[1])
      results.probe = {
        file: path.basename(doc.fileName),
        language: doc.languageId,
        vertex: match[1],
        target: path.basename(dest.fileName),
        line: targets[0].range.start.line + 1,
      }
      await cmd('workbench.action.closeAllEditors')
      await until(() => !inspect().pid, 'probe close')
    }
    if (process.env.SHADERLAB_BENCH) {
      results.samples = {}
      for (const file of JSON.parse(process.env.SHADERLAB_BENCH)) {
        const rows = []
        for (let i = 0; i < 20; i++) {
          const before = Date.now()
          const doc = await v.workspace.openTextDocument(file)
          await v.window.showTextDocument(doc, { preview: false })
          await until(() => inspect().states.some((s) => s.units > 0), 'real shader ready')
          const display = inspect().shown[0] - before
          const at = doc.positionAt(doc.getText().indexOf('#pragma vertex ') + 16)
          const defs = await cmd('vscode.executeDefinitionProvider', doc.uri, at)
          assert.ok(defs.length > 0)
          const closing = Date.now()
          await cmd('workbench.action.closeActiveEditor')
          await until(() => !inspect().pid && inspect().closedAt >= closing, 'server stopped')
          const { releasedAt, tabClosedAt, closedAt } = inspect()
          assert.ok(releasedAt >= tabClosedAt && tabClosedAt >= closing)
          rows.push({ display, release: releasedAt - tabClosedAt, exit: closedAt - tabClosedAt })
        }
        results.samples[path.basename(file)] = {
          rows,
          releaseP95: rows.map((x) => x.release).sort((a, b) => a - b)[18],
          displayP95: rows.map((x) => x.display).sort((a, b) => a - b)[18],
          exitP95: rows.map((x) => x.exit).sort((a, b) => a - b)[18],
        }
      }
    }
    fs.writeFileSync(process.env.SHADERLAB_TEST_RESULT, JSON.stringify(results, null, 2))
  } catch (e) {
    fs.writeFileSync(
      process.env.SHADERLAB_TEST_RESULT,
      JSON.stringify({ results, error: e.stack }, null, 2),
    )
    throw e
  }
}
