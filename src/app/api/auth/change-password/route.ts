export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { sql as SQL } from "@/lib/sql-client";
import bcrypt from "bcryptjs";
import { verifySession, signSession, cookieOptions } from "@/lib/session";
import { ensureTenantTable } from "@/lib/tenant/tenant-table";

/**
 * POST /api/auth/change-password
 * Session-bound password change for tenant admins. Requires the current
 * password (a temporary one qualifies), sets the new hash, clears
 * must_change_password, and reissues the session without the mcp flag.
 */
export async function POST(request: NextRequest) {
  try {
    const sessionCookie = request.cookies.get("pisairtel_session")?.value;
    const session = sessionCookie ? verifySession(sessionCookie) : null;
    if (!session?.id) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { currentPassword, newPassword } = await request.json();
    if (!currentPassword || !newPassword) {
      return NextResponse.json({ error: "currentPassword and newPassword are required" }, { status: 400 });
    }
    if (String(newPassword).length < 8) {
      return NextResponse.json({ error: "New password must be at least 8 characters" }, { status: 400 });
    }
    if (newPassword === currentPassword) {
      return NextResponse.json({ error: "New password must differ from the current one" }, { status: 400 });
    }

    await ensureTenantTable(SQL);
    const rows = await SQL`
      select id, email, name, password_hash, role, tenant_id
      from tenant_admins
      where id = ${Number(session.id)} limit 1
    `;
    const admin = rows[0] as any;
    if (!admin) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    if (!admin.password_hash || !(await bcrypt.compare(String(currentPassword), admin.password_hash))) {
      return NextResponse.json({ error: "Current password is incorrect" }, { status: 401 });
    }

    const hash = await bcrypt.hash(String(newPassword), 12);
    await SQL`
      update tenant_admins
      set password_hash = ${hash}, must_change_password = false, updated_at = now()
      where id = ${admin.id}
    `;

    const maxAge = 7 * 24 * 60 * 60;
    const token = signSession({
      id: String(admin.id),
      email: admin.email,
      name: admin.name,
      tenantSlug: session.tenantSlug,
      roleId: admin.role || "admin",
      iat: Date.now(),
      exp: Date.now() + maxAge * 1000,
    });
    const response = NextResponse.json({ success: true });
    response.cookies.set("pisairtel_session", token, { ...cookieOptions().options, maxAge });
    return response;
  } catch (error) {
    console.error("Change password error:", error);
    return NextResponse.json({ error: "Failed to change password" }, { status: 500 });
  }
}
