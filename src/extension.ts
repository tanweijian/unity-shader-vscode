import * as v from 'vscode'
import * as rpc from 'vscode-jsonrpc/node'
import { spawn, ChildProcess } from 'node:child_process'
import * as path from 'node:path'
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
const session = { api: 'VULKAN', defines: [] as string[], choices: new Map<string, string[]>() }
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
  private readonly bar = v.window.createStatusBarItem(v.StatusBarAlignment.Right, 80)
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
    this.bar.name = this.displayName
    this.bar.command = 'unityshader.status'
    add(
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
    for (const id of ['api', 'keywords', 'entry', 'defines', 'restart', 'status', 'search'])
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
    this.entries.set(key(destination), {
      entry: ctx.entry,
      site: site && { ...site, uri: d.uri.toString() },
    })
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
    this.opened.set(k, d)
    this.connection.sendNotification('textDocument/didOpen', {
      sequence: ++this.sequence,
      textDocument: { ...target(d), languageId: d.languageId, text: d.getText() },
      keywords: session.choices.get(this.choiceKey(d)) ?? [],
    })
  }

  private choiceKey(d: Doc) {
    return (v.workspace.getWorkspaceFolder(d.uri)?.uri.toString() ?? '') + '|' + key(d.uri)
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
    const entries: Record<string, string[]> = {}
    for (const d of this.opened.values())
      entries[d.uri.toString()] = session.choices.get(this.choiceKey(d)) ?? []
    this.connection?.sendNotification('shaderlab/configure', {
      sequence: ++this.sequence,
      api: session.api,
      defines: session.defines,
      entries,
    })
  }

  async stop() {
    clearTimeout(this.refreshTimer)
    const c = this.connection,
      child = this.child
    if (!c || !child) return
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
    this.bar.hide()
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
      if (rev === this.revision && !d.isClosed && version === d.version && !t?.isCancellationRequested)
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
    const active = !!d && this.supported(d)
    if (this.activeEditor !== active) {
      this.activeEditor = active
      void v.commands.executeCommand('setContext', 'shaderlab.activeEditor', active)
    }
    if (!d || !active) {
      this.bar.hide()
      return
    }
    const k = key(d.uri),
      s = this.states.get(key(this.contexts.get(k)?.entry ?? d.uri))
    const state =
      !s || s.state === 'analyzing'
        ? '$(sync~spin) 分析中'
        : s.state === 'ready'
          ? '$(check) 可用'
          : s.state === 'partial'
            ? '$(info) 部分可用'
            : '$(error) 分析失败'
    this.bar.text = this.displayName + ' · ' + session.api + ' · ' + state
    this.bar.tooltip = [
      s?.uri && v.Uri.parse(s.uri).fsPath,
      s?.units && s.units + ' 个分析单元，' + s.files + ' 个文件',
      s?.platformLimited && '平台专属宏未指定，按未定义处理',
      s?.issues && s.issues + ' 条阶段诊断',
      '点击切换分析选项',
    ]
      .filter(Boolean)
      .join('\n')
    this.bar.show()
  }

  private async command(id: string) {
    const d = v.window.activeTextEditor?.document
    if (id === 'restart') {
      await this.stop()
      await this.sync()
      return
    }
    if (!d || !this.supported(d)) {
      void v.window.showInformationMessage('请先打开 ShaderLab 或 HLSL 文件')
      return
    }
    await this.ensure()
    this.open(d)
    if (id === 'status') {
      const options = [
        ['api', 'Graphics API · ' + session.api],
        ['keywords', '入口关键字'],
        ['defines', '会话宏'],
        ['entry', '切换头文件入口'],
        ['search', '工程符号搜索'],
        ['restart', '重启服务'],
      ]
      const pick = await v.window.showQuickPick(
        options.map(([command, label]) => ({ label, command })),
        { title: this.bar.text },
      )
      if (pick) await this.command(pick.command)
    } else if (id === 'api') {
      const api = await v.window.showQuickPick(
        ['VULKAN', 'D3D11', 'METAL', 'GLCORE', 'GLES3', 'GLES', 'PS5', 'XBOXONE', 'SWITCH'],
        { title: 'Graphics API · 当前窗口' },
      )
      if (api && api !== session.api) {
        session.api = api
        this.configure()
      }
    } else if (id === 'defines') {
      const s = await v.window.showInputBox({
        title: '会话宏 · 当前窗口',
        value: session.defines.join(', '),
        prompt: '用逗号分隔，例如 UNITY_ANDROID, MY_VALUE=2',
        validateInput: (s) =>
          s.split(',').every((t) => !t.trim() || /^[a-z_]\w*(=.+)?$/i.test(t.trim()))
            ? undefined
            : '使用 NAME 或 NAME=value',
      })
      if (s !== undefined) {
        session.defines = s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
        this.configure()
      }
    } else if (id === 'keywords') await this.selectKeywords(d)
    else if (id === 'entry') await this.selectEntry(d)
    else if (id === 'search') await this.search(d)
  }

  private async selectKeywords(d: Doc) {
    const ctx = await this.query('shaderlab/context', d)
    if (!ctx) return
    const doc = this.opened.get(key(ctx.entry))
    const groups = this.states.get(key(ctx.entry))?.groups
    if (!doc || !groups?.length) {
      void v.window.showInformationMessage('当前入口没有可选关键字组')
      return
    }
    const current = session.choices.get(this.choiceKey(doc)) ?? []
    const group = await v.window.showQuickPick(
      groups.map((g) => ({
        label: g.find((x) => current.includes(x)) ?? (g.includes('_') ? '关闭' : g[0]),
        description: g.join(' / '),
        g,
      })),
      { title: path.basename(doc.fileName) + ' · 关键字组', matchOnDescription: true },
    )
    if (!group) return
    const choice = await v.window.showQuickPick(
      group.g.map((x) => ({ label: x === '_' ? '关闭' : x, x })),
      { title: group.description },
    )
    if (!choice) return
    const next = current.filter((x) => !group.g.includes(x))
    if (choice.x !== '_') next.push(choice.x)
    session.choices.set(this.choiceKey(doc), next)
    this.configure()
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
    this.revision++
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
    this.bar.dispose()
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
      api: session.api,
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
