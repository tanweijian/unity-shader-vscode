import * as v from 'vscode'
import { key, range, location, Query, SymbolNode } from './protocol'

function symbol(node: SymbolNode): v.DocumentSymbol {
  const result = new v.DocumentSymbol(
    node.name,
    '',
    node.kind - 1,
    range(node.range),
    range(node.selectionRange),
  )
  result.children = node.children.map(symbol)
  return result
}

export function registerProviders(
  selector: v.DocumentSelector,
  query: Query,
  onDefinition: (
    doc: v.TextDocument,
    position: v.Position,
    uri: string,
    token: v.CancellationToken,
  ) => Promise<void>,
) {
  return v.Disposable.from(
    v.languages.registerDefinitionProvider(selector, {
      provideDefinition: async (d, p, t) => {
        const results = await query('textDocument/definition', d, p, t)
        if (!results) return
        if (results.length === 1) await onDefinition(d, p, results[0].uri, t)
        return results.map(location)
      },
    }),
    v.languages.registerHoverProvider(selector, {
      provideHover: async (d, p, t) => {
        const h = await query('textDocument/hover', d, p, t)
        if (h) return new v.Hover(new v.MarkdownString(h.contents.value), range(h.range))
      },
    }),
    v.languages.registerCompletionItemProvider(
      selector,
      {
        provideCompletionItems: async (d, p, t) => {
          const items = await query('textDocument/completion', d, p, t)
          return items?.map((x) => {
            const item = new v.CompletionItem(x.label, x.kind - 1)
            item.detail = x.detail
            item.sortText = x.sortText
            return item
          })
        },
      },
      '.',
      '"',
      '/',
      '#',
    ),
    v.languages.registerSignatureHelpProvider(
      selector,
      {
        provideSignatureHelp: async (d, p, t) => {
          const result = await query('textDocument/signatureHelp', d, p, t)
          if (!result) return
          const help = new v.SignatureHelp()
          help.activeParameter = result.activeParameter
          help.activeSignature = result.activeSignature
          help.signatures = result.signatures.map((s) => {
            const a = new v.SignatureInformation(s.label)
            a.parameters = s.parameters.map((x) => new v.ParameterInformation(x.label))
            return a
          })
          return help
        },
      },
      '(',
      ',',
    ),
    v.languages.registerReferenceProvider(selector, {
      provideReferences: async (d, p, context, t) =>
        (await query('textDocument/references', d, p, t, { context }))?.map(location),
    }),
    v.languages.registerDocumentHighlightProvider(selector, {
      provideDocumentHighlights: async (d, p, t) =>
        (await query('textDocument/documentHighlight', d, p, t))?.map(
          (x) => new v.DocumentHighlight(range(x.range), x.kind - 1),
        ),
    }),
    v.languages.registerFoldingRangeProvider(selector, {
      provideFoldingRanges: async (d, _, t) =>
        (await query('textDocument/foldingRange', d, undefined, t))?.map(
          (x) => new v.FoldingRange(x.startLine, x.endLine),
        ),
    }),
    v.languages.registerDocumentSymbolProvider(selector, {
      provideDocumentSymbols: async (d, t) =>
        (await query('textDocument/documentSymbol', d, undefined, t))?.map(symbol),
    }),
    v.languages.registerRenameProvider(selector, {
      prepareRename: async (d, p, t) => {
        const result = await query('textDocument/prepareRename', d, p, t)
        if (result) return { range: range(result.range), placeholder: result.placeholder }
      },
      provideRenameEdits: async (d, p, newName, t) => {
        const result = await query('textDocument/rename', d, p, t, { newName })
        if (!result) return
        const edit = new v.WorkspaceEdit()
        for (const change of result.documentChanges) {
          if (change.textDocument.version !== d.version || key(change.textDocument.uri) !== key(d.uri))
            throw new Error('文档版本已改变')
          for (const e of change.edits) edit.replace(d.uri, range(e.range), e.newText)
        }
        return edit
      },
    }),
  )
}
