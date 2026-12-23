export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/sql-client";
import { ensureHrTables, logHrAudit } from "@/lib/hr/db";
import {
  validateTenantContext,
  errorResponse,
  checkRateLimit,
  handleTenantAdminError,
} from "@/lib/tenant-admin/utils";
import { requireModuleGate } from "@/lib/api-auth";

function normalize(row: any) {
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_name ?? row.emp_name,
    reason: row.reason,
    lastWorkingDay: row.last_working_day instanceof Date
      ? row.last_working_day.toISOString().split("T")[0]
      : row.last_working_day,
    status: row.status,
    checklist: Array.isArray(row.checklist) ? row.checklist : [],
    notes: row.notes,
    initiatedBy: row.initiated_by,
    completedAt: row.completed_at,
    settlement: row.settlement ?? null,
    createdAt: row.created_at,
  };
}

/**
 * PATCH /api/tenant/offboarding/[id]
 * Actions:
 *  - { checklistKey, done }            — toggle a checklist item
 *  - { action: 'complete' }            — complete offboarding (all items must be
 *                                       done); terminates the employee record
 *  - { action: 'cancel' }              — cancel an active offboarding
 *  - { reason, lastWorkingDay, notes } — update fields while active
 */
export async function PATCH(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try {
    const context = validateTenantContext(request, "write");
    const _gate1 = await requireModuleGate(request, "people", "write");
    if (_gate1) return _gate1;
    if (!checkRateLimit(`offb-patch-${context.tenantSlug}`, 30, 60000)) {
      return errorResponse("Rate limit exceeded", 429);
    }
    await ensureHrTables(sql);

    const [row] = await sql`
      select * from admin_offboarding
      where id = ${params.id} and tenant_slug = ${context.tenantSlug}
    ` as any[];
    if (!row) return errorResponse("Offboarding record not found", 404);
    if (!["initiated", "in_progress"].includes(row.status)) {
      return errorResponse(`Cannot update a ${row.status} offboarding`, 400);
    }

    const body = await request.json().catch(() => ({}));

    if (body?.action === "settle") {
      // Final settlement (ERPNext Full & Final Settlement): leave encashment
      // plus recovery of outstanding advances, staged as payroll adjustments
      // for the settlement month (the last-working-day month, else current).
      const settlePeriod = (typeof row.last_working_day === "string" ? row.last_working_day : null)
        ? String(row.last_working_day).slice(0, 7)
        : new Date().toISOString().slice(0, 7);
      const { getCompensationAt } = await import("@/lib/hr/compensation");
      const { getLeaveBalance, createPayrollAdjustment } = await import("@/lib/hr/db");
      const WORKING_DAYS = 21.67;

      const [emp] = await sql`
        select id, name, coalesce(salary,0)::float as salary from admin_employees
        where id = ${row.employee_id} and tenant_slug = ${context.tenantSlug} limit 1
      ` as any[];
      if (!emp) return errorResponse("Employee not found", 404);

      const asOf = `${settlePeriod}-28`;
      const assignment = await getCompensationAt(context.tenantSlug, row.employee_id, asOf);
      const base = assignment ? assignment.baseAmount : Number(emp.salary) || 0;
      const dailyRate = base / WORKING_DAYS;

      const balance = await getLeaveBalance(context.tenantSlug, row.employee_id);
      const annual = balance["annual"];
      const encashDays = Math.max(0, (annual?.total ?? 0) - (annual?.used ?? 0) - (annual?.pending ?? 0));
      const encashAmount = Math.round(encashDays * dailyRate * 100) / 100;

      let advances: any[] = [];
      try {
        advances = (await sql`
          select id, advance_number, amount::float as amount, repaid_amount::float as repaid
          from hr_employee_advances
          where tenant_slug = ${context.tenantSlug} and employee_id = ${row.employee_id}
            and status in ('disbursed','partially_repaid')
        `) as any[];
      } catch { /* advances table may not exist yet */ }
      const advanceRecovery = (advances as any[]).reduce(
        (s, a) => s + Math.max(0, (Number(a.amount) || 0) - (Number(a.repaid) || 0)), 0
      );

      const adjustments: string[] = [];
      if (encashAmount > 0) {
        const adj = await createPayrollAdjustment({
          tenantSlug: context.tenantSlug,
          employeeId: row.employee_id,
          type: "increment",
          category: "other",
          amount: encashAmount,
          reason: `Final settlement — leave encashment (${encashDays} day(s) @ ${dailyRate.toFixed(2)}/day)`,
          effectivePeriod: settlePeriod,
          approvedBy: context.userId,
        });
        adjustments.push(adj.id);
      }
      if (advanceRecovery > 0) {
        const adj = await createPayrollAdjustment({
          tenantSlug: context.tenantSlug,
          employeeId: row.employee_id,
          type: "deduction",
          category: "loan_repayment",
          amount: Math.round(advanceRecovery * 100) / 100,
          reason: `Final settlement — outstanding advance recovery (${(advances as any[]).map((a) => a.advance_number).join(", ")})`,
          effectivePeriod: settlePeriod,
          approvedBy: context.userId,
        });
        adjustments.push(adj.id);
      }

      const settlement = {
        period: settlePeriod,
        baseSalary: base,
        dailyRate: Math.round(dailyRate * 100) / 100,
        leaveEncashmentDays: encashDays,
        leaveEncashment: encashAmount,
        advanceRecovery: Math.round(advanceRecovery * 100) / 100,
        adjustments,
        computedBy: context.userId,
        computedAt: new Date().toISOString(),
      };
      const [updated] = await sql`
        update admin_offboarding
        set settlement = ${JSON.stringify(settlement)}::jsonb, updated_at = now()
        where id = ${params.id} and tenant_slug = ${context.tenantSlug}
        returning *
      ` as any[];

      await logHrAudit({
        tenantSlug: context.tenantSlug,
        userId: context.userId,
        action: "offboarding.settled",
        resource: "offboarding",
        resourceId: params.id,
        changes: settlement,
      });
      return NextResponse.json({ success: true, data: normalize(updated), settlement });
    }

    if (body?.action === "cancel") {
      const [updated] = await sql`
        update admin_offboarding set status = 'cancelled', updated_at = now()
        where id = ${params.id} and tenant_slug = ${context.tenantSlug}
        returning *
      ` as any[];
      return NextResponse.json({ success: true, data: normalize(updated) });
    }

    if (body?.action === "complete") {
      const checklist = Array.isArray(row.checklist) ? row.checklist : [];
      const openItems = checklist.filter((c: any) => !c.done).map((c: any) => c.label || c.key);
      if (openItems.length && body?.force !== true) {
        return errorResponse(
          `Checklist incomplete: ${openItems.join(", ")}. Pass force: true to complete anyway.`,
          400
        );
      }

      const [updated] = await sql`
        update admin_offboarding
        set status = 'completed', completed_at = now(), updated_at = now()
        where id = ${params.id} and tenant_slug = ${context.tenantSlug}
        returning *
      ` as any[];

      // Terminate the employee — revokes portal login (auth requires active status)
      // and takes them out of payroll eligibility.
      try {
        await sql`
          update admin_employees
          set status = 'terminated',
              termination_date = coalesce(${row.last_working_day}::date, current_date),
              updated_at = now()
          where tenant_slug = ${context.tenantSlug} and id = ${row.employee_id}
        `;
      } catch {
        // termination_date column may not exist on older schemas — retry without it
        await sql`
          update admin_employees set status = 'terminated', updated_at = now()
          where tenant_slug = ${context.tenantSlug} and id = ${row.employee_id}
        `;
      }
      await logHrAudit({
        tenantSlug: context.tenantSlug,
        userId: context.userId,
        action: "employee.terminated",
        resource: "employee",
        resourceId: row.employee_id,
        changes: { offboardingId: params.id, lastWorkingDay: row.last_working_day ?? null },
      });

      return NextResponse.json({ success: true, data: normalize(updated) });
    }

    // Checklist item toggle and/or field updates
    let checklist = Array.isArray(row.checklist) ? row.checklist : [];
    if (typeof body?.checklistKey === "string") {
      const key = body.checklistKey;
      const item = checklist.find((c: any) => c.key === key);
      if (!item) return errorResponse(`Unknown checklist key '${key}'`, 400);
      item.done = body?.done !== false;
      item.doneAt = item.done ? new Date().toISOString() : null;
    }

    const [updated] = await sql`
      update admin_offboarding
      set checklist = ${JSON.stringify(checklist)}::jsonb,
          reason = coalesce(${body?.reason ?? null}, reason),
          last_working_day = coalesce(${typeof body?.lastWorkingDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.lastWorkingDay) ? body.lastWorkingDay : null}, last_working_day),
          notes = coalesce(${body?.notes ?? null}, notes),
          status = case when status = 'initiated' then 'in_progress' else status end,
          updated_at = now()
      where id = ${params.id} and tenant_slug = ${context.tenantSlug}
      returning *
    ` as any[];

    return NextResponse.json({ success: true, data: normalize(updated) });
  } catch (error) {
    console.error("Offboarding PATCH error:", error);
    return handleTenantAdminError(error);
  }
}
