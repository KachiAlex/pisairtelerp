import { randomUUID } from "node:crypto";
import { sql as SQL } from "../sql-client";
import { ensureOnce } from "@/lib/ensure-once";

export function ensureRegisterTables(...args: Parameters<typeof ensureRun>) {
  return ensureOnce("pos/registers:ensure", () => ensureRun(...args));
}

async function ensureRun(sql = SQL) {
  await sql`
    create table if not exists pos_registers (
      id text primary key,
      tenant_slug text not null,
      code text not null,
      name text not null,
      warehouse_id text,
      branch_id text,
      is_active boolean not null default true,
      created_at timestamptz not null default now(),
      unique (tenant_slug, code)
    )
  `;
  await sql`alter table if exists pos_registers add column if not exists branch_id text`;
  await sql`alter table if exists pos_registers add column if not exists allowed_tenders jsonb`;
}

export interface PosRegister {
  id: string;
  code: string;
  name: string;
  warehouseId: string | null;
  branchId: string | null;
  /** Payment methods this station accepts (ERPNext POS Profile payments).
   *  null/empty = all methods allowed. */
  allowedTenders: string[] | null;
  isActive: boolean;
  createdAt: string;
}

function normalize(r: any): PosRegister {
  const raw = r.allowed_tenders;
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    warehouseId: r.warehouse_id,
    branchId: r.branch_id,
    allowedTenders: Array.isArray(raw) && raw.length ? raw.map(String) : null,
    isActive: r.is_active,
    createdAt: r.created_at,
  };
}

export async function listRegisters(tenantSlug: string, includeInactive = false): Promise<PosRegister[]> {
  const sql = SQL;
  await ensureRegisterTables(sql);
  const rows = (await sql`
    select * from pos_registers
    where tenant_slug = ${tenantSlug} and (${includeInactive} or is_active)
    order by code
  `) as any[];
  return rows.map(normalize);
}

export async function createRegister(
  tenantSlug: string,
  input: { code: string; name: string; warehouseId?: string; branchId?: string; allowedTenders?: string[] }
): Promise<PosRegister> {
  const sql = SQL;
  await ensureRegisterTables(sql);
  const branchId = await resolveRegisterBranch(tenantSlug, input.branchId);
  const id = `reg_${randomUUID().slice(0, 10)}`;
  const rows = (await sql`
    insert into pos_registers (id, tenant_slug, code, name, warehouse_id, branch_id, allowed_tenders)
    values (${id}, ${tenantSlug}, ${input.code.trim().toUpperCase()}, ${input.name.trim()}, ${input.warehouseId ?? null}, ${branchId},
            ${input.allowedTenders?.length ? JSON.stringify(input.allowedTenders) : null})
    on conflict (tenant_slug, code) do nothing
    returning *
  `) as any[];
  if (!rows.length) throw new Error(`Register code "${input.code}" already exists`);
  return normalize(rows[0]);
}

/** Resolve a branch id/code to the canonical tenant_branches id (null passes). */
async function resolveRegisterBranch(tenantSlug: string, ref?: string | null): Promise<string | null> {
  if (!ref) return null;
  const { getBranch } = await import("../finance/branches");
  const branch = await getBranch(tenantSlug, ref);
  if (!branch) throw new Error(`Unknown branch "${ref}"`);
  return branch.id;
}

export async function updateRegister(
  tenantSlug: string,
  id: string,
  input: { name?: string; warehouseId?: string | null; branchId?: string | null; allowedTenders?: string[] | null }
): Promise<PosRegister | null> {
  const sql = SQL;
  await ensureRegisterTables(sql);
  const branchId = "branchId" in input ? await resolveRegisterBranch(tenantSlug, input.branchId) : undefined;
  const rows = (await sql`
    update pos_registers set
      name = coalesce(${input.name ?? null}, name),
      warehouse_id = case when ${("warehouseId" in input)} then ${input.warehouseId ?? null} else warehouse_id end,
      branch_id = case when ${branchId !== undefined} then ${branchId ?? null} else branch_id end,
      allowed_tenders = case when ${("allowedTenders" in input)}
        then ${input.allowedTenders?.length ? JSON.stringify(input.allowedTenders) : null}
        else allowed_tenders end
    where id = ${id} and tenant_slug = ${tenantSlug}
    returning *
  `) as any[];
  return rows[0] ? normalize(rows[0]) : null;
}

export async function setRegisterActive(tenantSlug: string, id: string, active: boolean): Promise<void> {
  const sql = SQL;
  await ensureRegisterTables(sql);
  await sql`
    update pos_registers set is_active = ${active}
    where id = ${id} and tenant_slug = ${tenantSlug}
  `;
}

export async function getRegister(tenantSlug: string, registerId?: string | null): Promise<PosRegister | null> {
  if (!registerId) return null;
  const sql = SQL;
  await ensureRegisterTables(sql);
  const rows = (await sql`
    select * from pos_registers where id = ${registerId} and tenant_slug = ${tenantSlug} and is_active
  `) as any[];
  return rows[0] ? normalize(rows[0]) : null;
}
