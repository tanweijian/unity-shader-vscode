const assert = require('node:assert/strict')
const { buffer } = require('node:stream/consumers')
const { openPromise } = require('yauzl')
const { platform } = require('./platform.cjs')
const manifest = require('../package.json')

function checkBinary(bytes, target) {
  if (target === 'win32-x64') {
    assert.equal(bytes.toString('ascii', 0, 2), 'MZ')
    const pe = bytes.readUInt32LE(0x3c)
    assert.equal(bytes.readUInt32LE(pe), 0x4550)
    assert.equal(bytes.readUInt16LE(pe + 4), 0x8664) // AMD64
  } else if (target === 'darwin-arm64') {
    assert.equal(bytes.readUInt32LE(0), 0xfeedfacf) // Mach-O 64
    assert.equal(bytes.readUInt32LE(4), 0x0100000c) // ARM64
  } else {
    assert.equal(bytes.subarray(0, 6).toString('hex'), '7f454c460201') // ELF64 little-endian
    assert.equal(bytes.readUInt16LE(18), 62) // x86-64
  }
}

async function verifyVSIX(file, target) {
  const { exe } = platform(target)
  const required = new Set([
    'extension.vsixmanifest',
    'extension/package.json',
    'extension/bin/' + exe,
    'extension/out/extension.js',
    'extension/media/variants.js',
    'extension/media/variants.css',
    'extension/language-configuration.json',
    'extension/' + manifest.icon,
    ...manifest.contributes.grammars.map((g) => 'extension/' + g.path.replace(/^\.\//, '')),
    ...manifest.contributes.languages.flatMap((l) =>
      Object.values(l.icon).map((icon) => 'extension/' + icon.replace(/^\.\//, '')),
    ),
  ])
  const zip = await openPromise(file)
  for await (const entry of zip.eachEntry()) {
    const name = entry.fileName
    if (name.startsWith('extension/bin/') && !name.endsWith('/')) {
      assert.equal(name, 'extension/bin/' + exe)
      assert.ok(required.has(name), 'Duplicate server')
      if (target !== 'win32-x64')
        assert.ok((entry.externalFileAttributes >>> 16) & 0o100, 'Server is not executable')
      checkBinary(await buffer(await zip.openReadStreamPromise(entry)), target)
    } else if (name === 'extension.vsixmanifest') {
      const xml = (await buffer(await zip.openReadStreamPromise(entry))).toString()
      assert.ok(xml.includes('TargetPlatform="' + target + '"'), 'Wrong VSIX target')
      assert.ok(xml.includes('Version="' + manifest.version + '"'), 'Wrong VSIX version')
    } else if (name === 'extension/package.json') {
      const pkg = JSON.parse(await buffer(await zip.openReadStreamPromise(entry)))
      for (const key of ['name', 'publisher', 'version']) assert.equal(pkg[key], manifest[key])
    }
    if (required.delete(name)) assert.ok(entry.uncompressedSize > 0, 'Empty ' + name)
  }
  assert.deepEqual([...required], [], 'Missing VSIX files: ' + [...required].join(', '))
}

module.exports = { checkBinary, verifyVSIX }
