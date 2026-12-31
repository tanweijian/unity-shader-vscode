import * as v from 'vscode'
import * as rpc from 'vscode-jsonrpc/node'
import { spawn, ChildProcess } from 'node:child_process'
import * as path from 'node:path'
import { Variant, VariantBars, editVariant, showDetails } from './variants'
import { VariantPanel } from './variantPanel'
import { UnityProjects } from './projects'
import { registerProviders } from './providers'
import {
  Context,
  Diagnostics,
  Responses,
  SearchBatch,
  Site,
  Status,
  key,
  location,
  range,
} from './protocol'

type Doc = v.TextDocument
const entryExtensions = ['shader', 'compute', 'raytrace']
const shaderExtensions = [...entryExtensions, 'hlsl', 'hlsli', 'hlslinc', 'cg', 'cginc']
const extension = (uri: v.Uri) => path.extname(uri.fsPath).slice(1).toLowerCase()
const isEntry = (uri: v.Uri) => entryExtensions.includes(extension(uri))
const target = (d: Doc) => ({ uri: d.uri.toString(), version: d.version })
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const choices = new Map<string, Variant>()
let service: Service | undefined

class Service {
  private readonly displayName: string
  private readonly output: v.OutputChannel
  private readonly subscriptions: v.Disposable[] = []
  private activeEditor = false
  private connection?: rpc.MessageConnection
  private child?: ChildProcess
  private starting?: Promise<void>
  private readonly opened = new Map<string, Doc>()
  private readonly states = new Map<string, Status>()
  private readonly contexts = new Map<string, Context>()
  private readonly entries = new Map<string, { entry: string; site?: Site }>()
  private readonly manual = new Map<string, Doc>()
  private readonly diagnostics = v.languages.createDiagnosticCollection('shaderlab')
  private readonly bars = new VariantBars()
  private panel?: VariantPanel
  private readonly dim = v.window.createTextEditorDecorationType({ opacity: '0.48', isWholeLine: true })
  private timer?: NodeJS.Timeout
  private refreshTimer?: NodeJS.Timeout
  private generation = 0
  private sequence = 0
  private readonly dependencyUris = new Map<string, Set<string>>()
  private closedAt = 0
  private releasedAt = 0
  private tabClosedAt = 0
  private revision = 0
  private disposed = false
  private readonly watchers = new Map<string, v.FileSystemWatcher>()
  private searchCancel?: v.CancellationTokenSource
  private readonly shown = new Map<string, number>()

  constructor(
    private context: v.ExtensionContext,
    private roots: v.WorkspaceFolder[],
  ) {
    this.displayName = context.extension.packageJSON.displayName
    this.output = v.window.createOutputChannel(this.displayName)
    const add = (...d: v.Disposable[]) => this.subscriptions.push(...d)
    const syncDocument = (d: Doc) => {
      if (this.supported(d)) this.syncSoon()
    }
    add(
      v.window.registerWebviewViewProvider('unityshader.variantView', {
        resolveWebviewView: (view) => this.bindVariants(view),
      }),
      v.window.tabGroups.onDidChangeTabs((e) => {
        if (e.closed.length) {
          this.tabClosedAt = Date.now()
          clearTimeout(this.timer)
          void this.sync(true).catch((err) => this.output.appendLine(String(err)))
        } else this.syncSoon()
      }),
      v.window.tabGroups.onDidChangeTabGroups(() => this.syncSoon()),
      v.window.onDidChangeVisibleTextEditors(() => this.syncSoon()),
      v.window.onDidChangeActiveTextEditor(() => {
        this.display()
        this.syncSoon()
      }),
      v.workspace.onDidOpenTextDocument(syncDocument),
      v.workspace.onDidCloseTextDocument(syncDocument),
      v.workspace.onDidChangeTextDocument((e) => {
        const d = e.document,
          k = key(d.uri)
        if (!e.contentChanges.length || !this.opened.has(k)) return
        this.revision++
        this.contexts.delete(k)
        for (const link of this.entries.values())
          if (link.site && key(link.site.uri) === k) link.site = undefined
        this.clearViews()
        this.connection?.sendNotification('textDocument/didChange', {
          sequence: ++this.sequence,
          textDocument: target(d),
          contentChanges: e.contentChanges.map((c) => ({
            range: { start: c.range.start, end: c.range.end },
            text: c.text,
          })),
        })
      }),
    )
    const selector: v.DocumentSelector = roots.map((folder) => ({
      scheme: 'file',
      pattern: new v.RelativePattern(folder, '**/*.{' + shaderExtensions.join(',') + '}'),
    }))
    add(registerProviders(selector, this.query.bind(this), this.rememberEntry.bind(this)))
    for (const id of [
      'platform',
      'api',
      'variants',
      'stage',
      'builtins',
      'keywords',
      'entry',
      'defines',
      'restart',
      'status',
      'search',
    ])
      add(v.commands.registerCommand('unityshader.' + id, () => this.command(id)))
    this.display()
    this.syncSoon()
  }

