import { useEffect, useRef } from "react";
import { EditorState, Compartment } from "@codemirror/state";
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection,
  rectangularSelection, placeholder as cmPlaceholder, showTooltip, type Tooltip,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment } from "@codemirror/commands";
import { keywordCompletionSource, SQLDialect } from "@codemirror/lang-sql";
import { LanguageSupport, syntaxHighlighting, defaultHighlightStyle, bracketMatching, indentOnInput, HighlightStyle } from "@codemirror/language";
import {
  closeBrackets, closeBracketsKeymap, completionKeymap, snippetCompletion, type Completion as CmCompletion,
  type CompletionContext, type CompletionResult,
} from "@codemirror/autocomplete";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { formatScript } from "./sqlFormat";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { tags } from "@lezer/highlight";
import { showMinimap } from "@replit/codemirror-minimap";
import { getPrefs, usePrefs } from "../prefs";
import { N_, t } from "../i18n";
import { completionWithPicks, pickable } from "./multiPick";
import { completeSql, signatureAt, type CompletionData, type Routines } from "./sqlContext";

/** Configurable editor actions and their default key bindings (CodeMirror key syntax). */
export const EDITOR_ACTIONS: Array<{ id: string; label: string; keys: string[] }> = [
  { id: "execute", label: N_("Execute"), keys: ["Mod-Enter", "F5"] },
  { id: "execute_fetch_all", label: N_("Execute + Fetch all"), keys: ["Shift-Mod-Enter", "Shift-F5"] },
  { id: "explain", label: N_("Explain plan"), keys: ["F7"] },
  { id: "format", label: N_("Format SQL"), keys: ["Shift-Alt-f"] },
  { id: "comment", label: N_("Toggle comment"), keys: ["Mod-/"] },
];

/** Key specs for an action, from preferences (comma separated) or the defaults. */
export function actionKeys(id: string): string[] {
  const custom = getPrefs().keys[id];
  if (custom && custom.trim()) return custom.split(",").map((k) => k.trim()).filter(Boolean);
  return EDITOR_ACTIONS.find((a) => a.id === id)?.keys ?? [];
}

const minimapExt = showMinimap.compute(["doc"], () => ({
  create: () => ({ dom: document.createElement("div") }),
  displayText: "blocks" as const,
  showOverlay: "always" as const,
}));

const FB_KEYWORDS =
  "absolute action active add admin after all alter always and any as asc ascending at auto autonomous avg " +
  "backup before begin between bin_and bin_or bin_xor bit_length block body both break by caller cascade case cast " +
  "char_length character_length check close coalesce collate collation column comment commit committed computed " +
  "conditional connect constraint containing continue count create cross cstring current current_connection " +
  "current_date current_role current_time current_timestamp current_transaction current_user cursor database " +
  "datediff dateadd day ddl deallocate debug declare default delete deleting descending desc deterministic " +
  "disconnect distinct do domain drop else end engine entry_point escape exception execute exists exit external " +
  "extract fetch filter first first_value for foreign free_it from full function gdscode generated generator " +
  "gen_id global grant granted group having hour identity if iif ignore in inactive increment index inner " +
  "input_type insensitive insert inserting into is isolation join key lag last last_value lateral lead leading " +
  "leave left length level like limbo list local lock long lower manual matched matching max maximum_segment " +
  "merge message min minute module_name month names national natural next no not nullif null nulls numeric " +
  "octet_length of offset on only open option or order outer output_type over overflow overlay package " +
  "pad parameter partition password percent_rank plan position post_event preserve primary privileges " +
  "procedure protected rank rdb$db_key read record_version recreate recursive references release replace " +
  "restart restrict retain return returning returns returning_values revoke right role rollback row_count " +
  "row_number rows savepoint scalar_array schema second segment select sensitive sequence set shadow shared " +
  "similar singular size skip snapshot some sort source sqlcode sqlstate stability start starting starts " +
  "statement statistics sub_type substring suspend table temporary then ties to trailing transaction trigger " +
  "trim true false type uncommitted union unique unknown update updating upper user using value values variable " +
  "varying view wait week when where while with without work write year sql security definer invoker skip locked";
