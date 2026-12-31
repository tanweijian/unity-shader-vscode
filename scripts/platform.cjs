const path = require('node:path')
const { name, publisher, version } = require('../package.json')

const targets = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
}

function platform(target = process.platform + '-' + process.arch) {
  const rust = targets[target]
  if (!Object.hasOwn(targets, target)) throw Error('Unsupported VSIX target: ' + target)
  const exe = target === 'win32-x64' ? 'shaderlab-lsp.exe' : 'shaderlab-lsp'
  const packagePath = path.join('dist', publisher + '.' + name + '-' + target + '-' + version + '.vsix')
  return { target, rust, exe, packagePath }
}

function checkRelease(files) {
  const expected = Object.keys(targets).map((target) => platform(target).packagePath)
  require('node:assert/strict').deepEqual(
    files.toSorted(),
    expected.sort(),
    'Expected one VSIX per platform for this version',
  )
}

if (require.main === module) {
  const files = require('node:fs')
    .readdirSync('dist')
    .filter((f) => f.endsWith('.vsix'))
  checkRelease(files.map((f) => path.join('dist', f)))
}

module.exports = { platform, checkRelease }
