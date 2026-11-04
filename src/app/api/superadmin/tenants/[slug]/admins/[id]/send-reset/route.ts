export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { sql as SQL } from "@/lib/sql-client";
import { randomBytes } from "crypto";
import { sendPasswordResetEmail } from "@/lib/email";
import { requireSuperAdmin } from "@/lib/api-auth";
import { ensureTenantTable } from "@/lib/tenant/tenant-table";

/**
 * POST /api/superadmin/tenants/[slug]/admins/[id]/send-reset
 * Sends the tenant admin a password reset link by email. The operator never
 * sees or chooses a password — the admin sets their own via the existing
 * self-service /reset-password flow. Any unused prior tokens are invalidated.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string; id: string }> }
) {
  const _auth = await requireSuperAdmin(request);
  if (!_auth.ok) return _auth.response;

  const { slug, id } = await params;
  try {
    await ensureTenantTable(SQL);
    const admins = await SQL`
      select id, email, name from tenant_admins
      where id = ${Number(id)} and tenant_slug = ${slug}
      limit 1
    `;
    if (!admins.length) {
      return NextResponse.json({ error: "Tenant admin not found" }, { status: 404 });
    }
    const admin = admins[0];

    await SQL`
      update tenant_admin_password_reset_tokens
      set used = true, used_at = now()
      where admin_id = ${admin.id} and used = false
    `;

    const token = randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    await SQL`
      insert into tenant_admin_password_reset_tokens (admin_id, email, token, expires_at, used, created_at)
      values (${admin.id}, ${admin.email}, ${token}, ${expiresAt}, false, now())
    `;

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;
    const resetUrl = `${appUrl}/reset-password?token=${token}`;
    const sendResult = await sendPasswordResetEmail(admin.email, admin.name, resetUrl);
    if (!sendResult.success) {
      return NextResponse.json(
        { error: `Reset link created but email failed: ${sendResult.error ?? "unknown error"}` },
        { status: 502 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Send reset link error:", error);
    return NextResponse.json({ error: "Failed to send reset link" }, { status: 500 });
  }
}
