/**
 * Firebird 6 tablespaces: the dialog (create, change the file path, comment) and the picker the table,
 * constraint and index forms use. On older servers the lookups list no tablespaces and the pickers hide.
 */
import { t } from "../../i18n";
import type { Lookups } from "./api";
import { Area, Field, ObjectDialog, Select, Text, useSpec } from "./common";

interface TsSpec { name: string; file: string; comment?: string | null; tables?: number; indices?: number }

export function TablespaceDialog(props: { serverId: string; dbId: string; name?: string }) {
  const { serverId: sid, dbId: dbid } = props;
  const { spec: x, setSpec, original, error } = useSpec<TsSpec>(sid, dbid, "tablespaces", props.name, () => ({ name: "NEW_TABLESPACE", file: "" }));
  const set = (p: Partial<TsSpec>) => setSpec((o) => (o ? { ...o, ...p } : o));
  const tabs = !x ? [] : [{
    id: "general", title: t("General"), render: () => (
      <div className="form">
        <Field label={t("Name")} hint={props.name ? t("Tablespaces cannot be renamed.") : undefined}>
          <Text value={x.name} upper disabled={!!props.name} onChange={(v) => set({ name: v })} autoFocus />
        </Field>
        <Field label={t("File")} hint={props.name
          ? t("Changing the file only updates the path stored in the database: move the file yourself, with the database shut down.")
          : t("A path on the server. The file is created and holds the tables and indices placed in the tablespace.")}>
          <Text mono value={x.file} placeholder="/data/fast/app.ts" onChange={(v) => set({ file: v })} />
        </Field>
        {props.name && (
          <Field label={t("Contents")}>
            <span>{t("{tables} tables, {indices} indices", { tables: x.tables ?? 0, indices: x.indices ?? 0 })}</span>
          </Field>
        )}
        <Field label={t("Comment")}><Area value={x.comment} onChange={(v) => set({ comment: v })} /></Field>
      </div>
    ),
  }];
  return (
    <ObjectDialog title={props.name ? t("Tablespace {name}", { name: props.name! }) : t("Create tablespace")} size="" serverId={sid} dbId={dbid}
      kind="tablespace" otype="tablespaces" spec={x} original={original} loadError={error} tabs={tabs} selectName={props.name ? undefined : x?.name} />
  );
}

/**
 * "Tablespace" field of a table, key or index; renders nothing when the database has no tablespaces.
 * ``value``: undefined = not chosen (an index or key then follows its table: ``inherited``), null = the database file.
 */
export function TablespaceField(props: { value: string | null | undefined; onChange: (v: string | null) => void;
  lk: Lookups | null; inherited?: string | null; disabled?: boolean; hint?: string }) {
  const list = props.lk?.tablespaces ?? [];
  if (!list.length) return null;
  const value = props.value === undefined ? props.inherited ?? "" : props.value ?? "";
  return (
    <Field label={t("Tablespace")} hint={props.hint}>
      <Select value={value} disabled={props.disabled} onChange={(v) => props.onChange(v || null)}
        empty={t("PRIMARY (the database file)")} options={list} />
    </Field>
  );
}
