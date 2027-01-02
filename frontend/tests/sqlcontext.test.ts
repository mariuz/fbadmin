// Smarter autocompletion (milestone 2.7): CTE and derived-table columns, routine parameters, keywords that fit
// the clause. `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { blank, completeSql, joinColumns, derivedTables, inLiteral, selectColumns, signatureAt, type CompletionData } from "../src/components/sqlContext.ts";
import { aliases } from "../src/components/sqlComplete.ts";

const data: CompletionData = {
  schema: { EMPLOYEE: ["EMP_NO", "FIRST_NAME", "DEPT_NO", "SALARY"], DEPARTMENT: ["DEPT_NO", "DEPARTMENT", "BUDGET"], MyTable: ["Id"] },
  procedures: ["GET_EMP"],
  functions: ["ADD_TAX"],
  packages: { PKG: ["P1", "F1"] },
  params: {
    procedures: {
      GET_EMP: { inputs: [{ name: "DEPT", type: "CHAR(3)" }], outputs: [{ name: "EMP_NO", type: "SMALLINT" }, { name: "FULL_NAME", type: "VARCHAR(40)" }] },
      "PKG.P1": { inputs: [], outputs: [{ name: "X", type: "INTEGER" }] },
    },
    functions: {
      ADD_TAX: { inputs: [{ name: "AMOUNT", type: "NUMERIC(18,2)" }, { name: "RATE", type: "INTEGER" }], returns: "NUMERIC(18,2)" },
      "PKG.F1": { inputs: [{ name: "A", type: "INTEGER" }], returns: "INTEGER" },
    },
  },
};

const at = (sql: string, pos = sql.indexOf("|")) => completeSql(sql.replace("|", ""), pos, data)!;
const labels = (sql: string) => at(sql).options.map((o) => o.label);
const has = (sql: string, ...want: string[]) => {
  const got = labels(sql);
  for (const w of want) assert.ok(got.includes(w), `${sql}: expected ${w} in ${got.slice(0, 40).join(" ")}`);
};
const lacks = (sql: string, ...bad: string[]) => {
  const got = labels(sql);
  for (const b of bad) assert.ok(!got.includes(b), `${sql}: did not expect ${b}`);
};

test("blanking keeps offsets; strings and comments are not completed", () => {
  const sql = "select 'a;b' -- x;y\nfrom t";
  assert.equal(blank(sql).length, sql.length);
  assert.ok(!blank(sql).includes(";"));
  assert.ok(inLiteral("select 'ab", 10));
  assert.ok(inLiteral("select 1 -- ab", 14));
  assert.ok(!inLiteral("select 'ab' ", 12));
  assert.ok(!inLiteral('select "it\'s" from t', 20));
  assert.equal(completeSql("select 'emp", 11, data), null);
});

test("derived tables, LATERAL and procedure arguments in FROM lists", () => {
  assert.deepEqual(aliases("select * from (select 1 a from rdb$database) d, employee e"),
    { "RDB$DATABASE": "RDB$DATABASE", D: "D", EMPLOYEE: "EMPLOYEE", E: "EMPLOYEE" });
  assert.deepEqual(aliases("select * from get_emp('600') g join lateral (select 1 x from rdb$database) l on 1=1"),
    { GET_EMP: "GET_EMP", G: "GET_EMP", "RDB$DATABASE": "RDB$DATABASE", L: "L" });
  assert.deepEqual(aliases("insert into employee (emp_no) values (1)"), { EMPLOYEE: "EMPLOYEE" });
});

test("select-list column names", () => {
  const lookup = (t: string) => data.schema[t];
  assert.deepEqual(selectColumns("select e.emp_no, first_name n, salary * 2 as double_pay, count(*) cnt, " +
    "case when 1=1 then 1 end flag, 0000 lit, a || b from employee e", lookup),
  ["EMP_NO", "N", "DOUBLE_PAY", "CNT", "FLAG", "LIT"]);
  assert.deepEqual(selectColumns("select first 5 distinct * from department", lookup), ["DEPT_NO", "DEPARTMENT", "BUDGET"]);
  assert.deepEqual(selectColumns("select d.*, e.salary from department d join employee e on 1=1", lookup),
    ["DEPT_NO", "DEPARTMENT", "BUDGET", "SALARY"]);
  assert.deepEqual(selectColumns('select "Id" as "Key", x."Id" from "MyTable" x', lookup), ["Key", "Id"]);
});

