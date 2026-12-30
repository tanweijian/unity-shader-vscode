const { client, pos } = require('../tests/rpc.cjs'),
  fs = require('node:fs')
;(async () => {
  const c = await client(process.argv[2])
  try {
    for (const file of process.argv.slice(3)) {
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      const start = performance.now()
      const { groups, dependencies, ...info } = await c.open(file, text)
      console.log({
        startup: c.startup,
        elapsed: performance.now() - start,
        info,
        groups: groups.length,
      })
      const i = text.indexOf('#pragma vertex ') + 15
      const result = await c.ask(file, 'definition', pos(text, i + 1))
      console.log('entry', text.slice(i, i + 25), JSON.stringify(result).slice(0, 400))
      const ds = [...c.diagnostics.values()].flat()
      console.log(
        'diagnostics',
        ds.length,
        ds.slice(0, 6).map((d) => d.message.slice(0, 150)),
      )
      console.log(
        'memory',
        require('node:child_process')
          .execFileSync(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              '(Get-Process -Id ' + c.child.pid + ').PrivateMemorySize64 / 1MB',
            ],
            { encoding: 'utf8', windowsHide: true },
          )
          .trim(),
      )
    }
    console.log(await c.request('shaderlab/stats', {}))
  } finally {
    await c.stop()
  }
})()
