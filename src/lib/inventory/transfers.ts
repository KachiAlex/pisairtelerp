import { db } from "../sql-client";
import { ensureOnce } from "../ensure-once";
import { postGLEntry, GL_ACCOUNTS } from "../finance/gl";

export function ensureStockTransferTables() {
  return ensureOnce("inventory/transfers:ensure", async () => {
    await db.query(`
      create table if not exists inventory_stock_transfers (
        id text primary key,
        tenant_slug text not null,
        product_id text not null,
        quantity integer not null,
        from_location text not null,
        to_location text not null,
        status text not null default 'pending' check (status in ('pending','completed','cancelled')),
        created_at timestamptz default now(),
        completed_at timestamptz
      )
    `);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists from_warehouse_id text`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists to_warehouse_id text`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists product_sku text`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists serial_nos jsonb`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists lot_no text`);
    // Two-step dispatch → transit → receipt lifecycle
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists dispatched_at timestamptz`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists dispatched_by text`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists in_transit_warehouse_id text`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists received_quantity numeric not null default 0`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists received_at timestamptz`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists received_by text`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists shortage_quantity numeric not null default 0`);
    await db.query(`alter table if exists inventory_stock_transfers add column if not exists variance_journal_entry_id uuid`);
    await db.query(`alter table if exists inventory_stock_transfers drop constraint if exists inventory_stock_transfers_status_check`);
    await db.query(`alter table if exists inventory_stock_transfers add constraint inventory_stock_transfers_status_check
      check (status in ('pending','dispatched','partially_received','completed','cancelled'))`);
    await db.query(`create index if not exists idx_stock_transfers_tenant on inventory_stock_transfers (tenant_slug)`);
    await db.query(`create index if not exists idx_stock_transfers_in_transit on inventory_stock_transfers (tenant_slug, status) where status in ('dispatched','partially_received')`);
  });
}

/**
 * Two-step inter-warehouse transfers (ERPNext Stock Entry → Goods In Transit):
 *
 *   pending ──dispatch──▶ dispatched ──receive──▶ partially_received ──▶ completed
 *                │                │  goods parked in a transit warehouse between
 *                │                │  the two legs; shortage on final receipt
 *                │                │  posts a variance JE, or 'return' sends the
 *                │                │  remainder back to the source.
 *                └──cancel────────┴── (dispatched/partial cancel returns stock)
 *
 * The gated action `stock_transfer_completion` fires at DISPATCH — that's the
 * moment goods leave the source warehouse. Receiving is ungated.
 *
 * Legacy free-text transfers (no warehouse ids) keep the old atomic behavior:
 * dispatch completes them in one step.
 */
export async function dispatchTransfer(tenantSlug: string, transferId: string, userId?: string) {
  await ensureStockTransferTables();
  const transfer = (await db.query(
    `select * from inventory_stock_transfers where id = $1 and tenant_slug = $2`,
    [transferId, tenantSlug]
  )).rows[0];
  if (!transfer) throw new Error("Transfer not found");
  if (transfer.status !== "pending") throw new Error(`Transfer is already ${transfer.status}`);

  if (transfer.from_warehouse_id && transfer.to_warehouse_id) {
    const { getOrCreateTransitWarehouse, transferStock } = await import("./warehouses");
    const transit = await getOrCreateTransitWarehouse(tenantSlug, transfer.to_warehouse_id);
    const product = (await db.query(
      `select sku, name, unit_cost from inventory_products where id = $1 and tenant_slug = $2`,
      [transfer.product_id, tenantSlug]
    )).rows[0];
    await transferStock({
      tenantSlug,
      productSku: transfer.product_sku ?? product?.sku ?? String(transfer.product_id),
      productName: product?.name,
      quantity: Number(transfer.quantity),
      unitCost: Number(product?.unit_cost ?? 0),
      fromWarehouseId: transfer.from_warehouse_id,
      toWarehouseId: transit.id,
      referenceId: transfer.id,
      serialNos: Array.isArray(transfer.serial_nos) ? transfer.serial_nos : undefined,
      lotNo: transfer.lot_no ?? undefined,
      notes: "Dispatch to transit",
    });
    return (await db.query(
      `update inventory_stock_transfers
         set status = 'dispatched', dispatched_at = now(), dispatched_by = $3,
             in_transit_warehouse_id = $4
       where id = $1 and tenant_slug = $2 returning *`,
      [transferId, tenantSlug, userId ?? null, transit.id]
    )).rows[0];
  }

  // Legacy free-text location path — no warehouse to park stock in, so the
  // transfer completes atomically as before.
  await db.query(
    `update inventory_products set location = $1 where id = $2 and tenant_slug = $3 and location = $4`,
    [transfer.to_location, transfer.product_id, tenantSlug, transfer.from_location]
  );
  return (await db.query(
    `update inventory_stock_transfers
       set status = 'completed', dispatched_at = now(), dispatched_by = $3,
           received_quantity = quantity, received_at = now(), received_by = $3, completed_at = now()
     where id = $1 and tenant_slug = $2 returning *`,
    [transferId, tenantSlug, userId ?? null]
  )).rows[0];
}

