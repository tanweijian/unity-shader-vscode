import * as v from 'vscode'
import { Status } from './protocol'

export type Variant = {
  platform: string
  api: string
  stage: string
  keywords: string[]
  defines: string[]
}
const platforms: Record<string, [string, ...string[]]> = {
  ANDROID: ['Android', 'VULKAN', 'GLES3', 'GLES'],
  WINDOWS: ['Windows', 'D3D11', 'D3D12', 'VULKAN', 'GLCORE'],
  OSX: ['macOS', 'METAL', 'GLCORE'],
  LINUX: ['Linux', 'VULKAN', 'GLCORE'],
  IOS: ['iOS', 'METAL', 'GLES3'],
  TVOS: ['tvOS', 'METAL'],
  VISIONOS: ['visionOS', 'METAL'],
  WEBGL: ['WebGL', 'GLES3', 'GLES'],
  UWP: ['Universal Windows Platform', 'D3D11', 'D3D12'],
  PS4: ['PlayStation 4', 'PS4'],
  PS5: ['PlayStation 5', 'PS5'],
  XBOXONE: ['Xbox One', 'XBOXONE'],
  SWITCH: ['Nintendo Switch', 'SWITCH'],
}
const apis: Record<string, string> = {
  VULKAN: 'Vulkan',
  D3D11: 'Direct3D 11',
  D3D12: 'Direct3D 12',
  METAL: 'Metal',
  GLCORE: 'OpenGL Core',
  GLES3: 'OpenGL ES 3',
  GLES: 'OpenGL ES 2',
  PS4: 'PlayStation 4',
  PS5: 'PlayStation 5',
  XBOXONE: 'Xbox One',
  SWITCH: 'Nintendo Switch',
}
export const stageLabel = (stage: string) =>
  stage === 'raytracing' ? 'Ray Tracing' : stage ? stage[0].toUpperCase() + stage.slice(1) : 'All Stages'
const commandIds = ['platform', 'api', 'variants', 'status']
const titles = ['Build Target', 'Graphics API', 'Variants', '分析详情']

function details(s?: Status) {
  const state =
    !s || s.state === 'analyzing'
      ? '分析中'
      : s.state === 'partial'
        ? '部分可用'
        : s.state === 'failed'
          ? '分析失败'
          : '分析完成'
  return [
    state,
    s && v.Uri.parse(s.uri).fsPath,
    s?.units && s.units + ' 个分析单元，' + s.files + ' 个文件',
    s?.platformLimited && '目标平台未指定，平台宏按未定义处理',
    s?.issues && s.issues + ' 条阶段诊断',
    s?.reason,
    s?.state === 'failed' && '语言服务未能完成分析，请查看输出或重启服务',
  ]
    .filter(Boolean)
    .join('\n')
}

export class VariantBars {
  private bars = commandIds.map((id, i) => {
    const bar = v.window.createStatusBarItem('unityshader.' + id, v.StatusBarAlignment.Right, 83 - i)
    bar.name = titles[i]
    bar.command = 'unityshader.' + id
    return bar
  })
  private visible = 0
  hide() {
    this.visible = 0
    for (const bar of this.bars) bar.hide()
  }
  dispose() {
    for (const bar of this.bars) bar.dispose()
  }
  inspect() {
    return this.bars
      .slice(0, this.visible)
      .map(({ text, tooltip, command }) => ({ text, tooltip, command }))
  }

  show(config: Variant, s?: Status) {
    const info = s?.variant
    const defs = info?.common ?? []
    const [platform, api, variants, status] = this.bars
    const selectedPlatform = info?.platform ?? config.platform
    const selectedApi = info?.api ?? config.api
    platform.text = platforms[selectedPlatform]?.[0] ?? 'Build Target'
    const isPlatform = (d: string) =>
      d.startsWith('UNITY_PLATFORM_') || /^SHADER_API_(MOBILE|DESKTOP)$/.test(d)
    platform.tooltip = [platform.text, ...defs.filter(isPlatform)].join('\n')
    api.text = apis[selectedApi] ?? apis.D3D11
    api.tooltip = [api.text, ...defs.filter((d) => d.startsWith('SHADER_API_') && !isPlatform(d))].join(
      '\n',
    )
    const stage = info?.stage ?? config.stage
    variants.text = stage ? 'Variants (' + stageLabel(stage) + ')' : 'Variants'
    const keywords = info?.keywords ?? config.keywords
    variants.tooltip = ['Shader Keywords', ...(keywords.length ? keywords : ['未启用关键字'])].join('\n')
    this.visible = s?.state === 'ready' ? 3 : 4
    status.text =
      s?.state === 'partial' ? '$(warning)' : s?.state === 'failed' ? '$(error)' : '$(sync~spin)'
    status.tooltip = details(s)
    this.bars.forEach((bar, i) => (i < this.visible ? bar.show() : bar.hide()))
  }
}

