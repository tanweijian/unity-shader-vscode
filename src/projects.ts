import * as v from 'vscode'
import { stat } from 'node:fs/promises'
import * as path from 'node:path'

const markers = ['Assets', 'Packages/manifest.json', 'ProjectSettings/ProjectVersion.txt']

async function isProject(folder: v.WorkspaceFolder) {
  if (folder.uri.scheme !== 'file') return false
  try {
    const [assets, manifest, version] = await Promise.all(
      markers.map((name) => stat(path.join(folder.uri.fsPath, name))),
    )
    return assets.isDirectory() && manifest.isFile() && version.isFile()
  } catch {
    return false
  }
}

export class UnityProjects {
  private watchers: v.FileSystemWatcher[] = []
  private revision = 0
  private subscription = v.workspace.onDidChangeWorkspaceFolders(() => this.listen())
  private current = ''

  constructor(private changed: (roots: v.WorkspaceFolder[]) => void) {}

  async listen() {
    for (const watcher of this.watchers) watcher.dispose()
    this.watchers = []
    for (const folder of v.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file') continue
      const pattern = new v.RelativePattern(
        folder,
        '{' + [...markers, 'Packages', 'ProjectSettings'].join(',') + '}',
      )
      // Rapid replacement of a marker may be reported as a change on Windows.
      const watcher = v.workspace.createFileSystemWatcher(pattern)
      watcher.onDidChange(() => this.refresh())
      watcher.onDidCreate(() => this.refresh())
      watcher.onDidDelete(() => this.refresh())
      this.watchers.push(watcher)
    }
    await this.refresh()
  }

  private async refresh() {
    const revision = ++this.revision
    const folders = v.workspace.workspaceFolders ?? []
    const valid = await Promise.all(folders.map(isProject))
    if (revision !== this.revision) return
    const roots = folders.filter((_, i) => valid[i])
    const signature = roots.map((folder) => folder.uri.toString()).join('\n')
    if (signature === this.current) return
    this.current = signature
    this.changed(roots)
  }

  dispose() {
    this.revision++
    this.subscription.dispose()
    for (const watcher of this.watchers) watcher.dispose()
  }
}