  private async rememberEntry(d: Doc, p: v.Position, uri: string, token: v.CancellationToken) {
    const destination = v.Uri.parse(uri)
    if (isEntry(destination) || key(destination) === key(d.uri)) return
    const ctx =
      this.contexts.get(key(d.uri)) ?? (await this.query('shaderlab/context', d, undefined, token))
    if (!ctx) return
    const site = ctx.sites.find((x) => range(x.range).contains(p) && key(x.uri) === key(destination))
    const k = key(destination)
    this.contexts.delete(k)
    this.manual.delete(k)
    this.entries.set(k, {
      entry: ctx.entry,
      site: site && { ...site, uri: d.uri.toString() },
    })
    this.refreshSoon()
  }

  private contains(uri: v.Uri) {
    const folder = v.workspace.getWorkspaceFolder(uri)
    return uri.scheme === 'file' && !!folder && this.roots.some((r) => key(r.uri) === key(folder.uri))
  }

  private supported(d: Doc) {
    return !this.disposed && shaderExtensions.includes(extension(d.uri)) && this.contains(d.uri)
  }

  private tabs(authoritative = false) {
    const set = new Set<string>()
    const collect = (input: unknown) => {
      if (input instanceof v.TabInputText) set.add(key(input.uri))
      if (input instanceof v.TabInputTextDiff) {
        set.add(key(input.original))
        set.add(key(input.modified))
      }
    }
    for (const g of v.window.tabGroups.all) for (const tab of g.tabs) collect(tab.input)
    if (!authoritative) for (const e of v.window.visibleTextEditors) set.add(key(e.document.uri))
    return set
  }

