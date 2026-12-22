import { randomUUID } from "crypto";
import { sql as SQL, db } from "../sql-client";

/**
 * Document merge — consolidates a duplicate customer/vendor into the
 * canonical record by rewriting every foreign-key reference, then marks
 * the source merged (never deleted — history stays intact and the merge
 * row in document_merges is the audit trail). Irreversible → always
 * gated through the approvals engine.
 */

export async function ensureMergeTables(sql: any = SQL) {
  await sql`
    create table if not exists document_merges (
      id text primary key,
      tenant_slug text not null,
      doc_type text not null check (doc_type in ('customer','vendor','account')),
      source_id text not null,
      target_id text not null,
      rewrote jsonb not null default '{}',
      created_by text,
      created_at timestamptz not null default now()
    )
  `;
  // Pre-'account' deployments carry a two-value check constraint — widen it.
  await sql`
    do $$ begin
      alter table document_merges drop constraint if exists document_merges_doc_type_check;
      alter table document_merges add constraint document_merges_doc_type_check
        check (doc_type in ('customer','vendor','account'));
    exception when duplicate_object then null; end $$
  `;
  await sql`alter table if exists finance_customers add column if not exists merged_into text`;
  await sql`alter table if exists vendors add column if not exists merged_into text`;
  await sql`alter table if exists chart_of_accounts add column if not exists merged_into text`;
}

const CUSTOMER_REFS: { table: string; column: string }[] = [
  { table: "finance_invoices", column: "customer_id" },
  { table: "sales_orders", column: "customer_id" },
  { table: "crm_deals", column: "customer_id" },
  { table: "finance_payments", column: "customer_id" },
  { table: "crm_contacts", column: "customer_id" },
  { table: "crm_leads", column: "customer_id" },
  { table: "sales_quotations", column: "customer_id" },
  { table: "delivery_notes", column: "customer_id" },
];

const VENDOR_REFS: { table: string; column: string }[] = [
  { table: "bills", column: "vendor_id" },
  { table: "purchase_orders", column: "vendor_id" },
  { table: "purchase_orders", column: "supplier_id" },
  { table: "vendor_payments", column: "vendor_id" },
  { table: "purchase_receipts", column: "vendor_id" },
  { table: "procurement_goods_receipts", column: "vendor_id" },
  { table: "vendor_contacts", column: "vendor_id" },
];

async function rewriteRefs(
  sql: any, tenantSlug: string,
  refs: { table: string; column: string }[],
  sourceId: string, targetId: string
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const ref of refs) {
    // Table/column may not exist in this deployment — skip those. A real
    // update error must surface: swallowing it inside the transaction would
    // abort the merge silently.
    const present = await db.query(
      `select 1 from information_schema.columns
       where table_schema = current_schema() and table_name = $1 and column_name = $2`,
      [ref.table, ref.column]
    );
    if (!present.rows.length) continue;
    const res = await db.query(
      `update ${ref.table} set ${ref.column} = $1
       where ${ref.column} = $2 and tenant_slug = $3`,
      [targetId, sourceId, tenantSlug]
    );
    const n = res.rowCount ?? 0;
    if (n) counts[`${ref.table}.${ref.column}`] = n;
  }
  return counts;
}

export async function mergeCustomer(input: {
  tenantSlug: string; sourceId: string; targetId: string; createdBy?: string;
}) {
  const sql = SQL;
  await ensureMergeTables(sql);
  if (input.sourceId === input.targetId) throw new Error("Cannot merge a record into itself");

  const [target] = (await sql`
    select id, name from finance_customers where id = ${input.targetId} and tenant_slug = ${input.tenantSlug}
  `) as any[];
  const [source] = (await sql`
    select id, name from finance_customers where id = ${input.sourceId} and tenant_slug = ${input.tenantSlug}
  `) as any[];
  if (!target) throw new Error("Target customer not found");
  if (!source) throw new Error("Source customer not found");

  const rewrote = await rewriteRefs(sql, input.tenantSlug, CUSTOMER_REFS, input.sourceId, input.targetId);
  await sql`
    update finance_customers set merged_into = ${input.targetId}, updated_at = now()
    where id = ${input.sourceId} and tenant_slug = ${input.tenantSlug}
  `;
  const id = `merge_${randomUUID().slice(0, 12)}`;
  await sql`
    insert into document_merges (id, tenant_slug, doc_type, source_id, target_id, rewrote, created_by)
    values (${id}, ${input.tenantSlug}, 'customer', ${input.sourceId}, ${input.targetId},
            ${JSON.stringify(rewrote)}, ${input.createdBy ?? null})
  `;
  return { id, rewrote };
}

