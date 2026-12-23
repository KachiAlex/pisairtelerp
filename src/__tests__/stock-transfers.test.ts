import { describe, it, expect, beforeAll, afterAll } from "vitest";
let db: any;

const T = "__xfer_verify__";
const W1 = "w_src_v", W2 = "w_dst_v", P = "prod_xfer_v";

describe("two-step transfer lifecycle", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) return;
    db = (await import("../lib/sql-client")).db;
    await db.query(`delete from inventory_stock_transfers where tenant_slug=$1`, [T]).catch(() => {});
    await db.query(`delete from inventory_products where tenant_slug=$1`, [T]).catch(() => {});
    const { ensureWarehouseTables } = await import("../lib/inventory/warehouses");
    await ensureWarehouseTables();
    await db.query(`delete from inventory_warehouses where tenant_slug=$1`, [T]).catch(() => {});
    await db.query(`insert into inventory_products (id, tenant_slug, sku, name, category, unit_cost, current_stock, location) values ($1,$2,'SKU-V','Verify','g',100,50,'Main')`, [P, T]);
    const { createWarehouse } = await import("../lib/inventory/warehouses");
    const w1 = await createWarehouse(T, { name: "Source", code: "SRC-V" });
    const w2 = await createWarehouse(T, { name: "Dest", code: "DST-V" });
    const { adjustStockBalance } = await import("../lib/inventory/warehouses");
    await adjustStockBalance(T, "SKU-V", w1.id, 50);
    (global as any).__w = { w1: w1.id, w2: w2.id };
  });
  afterAll(async () => {
    if (!db) return;
    await db.query(`delete from inventory_stock_transfers where tenant_slug=$1`, [T]).catch(() => {});
    await db.query(`delete from inventory_products where tenant_slug=$1`, [T]).catch(() => {});
    await db.query(`delete from inventory_warehouses where tenant_slug=$1`, [T]).catch(() => {});
    await db.query(`delete from inventory_stock_balances where tenant_slug=$1`, [T]).catch(() => {});
    await db.query(`delete from inventory_stock_movements where tenant_slug=$1`, [T]).catch(() => {});
  });

  it("dispatch parks goods in transit; receive lands them at destination", async () => {
    if (!db) return;
    const { w1, w2 } = (global as any).__w;
    const id = "xfer_v1";
    await db.query(`insert into inventory_stock_transfers (id, tenant_slug, product_id, product_sku, quantity, from_location, to_location, from_warehouse_id, to_warehouse_id, status) values ($1,$2,$3,'SKU-V',10,'Main','Branch',$4,$5,'pending')`, [id, T, P, w1, w2]);
    const { dispatchTransfer, receiveTransfer } = await import("../lib/inventory/transfers");
    const d = await dispatchTransfer(T, id, "u1");
    expect(d.status).toBe("dispatched");
    expect(d.in_transit_warehouse_id).toBeTruthy();
    const r = await receiveTransfer(T, id, { receivedQuantity: 4, userId: "u1" });
    expect(r.status).toBe("partially_received");
    const r2 = await receiveTransfer(T, id, { receivedQuantity: 2, final: true, shortageAction: "variance", userId: "u1" });
    expect(r2.status).toBe("completed");
    expect(Number(r2.received_quantity)).toBe(6);
    expect(Number(r2.shortage_quantity)).toBe(4);
    expect(r2.variance_journal_entry_id).toBeTruthy();
  }, 180000);
});
