const { test, after } = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path')
const { client, uri, norm, pos } = require('./rpc.cjs')
const temp = fs.realpathSync.native(require('node:os').tmpdir())
const root = fs.mkdtempSync(path.join(temp, 'unity-shader-')),
  a = path.join(root, 'Assets/Example.shader'),
  b = path.join(root, 'Assets/Second.shader'),
  h = path.join(root, 'Packages/demo/Light.hlsl'),
  other = path.join(root, 'Assets/Unrelated.hlsl')
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
require('./samples.cjs').writeSamples(root)
const contents = (p) => fs.readFileSync(p, 'utf8')
const point = (s, w, offset = 1) => pos(s, s.lastIndexOf(w) + offset)
const opened = async (t, p = a, s = contents(p)) => {
  const c = await client(root)
  t.after(() => c.stop())
  const status = await c.open(p, s)
  return { c, status, s }
}
const labels = (r) => r.map((x) => x.label)
test('extension and language server report the same version', async (t) => {
  const c = await client(root)
  t.after(() => c.stop())
  assert.equal(c.serverInfo.version, require('../package.json').version)
})
test('UTF-16, stage merge, scoped references, keywords and API reset', async (t) => {
  const { c, s, status } = await opened(t)
  assert.equal(status.units, 2)
  await c.open(other)
  const d = point(s, 'direction')
  const targets = await c.ask(a, 'definition', d)
  assert.equal(targets.length, 1)
  assert.equal(targets[0].uri, uri(h))
  assert.deepEqual(targets[0].range.start, point(contents(h), 'direction', 0))
  const refs = await c.ask(a, 'references', d, { context: { includeDeclaration: true } })
  assert.equal(refs.length, 2)
  assert.ok(!refs.some((x) => norm(x.uri) === norm(uri(other))))
  const hover = await c.ask(a, 'hover', d)
  for (const str of ['half3', 'float3', 'vertex', 'fragment'])
    assert.ok(hover.contents.value.includes(str))
  const completion = () => c.ask(a, 'completion', point(s, 'direction', 0))
  assert.deepEqual(labels(await completion()), ['direction', 'intensity'])
  const update = c.wait(uri(a))
  await c.notify('shaderlab/configure', { api: 'VULKAN', entries: { [uri(a)]: ['EXTRA'] } })
  await update
  assert.ok(labels(await completion()).includes('shadow'))
  const reset = c.wait(uri(a))
  await c.notify('shaderlab/configure', { api: 'METAL', entries: {} })
  await reset
  assert.ok(!labels(await completion()).includes('shadow'))
  const pragma = await c.ask(a, 'definition', pos(s, s.indexOf('vertex Vert') + 8))
  assert.equal(pragma[0].uri, uri(a))
  assert.deepEqual(pragma[0].range.start, point(s, 'Vert()', 0))
  const outline = await c.ask(a, 'documentSymbol')
  assert.match(JSON.stringify(outline), /Pass Forward/)
  assert.match(JSON.stringify(outline), /Frag/)
})
test(
  'case-insensitive volume resolves include to the disk name and unsaved buffer',
  {
    skip: !fs.existsSync(path.join(root, 'packages/demo/light.hlsl')),
  },
  async (t) => {
    const src = contents(a).replace('Packages/demo/Light.hlsl', 'packages/demo/light.hlsl')
    const { c } = await opened(t, a, src)
    for (const word of ['light.hlsl', 'direction']) {
      const [target] = await c.ask(a, 'definition', point(src, word))
      assert.equal(target.uri, uri(h))
    }
    await c.open(h, '\n' + contents(h))
    const [target] = await c.ask(a, 'definition', point(src, 'direction'))
    assert.equal(target.uri, uri(h))
    assert.deepEqual(target.range.start, point('\n' + contents(h), 'direction', 0))
  },
)
test('case-sensitive includes keep distinct files in a Unicode path', async (t) => {
  const upper = path.join(root, 'Assets/目录 with spaces/Light.hlsl')
  const lower = path.join(path.dirname(upper), 'light.hlsl')
  fs.mkdirSync(path.dirname(upper))
  fs.writeFileSync(upper, 'float Upper();')
  if (fs.existsSync(lower)) return t.skip('case-insensitive volume')
  fs.writeFileSync(lower, 'float Lower();')
  const src = contents(a).replace(
    '#include',
    '#include "目录 with spaces/Light.hlsl"\n#include "目录 with spaces/light.hlsl"\n#include',
  )
  const { c } = await opened(t, a, src)
  for (const file of [upper, lower]) {
    const [def] = await c.ask(a, 'definition', point(src, '目录 with spaces/' + path.basename(file)))
    assert.equal(def.uri, uri(file))
  }
})
test('incremental unsaved include shared by two entries, close and release', async (t) => {
  const { c } = await opened(t)
  await c.open(b)
  await c.open(h)
  const s = contents(h),
    q = point(s, 'intensity', 0)
  const linked = await c.request('shaderlab/entries', { textDocument: { uri: uri(h) } })
  assert.deepEqual(linked.sort(), [uri(a), uri(b)].sort())
  const change = c.wait(uri(b))
  await c.notify('textDocument/didChange', {
    textDocument: { uri: uri(h), version: 2 },
    contentChanges: [{ range: { start: q, end: { ...q, character: q.character + 9 } }, text: 'power' }],
  })
  await c.close(a)
  await change
  const list = labels(await c.ask(b, 'completion', point(contents(b), 'direction', 0)))
  assert.ok(list.includes('power'))
  assert.ok(!list.includes('intensity'))
  await assert.rejects(
    c.ask(h, 'hover', q, { textDocument: { uri: uri(h), version: 1 } }),
    (e) => e.code === -32801,
  )
  await c.close(b)
  const ctx = await c.request('shaderlab/context', { textDocument: { uri: uri(h) } })
  assert.equal(norm(ctx.entry), norm(uri(h)))
  await c.close(h)
  await new Promise((r) => setTimeout(r, 100))
  const stats = await c.request('shaderlab/stats', {})
  assert.ok(
    Object.values(stats).every((n) => n === 0),
    JSON.stringify(stats),
  )
})
test('local rename keeps shadowed global and checks versions', async (t) => {
  const s = 'float data; float f(){ /* 中😀 */ float data=0; return data; } float g(){return data;}'
  const { c } = await opened(t, other, s)
  const q = pos(s, s.indexOf('return data') + 8)
  const change = await c.ask(other, 'rename', q, { newName: 'amount' })
  assert.equal(change.documentChanges[0].textDocument.version, 1)
  assert.equal(change.documentChanges[0].edits.length, 2)
  assert.deepEqual(change.documentChanges[0].edits[0].range.start, pos(s, s.indexOf('data=0')))
  for (const newName of ['g', '', '1abc', 'a-b', 'float3', 'return'])
    await assert.rejects(c.ask(other, 'rename', q, { newName }))
  await assert.rejects(c.ask(other, 'rename', point(s, 'data'), { newName: 'globalValue' }))
})
test('macro definitions, argument origins and pasted names', async (t) => {
  const s =
    '#define TEX(x) Texture2D x\n#define CAT(a,b) a##b\nTEX(_Map); float CAT(te,st);\nvoid f(){ _Map.Load(0); test=3; }'
  const { c } = await opened(t, other, s)
  const arg = await c.ask(other, 'definition', point(s, '_Map'))
  assert.deepEqual(arg[0].range.start, pos(s, s.indexOf('_Map')))
  const macro = await c.ask(other, 'definition', point(s, 'TEX'))
  assert.equal(macro[0].range.start.line, 0)
  assert.match((await c.ask(other, 'hover', point(s, 'TEX'))).contents.value, /Texture2D _Map/)
  const pasted = await c.ask(other, 'definition', point(s, 'test'))
  assert.equal(pasted.length, 2)
  await assert.rejects(c.ask(other, 'rename', point(s, 'test'), { newName: 'safe' }))
})
test('unknown overload: common members first, resource method and signatures', async (t) => {
  const s =
    'struct A{float same; int a;}; struct B{float same; int b;}; A fn(float x); B fn(int x); Texture2D<float4> tex; void f(){tex.Sample(s,uv); fn(unknown). }'
  const { c } = await opened(t, other, s)
  assert.deepEqual(labels(await c.ask(other, 'completion', point(s, '.'))), ['same', 'a', 'b'])
  assert.match((await c.ask(other, 'hover', point(s, 'fn'))).contents.value, /歧义/)
  const sig = await c.ask(other, 'signatureHelp', point(s, 'uv', 0))
  assert.equal(sig.activeParameter, 1)
  assert.match(sig.signatures[0].label, /Sample/)
  assert.ok(labels(await c.ask(other, 'completion', point(s, 'Sample', 0))).includes('Load'))
})
test('built-in signatures and package path completion', async (t) => {
  const { c, s } = await opened(
    t,
    other,
    'float f() { return clamp(1, 0, 2); }\n#include "Packages/demo/"',
  )
  const signature = await c.ask(other, 'signatureHelp', point(s, '0,', 0))
  assert.equal(signature.activeParameter, 1)
  assert.deepEqual(
    signature.signatures[0].parameters.map((p) => p.label),
    ['T x', 'T min', 'T max'],
  )
  const items = await c.ask(other, 'completion', point(s, '/"', 1))
  assert.ok(labels(items).includes('Light.hlsl'))
})
test('include propagation, repetitive visits, missing paths, kernel isolation', async (t) => {
  const plain = path.join(root, 'Assets/Plain.hlsl'),
    via = path.join(root, 'Assets/Pragmas.hlsl')
  const { c } = await opened(t, plain, '#pragma vertex Ignore\nREAL value;\n#include "missing.hlsl"')
  await c.open(via, '#pragma fragment Main\n#pragma multi_compile _ ON')
  const src =
    'Shader "T"{SubShader{ Pass {HLSLPROGRAM\n#define REAL float\n#include "Plain.hlsl"\n#undef REAL\n#define REAL half\n#include "Plain.hlsl"\n#include_with_pragmas "Pragmas.hlsl"\nvoid Main(){}\nENDHLSL}}}'
  const info = await c.open(a, src)
  assert.equal(info.units, 1)
  assert.deepEqual(info.groups, [['_', 'ON']])
  const hover = await c.ask(plain, 'hover', { line: 1, character: 6 }, { entry: uri(a) })
  assert.match(hover.contents.value, /float value/)
  assert.match(hover.contents.value, /half value/)
  const specific = await c.ask(
    plain,
    'hover',
    { line: 1, character: 6 },
    { entry: uri(a), site: { uri: uri(a), offset: src.lastIndexOf('"Plain.hlsl"') } },
  )
  assert.doesNotMatch(specific.contents.value, /float value/)
  assert.ok(c.diagnostics.get(norm(uri(plain))).some((d) => d.message.includes('missing.hlsl')))
  const kernel = path.join(root, 'Assets/Kernels.compute')
  assert.equal((await c.open(kernel)).units, 2)
  const h = await c.ask(kernel, 'hover', point(contents(kernel), 'sharedValue'))
  assert.match(h.contents.value, /half sharedValue/)
  assert.match(h.contents.value, /float sharedValue/)
})
test('recursive includes, conditional dimming, search with unsaved documents', async (t) => {
  const s = '#include "Unrelated.hlsl"\n#if 0\nfloat inactive;\n#endif\nfloat memorySymbol;'
  const { c, status } = await opened(t, other, s)
  assert.equal(status.state, 'partial')
  const ctx = await c.request('shaderlab/context', { textDocument: { uri: uri(other) } })
  assert.deepEqual(ctx.inactive, [[2, 2]])
  const symbols = await c.request('workspace/symbol', { query: 'memorySymbol' })
  assert.equal(symbols.length, 1)
  const cancel = new (require('vscode-jsonrpc/node').CancellationTokenSource)()
  const query = c.request('workspace/symbol', { query: 'a' }, cancel.token)
  cancel.cancel()
  await assert.rejects(query, (e) => e.code === -32800)
  assert.equal((await c.request('shaderlab/stats', {})).queries, 0)
})

