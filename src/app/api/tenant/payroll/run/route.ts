export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/sql-client";
import { createPayrollRun, ensureHrTables, computeProgressiveTax, PayrollPeriodLockedError } from "@/lib/hr/db";
import {
  validateTenantContext,
  errorResponse,
  checkRateLimit,
} from "@/lib/tenant-admin/utils";
import { requireModuleGate } from "@/lib/api-auth";

// Default payroll configuration: statutory 8% employee pension, no tax modelled.
// Rates are PERCENT (8 = 8%) to match checkCompliance conventions.
const DEFAULT_CONFIG = {
  taxRate: 0,
  pensionRate: 8,
  healthInsuranceRate: 0,
  transportAllowance: 0,
  housingAllowance: 0,
  mealAllowance: 0,
};

// Working days used to prorate unpaid-leave deductions.
const WORKING_DAYS_PER_MONTH = 21.67;

function daysBetween(start: string, end: string): number {
  const ms = new Date(end).getTime() - new Date(start).getTime();
  return Math.max(0, Math.round(ms / 86400000) + 1);
}

function overlapDays(aStart: string, aEnd: string, bStart: string, bEnd: string): number {
  const s = aStart > bStart ? aStart : bStart;
  const e = aEnd < bEnd ? aEnd : bEnd;
  return s <= e ? daysBetween(s, e) : 0;
}

/**
 * POST /api/tenant/payroll/run
 * Generates a DRAFT payroll run for a YYYY-MM period: base salary minus
 * approved unpaid leave, plus recurring salary components and pending
 * one-off adjustments. The run must be approved via
 * PATCH /api/tenant/payroll/runs/[id] before it posts to the GL.
 */
