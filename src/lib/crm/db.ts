import { randomUUID } from "crypto";
import { db, sql as SQL, SqlClient, tryBlock } from "@/lib/sql-client";
import type {
  CrmLeadStage,
  CrmLeadSource,
  CrmPipelineStage,
  CrmCustomerRecord,
  CrmContactRecord,
  CrmContact,
} from "./types";
import { ensureOnce } from "@/lib/ensure-once";

/* using imported SQL */

function serializeTextArray(values?: string[] | null): string {
  if (!values || values.length === 0) {
    return "{}";
  }
  const escaped = values.map((value) => {
    const safe = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${safe}"`;
  });
  return `{${escaped.join(",")}}`;
}

export function ensureCrmTables(...args: Parameters<typeof ensureCrmTablesRun>) {
  return ensureOnce("crm/db:ensureCrmTables", () => ensureCrmTablesRun(...args));
}

async function ensureCrmTablesRun(sql: SqlClient = SQL) {
  await sql`
    create table if not exists crm_leads (
      id text primary key,
      tenant_slug text not null,
      region_id text not null,
      branch_id text not null,
      company_name text not null,
      contact_name text not null,
      contact_email text,
      contact_phone text,
      source text not null,
      stage text not null,
      score integer default 0,
      assigned_officer_id text,
      expected_value numeric,
      currency text,
      notes text,
      created_at timestamptz default now(),
      updated_at timestamptz default now()
    )
  `;

  await sql`
    create table if not exists crm_deals (
      id text primary key,
      tenant_slug text not null,
      customer_id text,
      lead_id text,
      stage text not null,
      value numeric not null,
      currency text not null,
      probability integer,
      expected_close date,
      assigned_officer_id text,
      status text default 'open',
      created_at timestamptz default now(),
      updated_at timestamptz default now()
    )
  `;

  await sql`
    create table if not exists crm_customers (
      id text primary key,
      tenant_slug text not null,
      region_id text not null,
      branch_id text not null,
      name text not null,
      primary_contact jsonb,
      status text,
      created_at timestamptz default now(),
      updated_at timestamptz default now()
    )
  `;

  await sql`
    create table if not exists crm_contacts (
      id text primary key,
      tenant_slug text not null,
      company text not null,
      contact_name text not null,
      contact_email text,
      contact_phone text,
      source text,
      status text default 'New',
      tags text[] default array[]::text[],
      imported_at timestamptz default now(),
      created_at timestamptz default now(),
      updated_at timestamptz default now()
    )
  `;

  await sql`
    create table if not exists crm_conversions (
      id text primary key,
      tenant_slug text not null,
      lead_id text not null,
      customer_id text,
      source_stage text,
      converted_at timestamptz default now()
    )
  `;

  await sql`
    create table if not exists crm_activity_log (
      id text primary key,
      tenant_slug text not null,
      entity_type text not null,
      entity_id text not null,
      action text not null,
      description text,
      metadata jsonb,
      created_at timestamptz default now()
    )
  `;

  // Add linking columns (safe to run repeatedly)
  await sql`alter table crm_leads add column if not exists contact_id text`;
  await sql`alter table crm_customers add column if not exists converted_from_lead_id text`;
  await sql`alter table crm_deals add column if not exists contact_id text`;
  await sql`alter table crm_deals add column if not exists name text`;
  await sql`alter table crm_deals add column if not exists lost_reason text`;
  await sql`alter table crm_leads add column if not exists lead_source_id text`;

  // Add created_by columns for ownership tracking (employee portal CRM)
  await sql`alter table crm_leads add column if not exists created_by text`;
  await sql`alter table crm_contacts add column if not exists created_by text`;
  await sql`alter table crm_deals add column if not exists created_by text`;

  // Opportunity/deal line items — product-level breakdown of deal value.
  await sql`
    create table if not exists crm_deal_items (
      id text primary key,
      tenant_slug text not null,
      deal_id text not null references crm_deals(id) on delete cascade,
      sku text,
      description text not null,
      quantity numeric not null default 1,
      unit_price numeric not null default 0,
      amount numeric not null default 0,
      created_at timestamptz default now()
    )
  `;
  await sql`create index if not exists idx_crm_deal_items_deal on crm_deal_items(tenant_slug, deal_id)`;
}

// ---------------------------------------------------------------------------
// Deal line items (ERPNext "Opportunity Items")
// ---------------------------------------------------------------------------

