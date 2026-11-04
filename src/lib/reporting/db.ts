import { db, sql as SQL, SqlClient, tryBlock } from "@/lib/sql-client";
import { ensureOnce } from "@/lib/ensure-once";

/* using imported SQL */

type ReportStatus = "queued" | "running" | "succeeded" | "failed";

export function ensureReportingTables(...args: Parameters<typeof ensureReportingTablesRun>) {
  return ensureOnce("reporting/db:ensureReportingTables", () => ensureReportingTablesRun(...args));
}

async function ensureReportingTablesRun(sql: SqlClient = SQL) {
  await sql`create extension if not exists "pgcrypto"`;
  await sql`
    create table if not exists reports (
      id uuid primary key default gen_random_uuid(),
      tenant_slug text not null,
      name text not null,
      report_type text not null,
      definition jsonb not null,
      filters jsonb,
      schedule text,
      enabled boolean default true,
      created_at timestamptz default now(),
      updated_at timestamptz default now()
    )
  `;

  await sql`
    create table if not exists report_jobs (
      id uuid primary key default gen_random_uuid(),
      report_id uuid not null references reports(id) on delete cascade,
      tenant_slug text not null,
      requested_by text,
      status text not null default 'queued' check (status in ('queued','running','succeeded','failed')),
      filters jsonb,
      output_location text,
      error text,
      started_at timestamptz,
      completed_at timestamptz,
      attempt_count integer not null default 0,
      created_at timestamptz default now()
    )
  `;

  await sql`alter table report_jobs add column if not exists attempt_count integer not null default 0`;
  await sql`alter table report_jobs add column if not exists output_data jsonb`;
}

export async function getReportForJob(reportId: string, tenantSlug: string, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);
  const rows = (await db.query<any>(
    `select * from reports where id = $1 and tenant_slug = $2`,
    [reportId, tenantSlug]
  )).rows;
  return rows[0] ?? null;
}

export async function updateReportJobOutput(id: string, outputData: any, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);
  await db.query(`update report_jobs set output_data = $1 where id = $2`, [JSON.stringify(outputData), id]);
}

/**
 * Enabled reports whose schedule interval has elapsed since their last job
 * (or that have never run). Schedules: daily | weekly | monthly.
 */
export async function fetchDueScheduledReports(limit = 50, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);
  const rows = (await db.query<any>(
    `select r.* from reports r
     where r.enabled = true
       and r.schedule in ('daily','weekly','monthly')
       and coalesce((
         select max(j.created_at) from report_jobs j where j.report_id = r.id
       ), 'epoch'::timestamptz) < now() - case r.schedule
         when 'daily' then interval '1 day'
         when 'weekly' then interval '7 days'
         else interval '30 days'
       end
     order by r.created_at asc
     limit $1`,
    [limit]
  )).rows;
  return rows.map((r: any) => ({
    id: r.id,
    tenantSlug: r.tenant_slug,
    name: r.name,
    reportType: r.report_type,
    definition: r.definition,
    filters: r.filters,
    schedule: r.schedule,
  }));
}

export async function listReports(tenantSlug: string, page = 1, limit = 20, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);

  const offset = (Math.max(1, page) - 1) * limit;
  const res = await db.query<any>(`select * from reports where tenant_slug = $1 order by created_at desc limit $2 offset $3`, [tenantSlug, limit, offset]);
  const rows = res.rows;
  const items = rows.map((r: any) => ({
    id: r.id,
    tenantSlug: r.tenant_slug,
    name: r.name,
    reportType: r.report_type,
    definition: r.definition,
    filters: r.filters,
    schedule: r.schedule,
    enabled: r.enabled,
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
    updatedAt: r.updated_at?.toISOString?.() ?? r.updated_at,
  }));
  // Return page data; caller may request next pages until less than limit returned
  return items;
}

function encodeCursor(row: any) {
  const ts = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
  return Buffer.from(`${ts}|${row.id}`).toString("base64");
}

