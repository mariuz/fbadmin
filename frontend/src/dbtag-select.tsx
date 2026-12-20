/** A select for filtering by environment tag (fleet page, maintenance windows, digests). */
import { N_, t } from "./i18n";
import { DB_TAGS, TAG_NAMES } from "./dbtag";

export const UNTAGGED = "untagged";
N_("Untagged");

export function TagSelect(props: {
  value: string; onChange: (v: string) => void; id?: string; label?: string;
  /** the text of the empty choice ("all databases", "no tag"...) */
  empty: string;
  /** offer "untagged" (filters only) */
  untagged?: boolean;
  /** databases per tag, shown next to each choice */
  counts?: Record<string, number>;
}) {
  const n = (k: string) => (props.counts ? ` (${props.counts[k] ?? 0})` : "");
  return (
    <select className="text" id={props.id} aria-label={props.id ? undefined : props.label ?? t("Environment tag")}
      value={props.value} onChange={(e) => props.onChange(e.target.value)}>
      <option value="">{props.empty}</option>
      {DB_TAGS.map((tg) => <option key={tg} value={tg}>{t(TAG_NAMES[tg])}{n(tg)}</option>)}
      {props.untagged && <option value={UNTAGGED}>{t("Untagged")}{n(UNTAGGED)}</option>}
    </select>
  );
}