export async function listDealItems(dealId: string, tenantSlug: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const rows = (await sql`
    select * from crm_deal_items where deal_id = ${dealId} and tenant_slug = ${tenantSlug} order by created_at
  `) as any[];
  return rows.map((r) => ({
    id: r.id,
    sku: r.sku,
    description: r.description,
    quantity: Number(r.quantity),
    unitPrice: Number(r.unit_price),
    amount: Number(r.amount),
  }));
}

export async function setDealItems(
  dealId: string,
  tenantSlug: string,
  items: Array<{ sku?: string; description: string; quantity: number; unitPrice: number }>
) {
  const sql = SQL;
  await ensureCrmTables(sql);
  await sql`delete from crm_deal_items where deal_id = ${dealId} and tenant_slug = ${tenantSlug}`;
  for (const it of items) {
    await sql`
      insert into crm_deal_items (id, tenant_slug, deal_id, sku, description, quantity, unit_price, amount)
      values (${randomUUID()}, ${tenantSlug}, ${dealId}, ${it.sku ?? null}, ${it.description},
              ${it.quantity}, ${it.unitPrice}, ${it.quantity * it.unitPrice})
    `;
  }
  return listDealItems(dealId, tenantSlug);
}

export async function insertCustomer(row: {
  tenantSlug: string;
  regionId: string;
  branchId: string;
  name: string;
  primaryContact?: Record<string, unknown>;
  status?: string;
  convertedFromLeadId?: string;
}) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const id = randomUUID();
  await sql`
    insert into crm_customers (id, tenant_slug, region_id, branch_id, name, primary_contact, status, converted_from_lead_id)
    values (${id}, ${row.tenantSlug}, ${row.regionId}, ${row.branchId}, ${row.name}, ${row.primaryContact ?? null}, ${row.status ?? "active"}, ${row.convertedFromLeadId ?? null})
  `;
  const inserted = (await sql`select * from crm_customers where id = ${id} limit 1`) as CrmCustomerRecord[];

  // Customer master unification: every CRM customer also exists in
  // finance_customers so credit control, invoices, and CRM see one master.
  try {
    const { upsertCustomer } = await import("../finance/credit-control");
    await upsertCustomer({
      tenantSlug: row.tenantSlug,
      customerCode: id,
      name: row.name,
      email: (row.primaryContact?.email as string) ?? null,
    });
  } catch (err) {
    console.error("finance_customers mirror failed for crm customer", id, err);
  }

  return normalizeCustomerRow(inserted[0]);
}

export async function updateCustomer(id: string, updates: Partial<{ name: string; status: string; primaryContact: Record<string, unknown> }>, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  if (!updates.name && updates.status === undefined && updates.primaryContact === undefined) {
    const row = (await sql`select * from crm_customers where id = ${id} limit 1`) as CrmCustomerRecord[];
    return row.length ? normalizeCustomerRow(row[0]) : null;
  }

  const updated = (await sql`
    update crm_customers
    set
      name = coalesce(${updates.name ?? null}, name),
      status = coalesce(${updates.status ?? null}, status),
      primary_contact = coalesce(${updates.primaryContact ?? null}, primary_contact),
      updated_at = now()
    where id = ${id}
    ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
    returning *
  `) as CrmCustomerRecord[];
  return updated.length ? normalizeCustomerRow(updated[0]) : null;
}

export async function listCustomers(filters: { tenantSlug: string; regionId?: string | null; limit?: number }) {
  const sql = SQL;
  await ensureCrmTables(sql);
  
  const limit = filters.limit ? Math.min(Math.max(filters.limit, 1), 100) : 50;
  
  let rows: CrmCustomerRecord[];
  if (filters.regionId) {
    rows = (await sql`
      select * from crm_customers
      where tenant_slug = ${filters.tenantSlug}
      and region_id = ${filters.regionId}
      order by created_at desc
      limit ${limit}
    `) as CrmCustomerRecord[];
  } else {
    rows = (await sql`
      select * from crm_customers
      where tenant_slug = ${filters.tenantSlug}
      order by created_at desc
      limit ${limit}
    `) as CrmCustomerRecord[];
  }
  
  return rows.map(normalizeCustomerRow);
}

export async function countCustomers(filters: { tenantSlug: string; regionId?: string | null }) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const params: any[] = [filters.tenantSlug];
  let query = `select count(*)::int as cnt from crm_customers where tenant_slug = $1`;
  if (filters.regionId) {
    params.push(filters.regionId);
    query += ` and region_id = $${params.length}`;
  }
  const rows = (await db.query(query, params)).rows as any[];
  return rows.length ? Number(rows[0].cnt) : 0;
}

