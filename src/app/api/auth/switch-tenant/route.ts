export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { signSession, verifySession } from "@/lib/session";
import { createEmployeeToken } from "@/lib/hr/auth";
import { isTenantSuspended } from "@/lib/api-auth";
import { sql as SQL } from "@/lib/sql-client";

const secure = () => process.env.NODE_ENV === "production";

/**
 * POST /api/auth/switch-tenant { tenantSlug }
 *
 * Re-issues the session for another entity where the user holds a membership
 * (matched on email across tenant_admins / admin_employees). The session is
 * authoritative for tenant context, so switching means re-signing it — no
 * re-login needed. Admin memberships get a pisairtel_session; employee-only
 * memberships get an employee_session.
 */
export async function POST(request: NextRequest) {
  const sysCookie = request.cookies.get("pisairtel_session")?.value;
  const empCookie = request.cookies.get("employee_session")?.value;
  const session = (sysCookie ? verifySession(sysCookie) : null) ?? (empCookie ? verifySession(empCookie) : null);
  if (!session?.email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => ({}));
  const target = String(body.tenantSlug ?? "").trim();
  if (!target) {
    return NextResponse.json({ error: "tenantSlug is required" }, { status: 400 });
  }
  if (target === session.tenantSlug) {
    return NextResponse.json({ ok: true, tenantSlug: target, already: true });
  }
  if (await isTenantSuspended(target)) {
    return NextResponse.json({ error: "That company is suspended or unavailable." }, { status: 403 });
  }

  const sql = SQL;
  const email = session.email.toLowerCase();

  // ── Admin membership in the target entity? ──
  const adminRows = (await sql`
    select ta.id, ta.email, ta.name, ta.role
    from tenant_admins ta
    join tenants t on (t.slug = ta.tenant_slug or t.id::text = ta.tenant_id::text)
    where lower(ta.email) = ${email} and t.slug = ${target}
    limit 1
  `) as any[];

  if (adminRows.length > 0) {
    const admin = adminRows[0];
    const now = Date.now();
    const maxAge = 7 * 24 * 60 * 60;
    const token = signSession({
      id: String(admin.id),
      email: admin.email,
      name: admin.name,
      tenantSlug: target,
      roleId: admin.role || "admin",
      iat: now,
      exp: now + maxAge * 1000,
    });
    const response = NextResponse.json({ ok: true, tenantSlug: target, kind: "admin" });
    const cookieOpts = { httpOnly: true, path: "/", sameSite: "lax" as const, secure: secure(), maxAge };
    response.cookies.set("pisairtel_session", token, cookieOpts);
    response.cookies.set("tenantSlug", target, { ...cookieOpts, httpOnly: false });
    response.cookies.set("X-User-Id", String(admin.id), { ...cookieOpts, httpOnly: false });
    response.cookies.set("X-User-Email", encodeURIComponent(admin.email), { ...cookieOpts, httpOnly: false });
    response.cookies.set("X-Role-Id", admin.role || "admin", { ...cookieOpts, httpOnly: false });
    response.cookies.set("employee_session", "", { path: "/", maxAge: 0 });
    response.cookies.set("employee_tenant", "", { path: "/", maxAge: 0 });
    return response;
  }

  // ── Employee (portal) membership in the target entity? ──
  const empRows = (await sql`
    select ae.id, ae.email, ae.name, ae.role, ae.department_id, ae.job_title
    from admin_employees ae
    where lower(ae.email) = ${email} and ae.tenant_slug = ${target}
      and ae.is_portal_active = true
    limit 1
  `) as any[];

  if (empRows.length > 0) {
    const emp = empRows[0];
    const token = createEmployeeToken({
      id: String(emp.id),
      email: emp.email,
      name: emp.name,
      tenantSlug: target,
      role: emp.role || "staff",
      departmentId: emp.department_id || "",
      jobTitle: emp.job_title || "",
    });
    const maxAge = 60 * 60 * 12;
    const response = NextResponse.json({ ok: true, tenantSlug: target, kind: "employee" });
    response.cookies.set("employee_session", token, {
      httpOnly: true, secure: secure(), sameSite: "lax", maxAge, path: "/",
    });
    response.cookies.set("employee_tenant", target, {
      secure: secure(), sameSite: "lax", maxAge, path: "/",
    });
    response.cookies.set("tenantSlug", target, { path: "/", sameSite: "lax", secure: secure(), maxAge });
    response.cookies.set("pisairtel_session", "", { path: "/", maxAge: 0 });
    response.cookies.set("X-User-Id", "", { path: "/", maxAge: 0 });
    response.cookies.set("X-Role-Id", "", { path: "/", maxAge: 0 });
    return response;
  }

  return NextResponse.json(
    { error: "You do not have a membership in that company." },
    { status: 403 }
  );
}
