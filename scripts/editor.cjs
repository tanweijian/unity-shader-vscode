const { spawn } = require('node:child_process'),
  path = require('node:path'),
  fs = require('node:fs')
const { editor, install } = require('./vscode.cjs')
const installed = process.argv.includes('--installed')
fs.mkdirSync('.vscode-test', { recursive: true })
const base = fs.mkdtempSync(path.resolve('.vscode-test/run-'))
const vstuc = process.argv.includes('--vstuc')
process.env.SHADERLAB_VSTUC = vstuc ? '1' : '0'
const scope = ['--scope', '--assets', '--loose'].includes(process.argv[2])
  ? process.argv[2].slice(2)
  : ''
process.env.SHADERLAB_SCOPE = scope
const project = path.join(base, 'unity')
require('../tests/samples.cjs').writeSamples(project)
const folders = new Set([project])
const samples = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
for (const file of [...samples, process.env.SHADERLAB_PROBE].filter(Boolean)) {
  let folder = path.dirname(path.resolve(file))
  while (!fs.existsSync(path.join(folder, 'ProjectSettings', 'ProjectVersion.txt'))) {
    if (folder === path.dirname(folder)) throw Error('No Unity project for ' + file)
    folder = path.dirname(folder)
  }
  folders.add(folder)
}
let workspace = project
if (scope === 'assets') workspace = path.join(project, 'Assets')
else if (scope === 'loose') workspace = path.join(project, 'Assets/Example.shader')
else if (scope === 'scope') {
  const plain = path.join(base, 'ordinary')
  const incomplete = path.join(base, 'incomplete')
  fs.mkdirSync(plain)
  fs.mkdirSync(path.join(incomplete, 'Packages'), { recursive: true })
  fs.mkdirSync(path.join(incomplete, 'Assets'))
  fs.writeFileSync(path.join(incomplete, 'Packages', 'manifest.json'), '{}')
  workspace = path.join(base, 'scope.code-workspace')
  fs.writeFileSync(
    workspace,
    JSON.stringify({
      folders: [plain, incomplete, project].map((path) => ({ path })),
      settings: {
        'files.associations': {
          'Keep.compute': 'hlsl',
          'Keep.cg': 'plaintext',
          ...(vstuc ? { 'Keep.hlsl': 'UnityShader' } : {}),
        },
      },
    }),
  )
} else if (folders.size > 1) {
  workspace = path.join(base, 'shaderlab.code-workspace')
  fs.writeFileSync(
    workspace,
    JSON.stringify({
      folders: [...folders].map((path) => ({ path })),
      settings: {
        'git.enabled': false,
        'files.watcherExclude': { '**/Library/**': true, '**/Temp/**': true },
      },
    }),
  )
}
if (samples.length) process.env.SHADERLAB_BENCH = JSON.stringify(samples)
function userDataDir() {
  if (process.platform !== 'darwin') return path.join(base, 'profile')
  // VS Code creates its IPC socket here. macOS limits the full path to 103 bytes.
  const dir = fs.mkdtempSync('/tmp/shaderlab-')
  process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}
async function launch() {
  const code = await editor()
  const profile = [
    '--user-data-dir=' + userDataDir(),
    '--extensions-dir=' + path.join(base, 'extensions'),
  ]
  if (installed) install(code, profile)
  const developmentPath = installed
    ? path.resolve('tests/driver')
    : process.env.SHADERLAB_PACKAGE || process.cwd()
  const child = spawn(
    code,
    [
      '--new-window',
      ...(installed ? [] : ['--disable-extensions']),
      '--disable-workspace-trust',
      '--disable-updates',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-gpu',
      ...profile,
      '--extensionDevelopmentPath=' + developmentPath,
      ...(vstuc ? ['--extensionDevelopmentPath=' + path.resolve('tests/unity-language')] : []),
      '--extensionTestsPath=' + path.resolve('tests/editor.cjs'),
      workspace,
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        SHADERLAB_INSTALLED: installed ? '1' : '0',
        SHADERLAB_TEST_RESULT: path.join(base, 'test.json'),
      },
    },
  )
  child.on('exit', (code) => {
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 })
    const p = path.join(base, 'test.json')
    const result = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined
    if (result) {
      console.log(result)
      fs.mkdirSync('results', { recursive: true })
      const report = installed
        ? 'installed'
        : scope
          ? 'editor-' + scope
          : process.env.SHADERLAB_BENCH
            ? 'editor'
            : 'editor-smoke'
      fs.copyFileSync(p, 'results/' + report + (vstuc ? '-vstuc' : '') + '.json')
    }
    process.exitCode = code || (!result || JSON.parse(result).error ? 1 : 0)
  })
}

launch().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
