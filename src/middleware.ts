import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { verifySessionEdge } from '@/lib/session-edge';

// ─── Rate limiting (in-memory, edge-safe) ───
// Best-effort per warm instance; auth routes carry their own stricter limits.
const rateLimitStore = new Map<string, { count: number; resetTime: number }>();

function checkRateLimit(key: string, limit: number, windowMs: number): { allowed: boolean; retryAfter: number } {
  const now = Date.now();
  const record = rateLimitStore.get(key);
  if (!record || now > record.resetTime) {
    rateLimitStore.set(key, { count: 1, resetTime: now + windowMs });
    return { allowed: true, retryAfter: 0 };
  }
  if (record.count >= limit) {
    return { allowed: false, retryAfter: Math.ceil((record.resetTime - now) / 1000) };
  }
  record.count++;
  return { allowed: true, retryAfter: 0 };
}

function getClientIp(request: NextRequest): string {
  const forwardedFor = request.headers.get('x-forwarded-for');
  return forwardedFor ? forwardedFor.split(',')[0].trim() : 'unknown';
}

// ─── API route classification ───

// Paths reachable without any session. Each of these enforces its own auth
// (login endpoints, bearer secrets, API keys) or is intentionally public.
const PUBLIC_API_PREFIXES = [
  '/api/auth/',
  '/api/hr/employees/auth/',
  '/api/apply',
  '/api/employee-lookup',
  '/api/health',
  '/api/_db-health',
  '/api/cron/',
  '/api/superadmin/auth/',
  '/api/superadmin/setup',
  '/api/ai/agent',
  '/api/ai/insights',
];

// Platform-admin surface: requires a verified superadmin session.
const SUPERADMIN_API_PREFIXES = ['/api/superadmin/', '/api/tenants'];

// Development/debug tooling: never exposed in production.
const DEV_ONLY_API_PREFIXES = ['/api/dev/', '/api/debug/', '/api/support/seed', '/api/support/health'];

function startsWithAny(pathname: string, prefixes: string[]): boolean {
  return prefixes.some((p) => pathname === p || pathname.startsWith(p.endsWith('/') ? p : p + '/') || pathname === p.replace(/\/$/, ''));
}

interface ResolvedIdentity {
  userId: string;
  tenantSlug?: string;
  roleId?: string;
  isEmployee: boolean;
  isSuperadmin: boolean;
  mustChangePassword?: boolean;
}

