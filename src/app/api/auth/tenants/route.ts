export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/session";
import { sql as SQL } from "@/lib/sql-client";

/**
 * GET /api/auth/tenants — entities (tenants) the signed-in user belongs to.
 * Membership is keyed on email: the same person can be a tenant_admin in one
 * entity and/or a portal employee in another (group-of-companies model).
 * Powers the company switcher in the admin shell.
 */
export async function GET(request: NextRequest) {
  const sysCookie = request.cookies.get("pisairtel_session")?.value;
  const empCookie = request.cookies.get("employee_session")?.value;
  const session = (sysCookie ? verifySession(sysCookie) : null) ?? (empCookie ? verifySession(empCookie) : null);
  if (!session?.email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const sql = SQL;
  const email = session.email.toLowerCase();

  const adminRows = (await sql`
    select t.slug, t.name, t.status, ta.role, 'admin' as kind
    from tenant_admins ta
    join tenants t on (t.slug = ta.tenant_slug or t.id::text = ta.tenant_id::text)
    where lower(ta.email) = ${email}
  `) as any[];

  const empRows = (await sql`
    select t.slug, t.name, t.status, coalesce(ae.role, 'staff') as role, 'employee' as kind
    from admin_employees ae
    join tenants t on t.slug = ae.tenant_slug
    where lower(ae.email) = ${email} and ae.is_portal_active = true
  `) as any[];

  // Admin membership wins when both exist for the same entity.
  const bySlug = new Map<string, { slug: string; name: string; status: string | null; role: string; kind: string; current: boolean }>();
  for (const r of [...empRows, ...adminRows]) {
    bySlug.set(r.slug, {
      slug: r.slug,
      name: r.name,
      status: r.status ?? null,
      role: r.role || (r.kind === "admin" ? "admin" : "staff"),
      kind: r.kind,
      current: r.slug === session.tenantSlug,
    });
  }

  const tenants = [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name));
  return NextResponse.json({
    tenants,
    current: session.tenantSlug ?? null,
  });
}
