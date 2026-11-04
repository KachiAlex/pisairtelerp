// Savepoint audit. A caught database error inside a transaction aborts the
// transaction unless the failing work runs under a savepoint. This tool finds
// every swallowing catch on a database path and either reports it (--check)
// or wraps it (--write): try bodies with tryBlock(), single .catch() database
// expressions with tryStatement(). Bodies containing return/break/continue are
// reported for manual review, never rewritten.
// Usage: node scripts/savepoint-audit.mjs [--check | --write]
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const ROOT = process.env.AUDIT_ROOT || "src/lib";
const MODE = process.argv.includes("--write") ? "write" : "check";
const SKIP_FILES = new Set(["src/lib/sql-client.ts"]);
const DB_OBJ = /(\bdb\.(query|sql)\b|\bsql`|\bSQL`|\bSQL\.|\bsql\(|\bq\(|\bsqlTx\b)/;
const CONTROL = /\b(return|break|continue)\b/;
const MARK = /^await (tryBlock|tryStatement)\(/;
// Sites annotated "// savepoint-audit: safe — <reason>" are skipped: they
// provably cannot run inside a transaction (e.g. getSql() uses its own pool,
// or the code only runs via afterCommit).
const SAFE = /savepoint-audit: safe/;

export function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name).split(path.sep).join("/");
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.includes("__tests__")) out.push(p);
  }
  return out;
}

// Returns { wrap: [...], manual: [...] } for one source file.
export function scan(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const wrap = [];
  const manual = [];
  const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  // Does this statement still contain a database call outside a
  // tryBlock/tryStatement wrapper? Helper-call ranges are stripped from the
  // text before testing.
  function stmtDbOutsideHelper(stmt) {
    const ranges = [];
    (function walkInner(n) {
      if (ts.isCallExpression(n) && /^(tryBlock|tryStatement)$/.test(n.expression.getText(sf))) {
        ranges.push([n.getStart(sf), n.getEnd()]);
        return;
      }
      ts.forEachChild(n, walkInner);
    })(stmt);
    let t = stmt.getText(sf);
    const base = stmt.getStart(sf);
    ranges.sort((a, b) => b[0] - a[0]);
    for (const [s, e] of ranges) t = t.slice(0, s - base) + t.slice(e - base);
    return DB_OBJ.test(t);
  }

  function visit(node) {
    if (ts.isTryStatement(node) && node.catchClause) {
      const before = text.slice(Math.max(0, node.getStart(sf) - 200), node.getStart(sf));
      if (SAFE.test(before.slice(before.lastIndexOf("\n\n"))) || SAFE.test(before.split("\n").slice(-3).join("\n"))) {
        ts.forEachChild(node, visit);
        return;
      }
      const catchText = node.catchClause.block.getText(sf);
      const bodyText = node.tryBlock.getText(sf).slice(1, -1);
      const swallows = !/\bthrow\b/.test(catchText);
      const awaits = /\bawait\b/.test(bodyText);
      const unprotectedDb = node.tryBlock.statements.some(stmtDbOutsideHelper);
      if (swallows && awaits && unprotectedDb) {
        if (CONTROL.test(bodyText)) manual.push({ file, line: line(node), kind: "try" });
        else wrap.push({ kind: "try", start: node.tryBlock.getStart(sf) + 1, end: node.tryBlock.end - 1, line: line(node) });
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "catch") {
      const obj = node.expression.expression;
      const objText = obj.getText(sf);
      if (DB_OBJ.test(objText) && !/^tryStatement\(/.test(objText)) {
        wrap.push({ kind: "catch", start: obj.getStart(sf), end: obj.getEnd(), line: line(node) });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return { sf, wrap, manual };
}

function applyEdits(text, sf, wrap) {
  // Outer-first: drop any edit nested inside another; next pass picks up the rest.
  const chosen = wrap.filter((a) => !wrap.some((b) => b !== a && b.start <= a.start && b.end >= a.end && (b.start < a.start || b.end > a.end)));
  const sorted = [...chosen].sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of sorted) {
    if (e.kind === "try") {
      out = out.slice(0, e.start) + "\nawait tryBlock(async () => {" + out.slice(e.start, e.end) + "\n});\n" + out.slice(e.end);
    } else {
      out = out.slice(0, e.start) + "tryStatement(() => (" + out.slice(e.start, e.end) + "))" + out.slice(e.end);
    }
  }
  return { out, count: chosen.length, kinds: new Set(chosen.map((c) => c.kind)) };
}

function ensureImports(text, needed) {
  const names = [...needed];
  const spec = "@/lib/sql-client";
  const m = text.match(/import \{([^}]*)\} from "(?:[./]*lib\/sql-client|[./]*sql-client|@\/lib\/sql-client)";/);
  if (m) {
    const have = m[1].split(",").map((s) => s.trim()).filter(Boolean);
    const add = names.filter((n) => !have.includes(n));
    if (!add.length) return text;
    return text.replace(m[0], m[0].replace(m[1], `${m[1].trimEnd()}, ${add.join(", ")} `));
  }
  const line = `import { ${names.join(", ")} } from "${spec}";\n`;
  const lastImport = [...text.matchAll(/^import [^\n]*\n/gm)].pop();
  if (lastImport) {
    const at = lastImport.index + lastImport[0].length;
    return text.slice(0, at) + line + text.slice(at);
  }
  return line + text;
}

const files = walk(ROOT).filter((f) => !SKIP_FILES.has(f));
const report = { wrapTry: 0, wrapCatch: 0, manual: [], filesChanged: 0 };
for (const file of files) {
  let text = fs.readFileSync(file, "utf8");
  let changedAny = false;
  const needed = new Set();
  for (let pass = 0; pass < 10; pass++) {
    const { sf, wrap, manual } = scan(file, text);
    if (pass === 0) report.manual.push(...manual.map((m) => `${m.file}:${m.line}`));
    if (!wrap.length) break;
    if (MODE === "check") {
      report.wrapTry += wrap.filter((w) => w.kind === "try").length;
      report.wrapCatch += wrap.filter((w) => w.kind === "catch").length;
      break;
    }
    const r = applyEdits(text, sf, wrap);
    text = r.out;
    changedAny = true;
    if (r.kinds.has("try")) needed.add("tryBlock");
    if (r.kinds.has("catch")) needed.add("tryStatement");
    report.wrapTry += [...r.kinds].includes("try") ? wrap.filter((w) => w.kind === "try").length : 0;
    report.wrapCatch += [...r.kinds].includes("catch") ? wrap.filter((w) => w.kind === "catch").length : 0;
  }
  if (changedAny) {
    text = ensureImports(text, needed);
    fs.writeFileSync(file, text);
    report.filesChanged++;
  }
}
console.log(JSON.stringify({ mode: MODE, ...report, manual: report.manual.length, manualSites: report.manual }, null, 2));
