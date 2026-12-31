const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

test('release notes follow version tags and group only user-facing commits', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-shader-notes-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))
  const options = {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_DIR: path.join(cwd, '.git'), GIT_WORK_TREE: cwd },
  }
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], options)
  const commit = (subject) => git('commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', subject)
  const script = path.resolve(__dirname, '../scripts/release-notes.cjs')
  const notes = (tag) => execFileSync(process.execPath, [script, tag], options)

  git('init', '--quiet', '--initial-branch=main')
  commit('feat: Initial support')
  git('tag', '-a', '0.1.0', '-m', 'First release')
  assert.match(notes('0.1.0'), /### ✨ Features\n\n- Initial support\n\n.*\/commits\/0\.1\.0\)/)

  git('switch', '-q', '-c', 'topic')
  commit('fix(lsp): 修复跳转')
  git('tag', '9.9.9')
  git('switch', '-q', 'main')
  commit('perf: Cache lookup results')
  git('merge', '-q', '--no-ff', '--no-gpg-sign', 'topic', '-m', 'feat: Merge topic')
  git('tag', '0.2.0-beta')
  commit('refactor(parser)!: Change syntax tree')
  commit('docs: Update guide')
  git('tag', 'v0.2.0')
  const next = notes('v0.2.0')
  for (const platform of ['win32-x64', 'darwin-arm64', 'linux-x64', 'glibc 2.35+'])
    assert.ok(next.includes(platform))
  assert.match(next, /### 🐛 Bug Fixes\n\n- 修复跳转/)
  assert.match(next, /### ⚡ Performance\n\n- Cache lookup results/)
  assert.match(next, /### ♻️ Refactoring\n\n- \*\*Breaking change\*\* · Change syntax tree/)
  assert.match(next, /\/compare\/0\.1\.0\.\.\.v0\.2\.0\)/)
  assert.doesNotMatch(next, /Features|Initial support|Merge topic|Update guide/)

  commit('chore: Bump version')
  const empty = notes('0.2.1')
  assert.doesNotMatch(empty, /###|Bump version/)
  assert.match(empty, /\/compare\/v0\.2\.0\.\.\.0\.2\.1\)/)
})