  private syncSoon() {
    if (this.disposed) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.sync().catch((e) => this.output.appendLine(String(e))), 10)
  }

  private async sync(authoritative = false) {
    if (this.disposed) return
    const tabs = this.tabs(authoritative)
    const docs = new Map<string, Doc>()
    for (const d of v.workspace.textDocuments) {
      if (!this.supported(d)) continue
      const k = key(d.uri)
      if (tabs.has(k)) docs.set(k, d)
    }
    for (const [h, d] of this.manual)
      if (!tabs.has(h) || d.isClosed) this.manual.delete(h)
      else docs.set(key(d.uri), d)
    for (const [k, d] of this.opened)
      if (!docs.has(k) || d.isClosed) {
        this.connection?.sendNotification('textDocument/didClose', {
          sequence: ++this.sequence,
          textDocument: { uri: d.uri.toString() },
        })
        this.opened.delete(k)
        this.states.delete(k)
        this.dependencyUris.delete(k)
        this.shown.delete(k)
        this.contexts.delete(k)
        this.entries.delete(k)
        for (const [h, x] of this.entries) if (key(x.entry) === k) this.entries.delete(h)
        this.revision++
        this.refreshSoon()
      }
    if (!docs.size) {
      this.entries.clear()
      this.manual.clear()
      await this.stop()
      return
    }
    const ready = this.ensure()
    const generation = this.generation
    await ready
    if (this.generation !== generation) return
    for (const d of docs.values()) this.open(d)
    this.refreshSoon()
    this.display()
  }

  private open(d: Doc) {
    const k = key(d.uri)
    if (this.opened.has(k) || !this.connection || d.isClosed || !this.supported(d)) return
    if (!this.opened.size) void v.commands.executeCommand('setContext', 'shaderlab.hasShaderTabs', true)
    this.opened.set(k, d)
    this.connection.sendNotification('textDocument/didOpen', {
      sequence: ++this.sequence,
      textDocument: { ...target(d), languageId: d.languageId, text: d.getText() },
      ...this.variant(d),
    })
  }

  private choiceKey(d: Doc) {
    return (v.workspace.getWorkspaceFolder(d.uri)?.uri.toString() ?? '') + '|' + key(d.uri)
  }

  private variant(d: Doc): Variant {
    return (
      choices.get(this.choiceKey(d)) ?? {
        platform: '',
        api: '',
        stage: '',
        keywords: [],
        defines: [],
      }
    )
  }

  private async ensure() {
    if (this.disposed) return
    if (this.starting) return this.starting
    const gen = ++this.generation
    const exe = this.context.asAbsolutePath(
      'bin/shaderlab-lsp' + (process.platform === 'win32' ? '.exe' : ''),
    )
    const child = (this.child = spawn(exe, [], { windowsHide: true, stdio: 'pipe' }))
    child.stderr!.on('data', (b) => this.output.append(b.toString()))
    child.on('error', (e) => this.output.appendLine(e.message))
    const c = (this.connection = rpc.createMessageConnection(
      new rpc.StreamMessageReader(child.stdout!),
      new rpc.StreamMessageWriter(child.stdin!),
    ))
    c.onNotification('shaderlab/status', (s: Status) => {
      if (s.state === 'closed') {
        this.releasedAt = Date.now()
        return
      }
      if (gen !== this.generation) return
      const k = key(s.uri),
        d = this.opened.get(k)
      if (!d || (s.state !== 'failed' && s.version !== d.version)) return
      if (s.dependencies) this.dependencyUris.set(k, new Set(s.dependencies))
      // Progress notifications omit the variant. Keep the last selection for this entry.
      if (s.state === 'analyzing') {
        const previous = this.states.get(k)
        s.variant = previous?.variant
        s.groups = previous?.groups
      }
      this.states.set(k, s)
      this.display()
      if (s.state !== 'analyzing') {
        this.refreshSoon()
        this.shown.set(k, Date.now())
      }
    })
    c.onNotification('textDocument/publishDiagnostics', (p: Diagnostics) => {
      if (gen !== this.generation || p.sequence !== this.sequence) return
      const d = this.opened.get(key(p.uri))
      if (p.version != null && d?.version !== p.version) return
      this.diagnostics.set(
        d?.uri ?? v.Uri.parse(p.uri),
        p.diagnostics.map((x) => {
          const diag = new v.Diagnostic(range(x.range), x.message, x.severity - 1)
          diag.source = this.displayName
          return diag
        }),
      )
    })
    c.onClose(() => {
      if (gen === this.generation) {
        this.output.appendLine('语言服务意外退出')
        void this.stop()
        this.syncSoon()
      }
    })
    c.listen()
    this.starting = (async () => {
      await c.sendRequest('initialize', {
        processId: process.pid,
        capabilities: { general: { positionEncodings: ['utf-16'] } },
        workspaceFolders: this.roots.map((f) => ({ uri: f.uri.toString(), name: f.name })),
      })
      if (gen !== this.generation) return
      await c.sendNotification('initialized', {})
      this.configure()
    })()
    return this.starting
  }

  private clearViews() {
    this.diagnostics.clear()
    for (const e of v.window.visibleTextEditors) e.setDecorations(this.dim, [])
  }

  private configure() {
    this.revision++
    this.clearViews()
    const entries: Record<string, Variant> = {}
    for (const d of this.opened.values()) entries[d.uri.toString()] = this.variant(d)
    this.connection?.sendNotification('shaderlab/configure', {
      sequence: ++this.sequence,
      entries,
    })
  }

  async stop() {
    clearTimeout(this.refreshTimer)
    const c = this.connection,
      child = this.child
    if (!c || !child) return
    void v.commands.executeCommand('setContext', 'shaderlab.hasShaderTabs', false)
    this.generation++
    this.revision++
    this.connection = undefined
    this.starting = undefined
    this.child = undefined
    this.opened.clear()
    this.states.clear()
    this.dependencyUris.clear()
    this.contexts.clear()
    this.shown.clear()
    for (const w of this.watchers.values()) w.dispose()
    this.watchers.clear()
    this.clearViews()
    this.bars.hide()
    const end = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    try {
      await Promise.race([c.sendRequest('shutdown', null), pause(600)])
      await c.sendNotification('exit')
      await Promise.race([end, pause(600)])
    } catch {
    } finally {
      c.dispose()
      if (child.exitCode === null) child.kill()
      this.closedAt = Date.now()
    }
  }

  private async query<M extends keyof Responses>(
    m: M,
    d: Doc,
    p?: v.Position,
    t?: v.CancellationToken,
    extra: object = {},
  ): Promise<Responses[M] | undefined> {
    if (!this.supported(d) || d.isClosed) return
    await this.ensure()
    if (t?.isCancellationRequested || d.isClosed || !this.connection) return
    this.open(d)
    if (!this.tabs().has(key(d.uri))) this.syncSoon()
    const link = this.entries.get(key(d.uri)),
      rev = this.revision,
      version = d.version
    try {
      const args = {
        textDocument: target(d),
        position: p,
        entry: link?.entry,
        site: link?.site,
        ...extra,
      }
      const result = await (t
        ? this.connection.sendRequest<Responses[M] | null>(m, args, t)
        : this.connection.sendRequest<Responses[M] | null>(m, args))
      if (
        rev === this.revision &&
        link === this.entries.get(key(d.uri)) &&
        !d.isClosed &&
        version === d.version &&
        !t?.isCancellationRequested
      )
        return result ?? undefined
    } catch (e) {
      if (t?.isCancellationRequested || this.revision !== rev) return
      if (e instanceof rpc.ResponseError && [-32800, -32801].includes(e.code)) return
      if (m === 'textDocument/prepareRename' || m === 'textDocument/rename')
        throw new Error((e as Error).message)
      this.output.appendLine(String(e))
    }
  }

  private refreshSoon() {
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => void this.refresh(), 25)
  }

  private async refresh() {
    const paths = new Set<string>()
    for (const list of this.dependencyUris.values()) {
      for (const uri of list) {
        const k = key(uri)
        if (!this.opened.has(k)) paths.add(k)
      }
    }
    for (const [k, w] of this.watchers)
      if (!paths.has(k)) {
        w.dispose()
        this.watchers.delete(k)
      }
    for (const k of paths)
      if (!this.watchers.has(k)) {
        const w = v.workspace.createFileSystemWatcher(
          new v.RelativePattern(v.Uri.file(path.dirname(k)), path.basename(k)),
        )
        const changed = (uri: v.Uri) => {
          this.revision++
          this.connection?.sendNotification('workspace/didChangeWatchedFiles', {
            sequence: ++this.sequence,
            changes: [{ uri: uri.toString(), type: 2 }],
          })
        }
        w.onDidChange(changed)
        w.onDidCreate(changed)
        w.onDidDelete(changed)
        this.watchers.set(k, w)
      }
    for (const e of v.window.visibleTextEditors) {
      const d = e.document
      if (!this.supported(d) || !this.opened.has(key(d.uri))) continue
      const ctx = await this.query('shaderlab/context', d)
      if (!ctx || d.isClosed) continue
      this.contexts.set(key(d.uri), ctx)
      e.setDecorations(
        this.dim,
        ctx.inactive.map(([a, b]) => new v.Range(a, 0, b, d.lineAt(b).text.length)),
      )
    }
    this.display()
  }

  private display() {
    if (this.disposed) return
    const d = v.window.activeTextEditor?.document
    const active = !!d && !d.isClosed && this.supported(d)
    if (this.activeEditor !== active) {
      this.activeEditor = active
      void v.commands.executeCommand('setContext', 'shaderlab.activeEditor', active)
    }
    if (!d || !active) {
      this.bars.hide()
      this.panel?.clear()
      return
    }
    const k = key(d.uri)
    const entry = key(this.contexts.get(k)?.entry ?? this.entries.get(k)?.entry ?? d.uri)
    const doc = this.opened.get(entry) ?? d
    const config = this.variant(doc)
    const state = this.states.get(entry)
    this.bars.show(config, state)
    this.panel?.update(d, doc, !isEntry(d.uri), config, state)
  }

  private applyVariant(doc: Doc, next: Variant) {
    if (
      this.opened.get(key(doc.uri)) !== doc ||
      JSON.stringify(next) === JSON.stringify(this.variant(doc))
    )
      return
    choices.set(this.choiceKey(doc), next)
    this.configure()
  }

  private bindVariants(view: v.WebviewView) {
    const panel = new VariantPanel(this.context.extensionUri, view, async ({ action, group, value }) => {
      const { entry, source, status } = panel
      if (
        this.panel !== panel ||
        !entry ||
        !source ||
        source !== v.window.activeTextEditor?.document ||
        !this.opened.has(key(source.uri))
      )
        return
      const config = this.variant(entry)
      if (action === 'entry') return this.selectEntry(source)
      if (action === 'stage' && value !== undefined) {
        this.applyVariant(entry, { ...config, stage: value })
      } else if (action === 'reset' || (action === 'keyword' && group)) {
        const remove = new Set(group ?? status?.groups?.flat())
        const keywords = config.keywords.filter((k) => !remove.has(k))
        if (value && value !== '_') keywords.push(value)
        this.applyVariant(entry, { ...config, keywords })
      } else {
        const next = await editVariant(action, config, status)
        if (next) this.applyVariant(entry, next)
      }
    })
    this.panel = panel
    view.onDidChangeVisibility(() => this.display())
    view.onDidDispose(() => {
      if (this.panel === panel) this.panel = undefined
    })
    this.display()
  }

  private async command(id: string) {
    const d = v.window.activeTextEditor?.document
    if (id === 'restart') {
      await this.stop()
      await this.sync()
      return
    }
    if (!d || d.isClosed || !this.supported(d)) {
      void v.window.showInformationMessage('请先打开 ShaderLab 或 HLSL 文件')
      return
    }
    await this.ensure()
    this.open(d)
    if (id === 'entry') return this.selectEntry(d)
    if (id === 'search') return this.search(d)
    const k = key(d.uri)
    if (id === 'status')
      return showDetails(
        this.states.get(key(this.contexts.get(k)?.entry ?? this.entries.get(k)?.entry ?? d.uri)),
      )
    const ctx = await this.query('shaderlab/context', d)
    const entry = key(ctx?.entry ?? this.entries.get(k)?.entry ?? d.uri)
    const doc = this.opened.get(entry)
    if (!doc || d !== v.window.activeTextEditor?.document) return
    if (id === 'variants' || id === 'keywords') {
      if (ctx) this.contexts.set(k, ctx)
      this.display()
      return v.commands.executeCommand('unityshader.variantView.focus', { preserveFocus: true })
    }
    const config = this.variant(doc)
    const next = await editVariant(id, config, this.states.get(entry))
    if (next) this.applyVariant(doc, next)
  }

  private async selectEntry(d: Doc) {
    const k = key(d.uri)
    if (isEntry(d.uri)) {
      void v.window.showInformationMessage('当前文件本身是入口')
      return
    }
    const uris = (await this.query('shaderlab/entries', d)) ?? []
    const pick = await v.window.showQuickPick(
      [
        ...uris.map((u) => ({ label: v.workspace.asRelativePath(v.Uri.parse(u)), u })),
        { label: '浏览 Shader 或 Compute 入口…', u: 'browse' },
        { label: '自动关联', u: '' },
      ],
      { title: '选择 ' + path.basename(d.fileName) + ' 的入口' },
    )
    if (!pick) return
    if (pick.u === 'browse') {
      const selected = await v.window.showOpenDialog({
        canSelectMany: false,
        filters: { 'Shader / Compute / Ray Tracing': entryExtensions },
      })
      if (!selected) return
      if (!this.contains(selected[0])) {
        void v.window.showInformationMessage('请选择已打开的 Unity 工程中的入口文件')
        return
      }
      const manual = await v.workspace.openTextDocument(selected[0])
      this.manual.set(k, manual)
      this.open(manual)
      this.entries.set(k, { entry: manual.uri.toString() })
    } else {
      this.manual.delete(k)
      if (pick.u) this.entries.set(k, { entry: pick.u })
      else this.entries.delete(k)
    }
    this.contexts.delete(k)
    this.revision++
    this.display()
    this.syncSoon()
    this.refreshSoon()
  }

  private async search(d: Doc) {
    const editor = v.window.activeTextEditor
    if (editor?.document !== d) return
    const query = await v.window.showInputBox({
      title: '搜索工作区源码 · 排除 Library、Temp、版本库和依赖缓存',
      value: d.getText(d.getWordRangeAtPosition(editor.selection.active) ?? editor.selection),
    })
    if (!query?.trim() || !this.connection) return
    this.searchCancel?.cancel()
    const cancel = (this.searchCancel = new v.CancellationTokenSource())
    const pick = v.window.createQuickPick<v.QuickPickItem & { loc: v.Location }>()
    pick.title = '工作区源码 · 声明和未验证文本候选'
    pick.busy = true
    const sub = this.connection.onNotification('shaderlab/searchBatch', ({ items }: SearchBatch) => {
      if (!cancel.token.isCancellationRequested)
        pick.items = [
          ...pick.items,
          ...items.map((x) => ({
            label: x.name,
            description: x.containerName,
            detail:
              v.workspace.asRelativePath(v.Uri.parse(x.location.uri)) +
              ':' +
              (x.location.range.start.line + 1),
            loc: location(x.location),
          })),
        ]
    })
    pick.onDidAccept(() => {
      const x = pick.selectedItems[0]
      if (x) {
        void v.window.showTextDocument(x.loc.uri, { selection: x.loc.range })
        pick.hide()
      }
    })
    pick.onDidHide(() => {
      if (this.searchCancel === cancel) this.searchCancel = undefined
      cancel.cancel()
      sub.dispose()
      cancel.dispose()
      pick.dispose()
    })
    pick.show()
    try {
      await this.connection.sendRequest('shaderlab/search', { query }, cancel.token)
      pick.busy = false
    } catch {
      if (!cancel.token.isCancellationRequested) pick.hide()
    }
  }

  async dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.searchCancel?.cancel()
    for (const sub of this.subscriptions) sub.dispose()
    if (this.activeEditor) void v.commands.executeCommand('setContext', 'shaderlab.activeEditor', false)
    await this.stop()
    this.bars.dispose()
    this.dim.dispose()
    this.diagnostics.dispose()
    this.output.dispose()
  }

  debug() {
    return {
      releasedAt: this.releasedAt,
      tabClosedAt: this.tabClosedAt,
      closedAt: this.closedAt,
      pid: this.child?.pid,
      bars: this.bars.inspect(),
      panel: this.panel?.view,
      contexts: [...this.contexts.entries()],
      roots: this.roots.map((f) => f.uri.fsPath),
      activeEditor: this.activeEditor,
      states: [...this.states.values()],
      tabs: this.opened.size,
      shown: [...this.shown.values()],
    }
  }
}

export async function activate(context: v.ExtensionContext) {
  const projects = new UnityProjects((roots) => {
    void service?.dispose()
    service = roots.length ? new Service(context, roots) : undefined
  })
  context.subscriptions.push(projects)
  await projects.listen()
  if (context.extensionMode === v.ExtensionMode.Test) return { inspect: () => service?.debug() }
}

export async function deactivate() {
  await service?.dispose()
}
