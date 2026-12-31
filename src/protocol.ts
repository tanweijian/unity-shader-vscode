import * as v from 'vscode'

type Position = { line: number; character: number }
type Range = { start: Position; end: Position }
type Location = { uri: string; range: Range }
type Label = { label: string }

export type Site = Location & { offset: number }
export type Context = { entry: string; sites: Site[]; inactive: [number, number][] }
export type VariantInfo = {
  platform: string
  api: string
  apis: Record<string, string[]>
  stages: string[]
  stage: string
  keywords: string[]
  common: string[]
  scoped: { label: string; defines: string[] }[]
}
export type Status = {
  variant?: VariantInfo
  uri: string
  version?: number
  state: 'analyzing' | 'ready' | 'partial' | 'failed' | 'closed'
  units?: number
  files?: number
  groups?: string[][]
  platformLimited?: boolean
  issues?: number
  reason?: string
  dependencies?: string[]
}
export type Diagnostics = {
  sequence: number
  uri: string
  version: number | null
  diagnostics: { range: Range; message: string; severity: number }[]
}
export type SearchBatch = {
  items: { name: string; containerName: string; location: Location }[]
}

export type SymbolNode = {
  name: string
  kind: number
  range: Range
  selectionRange: Range
  children: SymbolNode[]
}

export type Responses = {
  'shaderlab/context': Context
  'shaderlab/entries': string[]
  'textDocument/definition': Location[]
  'textDocument/references': Location[]
  'textDocument/hover': { contents: { value: string }; range: Range }
  'textDocument/completion': (Label & { kind: number; detail?: string; sortText?: string })[]
  'textDocument/signatureHelp': {
    activeParameter: number
    activeSignature: number
    signatures: (Label & { parameters: Label[] })[]
  }
  'textDocument/documentHighlight': { range: Range; kind: number }[]
  'textDocument/foldingRange': { startLine: number; endLine: number }[]
  'textDocument/documentSymbol': SymbolNode[]
  'textDocument/prepareRename': { range: Range; placeholder: string }
  'textDocument/rename': {
    documentChanges: {
      textDocument: { uri: string; version: number }
      edits: { range: Range; newText: string }[]
    }[]
  }
}

export type Query = <M extends keyof Responses>(
  method: M,
  document: v.TextDocument,
  position?: v.Position,
  token?: v.CancellationToken,
  extra?: object,
) => Promise<Responses[M] | undefined>

export const key = (u: v.Uri | string) => {
  const p = typeof u === 'string' ? v.Uri.parse(u) : u
  return process.platform === 'win32' ? p.fsPath.toLowerCase() : p.fsPath
}

const position = (p: Position) => new v.Position(p.line, p.character)
export const range = (r: Range) => new v.Range(position(r.start), position(r.end))
export const location = (l: Location) => new v.Location(v.Uri.parse(l.uri), range(l.range))
