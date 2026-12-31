const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { platform, checkRelease } = require('../scripts/platform.cjs')
const { checkBinary } = require('../scripts/verify-vsix.cjs')
const { version } = require('../package.json')

test('release contains exactly the three native targets with matching versions', () => {
  const files = []
  for (const [os, arch, rust] of [
    ['win32', 'x64', 'x86_64-pc-windows-msvc'],
    ['darwin', 'arm64', 'aarch64-apple-darwin'],
    ['linux', 'x64', 'x86_64-unknown-linux-gnu'],
  ]) {
    const p = platform(os + '-' + arch)
    assert.equal(p.rust, rust)
    assert.equal(p.exe, os === 'win32' ? 'shaderlab-lsp.exe' : 'shaderlab-lsp')
    assert.ok(p.packagePath.endsWith(`-${os}-${arch}-${version}.vsix`))
    files.push(p.packagePath)
  }
  checkRelease(files)
  assert.throws(() => checkRelease(files.slice(1)))
  assert.throws(() => checkRelease([...files, files[0]]))
  assert.throws(() => checkRelease(files.map((f) => f.replace(version, '0.0.0'))))
  assert.throws(() => platform('darwin-x64'))
  assert.throws(() => platform('linux-arm64'))
})

test('native server has the correct executable format and machine type', () => {
  const { target, exe } = platform()
  const bytes = fs.readFileSync('bin/' + exe)
  checkBinary(bytes, target)
  for (const other of ['win32-x64', 'darwin-arm64', 'linux-x64']) {
    if (other !== target) assert.throws(() => checkBinary(bytes, other))
  }
  const arm = Buffer.from('cffaedfe0c000001', 'hex')
  checkBinary(arm, 'darwin-arm64')
  arm.writeUInt32LE(0x01000007, 4)
  assert.throws(() => checkBinary(arm, 'darwin-arm64'))
})
