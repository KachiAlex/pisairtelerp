export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from 'next/server';
import { getSql } from '@/lib/db';
import { randomBytes } from 'crypto';
import { sendPasswordResetEmail } from '@/lib/email';
import bcrypt from 'bcryptjs';
import { requireSuperAdmin } from "@/lib/api-auth";
import { ensureTenantTable } from "@/lib/tenant/tenant-table";

const sql = getSql();

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
    const _auth = await requireSuperAdmin(request);
    if (!_auth.ok) return _auth.response;

  const { slug } = await params;
  try {

    // Get tenant id
    const tenant = await sql`SELECT id FROM tenants WHERE slug = ${slug}`;
    if (tenant.length === 0) {
      return NextResponse.json({ error: 'Tenant not found' }, { status: 404 });
    }

    await ensureTenantTable(sql);
    const admins = await sql`
      SELECT * FROM tenant_admins
      WHERE tenant_id = ${tenant[0].id}
      ORDER BY created_at DESC
    `;

    return NextResponse.json(admins);
  } catch (error) {
    console.error('Error fetching tenant admins:', error);
    return NextResponse.json({ error: 'Failed to fetch tenant admins' }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
    const _auth = await requireSuperAdmin(request);
    if (!_auth.ok) return _auth.response;

  const { slug } = await params;
  try {
    await ensureTenantTable(sql);
    const body = await request.json();
    const { email, name, role, password } = body;

    if (!email || !name) {
      return NextResponse.json({ error: 'Missing required fields: email, name' }, { status: 400 });
    }

    // Get tenant id
    const tenant = await sql`SELECT id FROM tenants WHERE slug = ${slug}`;
    if (tenant.length === 0) {
      return NextResponse.json({ error: 'Tenant not found' }, { status: 404 });
    }

    // Password protocol: when a password is supplied it is hashed as before.
    // When it is not, the admin is created passwordless and emailed a private
    // setup link — the operator never sees or chooses their password.
    let passwordHash: string | null = null;
    if (password) {
      passwordHash = await bcrypt.hash(password, 12);
    }

    const result = await sql`
      INSERT INTO tenant_admins (tenant_id, email, name, role, password_hash, tenant_slug)
      VALUES (${tenant[0].id}, ${email.toLowerCase()}, ${name}, ${role || 'admin'}, ${passwordHash}, ${slug})
      RETURNING *
    `;

    let inviteSent = false;
    let inviteError: string | null = null;
    if (!passwordHash) {
      const admin = result[0] as any;
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
      await sql`
        insert into tenant_admin_password_reset_tokens (admin_id, email, token, expires_at, used, created_at)
        values (${admin.id}, ${email.toLowerCase()}, ${token}, ${expiresAt}, false, now())
      `;
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;
      const sendResult = await sendPasswordResetEmail(email.toLowerCase(), name, `${appUrl}/reset-password?token=${token}`);
      inviteSent = !!sendResult.success;
      if (!sendResult.success) inviteError = sendResult.error ?? "email send failed";
    }

    return NextResponse.json({ ...result[0], password_hash: undefined, inviteSent, inviteError }, { status: 201 });
  } catch (error) {
    console.error('Error creating tenant admin:', error);
    return NextResponse.json({ error: 'Failed to create tenant admin' }, { status: 500 });
  }
}