function normalizeCustomerRow(row: CrmCustomerRecord & { converted_from_lead_id?: string }) {
  return {
    id: row.id,
    tenantSlug: row.tenant_slug,
    regionId: row.region_id,
    branchId: row.branch_id,
    name: row.name,
    primaryContact: row.primary_contact,
    status: row.status,
    convertedFromLeadId: (row as any).converted_from_lead_id as string | null ?? null,
    createdAt: row.created_at,
  };
}

function normalizeContactRow(row: CrmContactRecord): CrmContact {
  return {
    id: row.id,
    tenantSlug: row.tenant_slug,
    company: row.company,
    contactName: row.contact_name,
    contactEmail: row.contact_email,
    contactPhone: row.contact_phone,
    source: row.source,
    status: row.status,
    tags: Array.isArray(row.tags) ? row.tags : row.tags ? [row.tags].flat() : [],
    importedAt: row.imported_at ?? row.created_at,
    createdBy: (row as any).created_by as string | null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function insertContact(row: {
  tenantSlug: string;
  company: string;
  contactName: string;
  contactEmail?: string | null;
  contactPhone?: string | null;
  source?: string | null;
  status?: string | null;
  tags?: string[];
  importedAt?: string;
  createdBy?: string;
}) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const id = randomUUID();
  const tagsLiteral = serializeTextArray(row.tags);
  const inserted = (await sql`
    insert into crm_contacts (
      id,
      tenant_slug,
      company,
      contact_name,
      contact_email,
      contact_phone,
      source,
      status,
      tags,
      imported_at,
      created_by
    ) values (
      ${id},
      ${row.tenantSlug},
      ${row.company},
      ${row.contactName},
      ${row.contactEmail ?? null},
      ${row.contactPhone ?? null},
      ${row.source ?? "CSV import"},
      ${row.status ?? "New"},
      ${tagsLiteral}::text[],
      ${row.importedAt ?? null},
      ${row.createdBy ?? null}
    )
    returning *
  `) as CrmContactRecord[];
  return normalizeContactRow(inserted[0]);
}

export async function insertContacts(rows: Array<Parameters<typeof insertContact>[0]>) {
  const inserted: CrmContact[] = [];
  for (const row of rows) {
    inserted.push(await insertContact(row));
  }
  return inserted;
}

export async function listContacts(filters: { tenantSlug: string; tag?: string | null; limit?: number; offset?: number; createdBy?: string }) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);
  const tagFilter = filters.tag?.trim() || null;

  const params: Array<string | number> = [filters.tenantSlug];
  let query = `
    select *
    from crm_contacts
    where tenant_slug = $1
  `;

  if (filters.createdBy) {
    params.push(filters.createdBy);
    query += ` and created_by = $${params.length}`;
  }

  if (tagFilter) {
    params.push(tagFilter);
    query += ` and array_position(coalesce(tags, array[]::text[]), $${params.length}) is not null`;
  }

  query += `
    order by imported_at desc nulls last, created_at desc
    limit ${limit}
    offset ${offset}
  `;

  const rows = (await db.query(query, params)).rows as CrmContactRecord[];
  return rows.map(normalizeContactRow);
}

export async function countContacts(filters: { tenantSlug: string; tag?: string | null; createdBy?: string }) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const params: any[] = [filters.tenantSlug];
  let query = `select count(*)::int as cnt from crm_contacts where tenant_slug = $1`;
  if (filters.createdBy) {
    params.push(filters.createdBy);
    query += ` and created_by = $${params.length}`;
  }
  if (filters.tag) {
    params.push(filters.tag);
    query += ` and array_position(coalesce(tags, array[]::text[]), $${params.length}) is not null`;
  }
  const rows = (await db.query(query, params)).rows as any[];
  return rows.length ? Number(rows[0].cnt) : 0;
}

export async function updateContact(
  id: string,
  updates: Partial<{
    company: string;
    contactName: string;
    status: string | null;
    tags: string[];
    contactEmail: string | null;
    contactPhone: string | null;
    source: string | null;
  }>,
  tenantSlug?: string
) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const tagsLiteral = updates.tags ? serializeTextArray(updates.tags) : null;
  if (
    updates.company === undefined &&
    updates.contactName === undefined &&
    updates.status === undefined &&
    updates.tags === undefined &&
    updates.contactEmail === undefined &&
    updates.contactPhone === undefined &&
    updates.source === undefined
  ) {
    const row = (await sql`select * from crm_contacts where id = ${id} limit 1`) as CrmContactRecord[];
    return row.length ? normalizeContactRow(row[0]) : null;
  }

  const updated = (await sql`
    update crm_contacts
    set
      company = coalesce(${updates.company ?? null}, company),
      contact_name = coalesce(${updates.contactName ?? null}, contact_name),
      status = coalesce(${updates.status ?? null}, status),
      tags = coalesce(${tagsLiteral ? sql`${tagsLiteral}::text[]` : null}, tags),
      contact_email = coalesce(${updates.contactEmail ?? null}, contact_email),
      contact_phone = coalesce(${updates.contactPhone ?? null}, contact_phone),
      source = coalesce(${updates.source ?? null}, source),
      updated_at = now()
    where id = ${id}
    ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
    returning *
  `) as CrmContactRecord[];
  return updated.length ? normalizeContactRow(updated[0]) : null;
}

