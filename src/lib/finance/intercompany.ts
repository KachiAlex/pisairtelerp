import { randomUUID } from "crypto";

import { sql as SQL, db, withTransaction } from "../sql-client";
import { ensureOnce } from "../ensure-once";
import { GL_ACCOUNTS, postGLEntry } from "./gl";

// ---------------------------------------------------------------------------
// Intercompany: mirrored due-to/due-from journal pairs between entities
// (tenants) that share a consolidation_group. The posting entity books
// Dr 1250 IC Receivable; the counterparty books Cr 2150 IC Payable — the two
// legs cancel on consolidation (see finance/consolidation.ts eliminations).
// Canonical schema: db/migrations/20261106_intercompany.sql
// ---------------------------------------------------------------------------

export function ensureIntercompanyTables() {
  return ensureOnce("finance/intercompany:ensureTables", async () => {
    await db.query(`
      create table if not exists intercompany_transactions (
        id uuid primary key default gen_random_uuid(),
        consolidation_group text not null,
        from_tenant text not null,
        to_tenant text not null,
        amount numeric(18,2) not null,
        description text not null,
        entry_date date not null,
        from_entry_id uuid,
        to_entry_id uuid,
        from_contra_account text,
        to_contra_account text,
        status text not null default 'posted',
        created_by text,
        created_at timestamptz not null default now()
      )
    `);
    await db.query(
      `create index if not exists idx_ic_tx_group on intercompany_transactions (consolidation_group, created_at)`
    );
    await db.query(
      `create index if not exists idx_ic_tx_tenants on intercompany_transactions (from_tenant, to_tenant)`
    );
  });
}

/** Resolve the tenant's consolidation group + member slugs. Throws when the
 *  tenant is not part of a group — callers map that to a 422. */
export async function groupEntities(
  tenantSlug: string
): Promise<{ group: string; entities: string[] }> {
  const sql = SQL;
  const self = (await sql`
    select consolidation_group from tenants where slug = ${tenantSlug}
  `) as any[];
  const group = self[0]?.consolidation_group ?? null;
  if (!group) {
    throw new Error(
      `Tenant ${tenantSlug} has no consolidation_group — set it on the tenant to enable group reporting`
    );
  }
  const members = (await sql`
    select slug from tenants where consolidation_group = ${group} order by slug
  `) as any[];
  const entities = members.map((m) => m.slug);
  if (entities.length < 2) {
    throw new Error(`Consolidation group ${group} has fewer than two entities`);
  }
  return { group, entities };
}

async function accountExists(tenantSlug: string, code: string): Promise<boolean> {
  const rows = await db.query(
    `select 1 from chart_of_accounts
     where tenant_slug = $1 and coalesce(code, account_code) = $2 limit 1`,
    [tenantSlug, code]
  );
  return rows.rows.length > 0;
}

export type IntercompanyInput = {
  /** Entity that is OWED — books Dr 1250 Intercompany Receivable. */
  fromTenant: string;
  /** Entity that OWES — books Cr 2150 Intercompany Payable. */
  toTenant: string;
  amount: number;
  description: string;
  entryDate?: string;
  /** Account credited in fromTenant's books (e.g. a revenue/contra account). */
  fromContraAccount: string;
  /** Account debited in toTenant's books (e.g. an expense/asset account). */
  toContraAccount: string;
  createdBy?: string;
};

/**
 * Post the mirrored journal pair atomically — both entries commit or neither
 * does (postGLEntry joins the surrounding transaction).
 */