/** Back-compat: the gated action replays through this — it is now the dispatch step. */
export const completeStockTransfer = dispatchTransfer;

export async function receiveTransfer(
  tenantSlug: string,
  transferId: string,
  input: { receivedQuantity?: number; final?: boolean; shortageAction?: "variance" | "return"; userId?: string } = {}
) {
  await ensureStockTransferTables();
  const transfer = (await db.query(
    `select * from inventory_stock_transfers where id = $1 and tenant_slug = $2`,
    [transferId, tenantSlug]
  )).rows[0];
  if (!transfer) throw new Error("Transfer not found");
  if (!["dispatched", "partially_received"].includes(transfer.status)) {
    throw new Error(`Transfer is ${transfer.status} — dispatch it first`);
  }
  const transitId = transfer.in_transit_warehouse_id;
  if (!transitId) throw new Error("Transfer has no in-transit warehouse");

  const alreadyReceived = Number(transfer.received_quantity ?? 0);
  const outstanding = Number(transfer.quantity) - alreadyReceived;
  const qty = input.receivedQuantity !== undefined ? Number(input.receivedQuantity) : outstanding;
  if (qty < 0 || qty > outstanding || (qty === 0 && !input.final)) {
    throw new Error(`receivedQuantity must be ${input.final ? "0 ≤" : "0 <"} qty ≤ ${outstanding}`);
  }

  const product = (await db.query(
    `select sku, name, unit_cost from inventory_products where id = $1 and tenant_slug = $2`,
    [transfer.product_id, tenantSlug]
  )).rows[0];
  const sku = transfer.product_sku ?? product?.sku ?? String(transfer.product_id);
  const unitCost = Number(product?.unit_cost ?? 0);
  const { transferStock } = await import("./warehouses");

  if (qty > 0) await transferStock({
    tenantSlug,
    productSku: sku,
    productName: product?.name,
    quantity: qty,
    unitCost,
    fromWarehouseId: transitId,
    toWarehouseId: transfer.to_warehouse_id,
    referenceId: transfer.id,
    serialNos: Array.isArray(transfer.serial_nos) ? transfer.serial_nos : undefined,
    lotNo: transfer.lot_no ?? undefined,
    notes: "Receipt at destination",
  });

  const remaining = outstanding - qty;
  let varianceJeId: string | null = transfer.variance_journal_entry_id ?? null;
  let shortageQty = Number(transfer.shortage_quantity ?? 0);
  let status = "partially_received";

  if (remaining > 0 && input.final) {
    if (input.shortageAction === "return") {
      // Remainder goes back to the source warehouse.
      await transferStock({
        tenantSlug,
        productSku: sku,
        productName: product?.name,
        quantity: remaining,
        unitCost,
        fromWarehouseId: transitId,
        toWarehouseId: transfer.from_warehouse_id,
        referenceId: transfer.id,
        notes: "Unreceived remainder returned to source",
      });
      status = "completed";
    } else {
      // Default: write the shortage off — stock out of transit + variance JE
      // (same pattern as stock-control reconciliations).
      const { recordStockMovement } = await import("./stock-movements");
      await recordStockMovement(tenantSlug, {
        productSku: sku,
        productName: product?.name ?? sku,
        movementType: "adjustment",
        quantity: -remaining,
        unitCost,
        referenceType: "stock_transfer_shortage",
        referenceId: transfer.id,
        warehouseId: transitId,
        notes: `Transfer ${transfer.id} — received short at destination`,
      }, { skipJournalEntry: true });
      const shortageValue = remaining * unitCost;
      if (shortageValue > 0) {
        const je = await postGLEntry({
          tenantSlug,
          entryDate: new Date(),
          journalType: "ADJUSTMENT",
          description: `Transfer shortage — ${sku} ×${remaining} lost in transit`,
          referenceType: "stock_transfer_shortage",
          referenceId: transfer.id,
          lines: [
            { accountCode: GL_ACCOUNTS.MATERIAL_VARIANCE, debitAmount: shortageValue, description: "Stock lost in transit" },
            { accountCode: GL_ACCOUNTS.RAW_MATERIALS, creditAmount: shortageValue, description: "Relieve in-transit inventory" },
          ],
          createdBy: input.userId,
        });
        varianceJeId = je.id;
      }
      shortageQty += remaining;
      status = "completed";
    }
  } else if (remaining === 0) {
    status = "completed";
  }

  return (await db.query(
    `update inventory_stock_transfers
       set status = $3, received_quantity = received_quantity + $4,
           received_at = now(), received_by = $5,
           shortage_quantity = $6, variance_journal_entry_id = coalesce($7, variance_journal_entry_id),
           completed_at = case when $3 = 'completed' then now() else completed_at end
     where id = $1 and tenant_slug = $2 returning *`,
    [transferId, tenantSlug, status, qty, input.userId ?? null, shortageQty, varianceJeId]
  )).rows[0];
}