export async function getContact(id: string, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const rows = (await sql`select * from crm_contacts where id = ${id}
    ${tenantSlug ? SQL`and tenant_slug = ${tenantSlug}` : SQL``} limit 1`) as CrmContactRecord[];
  return rows.length ? normalizeContactRow(rows[0]) : null;
}

export async function deleteContact(id: string, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const deleted = (await sql`delete from crm_contacts where id = ${id} ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``} returning id`) as any[];
  return deleted.length > 0;
}

export async function insertDeal(row: {
  tenantSlug: string;
  customerId?: string;
  leadId?: string;
  contactId?: string;
  name?: string;
  stage: CrmPipelineStage;
  value: number;
  currency?: string;
  probability?: number;
  expectedClose?: string;
  assignedOfficerId?: string;
  status?: string;
  createdBy?: string;
}) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const id = randomUUID();
  const inserted = await sql`
    insert into crm_deals (
      id, tenant_slug, customer_id, lead_id, contact_id, name, stage, value, currency, probability, expected_close, assigned_officer_id, status, created_by
    ) values (
      ${id}, ${row.tenantSlug}, ${row.customerId ?? null}, ${row.leadId ?? null}, ${row.contactId ?? null},
      ${row.name ?? null}, ${row.stage}, ${row.value}, ${row.currency ?? "₦"},
      ${row.probability ?? null}, ${row.expectedClose ?? null}, ${row.assignedOfficerId ?? null}, ${row.status ?? "open"},
      ${row.createdBy ?? null}
    )
    returning *
  `;
  return normalizeDealRow((inserted as any[])[0]);
}

export async function updateDeal(id: string, updates: Partial<{
  stage: CrmPipelineStage;
  probability: number;
  assignedOfficerId: string;
  status: string;
  value: number;
  currency: string;
  expectedClose: string | null;
  lostReason: string | null;
}>, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const hasUpdates = Object.values(updates).some((v) => v !== undefined);
  if (!hasUpdates) {
    const row = (await sql`select * from crm_deals where id = ${id} limit 1`) as Record<string, unknown>[];
    return row.length ? normalizeDealRow(row[0]) : null;
  }

  const sets: string[] = [];
  const values: any[] = [];
  let idx = 1;
  if (typeof updates.stage !== "undefined") {
    sets.push(`stage = $${idx++}`);
    values.push(updates.stage);
  }
  if (typeof updates.probability !== "undefined") {
    sets.push(`probability = $${idx++}`);
    values.push(updates.probability);
  }
  if (typeof updates.assignedOfficerId !== "undefined") {
    sets.push(`assigned_officer_id = $${idx++}`);
    values.push(updates.assignedOfficerId);
  }
  if (typeof updates.status !== "undefined") {
    sets.push(`status = $${idx++}`);
    values.push(updates.status);
  }
  if (typeof updates.value !== "undefined") {
    sets.push(`value = $${idx++}`);
    values.push(updates.value);
  }
  if (typeof updates.currency !== "undefined") {
    sets.push(`currency = $${idx++}`);
    values.push(updates.currency);
  }
  if (typeof updates.expectedClose !== "undefined") {
    sets.push(`expected_close = $${idx++}`);
    values.push(updates.expectedClose);
  }
  if (typeof updates.lostReason !== "undefined") {
    sets.push(`lost_reason = $${idx++}`);
    values.push(updates.lostReason);
  }
  sets.push(`updated_at = now()`);
  let query = `update crm_deals set ${sets.join(", ")} where id = $${idx++}`;
  values.push(id);
  if (tenantSlug) {
    query += ` and tenant_slug = $${idx++}`;
    values.push(tenantSlug);
  }
  query += ` returning *`;
  const updated = (await db.query(query, values)).rows as Record<string, unknown>[];
  return updated.length ? normalizeDealRow(updated[0]) : null;
}

