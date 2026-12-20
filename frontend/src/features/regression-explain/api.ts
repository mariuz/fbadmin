import { request } from "../../api";
import type { Job } from "../../types";

const base = (sid: string, dbid: string, h: string) => `/api/servers/${sid}/databases/${dbid}/monitoring/regressions/${h}/explain`;

export interface ExplainEvent {
  ts: number; category: string; action: string; title: string; detail: string | null; user: string | null;
  status: string | null; names: string[]; database_wide: boolean; when: "before" | "after" | null;
}
export interface ExplainIndex {
  name: string; table: string; columns: string[]; expr: string | null; unique: boolean; inactive: boolean;
  selectivity: number | null; constraint: string | null;
}
export type CauseKind = "index_missing" | "index_inactive" | "index_unused" | "full_scan" | "plan_changed" |
  "table_change" | "database_change" | "same_plan";
export interface Cause { kind: CauseKind; names: string[]; event: ExplainEvent | null; sql: string | null; selectivity?: number | null }
export interface PlanChange { indices_dropped: string[]; indices_added: string[]; full_scans_added: string[]; full_scans_removed: string[] }
export interface AiItem { question: string | null; answer: string; at: number; provider?: string; model?: string }
export interface Explanation {
  sql_hash: string; sql: string; changed_at: number | null; plan_change: PlanChange | null;
  analysis: { baseline_median: number | null; recent_median: number | null; ratio: number | null; baseline_runs: number;
    recent_runs: number; flags: string[]; regression: boolean } | null;
  baseline_plan: string | null; recent_plan: string | null; tables: string[]; indices: ExplainIndex[]; connected: boolean;
  version: string | null; events: ExplainEvent[]; causes: Cause[]; problems: Array<{ source: string; error: string }>; ai: AiItem[];
}

export const explainApi = {
  get: (sid: string, dbid: string, h: string) => request<Explanation>("GET", base(sid, dbid, h)),
  ask: (sid: string, dbid: string, h: string, question?: string) =>
    request<Job>("POST", base(sid, dbid, h) + "/ai", { question: question || null }),
  preview: (sid: string, dbid: string, h: string) => request<{ system: string; prompt: string }>("POST", base(sid, dbid, h) + "/ai/preview", {}),
};
