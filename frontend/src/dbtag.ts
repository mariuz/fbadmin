/** Environment tags of databases (production guard; backend: security/prodguard.py). */
import { N_, t } from "./i18n";

export const DB_TAGS = ["production", "staging", "test", "development"] as const;
export type DbTag = (typeof DB_TAGS)[number];

/** Long names (dialogs) and short badge texts (tree, Query Tool). */
export const TAG_NAMES: Record<string, string> = {
  production: N_("Production"), staging: N_("Staging"), test: N_("Test"), development: N_("Development"),
};
const SHORT: Record<string, string> = { production: N_("PROD"), staging: N_("STAGING"), test: N_("TEST"), development: N_("DEV") };

export interface TagBadge { text: string; cls: string; title: string }

export function tagBadge(tag: string | null | undefined): TagBadge | undefined {
  if (!tag || !SHORT[tag]) return undefined;
  return { text: t(SHORT[tag]), cls: `dbtag ${tag}`, title: t(TAG_NAMES[tag]) };
}
