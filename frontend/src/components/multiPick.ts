/**
 * Pick several columns from the completion list at once (issue #33). Columns get a check box where a comma
 * separated list fits (see ``multi`` in sqlContext.ts). Ctrl+Space, Shift+Down / Shift+Up or a click on the box
 * ticks a column and leaves the list open; Enter inserts the ticked ones in that order, each with the alias.
 */
import {
  autocompletion, completionStatus, currentCompletions, insertCompletionText, pickedCompletion, selectedCompletion,
  selectedCompletionIndex, setSelectedCompletion, type Completion,
} from "@codemirror/autocomplete";
import { Prec, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { t } from "../i18n";
import { joinColumns } from "./sqlContext";

/** What a tickable option carries: the list it belongs to (its start in the text) and what it inserts. */
interface Pick { at: number; key: string; text: string; prefix: string }
type PickCompletion = Completion & { pick?: Pick };
interface Picked { at: number; items: Pick[] }

const NONE: Picked = { at: -1, items: [] };
const setPicked = StateEffect.define<Picked>();
const pickedField = StateField.define<Picked>({
  create: () => NONE,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setPicked)) return e.value;
    // the list was closed: the next one starts without ticks
    return value !== NONE && completionStatus(tr.startState) === null ? NONE : value;
  },
});

const pickOf = (c: Completion | null | undefined) => (c as PickCompletion | null | undefined)?.pick;
const pickedAt = (state: EditorState, at: number) => {
  const p = state.field(pickedField, false);
  return p && p.at === at ? p.items : [];
};
const isPicked = (state: EditorState, p: Pick) => pickedAt(state, p.at).some((x) => x.key === p.key);

/** Options that can be ticked; accepting any option of the list inserts the ticked ones when there are some. */
export function pickable(options: Completion[], at: number, prefix: string): Completion[] {
  return options.map((o): PickCompletion => {
    const own = o.apply;
    const text = typeof own === "string" ? own : o.label;
    return {
      ...o,
      pick: o.type === "property" ? { at, key: `${o.detail ?? ""}\u0000${o.label}`, text, prefix } : undefined,
      apply: (view, completion, from, to) => {
        const items = pickedAt(view.state, at);
        if (!items.length && typeof own === "function") { own(view, completion, from, to); return; }
        const insert = items.length ? joinColumns(items.map((i) => i.text), prefix) : text;
        view.dispatch({ ...insertCompletionText(view.state, insert, from, to), annotations: pickedCompletion.of(completion) });
      },
    };
  });
}

function tick(view: EditorView, p: Pick, label: string, on = !isPicked(view.state, p)) {
  const rest = pickedAt(view.state, p.at).filter((x) => x.key !== p.key);
  const items = on ? [...rest, p] : rest;
  view.dispatch({
    effects: [
      setPicked.of({ at: p.at, items }),
      EditorView.announce.of(on ? t("{name} ticked, {n} in total", { name: label, n: items.length })
        : t("{name} no longer ticked, {n} in total", { name: label, n: items.length })),
    ],
  });
}

/** Tick the highlighted column, then move on; false (the key's usual meaning) without a list of columns. */
const tickCommand = (move?: "down" | "up") => (view: EditorView) => {
  const c = completionStatus(view.state) === "active" ? selectedCompletion(view.state) : null;
  const p = pickOf(c);
  if (!c || !p) return false;
  tick(view, p, c.label, move ? true : undefined);
  if (move) { // not moveCompletionSelection(): it ignores keys pressed just after the list opened
    const to = (selectedCompletionIndex(view.state) ?? 0) + (move === "down" ? 1 : -1);
    if (to >= 0 && to < currentCompletions(view.state).length) view.dispatch({ effects: setSelectedCompletion(to) });
  }
  return true;
};

const listPick = (state: EditorState) => currentCompletions(state).map(pickOf).find((p) => p);

const plugin = ViewPlugin.fromClass(class {
  private readonly view: EditorView;
  constructor(view: EditorView) {
    this.view = view;
    view.dom.addEventListener("mousedown", this.down, true); // before the list's own handler, which accepts the option
  }

  update() {
    this.view.requestMeasure({ key: this, read: () => null, write: () => this.show() });
  }

  destroy() {
    this.view.dom.removeEventListener("mousedown", this.down, true);
  }

  /** Bring the boxes and the line below the list up to date. */
  show() {
    const list = this.view.dom.querySelector<HTMLElement>(".cm-tooltip-autocomplete.cm-pickable");
    const p = list && listPick(this.view.state);
    if (!list || !p) return;
    const items = pickedAt(this.view.state, p.at);
    const keys = new Set(items.map((i) => i.key));
    for (const box of list.querySelectorAll<HTMLElement>(".cm-pick")) box.classList.toggle("on", keys.has(box.dataset.key!));
    list.dataset.hint = items.length ? t("Enter inserts {n} ticked column(s)", { n: items.length }) : t("Shift+↓ or the box: pick several");
  }

  down = (e: MouseEvent) => {
    const li = e.button === 0 ? (e.target as HTMLElement).closest?.(".cm-tooltip-autocomplete li") : null;
    if (!li) return;
    const { state } = this.view;
    const key = li.querySelector<HTMLElement>(".cm-pick")?.dataset.key;
    const c = key === undefined ? undefined : currentCompletions(state).find((x) => pickOf(x)?.key === key);
    const p = pickOf(c);
    if (!c || !p) {
      // a function or keyword of the same list: only that one is wanted
      if (state.field(pickedField) !== NONE) this.view.dispatch({ effects: setPicked.of(NONE) });
    } else if ((e.target as HTMLElement).closest(".cm-pick") || e.ctrlKey || e.metaKey || e.shiftKey) {
      e.preventDefault(); // keep the focus in the editor
      e.stopPropagation();
      tick(this.view, p, c.label);
    } else if (pickedAt(state, p.at).length) {
      tick(this.view, p, c.label, true); // the clicked name is inserted along with the ticked ones
    }
  };
});

/** ``autocompletion()`` with tickable columns. */
export function completionWithPicks(): Extension {
  return [
    pickedField,
    plugin,
    Prec.highest(keymap.of([
      { key: "Ctrl-Space", run: tickCommand() },
      { key: "Shift-ArrowDown", run: tickCommand("down") },
      { key: "Shift-ArrowUp", run: tickCommand("up") },
    ])),
    autocompletion({
      tooltipClass: (state) => (listPick(state) ? "cm-pickable" : ""),
      addToOptions: [{
        position: 10,
        render: (c, state) => {
          const p = pickOf(c);
          if (!p) return null;
          const box = document.createElement("span");
          box.className = "cm-pick" + (isPicked(state, p) ? " on" : "");
          box.dataset.key = p.key;
          box.setAttribute("aria-hidden", "true"); // ticks are announced
          return box;
        },
      }],
    }),
  ];
}
