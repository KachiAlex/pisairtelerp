export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { validateTenantContext } from "@/lib/tenant-admin/utils";
import { requireModuleGate } from "@/lib/api-auth";
import { db } from "@/lib/sql-client";

export async function DELETE(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try {
    const context = validateTenantContext(request, "delete");
    const _gate1 = await requireModuleGate(request, "admin", "write");
    if (_gate1) return _gate1;
    const result = await db.query(
      `DELETE FROM inventory_products WHERE id = $1 AND tenant_slug = $2 RETURNING id`,
      [params.id, context.tenantSlug]
    );
    if ((result.rowCount ?? 0) === 0) {
      return NextResponse.json({ error: "Item not found" }, { status: 404 });
    }
    return NextResponse.json({ message: "Item deleted" });
  } catch (error) {
    console.error("Inventory delete failed:", error);
    return NextResponse.json({ error: "Failed to delete inventory item", details: String((error as any)?.message ?? error) }, { status: 500 });
  }
}
