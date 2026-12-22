/**
 * The editor chunk: CodeMirror behind two functions. DSH loads it on demand as a separate script,
 * so it shares neither React nor module state with the client; pass everything it needs.
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { unifiedMergeView } from '@codemirror/merge'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { EditorState, Text, type Extension } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { languageFor } from './languages.ts'

export interface Editor {
  readonly dom: HTMLElement
  text(): string
  /** Replace everything as one undoable edit. */
  replace(text: string): void
  /** `text` is what the Machine now holds; the document is dirty while it differs. */
  markSaved(text: string): void
  focus(): void
  destroy(): void
}

export interface Comparison {
  readonly dom: HTMLElement
  text(): string
  destroy(): void
}

export interface ComparisonLabels {
  readonly keep: string
  readonly revert: string
  readonly phrases: Readonly<Record<string, string>>
}

/**
 * `text` uses `\n`, except in a file with mixed line endings, where a line may end with `\r`.
 * CodeMirror would normally split there and lose it on save.
 */
const verbatimLines: Extension = [
  EditorState.lineSeparator.of('\n'),
  // Pasted text from Windows must not bring its `\r` along.
  EditorView.clipboardInputFilter.of(text => text.replaceAll(/\r\n?/gu, '\n')),
]
const toText = (text: string): Text => Text.of(text.split('\n'))

/** DSH's code colours, so a file looks the same here and in Chat, in light and dark. */
const colours = HighlightStyle.define([
  { tag: [tags.comment, tags.meta], color: 'var(--shiki-token-comment)' },
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword], color: 'var(--shiki-token-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--shiki-token-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.name)], color: 'var(--shiki-token-constant)' },
  { tag: [tags.function(tags.variableName), tags.definition(tags.variableName), tags.className, tags.standard(tags.name)], color: 'var(--shiki-token-function)' },
  { tag: [tags.propertyName, tags.special(tags.variableName), tags.attributeName, tags.definition(tags.propertyName)], color: 'var(--shiki-token-parameter)' },
  { tag: [tags.punctuation, tags.bracket], color: 'var(--shiki-token-punctuation)' },
  { tag: tags.invalid, color: 'var(--dsw-alias-state-error-primary)' },
])