const FB_TYPES =
  "bigint blob boolean char character date decfloat decimal double precision float int int128 integer nchar " +
  "numeric real smallint time timestamp varchar binary varbinary zone";

export const firebirdDialect = SQLDialect.define({
  keywords: FB_KEYWORDS,
  types: FB_TYPES,
  builtin: "rdb$get_context rdb$set_context abs ceil floor round trunc mod power sqrt exp ln log lpad rpad " +
    "replace reverse position char_to_uuid uuid_to_char gen_uuid hash crypt_hash list " +
    "first_day last_day blob_append",
  operatorChars: "*+-%<>!=&|^~/:",
  specialVar: ":",
  identifierQuotes: '"',
  hashComments: false,
  doubleDollarQuotedStrings: false,
});

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--accent)", fontWeight: "600" },
  { tag: tags.typeName, color: "#0e7490" },
  { tag: tags.string, color: "#15803d" },
  { tag: tags.number, color: "#7c3aed" },
  { tag: tags.comment, color: "var(--muted)", fontStyle: "italic" },
  { tag: tags.standard(tags.name), color: "#2563eb" },
]);

const baseTheme = EditorView.theme({
  "&": { backgroundColor: "var(--panel)", color: "var(--text)" },
  ".cm-gutters": { backgroundColor: "var(--panel-2)", color: "var(--muted)", border: "none", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent-soft) 45%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--accent-soft)" },
  ".cm-cursor": { borderLeftColor: "var(--text)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--accent-2) 30%, transparent) !important",
  },
  ".cm-tooltip": { backgroundColor: "var(--panel)", border: "1px solid var(--border)" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--select)", color: "var(--text)" },
});

export interface ExtraCompletions {
  procedures?: string[];
  functions?: string[];
  packages?: Record<string, string[]>;
  /** parameters of procedures and functions (signature help, output columns of selectable procedures) */
  params?: Routines;
}

/** Format a script: see sqlFormat.ts (SET TERM, PSQL modules kept as written, names with $). */
export function formatSql(text: string): string {
  return formatScript(text);
}

/** Format the selection (or the whole document) in place. Throws on parse errors. */
export function formatEditor(view: EditorView) {
  const sel = view.state.selection.main;
  const from = sel.empty ? 0 : sel.from;
  const to = sel.empty ? view.state.doc.length : sel.to;
  const out = formatSql(view.state.sliceDoc(from, to));
  view.dispatch({ changes: { from, to, insert: out } });
}

/** Offset of a 1-based line/column inside ``text``. */
export function lineColToOffset(text: string, line: number, col: number): number {
  let off = 0;
  for (let l = 1; l < line; l++) {
    const nl = text.indexOf("\n", off);
    if (nl === -1) return text.length;
    off = nl + 1;
  }
  return Math.min(off + Math.max(col - 1, 0), text.length);
}

