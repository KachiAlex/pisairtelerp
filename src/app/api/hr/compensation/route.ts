export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { validateTenantContext } from "@/lib/tenant-admin/utils";
import { requireModuleAccess } from "@/lib/api-auth";
import { sql } from "@/lib/sql-client";
import {
  assignCompensation,
  getCompensationAt,
  listCompensationHistory,
} from "@/lib/hr/compensation";
import { ensureSalaryStructureTables } from "@/lib/hr/salary-structure";

const assignSchema = z.object({
  employeeId: z.string().min(1),
  structureId: z.string().nullish(),
  baseAmount: z.coerce.number().min(0),
  variableAmount: z.coerce.number().min(0).optional(),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/**
 * GET /api/hr/compensation?employeeId=&at=YYYY-MM-DD
 *   employeeId + at → the assignment in force on that date
 *   employeeId      → full compensation history (audit trail)
 *   (neither)       → all currently-active assignments
 */
export async function GET(request: NextRequest) {
  const gate = await requireModuleAccess(request, "people", "read");
  if (!gate.ok) return gate.response;
  const context = validateTenantContext(request, "read");
  const url = new URL(request.url);
  const employeeId = url.searchParams.get("employeeId");
  const at = url.searchParams.get("at");

  if (employeeId && at) {
    return NextResponse.json({ assignment: await getCompensationAt(context.tenantSlug, employeeId, at) });
  }
  if (employeeId) {
    return NextResponse.json({ history: await listCompensationHistory(context.tenantSlug, employeeId) });
  }
  await ensureSalaryStructureTables(sql);
  const rows = (await sql`
    select a.*, e.name as employee_name, s.name as structure_name
    from admin_compensation_assignments a
    left join admin_employees e on e.id = a.employee_id and e.tenant_slug = a.tenant_slug
    left join admin_salary_structures s on s.id = a.structure_id and s.tenant_slug = a.tenant_slug
    where a.tenant_slug = ${context.tenantSlug} and a.status = 'active'
    order by e.name
    limit 500
  `) as any[];
  return NextResponse.json({ assignments: rows });
}

/** POST — assign compensation (supersedes the employee's active row). */
export async function POST(request: NextRequest) {
  const gate = await requireModuleAccess(request, "people", "write");
  if (!gate.ok) return gate.response;
  const context = validateTenantContext(request, "write");
  const body = await request.json().catch(() => null);
  const parsed = assignSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  try {
    const assignment = await assignCompensation({
      tenantSlug: context.tenantSlug,
      ...parsed.data,
      createdBy: context.userId,
    });
    return NextResponse.json({ assignment }, { status: 201 });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? "Assignment failed" }, { status: 400 });
  }
}