export async function showDetails(s?: Status) {
  const action = await v.window.showInformationMessage(
    details(s),
    { modal: true },
    '查看问题',
    '重启服务',
  )
  if (action === '查看问题') await v.commands.executeCommand('workbench.actions.view.problems')
  if (action === '重启服务') await v.commands.executeCommand('unityshader.restart')
}

async function pick(title: string, items: Record<string, string>, current: string) {
  return (
    await v.window.showQuickPick(
      Object.entries(items).map(([id, label]) => ({
        id,
        label,
        description: id === current ? '当前选择' : undefined,
      })),
      { title },
    )
  )?.id
}

export async function editVariant(
  id: string,
  config: Variant,
  s: Status | undefined,
): Promise<Variant | undefined> {
  const info = s?.variant
  const currentApi = info?.api ?? config.api
  if (id === 'platform') {
    const platformItems: Record<string, string> = {
      AUTO: '跟随 Unity 当前平台',
      ...Object.fromEntries(Object.entries(platforms).map(([k, [label]]) => [k, label])),
    }
    const platform = await pick('Build Target', platformItems, config.platform || 'AUTO')
    if (!platform) return
    if (platform === 'AUTO') return { ...config, platform: '', api: '' }
    const allowed = platforms[platform].slice(1)
    // Keep project defaults automatic so a settings change can update the API.
    const hasDefault = info?.apis[platform]?.some((a) => allowed.includes(a))
    const api = !hasDefault && allowed.includes(config.api) ? config.api : ''
    return { ...config, platform, api }
  } else if (id === 'api') {
    const api = await pick('Graphics API', apis, currentApi)
    if (api) return { ...config, api }
  } else if (id === 'stage') {
    const stages = ['', ...(info?.stages ?? [])]
    const stage = await pick(
      'Shader Stage',
      Object.fromEntries(stages.map((k) => [k, stageLabel(k)])),
      info?.stage ?? config.stage,
    )
    if (stage !== undefined) return { ...config, stage }
  } else if (id === 'builtins' && info) {
    const items: v.QuickPickItem[] = []
    for (const { label, defines } of [
      {
        label:
          info.stage || info.stages.length === 1 ? stageLabel(info.stage || info.stages[0]) : 'Common',
        defines: info.common,
      },
      ...info.scoped,
    ]) {
      if (!defines.length) continue
      items.push({ kind: v.QuickPickItemKind.Separator, label }, ...defines.map((d) => ({ label: d })))
    }
    await v.window.showQuickPick(items, {
      title: 'View Built-in Defines',
      placeHolder: '搜索当前生效的内置宏',
    })
  } else if (id === 'defines') {
    const text = await v.window.showInputBox({
      title: 'Custom Defines',
      value: config.defines.join(', '),
      prompt: '用逗号分隔，例如 DEBUG, QUALITY=2。清空可移除全部自定义宏',
      validateInput: (s) => {
        const names = new Set<string>()
        for (const part of s.split(',')) {
          const value = part.trim()
          if (!value) continue
          if (!/^[a-z_]\w*(=.+)?$/i.test(value)) return '使用 NAME 或 NAME=value'
          const name = value.split('=')[0]
          if (name.startsWith('SHADER_STAGE_')) return '请通过 Shader Stage 切换阶段'
          if (names.has(name)) return '宏重复定义 ' + name
          names.add(name)
        }
      },
    })
    if (text !== undefined)
      return {
        ...config,
        defines: text
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      }
  }
}