test("CTE and derived-table columns complete after their names", () => {
  const cte = "with rich (who, pay) as (select emp_no, salary from employee), " +
    "depts as (select dept_no, department name from department) select r.| from rich r join depts d on 1=1";
  assert.deepEqual(labels(cte), ["WHO", "PAY"]);
  assert.deepEqual(labels(cte.replace("r.|", "d.|")), ["DEPT_NO", "NAME"]);
  assert.deepEqual(labels("select x.| from (select emp_no id, first_name from employee) x"), ["ID", "FIRST_NAME"]);
  assert.deepEqual(labels("select x.| from (select * from department) as x (a, b, c)"), ["A", "B", "C"]);
  // recursive CTE: the anchor select names the columns
  const rec = "with recursive n as (select 1 as i from rdb$database union all select i + 1 from n where i < 5) select n.| from n";
  assert.deepEqual(labels(rec), ["I"]);
  // CTE names are offered as relations
  has("with rich as (select emp_no from employee) select * from |", "RICH", "EMPLOYEE");
  assert.deepEqual(derivedTables(blank("with a as (select 1 x from rdb$database) select * from a"), () => undefined), { A: ["X"] });
});

test("selectable procedures: output parameters are columns", () => {
  assert.deepEqual(labels("select g.| from get_emp('600') g"), ["EMP_NO", "FULL_NAME"]);
  has("select | from get_emp('600') g", "FULL_NAME", "G");
});

test("unqualified columns come from the tables in scope", () => {
  has("select | from employee e", "EMP_NO", "SALARY", "E", "ADD_TAX", "CASE", "DISTINCT");
  lacks("select | from employee e", "BUDGET", "WHERE");
  has("select * from employee e where |", "SALARY", "EXISTS");
  // a subquery sees its own tables and the outer ones
  has("select * from employee e where exists (select 1 from department d where d.dept_no = | )", "BUDGET", "SALARY");
  lacks("select (select max(budget) from department) from employee where |", "BUDGET");
});

test("keywords that fit the clause", () => {
  assert.equal(at("select * from employee e |").context, "keyword");
  has("select * from employee e |", "WHERE", "LEFT JOIN", "ORDER BY", "GROUP BY");
  lacks("select * from employee e |", "SALARY", "SELECT", "AND");
  has("select * from employee e join department d |", "ON");
  has("select * from employee where salary > 10 |", "AND", "OR", "ORDER BY", "IS NULL");
  lacks("select * from employee where salary > 10 |", "SALARY");
  has("select * from employee where salary is |", "NULL", "NOT NULL");
  has("select * from employee order |", "BY");
  has("select * from employee order by salary |", "DESC", "NULLS LAST", "ROWS");
  has("select * from employee group by dept_no |", "HAVING", "ORDER BY");
  has("select * from employee left |", "JOIN", "OUTER JOIN");
  has("select emp_no |", "AS", "FROM");
  has("select * |", "FROM");
  has("select cast(salary as |) from employee", "INTEGER", "VARCHAR", "TIMESTAMP WITH TIME ZONE");
  has("|", "SELECT", "INSERT INTO", "EXECUTE PROCEDURE");
  has("select 1 from rdb$database; |", "SELECT");
  has("insert |", "INTO");
  has("delete |", "FROM");
  has("update employee |", "SET");
  has("update employee set salary = 1 |", "WHERE");
  has("select 1 from rdb$database union |", "ALL", "SELECT");
  // a word being typed is completed in the same context
  has("select * from employee e wh|", "WHERE");
  has("select * from emp|", "EMPLOYEE");
});

test("relations after FROM, JOIN, UPDATE, INTO and EXECUTE PROCEDURE", () => {
  has("select * from |", "EMPLOYEE", "DEPARTMENT", "GET_EMP", "PKG");
  lacks("select * from |", "SALARY", "WHERE", "ADD_TAX");
  has("select * from employee e join |", "DEPARTMENT");
  has("select * from employee e, |", "DEPARTMENT");
  has("update |", "EMPLOYEE");
  lacks("update |", "GET_EMP");
  has("insert into |", "EMPLOYEE");
  has("insert into employee (|", "EMP_NO", "SALARY");
  lacks("insert into employee (|", "BUDGET");
  has("execute procedure |", "GET_EMP");
  lacks("execute procedure |", "EMPLOYEE");
});