function decodeCursor(cursor: string) {
  try {
    const decoded = Buffer.from(cursor, "base64").toString("utf8");
    const [ts, id] = decoded.split("|");
    return { createdAt: ts, id };
  } catch (e) {
    return null;
  }
}

export async function listReportsCursor(tenantSlug: string, cursor: string | null, limit = 20, sql: SqlClient = SQL) {
  try {
    await ensureReportingTables(sql);
  } catch (e) {
    console.warn('Unable to ensure reporting tables (dev mode without DB):', e);
    // In development without a real database, return empty list
    return { items: [], nextCursor: null };
  }
  
  try {
    let query: string;
    let params: any[];
    if (cursor) {
      const decoded = decodeCursor(cursor);
      if (!decoded) {
        // fallback to first page
        query = `select * from reports where tenant_slug = $1 order by created_at desc, id desc limit $2`;
        params = [tenantSlug, limit];
      } else {
        // For stable ordering use (created_at, id) < (cursor_ts, cursor_id) when ordering desc
        query = `select * from reports where tenant_slug = $1 and (created_at, id) < ($2::timestamptz, $3::uuid) order by created_at desc, id desc limit $4`;
        params = [tenantSlug, decoded.createdAt, decoded.id, limit];
      }
    } else {
      query = `select * from reports where tenant_slug = $1 order by created_at desc, id desc limit $2`;
      params = [tenantSlug, limit];
    }

    return await tryBlock(async () => {
      const res = await db.query<any>(query, params);
      const rows = res.rows;
      const items = rows.map((r: any) => ({
        id: r.id,
        tenantSlug: r.tenant_slug,
        name: r.name,
        reportType: r.report_type,
        definition: r.definition,
        filters: r.filters,
        schedule: r.schedule,
        enabled: r.enabled,
        createdAt: r.created_at?.toISOString?.() ?? r.created_at,
        updatedAt: r.updated_at?.toISOString?.() ?? r.updated_at,
      }));

      const nextCursor = rows.length === limit ? encodeCursor(rows[rows.length - 1]) : null;
      return { items, nextCursor };
    });
  } catch (e) {
    console.warn('Unable to query reports with cursor:', e);
    return { items: [], nextCursor: null };
  }
}

export async function createReport(input: { tenantSlug: string; name: string; reportType: string; definition: any; filters?: any; schedule?: string | null; enabled?: boolean }, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);

  const [row] = await sql`
    insert into reports (tenant_slug, name, report_type, definition, filters, schedule, enabled)
    values (${input.tenantSlug}, ${input.name}, ${input.reportType}, ${JSON.stringify(input.definition)}, ${input.filters || null}, ${input.schedule || null}, ${input.enabled ?? true})
    returning *
  ` as any[];

  return {
    id: row.id,
    tenantSlug: row.tenant_slug,
    name: row.name,
    reportType: row.report_type,
    definition: row.definition,
    filters: row.filters,
    schedule: row.schedule,
    enabled: row.enabled,
    createdAt: row.created_at?.toISOString?.() ?? row.created_at,
    updatedAt: row.updated_at?.toISOString?.() ?? row.updated_at,
  };
}

export async function updateReport(id: string, tenantSlug: string, updates: Partial<{ name: string; reportType: string; definition: any; filters: any; schedule: string | null; enabled: boolean }>, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);
  const fields: string[] = [];
  const values: any[] = [];
  const push = (frag: string, val: any) => {
    fields.push(frag);
    values.push(val);
  };
  if (updates.name !== undefined) push(`name = $${fields.length + 1}`, updates.name);
  if (updates.reportType !== undefined) push(`report_type = $${fields.length + 1}`, updates.reportType);
  if (updates.definition !== undefined) push(`definition = $${fields.length + 1}`, JSON.stringify(updates.definition));
  if (updates.filters !== undefined) push(`filters = $${fields.length + 1}`, updates.filters);
  if (updates.schedule !== undefined) push(`schedule = $${fields.length + 1}`, updates.schedule);
  if (updates.enabled !== undefined) push(`enabled = $${fields.length + 1}`, updates.enabled);

  if (fields.length === 0) {
    const [current] = await sql`select * from reports where id = ${id} and tenant_slug = ${tenantSlug} limit 1` as any[];
    return current ? mapReportRow(current) : null;
  }
  const query = `update reports set ${fields.join(", ")}, updated_at = now() where id = $${fields.length + 1} and tenant_slug = $${fields.length + 2} returning *`;
  const res = await db.query<any>(query, [...values, id, tenantSlug]);
  const row = res.rows[0];
  return row ? mapReportRow(row) : null;
}