const look = EditorView.theme({
  '&': { height: '100%', color: 'var(--dsw-alias-label-primary)', backgroundColor: 'transparent', fontSize: 'var(--slop-editor-size, calc(var(--dsh-code-font-size, 11px) + 1px))' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--ds-font-family-code)', lineHeight: '1.6', overscrollBehavior: 'contain' },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--dsw-alias-label-primary)' },
  '.cm-line': { padding: '0 12px 0 4px' },
  '.cm-cursor': { borderLeftColor: 'var(--dsw-alias-label-primary)' },
  '.cm-gutters': { backgroundColor: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-tertiary)', border: '0' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 12px', minWidth: '36px', fontVariantNumeric: 'tabular-nums' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--dsw-alias-interactive-bg-hover)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': { background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent)' },
  '.cm-selectionMatch, .cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 22%, transparent)', outline: 'none' },
  '.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 48%, transparent)' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--dsw-alias-interactive-bg-active)', outline: 'none' },
  '.cm-specialChar': { color: 'var(--dsw-alias-state-error-primary)' },
  '.cm-panels': { backgroundColor: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', fontFamily: 'var(--dsw-font-family)', fontSize: '13px' },
  '.cm-panels.cm-panels-bottom': { borderTop: '0.5px solid var(--dsw-alias-border-l3)' },
  '.cm-panel.cm-search': { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', padding: '8px 40px 8px 12px' },
  '.cm-panel.cm-search br': { flexBasis: '100%', content: '""' },
  '.cm-panel.cm-search label': { display: 'inline-flex', alignItems: 'center', gap: '4px', margin: '0', fontSize: '12px' },
  '.cm-textfield': { minWidth: '0', height: '28px', margin: '0', padding: '0 8px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: '8px', background: 'var(--dsw-alias-bg-base)', color: 'inherit', fontSize: 'inherit' },
  '.cm-button': { height: '28px', margin: '0', padding: '0 10px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: '8px', background: 'none', color: 'inherit', fontSize: '12px', cursor: 'pointer' },
  '.cm-button:hover': { backgroundColor: 'var(--dsw-alias-interactive-bg-hover)' },
  '.cm-panel.cm-search [name=close]': { top: '8px', right: '8px', width: '28px', height: '28px', padding: '0', borderRadius: '8px', color: 'inherit', cursor: 'pointer', fontSize: '18px' },
  ':is(.cm-textfield, .cm-button, .cm-panel.cm-search [name=close]):focus-visible': { outline: '2px solid var(--dsw-alias-state-business-primary)', outlineOffset: '1px' },
  '.cm-changedLine': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent) !important' },
  '.cm-changedText, .cm-insertedLine': { background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 24%, transparent) !important', textDecoration: 'none' },
  '.cm-deletedChunk': { padding: '0 12px 0 4px', backgroundColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)' },
  '.cm-deletedChunk .cm-deletedText': { background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent)' },
  '.cm-deletedLine, .cm-deletedLine del': { textDecoration: 'none' },
  '.cm-changeGutter': { width: '3px', paddingLeft: '0' },
  '.cm-changedLineGutter': { background: 'var(--dsw-alias-state-success-primary)' },
  '.cm-deletedLineGutter': { background: 'var(--dsw-alias-state-error-primary)' },
  '.cm-chunkButtons': { top: '2px', right: '8px', display: 'flex', gap: '4px' },
  '.cm-chunkButtons button': { height: '24px', padding: '0 8px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: '7px', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', font: '12px var(--dsw-font-family)', cursor: 'pointer' },
  '.cm-chunkButtons button:focus-visible': { outline: '2px solid var(--dsw-alias-state-business-primary)', outlineOffset: '1px' },
  '.cm-collapsedLines': { padding: '4px 12px', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'var(--dsw-font-family)', fontSize: '12px' },
  '@media (pointer: coarse)': {
    '.cm-textfield, .cm-button': { minHeight: '44px', fontSize: '16px' },
    '.cm-panel.cm-search [name=close]': { width: '44px', height: '44px' },
    // Buttons this large would cover the text.
    '.cm-deletedChunk .cm-chunkButtons': { position: 'static', padding: '4px 0' },
    '.cm-chunkButtons button': { height: '44px', fontSize: '14px' },
    '.cm-collapsedLines': { padding: '12px' },
  },
})

const common = (path: string, text: string): Extension => [
  verbatimLines, look, syntaxHighlighting(colours), languageFor(path, text),
  lineNumbers(), highlightSpecialChars(), drawSelection(), highlightSelectionMatches(), search(),
  keymap.of([...searchKeymap, ...defaultKeymap, ...historyKeymap]),
]
const editing: Extension = [history(), indentOnInput(), bracketMatching(), highlightActiveLine(), highlightActiveLineGutter()]
const readOnly: Extension = [EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.contentAttributes.of({ tabindex: '0' })]
const label = (path: string): Extension => EditorView.contentAttributes.of({ 'aria-label': path.slice(path.lastIndexOf('/') + 1) })

export function createEditor(options: {
  readonly text: string
  readonly path: string
  /** CodeMirror's own words, keyed by the English text. */
  readonly phrases: Readonly<Record<string, string>>
  readonly onDirty: (dirty: boolean) => void
  readonly onSave: () => void
}): Editor {
  let saved = toText(options.text)
  let dirty = false
  const check = (): void => {
    const next = !view.state.doc.eq(saved)
    if (next !== dirty) { dirty = next; options.onDirty(next) }
  }
  const view = new EditorView({
    state: EditorState.create({
      doc: saved,
      extensions: [
        keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { options.onSave(); return true } }]),
        common(options.path, options.text), editing, label(options.path),
        // Escape followed by Tab leaves the editor, as CodeMirror documents.
        keymap.of([indentWithTab]),
        EditorState.phrases.of(options.phrases),
        EditorView.updateListener.of(update => { if (update.docChanged) check() }),
      ],
    }),
  })
  return {
    dom: view.dom,
    text: () => view.state.doc.toString(),
    replace: text => {
      const doc = toText(text)
      if (!view.state.doc.eq(doc)) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc }, selection: { anchor: Math.min(view.state.selection.main.anchor, doc.length) } })
    },
    markSaved: text => { saved = toText(text); check() },
    focus: () => { view.focus() },
    destroy: () => { view.destroy() },
  }
}

/** One column that works at any width: removed lines sit above the lines that replace them. */
export function createComparison(options: {
  readonly original: string
  readonly text: string
  readonly path: string
  readonly editable: boolean
  readonly labels: ComparisonLabels
}): Comparison {
  const { labels } = options
  const view = new EditorView({
    state: EditorState.create({
      doc: toText(options.text),
      extensions: [
        common(options.path, options.text), options.editable ? editing : readOnly, label(options.path),
        EditorState.phrases.of(labels.phrases),
        unifiedMergeView({
          original: toText(options.original),
          collapseUnchanged: { margin: 3, minSize: 6 },
          // Very different large files fall back to a coarser comparison instead of blocking the page.
          diffConfig: { scanLimit: 1000, timeout: 1000 },
          allowInlineDiffs: false,
          mergeControls: options.editable && ((type, action) => {
            const button = document.createElement('button')
            button.type = 'button'
            button.textContent = type === 'accept' ? labels.keep : labels.revert
            button.addEventListener('click', action)
            return button
          }),
        }),
      ],
    }),
  })
  return { dom: view.dom, text: () => view.state.doc.toString(), destroy: () => { view.destroy() } }
}

export type EditorModule = { readonly createEditor: typeof createEditor; readonly createComparison: typeof createComparison }