export async function postIntercompanyEntry(
  input: IntercompanyInput
): Promise<{ id: string; fromEntryId: string; toEntryId: string }> {
  const fromTenant = String(input.fromTenant ?? "").trim();
  const toTenant = String(input.toTenant ?? "").trim();
  const amount = Number(input.amount);
  const description = String(input.description ?? "").trim();
  const fromContra = String(input.fromContraAccount ?? "").trim();
  const toContra = String(input.toContraAccount ?? "").trim();
  const entryDate = input.entryDate ?? new Date().toISOString().slice(0, 10);

  if (!fromTenant || !toTenant) throw new Error("fromTenant and toTenant are required");
  if (fromTenant === toTenant) throw new Error("Intercompany entities must differ");
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("amount must be a positive number");
  if (!description) throw new Error("description is required");
  if (!fromContra || !toContra) throw new Error("Both contra accounts are required");

  const { group } = await groupEntities(fromTenant);
  const counterparty = await groupEntities(toTenant).catch(() => null);
  if (!counterparty || counterparty.group !== group) {
    throw new Error(`${toTenant} is not in consolidation group ${group}`);
  }

  if (!(await accountExists(fromTenant, GL_ACCOUNTS.INTERCO_RECEIVABLE))) {
    throw new Error(`${fromTenant}: account ${GL_ACCOUNTS.INTERCO_RECEIVABLE} (Intercompany Receivable) not in chart of accounts`);
  }
  if (!(await accountExists(toTenant, GL_ACCOUNTS.INTERCO_PAYABLE))) {
    throw new Error(`${toTenant}: account ${GL_ACCOUNTS.INTERCO_PAYABLE} (Intercompany Payable) not in chart of accounts`);
  }
  if (!(await accountExists(fromTenant, fromContra))) {
    throw new Error(`${fromTenant}: contra account ${fromContra} not in chart of accounts`);
  }
  if (!(await accountExists(toTenant, toContra))) {
    throw new Error(`${toTenant}: contra account ${toContra} not in chart of accounts`);
  }

  await ensureIntercompanyTables();
  const icLinkId = randomUUID();

  return withTransaction(async () => {
    const fromEntry = await postGLEntry({
      tenantSlug: fromTenant,
      entryDate,
      journalType: "SYSTEM",
      referenceType: "intercompany",
      referenceId: icLinkId,
      description: `IC ${fromTenant} → ${toTenant}: ${description}`,
      metadata: { intercompany: true, icLinkId, counterparty: toTenant },
      lines: [
        { accountCode: GL_ACCOUNTS.INTERCO_RECEIVABLE, debitAmount: amount, creditAmount: 0, description },
        { accountCode: fromContra, debitAmount: 0, creditAmount: amount, description },
      ],
    });

    const toEntry = await postGLEntry({
      tenantSlug: toTenant,
      entryDate,
      journalType: "SYSTEM",
      referenceType: "intercompany",
      referenceId: icLinkId,
      description: `IC ${fromTenant} → ${toTenant}: ${description}`,
      metadata: { intercompany: true, icLinkId, counterparty: fromTenant },
      lines: [
        { accountCode: toContra, debitAmount: amount, creditAmount: 0, description },
        { accountCode: GL_ACCOUNTS.INTERCO_PAYABLE, debitAmount: 0, creditAmount: amount, description },
      ],
    });

    const txId = randomUUID();
    await db.query(
      `insert into intercompany_transactions (
         id, consolidation_group, from_tenant, to_tenant, amount, description,
         entry_date, from_entry_id, to_entry_id, from_contra_account,
         to_contra_account, created_by
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        txId, group, fromTenant, toTenant, amount, description,
        entryDate, fromEntry.id, toEntry.id, fromContra, toContra,
        input.createdBy ?? null,
      ]
    );

    return { id: txId, fromEntryId: fromEntry.id, toEntryId: toEntry.id };
  });
}

export type IntercompanyPosition = {
  group: string;
  entities: string[];
  /** Booked IC balances per entity — receivable (Dr 1250) and payable (Cr 2150). */
  positions: Array<{ tenantSlug: string; receivable: number; payable: number; net: number }>;
  /** Group net: total receivable − total payable. Zero when every IC flow is
   *  mirrored symmetrically; non-zero flags unmirrored manual postings. */
  groupNet: number;
  transactions: Array<{
    id: string; fromTenant: string; toTenant: string; amount: number;
    description: string; entryDate: string; createdAt: string;
  }>;
};

/** IC position for the tenant's group: per-entity 1250/2150 balances, the
 *  group net (should be ~0), and the mirrored transactions on record. */
export async function intercompanyPosition(tenantSlug: string): Promise<IntercompanyPosition> {
  const { group, entities } = await groupEntities(tenantSlug);
  await ensureIntercompanyTables();
  const sql = SQL;

  const balRows = (await sql`
    select je.tenant_slug,
      sum(case when jel.account_code = ${GL_ACCOUNTS.INTERCO_RECEIVABLE}
        then coalesce(jel.debit, jel.debit_amount, 0) - coalesce(jel.credit, jel.credit_amount, 0) else 0 end) as receivable,
      sum(case when jel.account_code = ${GL_ACCOUNTS.INTERCO_PAYABLE}
        then coalesce(jel.credit, jel.credit_amount, 0) - coalesce(jel.debit, jel.debit_amount, 0) else 0 end) as payable
    from journal_entry_lines jel
    join journal_entries je on je.id = jel.journal_entry_id
    where je.tenant_slug = any(${entities})
      and jel.account_code in (${GL_ACCOUNTS.INTERCO_RECEIVABLE}, ${GL_ACCOUNTS.INTERCO_PAYABLE})
      and (je.status is null or lower(je.status) = 'posted')
    group by je.tenant_slug
  `) as any[];

  const byTenant = new Map(balRows.map((r) => [r.tenant_slug, r]));
  const positions = entities.map((slug) => {
    const r = byTenant.get(slug);
    const receivable = Number(r?.receivable ?? 0);
    const payable = Number(r?.payable ?? 0);
    return { tenantSlug: slug, receivable, payable, net: receivable - payable };
  });

  const txRows = (await sql`
    select id, from_tenant, to_tenant, amount, description, entry_date::text as entry_date, created_at
    from intercompany_transactions
    where consolidation_group = ${group}
    order by created_at desc
    limit 100
  `) as any[];

  return {
    group,
    entities,
    positions,
    groupNet: Math.round(positions.reduce((s, p) => s + p.net, 0) * 100) / 100,
    transactions: txRows.map((r) => ({
      id: r.id,
      fromTenant: r.from_tenant,
      toTenant: r.to_tenant,
      amount: Number(r.amount),
      description: r.description,
      entryDate: r.entry_date,
      createdAt: r.created_at,
    })),
  };
}