export async function mergeVendor(input: {
  tenantSlug: string; sourceId: string; targetId: string; createdBy?: string;
}) {
  const sql = SQL;
  await ensureMergeTables(sql);
  if (input.sourceId === input.targetId) throw new Error("Cannot merge a record into itself");

  const [target] = (await sql`
    select id, name from vendors where id = ${input.targetId} and tenant_slug = ${input.tenantSlug}
  `) as any[];
  const [source] = (await sql`
    select id, name from vendors where id = ${input.sourceId} and tenant_slug = ${input.tenantSlug}
  `) as any[];
  if (!target) throw new Error("Target vendor not found");
  if (!source) throw new Error("Source vendor not found");

  const rewrote = await rewriteRefs(sql, input.tenantSlug, VENDOR_REFS, input.sourceId, input.targetId);
  await sql`
    update vendors set merged_into = ${input.targetId}
    where id = ${input.sourceId} and tenant_slug = ${input.tenantSlug}
  `;
  const id = `merge_${randomUUID().slice(0, 12)}`;
  await sql`
    insert into document_merges (id, tenant_slug, doc_type, source_id, target_id, rewrote, created_by)
    values (${id}, ${input.tenantSlug}, 'vendor', ${input.sourceId}, ${input.targetId},
            ${JSON.stringify(rewrote)}, ${input.createdBy ?? null})
  `;
  return { id, rewrote };
}

/**
 * Ledger merge (ERPNext `ledger_merge`) — consolidates a duplicate GL account
 * into the canonical one by rewriting every line-level reference to the
 * target code/id, folding account_balances across, then marking the source
 * merged + inactive. Group accounts can't be merged (children would orphan);
 * the pair must share a root account_type or the statements break.
 */
