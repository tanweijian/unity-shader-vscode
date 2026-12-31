const { execFileSync } = require('node:child_process')
const { homepage, engines } = require('../package.json')

const categories = [
  ['feat', '✨ Features'],
  ['fix', '🐛 Bug Fixes'],
  ['perf', '⚡ Performance'],
  ['refactor', '♻️ Refactoring'],
]
const versionTag = /^v?\d+\.\d+\.\d+$/

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd()
}

function previousTag() {
  // Annotated tags point to a tag object. Lightweight tags point directly to a commit.
  const tags = new Map()
  const format = '%(objectname) %(*objectname) %(refname:strip=2)'
  for (const line of git('for-each-ref', '--format=' + format, 'refs/tags').split('\n')) {
    const [object, target, name] = line.split(' ')
    if (versionTag.test(name)) tags.set(target || object, name)
  }
  // Skip the release commit itself and tags on merged topic branches.
  for (const commit of git('rev-list', '--first-parent', '--skip=1', 'HEAD').split('\n')) {
    if (tags.has(commit)) return tags.get(commit)
  }
}

function releaseNotes(tag) {
  if (tag && !versionTag.test(tag)) throw Error('Expected a version tag such as 0.1.0 or v0.1.0')
  if (git('rev-parse', '--is-shallow-repository') === 'true') throw Error('Full Git history required')
  const previous = previousTag()
  const range = previous ? 'refs/tags/' + previous + '..HEAD' : 'HEAD'
  const subjects = git('log', '--no-merges', '--reverse', '--format=%s', range)
  const groups = new Map(categories.map(([type]) => [type, []]))
  for (const subject of subjects.split('\n')) {
    const match = /^(\w+)(?:\([^)]+\))?(!)?:\s+(.+)$/i.exec(subject)
    if (!match) continue
    const [, type, breaking, description] = match
    groups.get(type.toLowerCase())?.push('- ' + (breaking ? '**Breaking change** · ' : '') + description)
  }

  const sections = []
  for (const [type, title] of categories) {
    const items = groups.get(type)
    if (items.length) sections.push('### ' + title + '\n\n' + items.join('\n'))
  }
  const ref = tag || git('rev-parse', 'HEAD')
  const link = previous ? 'compare/' + previous + '...' + ref : 'commits/' + ref
  sections.push('[Full Changelog](' + homepage + '/' + link + ')')
  const minimum = engines.vscode.replace(/^\^/, '').replace(/^(\d+\.\d+)\.0$/, '$1')
  sections.push(
    'VS Code ' +
      minimum +
      '+ · Choose the VSIX for your extension host.\n\n' +
      '- Windows x64 → `win32-x64`\n' +
      '- macOS Apple Silicon → `darwin-arm64`\n' +
      '- Linux x64 (glibc 2.35+) → `linux-x64`',
  )
  return sections.join('\n\n') + '\n'
}

process.stdout.write(releaseNotes(process.argv[2]))
