const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { client, uri, pos } = require('./rpc.cjs')
const { writeSamples, editorBuildSettings } = require('./samples.cjs')
const settings = `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!129 &1
PlayerSettings:
  m_ActiveColorSpace: 0
  shaderPrecisionModel: 1
  m_BuildTargetGraphicsAPIs:
  - m_BuildTarget: AndroidPlayer
    m_APIs: ffffffff150000000b000000
    m_Automatic: 0
  - m_BuildTarget: WindowsStandaloneSupport
    m_APIs: 1200000002000000
    m_Automatic: 1
  m_BuildTargetNormalMapEncoding:
  - m_BuildTarget: Android
    m_Encoding: 0
  - m_BuildTarget: iPhone
    m_Encoding: 1
  m_BuildTargetGroupLightmapEncodingQuality:
  - m_BuildTarget: Android
    m_EncodingQuality: 0
  - m_BuildTarget: iPhone
    m_EncodingQuality: 1
  - m_BuildTarget: Standalone
    m_EncodingQuality: 2
  vulkanEnablePreTransform: 1
  iOSMetalForceHardShadows: 1
  openGLRequireES31: 0
  openGLRequireES31AEP: 0
  openGLRequireES32: 0
  virtualTexturingSupportEnabled: 1
  scriptingDefineSymbols:
    Android: CSHARP_ONLY;SOME_SYMBOL
`
const wrap = (body) => 'Shader "Test" { SubShader { Pass { HLSLPROGRAM\n' + body + '\nENDHLSL }}}'
async function setup(t, body) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'variants-'))
  writeSamples(root)
  const file = path.join(root, 'Assets/Example.shader')
  const asset = path.join(root, 'ProjectSettings/ProjectSettings.asset')
  fs.writeFileSync(asset, settings)
  const c = await client(root)
  t.after(async () => {
    await c.stop()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const source = wrap(body)
  const initial = await c.open(file, source)
  const configure = async (config) => {
    const done = c.wait(uri(file))
    await c.notify('shaderlab/configure', { entries: { [uri(file)]: config } })
    return done
  }
  const context = () => c.request('shaderlab/context', { textDocument: { uri: uri(file) } })
  const ask = (method, needle, offset = 1) =>
    c.ask(file, method, pos(source, source.lastIndexOf(needle) + offset), {
      context: { includeDeclaration: true },
    })
  const changed = async (p, text) => {
    if (text == null) fs.unlinkSync(p)
    else fs.writeFileSync(p, text)
    const done = c.wait(uri(file))
    await c.notify('workspace/didChangeWatchedFiles', {
      changes: [{ uri: uri(p), type: text == null ? 3 : 2 }],
    })
    return done
  }
  return { root, asset, initial, configure, context, ask, changed }
}
function check(defs, yes, no = []) {
  for (const name of yes) assert.ok(defs.includes(name), 'missing ' + name + ' in ' + defs)
  for (const name of no) assert.ok(!defs.includes(name), 'unexpected ' + name)
}
test('incomplete target pragma and unavailable Editor settings use defaults', async (t) => {
  const { root, initial, changed } = await setup(t, '#pragma fragment F\n#pragma target :')
  check(initial.variant.common, ['SHADER_TARGET=25'])
  const file = path.join(root, 'Library/EditorUserBuildSettings.asset')
  for (const data of [Buffer.alloc(16), editorBuildSettings(999), null]) {
    const { variant } = await changed(file, data)
    const [platform, api] = {
      win32: ['WINDOWS', 'D3D11'],
      darwin: ['OSX', 'METAL'],
      linux: ['LINUX', 'VULKAN'],
    }[process.platform]
    assert.equal(variant.platform, platform)
    assert.equal(variant.api, api)
    check(variant.common, ['UNITY_PLATFORM_' + platform, 'SHADER_API_' + api])
  }
})
test('desktop targets, API precedence, macros and active branches move together', async (t) => {
  const { root, asset, changed, configure, context } = await setup(
    t,
    `#pragma fragment F
#if SHADER_API_D3D11
float windows;
#elif SHADER_API_METAL
float mac;
#elif SHADER_API_VULKAN
float linux;
#endif`,
  )
  const library = path.join(root, 'Library/EditorUserBuildSettings.asset')
  const targets = [
    [19, 'WINDOWS', 'D3D11', 3],
    [2, 'OSX', 'METAL', 5],
    [24, 'LINUX', 'VULKAN', 7],
  ]
  for (const [target, platform, api, line] of targets) {
    const { variant } = await changed(library, editorBuildSettings(target))
    assert.equal(variant.platform, platform)
    assert.equal(variant.api, api)
    check(variant.common, ['UNITY_PLATFORM_' + platform, 'SHADER_API_' + api])
    const { inactive } = await context()
    for (const [, , , n] of targets)
      assert.equal(
        inactive.some(([a, b]) => a <= n && n <= b),
        n !== line,
      )
  }
  const explicit = `PlayerSettings:
  m_BuildTargetGraphicsAPIs:
  - m_BuildTarget: LinuxStandaloneSupport
    m_APIs: ffffffff120000001100000015000000
    m_Automatic: 0
  - m_BuildTarget: MacStandaloneSupport
    m_APIs: 0200000011000000
    m_Automatic: 0
`
  const { variant } = await changed(asset, explicit)
  assert.deepEqual(variant.apis.LINUX, ['GLCORE', 'VULKAN'])
  assert.equal(variant.api, 'GLCORE')
  assert.equal((await configure({ platform: 'OSX', api: '' })).variant.api, 'GLCORE')
  assert.equal((await configure({ platform: 'OSX', api: 'METAL' })).variant.api, 'METAL')
  assert.equal((await changed(library, editorBuildSettings(19))).variant.api, 'METAL')
  assert.equal((await configure({ platform: 'OSX', api: '' })).variant.api, 'GLCORE')
  for (const hex of ['02000000', 'broken', '']) {
    assert.equal((await changed(asset, explicit.replace('0200000011000000', hex))).variant.api, 'METAL')
  }
  assert.equal((await configure({ platform: '', api: '' })).variant.api, 'D3D11')
})
test('project environment, platform exclusivity and read-only settings', async (t) => {
  const { root, asset, initial, configure, context, changed } = await setup(
    t,
    `#pragma fragment F
#if defined(UNITY_PLATFORM_ANDROID) && defined(SHADER_API_MOBILE) && SHADER_API_VULKAN
half android;
#elif defined(UNITY_PLATFORM_WINDOWS) && SHADER_API_DESKTOP && SHADER_API_VULKAN
float windows;
#endif
#if CSHARP_ONLY || SOME_SYMBOL
float leaked;
#endif`,
  )
  assert.equal(initial.state, 'ready')
  assert.equal(initial.variant.platform, 'ANDROID')
  assert.equal(initial.variant.api, 'VULKAN')
  assert.deepEqual(initial.variant.apis, { ANDROID: ['VULKAN', 'GLES3'] })
  const library = path.join(root, 'Library/EditorUserBuildSettings.asset')
  const switched = (await changed(library, editorBuildSettings(19, ['Windows']))).variant
  assert.equal(switched.platform, 'WINDOWS')
  assert.equal(switched.api, 'D3D11')
  check(switched.common, ['SHADER_API_D3D11'], ['SHADER_API_VULKAN'])
  const restored = await changed(library, editorBuildSettings(13, ['Android']))
  assert.equal(restored.variant.platform, 'ANDROID')
  const android = await configure({ platform: 'ANDROID', api: 'VULKAN' })
  assert.equal(android.state, 'ready')
  check(
    android.variant.common,
    [
      'UNITY_PLATFORM_ANDROID',
      'SHADER_API_MOBILE',
      'SHADER_API_VULKAN',
      'UNITY_VERSION=202230',
      'UNITY_COLORSPACE_GAMMA',
      'UNITY_UNIFIED_SHADER_PRECISION_MODEL',
      'UNITY_NO_DXT5nm',
      'UNITY_LIGHTMAP_DLDR_ENCODING',
      'UNITY_PRETRANSFORM_TO_DISPLAY_ORIENTATION',
    ],
    ['SHADER_API_DESKTOP', 'UNITY_PLATFORM_WINDOWS', 'CSHARP_ONLY', 'UNITY_VIRTUAL_TEXTURING'],
  )
  assert.deepEqual((await context()).inactive, [
    [5, 5],
    [8, 8],
  ])
  const windows = await configure({ platform: 'WINDOWS', api: 'VULKAN' })
  assert.equal(windows.state, 'ready')
  check(
    windows.variant.common,
    ['UNITY_PLATFORM_WINDOWS', 'SHADER_API_DESKTOP', 'SHADER_API_VULKAN', 'UNITY_LIGHTMAP_FULL_HDR'],
    [
      'SHADER_API_MOBILE',
      'UNITY_PLATFORM_ANDROID',
      'UNITY_PRETRANSFORM_TO_DISPLAY_ORIENTATION',
      'UNITY_VIRTUAL_TEXTURING',
    ],
  )
  assert.deepEqual((await context()).inactive, [
    [3, 3],
    [8, 8],
  ])
  const d3d12 = await configure({ platform: 'WINDOWS', api: 'D3D12' })
  check(d3d12.variant.common, ['SHADER_API_D3D11'], ['SHADER_API_D3D12'])
  assert.equal(fs.readFileSync(asset, 'utf8'), settings)
  const version = path.join(root, 'ProjectSettings/ProjectVersion.txt')
  assert.equal(fs.readFileSync(version, 'utf8'), 'm_EditorVersion: 2022.3.0f1\n')
  const updated = await changed(version, 'm_EditorVersion: 6000.1.2f1\n')
  check(updated.variant.common, ['UNITY_VERSION=600012'], ['UNITY_VERSION=202230'])
  const ios = await configure({ platform: 'IOS', api: 'METAL' })
  check(
    ios.variant.common,
    [
      'UNITY_ASTC_NORMALMAP_ENCODING',
      'UNITY_METAL_SHADOWS_USE_POINT_FILTERING',
      'UNITY_LIGHTMAP_RGBM_ENCODING',
      'UNITY_PLATFORM_IOS',
    ],
    ['UNITY_NO_DXT5nm', 'SHADER_AVAILABLE_GEOMETRY'],
  )
  const gles = await configure({ platform: 'ANDROID', api: 'GLES3' })
  check(
    gles.variant.common,
    ['SHADER_API_GLES30', 'SHADER_TARGET_AVAILABLE=35'],
    ['SHADER_AVAILABLE_RANDOMWRITE'],
  )
  const es31 = await changed(
    asset,
    settings
      .replace('openGLRequireES31: 0', 'openGLRequireES31: 1')
      .replace('m_Automatic: 1', 'm_Automatic: 0'),
  )
  check(es31.variant.common, ['SHADER_AVAILABLE_RANDOMWRITE'], ['SHADER_API_GLES30'])
  assert.deepEqual(es31.variant.apis.WINDOWS, ['D3D12', 'D3D11'])
})
test('API defaults track explicit order, missing settings and manual overrides', async (t) => {
  const { asset, configure, changed } = await setup(t, '#pragma fragment F')
  const windows = { platform: 'WINDOWS', api: '' }
  assert.equal((await configure(windows)).variant.api, 'D3D11')
  const explicit = settings.replace('m_Automatic: 1', 'm_Automatic: 0')
  assert.equal((await changed(asset, explicit)).variant.api, 'D3D12')
  assert.equal((await changed(asset, 'PlayerSettings:\n')).variant.api, 'D3D11')
  assert.equal((await configure({ ...windows, api: 'VULKAN' })).variant.api, 'VULKAN')
  assert.equal((await changed(asset, settings)).variant.api, 'VULKAN')
  assert.equal((await configure(windows)).variant.api, 'D3D11')
})
test('pragma groups combine independently with optional and mandatory choices', async (t) => {
  const { initial, configure, context } = await setup(
    t,
    `#pragma fragment F
#pragma shader_feature_local _ATMOSPHERE_FOG
#pragma multi_compile __ FOG_LINEAR FOG_EXP FOG_EXP2 FOG_LINEAR
#pragma shader_feature LOW HIGH
#pragma shader_feature _ _ATMOSPHERE_FOG
#if defined(_ATMOSPHERE_FOG) && defined(FOG_EXP) && defined(HIGH) && !defined(LOW)
float combined;
#else
float other;
#endif`,
  )
  assert.deepEqual(initial.groups, [
    ['_', '_ATMOSPHERE_FOG'],
    ['_', 'FOG_LINEAR', 'FOG_EXP', 'FOG_EXP2'],
    ['LOW', 'HIGH'],
  ])
  assert.deepEqual(initial.variant.keywords, ['LOW'])
  const enabled = await configure({ keywords: ['_ATMOSPHERE_FOG', 'FOG_EXP', 'HIGH'] })
  assert.deepEqual(enabled.variant.keywords, ['FOG_EXP', 'HIGH', '_ATMOSPHERE_FOG'])
  assert.deepEqual((await context()).inactive, [[9, 9]])
  const changed = await configure({ keywords: ['_ATMOSPHERE_FOG', 'FOG_EXP2', 'HIGH'] })
  assert.deepEqual(changed.variant.keywords, ['FOG_EXP2', 'HIGH', '_ATMOSPHERE_FOG'])
  assert.deepEqual((await context()).inactive, [[7, 7]])
  const off = await configure({ keywords: ['HIGH'] })
  assert.deepEqual(off.variant.keywords, ['HIGH'])
})
test('All Stages → Vertex → Fragment → All Stages, including type locations and inactive lines', async (t) => {
  const { initial, configure, context, ask } = await setup(
    t,
    `#pragma vertex V
#pragma fragment F
#if defined(SHADER_STAGE_VERTEX)
    half3 normal;
#elif defined(SHADER_STAGE_FRAGMENT)
    float3 normal;
#endif
float3 readNormal(){ return normal; }`,
  )
  for (const [stage, inactive, lines] of [
    [null, [], [4, 6]],
    ['vertex', [[6, 6]], [4]],
    ['fragment', [[4, 4]], [6]],
    ['', [], [4, 6]],
  ]) {
    const { variant, units } = stage === null ? initial : await configure({ stage })
    assert.deepEqual(variant.stages, ['vertex', 'fragment'])
    assert.equal(variant.stage, stage ?? '')
    assert.equal(units, lines.length)
    assert.deepEqual((await context()).inactive, inactive)
    const hover = (await ask('hover', 'normal')).contents.value
    assert.equal(hover.includes('half3 normal'), lines.includes(4))
    assert.equal(hover.includes('float3 normal'), lines.includes(6))
    assert.deepEqual(
      (await ask('definition', 'normal')).map((x) => x.range.start.line),
      lines,
    )
    if (!stage) {
      assert.deepEqual(
        variant.scoped.map((s) => s.defines),
        [['SHADER_STAGE_VERTEX'], ['SHADER_STAGE_FRAGMENT']],
      )
    } else check(variant.common, ['SHADER_STAGE_' + stage.toUpperCase()])
  }
})
test('every configuration dimension updates dimming, completion, hover, definition and references together', async (t) => {
  const { configure, context, ask } = await setup(
    t,
    `#pragma vertex V
#pragma fragment F
#pragma shader_feature_local _ EXTRA
#if SHADER_API_VULKAN && UNITY_PLATFORM_ANDROID && SHADER_STAGE_VERTEX && EXTRA && QUALITY == 2
struct Data { half3 value; float mobile; };
#else
struct Data { float3 value; float other; };
#endif
Data data;
float3 readData(){ return data.value; }`,
  )
  const full = {
    api: 'VULKAN',
    platform: 'ANDROID',
    stage: 'vertex',
    keywords: ['EXTRA'],
    defines: ['QUALITY=2'],
  }
  for (const delta of [
    { api: 'GLES3' },
    { platform: 'WINDOWS' },
    { stage: 'fragment' },
    { keywords: [] },
    { defines: ['QUALITY=1'] },
    { defines: [] },
  ]) {
    for (const active of [true, false]) {
      const config = active ? full : { ...full, ...delta }
      const status = await configure(config)
      assert.equal(status.state, 'ready')
      assert.deepEqual((await context()).inactive, active ? [[7, 7]] : [[5, 5]])
      const completions = (await ask('completion', 'value', 0)).map((x) => x.label)
      check(completions, ['value', active ? 'mobile' : 'other'], [active ? 'other' : 'mobile'])
      const hover = (await ask('hover', 'value')).contents.value
      assert.match(hover, active ? /half3 value/ : /float3 value/)
      const locations = async (method) =>
        (await ask(method, 'value')).map((x) => x.range.start.line).sort((a, b) => a - b)
      assert.deepEqual(await locations('definition'), [active ? 5 : 7])
      assert.deepEqual(await locations('references'), [active ? 5 : 7, 10])
    }
  }
})
test('target and keyword requirements apply before pragmas, header macros follow actual includes', async (t) => {
  const { root, initial, configure, context, changed } = await setup(
    t,
    `#if SHADER_TARGET >= 45 && SHADER_REQUIRE_COMPUTE && SHADER_AVAILABLE_COMPUTE && SHADER_REQUIRE_MRT8
float selected;
#endif
#pragma fragment F
#pragma target 3.0
#pragma target 4.5 ADVANCED
#pragma require mrt8 : ADVANCED
#pragma shader_feature _ ADVANCED
#ifdef ADVANCED
#include "Unrelated.hlsl"
#endif`,
  )
  check(
    initial.variant.common,
    ['SHADER_TARGET=30'],
    ['SHADER_REQUIRE_COMPUTE', 'SHADER_REQUIRE_MRT8', 'UNITY_REVERSED_Z'],
  )
  assert.deepEqual((await context()).inactive, [
    [2, 2],
    [10, 10],
  ])
  const header = path.join(root, 'Assets/Unrelated.hlsl')
  fs.writeFileSync(header, '#ifdef SHADER_API_VULKAN\n#define UNITY_REVERSED_Z 1\n#endif')
  const { variant } = await configure({ keywords: ['ADVANCED'], api: 'VULKAN' })
  check(variant.common, [
    'SHADER_TARGET=45',
    'SHADER_REQUIRE_MRT8',
    'SHADER_REQUIRE_COMPUTE',
    'SHADER_AVAILABLE_COMPUTE',
    'UNITY_REVERSED_Z',
  ])
  assert.deepEqual((await context()).inactive, [])
  const removed = await changed(header, '#define UNITY_REVERSED_Z 1\n#undef UNITY_REVERSED_Z')
  check(removed.variant.common, [], ['UNITY_REVERSED_Z'])
})
test('all stages merge active directives and stage-specific requirements, isolated stages skip other passes', async (t) => {
  const { configure, context } = await setup(
    t,
    `#pragma vertex V
#pragma fragment F
#pragma shader_feature_vertex _ VERTEX_OPTION
#pragma target 4.5 VERTEX_OPTION
#ifdef SHADER_STAGE_VERTEX
#define COLOR half
#else
#define COLOR float
#endif
COLOR color;
ENDHLSL } Pass { HLSLPROGRAM
#pragma fragment F2
float secondPass;`,
  )
  const all = await configure({ keywords: ['VERTEX_OPTION'] })
  assert.equal(all.units, 3)
  assert.deepEqual((await context()).inactive, [])
  const vertex = await configure({ stage: 'vertex', keywords: ['VERTEX_OPTION'] })
  assert.equal(vertex.units, 1)
  check(vertex.variant.common, ['SHADER_TARGET=45', 'SHADER_STAGE_VERTEX'])
  assert.ok((await context()).inactive.some(([a, b]) => a <= 13 && b >= 13))
  const fragment = await configure({ stage: 'fragment', keywords: ['VERTEX_OPTION'] })
  assert.equal(fragment.units, 2)
  assert.deepEqual(fragment.variant.keywords, [])
  assert.deepEqual(fragment.groups, [])
  check(fragment.variant.common, ['SHADER_TARGET=25', 'SHADER_STAGE_FRAGMENT'])
  assert.deepEqual((await context()).inactive, [[6, 6]])
})
test('virtual texturing requires both module and platform, missing project options stay undefined', async (t) => {
  const { root, asset, configure, changed } = await setup(t, '#pragma fragment F')
  const config = { platform: 'WINDOWS', api: 'D3D11' }
  const desktop = await configure(config)
  check(desktop.variant.common, [], ['UNITY_VIRTUAL_TEXTURING'])
  const enabled = await changed(
    path.join(root, 'Packages/manifest.json'),
    '{"dependencies":{"com.unity.modules.virtualtexturing":"1.0.0"}}',
  )
  check(enabled.variant.common, ['UNITY_VIRTUAL_TEXTURING'])
  const mobile = await configure({ platform: 'ANDROID', api: 'VULKAN' })
  check(mobile.variant.common, [], ['UNITY_VIRTUAL_TEXTURING'])
  const missing = await changed(
    asset,
    'PlayerSettings:\n  scriptingDefineSymbols:\n    shaderPrecisionModel: 1',
  )
  check(
    missing.variant.common,
    ['UNITY_VERSION=202230'],
    [
      'UNITY_UNIFIED_SHADER_PRECISION_MODEL',
      'UNITY_COLORSPACE_GAMMA',
      'UNITY_PRETRANSFORM_TO_DISPLAY_ORIENTATION',
    ],
  )
  assert.deepEqual(missing.variant.apis, {})
})
