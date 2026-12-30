import { EditorState, RangeSetBuilder } from '@codemirror/state';
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  highlightSpecialChars, drawSelection, dropCursor, placeholder as placeholderExt, Decoration, ViewPlugin,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from '@codemirror/commands';
import { syntaxHighlighting, syntaxTree, HighlightStyle, bracketMatching, indentUnit } from '@codemirror/language';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { sql, StandardSQL } from '@codemirror/lang-sql';
import { tags as t } from '@lezer/highlight';
import { formatSql } from './sql-format.mjs';

const highlight = HighlightStyle.define([
  { tag: t.keyword, color: 'var(--syn-keyword)' },
  { tag: [t.typeName], color: 'var(--syn-type)' },
  { tag: [t.standard(t.name)], color: 'var(--syn-func)' },
  { tag: [t.string], color: 'var(--syn-string)' },
  { tag: [t.special(t.string)], color: 'var(--syn-ident)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--syn-number)' },
  { tag: [t.lineComment, t.blockComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [t.operator], color: 'var(--syn-operator)' },
]);

const bindMark = Decoration.mark({ class: 'cm-bind' });
function findBinds(view) {
  const builder = new RangeSetBuilder();
  const { state } = view;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from, to,
      enter: (node) => {
        if (node.name !== 'Punctuation' || state.sliceDoc(node.from, node.to) !== ':') return;
        if (state.sliceDoc(node.from - 1, node.from) === ':') return;
        const m = /^(?:[A-Za-z_][A-Za-z0-9_]*|\d+)/.exec(state.sliceDoc(node.to, node.to + 128));
        if (m) builder.add(node.from, node.to + m[0].length, bindMark);
      },
    });
  }
  return builder.finish();
}
const bindVariables = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = findBinds(view); }
  update(u) { if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = findBinds(u.view); }
}, { decorations: (v) => v.decorations });

const theme = EditorView.theme({
  '.cm-bind': { color: 'var(--syn-bind)', fontWeight: '600' },
  '&': { height: '100%', backgroundColor: 'var(--bg)', color: 'var(--fg)', fontSize: '13px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6', overflow: 'auto' },
  '.cm-content': { padding: '10px 0', caretColor: 'var(--fg-strong)' },
  '.cm-line': { padding: '0 14px 0 8px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--fg-strong)' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--fg-faint)', border: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 4px 0 10px', minWidth: '28px' },
  '.cm-activeLine': { backgroundColor: 'var(--syn-active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--fg-muted)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    { backgroundColor: 'var(--syn-selection)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--syn-match)' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--syn-match)', outline: '1px solid var(--border-strong)' },
  '&.cm-focused .cm-nonmatchingBracket': { color: 'var(--err)' },
  '.cm-placeholder': { color: 'var(--fg-faint)' },
  '.cm-panels': { backgroundColor: 'var(--bg-elevated)', color: 'var(--fg)', borderColor: 'var(--border)' },
  '.cm-searchMatch': { backgroundColor: 'var(--syn-match)', outline: '1px solid var(--warn)' },
});

const phrases = EditorState.phrases.of({
  Find: '尋找', Replace: '取代', next: '下一個', previous: '上一個', all: '全部',
  'match case': '大小寫須相符', 'by word': '全字相符', regexp: '規則運算式',
  replace: '取代', 'replace all': '全部取代', close: '關閉',
  'current match': '目前相符項目', 'Go to line': '跳到第幾行', go: '前往',
});

const tabKeys = [
  { key: 'Tab', run: (view) => { if (!view.state.selection.main.empty) return indentMore(view); view.dispatch(view.state.replaceSelection('  '), { scrollIntoView: true, userEvent: 'input' }); return true; } },
  { key: 'Shift-Tab', run: indentLess },
];

export function create(parent, options = {}) {
  const listeners = new Map();
  const fire = (type, e) => { for (const fn of listeners.get(type) || []) fn(e); };
  const extensions = () => [
    keymap.of(Object.entries(options.keys || {}).map(([key, fn]) => ({ key, run: () => { fn(); return true; }, preventDefault: true }))),
    lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), drawSelection(), dropCursor(),
    bracketMatching(), highlightActiveLine(), highlightSelectionMatches(), EditorView.lineWrapping,
    indentUnit.of('  '), EditorState.tabSize.of(2),
    sql({ dialect: StandardSQL }), syntaxHighlighting(highlight), bindVariables, theme, phrases,
    options.placeholder ? placeholderExt(options.placeholder) : [],
    keymap.of([...tabKeys, ...searchKeymap, ...historyKeymap, ...defaultKeymap]),
    EditorView.contentAttributes.of({ spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
    EditorView.updateListener.of((u) => { if (u.docChanged) fire('input', new Event('input')); }),
  ];
  const view = new EditorView({ parent, state: EditorState.create({ doc: options.doc || '', extensions: extensions() }) });
  const clamp = (n) => Math.max(0, Math.min(Number(n) || 0, view.state.doc.length));
  return {
    view,
    get value() { return view.state.doc.toString(); },
    set value(text) { view.setState(EditorState.create({ doc: String(text ?? ''), extensions: extensions() })); },
    get selectionStart() { return view.state.selection.main.from; },
    get selectionEnd() { return view.state.selection.main.to; },
    setSelectionRange(start, end) { view.dispatch({ selection: { anchor: clamp(start), head: clamp(end) }, scrollIntoView: true }); },
    setRangeText(text, start, end, selectMode) {
      const from = clamp(start ?? this.selectionStart);
      const to = clamp(end ?? this.selectionEnd);
      const insert = String(text);
      view.dispatch({ changes: { from, to, insert }, selection: selectMode === 'end' ? { anchor: from + insert.length } : undefined, scrollIntoView: true, userEvent: 'input' });
    },
    focus() { view.focus(); },
    format() {
      const { from, to, head } = view.state.selection.main;
      const selection = from !== to;
      const start = selection ? from : 0;
      const end = selection ? to : view.state.doc.length;
      const original = view.state.sliceDoc(start, end);
      const r = formatSql(original);
      const changed = r.text !== original;
      if (changed) view.dispatch({ changes: { from: start, to: end, insert: r.text }, selection: selection ? { anchor: start, head: start + r.text.length } : { anchor: Math.min(head, r.text.length) }, scrollIntoView: true, userEvent: 'input.format' });
      return { ...r, changed, selection };
    },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(e) { fire(e.type, e); return true; },
  };
}
