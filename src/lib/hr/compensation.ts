import { randomUUID } from "node:crypto";
import { sql as SQL } from "../sql-client";
import { ensureHrTables } from "./db";

/**
 * Effective-dated compensation assignments — the ERPNext "Salary Structure
 * Assignment" pattern (see docs/erpnext-ref/HR-MODEL.md): each row binds an
 * employee to a salary structure plus {base, variable} amounts from
 * `effective_from`. A new assignment supersedes the previous one (status +
 * end_date stamped), preserving the full salary-change audit trail. Payroll
 * evaluates the assignment in force at the period end.
 */

export interface CompensationAssignment {
  id: string;
  tenantSlug: string;
  employeeId: string;
  structureId: string | null;
  baseAmount: number;
  variableAmount: number;
  effectiveFrom: string;
  endDate: string | null;
  status: "active" | "superseded";
  createdBy: string | null;
  createdAt: string;
}

function normalize(row: any): CompensationAssignment {
  return {
    id: row.id,
    tenantSlug: row.tenant_slug,
    employeeId: row.employee_id,
    structureId: row.structure_id ?? null,
    baseAmount: Number(row.base_amount) || 0,
    variableAmount: Number(row.variable_amount) || 0,
    effectiveFrom: row.effective_from instanceof Date ? row.effective_from.toISOString().slice(0, 10) : String(row.effective_from),
    endDate: row.end_date == null ? null : row.end_date instanceof Date ? row.end_date.toISOString().slice(0, 10) : String(row.end_date),
    status: row.status,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
  };
}

/** Assigns compensation; supersedes the current active row at effectiveFrom. */
export async function assignCompensation(params: {
  tenantSlug: string;
  employeeId: string;
  structureId?: string | null;
  baseAmount: number;
  variableAmount?: number;
  effectiveFrom: string; // YYYY-MM-DD
  createdBy?: string | null;
}): Promise<CompensationAssignment> {
  const sql = SQL;
  await ensureHrTables(sql);
  const [emp] = (await sql`
    select id from admin_employees where tenant_slug = ${params.tenantSlug} and id = ${params.employeeId} limit 1
  `) as any[];
  if (!emp) throw new Error("Employee not found");
  if (params.structureId) {
    const [s] = (await sql`
      select id from admin_salary_structures where tenant_slug = ${params.tenantSlug} and id = ${params.structureId} limit 1
    `) as any[];
    if (!s) throw new Error("Salary structure not found");
  }
  // Supersede the currently-active assignment(s). end_date = day before the
  // new effective date keeps histories contiguous without overlap.
  await sql`
    update admin_compensation_assignments
    set status = 'superseded', end_date = ${params.effectiveFrom}::date - 1
    where tenant_slug = ${params.tenantSlug} and employee_id = ${params.employeeId}
      and status = 'active' and effective_from < ${params.effectiveFrom}::date
  `;
  // A same-or-later active assignment would overlap — remove it outright
  // (reassignment replaces, it doesn't stack).
  await sql`
    delete from admin_compensation_assignments
    where tenant_slug = ${params.tenantSlug} and employee_id = ${params.employeeId}
      and status = 'active' and effective_from >= ${params.effectiveFrom}::date
  `;
  const id = randomUUID();
  const [row] = (await sql`
    insert into admin_compensation_assignments
      (id, tenant_slug, employee_id, structure_id, base_amount, variable_amount, effective_from, created_by)
    values (${id}, ${params.tenantSlug}, ${params.employeeId}, ${params.structureId ?? null},
            ${params.baseAmount}, ${params.variableAmount ?? 0}, ${params.effectiveFrom}, ${params.createdBy ?? null})
    returning *
  `) as any[];
  return normalize(row);
}

/** The assignment in force for an employee on `asOf` (YYYY-MM-DD). */
export async function getCompensationAt(
  tenantSlug: string,
  employeeId: string,
  asOf: string
): Promise<CompensationAssignment | null> {
  const sql = SQL;
  await ensureHrTables(sql);
  const [row] = (await sql`
    select * from admin_compensation_assignments
    where tenant_slug = ${tenantSlug} and employee_id = ${employeeId}
      and effective_from <= ${asOf}::date
      and (end_date is null or end_date >= ${asOf}::date)
      and status = 'active'
    order by effective_from desc
    limit 1
  `) as any[];
  return row ? normalize(row) : null;
}

