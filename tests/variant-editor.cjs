const assert = require('node:assert/strict')
const v = require('vscode')
const path = require('node:path')
const fs = require('node:fs')
const cmd = (...args) => v.commands.executeCommand(...args)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Drive the actual VS Code Quick Picks via the commands attached to the status items.
async function choose(command, ...steps) {
  const pending = cmd(command)
  for (const step of steps) {
    await sleep(180)
    if (step === null) {
      await cmd('workbench.action.closeQuickOpen')
      break
    }
    for (let i = 0; i < step; i++) await cmd('workbench.action.quickOpenSelectNext')
    await cmd('workbench.action.acceptSelectedQuickOpenItem')
  }
  await Promise.race([
    pending,
    sleep(2500).then(() => {
      throw Error('Quick Pick timeout ' + command + ' ' + steps)
    }),
  ])
}
module.exports = async (root, inspect, until) => {
  const sandbox = path.dirname(process.env.SHADERLAB_TEST_RESULT)
  assert.equal(path.relative(fs.realpathSync(root), fs.realpathSync(path.join(sandbox, 'unity'))), '')
  const bars = () => inspect().bars
  const labels = () => bars().map((b) => b.text)
  const open = async (name) => {
    const d = await v.workspace.openTextDocument(path.join(root, name))
    return v.window.showTextDocument(d, { preview: false })
  }
  const current = () => inspect().states.find((s) => s.uri.endsWith('/Example.shader'))
  const ready = async (...expected) => {
    await until(
      () => labels().join('|') === expected.join('|'),
      'bars ' + expected + ' (last seen ' + labels() + ')',
    )
  }
  const e = await open('Assets/Example.shader')
  await ready('Android', 'Direct3D 11', 'Variants')
  const [platform, api, variants] = bars().map((b) => b.command)
  assert.deepEqual(
    [platform, api, variants],
    ['unityshader.platform', 'unityshader.api', 'unityshader.variants'],
  )
  for (const id of [platform, api]) await choose(id, null)
  assert.deepEqual(labels(), ['Android', 'Direct3D 11', 'Variants'])
  assert.match(bars()[1].tooltip, /SHADER_API_D3D11/)
  const library = path.join(root, 'Library/EditorUserBuildSettings.asset')
  const original = fs.readFileSync(library)
  const [host, defaultApi, macro] = {
    win32: ['Windows', 'Direct3D 11', 'SHADER_API_D3D11'],
    darwin: ['macOS', 'Metal', 'SHADER_API_METAL'],
    linux: ['Linux', 'Vulkan', 'SHADER_API_VULKAN'],
  }[process.platform]
  fs.unlinkSync(library)
  await ready(host, defaultApi, 'Variants')
  assert.ok(bars()[1].tooltip.includes(macro))
  fs.writeFileSync(library, original, { flag: 'wx' })
  await ready('Android', 'Direct3D 11', 'Variants')
  const asset = path.join(root, 'ProjectSettings/ProjectSettings.asset')
  const settings =
    'PlayerSettings:\n  m_BuildTargetGraphicsAPIs:\n  - m_BuildTarget: AndroidPlayer\n    m_APIs: 150000000b000000\n    m_Automatic: 0\n  - m_BuildTarget: WindowsStandaloneSupport\n    m_APIs: 02000000\n    m_Automatic: 1\n  m_ActiveColorSpace: 0\n  shaderPrecisionModel: 1\n'
  fs.writeFileSync(asset, settings, { flag: 'wx' })
  await until(() => current()?.variant?.apis.ANDROID?.[0] === 'VULKAN', 'project settings watcher')
  await ready('Android', 'Vulkan', 'Variants')
  await choose(api, 6)
  await ready('Android', 'OpenGL ES 3', 'Variants')
  await choose(api, 0)
  await ready('Android', 'Vulkan', 'Variants')
  assert.match(bars()[0].tooltip, /UNITY_PLATFORM_ANDROID/)
  assert.match(bars()[1].tooltip, /SHADER_API_VULKAN/)
  await choose(platform, 2)
  await ready('Windows', 'Direct3D 11', 'Variants')
  assert.match(bars()[0].tooltip, /SHADER_API_DESKTOP/)
  await choose(api, 1)
  await ready('Windows', 'Vulkan', 'Variants')
  await choose(platform, 1)
  await ready('Android', 'Vulkan', 'Variants')
  const glesFirst = settings.replace('150000000b000000', '0b00000015000000')
  fs.writeFileSync(asset, glesFirst)
  await until(() => current()?.variant?.apis.ANDROID?.[0] === 'GLES3', 'API order changed')
  await ready('Android', 'Vulkan', 'Variants')
  await choose(api, 0)
  await ready('Android', 'OpenGL ES 3', 'Variants')
  fs.writeFileSync(asset, settings)
  await ready('Android', 'Vulkan', 'Variants')
  await choose(platform, 2)
  await ready('Windows', 'Direct3D 11', 'Variants')
  await choose(platform, 3)
  await ready('macOS', 'Metal', 'Variants')
  assert.match(bars()[1].tooltip, /SHADER_API_METAL/)
  await choose(platform, 4)
  await ready('Linux', 'Vulkan', 'Variants')
  assert.match(bars()[1].tooltip, /SHADER_API_VULKAN/)
  await choose(platform, 0)
  await ready('Android', 'Vulkan', 'Variants')
  await choose('unityshader.builtins', null)
  const columns = v.window.tabGroups.all.length
  const tabs = v.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label))
  await cmd(variants)
  await until(() => inspect().panel?.visible, 'variant sidebar visible')
  assert.equal(v.window.tabGroups.all.length, columns)
  assert.deepEqual(
    v.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label)),
    tabs,
  )
  assert.equal(v.window.activeTextEditor?.document, e.document)
  const panel = inspect().panel
  assert.equal(panel.viewType, 'unityshader.variantView')
  // Drive actual DOM controls in the isolated test webview, including keyboard-accessible inputs.
  const web = panel.webview
  const nonce = web.html.match(/nonce="([^"]+)"/)[1]
  const responses = new Map()
  web.onDidReceiveMessage((m) => {
    if (m.testId) responses.set(m.testId, m)
  })
  const driver = `<script nonce="${nonce}">
    window.addEventListener('message', (event) => {
      const {testId, selector, searchText} = event.data
      if (!testId) return
      event.stopImmediatePropagation()
      const element = document.querySelector(selector)
      if (element && searchText !== undefined) {
        element.value = searchText
        element.dispatchEvent(new Event('input'))
      } else if (element) element.click()
      vscode.postMessage({testId, found: !!element,
        rows: document.querySelectorAll('#groups .row:not([hidden])').length,
        buttons: document.querySelectorAll('#groups .row:not([hidden]) button').length,
        pressed: [...document.querySelectorAll('#groups button[aria-pressed=true]')].map(b=>b.value),
        rounded: [...document.querySelectorAll('#groups button')].every(b=>parseInt(getComputedStyle(b).borderRadius)>12),
        overflow: document.body.scrollWidth > window.innerWidth})
    }, true)
    window.addEventListener('message', ({data}) => {
      if (data?.groups) vscode.postMessage({testId: 'mounted'})
    })
  </script>`
  web.html = web.html.replace('</body>', driver + '</body>')
  await until(() => responses.has('mounted'), 'variant controls mounted')
  let testId = 0
  const click = async (selector, searchText) => {
    await web.postMessage({ testId: ++testId, selector, searchText })
    await until(() => responses.has(testId), 'variant panel click ' + selector)
    const result = responses.get(testId)
    assert.ok(result.found, selector)
    return result
  }
  assert.ok(current().variant.common.includes('UNITY_VERSION=202230'))
  assert.ok(current().variant.common.includes('UNITY_COLORSPACE_GAMMA'))
  assert.ok(current().variant.common.includes('UNITY_UNIFIED_SHADER_PRECISION_MODEL'))
  const at = e.document.positionAt(e.document.getText().indexOf('direction') + 1)
  const hover = async (doc, p) =>
    (await cmd('vscode.executeHoverProvider', doc.uri, p))
      .flatMap((h) => h.contents.map((x) => x.value))
      .join(' ')
  for (const [n, label, half, float] of [
    [1, 'Variants (Vertex)', true, false],
    [2, 'Variants (Fragment)', false, true],
    [0, 'Variants', true, true],
  ]) {
    await click('#stage input[value="' + ['', 'vertex', 'fragment'][n] + '"]')
    await ready('Android', 'Vulkan', label)
    const text = await hover(e.document, at)
    assert.equal(text.includes('half3'), half)
    assert.equal(text.includes('float3'), float)
  }
  await choose('unityshader.stage', null)
  assert.equal(labels()[2], 'Variants')
  await click('#groups button[value=EXTRA]')
  await until(() => bars()[2].tooltip.includes('EXTRA'), 'selected keyword')
  await click('#stage input[value=vertex]')
  await ready('Android', 'Vulkan', 'Variants (Vertex)')
  const grouped = path.join(root, 'Assets/Grouped.shader')
  fs.writeFileSync(
    grouped,
    `Shader "Grouped" { SubShader { Pass { HLSLPROGRAM
#pragma fragment F
#pragma shader_feature_local _ATMOSPHERE_FOG
#pragma multi_compile __ FOG_LINEAR FOG_EXP FOG_EXP2
#pragma shader_feature LOW HIGH
float4 F():SV_Target { return 1; }
ENDHLSL }}}`,
    { flag: 'wx' },
  )
  await open('Assets/Grouped.shader')
  await ready('Android', 'Vulkan', 'Variants')
  const selected = (...keys) =>
    until(
      () =>
        inspect()
          .states.find((s) => s.uri.endsWith('/Grouped.shader'))
          ?.variant?.keywords.join() === keys.join(),
      'group combination ' + keys,
    )
  await selected('LOW')
  panel.show(false)
  await until(() => panel.visible, 'focus grouped controls')
  const filtered = await click('#filter', 'fog_exp')
  assert.equal(filtered.rows, 1)
  assert.equal(filtered.buttons, 3)
  assert.equal(filtered.rounded, true)
  assert.equal(filtered.overflow, false)
  assert.equal((await click('#filter', '')).rows, 3)
  const fog = await click('button[value=_ATMOSPHERE_FOG]')
  assert.deepEqual(fog.pressed, ['_ATMOSPHERE_FOG', 'LOW'])
  await click('button[value=FOG_EXP]')
  await click('button[value=HIGH]')
  await selected('FOG_EXP', 'HIGH', '_ATMOSPHERE_FOG')
  const next = await click('button[value=FOG_LINEAR]')
  assert.deepEqual(next.pressed, ['_ATMOSPHERE_FOG', 'FOG_LINEAR', 'HIGH'])
  await selected('FOG_LINEAR', 'HIGH', '_ATMOSPHERE_FOG')
  await click('button[value=_ATMOSPHERE_FOG]')
  await selected('FOG_LINEAR', 'HIGH')
  await click('button[value=FOG_LINEAR]')
  await selected('HIGH')
  assert.deepEqual((await click('button[value=HIGH]')).pressed, ['HIGH'])
  await click('#reset')
  await selected('LOW')
  await until(() => bars()[2]?.tooltip.includes('LOW'), 'selection with panel focused')
  assert.equal(inspect().panel, panel)
  await cmd('workbench.action.closeAuxiliaryBar')
  await until(() => !panel.visible, 'closed with secondary sidebar')
  assert.equal(v.window.tabGroups.all.length, columns)
  await open('Assets/Example.shader')
  await ready('Android', 'Vulkan', 'Variants (Vertex)')
  await cmd(variants)
  await until(() => inspect().panel?.visible, 'reopened variant sidebar')
  assert.equal(v.window.tabGroups.all.length, columns)
  assert.ok(bars()[2].tooltip.includes('EXTRA'))
  await cmd('workbench.action.closeAuxiliaryBar')
  await until(() => !inspect().panel?.visible, 'hide variant sidebar')
  const jump = async (editor) => {
    const p = editor.document.positionAt(editor.document.getText().indexOf('direction') + 1)
    editor.selection = new v.Selection(p, p)
    await cmd('editor.action.revealDefinition')
    await until(
      () => v.window.activeTextEditor?.document.fileName.endsWith('Light.hlsl'),
      'header opened',
    )
    return v.window.activeTextEditor.document
  }
  const header = await jump(e)
  const point = header.positionAt(header.getText().indexOf('direction') + 1)
  const headerKey = process.platform === 'win32' ? header.fileName.toLowerCase() : header.fileName
  const checkHeader = async (first) => {
    const entry = first ? 'Example.shader' : 'Second.shader'
    await until(
      () => inspect().contexts.some(([k, ctx]) => k === headerKey && ctx.entry.endsWith(entry)),
      'context ' + entry,
    )
    assert.equal(bars()[2].tooltip.includes('EXTRA'), first)
    assert.equal(bars()[0].text, 'Android')
    const ctx = inspect().contexts.find(([k]) => k === headerKey)[1]
    assert.deepEqual(ctx.inactive, first ? [] : [[5, 5]])
    assert.equal(bars()[2].text, first ? 'Variants (Vertex)' : 'Variants')
    const text = await hover(header, point)
    assert.ok(text.includes(first ? 'half3' : 'float3'), text)
    assert.ok(text.includes(entry), text)
  }
  await checkHeader(true)
  const second = await open('Assets/Second.shader')
  await jump(second)
  await checkHeader(false)
  await choose('unityshader.entry', 0)
  await checkHeader(true)
  const warningPath = path.join(root, 'Assets/Warning.hlsl')
  fs.writeFileSync(warningPath, '#include "missing.hlsl"\n', { flag: 'wx' })
  await open('Assets/Warning.hlsl')
  await ready('Android', 'Vulkan', 'Variants', '$(warning)')
  assert.equal(bars()[3].command, 'unityshader.status')
  assert.match(bars()[3].tooltip, /missing.hlsl/)
  const missing = path.join(root, 'Assets/missing.hlsl')
  fs.writeFileSync(missing, 'float helper;', { flag: 'wx' })
  await ready('Android', 'Vulkan', 'Variants')
  fs.writeFileSync(missing, '#include "nested.hlsl"\n')
  await until(() => bars()[3]?.tooltip.includes('nested.hlsl'), 'edited dependency')
  fs.unlinkSync(missing)
  await until(() => bars()[3]?.tooltip.includes('missing.hlsl'), 'deleted dependency')
  await open('ProjectSettings/ProjectVersion.txt')
  await ready()
  assert.equal(fs.readFileSync(asset, 'utf8'), settings)
  await cmd('workbench.action.closeAllEditors')
  await until(() => !inspect().pid, 'variant tests final close')
  return [
    'host defaults and build settings deletion/restoration',
    'header creation, modification and deletion',
    'status items and cancel',
    'API defaults and manual override',
    'built-ins',
    'secondary sidebar, rounded keyword buttons, search, combination and reset',
    'stage isolation',
    'shared header F12 and entry switch',
    'partial status and reason',
    'unrelated file',
  ]
}
module.exports.choose = choose