export async function POST(request: NextRequest) {
  try {
    const context = validateTenantContext(request, "write");
    const _gate1 = await requireModuleGate(request, "people", "write");
    if (_gate1) return _gate1;

    if (!checkRateLimit(`payroll-run-${context.tenantSlug}`, 20, 60000)) {
      return errorResponse("Rate limit exceeded", 429);
    }

    const body = await request.json().catch(() => ({}));
    const period = typeof body?.period === "string" && /^\d{4}-\d{2}$/.test(body.period)
      ? body.period
      : new Date().toISOString().slice(0, 7); // YYYY-MM
    const periodStart = `${period}-01`;
    const periodEnd = new Date(
      new Date(`${periodStart}T00:00:00Z`).getUTCFullYear(),
      new Date(`${periodStart}T00:00:00Z`).getUTCMonth() + 1,
      0
    )
      .toISOString()
      .split("T")[0];

    await ensureHrTables(sql);

    // Statutory profile (tax bands, pension, other statutory deductions)
    const [statutory] = await sql`
      select * from admin_statutory_profiles where tenant_slug = ${context.tenantSlug}
    ` as any[];
    const taxBands: { upTo: number | null; rate: number }[] =
      Array.isArray(statutory?.tax_bands) ? statutory.tax_bands : [];
    const pensionEmployeeRate =
      statutory != null ? Number(statutory.pension_employee_rate) : DEFAULT_CONFIG.pensionRate;
    const otherStatutory: { name: string; type: string; amount: number }[] =
      Array.isArray(statutory?.other_deductions) ? statutory.other_deductions : [];
    const runConfig = {
      ...DEFAULT_CONFIG,
      pensionRate: pensionEmployeeRate,
      taxBands,
    };

    const employees = await sql`
      select id, name, coalesce(salary, 0)::float as salary,
             department_id, job_title, branch_id, grade
      from admin_employees
      where tenant_slug = ${context.tenantSlug} and status in ('active', 'invited')
      order by name asc
    `;

    if (!(employees as any[]).length) {
      return errorResponse("No employees to run payroll for", 400);
    }

    // Effective-dated compensation assignments (ERPNext SSA): the assignment
    // in force at period end supplies base/variable and, when it names a
    // salary structure, the structure's components expand here.
    const { getCompensationMap, evaluateComponents } = await import("@/lib/hr/compensation");
    const { ensureSalaryStructureTables } = await import("@/lib/hr/salary-structure");
    await ensureSalaryStructureTables(sql);
    const assignments = await getCompensationMap(
      context.tenantSlug,
      (employees as any[]).map((e) => e.id),
      periodEnd
    );
    const structureIds = [...new Set(
      [...assignments.values()].map((a) => a.structureId).filter(Boolean) as string[]
    )];
    const structureComps = new Map<string, any[]>();
    if (structureIds.length) {
      const rows = await sql`
        select structure_id, name, component_type, amount_type, amount::float as amount,
               percent_of_components, depends_on_payment_days
        from admin_salary_structure_components
        where tenant_slug = ${context.tenantSlug} and structure_id = any(${structureIds})
      `;
      for (const r of rows as any[]) {
        const list = structureComps.get(r.structure_id) ?? [];
        list.push(r);
        structureComps.set(r.structure_id, list);
      }
    }

    // Approved unpaid leave overlapping the period
    const unpaidLeave = await sql`
      select employee_id, start_date, end_date
      from admin_leave
      where tenant_slug = ${context.tenantSlug}
        and status = 'approved' and leave_type = 'unpaid'
        and start_date <= ${periodEnd} and end_date >= ${periodStart}
    `;
    const unpaidDays = new Map<string, number>();
    for (const l of unpaidLeave as any[]) {
      const s = l.start_date instanceof Date ? l.start_date.toISOString().split("T")[0] : String(l.start_date);
      const e = l.end_date instanceof Date ? l.end_date.toISOString().split("T")[0] : String(l.end_date);
      const days = overlapDays(s, e, periodStart, periodEnd);
      unpaidDays.set(l.employee_id, (unpaidDays.get(l.employee_id) ?? 0) + days);
    }

    // Unexcused absences flagged as anomalies (no salary deduction by default)
    const absences = await sql`
      select employee_id, employee_name, count(*)::int as days
      from attendance_records
      where tenant_id = ${context.tenantSlug}
        and attendance_status = 'absent'
        and work_date >= ${periodStart} and work_date <= ${periodEnd}
      group by employee_id, employee_name
    `;

    // Recurring salary components active for this period
    const components = await sql`
      select employee_id, name, component_type, amount_type, amount::float as amount,
             percent_of_components, depends_on_payment_days
      from admin_employee_components
      where tenant_slug = ${context.tenantSlug} and is_active
        and (start_period is null or start_period <= ${period})
        and (end_period is null or end_period >= ${period})
    `;
    const compsByEmp = new Map<string, any[]>();
    for (const c of components as any[]) {
      const list = compsByEmp.get(c.employee_id) ?? [];
      list.push(c);
      compsByEmp.set(c.employee_id, list);
    }

    // Pending one-off adjustments effective this period
    const adjustments = await sql`
      select id, employee_id, type, category, amount::float as amount, reason
      from admin_payroll_adjustments
      where tenant_slug = ${context.tenantSlug}
        and status = 'pending' and effective_period = ${period}
    `;
    const adjByEmp = new Map<string, any[]>();
    for (const a of adjustments as any[]) {
      const list = adjByEmp.get(a.employee_id) ?? [];
      list.push(a);
      adjByEmp.set(a.employee_id, list);
    }

    const extraAnomalies: string[] = [];
    for (const a of absences as any[]) {
      extraAnomalies.push(
        `${a.employee_name ?? a.employee_id}: ${a.days} unexcused absence day(s) in period — review before approving`
      );
    }

    const entries = (employees as any[]).map((emp) => {
      // Assignment in force supplies base + variable; employees without one
      // keep the legacy admin_employees.salary as base.
      const assignment = assignments.get(emp.id);
      const baseSalary = assignment ? assignment.baseAmount : (emp.salary || 0);
      const variableAmount = assignment?.variableAmount ?? 0;
      const dailyRate = baseSalary / WORKING_DAYS_PER_MONTH;

      const unpaidDaysN = Math.min(unpaidDays.get(emp.id) ?? 0, WORKING_DAYS_PER_MONTH);
      const paymentDays = Math.max(0, WORKING_DAYS_PER_MONTH - unpaidDaysN);
      const unpaidDeduction = Math.round(dailyRate * unpaidDaysN * 100) / 100;
      if (unpaidDaysN > 0) {
        extraAnomalies.push(
          `${emp.name}: ${unpaidDaysN} unpaid leave day(s) → -${unpaidDeduction.toFixed(2)}`
        );
      }

      // Component set = in-force structure's rows (when assigned) + the
      // employee's own recurring rows, evaluated together so percent_of can
      // reference names across both.
      const structureRows = (assignment?.structureId && structureComps.get(assignment.structureId)) || [];
      const rules = [
        ...structureRows.map((c) => ({
          name: c.name as string,
          componentType: c.component_type as "earning" | "deduction",
          amountType: c.amount_type as "fixed" | "percent_of_base" | "percent_of",
          amount: c.amount as number,
          percentOfComponents: (c.percent_of_components as string[] | null) ?? null,
          dependsOnPaymentDays: c.depends_on_payment_days === true,
        })),
        ...(compsByEmp.get(emp.id) ?? []).map((c) => ({
          name: c.name as string,
          componentType: c.component_type as "earning" | "deduction",
          amountType: c.amount_type as "fixed" | "percent_of_base" | "percent_of",
          amount: c.amount as number,
          percentOfComponents: (c.percent_of_components as string[] | null) ?? null,
          dependsOnPaymentDays: c.depends_on_payment_days === true,
        })),
      ];
      const evaluated = evaluateComponents(rules, {
        base: baseSalary,
        variable: variableAmount,
        paymentDays,
        workableDays: WORKING_DAYS_PER_MONTH,
      });
      for (const a of evaluated.anomalies) extraAnomalies.push(`${emp.name}: ${a}`);
      const componentEarnings = evaluated.earnings.reduce((s, c) => s + c.amount, 0);
      const componentDeductions = evaluated.deductions.reduce((s, c) => s + c.amount, 0);

      let adjBonus = 0;
      let adjDeduction = 0;
      const appliedAdjustmentIds: string[] = [];
      for (const a of adjByEmp.get(emp.id) ?? []) {
        if (a.type === "increment") adjBonus += a.amount;
        else adjDeduction += a.amount;
        appliedAdjustmentIds.push(a.id);
        extraAnomalies.push(
          `${emp.name}: ${a.type === "increment" ? "+" : "-"}${a.amount} ${a.category}${a.reason ? ` (${a.reason})` : ""}`
        );
      }
      (emp as any)._appliedAdjustments = appliedAdjustmentIds;

      const grossPay = Math.round((baseSalary + componentEarnings + adjBonus) * 100) / 100;
      const tax = computeProgressiveTax(grossPay, taxBands);
      const pension = Math.round(grossPay * (pensionEmployeeRate / 100) * 100) / 100;
      let healthInsurance = 0;
      let statutoryOther = 0;
      for (const d of otherStatutory) {
        const amt = d.type === "percent_of_gross"
          ? Math.round(grossPay * (d.amount / 100) * 100) / 100
          : d.amount;
        if (/health|nhis|hmo/i.test(d.name)) healthInsurance += amt;
        else statutoryOther += amt;
      }
      const totalDeductions = Math.round(
        (tax + pension + healthInsurance + statutoryOther + unpaidDeduction + componentDeductions + adjDeduction) * 100
      ) / 100;
      const netPay = Math.round((grossPay - totalDeductions) * 100) / 100;

      return {
        employeeId: emp.id,
        employeeName: emp.name,
        department: emp.department_id,
        position: emp.job_title,
        branchId: emp.branch_id ?? null,
        paymentDays,
        leaveWithoutPayDays: unpaidDaysN,
        baseSalary,
        transportAllowance: DEFAULT_CONFIG.transportAllowance + componentEarnings,
        housingAllowance: DEFAULT_CONFIG.housingAllowance,
        mealAllowance: DEFAULT_CONFIG.mealAllowance,
        bonus: adjBonus,
        tax,
        pension,
        healthInsurance,
        otherDeductions: statutoryOther + unpaidDeduction + componentDeductions + adjDeduction,
        totalDeductions,
        grossPay,
        netPay,
      };
    });

    const result = await createPayrollRun({
      tenantSlug: context.tenantSlug,
      period,
      config: runConfig,
      entries,
      processedBy: context.userId,
      status: "draft",
    });

    // Mark consumed adjustments as applied to this run
    const appliedIds = (employees as any[]).flatMap((e) => e._appliedAdjustments ?? []);
    for (const id of appliedIds) {
      await sql`
        update admin_payroll_adjustments
        set status = 'applied', applied_at = now()
        where id = ${id} and tenant_slug = ${context.tenantSlug}
      `;
    }

    // Every payroll run routes through the approval workflow — the draft
    // cannot post until the chain decides. The creator is recorded as the
    // requester, which the engine enforces for SoD (creator ≠ approver).
    try {
      const { initiateApproval } = await import("@/lib/finance/approvals");
      const totalNet = entries.reduce((s: number, e: any) => s + (Number(e.netPay) || 0), 0);
      const totalGross = entries.reduce((s: number, e: any) => s + (Number(e.grossPay) || 0), 0);
      const [actor] = await sql`
        select coalesce(a.name, e.name) as name
        from (select ${context.tenantSlug}::text as ts) t
        left join tenant_admins a on a.tenant_slug = t.ts and a.id::text = ${context.userId}
        left join admin_employees e on e.tenant_slug = t.ts and e.id::text = ${context.userId}
        limit 1
      ` as any[];
      // Risk escalation: if any paid employee's bank details were changed
      // within the last 30 days (beneficiary-switch fraud window), force a
      // company-officer step regardless of the run total.
      let forceOfficerApproval = false;
      try {
        const empIds = (employees as any[]).map((e) => String(e.id ?? e.employeeId ?? "")).filter(Boolean);
        if (empIds.length) {
          const rows = (await sql`
            select count(*)::int as n from admin_employees
            where tenant_slug = ${context.tenantSlug}
              and id = any(${empIds}::text[])
              and bank_details_changed_at is not null
              and bank_details_changed_at > now() - interval '30 days'
          `) as any[];
          forceOfficerApproval = Number(rows[0]?.n ?? 0) > 0;
        }
      } catch { /* column may predate the gate migration */ }
      const approval = await initiateApproval({
        tenantSlug: context.tenantSlug,
        entityType: "payroll_run",
        entityId: result.runId,
        requestedBy: context.userId,
        entityData: {
          amount: totalNet,
          total: totalGross,
          period,
          reference: `Payroll ${period}`,
          requestedByName: actor?.name ?? context.userId,
          forceOfficerApproval,
          riskFlags: forceOfficerApproval ? ["employee_bank_recently_changed"] : [],
        },
      });
      await sql`
        alter table admin_payroll_runs add column if not exists approval_id text
      `;
      await sql`
        update admin_payroll_runs set approval_id = ${approval.id} where id = ${result.runId}
      `;
    } catch (approvalErr) {
      // Workflow failure must not lose the run — it stays a draft and the
      // legacy PATCH approve path still applies.
      console.error("Payroll approval initiation failed:", approvalErr);
    }

    return NextResponse.json({
      success: true,
      runId: result.runId,
      status: "draft",
      anomalies: [...(result.anomalies ?? []), ...extraAnomalies],
      compliance: result.compliance,
    });
  } catch (error) {
    if (error instanceof PayrollPeriodLockedError) {
      return errorResponse("A payroll run already exists for this period. Cancel it first to re-run.", 409);
    }
    console.error("Payroll run error:", error);
    return errorResponse("Failed to run payroll", 500);
  }
}
