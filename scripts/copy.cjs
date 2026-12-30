const fs = require('node:fs')
const exe = 'shaderlab-lsp' + (process.platform === 'win32' ? '.exe' : '')
fs.mkdirSync('bin', { recursive: true })
fs.copyFileSync('lsp/target/release/' + exe, 'bin/' + exe)
