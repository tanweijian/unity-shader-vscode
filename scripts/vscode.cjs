const { execFileSync } = require('node:child_process')
const {
  downloadAndUnzipVSCode,
  resolveCliPathFromVSCodeExecutablePath,
} = require('@vscode/test-electron')
const path = require('node:path')
const fs = require('node:fs')
const { platform } = require('./platform.cjs')

exports.editor = async () => {
  if (process.env.VSCODE_EXECUTABLE) return process.env.VSCODE_EXECUTABLE
  const local = {
    win32: path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    darwin: '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
    linux: '/usr/share/code/code',
  }[process.platform]
  if (!process.env.CI && local) {
    if (fs.existsSync(local)) return local
    if (process.platform === 'darwin') {
      const legacy = path.join(path.dirname(local), 'Electron')
      if (fs.existsSync(legacy)) return legacy
    }
  }
  return downloadAndUnzipVSCode({ version: 'stable' })
}

exports.install = (code, profile) => {
  const { packagePath } = platform()
  const args = [...profile, '--install-extension', path.resolve(packagePath)]
  const env = { ...process.env, DONT_PROMPT_WSL_INSTALL: '1' }
  delete env.VSCODE_IPC_HOOK_CLI
  if (process.platform === 'win32') {
    // Windows installs may put resources under a versioned subdirectory.
    const dir = path.dirname(code)
    const script = ['', ...fs.readdirSync(dir)]
      .map((sub) => path.join(dir, sub, 'resources/app/out/cli.js'))
      .find((p) => fs.existsSync(p))
    if (!script) throw Error('Missing VS Code CLI in ' + dir)
    execFileSync(code, [script, ...args], {
      stdio: 'inherit',
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    })
  } else {
    execFileSync(resolveCliPathFromVSCodeExecutablePath(code), args, { stdio: 'inherit', env })
  }
}
