const fs = require('node:fs'),
  path = require('node:path'),
  { execFileSync } = require('node:child_process')
const { createVSIX } = require('@vscode/vsce')
const manifest = require('../package.json')
const { platform } = require('./platform.cjs')
const { verifyVSIX } = require('./verify-vsix.cjs')

function writeNotices() {
  const metadata = JSON.parse(
    execFileSync('cargo', ['metadata', '--format-version=1', '--locked'], {
      cwd: 'lsp',
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  )
  const server = metadata.packages.find((item) => item.id === metadata.resolve.root)
  if (server?.version !== manifest.version) throw Error('Extension and server versions must match')
  const notices = new Map()
  function add(label, file) {
    const text = fs.readFileSync(file, 'utf8').trim().replace(/\r\n/g, '\n')
    if (!text) throw Error(file)
    if (!notices.has(text)) notices.set(text, [])
    notices.get(text).push(label)
  }
  for (const item of metadata.packages) {
    if (!item.source) continue
    const base = path.dirname(item.manifest_path)
    const files = fs
      .readdirSync(base)
      .filter(
        (s) => /^(LICENSE|COPYING|NOTICE)([.-]|$)/.test(s) && fs.statSync(path.join(base, s)).isFile(),
      )
    if (!files.length && item.name === 'tree-sitter-hlsl' && item.version === '0.2.0') {
      add(item.name + ' ' + item.version, 'scripts/tree-sitter-hlsl.LICENSE')
      continue
    }
    if (!files.length) throw Error('Missing notice ' + item.name)
    for (const file of files) add(item.name + ' ' + item.version + ' · ' + file, path.join(base, file))
  }
  const rpc = 'node_modules/vscode-jsonrpc/'
  const { version } = JSON.parse(fs.readFileSync(rpc + 'package.json', 'utf8'))
  for (const file of ['License.txt', 'thirdpartynotices.txt'])
    add('vscode-jsonrpc ' + version, rpc + file)
  fs.writeFileSync(
    'THIRD_PARTY_NOTICES.txt',
    [...notices]
      .map(([text, names]) => names.join('\n') + '\n\n' + text)
      .join('\n\n' + '='.repeat(72) + '\n\n') + '\n',
  )
}

async function main() {
  const { target, rust, packagePath } = platform()
  const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (\S+)/m)?.[1]
  if (host !== rust) throw Error('Expected native Rust toolchain ' + rust + ', found ' + host)
  if (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime)
    throw Error('Linux VSIX requires glibc')
  writeNotices()
  fs.mkdirSync('dist', { recursive: true })
  await createVSIX({ packagePath, target, dependencies: false })
  await verifyVSIX(packagePath, target)
  console.log('Verified ' + packagePath)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
