export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createPayrollRun, listPayrollRuns, PayrollPeriodLockedError } from "@/lib/hr/db";
import { requireModuleAccess, requireDocAccess } from "@/lib/api-auth";

const createSchema = z.object({
  tenantSlug: z.string().min(1),
  period: z.string().regex(/^\d{4}-\d{2}$/),
  config: z.object({
    taxRate: z.number().min(0).max(100),
    pensionRate: z.number().min(0).max(100),
    healthInsuranceRate: z.number().min(0).max(100),
    transportAllowance: z.number().min(0),
    housingAllowance: z.number().min(0),
    mealAllowance: z.number().min(0),
  }),
  entries: z.array(
    z.object({
      employeeId: z.string().min(1),
      employeeName: z.string().min(1),
      department: z.string().nullable(),
      position: z.string().nullable(),
      baseSalary: z.number().min(0),
      transportAllowance: z.number().min(0),
      housingAllowance: z.number().min(0),
      mealAllowance: z.number().min(0),
      bonus: z.number().min(0),
      tax: z.number().min(0),
      pension: z.number().min(0),
      healthInsurance: z.number().min(0),
      otherDeductions: z.number().min(0),
      totalDeductions: z.number().min(0),
      grossPay: z.number().min(0),
      netPay: z.number(),
      branchId: z.string().nullish(),
      paymentDays: z.number().min(0).nullish(),
      leaveWithoutPayDays: z.number().min(0).nullish(),
    })
  ),
  processedBy: z.string().optional(),
});

export async function GET(request: NextRequest) {
    const _scope = await requireModuleAccess(request, "people", "read");
    if (!_scope.ok) return _scope.response;

  const url = new URL(request.url);
  const tenantSlug = url.searchParams.get("tenantSlug");
  if (!tenantSlug) {
    return NextResponse.json({ error: "tenantSlug required" }, { status: 400 });
  }

  try {
    const runs = await listPayrollRuns(tenantSlug);
    return NextResponse.json({ runs });
  } catch (error) {
    console.error("Failed to list payroll runs:", error);
    return NextResponse.json({ error: "Failed to list payroll runs" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
    const _scope = await requireDocAccess(request, "payroll_run", "submit", "people", "write");
    if (!_scope.ok) return _scope.response;

  try {
    const body = await request.json();
    const parsed = createSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
    }

    // Runs land as drafts — they must be approved (GL accrual) then paid
    // (disbursement) via /api/tenant/payroll/runs/[id].
    const result = await createPayrollRun({ ...parsed.data, status: "draft" });
    return NextResponse.json({
      runId: result.runId,
      anomalies: result.anomalies,
      compliance: result.compliance,
    });
  } catch (error) {
    if (error instanceof PayrollPeriodLockedError) {
      return NextResponse.json(
        { error: "A payroll run already exists for this period. Cancel it first to re-run." },
        { status: 409 }
      );
    }
    console.error("Failed to create payroll run:", error);
    return NextResponse.json(
      { error: "Failed to create payroll run" },
      { status: 500 }
    );
  }
}
