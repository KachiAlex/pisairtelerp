export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { decodeEmployeeToken, resolveEmployeeSession } from "@/lib/hr/auth";
import { sql as SQL } from "@/lib/sql-client";
import { isTenantSuspended } from "@/lib/api-auth";

/**
 * GET /api/hr/employees/portal/payslips
 * Returns the logged-in employee's payslip history.
 */
export async function GET(request: NextRequest) {
  const session = resolveEmployeeSession(request);
    if (session && (await isTenantSuspended(session.tenantSlug))) return NextResponse.json({ error: "Tenant is suspended" }, { status: 403 }); if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  try {
    const rows = await SQL`
      select pe.id, pr.period, pe.base_salary, pe.transport_allowance,
             pe.housing_allowance, pe.meal_allowance, pe.bonus,
             pe.tax, pe.pension, pe.health_insurance, pe.other_deductions,
             pe.net_pay, pr.status, pe.created_at
      from admin_payroll_entries pe
      join admin_payroll_runs pr on pr.id = pe.run_id
      where pe.tenant_slug = ${session.tenantSlug}
        and pe.employee_id = ${session.id}
        and pr.status in ('completed', 'paid', 'approved')
      order by pr.period desc
      limit 24
    `;

    return NextResponse.json({ payslips: rows || [] });
  } catch (error) {
    console.error("Portal payslips error:", error);
    return NextResponse.json({ error: "Failed to load payslips" }, { status: 500 });
  }
}
