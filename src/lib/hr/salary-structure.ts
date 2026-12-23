import { randomUUID } from "node:crypto";
import { sql as SQL, db } from "../sql-client";
import { ensureOnce } from "@/lib/ensure-once";

export function ensureSalaryStructureTables(...args: Parameters<typeof run>) {
  return ensureOnce("hr/salary-structure:ensure", () => run(...args));
}

async function run(sql = SQL) {
  await sql`
    create table if not exists admin_salary_structures (
      id text primary key,
      tenant_slug text not null,
      name text not null,
      grade text,
      effective_from date,
      is_active boolean not null default true,
      created_at timestamptz default now(),
      unique (tenant_slug, name)
    )
  `;
  await sql`alter table if exists admin_salary_structures add column if not exists grade text`;
  await sql`
    create table if not exists admin_salary_structure_components (
      id text primary key,
      tenant_slug text not null,
      structure_id text not null references admin_salary_structures(id) on delete cascade,
      name text not null,
      component_type text not null check (component_type in ('earning','deduction')),
      amount_type text not null default 'fixed' check (amount_type in ('fixed','percent_of_base','percent_of')),
      amount numeric(15,2) not null,
      percent_of_components jsonb,
      depends_on_payment_days boolean not null default false,
      created_at timestamptz default now()
    )
  `;
  await sql`alter table if exists admin_salary_structure_components drop constraint if exists admin_salary_structure_components_amount_type_check`;
  await sql`alter table if exists admin_salary_structure_components add constraint admin_salary_structure_components_amount_type_check check (amount_type in ('fixed','percent_of_base','percent_of'))`;
  await sql`alter table if exists admin_salary_structure_components add column if not exists percent_of_components jsonb`;
  await sql`alter table if exists admin_salary_structure_components add column if not exists depends_on_payment_days boolean not null default false`;
  await sql`create index if not exists idx_ssc_structure on admin_salary_structure_components(tenant_slug, structure_id)`;
}

export async function listSalaryStructures(tenantSlug: string) {
  const sql = SQL;
  await ensureSalaryStructureTables(sql);
  const structures = (await sql`
    select * from admin_salary_structures where tenant_slug = ${tenantSlug} order by name
  `) as any[];
  const components = (await sql`
    select * from admin_salary_structure_components where tenant_slug = ${tenantSlug} order by created_at
  `) as any[];
  return structures.map((s) => ({
    id: s.id,
    name: s.name,
    grade: s.grade ?? null,
    effectiveFrom: s.effective_from,
    isActive: s.is_active,
    components: components
      .filter((c) => c.structure_id === s.id)
      .map((c) => ({
        id: c.id,
        name: c.name,
        componentType: c.component_type,
        amountType: c.amount_type,
        amount: Number(c.amount),
        percentOfComponents: (c.percent_of_components as string[] | null) ?? null,
        dependsOnPaymentDays: c.depends_on_payment_days === true,
      })),
  }));
}

export async function upsertSalaryStructure(
  tenantSlug: string,
  input: {
    id?: string;
    name: string;
    grade?: string | null;
    effectiveFrom?: string;
    isActive?: boolean;
    components: Array<{
      name: string;
      componentType: "earning" | "deduction";
      amountType?: "fixed" | "percent_of_base" | "percent_of";
      amount: number;
      percentOfComponents?: string[] | null;
      dependsOnPaymentDays?: boolean;
    }>;
  }
) {
  const sql = SQL;
  await ensureSalaryStructureTables(sql);
  const id = input.id ?? randomUUID();
  await sql`
    insert into admin_salary_structures (id, tenant_slug, name, grade, effective_from, is_active)
    values (${id}, ${tenantSlug}, ${input.name}, ${input.grade ?? null}, ${input.effectiveFrom ?? null}, ${input.isActive ?? true})
    on conflict (id) do update set
      name = excluded.name, grade = coalesce(excluded.grade, admin_salary_structures.grade),
      effective_from = excluded.effective_from, is_active = excluded.is_active
  `;
  await sql`delete from admin_salary_structure_components where tenant_slug = ${tenantSlug} and structure_id = ${id}`;
  for (const c of input.components) {
    await sql`
      insert into admin_salary_structure_components
        (id, tenant_slug, structure_id, name, component_type, amount_type, amount, percent_of_components, depends_on_payment_days)
      values (${randomUUID()}, ${tenantSlug}, ${id}, ${c.name}, ${c.componentType}, ${c.amountType ?? "fixed"}, ${c.amount},
              ${c.percentOfComponents ? JSON.stringify(c.percentOfComponents) : null}::jsonb,
              ${c.dependsOnPaymentDays ?? false})
    `;
  }
  return (await listSalaryStructures(tenantSlug)).find((s) => s.id === id);
}

/**
 * Apply a structure to employees as an effective-dated compensation
 * assignment (ERPNext Salary Structure Assignment). The structure's
 * components are expanded at payroll time by the assignment — NOT copied to
 * admin_employee_components — so structure edits take effect without
 * re-applying. Previously-copied rows with matching names are cleared to
 * prevent double counting.
 */
export async function applySalaryStructure(
  tenantSlug: string,
  structureId: string,
  employeeIds: string[],
  appliedBy?: string,
  opts?: { baseAmount?: number; variableAmount?: number; effectiveFrom?: string }
): Promise<{ applied: number } | { error: string }> {
  const sql = SQL;
  await ensureSalaryStructureTables(sql);
  const [structure] = (await sql`
    select * from admin_salary_structures where id = ${structureId} and tenant_slug = ${tenantSlug}
  `) as any[];
  if (!structure) return { error: "Salary structure not found" };

  const components = (await sql`
    select * from admin_salary_structure_components where tenant_slug = ${tenantSlug} and structure_id = ${structureId}
  `) as any[];
  if (!components.length) return { error: "Structure has no components" };

  const employees = (await db.query(
    `select id, name, coalesce(salary,0)::float as salary from admin_employees where tenant_slug = $1 and id = any($2)`,
    [tenantSlug, employeeIds]
  )).rows;
  if (!employees.length) return { error: "No matching employees" };

  const effectiveFrom = opts?.effectiveFrom ?? new Date().toISOString().slice(0, 10);
  const { assignCompensation } = await import("./compensation");

  let applied = 0;
  for (const emp of employees) {
    // Clear rows copied by earlier applies of this structure — the
    // assignment now expands them at payroll time.
    for (const c of components) {
      await sql`
        delete from admin_employee_components
        where tenant_slug = ${tenantSlug} and employee_id = ${emp.id}
          and name = ${c.name} and component_type = ${c.component_type} and is_recurring
      `;
    }
    await assignCompensation({
      tenantSlug,
      employeeId: emp.id,
      structureId,
      baseAmount: opts?.baseAmount ?? Number(emp.salary) ?? 0,
      variableAmount: opts?.variableAmount ?? 0,
      effectiveFrom,
      createdBy: appliedBy ?? "system",
    });
    applied++;
  }
  try {
    const { logAuditAction } = await import("../audit");
    await logAuditAction("salary_structure.applied", "salary_structure", structureId,
      { employeeIds, applied }, tenantSlug, undefined, appliedBy);
  } catch { /* audit must not block */ }
  return { applied };
}