/** Underline an error at ``offset`` (to the end of the word) with a message. */
export function showError(view: EditorView, offset: number, message: string) {
  const doc = view.state.doc;
  const from = Math.min(offset, doc.length);
  const word = /^[\w$"]+/.exec(doc.sliceString(from, Math.min(from + 80, doc.length)));
  const to = Math.min(from + (word ? word[0].length : 1), doc.length);
  view.dispatch(setDiagnostics(view.state, [{ from, to: Math.max(to, from), severity: "error", message }]));
  view.dispatch({ selection: { anchor: from }, scrollIntoView: true });
}

export function clearErrors(view: EditorView) {
  view.dispatch(setDiagnostics(view.state, []));
}

/**
 * Completion that knows where the cursor is (components/sqlContext.ts, milestone 2.7): relations after FROM,
 * columns of the tables in scope (CTEs and derived tables too) in expressions, keywords that fit the clause,
 * routines with their parameters. Names are quoted only when needed (sqlComplete.ts; issues #2, #7, #8).
 */
const DETAILS: Record<string, string> = {
  procedure: N_("procedure"), function: N_("function"), package: N_("package"), "built-in": N_("built-in"),
};

/** Execute pressed right after typing: the list would open over an editor that has lost the focus, and stay. */
const left = (ctx: CompletionContext) => !!ctx.view && !ctx.view.hasFocus;

function contextSource(data: CompletionData) {
  return (ctx: CompletionContext): CompletionResult | null => {
    if (left(ctx)) return null;
    const text = ctx.state.doc.toString();
    const r = completeSql(text, ctx.pos, data);
    if (!r || !r.options.length) return null;
    const typed = text.slice(r.from, ctx.pos);
    if (!typed && !ctx.explicit && text[ctx.pos - 1] !== ".") return null;
    const closing = r.quoted && ctx.state.sliceDoc(ctx.pos, ctx.pos + 1) === '"'; // closeBrackets added it
    const detail = (d?: string) => (d && d in DETAILS ? t(DETAILS[d]) : d);
    const options = r.options.map((o): CmCompletion => {
      const base = { label: r.quoted ? `"${o.label}"` : o.label, type: o.type, detail: detail(o.detail), boost: o.boost };
      return o.snippet ? snippetCompletion(o.snippet, base) : { ...base, apply: o.apply };
    });
    return {
      from: r.from,
      to: closing ? ctx.pos + 1 : undefined,
      options: r.multi === undefined ? options : pickable(options, r.from, r.multi),
      validFor: r.quoted ? /^"[^"]*$/ : /^[\w$]*$/,
    };
  };
}

/** Every keyword, only where the statement is not understood (DDL, most PSQL). */
function fallbackKeywords(data: CompletionData) {
  const all = keywordCompletionSource(firebirdDialect, true);
  return (ctx: CompletionContext) => {
    if (left(ctx)) return null;
    const r = completeSql(ctx.state.doc.toString(), ctx.pos, data);
    return r?.keywordsFallback ? all(ctx) : null;
  };
}

/** The signature of the routine whose argument list the cursor is in, the current parameter in bold. */
function signatureHelp(params?: Routines) {
  return showTooltip.compute(["doc", "selection"], (state): Tooltip | null => {
    const sel = state.selection.main;
    if (!params) return null;
    // a snippet placeholder is selected: the signature still shows
    const sig = signatureAt(state.doc.toString(), sel.from, params);
    if (!sig) return null;
    return {
      pos: sel.from,
      above: true,
      strictSide: false,
      create: () => {
        const dom = document.createElement("div");
        dom.className = "cm-signature";
        dom.setAttribute("role", "status");
        dom.append(`${sig.name}(`);
        sig.params.forEach((p, i) => {
          if (i) dom.append(", ");
          const span = document.createElement(i === sig.active ? "b" : "span");
          span.textContent = `${p.name} ${p.type}`;
          dom.append(span);
        });
        dom.append(")");
        if (sig.returns) dom.append(` → ${sig.returns}`);
        return { dom };
      },
    };
  });
}

function sqlExtensions(schema?: Record<string, string[]>, extra?: ExtraCompletions) {
  // lang-sql's own completion quotes every upper-case name, stops at "$" and knows no clauses: ours replaces it
  const data: CompletionData = { schema: schema ?? {}, ...extra };
  const lang = firebirdDialect.language;
  return [
    new LanguageSupport(lang),
    lang.data.of({ autocomplete: contextSource(data) }),
    lang.data.of({ autocomplete: fallbackKeywords(data) }),
    signatureHelp(extra?.params),
  ];
}

