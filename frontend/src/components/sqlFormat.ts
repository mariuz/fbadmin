/**
 * Format a Firebird script (issue #19). Pure functions (no DOM): the tests call them directly.
 *
 * sql-formatter knows neither isql's ``SET TERM`` nor PSQL, so the script is split into statements first (with the
 * terminator ``SET TERM`` selects, and with BEGIN ... END bodies kept whole). Plain statements are formatted, with
 * ``$`` allowed in names (RDB$RELATIONS); ``SET TERM`` lines are kept; PSQL modules (EXECUTE BLOCK, CREATE
 * PROCEDURE / FUNCTION / TRIGGER / PACKAGE) are kept as written, because a general SQL formatter breaks their
 * bodies apart at every ``;``.
 */
import { formatDialect, sql } from "sql-formatter";

export interface ScriptPart {
  kind: "statement" | "psql" | "set-term" | "comment";
  /** The statement without its terminator (a SET TERM line: the new terminator). */
  text: string;
  /** The terminator that ended it ("" when the script ends without one). */
  term: string;
}

const PSQL_HEAD = /^(?:(?:CREATE(?:\s+OR\s+ALTER)?|ALTER|RECREATE)\s+(?:PROCEDURE|FUNCTION|TRIGGER|PACKAGE)\b|EXECUTE\s+BLOCK\b)/i;
const SET_TERM = /^SET\s+TERM\s+(\S+?)\s*$/i;
const isWord = (ch: string) => /[A-Za-z0-9_$]/.test(ch);

/** The end of the string or comment starting at ``i`` (``i`` itself when there is none). */
function skipQuoted(s: string, i: number): number {
  const ch = s[i];
  if (ch === "-" && s[i + 1] === "-") {
    const j = s.indexOf("\n", i);
    return j === -1 ? s.length : j;
  }
  if (ch === "/" && s[i + 1] === "*") {
    const j = s.indexOf("*/", i + 2);
    return j === -1 ? s.length : j + 2;
  }
  if (ch === "'" || ch === '"') {
    let j = i + 1;
    while (j < s.length) {
      if (s[j] === ch) {
        if (s[j + 1] === ch) { j += 2; continue; }
        return j + 1;
      }
      j++;
    }
    return s.length;
  }
  return i;
}

/** The position after whitespace and comments from ``i``. */
function skipBlank(s: string, i: number): number {
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    const ch = s[i];
    if ((ch === "-" && s[i + 1] === "-") || (ch === "/" && s[i + 1] === "*")) i = skipQuoted(s, i);
    else return i;
  }
}

/** Split a script into its statements, ``SET TERM`` lines and trailing comments. */
export function splitScript(script: string): ScriptPart[] {
  const parts: ScriptPart[] = [];
  let term = ";";
  let start = 0;
  let i = 0;
  const n = script.length;

  const push = (end: number, ended: string) => {
    const text = script.slice(start, end).trim();
    if (!text) return;
    const code = text.slice(skipBlank(text, 0));
    const set = SET_TERM.exec(code);
    if (!code) parts.push({ kind: "comment", text, term: "" });
    else if (set && skipBlank(text, 0) === 0) { parts.push({ kind: "set-term", text: set[1], term: ended }); term = set[1]; }
    else if (set) {
      // comments before the SET TERM: keep them as their own part
      parts.push({ kind: "comment", text: text.slice(0, text.length - code.length).trim(), term: "" });
      parts.push({ kind: "set-term", text: set[1], term: ended });
      term = set[1];
    } else parts.push({ kind: PSQL_HEAD.test(code) ? "psql" : "statement", text, term: ended });
  };

  // per statement: is it a PSQL module, has its AS been seen, the BEGIN/CASE depth
  let psql: boolean | null = null;
  let seenAs = false;
  let depth = 0;
  const reset = (at: number) => { start = at; psql = null; seenAs = false; depth = 0; };

  while (i < n) {
    if (psql === null) {
      i = skipBlank(script, i);
      if (i >= n) break;
      psql = PSQL_HEAD.test(script.slice(i, i + 80));
    }
    const q = skipQuoted(script, i);
    if (q !== i) { i = q; continue; }
    const ch = script[i];
    if (isWord(ch)) {
      let j = i;
      while (j < n && isWord(script[j])) j++;
      if (psql && term === ";") {
        const word = script.slice(i, j).toUpperCase();
        if (word === "AS" && depth === 0) seenAs = true;
        else if (word === "BEGIN" || word === "CASE") depth++;
        else if (word === "END" && depth > 0) {
          depth--;
          if (depth === 0 && seenAs) {
            // the module's last END: the statement ends at the ";" that follows (sub-routines are followed by more)
            const k = skipBlank(script, j);
            if (k >= n || script[k] === ";") {
              push(j, k < n ? ";" : "");
              i = Math.min(k + 1, n);
              reset(i);
              continue;
            }
          }
        }
      }
      i = j;
      continue;
    }
    if (script.startsWith(term, i) && !(psql && term === ";" && seenAs)) {
      const before = term;
      push(i, before);  // may change ``term`` (SET TERM)
      i += before.length;
      reset(i);
      continue;
    }
    i++;
  }
  push(n, "");
  return parts;
}

const firebird = {
  ...sql,
  tokenizerOptions: { ...sql.tokenizerOptions, identChars: { first: "$", rest: "$" } },
};

/** One plain statement, keywords upper-cased; :named and ? parameters and names with ``$`` stay intact. */
function formatStatement(text: string): string {
  return formatDialect(text, {
    dialect: firebird,
    keywordCase: "upper",
    tabWidth: 2,
    paramTypes: { named: [":"], positional: true },
  });
}

/** Format a script. Throws when a plain statement cannot be parsed. */
export function formatScript(script: string): string {
  const parts = splitScript(script);
  let out = "";
  parts.forEach((p, idx) => {
    let text: string;
    if (p.kind === "set-term") text = `SET TERM ${p.text} ${p.term}`.trimEnd();
    else if (p.kind === "statement") text = formatStatement(p.text) + p.term;
    else text = p.text + p.term;
    if (idx > 0) {
      const prev = parts[idx - 1];
      // SET TERM lines and the comments above a statement stay next to their statement
      out += prev.kind === "set-term" || p.kind === "set-term" || prev.kind === "comment" ? "\n" : "\n\n";
    }
    out += text;
  });
  return out;
}