/** Cancel: pending rows just close; in-flight stock returns to the source. */
export async function cancelTransfer(tenantSlug: string, transferId: string, userId?: string) {
  await ensureStockTransferTables();
  const transfer = (await db.query(
    `select * from inventory_stock_transfers where id = $1 and tenant_slug = $2`,
    [transferId, tenantSlug]
  )).rows[0];
  if (!transfer) throw new Error("Transfer not found");
  if (["completed", "cancelled"].includes(transfer.status)) {
    throw new Error(`Transfer is already ${transfer.status}`);
  }

  const transitId = transfer.in_transit_warehouse_id;
  const outstanding = Number(transfer.quantity) - Number(transfer.received_quantity ?? 0);
  if (transitId && outstanding > 0 && transfer.from_warehouse_id) {
    const product = (await db.query(
      `select sku, name, unit_cost from inventory_products where id = $1 and tenant_slug = $2`,
      [transfer.product_id, tenantSlug]
    )).rows[0];
    const { transferStock } = await import("./warehouses");
    await transferStock({
      tenantSlug,
      productSku: transfer.product_sku ?? product?.sku ?? String(transfer.product_id),
      productName: product?.name,
      quantity: outstanding,
      unitCost: Number(product?.unit_cost ?? 0),
      fromWarehouseId: transitId,
      toWarehouseId: transfer.from_warehouse_id,
      referenceId: transfer.id,
      notes: "Transfer cancelled — returned to source",
    });
  }

  return (await db.query(
    `update inventory_stock_transfers set status = 'cancelled', completed_at = now()
     where id = $1 and tenant_slug = $2 returning *`,
    [transferId, tenantSlug]
  )).rows[0];
}