export async function mergeAccount(input: {
  tenantSlug: string; sourceId: string; targetId: string; createdBy?: string;
}) {
  const sql = SQL;
  await ensureMergeTables(sql);
  if (input.sourceId === input.targetId) throw new Error("Cannot merge an account into itself");

  const acct = async (id: string) => ((await db.query<any>(
    `select id::text as id, coalesce(code, account_code) as code,
            coalesce(name, account_name) as name,
            coalesce(lower(type), lower(account_type)) as type,
            coalesce(metadata->>'isGroup','false') as is_group
     from chart_of_accounts
     where id::text = $1 and (tenant_slug = $2 or tenant_slug is null)`,
    [id, input.tenantSlug]
  )).rows[0]);

  const [target, source] = await Promise.all([acct(input.targetId), acct(input.sourceId)]);
  if (!target) throw new Error("Target account not found");
  if (!source) throw new Error("Source account not found");
  if (target.is_group === "true") throw new Error("Target is a group account — merge into a leaf account");
  if (source.is_group === "true") throw new Error("Source is a group account — reparent or merge its children first");
  if (source.type !== target.type) {
    throw new Error(`Account types differ (${source.type} vs ${target.type}) — merging across roots breaks the statements`);
  }

  const counts: Record<string, number> = {};
  const count = (key: string, n: number | null | undefined) => { if (n) counts[key] = n; };

  // Canonical GL lines — no tenant_slug on JEL, scope through the entry.
  // Match on code OR id: legacy-stack lines may carry only account_id.
  count("journal_entry_lines", (await db.query(
    `update journal_entry_lines l
     set account_code = $1, account_id = $2, account_name = $3
     from journal_entries j
     where (l.account_code = $4 or l.account_id = $5)
       and j.id = coalesce(l.journal_entry_id, l.entry_id)
       and j.tenant_slug = $6`,
    [target.code, target.id, target.name, source.code, input.sourceId, input.tenantSlug]
  )).rowCount);

  // Document lines referencing the account by code (no tenant column — join parent).
  count("finance_invoice_lines", (await db.query(
    `update finance_invoice_lines l set account_code = $1
     from finance_invoices i
     where l.account_code = $2 and i.id = l.invoice_id and i.tenant_slug = $3`,
    [target.code, source.code, input.tenantSlug]
  )).rowCount);
  count("bill_items", (await db.query(
    `update bill_items l set account_code = $1
     from bills b
     where l.account_code = $2 and b.id = l.bill_id and b.tenant_slug = $3`,
    [target.code, source.code, input.tenantSlug]
  )).rowCount);

  // Posting-rule overrides + budget lines (tenant-scoped).
  count("finance_posting_settings", (await db.query(
    `update finance_posting_settings set account_code = $1
     where account_code = $2 and tenant_slug = $3`,
    [target.code, source.code, input.tenantSlug]
  )).rowCount);
  // NB: budget_lines.account_id is a bigint surrogate, not the CoA uuid —
  // only the code/name carry over.
  count("budget_lines", (await db.query(
    `update budget_lines set account_code = $1, account_name = $2
     where account_code = $3 and tenant_slug = $4`,
    [target.code, target.name, source.code, input.tenantSlug]
  )).rowCount);

  // Children reparented to the target (source is a leaf so normally none).
  count("chart_of_accounts.parent_account_id", (await db.query(
    `update chart_of_accounts set parent_account_id = $1
     where parent_account_id = $2 and (tenant_slug = $3 or tenant_slug is null)`,
    [target.code, source.code, input.tenantSlug]
  )).rowCount);

  // Period balances: fold each source row into the target's (or move it when
  // no target row exists for that period) then drop the source rows.
  const sourceBalances = (await db.query<any>(
    `select * from account_balances where account_id = $1 and tenant_slug = $2`,
    [input.sourceId, input.tenantSlug]
  )).rows;
  let folded = 0;
  for (const bal of sourceBalances) {
    const merged = await db.query(
      `update account_balances
       set opening_balance = opening_balance + $1,
           period_debit = period_debit + $2,
           period_credit = period_credit + $3,
           last_updated = now()
       where account_id = $4 and tenant_slug = $5
         and fiscal_period_id is not distinct from $6`,
      [Number(bal.opening_balance ?? 0), Number(bal.period_debit ?? 0),
       Number(bal.period_credit ?? 0), input.targetId, input.tenantSlug, bal.fiscal_period_id]
    );
    if (merged.rowCount === 0) {
      await db.query(
        `update account_balances set account_id = $1 where id = $2`,
        [input.targetId, bal.id]
      );
    }
    folded++;
  }
  await db.query(
    `delete from account_balances where account_id = $1 and tenant_slug = $2`,
    [input.sourceId, input.tenantSlug]
  );
  count("account_balances", folded);

  // Source is merged, never deleted — the balance rows moved, so posting to
  // it would resurrect a phantom account. is_active=false keeps it listable
  // for audit but blocks new postings via the UI; merged_into is the trail.
  await db.query(
    `update chart_of_accounts set merged_into = $1, is_active = false, updated_at = now()
     where id = $2`,
    [input.targetId, input.sourceId]
  );

  const id = `merge_${randomUUID().slice(0, 12)}`;
  await sql`
    insert into document_merges (id, tenant_slug, doc_type, source_id, target_id, rewrote, created_by)
    values (${id}, ${input.tenantSlug}, 'account', ${input.sourceId}, ${input.targetId},
            ${JSON.stringify(counts)}, ${input.createdBy ?? null})
  `;
  return { id, rewrote: counts };
}
