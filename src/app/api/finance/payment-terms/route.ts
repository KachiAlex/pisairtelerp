export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { listPaymentTerms, createPaymentTerm } from "@/lib/finance/credit-control";
import { validateTenantContext } from "@/lib/tenant-admin/utils";
import { requireModuleAccess } from "@/lib/api-auth";

export async function GET(request: NextRequest) {
  const context = validateTenantContext(request, "read");
  const gate = await requireModuleAccess(request, "finance", "read");
  if (!gate.ok) return gate.response;
  try {
    const paymentTerms = await listPaymentTerms(context.tenantSlug);
    return NextResponse.json({ paymentTerms });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

const schema = z.object({
  name: z.string().min(1),
  isDefault: z.boolean().optional(),
  terms: z.array(z.object({
    days: z.coerce.number().int().nonnegative(),
    portion: z.coerce.number().positive(),
  })).min(1),
});

export async function POST(request: NextRequest) {
  const context = validateTenantContext(request, "write");
  const gate = await requireModuleAccess(request, "finance", "write");
  if (!gate.ok) return gate.response;
  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  try {
    const out = await createPaymentTerm({
      tenantSlug: context.tenantSlug,
      name: parsed.data.name,
      terms: parsed.data.terms,
      isDefault: parsed.data.isDefault,
    });
    return NextResponse.json(out, { status: 201 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
