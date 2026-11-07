export const dynamic = "force-dynamic";
import { NextResponse } from 'next/server';
import { validateTenantContext } from "@/lib/tenant-admin/utils";
import { requireModuleGate } from "@/lib/api-auth";
import { updateProject, toProjectResponse } from "@/lib/projects/db";

async function restore(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
    const { id } = await params;
  try {
    const context = validateTenantContext(request as any, "write");
    const _gate1 = await requireModuleGate(request, "projects", "write");
    if (_gate1) return _gate1;
    const updated = await updateProject(id, context.tenantSlug, { status: "IN_PROGRESS" } as any);
    if (!updated) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }
    return NextResponse.json({
      success: true,
      id: id,
      project: toProjectResponse(updated),
      message: 'Project restored successfully',
    });
  } catch (error) {
    console.error('Failed to restore project:', error);
    const message = error instanceof Error ? error.message : 'Failed to restore project';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export const POST = restore;
export const PATCH = restore;
