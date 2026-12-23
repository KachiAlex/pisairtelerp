export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { listLeave, insertLeave, getLeaveBalance, checkLeaveBalanceAvailable, countLeaveDays } from "@/lib/hr/db";
import { requireModuleAccess } from "@/lib/api-auth";

const listSchema = z.object({
  tenantSlug: z.string().min(1),
  employeeId: z.string().optional(),
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  leaveType: z.string().optional(),
  limit: z.coerce.number().min(1).max(100).optional(),
  offset: z.coerce.number().min(0).optional(),
});

const createSchema = z.object({
  tenantSlug: z.string().min(1),
  employeeId: z.string().min(1),
  employeeName: z.string().min(1),
  leaveType: z.enum(["annual", "sick", "personal", "maternity", "paternity", "unpaid"]),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().min(1),
});

export async function GET(request: NextRequest) {
    const _scope = await requireModuleAccess(request, "people", "read");
    if (!_scope.ok) return _scope.response;

  const url = new URL(request.url);
  const parsed = listSchema.safeParse({
    tenantSlug: url.searchParams.get("tenantSlug") ?? undefined,
    employeeId: url.searchParams.get("employeeId") ?? undefined,
    status: url.searchParams.get("status") ?? undefined,
    leaveType: url.searchParams.get("leaveType") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
    offset: url.searchParams.get("offset") ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  try {
    const employeeId = url.searchParams.get("employeeId");
    if (employeeId) {
      const balance = await getLeaveBalance(parsed.data.tenantSlug, employeeId);
      return NextResponse.json(balance);
    }

    const requests = await listLeave(parsed.data);
    return NextResponse.json({ requests });
  } catch (error) {
    console.error("Leave list failed", error);
    return NextResponse.json({ error: "Failed to load leave requests" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
    const _scope = await requireModuleAccess(request, "people", "write");
    if (!_scope.ok) return _scope.response;

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  // Reject requests that exceed the employee's balance — shared helper so the
  // cap is enforced identically across admin, tenant, and portal paths.
  const { leaveType, startDate, endDate } = parsed.data;
  const days = await countLeaveDays(parsed.data.tenantSlug, startDate, endDate, parsed.data.employeeId);
  const year = new Date(`${startDate}T00:00:00Z`).getUTCFullYear();
  try {
    const cap = await checkLeaveBalanceAvailable({
      tenantSlug: parsed.data.tenantSlug,
      employeeId: parsed.data.employeeId,
      leaveType,
      year,
      days,
    });
    if (!cap.ok) {
      return NextResponse.json(
        { error: `Insufficient ${leaveType} leave balance: ${days} day(s) requested, ${cap.remaining} remaining` },
        { status: 400 }
      );
    }
  } catch (e) {
    // balances table may not exist yet — treat as uncapped
  }

  try {
    const requestRecord = await insertLeave(parsed.data);

    // Converged flow: the request always needs a decision — routed through
    // the approvals engine (dept manager by default, people-matrix band can
    // elevate or auto-approve). The row stays 'pending' either way; the
    // engine flips it on decision.
    try {
      const { sql } = await import("@/lib/sql-client");
      const [emp] = (await sql`
        select department_id, branch_id from admin_employees
        where id = ${parsed.data.employeeId} and tenant_slug = ${parsed.data.tenantSlug} limit 1
      `) as any[];
      const { gateOrRun } = await import("@/lib/finance/gated-actions");
      const outcome = await gateOrRun(
        parsed.data.tenantSlug,
        "leave_request",
        {
          leaveId: requestRecord.id,
          employeeId: parsed.data.employeeId,
          employeeName: parsed.data.employeeName,
          leaveType: parsed.data.leaveType,
          startDate: parsed.data.startDate,
          endDate: parsed.data.endDate,
          days,
        },
        { requestedBy: parsed.data.employeeId, departmentId: emp?.department_id ?? undefined, branchId: emp?.branch_id ?? undefined }
      );
      if (outcome.status === "pending") {
        await sql`update admin_leave set approval_id = ${outcome.approvalId} where id = ${requestRecord.id}`;
        return NextResponse.json(
          { request: { ...requestRecord, approvalId: outcome.approvalId }, pendingApproval: true },
          { status: 202 }
        );
      }
    } catch (gateErr) {
      // A gating failure must not strand the request — it stays pending in
      // the legacy reviewer flow.
      console.error("Leave approval gate failed:", gateErr);
    }

    return NextResponse.json({ request: requestRecord }, { status: 201 });
  } catch (error) {
    console.error("Leave create failed", error);
    return NextResponse.json({ error: "Failed to submit leave request" }, { status: 500 });
  }
}
