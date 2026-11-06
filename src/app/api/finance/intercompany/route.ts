export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";

import { intercompanyPosition } from "@/lib/finance/intercompany";
import { gateOrRun } from "@/lib/finance/gated-actions";
import { validateTenantContext } from "@/lib/tenant-admin/utils";
import { requireModuleAccess } from "@/lib/api-auth";

/** GET — group IC position: per-entity 1250/2150 balances, group net, and
 *  the mirrored transactions on record. */
export async function GET(request: NextRequest) {
  const gate = await requireModuleAccess(request, "finance", "read");
  if (!gate.ok) return gate.response;
  try {
    const context = validateTenantContext(request, "read");
    const position = await intercompanyPosition(context.tenantSlug);
    return NextResponse.json(position);
  } catch (err: any) {
    const status = /no consolidation_group|fewer than two/.test(err.message) ? 422 : 500;
    return NextResponse.json({ error: err.message }, { status });
  }
}

/** POST — post a mirrored intercompany pair. Routes through the
 *  `intercompany_entry` gated action: a treasury matrix band or scoped rule
 *  defers to the approval chain; otherwise it posts immediately. */
export async function POST(request: NextRequest) {
  const gate = await requireModuleAccess(request, "finance", "write");
  if (!gate.ok) return gate.response;
  try {
    const context = validateTenantContext(request, "write");
    const body = await request.json().catch(() => ({}));
    const outcome = await gateOrRun(context.tenantSlug, "intercompany_entry", body, {
      requestedBy: context.userId,
      departmentId: context.managedDepartmentId,
    });
    if (outcome.status === "denied") {
      return NextResponse.json({ error: outcome.error }, { status: 403 });
    }
    if (outcome.status === "pending") {
      return NextResponse.json({ status: "pending", approvalId: outcome.approvalId }, { status: 202 });
    }
    return NextResponse.json({ status: "posted", result: outcome.result });
  } catch (err: any) {
    const status = /no consolidation_group|not in consolidation|fewer than two/.test(err.message) ? 422 : 400;
    return NextResponse.json({ error: err.message }, { status });
  }
}
