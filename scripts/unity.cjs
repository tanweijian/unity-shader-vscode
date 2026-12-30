const { client, pos, uri } = require('../tests/rpc.cjs')
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  { fileURLToPath } = require('node:url')
async function check() {
  const c = await client(process.argv[2])
  try {
    for (const file of process.argv.slice(3)) {
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      const program = text.indexOf('HLSLPROGRAM')
      const end = text.indexOf('ENDHLSL', program)
      assert.ok(end > program && program >= 0)
      const snippet = '\nvoid ProbeShaderLab(){ /* 中文😀 */ GetMainLight().direction; }\n'
      const source = text.slice(0, end) + snippet + text.slice(end)
      const status = await c.open(file, source)
      const at = end + snippet.indexOf('direction')
      const defs = await c.ask(file, 'definition', pos(source, at + 1))
      const hover = await c.ask(file, 'hover', pos(source, at + 1))
      const items = await c.ask(file, 'completion', pos(source, at))
      console.log({
        units: status.units,
        files: status.files,
        issues: status.issues,
        defs,
        hover: hover?.contents.value,
        fields: items.map((x) => x.label),
      })
      assert.equal(defs.length, 1)
      assert.match(defs[0].uri, /realtimelights.hlsl$/i)
      const { line, character } = defs[0].range.start
      assert.equal(
        fs
          .readFileSync(fileURLToPath(defs[0].uri), 'utf8')
          .split('\n')
          [line].slice(character, character + 9),
        'direction',
      )
      assert.match(hover.contents.value, /half3 direction/)
      assert.ok(items.some((x) => x.label === 'direction'))
      const ready = c.wait(uri(file))
      await c.notify('textDocument/didChange', {
        textDocument: { uri: uri(file), version: 2 },
        contentChanges: [{ range: { start: pos(source, at), end: pos(source, at + 9) }, text: '' }],
      })
      await ready
      assert.ok((await c.ask(file, 'completion', pos(source, at))).some((x) => x.label === 'direction'))
      await c.close(file)
    }
  } finally {
    await c.stop()
  }
}
check().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
