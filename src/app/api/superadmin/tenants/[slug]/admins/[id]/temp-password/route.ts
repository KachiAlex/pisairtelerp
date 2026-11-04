export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { sql as SQL } from "@/lib/sql-client";
import { randomBytes } from "crypto";
import bcrypt from "bcryptjs";
import { requireSuperAdmin } from "@/lib/api-auth";
import { ensureTenantTable } from "@/lib/tenant/tenant-table";

/**
 * POST /api/superadmin/tenants/[slug]/admins/[id]/temp-password
 * Generates a random temporary password, stores its hash, and marks the
 * account must_change_password so the next login is forced to set a new
 * one. The plaintext is returned once to the operator for out-of-band
 * delivery — it is never stored.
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
    const adminId = Number(id);
    const admins = await SQL`
      select id, email from tenant_admins
      where id = ${adminId} and tenant_slug = ${slug}
      limit 1
    `;
    if (!admins.length) {
      return NextResponse.json({ error: "Tenant admin not found" }, { status: 404 });
    }

    const tempPassword = `Tmp!${randomBytes(9).toString("base64url")}`;
    const hash = await bcrypt.hash(tempPassword, 12);
    await SQL`
      update tenant_admins
      set password_hash = ${hash}, must_change_password = true, updated_at = now()
      where id = ${adminId} and tenant_slug = ${slug}
    `;
    await SQL`
      update tenant_admin_password_reset_tokens
      set used = true, used_at = now()
      where admin_id = ${adminId} and used = false
    `;

    return NextResponse.json({ success: true, temporaryPassword: tempPassword });
  } catch (error) {
    console.error("Temp password error:", error);
    return NextResponse.json({ error: "Failed to set temporary password" }, { status: 500 });
  }
}