test('header change rebuilds only the affected stage', async (t) => {
  const src =
    'Shader "T"{ SubShader {Pass{ HLSLPROGRAM\n#pragma vertex V\n#pragma fragment F\n#ifdef SHADER_STAGE_VERTEX\n#include "Unrelated.hlsl"\n#endif\nvoid V(){} void F(){}\nENDHLSL }}}'
  const { c } = await opened(t, a, src)
  const ready = c.wait(uri(a))
  await c.open(other, 'float newValue;')
  assert.equal((await ready).timing.reusedUnits, 1)
  const next = c.wait(uri(a))
  await c.notify('textDocument/didChange', {
    textDocument: { uri: uri(other), version: 2 },
    contentChanges: [{ text: 'half newValue;' }],
  })
  assert.equal((await next).timing.reusedUnits, 1)
})
test('late edit and closed entry never republish stale diagnostics', async (t) => {
  const { c } = await opened(t, other, 'float3 a;void f(){a.rr=0;}')
  assert.equal(c.diagnostics.get(norm(uri(other))).length, 1)
  const version = 21,
    updates = c.updates
  for (let v = 2; v <= version; v++)
    await c.notify('textDocument/didChange', {
      textDocument: { uri: uri(other), version: v },
      contentChanges: [
        { text: v === version ? 'float2 b;void f(){b.xy=0;}' : 'float a;void f(){a.z=0;}' },
      ],
    })
  const h = await c.ask(
    other,
    'hover',
    { line: 0, character: 7 },
    { textDocument: { uri: uri(other), version } },
  )
  assert.match(h.contents.value, /float2 b/)
  await c.close(other)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(c.diagnostics.get(norm(uri(other))).length, 0)
  assert.equal(updates.at(-1).state, 'closed')
})
test('shared blocks get selected group defaults before program pragmas', async (t) => {
  const src =
    'Shader "S"{ HLSLINCLUDE\n#ifdef FIRST\nfloat field;\n#else\nhalf field;\n#endif\nENDHLSL SubShader { Pass { HLSLPROGRAM\n#pragma multi_compile FIRST SECOND\nvoid f(){field;}\nENDHLSL }}}'
  const { c } = await opened(t, a, src)
  const query = () => c.ask(a, 'hover', point(src, 'field'))
  assert.match((await query()).contents.value, /float field/)
  const ready = c.wait(uri(a))
  await c.notify('shaderlab/configure', { entries: { [uri(a)]: ['SECOND'] } })
  await ready
  assert.match((await query()).contents.value, /half field/)
})