export async function createReportJob(input: { reportId: string; tenantSlug: string; requestedBy?: string; filters?: any; status?: ReportStatus }, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);
  const insertQ = `insert into report_jobs (report_id, tenant_slug, requested_by, status, filters, started_at) values ($1, $2, $3, $4, $5, now()) returning *`;
  const res = await db.query<any>(insertQ, [input.reportId, input.tenantSlug, input.requestedBy || null, input.status || "queued", input.filters || null]);
  return res.rows[0];
}

export async function updateReportJobStatus(id: string, status: ReportStatus, output?: { location?: string; error?: string }, incrementAttempt = false, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);
  const query = `update report_jobs set ${incrementAttempt ? "attempt_count = attempt_count + 1," : ""} status = $1, output_location = $2, error = $3, completed_at = case when $1 in ('succeeded','failed') then now() else completed_at end where id = $4 returning *`;
  const params = [status, output?.location || null, output?.error || null, id];
  const res = await db.query<any>(query, params);
  return res.rows[0];
}

export async function listReportJobs(tenantSlug: string, reportId?: string, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);
  const rows = reportId
    ? (await db.query<any>(`select * from report_jobs where tenant_slug = $1 and report_id = $2 order by created_at desc`, [tenantSlug, reportId])).rows
    : (await db.query<any>(`select * from report_jobs where tenant_slug = $1 order by created_at desc`, [tenantSlug])).rows;
  return rows.map((r: any) => ({
    id: r.id,
    reportId: r.report_id,
    tenantSlug: r.tenant_slug,
    requestedBy: r.requested_by,
    status: r.status,
    filters: r.filters,
    outputLocation: r.output_location,
    error: r.error,
    startedAt: r.started_at?.toISOString?.() ?? r.started_at,
    completedAt: r.completed_at?.toISOString?.() ?? r.completed_at,
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
  }));
}

export async function fetchQueuedReportJobs(limit = 25, tenantSlug?: string, maxAttempts = 3, sql: SqlClient = SQL) {
  await ensureReportingTables(sql);
  const rows = tenantSlug
    ? (await db.query<any>(`select * from report_jobs where status = 'queued' and tenant_slug = $1 and attempt_count < $2 order by created_at asc limit $3 for update skip locked`, [tenantSlug, maxAttempts, limit])).rows
    : (await db.query<any>(`select * from report_jobs where status = 'queued' and attempt_count < $1 order by created_at asc limit $2 for update skip locked`, [maxAttempts, limit])).rows;
  return rows.map((r: any) => ({
    id: r.id,
    reportId: r.report_id,
    tenantSlug: r.tenant_slug,
    requestedBy: r.requested_by,
    status: r.status,
    filters: r.filters,
    outputLocation: r.output_location,
    error: r.error,
    attemptCount: r.attempt_count,
    startedAt: r.started_at?.toISOString?.() ?? r.started_at,
    completedAt: r.completed_at?.toISOString?.() ?? r.completed_at,
    createdAt: r.created_at?.toISOString?.() ?? r.created_at,
  }));
}

function mapReportRow(row: any) {
  return {
    id: row.id,
    tenantSlug: row.tenant_slug,
    name: row.name,
    reportType: row.report_type,
    definition: row.definition,
    filters: row.filters,
    schedule: row.schedule,
    enabled: row.enabled,
    createdAt: row.created_at?.toISOString?.() ?? row.created_at,
    updatedAt: row.updated_at?.toISOString?.() ?? row.updated_at,
  };
}