async function resolveIdentity(request: NextRequest, isProduction: boolean): Promise<ResolvedIdentity | null> {
  const superadminCookie = request.cookies.get('superadmin_auth')?.value;
  if (superadminCookie) {
    const session = await verifySessionEdge(superadminCookie);
    if (session?.id && session.roleId === 'superadmin') {
      return { userId: session.id, roleId: 'superadmin', isEmployee: false, isSuperadmin: true };
    }
  }

  const sessionCookie = request.cookies.get('pisairtel_session')?.value;
  if (sessionCookie) {
    const session = await verifySessionEdge(sessionCookie);
    if (session?.id) {
      return {
        userId: session.id,
        tenantSlug: session.tenantSlug,
        roleId: session.roleId,
        mustChangePassword: !!session.mcp,
        isEmployee: false,
        isSuperadmin: session.roleId === 'superadmin',
      };
    }
  }

  const empCookie = request.cookies.get('employee_session')?.value;
  if (empCookie) {
    const session = await verifySessionEdge(empCookie);
    if (session?.id) {
      return {
        userId: session.id,
        tenantSlug: session.tenantSlug,
        roleId: session.roleId,
        isEmployee: true,
        isSuperadmin: false,
      };
    }
  }

  // Dev-only fallbacks: unsigned identity headers/cookies/query params are
  // accepted only outside production so local tooling keeps working.
  if (!isProduction) {
    const userId =
      request.headers.get('x-user-id') ||
      request.cookies.get('X-User-Id')?.value ||
      request.cookies.get('dev-user-id')?.value ||
      request.cookies.get('userId')?.value ||
      request.nextUrl.searchParams.get('userId') ||
      undefined;
    if (userId) {
      return {
        userId,
        tenantSlug:
          request.cookies.get('tenantSlug')?.value ||
          request.headers.get('x-tenant-slug') ||
          request.nextUrl.searchParams.get('tenantSlug') ||
          undefined,
        roleId:
          request.headers.get('x-role-id') ||
          request.cookies.get('X-Role-Id')?.value ||
          request.cookies.get('roleId')?.value ||
          request.nextUrl.searchParams.get('roleId') ||
          undefined,
        isEmployee: false,
        isSuperadmin: false,
      };
    }
  }

  return null;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isProduction = process.env.NODE_ENV === 'production';

  // CSRF protection: validate Origin/Referer for state-changing requests.
  // Requests carrying explicit bearer/API-key credentials are exempt — CSRF
  // requires ambient cookie auth, which non-browser clients don't use.
  const method = request.method.toUpperCase();
  const hasExplicitAuth = !!(request.headers.get('authorization') || request.headers.get('x-api-key'));
  if (!hasExplicitAuth && pathname.startsWith('/api/') && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
    const origin = request.headers.get('origin');
    const referer = request.headers.get('referer');
    const allowedOrigin = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;

    const hostHeader = request.headers.get('host');
    let isValidOrigin = false;
    if (origin) {
      try {
        const originUrl = new URL(origin);
        const allowedUrl = new URL(allowedOrigin);
        isValidOrigin = originUrl.host === hostHeader || originUrl.host === allowedUrl.host || originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1';
      } catch {
        isValidOrigin = false;
      }
    } else if (referer) {
      try {
        const refererUrl = new URL(referer);
        const allowedUrl = new URL(allowedOrigin);
        isValidOrigin = refererUrl.host === hostHeader || refererUrl.host === allowedUrl.host || refererUrl.hostname === 'localhost' || refererUrl.hostname === '127.0.0.1';
      } catch {
        isValidOrigin = false;
      }
    } else {
      isValidOrigin = !isProduction;
    }

    if (!isValidOrigin) {
      return NextResponse.json(
        { error: 'CSRF validation failed: invalid origin' },
        { status: 403 }
      );
    }
  }

  // Block dev/debug APIs in production entirely
  if (isProduction && startsWithAny(pathname, DEV_ONLY_API_PREFIXES)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // General API rate limiting (auth routes have their own stricter limits)
  if (
    pathname.startsWith('/api/') &&
    !pathname.startsWith('/api/auth/') &&
    !pathname.startsWith('/api/hr/employees/auth/') &&
    !pathname.startsWith('/api/superadmin/auth/')
  ) {
    const { allowed, retryAfter } = checkRateLimit(`api:${getClientIp(request)}`, 120, 60_000);
    if (!allowed) {
      return NextResponse.json(
        { error: 'Rate limit exceeded. Please slow down.' },
        { status: 429, headers: { 'Retry-After': retryAfter.toString() } }
      );
    }
  }

  // Verify signed sessions for page-level protection (forged or expired
  // cookies must not render portal shells). resolveIdentity validates the
  // HMAC signature; in dev it also accepts unsigned identity fallbacks.
  const needsPageAuth =
    pathname.startsWith('/tenant-admin') ||
    pathname.startsWith('/admin') ||
    pathname.startsWith('/crm') ||
    pathname.startsWith('/hr') ||
    pathname.startsWith('/itsupport') ||
    (pathname.startsWith('/employee') &&
      pathname !== '/employee/login' &&
      pathname !== '/employee/forgot-password' &&
      pathname !== '/employee/reset-password');
  const needsSuperadminPageAuth =
    pathname.startsWith('/superadmin') && pathname !== '/superadmin/login';

  if (isProduction && (needsPageAuth || needsSuperadminPageAuth)) {
    const pageIdentity = await resolveIdentity(request, isProduction);
    if (needsSuperadminPageAuth) {
      if (!pageIdentity?.isSuperadmin) {
        return NextResponse.redirect(new URL('/superadmin/login', request.url));
      }
    } else if (pathname.startsWith('/employee')) {
      if (!pageIdentity?.isEmployee) {
        return NextResponse.redirect(new URL('/employee/login', request.url));
      }
    } else if (pathname.startsWith('/tenant-admin') && pageIdentity?.isEmployee) {
      return NextResponse.redirect(new URL('/login?error=auth_required', request.url));
    } else if (pageIdentity?.mustChangePassword && pathname.startsWith('/tenant-admin')) {
      // Temporary-password protocol: forced change before any portal access.
      return NextResponse.redirect(new URL('/change-password', request.url));
    } else if (!pageIdentity) {
      return NextResponse.redirect(new URL('/login?error=auth_required', request.url));
    }
  }

  // ─── API authentication ───
  if (pathname.startsWith('/api/') && !startsWithAny(pathname, PUBLIC_API_PREFIXES)) {
    const identity = await resolveIdentity(request, isProduction);

    if (startsWithAny(pathname, SUPERADMIN_API_PREFIXES)) {
      if (!identity?.isSuperadmin) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    } else {
      if (!identity) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }

      // Tenant binding: a request that names a tenant must match the
      // session's tenant. Superadmin tokens carry no tenantSlug and skip this.
      if (!identity.isSuperadmin && identity.tenantSlug) {
        const requestedTenant =
          request.nextUrl.searchParams.get('tenantSlug') ||
          request.headers.get('x-tenant-slug') ||
          undefined;
        if (requestedTenant && requestedTenant !== identity.tenantSlug) {
          return NextResponse.json({ error: 'Forbidden: cross-tenant access denied' }, { status: 403 });
        }
      }
    }
  }

  const response = NextResponse.next();

  // Allow microphone access on employee dashboard pages
  if (pathname.startsWith('/employee')) {
    response.headers.set('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
  }

  return response;
}

export const config = {
  matcher: ['/superadmin/:path*', '/tenant-admin/:path*', '/employee/:path*', '/admin/:path*', '/crm/:path*', '/hr/:path*', '/itsupport/:path*', '/api/:path*'],
};
