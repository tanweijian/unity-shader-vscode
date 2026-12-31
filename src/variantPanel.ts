import * as v from 'vscode'
import { randomBytes } from 'node:crypto'
import { Status } from './protocol'
import { stageLabel, Variant } from './variants'

type Action = 'entry' | 'defines' | 'builtins' | 'stage' | 'keyword' | 'reset'
type Selection = { action: Action; group?: string[]; value?: string }

export class VariantPanel {
  source?: v.TextDocument
  private model?: { header: boolean; defines: number; groups: string[][]; target: number }
  private target = 0
  status?: Status
  entry?: v.TextDocument
  constructor(
    root: v.Uri,
    readonly view: v.WebviewView,
    select: (change: Selection) => void,
  ) {
    const media = v.Uri.joinPath(root, 'media')
    const web = view.webview
    web.options = { enableScripts: true, localResourceRoots: [media] }
    web.onDidReceiveMessage((msg) => {
      if (msg?.action === 'ready') {
        void web.postMessage(this.model ?? { inactive: true })
        return
      }
      if (!this.status?.variant || msg?.target !== this.target) return
      const { action, value } = msg
      if (action === 'keyword') {
        const group = this.status.groups?.[msg.index]
        if (Array.isArray(group) && group.includes(value)) select({ action, group, value })
      } else if (action === 'stage') {
        if (value === '' || this.status.variant.stages.includes(value)) select({ action, value })
      } else if (['defines', 'builtins', 'entry', 'reset'].includes(action)) select({ action })
    })
    const resource = (file: string) => web.asWebviewUri(v.Uri.joinPath(media, file))
    const nonce = randomBytes(16).toString('hex')
    web.html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
  <link rel="stylesheet" href="${resource('variants.css')}">
</head>
<body>
  <header>
    <div class="line"><strong id="file"></strong><button id="entry" hidden>切换入口</button></div>
    <div id="stage" class="options" role="radiogroup" aria-label="Shader Stage"></div>
    <div class="line"><input type="search" placeholder="搜索关键字" aria-label="搜索关键字" id="filter">
      <button id="reset" title="恢复当前阶段各组的默认值">重置</button></div>
    <div class="line"><strong>Shader Keywords</strong><span id="count"></span></div>
  </header>
  <main id="groups"></main>
  <p id="empty">正在读取关键字组…</p>
  <footer>
    <button id="defines">自定义宏</button>
    <button id="builtins">查看内置宏</button>
  </footer>
  <script nonce="${nonce}" src="${resource('variants.js')}"></script>
</body>
</html>`
  }

  clear() {
    if (!this.model) return
    this.source = this.entry = this.status = this.model = undefined
    void this.view.webview.postMessage({ inactive: true })
  }

  update(source: v.TextDocument, entry: v.TextDocument, header: boolean, config: Variant, s?: Status) {
    if (this.source !== source || this.entry !== entry) {
      this.source = source
      this.entry = entry
      this.target++
      this.status = undefined
    }
    if (this.status && (!s || s.state === 'analyzing')) return
    if (
      this.model?.target === this.target &&
      this.status === s &&
      this.model.defines === config.defines.length &&
      this.model.header === header
    )
      return
    const name = v.workspace.asRelativePath(entry.uri)
    if (JSON.stringify(this.status?.groups) !== JSON.stringify(s?.groups)) this.target++
    this.status = s
    const model = {
      target: this.target,
      name,
      header,
      state: s?.state,
      stages: ['', ...(s?.variant?.stages ?? [])].map((value) => ({ value, label: stageLabel(value) })),
      stage: s?.variant?.stage ?? config.stage,
      groups: s?.groups ?? [],
      keywords: s?.variant?.keywords ?? config.keywords,
      defines: config.defines.length,
    }
    this.model = model
    void this.view.webview.postMessage(model)
  }
}