export interface SqlEditorProps {
  value: string;
  onChange?: (v: string) => void;
  readOnly?: boolean;
  /** table name -> column names for autocompletion */
  schema?: Record<string, string[]>;
  extra?: ExtraCompletions;
  /** called when Shift+Alt+F formatting fails */
  onFormatError?: (msg: string) => void;
  /** Ctrl/Cmd+Enter or F5 */
  onExecute?: (selectionOrAll: string) => void;
  /** Shift + the execute keys: execute and fetch every row (issue #13) */
  onExecuteFetchAll?: (selectionOrAll: string) => void;
  /** F7 by default */
  onExplain?: () => void;
  /** Ctrl/Cmd+1..9: run the macro bound to that key */
  onMacro?: (key: string) => void;
  placeholder?: string;
  editorRef?: (view: EditorView | null) => void;
}

/** Returns the selected text, or the whole document if nothing is selected. */
export function selectionOrAll(view: EditorView): string {
  const sel = view.state.selection.main;
  return sel.empty ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to);
}

export function SqlEditor(props: SqlEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const langComp = useRef(new Compartment());
  const miniComp = useRef(new Compartment());
  const prefs = usePrefs();
  const cbs = useRef(props);
  cbs.current = props;

  useEffect(() => {
    const exec = (v: EditorView) => {
      cbs.current.onExecute?.(selectionOrAll(v));
      return true;
    };
    const state = EditorState.create({
      doc: props.value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        history(),
        drawSelection(),
        rectangularSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        completionWithPicks(),
        lintGutter(),
        syntaxHighlighting(highlight),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        baseTheme,
        langComp.current.of(sqlExtensions(props.schema, props.extra)),
        miniComp.current.of(getPrefs().minimap && !props.readOnly ? minimapExt : []),
        keymap.of([
          ...actionKeys("execute").map((key) => ({ key, run: exec })),
          ...actionKeys("execute_fetch_all").map((key) => ({
            key, run: (v: EditorView) => { cbs.current.onExecuteFetchAll?.(selectionOrAll(v)); return !!cbs.current.onExecuteFetchAll; },
          })),
          ...actionKeys("explain").map((key) => ({ key, run: () => { cbs.current.onExplain?.(); return !!cbs.current.onExplain; } })),
          ...actionKeys("comment").map((key) => ({ key, run: toggleComment })),
          ...actionKeys("format").map((key) => ({
            key,
            run: (v: EditorView) => {
              try {
                formatEditor(v);
              } catch (e) {
                cbs.current.onFormatError?.(e instanceof Error ? e.message : String(e));
              }
              return true;
            },
          })),
          ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((n) => ({
            key: `Mod-${n}`,
            run: () => {
              if (!cbs.current.onMacro || !getPrefs().macros.some((m) => m.key === n)) return false;
              cbs.current.onMacro(n);
              return true;
            },
          })),
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...completionKeymap,
          indentWithTab,
        ]),
        EditorState.readOnly.of(!!props.readOnly),
        EditorView.editable.of(!props.readOnly),
        props.placeholder ? cmPlaceholder(props.placeholder) : [],
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            cbs.current.onChange?.(u.state.doc.toString());
          }
        }),
      ],
    });
    view.current = new EditorView({ state, parent: host.current! });
    props.editorRef?.(view.current);
    return () => {
      props.editorRef?.(null);
      view.current?.destroy();
    };
  }, []);

  useEffect(() => {
    view.current?.dispatch({ effects: miniComp.current.reconfigure(prefs.minimap && !props.readOnly ? minimapExt : []) });
  }, [prefs.minimap]);

  // external value changes (e.g. read-only DDL view or "open file")
  useEffect(() => {
    const v = view.current;
    if (v && props.value !== v.state.doc.toString()) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: props.value } });
    }
  }, [props.value]);

  useEffect(() => {
    view.current?.dispatch({ effects: langComp.current.reconfigure(sqlExtensions(props.schema, props.extra)) });
  }, [props.schema, props.extra]);

  return <div className="cm-host" ref={host} style={{ ["--editor-font" as string]: `${prefs.editorFontSize}px` }} />;
}
