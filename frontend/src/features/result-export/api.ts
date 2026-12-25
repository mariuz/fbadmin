// Server-side export of very large results (roadmap 2.7): the server runs the statement read-only and streams
// every row to a file download, so the rows never pass through the browser's memory.
import { request } from "../../api";
import { saveUrl } from "../schema/api";

export type ServerExportFormat = "csv" | "tsv" | "json" | "sql" | "xlsx";

export const SERVER_EXPORT_FORMATS: Array<[ServerExportFormat, string]> = [
  ["csv", "CSV"], ["tsv", "TSV"], ["json", "JSON"], ["sql", "SQL INSERT"], ["xlsx", "Excel (XLSX)"],
];

export interface ServerExportRequest {
  /** a statement, or ``table`` for all rows of a table or view */
  sql?: string;
  table?: string;
  format: ServerExportFormat;
  name?: string;
  delimiter?: string;
  header?: boolean;
  params?: Record<string, unknown>;
  search_schema?: string | null;
}

export interface ServerExportLink { token: string; url: string; file_name: string; columns: string[]; expires_in: number }

/** Run the statement on the server (its errors come back here), then let the browser download the rows. */
export async function serverExport(serverId: string, dbId: string, body: ServerExportRequest): Promise<ServerExportLink> {
  const link = await request<ServerExportLink>("POST", `/api/servers/${serverId}/databases/${dbId}/result-export`, body);
  saveUrl(link.url);
  return link;
}

/** The first schema of a Firebird 6 search path ("SALES", SYSTEM → SALES). */
export function firstSchema(searchPath?: string | null): string | null {
  const m = /^\s*(?:"((?:[^"]|"")+)"|([^,\s]+))/.exec(searchPath ?? "");
  return m ? (m[1]?.replace(/""/g, '"') ?? m[2]) : null;
}

/** A file name for a statement's rows: the first table after FROM (SELECT * FROM ORDERS → ORDERS), else "result". */
export function exportName(sql: string): string {
  const m = /\bFROM\s+(?:"((?:[^"]|"")+)"|([A-Za-z][\w$]*))(?:\s*\.\s*(?:"((?:[^"]|"")+)"|([A-Za-z][\w$]*)))?/i.exec(sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " "));
  if (!m) return "result";
  const name = m[3]?.replace(/""/g, '"') ?? m[4] ?? m[1]?.replace(/""/g, '"') ?? m[2];
  return name && !/^RDB\$DATABASE$/i.test(name) ? name : "result";
}