/** Batch lookup for payroll generation: employee_id → in-force assignment. */
export async function getCompensationMap(
  tenantSlug: string,
  employeeIds: string[],
  asOf: string
): Promise<Map<string, CompensationAssignment>> {
  const map = new Map<string, CompensationAssignment>();
  if (!employeeIds.length) return map;
  const sql = SQL;
  await ensureHrTables(sql);
  const rows = (await sql`
    select distinct on (employee_id) *
    from admin_compensation_assignments
    where tenant_slug = ${tenantSlug} and employee_id = any(${employeeIds})
      and effective_from <= ${asOf}::date
      and (end_date is null or end_date >= ${asOf}::date)
      and status = 'active'
    order by employee_id, effective_from desc
  `) as any[];
  for (const r of rows) map.set(r.employee_id, normalize(r));
  return map;
}

export async function listCompensationHistory(
  tenantSlug: string,
  employeeId: string
): Promise<CompensationAssignment[]> {
  const sql = SQL;
  await ensureHrTables(sql);
  const rows = (await sql`
    select * from admin_compensation_assignments
    where tenant_slug = ${tenantSlug} and employee_id = ${employeeId}
    order by effective_from desc
  `) as any[];
  return rows.map(normalize);
}

// ============================================================================
// COMPONENT EVALUATION ENGINE
// ============================================================================

export interface ComponentRule {
  name: string;
  componentType: "earning" | "deduction";
  amountType: "fixed" | "percent_of_base" | "percent_of";
  amount: number;
  /** For amount_type 'percent_of': component names this applies to.
   *  Reserved: 'base' (assignment/employee base), 'variable'. */
  percentOfComponents?: string[] | null;
  /** Prorate by paymentDays / workableDays (unpaid leave, mid-period join). */
  dependsOnPaymentDays?: boolean;
}

export interface EvaluatedComponent {
  name: string;
  type: "earning" | "deduction";
  amount: number;
}

/**
 * Resolves a component set into concrete amounts. `percent_of` rows wait
 * until their referenced names resolve (multi-pass, cycle-safe); names that
 * never resolve contribute 0 and are reported as anomalies. Rows flagged
 * dependsOnPaymentDays prorate by paymentDays / workableDays.
 */
export function evaluateComponents(
  components: ComponentRule[],
  ctx: { base: number; variable: number; paymentDays?: number; workableDays?: number }
): { earnings: EvaluatedComponent[]; deductions: EvaluatedComponent[]; resolved: Map<string, number>; anomalies: string[] } {
  const earnings: EvaluatedComponent[] = [];
  const deductions: EvaluatedComponent[] = [];
  const resolved = new Map<string, number>([
    ["base", ctx.base],
    ["variable", ctx.variable],
  ]);
  const anomalies: string[] = [];
  const pending = [...components];
  const prorate =
    ctx.paymentDays != null && ctx.workableDays != null && ctx.workableDays > 0
      ? ctx.paymentDays / ctx.workableDays
      : 1;

  // Multi-pass: a percent_of row resolves once every name it references is
  // known. Cycles break out and report.
  for (let pass = 0; pass <= components.length && pending.length; pass++) {
    let progress = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const c = pending[i];
      let amount: number | null = null;
      if (c.amountType === "fixed") {
        amount = c.amount;
      } else if (c.amountType === "percent_of_base") {
        amount = (ctx.base * c.amount) / 100;
      } else {
        const refs = c.percentOfComponents ?? [];
        if (refs.length === 0) {
          anomalies.push(`${c.name}: percent_of has no referenced components — treated as 0`);
          amount = 0;
        } else if (refs.every((r) => resolved.has(r) || r === c.name)) {
          const sum = refs
            .filter((r) => r !== c.name)
            .reduce((s, r) => s + (resolved.get(r) ?? 0), 0);
          amount = (sum * c.amount) / 100;
          for (const r of refs) {
            if (!resolved.has(r)) anomalies.push(`${c.name}: referenced component '${r}' not found — treated as 0`);
          }
        }
      }
      if (amount == null) continue;
      if (c.dependsOnPaymentDays) amount *= prorate;
      amount = Math.round(amount * 100) / 100;
      resolved.set(c.name, amount);
      (c.componentType === "earning" ? earnings : deductions).push({
        name: c.name,
        type: c.componentType,
        amount,
      });
      pending.splice(i, 1);
      progress = true;
    }
    if (!progress) break;
  }
  for (const c of pending) {
    anomalies.push(`${c.name}: could not resolve (circular or missing references)`);
  }
  return { earnings, deductions, resolved, anomalies };
}