export async function listDeals(filters: Partial<{ tenantSlug: string; customerId?: string; leadId?: string; stage?: string; limit?: number; offset?: number; createdBy?: string }>) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const params: any[] = [];
  let idx = 1;
  let where = "where 1=1";
  if (filters.tenantSlug) {
    params.push(filters.tenantSlug);
    where += ` and tenant_slug = $${idx++}`;
  }
  if (filters.customerId) {
    params.push(filters.customerId);
    where += ` and customer_id = $${idx++}`;
  }
  if (filters.leadId) {
    params.push(filters.leadId);
    where += ` and lead_id = $${idx++}`;
  }
  if (filters.stage) {
    params.push(filters.stage);
    where += ` and stage = $${idx++}`;
  }
  if (filters.createdBy) {
    params.push(filters.createdBy);
    where += ` and created_by = $${idx++}`;
  }
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);
  const baseWhere = where;
  const query = `
    select d.*, l.company_name as lead_name, c.name as customer_name
    from crm_deals d
    left join crm_leads l on l.tenant_slug = d.tenant_slug and l.id = d.lead_id
    left join crm_customers c on c.tenant_slug = d.tenant_slug and c.id = d.customer_id
    ${baseWhere.replace(/\b(tenant_slug|customer_id|lead_id|stage|created_by)\b/g, "d.$1")}
    order by d.created_at desc limit ${limit} offset ${offset}`;
  const rows = (await db.query(query, params)).rows as any[];
  return rows.map((r) => ({
    ...normalizeDealRow(r),
    leadName: (r.lead_name as string | null) ?? null,
    customerName: (r.customer_name as string | null) ?? null,
  }));
}

/**
 * Aggregate closed-lost deals by reason for the dashboard's lostReasons chart.
 */
export async function lostReasonSummary(tenantSlug: string, createdBy?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const params: any[] = [tenantSlug];
  let extra = "";
  if (createdBy) {
    params.push(createdBy);
    extra = ` and created_by = $2`;
  }
  const rows = (await db.query(
    `select coalesce(lost_reason, 'Unspecified') as reason, count(*)::int as count
     from crm_deals
     where tenant_slug = $1 and stage = 'closed_lost'${extra}
     group by 1 order by count desc limit 10`,
    params
  )).rows as { reason: string; count: number }[];
  return rows;
}

export async function countDeals(filters: Partial<{ tenantSlug: string; customerId?: string; leadId?: string; stage?: string; createdBy?: string }>) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const params: any[] = [];
  let idx = 1;
  let where = "where 1=1";
  if (filters.tenantSlug) {
    params.push(filters.tenantSlug);
    where += ` and tenant_slug = $${idx++}`;
  }
  if (filters.customerId) {
    params.push(filters.customerId);
    where += ` and customer_id = $${idx++}`;
  }
  if (filters.leadId) {
    params.push(filters.leadId);
    where += ` and lead_id = $${idx++}`;
  }
  if (filters.stage) {
    params.push(filters.stage);
    where += ` and stage = $${idx++}`;
  }
  if (filters.createdBy) {
    params.push(filters.createdBy);
    where += ` and created_by = $${idx++}`;
  }
  const query = `select count(*)::int as cnt from crm_deals ${where}`;
  const rows = (await db.query(query, params)).rows as any[];
  return rows.length ? Number(rows[0].cnt) : 0;
}

export async function deleteDeal(id: string, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const deleted = (await sql`delete from crm_deals where id = ${id} ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``} returning id`) as any[];
  return deleted.length > 0;
}

export async function getDeal(id: string, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const rows = (await sql`select * from crm_deals where id = ${id}
    ${tenantSlug ? SQL`and tenant_slug = ${tenantSlug}` : SQL``} limit 1`) as any[];
  return rows.length ? normalizeDealRow(rows[0]) : null;
}

