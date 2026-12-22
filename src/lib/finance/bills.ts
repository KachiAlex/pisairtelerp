/**
 * Bills & Payables Service
 * Manages vendor bills, accounts payable, and aging
 */

import { randomUUID } from "crypto";
import { db, sql as SQL, tryBlock, tryStatement, withTransaction } from "../sql-client";
import { createBillJournalEntry } from "./accounting";
import { ensurePurchaseOrderTables } from "./purchase-orders";
import { ensureOnce } from "@/lib/ensure-once";

export interface BillItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate?: number;
  lineAmount: number;
  accountCode?: string;
  metadata?: Record<string, unknown>;
}

export interface Bill {
  id: string;
  tenantSlug: string;
  billNumber: string;
  vendorId: string;
  poId?: string;
  branchId?: string;
  billDate: string;
  dueDate?: string;
  currency: string;
  subtotal: number;
  taxes: number;
  total: number;
  /** Withholding tax deducted at source — credited to WHT payable, not the vendor. */
  whtRate?: number;
  whtAmount: number;
  /** Amount actually owed to the vendor: total − whtAmount. */
  balanceDue: number;
  status: "draft" | "open" | "partially_paid" | "paid" | "overdue" | "cancelled" | "pending_approval" | "rejected";
  items: BillItem[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface BillRecord {
  id: string;
  tenant_slug: string;
  bill_number: string;
  vendor_id: string;
  po_id?: string;
  branch_id?: string;
  bill_date: string;
  due_date?: string;
  currency: string;
  subtotal: number;
  taxes: number;
  total: number;
  wht_rate?: number;
  wht_amount?: number;
  balance_due: number;
  status: string;
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface BillItemRecord {
  id: string;
  bill_id: string;
  description: string;
  quantity: number;
  unit_price: number;
  tax_rate?: number;
  line_amount: number;
  account_code?: string;
  metadata?: Record<string, unknown>;
}

export interface AgingReport {
  vendorId: string;
  vendorName: string;
  current: number; // 0-30 days
  days31: number; // 31-60 days
  days61: number; // 61-90 days
  days90: number; // 90+ days
  total: number;
}

/* using imported SQL */

export function ensureBillTables(...args: Parameters<typeof ensureBillTablesRun>) {
  return ensureOnce("finance/bills:ensureBillTables", () => ensureBillTablesRun(...args));
}

async function ensureBillTablesRun(sql = SQL) {
  // Tables should already exist from migration, but ensure for development
  await sql`alter table if exists bills add column if not exists wht_rate numeric(5,2)`;
  await sql`alter table if exists bills add column if not exists wht_amount numeric(18,2) not null default 0`;
  await sql`alter table if exists bills add column if not exists approval_id text`;
  await sql`alter table if exists bills add column if not exists journal_entry_id uuid`;
  try {
await tryBlock(async () => {
    await sql`select 1 from bills limit 1`;
    await sql`select 1 from bill_items limit 1`;
  
});
} catch {
    console.warn("Bill tables not found, creating...");
    try {
await tryBlock(async () => {
      await db.query(`
        create table if not exists bills (
          id uuid primary key default gen_random_uuid(),
          tenant_slug text not null,
          bill_number text not null,
          vendor_id uuid not null,
          po_id uuid null,
          created_by uuid null,
          branch_id uuid null,
          bill_date date not null,
          due_date date null,
          currency text not null default 'NGN',
          subtotal numeric(18,2) not null default 0,
          taxes numeric(18,2) not null default 0,
          total numeric(18,2) not null default 0,
          wht_rate numeric(5,2) null,
          wht_amount numeric(18,2) not null default 0,
          balance_due numeric(18,2) not null default 0,
          status text not null default 'draft',
          metadata jsonb null,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now()
        )
      `);
    
});
} catch (e: any) {
      console.warn('ensureBillTables: ignoring bills create error:', e.message);
    }

    try {
await tryBlock(async () => {
      await db.query(`
        create table if not exists bill_items (
          id uuid primary key default gen_random_uuid(),
          bill_id uuid not null references bills(id) on delete cascade,
          description text,
          quantity numeric(12,4) not null default 1,
          unit_price numeric(18,2) not null default 0,
          tax_rate numeric(5,2) null,
          line_amount numeric(18,2) not null default 0,
          account_code text null,
          metadata jsonb null
        )
      `);
    
});
} catch (e: any) {
      console.warn('ensureBillTables: ignoring bill_items create error:', e.message);
    }

    const indexes = [
      'create index if not exists bills_tenant_idx on bills (tenant_slug)',
      'create unique index if not exists bill_tenant_number_uq on bills (tenant_slug, bill_number)',
      'create index if not exists bills_vendor_idx on bills (vendor_id)',
      'create index if not exists bills_status_idx on bills (status)',
      'create index if not exists bill_items_bill_idx on bill_items (bill_id)'
    ];

    for (const idxSql of indexes) {
      try {
        await tryStatement(() => db.query(idxSql));
      } catch (e: any) {
        console.warn('ensureBillTables: ignoring index error:', e.message);
      }
    }
  }
}

function normalizeBill(record: BillRecord, items: BillItemRecord[]): Bill {
  return {
    id: record.id,
    tenantSlug: record.tenant_slug,
    billNumber: record.bill_number,
    vendorId: record.vendor_id,
    poId: record.po_id,
    branchId: record.branch_id,
    billDate: record.bill_date,
    dueDate: record.due_date,
    currency: record.currency,
    subtotal: Number(record.subtotal),
    taxes: Number(record.taxes),
    total: Number(record.total),
    whtRate: record.wht_rate != null ? Number(record.wht_rate) : undefined,
    whtAmount: Number(record.wht_amount ?? 0),
    balanceDue: Number(record.balance_due),
    status: record.status as Bill["status"],
    items: items.map(item => ({
      id: item.id,
      description: item.description,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unit_price),
      taxRate: item.tax_rate ? Number(item.tax_rate) : undefined,
      lineAmount: Number(item.line_amount),
      accountCode: item.account_code,
      metadata: item.metadata
    })),
    metadata: record.metadata,
    createdAt: record.created_at,
    updatedAt: record.updated_at
  };
}

export async function listBills(filters: {
  tenantSlug: string;
  vendorId?: string;
  status?: string;
  branchId?: string;
  overdueOnly?: boolean;
  limit?: number;
  offset?: number;
}): Promise<Bill[]> {
  const sql = SQL;
  await ensureBillTables(sql);
  
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);

  const params: any[] = [];
  let paramIndex = 1;
  let whereClause = `tenant_slug = $${paramIndex}`;
  params.push(filters.tenantSlug);
  paramIndex++;

  if (filters.vendorId) {
    whereClause += ` and vendor_id = $${paramIndex}`;
    params.push(filters.vendorId);
    paramIndex++;
  }

  if (filters.status) {
    whereClause += ` and status = $${paramIndex}`;
    params.push(filters.status);
    paramIndex++;
  }

  if (filters.branchId) {
    whereClause += ` and branch_id = $${paramIndex}`;
    params.push(filters.branchId);
    paramIndex++;
  }

  if (filters.overdueOnly) {
    whereClause += ` and due_date < current_date and balance_due > 0`;
  }

  const queryText = `select * from bills where ${whereClause} order by bill_date desc, created_at desc limit $${paramIndex} offset $${paramIndex + 1}`;
  params.push(limit, offset);

  const records = (await db.query<BillRecord>(queryText, params)).rows;

  if (!records.length) return [];

  const items = (await db.query<BillItemRecord>(
    `select * from bill_items where bill_id = any($1) order by id`,
    [records.map(r => r.id)]
  )).rows;

  const itemsByBill: Record<string, BillItemRecord[]> = {};
  items.forEach(item => {
    itemsByBill[item.bill_id] = itemsByBill[item.bill_id] || [];
    itemsByBill[item.bill_id].push(item);
  });

  return records.map(record => normalizeBill(record, itemsByBill[record.id] || []));
}

export async function getBill(billId: string, tenantSlug?: string): Promise<Bill | null> {
  const sql = SQL;
  await ensureBillTables(sql);

  const records = (await sql`
    select * from bills
    where id = ${billId}
      ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
    limit 1
  `) as BillRecord[];

  if (!records.length) return null;

  const items = (await sql`
    select * from bill_items where bill_id = ${billId} order by id
  `) as BillItemRecord[];

  return normalizeBill(records[0], items);
}

export async function createBill(payload: {
  tenantSlug: string;
  vendorId: string;
  poId?: string;
  branchId?: string;
  billDate: string;
  dueDate?: string;
  currency?: string;
  /** Withholding tax rate (%) applied to the subtotal — withheld and remitted to FIRS. */
  whtRate?: number;
  items: Array<{
    description: string;
    quantity: number;
    unitPrice: number;
    taxRate?: number;
    accountCode?: string;
    metadata?: Record<string, unknown>;
  }>;
  metadata?: Record<string, unknown>;
}): Promise<Bill> {
  const sql = SQL;
  await ensureBillTables(sql);

  const id = randomUUID();
  const billNumber = `BILL-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const currency = payload.currency || 'NGN';
  
  // Calculate totals
  const subtotal = payload.items.reduce((sum, item) => 
    sum + (item.quantity * item.unitPrice), 0);
  const taxes = payload.items.reduce((sum, item) => {
    const lineAmount = item.quantity * item.unitPrice;
    const taxAmount = item.taxRate ? lineAmount * (item.taxRate / 100) : 0;
    return sum + taxAmount;
  }, 0);
  const total = subtotal + taxes;
  const whtAmount = payload.whtRate
    ? Math.round((subtotal * payload.whtRate) / 100 * 100) / 100
    : 0;
  // The vendor is paid net of WHT — the withheld portion is remitted to FIRS.
  const balanceDue = total - whtAmount;

  // Budget enforcement: bills charge expense/asset accounts on their lines.
  const codedItems = payload.items.filter((i) => i.accountCode);
  if (codedItems.length) {
    const { enforceBudget } = await import("./budget-control");
    await enforceBudget({
      tenantSlug: payload.tenantSlug,
      fiscalYear: new Date(payload.billDate).getUTCFullYear(),
      lines: codedItems.map((i) => ({
        accountCode: i.accountCode!,
        amount: i.quantity * i.unitPrice,
      })),
      record: {
        actualType: "INVOICE",
        transactionCode: billNumber,
        transactionDate: payload.billDate,
      },
    });
  }

  // Maker-checker: a bill meeting the tenant's approval threshold (or
  // matching a rule) stays 'pending_approval' — its AP journal and tax
  // ledger entries are deferred until the chain approves.
  const { requiresApproval } = await import("./approvals");
  const gated = await requiresApproval(payload.tenantSlug, "bill", {
    amount: total,
    vendorId: payload.vendorId,
  });

  const [record] = (await sql`
    insert into bills (
      id, tenant_slug, bill_number, vendor_id, po_id, branch_id,
      bill_date, due_date, currency, subtotal, taxes, total, wht_rate, wht_amount,
      balance_due, status, metadata, payment_term_id, created_at, updated_at
    ) values (
      ${id}, ${payload.tenantSlug}, ${billNumber}, ${payload.vendorId},
      ${payload.poId || null}, ${payload.branchId || null},
      ${payload.billDate}, ${payload.dueDate || null}, ${currency},
      ${subtotal}, ${taxes}, ${total}, ${payload.whtRate ?? null}, ${whtAmount},
      ${balanceDue}, ${gated ? "pending_approval" : "open"}, ${payload.metadata || null},
      ${(payload as any).paymentTermId || null}, now(), now()
    ) returning *
  `);

  // Insert bill items
  const itemRecords = await Promise.all(payload.items.map(async (item, index) => {
    const lineAmount = item.quantity * item.unitPrice;
    const taxAmount = item.taxRate ? lineAmount * (item.taxRate / 100) : 0;
    const totalLineAmount = lineAmount + taxAmount;
    
    const [itemRecord] = (await sql`
      insert into bill_items (
        id, bill_id, description, quantity, unit_price, tax_rate,
        line_amount, account_code, metadata
      ) values (
        ${randomUUID()}, ${id}, ${item.description}, ${item.quantity},
        ${item.unitPrice}, ${item.taxRate || null}, ${totalLineAmount},
        ${item.accountCode || null}, ${(item as any).metadata || null}
      ) returning *
    `) as BillItemRecord[];
    
    return itemRecord;
  }));

  const bill = normalizeBill(record, itemRecords);

  // Due schedule from the payment-term template (or the bill's own due
  // date when none). Built for every bill — gated or not — so AP aging
  // and payment walks have a spine even while the JE is deferred.
  try {
    const { buildBillSchedule } = await import("./credit-control");
    await buildBillSchedule({
      tenantSlug: payload.tenantSlug,
      billId: id,
      billDate: payload.billDate,
      amount: total,
      paymentTermId: (payload as any).paymentTermId ?? null,
      dueDate: payload.dueDate,
    });
  } catch (schedErr) {
    console.error("Failed to build bill payment schedule:", schedErr);
  }

  if (!gated) {
    // Create accounting journal entry — the entry id is written back so a
    // silent posting failure is detectable as journal_entry_id IS NULL on an
    // open bill.
    try {
      const je = await createBillJournalEntry(id, bill);
      if (je?.id) {
        await sql`update bills set journal_entry_id = ${je.id} where id = ${id}`;
      }
    } catch (accountingError) {
      console.error("Failed to create journal entry for bill:", accountingError);
      // Don't fail the bill creation if accounting fails — the ledger
      // integrity report flags open bills with no journal_entry_id.
    }

    // Statutory ledger: input VAT claimable + WHT withheld feed the tax returns
    try {
      const { recordBillTaxes } = await import("./localization");
      await recordBillTaxes({
        tenantSlug: payload.tenantSlug,
        billId: id,
        billNumber,
        vendorId: payload.vendorId,
        date: payload.billDate,
        subtotal,
        vatAmount: taxes,
        whtAmount,
        whtRate: payload.whtRate,
      });
    } catch (taxErr) {
      console.error("Failed to record bill tax transactions:", taxErr);
    }
  } else {
    try {
      await tryBlock(async () => {
        const { initiateApproval } = await import("./approvals");
        const approval = await initiateApproval({
          tenantSlug: payload.tenantSlug,
          entityType: "bill",
          entityId: id,
          requestedBy: (payload.metadata as any)?.createdBy ?? "system",
          entityData: {
            amount: total,
            vendorId: payload.vendorId,
            billNumber,
            reference: billNumber,
            requestedByName: (payload.metadata as any)?.createdBy,
          },
        });
        await sql`alter table bills add column if not exists approval_id text`;
        await sql`update bills set approval_id = ${approval.id} where id = ${id}`;
      });
    } catch (approvalErr) {
      console.error("Bill approval initiation failed:", approvalErr);
    }
  }

  try {
await tryBlock(async () => {
    const { emitEvent } = await import("@/lib/notify");
    const [v] = (await sql`select coalesce(display_name, legal_name) as name, email from vendors where id = ${payload.vendorId} and tenant_slug = ${payload.tenantSlug}`) as any[];
    void emitEvent({
      tenantSlug: payload.tenantSlug,
      eventType: "bill.created",
      sourceModule: "finance",
      sourceRecordId: id,
      payload: {
        billNumber,
        total: bill.total ?? subtotal + taxes - whtAmount,
        vendorName: v?.name ?? null,
        partyEmail: v?.email ?? null,
        vendorId: payload.vendorId,
        dueDate: payload.dueDate,
      },
    });
  
});
} catch (err) {
    console.error("Failed to emit bill.created:", err);
  }

  return bill;
}

export async function updateBill(billId: string, updates: Partial<Bill>, tenantSlug?: string): Promise<Bill | null> {
  const sql = SQL;
  await ensureBillTables(sql);

  // A bill awaiting its approval chain cannot be status-flipped directly —
  // the workflow outcome writes the terminal status itself.
  if (updates.status) {
    const [pending] = (await sql`
      select id from bills
      where id = ${billId} and status = 'pending_approval'
        ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
      limit 1
    `) as any[];
    if (pending) {
      throw new Error("Bill is awaiting approval — decide it through the approvals workflow");
    }
  }

  const [record] = (await sql`
    update bills set
      status = coalesce(${updates.status || null}, status),
      due_date = coalesce(${updates.dueDate || null}, due_date),
      balance_due = coalesce(${updates.balanceDue !== undefined ? updates.balanceDue : null}, balance_due),
      metadata = coalesce(${updates.metadata || null}, metadata),
      updated_at = now()
    where id = ${billId}
      ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
    returning *
  `) as BillRecord[];

  if (!record) return null;

  const items = (await sql`
    select * from bill_items where bill_id = ${billId} order by id
  `) as BillItemRecord[];

  return normalizeBill(record, items);
}

export async function deleteBill(billId: string, tenantSlug?: string): Promise<boolean> {
  const sql = SQL;
  await ensureBillTables(sql);

  const result = tenantSlug
    ? await db.query<{ count: number }>(`delete from bills where id = $1 and tenant_slug = $2`, [billId, tenantSlug])
    : await db.query<{ count: number }>(`delete from bills where id = $1`, [billId]);
  return result.count > 0;
}

export function convertPOToBill(poId: string, payload: {
  billDate: string;
  dueDate?: string;
  currency?: string;
  whtRate?: number;
  metadata?: Record<string, unknown>;
}, tenantSlug?: string): Promise<Bill | null> {
  return withTransaction(() => convertPOToBillTx(poId, payload, tenantSlug));
}

async function convertPOToBillTx(poId: string, payload: {
  billDate: string;
  dueDate?: string;
  currency?: string;
  whtRate?: number;
  metadata?: Record<string, unknown>;
}, tenantSlug?: string): Promise<Bill | null> {
  const sql = SQL;
  await ensureBillTables(sql);
  await ensurePurchaseOrderTables(sql);

  // Get PO details — scoped to the caller's tenant so a foreign PO can't be
  // converted into a bill.
  const poRecords = (await sql`
    select * from purchase_orders
    where id = ${poId}
      ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
    limit 1
  `) as any[];

  if (!poRecords.length) return null;

  const po = poRecords[0];
  if (po.status === "pending_approval") {
    throw new Error(`Purchase order ${po.order_number} is pending approval`);
  }
  if (po.status === "rejected") {
    throw new Error(`Purchase order ${po.order_number} was rejected`);
  }

  // Get PO items
  const poItems = (await sql`
    select * from purchase_order_items where coalesce(purchase_order_id, po_id) = ${poId}
  `) as any[];

  // Three-way match — when receipts exist for this PO, a line may only be
  // billed up to what was physically received, minus what prior bills
  // already consumed. POs without any receipts keep the legacy
  // bill-the-full-order behavior.
  let receiptCount: any;
  try {
await tryBlock(async () => {
    [receiptCount] = (await sql`
      select count(*)::int as c from purchase_receipts
      where purchase_order_id = ${poId} and tenant_slug = ${po.tenant_slug}
        and status = 'received'
    `) as any[];
  
});
} catch {
    receiptCount = { c: 0 };
  }
  const hasReceipts = Number(receiptCount?.c ?? 0) > 0;

  let itemsToBill = poItems.map((item) => ({ item, qty: Number(item.quantity) }));
  if (hasReceipts) {
    // Billed-so-far per line, keyed on sku (bill lines carry it via metadata).
    let billedRows: any[] = [];
    try {
await tryBlock(async () => {
      billedRows = (await sql`
        select coalesce(bi.metadata->>'sku', bi.description) as line_key,
               sum(bi.quantity) as billed_qty
        from bill_items bi
        join bills b on b.id = bi.bill_id
        where b.po_id = ${poId} and b.tenant_slug = ${po.tenant_slug}
          and b.status not in ('rejected','cancelled','void')
        group by 1
      `) as any[];
    
});
} catch { /* bill_items metadata column may not exist yet */ }
    const billedByKey = new Map(billedRows.map((r) => [String(r.line_key), Number(r.billed_qty)]));
    itemsToBill = poItems.map((item) => {
      const key = item.sku ?? item.description;
      const billed = billedByKey.get(String(key)) ?? 0;
      const billable = Math.max(0, Number(item.received_quantity ?? 0) - billed);
      return { item, qty: billable };
    }).filter(({ qty }) => qty > 0);
    if (!itemsToBill.length) {
      throw new Error(
        `Nothing to bill on ${po.order_number}: all received quantities are already billed ` +
        `(or no goods have been received yet — post a purchase receipt first)`
      );
    }
  }

  // Create bill from PO
  return createBill({
    tenantSlug: po.tenant_slug,
    vendorId: po.supplier_id,
    poId: poId,
    branchId: po.branch_id,
    billDate: payload.billDate,
    dueDate: payload.dueDate,
    currency: payload.currency || po.currency,
    whtRate: payload.whtRate,
    items: itemsToBill.map(({ item, qty }) => ({
      description: item.description,
      quantity: qty,
      unitPrice: Number(item.unit_price),
      taxRate: item.tax_rate ? Number(item.tax_rate) : undefined,
      accountCode: item.account_code,
      // Carry the PO line's sku so three-way match can key bill lines the
      // same way it keys PO lines.
      metadata: item.sku ? { sku: item.sku } : undefined
    })),
    metadata: payload.metadata
  });
}

export async function getAgingReport(tenantSlug: string): Promise<AgingReport[]> {
  const sql = SQL;
  await ensureBillTables(sql);

  const today = new Date().toISOString().split('T')[0];
  
  const results = (await sql`
    with aging as (
      select 
        b.vendor_id,
        v.legal_name as vendor_name,
        case 
          when b.due_date >= current_date - interval '30 days' then b.balance_due
          else 0
        end as current,
        case 
          when b.due_date >= current_date - interval '60 days' 
          and b.due_date < current_date - interval '30 days' then b.balance_due
          else 0
        end as days31,
        case 
          when b.due_date >= current_date - interval '90 days' 
          and b.due_date < current_date - interval '60 days' then b.balance_due
          else 0
        end as days61,
        case 
          when b.due_date < current_date - interval '90 days' then b.balance_due
          else 0
        end as days90,
        b.balance_due
      from bills b
      join vendors v on b.vendor_id::text = v.id::text
      where b.tenant_slug = ${tenantSlug}
      and b.status in ('open', 'partially_paid')
      and b.balance_due > 0
    )
    select 
      vendor_id,
      vendor_name,
      sum(current) as current,
      sum(days31) as days31,
      sum(days61) as days61,
      sum(days90) as days90,
      sum(balance_due) as total
    from aging
    group by vendor_id, vendor_name
    order by total desc
  `) as any[];

  return results.map(row => ({
    vendorId: row.vendor_id,
    vendorName: row.vendor_name,
    current: Number(row.current),
    days31: Number(row.days31),
    days61: Number(row.days61),
    days90: Number(row.days90),
    total: Number(row.total)
  }));
}

export async function updateBillStatuses(tenantSlug: string): Promise<number> {
  const sql = SQL;
  await ensureBillTables(sql);

  const result = await db.query<{ count: number }>(
    `update bills set status = case when balance_due <= 0 then 'paid' when balance_due < total then 'partially_paid' when due_date < current_date and balance_due > 0 then 'overdue' else status end, updated_at = now() where tenant_slug = $1 and status in ('open','partially_paid')`,
    [tenantSlug]
  );

  return result.count;
}