test("routines insert their parameters; packages list members", () => {
  const add = at("select add| from employee").options.find((o) => o.label === "ADD_TAX")!;
  assert.equal(add.snippet, "ADD_TAX(${AMOUNT}, ${RATE})");
  assert.equal(add.detail, "(AMOUNT NUMERIC(18,2), RATE INTEGER)");
  const proc = at("select * from get|").options.find((o) => o.label === "GET_EMP")!;
  assert.equal(proc.snippet, "GET_EMP(${DEPT})");
  const members = at("select pkg.| from rdb$database").options;
  assert.deepEqual(members.map((o) => o.label), ["P1", "F1"]);
  assert.equal(members[1].snippet, "F1(${A})");
});

test("signature help inside an argument list", () => {
  const sig = (s: string) => signatureAt(s.replace("|", ""), s.indexOf("|"), data.params);
  assert.deepEqual(sig("select add_tax(salary, |) from employee"),
    { name: "ADD_TAX", kind: "function", params: data.params!.functions!.ADD_TAX.inputs, active: 1, returns: "NUMERIC(18,2)" });
  assert.equal(sig("select add_tax(|")!.active, 0);
  assert.equal(sig("select add_tax(coalesce(salary, 0), |")!.active, 1);
  assert.equal(sig("select * from get_emp(|)")!.kind, "procedure");
  assert.equal(sig("select pkg.f1(|)")!.name, "PKG.F1");
  assert.equal(sig("select add_tax(1, 2) |"), null);
  assert.equal(sig("select coalesce(|"), null);
});

test("DDL and PSQL fall back to everything", () => {
  const r = at("alter table employee add x |");
  assert.equal(r.context, "fallback");
  assert.ok(r.keywordsFallback);
  // a query inside a view definition is understood
  has("create view v as select * from employee where |", "SALARY");
  // PSQL statements after BEGIN
  has("create procedure p as begin |", "IF", "SUSPEND", "SELECT");
});

test("very large scripts: only the text around the cursor is read", () => {
  const big = "select 1 from rdb$database;\n".repeat(10_000) + "select * from employee e where ";
  const r = completeSql(big, big.length, data)!;
  assert.equal(r.from, big.length);
  assert.ok(r.options.some((o) => o.label === "SALARY"));
  const word = big + "sal";
  assert.equal(completeSql(word, word.length, data)!.from, big.length);
});

test("where several columns can be picked at once (#33)", () => {
  const d = { schema: { EMP: ["ID", "NAME"], "Mixed": ["Id", "X"] } };
  const multi = (sql: string) => { const pos = sql.indexOf("|"); return completeSql(sql.replace("|", ""), pos, d)?.multi; };
  assert.equal(multi("select e.| from emp e"), "e.");
  assert.equal(multi("select e.na| from emp e"), "e.");
  assert.equal(multi("select 1, e.| from emp e"), "e.");
  assert.equal(multi('select "Mixed".| from "Mixed"'), '"Mixed".');
  assert.equal(multi('select e."| from emp e'), "e.");
  assert.equal(multi("select | from emp e"), "");
  assert.equal(multi("select id from emp e group by e.|"), "e.");
  assert.equal(multi("select id from emp e order by e.|"), "e.");
  assert.equal(multi("insert into emp (|"), "");
  assert.equal(multi("select my_func(e.|) from emp e"), "e.");
  // a list does not fit
  assert.equal(multi("select * from emp e where e.|"), undefined);
  assert.equal(multi("select * from emp e join emp f on e.|"), undefined);
  assert.equal(multi("select count(e.|) from emp e"), undefined);
  assert.equal(multi("update emp set |"), undefined);
  assert.equal(multi("select * from |"), undefined);
  assert.equal(`select e.${joinColumns(["ID", '"Name"'], "e.")}`, 'select e.ID, e."Name"');
});