export async function insertLead(row: {
  tenantSlug: string;
  regionId: string;
  branchId: string;
  companyName: string;
  contactName: string;
  contactEmail?: string;
  contactPhone?: string;
  source: CrmLeadSource;
  stage: CrmLeadStage;
  assignedOfficerId?: string;
  expectedValue?: number;
  currency?: string;
  notes?: string;
  contactId?: string;
  createdBy?: string;
}) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const id = randomUUID();

  // Link the free-text source to the tenant's revops_lead_sources catalog so
  // RevOps ROI attribution can join leads → sources → campaigns.
  let leadSourceId: string | null = null;
  if (row.source) {
    try {
await tryBlock(async () => {
      const src = (await db.query(
        `select id from revops_lead_sources
         where tenant_slug = $1 and (lower(name) = lower($2) or channel = $2)
         order by case when lower(name) = lower($2) then 0 else 1 end limit 1`,
        [row.tenantSlug, String(row.source)]
      )).rows;
      leadSourceId = src[0]?.id ?? null;
    
});
} catch {
      // revops tables may not exist yet — the source text still stands alone
    }
  }

  const inserted = await sql`
    insert into crm_leads (
      id, tenant_slug, region_id, branch_id, company_name, contact_name, contact_email, contact_phone,
      source, stage, score, assigned_officer_id, expected_value, currency, notes, contact_id, created_by, lead_source_id
    ) values (
      ${id}, ${row.tenantSlug}, ${row.regionId}, ${row.branchId}, ${row.companyName}, ${row.contactName},
      ${row.contactEmail ?? null}, ${row.contactPhone ?? null}, ${row.source}, ${row.stage}, 0,
      ${row.assignedOfficerId ?? null}, ${row.expectedValue ?? null}, ${row.currency ?? "₦"}, ${row.notes ?? null},
      ${row.contactId ?? null}, ${row.createdBy ?? null}, ${leadSourceId}
    )
    returning *
  `;
  return normalizeLeadRow((inserted as any[])[0]);
}

export async function updateLead(id: string, updates: Partial<{
  companyName: string;
  contactName: string;
  contactEmail: string | null;
  contactPhone: string | null;
  source: CrmLeadSource;
  stage: CrmLeadStage;
  score: number;
  assignedOfficerId: string | null;
  expectedValue: number | null;
  currency: string;
  notes: string;
}>, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const hasUpdates = Object.values(updates).some((v) => v !== undefined);
  if (!hasUpdates) {
    const row = (await sql`select * from crm_leads where id = ${id} limit 1`) as Record<string, unknown>[];
    return row.length ? normalizeLeadRow(row[0]) : null;
  }

  const sets: string[] = [];
  const values: any[] = [];
  let idx = 1;
  if (typeof updates.companyName !== "undefined") {
    sets.push(`company_name = $${idx++}`);
    values.push(updates.companyName);
  }
  if (typeof updates.contactName !== "undefined") {
    sets.push(`contact_name = $${idx++}`);
    values.push(updates.contactName);
  }
  if (typeof updates.contactEmail !== "undefined") {
    sets.push(`contact_email = $${idx++}`);
    values.push(updates.contactEmail);
  }
  if (typeof updates.contactPhone !== "undefined") {
    sets.push(`contact_phone = $${idx++}`);
    values.push(updates.contactPhone);
  }
  if (typeof updates.source !== "undefined") {
    sets.push(`source = $${idx++}`);
    values.push(updates.source);
  }
  if (typeof updates.stage !== "undefined") {
    sets.push(`stage = $${idx++}`);
    values.push(updates.stage);
  }
  if (typeof updates.score !== "undefined") {
    sets.push(`score = $${idx++}`);
    values.push(updates.score);
  }
  if (typeof updates.assignedOfficerId !== "undefined") {
    sets.push(`assigned_officer_id = $${idx++}`);
    values.push(updates.assignedOfficerId);
  }
  if (typeof updates.expectedValue !== "undefined") {
    sets.push(`expected_value = $${idx++}`);
    values.push(updates.expectedValue);
  }
  if (typeof updates.currency !== "undefined") {
    sets.push(`currency = $${idx++}`);
    values.push(updates.currency);
  }
  if (typeof updates.notes !== "undefined") {
    sets.push(`notes = $${idx++}`);
    values.push(updates.notes);
  }
  sets.push(`updated_at = now()`);
  let query = `update crm_leads set ${sets.join(", ")} where id = $${idx++}`;
  values.push(id);
  if (tenantSlug) {
    query += ` and tenant_slug = $${idx++}`;
    values.push(tenantSlug);
  }
  query += ` returning *`;
  const updated = (await db.query(query, values)).rows as Record<string, unknown>[];
  return updated.length ? normalizeLeadRow(updated[0]) : null;
}

export async function deleteLead(id: string, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const deleted = (await sql`delete from crm_leads where id = ${id} ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``} returning id`) as any[];
  return deleted.length > 0;
}

export async function getLead(id: string, tenantSlug?: string) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const rows = (await sql`select * from crm_leads where id = ${id}
    ${tenantSlug ? SQL`and tenant_slug = ${tenantSlug}` : SQL``} limit 1`) as any[];
  return rows.length ? normalizeLeadRow(rows[0]) : null;
}

