import { getSql, getPool } from "./db";
import { AsyncLocalStorage } from "async_hooks";

// Active transaction client, bound per async context — db/sql calls inside a
// withTransaction(fn) run on this held client instead of the pool, giving
// atomicity without changing call signatures.
const txStore = new AsyncLocalStorage<any>();
function currentClient(): any {
  return txStore.getStore() ?? getSql();
}

/** Marks a statement whose failure is caught and execution continues. Every
 *  statement inside a transaction currently runs under a savepoint, so this is
 *  a pass-through; it becomes the savepoint switch once all such sites use it. */
export async function tryStatement<T>(fn: () => PromiseLike<T> | T): Promise<T> {
  return await fn();
}

/** Block-level variant for a try body that runs several statements and whose
 *  catch continues: a failure rolls back the whole body, not the transaction.
 *  Outside a transaction it is a plain call. */
export async function tryBlock<T>(fn: () => PromiseLike<T> | T): Promise<T> {
  const client = txStore.getStore();
  if (!client) return await fn();
  const sp = `block_sp_${++savepointSeq}`;
  await client.query(`SAVEPOINT ${sp}`);
  try {
    const result = await fn();
    await client.query(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
    await client.query(`RELEASE SAVEPOINT ${sp}`);
    throw err;
  }
}

// PostgreSQL aborts a whole transaction when one statement fails, even if the
// caller catches that error. Inside a transaction each statement therefore runs
// under its own savepoint: a caught failure rolls back only that statement.
// Statements on one connection are serialized so savepoints can't interleave.
const statementQueues = new WeakMap<object, Promise<unknown>>();
let savepointSeq = 0;
function runStatement(client: any, text: string, params: any[]): Promise<any> {
  if (txStore.getStore() !== client) return client.query(text, params);
  const prev = statementQueues.get(client) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(async () => {
    const sp = `stmt_sp_${++savepointSeq}`;
    await client.query(`SAVEPOINT ${sp}`);
    try {
      const res = await client.query(text, params);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      return res;
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      throw err;
    }
  });
  statementQueues.set(client, run);
  return run;
}

/**
 * Run fn inside a Postgres transaction on a held pool client. All db/sql calls
 * inside fn join the transaction (via AsyncLocalStorage); on throw → ROLLBACK.
 * Must be awaited serially per call site — a held client can't interleave.
 */
const commitHooks = new AsyncLocalStorage<Array<() => void>>();

/** Run fn once the enclosing transaction commits. Returns false when no
 *  transaction is open, so the caller runs it directly. Hooks are dropped when
 *  the transaction rolls back. */
export function afterCommit(fn: () => void): boolean {
  const hooks = commitHooks.getStore();
  if (!hooks) return false;
  hooks.push(fn);
  return true;
}

export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  // Already inside a transaction? Join it — nested BEGINs aren't supported.
  if (txStore.getStore()) return fn();
  const pool = getPool();
  if (!pool) throw new Error("No database pool configured");
  const client = await pool.connect();
  const hooks: Array<() => void> = [];
  try {
    await client.query("BEGIN");
    const result = await commitHooks.run(hooks, () => txStore.run(client, fn));
    await client.query("COMMIT");
    for (const hook of hooks) {
      try { hook(); } catch (err) { console.error("afterCommit hook failed:", err); }
    }
    return result;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Minimal SQL executor: a tagged-template function returning rows.
 * Both the `sql` export below and `getSql()`'s richer SqlTemplateFn
 * (which adds .query/.join/.END) satisfy this — callers must only use
 * the template-tag form.
 */
export type SqlClient = <T = any>(
  strings: TemplateStringsArray,
  ...args: any[]
) => Promise<T[]>;

export type QueryResult<T> = { rows: T[]; rowCount: number; count: number; raw?: any };

function toCamel(s: string) {
  return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

function mapRowKeys<T extends Record<string, any>>(row: T): Record<string, any> {
  if (!row || typeof row !== "object") return row as any;
  const out: Record<string, any> = {};
  for (const k of Object.keys(row)) {
    out[toCamel(k)] = row[k];
  }
  return out;
}

export interface DbClient {
  sql: <T = any>(strings: TemplateStringsArray, ...args: any[]) => Promise<T>;
  query: <T = any>(queryText: string, params?: any[]) => Promise<QueryResult<T>>;
  join: (parts: any[] | Promise<any[]>, sep?: string) => Promise<string> | string;
  mapRow: <T = any>(row: T) => any;
  mapRows: <T = any>(rows: T[]) => any[];
}

// Set SQL_SLOW_MS (e.g. "500") to warn on queries slower than that threshold.
const SLOW_MS = Number(process.env.SQL_SLOW_MS ?? 0) || 0;

function warnIfSlow(startedAt: number, queryText: string) {
  if (!SLOW_MS) return;
  const ms = Date.now() - startedAt;
  if (ms >= SLOW_MS) {
    const preview = queryText.replace(/\s+/g, " ").trim().slice(0, 160);
    console.warn(`[slow-query] ${ms}ms :: ${preview}`);
  }
}

export const db: DbClient = {
  async sql<T = any>(strings: TemplateStringsArray, ...args: any[]) {
    const client = getSql();
    const startedAt = SLOW_MS ? Date.now() : 0;
    const rows = await (client as any)(strings, ...args);
    if (SLOW_MS) warnIfSlow(startedAt, strings.join("?"));
    return db.mapRows(rows) as unknown as T;
  },

  async query<T = any>(queryText: string, params?: any[]) {
    const client = currentClient();
    const startedAt = SLOW_MS ? Date.now() : 0;
    const res = await runStatement(client, queryText, params || []);
    if (SLOW_MS) warnIfSlow(startedAt, queryText);
    const rows = (res.rows ?? []) as T[];
    const rowCount = res.rowCount ?? rows.length;
    return { rows, rowCount, count: rowCount, raw: res } as QueryResult<T>;
  },

  async join(parts: any[] | Promise<any[]>, sep = ",") {
    const resolvedParts = Array.isArray(parts) ? parts : await parts;
    const client = getSql();
    if (typeof (client as any).join === "function") {
      return (client as any).join(resolvedParts, sep);
    }
    const flat = resolvedParts.map((p: any) => {
      if (p && typeof p === "object" && typeof p.toSQL === "function") {
        return p.toSQL().text;
      }
      if (p && typeof p === "object" && "text" in p) {
        return p.text;
      }
      return Array.isArray(p) ? p.join(sep) : String(p);
    });
    return flat.join(sep);
  },

  mapRow(row: any) {
    return mapRowKeys(row);
  },

  mapRows(rows: any[]) {
    if (!Array.isArray(rows)) return rows;
    return rows.map((r) => mapRowKeys(r));
  },
};

class SQLFragment {
  strings: TemplateStringsArray;
  args: any[];
  constructor(strings: TemplateStringsArray, args: any[]) {
    this.strings = strings;
    this.args = args;
  }

  toSQL() {
    let text = "";
    const values: any[] = [];

    for (let i = 0; i < this.strings.length; i++) {
      text += this.strings[i];
      if (i < this.args.length) {
        const a = this.args[i];
        if (a instanceof SQLFragment) {
          const inner = a.toSQL();
          const offset = values.length;
          const remapped = inner.text.replace(/\$(\d+)/g, (_m, p1) => `$${Number(p1) + offset}`);
          text += remapped;
          values.push(...inner.values);
        } else {
          values.push(a);
          text += `$${values.length}`;
        }
      }
    }

    return { text, values };
  }

  then<TResult1 = any, TResult2 = never>(
    onfulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | undefined | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | undefined | null
  ) {
    const { text, values } = this.toSQL();
    const client = currentClient();
    const startedAt = SLOW_MS ? Date.now() : 0;
    const execPromise = (client as any).query
      ? runStatement(client, text, values).then((res: any) => {
          warnIfSlow(startedAt, text);
          return res.rows;
        })
      : (client as any)(this.strings, ...this.args);

    return Promise.resolve(execPromise)
      .then((rows: any) => {
        return onfulfilled ? onfulfilled(rows) : rows;
      })
      .catch(onrejected as any);
  }
}

function buildFragment(strings: TemplateStringsArray, ...args: any[]) {
  return new SQLFragment(strings, args);
}

const SQL = Object.assign(
  (strings: TemplateStringsArray, ...args: any[]) => buildFragment(strings, ...args),
  {
    join: (parts: any[] | Promise<any[]>, sep = ",") => db.join(parts, sep),
    mapRows: db.mapRows.bind(db),
  }
);

export const sql = SQL as unknown as (<T = any>(strings: TemplateStringsArray, ...args: any[]) => Promise<T[]>) & {
  join: (parts: any[] | Promise<any[]>, sep?: string) => Promise<string> | string;
  mapRows: <T = any>(rows: T[]) => any[];
};