export async function listLeads(filters: Partial<{ tenantSlug: string; regionId: string; branchId: string; salesOfficerId: string; stage: string; source: string; search: string; limit: number; offset: number; createdBy: string }>) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const params: any[] = [];
  let idx = 1;
  let where = "where 1=1";
  if (filters.tenantSlug) {
    params.push(filters.tenantSlug);
    where += ` and tenant_slug = $${idx++}`;
  }
  if (filters.regionId) {
    params.push(filters.regionId);
    where += ` and region_id = $${idx++}`;
  }
  if (filters.branchId) {
    params.push(filters.branchId);
    where += ` and branch_id = $${idx++}`;
  }
  if (filters.salesOfficerId) {
    params.push(filters.salesOfficerId);
    where += ` and assigned_officer_id = $${idx++}`;
  }
  if (filters.createdBy) {
    params.push(filters.createdBy);
    where += ` and created_by = $${idx++}`;
  }
  if (filters.stage) {
    params.push(filters.stage);
    where += ` and stage = $${idx++}`;
  }
  if (filters.source) {
    params.push(filters.source);
    where += ` and source = $${idx++}`;
  }
  if (filters.search) {
    const searchPattern = `%${filters.search}%`;
    params.push(searchPattern);
    const searchIdx = idx++;
    where += ` and (contact_name ilike $${searchIdx} or company_name ilike $${searchIdx} or contact_email ilike $${searchIdx})`;
  }
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);

  const query = `
    select * from crm_leads
    ${where}
    order by created_at desc
    limit ${limit} offset ${offset}
  `;

  const rows = (await db.query(query, params)).rows as any[];
  return rows.map(normalizeLeadRow);
}

export async function countLeads(filters: Partial<{ tenantSlug: string; regionId: string; branchId: string; salesOfficerId: string; stage: string; source: string; search: string; createdBy: string }>) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const params: any[] = [];
  let idx = 1;
  let where = "where 1=1";
  if (filters.tenantSlug) {
    params.push(filters.tenantSlug);
    where += ` and tenant_slug = $${idx++}`;
  }
  if (filters.regionId) {
    params.push(filters.regionId);
    where += ` and region_id = $${idx++}`;
  }
  if (filters.branchId) {
    params.push(filters.branchId);
    where += ` and branch_id = $${idx++}`;
  }
  if (filters.salesOfficerId) {
    params.push(filters.salesOfficerId);
    where += ` and assigned_officer_id = $${idx++}`;
  }
  if (filters.createdBy) {
    params.push(filters.createdBy);
    where += ` and created_by = $${idx++}`;
  }
  if (filters.stage) {
    params.push(filters.stage);
    where += ` and stage = $${idx++}`;
  }
  if (filters.source) {
    params.push(filters.source);
    where += ` and source = $${idx++}`;
  }
  if (filters.search) {
    const searchPattern = `%${filters.search}%`;
    params.push(searchPattern);
    const searchIdx = idx++;
    where += ` and (contact_name ilike $${searchIdx} or company_name ilike $${searchIdx} or contact_email ilike $${searchIdx})`;
  }

  const query = `select count(*)::int as cnt from crm_leads ${where}`;
  const rows = (await db.query(query, params)).rows as any[];
  return rows.length ? Number(rows[0].cnt) : 0;
}

function normalizeLeadRow(row: any) {
  return {
    id: row.id as string,
    tenantSlug: row.tenant_slug as string,
    regionId: row.region_id as string,
    branchId: row.branch_id as string,
    companyName: row.company_name as string,
    contactName: row.contact_name as string,
    contactEmail: row.contact_email as string | null,
    contactPhone: row.contact_phone as string | null,
    source: row.source as CrmLeadSource,
    stage: row.stage as CrmLeadStage,
    score: Number(row.score ?? 0),
    assignedOfficerId: row.assigned_officer_id as string | null,
    expectedValue: row.expected_value !== null && row.expected_value !== undefined ? Number(row.expected_value) : null,
    currency: row.currency as string,
    notes: row.notes as string | null,
    contactId: (row.contact_id as string | null) ?? null,
    createdBy: (row.created_by as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function normalizeDealRow(row: any) {
  return {
    id: row.id as string,
    tenantSlug: row.tenant_slug as string,
    customerId: row.customer_id as string | null,
    leadId: row.lead_id as string | null,
    contactId: (row.contact_id as string | null) ?? null,
    name: (row.name as string | null) ?? null,
    stage: row.stage as CrmPipelineStage,
    value: row.value ? Number(row.value) : 0,
    currency: row.currency as string,
    probability: row.probability !== null && row.probability !== undefined ? Number(row.probability) : null,
    expectedClose: row.expected_close as string | null,
    assignedOfficerId: row.assigned_officer_id as string | null,
    status: row.status as string,
    lostReason: (row.lost_reason as string | null) ?? null,
    createdBy: (row.created_by as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

// ---------------------------------------------------------------------------
// Conversions (lead → customer analytics)
// ---------------------------------------------------------------------------

export async function recordConversion(params: {
  tenantSlug: string;
  leadId: string;
  customerId?: string;
  sourceStage?: string;
}) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const id = randomUUID();
  await sql`
    insert into crm_conversions (id, tenant_slug, lead_id, customer_id, source_stage, converted_at)
    values (${id}, ${params.tenantSlug}, ${params.leadId}, ${params.customerId ?? null}, ${params.sourceStage ?? null}, now())
  `;
  return id;
}

export async function getConversionStats(params: { tenantSlug: string; days?: number }) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const since = new Date();
  since.setDate(since.getDate() - (params.days ?? 30));
  const isoSince = since.toISOString();

  const totalConvertedResult = (await sql`
    select count(*)::int as cnt from crm_conversions
    where tenant_slug = ${params.tenantSlug}
  `) as any[];
  const totalConverted = totalConvertedResult[0]?.cnt ?? 0;

  const recentConvertedResult = (await sql`
    select count(*)::int as cnt from crm_conversions
    where tenant_slug = ${params.tenantSlug}
    and converted_at >= ${isoSince}
  `) as any[];
  const recentConverted = recentConvertedResult[0]?.cnt ?? 0;

  const totalLeadsResult = (await sql`
    select count(*)::int as cnt from crm_leads
    where tenant_slug = ${params.tenantSlug}
  `) as any[];
  const totalLeads = totalLeadsResult[0]?.cnt ?? 0;

  const conversionRate = totalLeads > 0 ? Math.round((totalConverted / totalLeads) * 10000) / 100 : 0;

  return {
    totalConverted,
    recentConverted,
    totalLeads,
    conversionRate,
  };
}

export async function listConversions(params: { tenantSlug: string; limit?: number }) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const limit = Math.min(Math.max(params.limit ?? 10, 1), 100);
  const rows = (await sql`
    select * from crm_conversions
    where tenant_slug = ${params.tenantSlug}
    order by converted_at desc
    limit ${limit}
  `) as any[];
  return rows.map(normalizeConversionRow);
}

function normalizeConversionRow(row: any) {
  return {
    id: row.id as string,
    tenantSlug: row.tenant_slug as string,
    leadId: row.lead_id as string,
    customerId: row.customer_id as string | null,
    sourceStage: row.source_stage as string | null,
    convertedAt: row.converted_at as string,
  };
}

// ---------------------------------------------------------------------------
// Activity Log
// ---------------------------------------------------------------------------

export async function logActivity(params: {
  tenantSlug: string;
  entityType: "lead" | "contact" | "customer" | "deal" | "conversion";
  entityId: string;
  action: string;
  description?: string;
  metadata?: Record<string, unknown>;
}) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const id = randomUUID();
  await sql`
    insert into crm_activity_log (id, tenant_slug, entity_type, entity_id, action, description, metadata)
    values (${id}, ${params.tenantSlug}, ${params.entityType}, ${params.entityId}, ${params.action},
      ${params.description ?? null}, ${params.metadata ? JSON.stringify(params.metadata) : null})
  `;
  return id;
}

export async function listActivities(params: { tenantSlug: string; limit?: number; entityType?: string; entityId?: string }) {
  const sql = SQL;
  await ensureCrmTables(sql);
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
  if (params.entityType && params.entityId) {
    const rows = (await sql`
      select * from crm_activity_log
      where tenant_slug = ${params.tenantSlug} and entity_type = ${params.entityType} and entity_id = ${params.entityId}
      order by created_at desc limit ${limit}
    `) as any[];
    return rows.map(normalizeActivityRow);
  }
  const rows = (await sql`
    select * from crm_activity_log
    where tenant_slug = ${params.tenantSlug}
    order by created_at desc limit ${limit}
  `) as any[];
  return rows.map(normalizeActivityRow);
}

function normalizeActivityRow(row: any) {
  return {
    id: row.id as string,
    tenantSlug: row.tenant_slug as string,
    entityType: row.entity_type as string,
    entityId: row.entity_id as string,
    action: row.action as string,
    description: row.description as string | null,
    metadata: row.metadata as Record<string, unknown> | null,
    createdAt: row.created_at as string,
  };
}
