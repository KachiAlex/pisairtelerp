/**
 * Vendor Payments Service
 * Manages payments to vendors, payment applications, and balance tracking
 */

import { randomUUID } from "crypto";
import { db, sql as SQL, tryBlock } from "../sql-client";
import { createPaymentJournalEntry } from "./accounting";
import { ensureOnce } from "@/lib/ensure-once";

export interface VendorPayment {
  id: string;
  tenantSlug: string;
  paymentNumber: string;
  vendorId: string;
  method: "bank_transfer" | "cash" | "corporate_card" | "other";
  currency: string;
  amount: number;
  appliedAmount: number;
  unappliedAmount: number;
  status: "draft" | "posted" | "reconciled" | "cancelled" | "pending_approval" | "rejected";
  paymentDate: string;
  bankDetails?: Record<string, unknown>;
  applications: PaymentApplication[];
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface PaymentApplication {
  id: string;
  paymentId: string;
  billId: string;
  billNumber: string | null;
  appliedAmount: number;
  createdAt: string;
}

export interface VendorPaymentRecord {
  id: string;
  tenant_slug: string;
  payment_number: string;
  vendor_id: string;
  method: string;
  currency: string;
  amount: number;
  applied_amount: number;
  unapplied_amount: number;
  status: string;
  payment_date: string;
  bank_details?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  created_at: string;
}

export interface PaymentApplicationRecord {
  id: string;
  payment_id: string;
  bill_id: string;
  applied_amount: number;
  created_at: string;
}

/* using imported SQL */

export function ensurePaymentTables(...args: Parameters<typeof ensurePaymentTablesRun>) {
  return ensureOnce("finance/vendor-payments:ensurePaymentTables", () => ensurePaymentTablesRun(...args));
}

async function ensurePaymentTablesRun(sql = SQL) {
  try {
await tryBlock(async () => {
    await sql`select 1 from vendor_payments limit 1`;
    await sql`select 1 from vendor_payment_applications limit 1`;
  
});
} catch {
    console.warn("Payment tables not found, ensure migration has run");
  }
  await sql`alter table vendor_payments add column if not exists approval_id text`;
  await sql`alter table vendor_payments add column if not exists journal_entry_id uuid`;
}

function normalizePayment(record: VendorPaymentRecord, applications: PaymentApplicationRecord[]): VendorPayment {
  return {
    id: record.id,
    tenantSlug: record.tenant_slug,
    paymentNumber: record.payment_number,
    vendorId: record.vendor_id,
    method: record.method as VendorPayment["method"],
    currency: record.currency,
    amount: Number(record.amount),
    appliedAmount: Number(record.applied_amount),
    unappliedAmount: Number(record.unapplied_amount),
    status: record.status as VendorPayment["status"],
    paymentDate: record.payment_date,
    bankDetails: record.bank_details,
    applications: applications.map(app => ({
      id: app.id,
      paymentId: app.payment_id,
      billId: app.bill_id,
      billNumber: (app as any).bill_number ?? null,
      appliedAmount: Number(app.applied_amount),
      createdAt: app.created_at
    })),
    metadata: record.metadata,
    createdAt: record.created_at
  };
}

export async function listVendorPayments(filters: {
  tenantSlug?: string;
  vendorId?: string;
  status?: string;
  method?: string;
  limit?: number;
  offset?: number;
}): Promise<VendorPayment[]> {
  const sql = SQL;
  await ensurePaymentTables(sql);
  
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);

  const whereConditions: any[] = [];
  if (filters.tenantSlug) {
    whereConditions.push(sql`tenant_slug = ${filters.tenantSlug}`);
  }
  
  if (filters.vendorId) {
    whereConditions.push(sql`vendor_id = ${filters.vendorId}`);
  }
  
  if (filters.status) {
    whereConditions.push(sql`status = ${filters.status}`);
  }
  
  if (filters.method) {
    whereConditions.push(sql`method = ${filters.method}`);
  }

  // Build parameterized query to avoid template-tag nested-array typing
  const params: any[] = [];
  let idx = 1;
  let whereText = "";
  if (filters.tenantSlug) {
    params.push(filters.tenantSlug);
    whereText += `tenant_slug = $${idx}`;
    idx++;
  }
  if (filters.vendorId) {
    params.push(filters.vendorId);
    whereText += (whereText ? " and " : "") + `vendor_id = $${idx}`;
    idx++;
  }
  if (filters.status) {
    params.push(filters.status);
    whereText += (whereText ? " and " : "") + `status = $${idx}`;
    idx++;
  }
  if (filters.method) {
    params.push(filters.method);
    whereText += (whereText ? " and " : "") + `method = $${idx}`;
    idx++;
  }

  const baseWhere = whereText ? `where ${whereText} and ` : `where `;
  const queryText = `select * from vendor_payments ${whereText ? `where ${whereText}` : "where true"} order by payment_date desc, created_at desc limit $${idx} offset $${idx + 1}`;
  params.push(limit, offset);
  const records = (await db.query<VendorPaymentRecord>(queryText, params)).rows;

  if (!records.length) return [];

  const paymentIds = records.map(r => r.id);
  const applications = paymentIds.length
    ? (await db.query<PaymentApplicationRecord>(`select a.*, b.bill_number from vendor_payment_applications a left join bills b on b.id = a.bill_id where a.payment_id = any($1) order by a.created_at`, [paymentIds])).rows
    : [];

  const applicationsByPayment: Record<string, PaymentApplicationRecord[]> = {};
  applications.forEach(app => {
    applicationsByPayment[app.payment_id] = applicationsByPayment[app.payment_id] || [];
    applicationsByPayment[app.payment_id].push(app);
  });

  return records.map(record => normalizePayment(record, applicationsByPayment[record.id] || []));
}

export async function getVendorPayment(paymentId: string, tenantSlug?: string): Promise<VendorPayment | null> {
  const sql = SQL;
  await ensurePaymentTables(sql);

  const records = tenantSlug
    ? (await db.query<VendorPaymentRecord>(`select * from vendor_payments where id = $1 and tenant_slug = $2 limit 1`, [paymentId, tenantSlug])).rows
    : (await db.query<VendorPaymentRecord>(`select * from vendor_payments where id = $1 limit 1`, [paymentId])).rows;

  if (!records.length) return null;

  const applications = (await db.query<PaymentApplicationRecord>(`select a.*, b.bill_number from vendor_payment_applications a left join bills b on b.id = a.bill_id where a.payment_id = $1 order by a.created_at`, [paymentId])).rows;

  return normalizePayment(records[0], applications);
}

export async function createVendorPayment(payload: {
  tenantSlug: string;
  vendorId: string;
  method: "bank_transfer" | "cash" | "corporate_card" | "other";
  amount: number;
  paymentDate: string;
  currency?: string;
  bankDetails?: Record<string, unknown>;
  applications?: Array<{
    billId: string;
    appliedAmount: number;
  }>;
  metadata?: Record<string, unknown>;
}): Promise<VendorPayment> {
  const sql = SQL;
  await ensurePaymentTables(sql);

  const id = randomUUID();
  const paymentNumber = `PAY-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const currency = payload.currency || 'NGN';

  // Maker-checker: a payment meeting the tenant's approval threshold (or
  // matching a rule) waits at 'pending_approval' — bill balances and the
  // journal entry are deferred until the chain approves.
  const { requiresApproval } = await import("./approvals");
  const gated = await requiresApproval(payload.tenantSlug, "payment", {
    amount: payload.amount,
    vendorId: payload.vendorId,
  });

  const [record] = (await sql`
    insert into vendor_payments (
      id, tenant_slug, payment_number, vendor_id, method, currency,
      amount, applied_amount, unapplied_amount, status, payment_date,
      bank_details, metadata, created_at
    ) values (
      ${id}, ${payload.tenantSlug}, ${paymentNumber}, ${payload.vendorId},
      ${payload.method}, ${currency}, ${payload.amount}, ${0}, ${payload.amount},
      ${gated ? 'pending_approval' : 'draft'}, ${payload.paymentDate}, ${payload.bankDetails || null},
      ${payload.metadata || null}, now()
    ) returning *
  `) as VendorPaymentRecord[];

  // Process applications if provided
  let applications: PaymentApplicationRecord[] = [];
  if (payload.applications && payload.applications.length > 0) {
    const totalApplied = payload.applications.reduce((sum, app) => sum + app.appliedAmount, 0);
    
    if (totalApplied > payload.amount) {
      throw new Error("Total applied amount cannot exceed payment amount");
    }

    // Every referenced bill must belong to this tenant — otherwise a caller
    // could credit another tenant's AP balance.
    const billIds = payload.applications.map((app) => app.billId);
    const ownedBills = (await sql`
      select id from bills where id::text = any(${billIds}) and tenant_slug = ${payload.tenantSlug}
    `) as any[];
    if (ownedBills.length !== new Set(billIds).size) {
      throw new Error("Bill not found");
    }

    applications = await Promise.all(payload.applications.map(async (app) => {
      const [appRecord] = (await sql`
        insert into vendor_payment_applications (
          id, payment_id, bill_id, applied_amount, created_at
        ) values (
          ${randomUUID()}, ${id}, ${app.billId}, ${app.appliedAmount}, now()
        ) returning *
      `) as PaymentApplicationRecord[];
      
      return appRecord;
    }));

    // Update payment applied amounts
    await sql`
      update vendor_payments
      set applied_amount = ${totalApplied},
          unapplied_amount = ${payload.amount - totalApplied}
      where id = ${id}
    `;

    // Update bill balances and mark paid/partially_paid accordingly — gated
    // payments defer this to the approval outcome.
    if (!gated) {
      await Promise.all(payload.applications.map(async (app) => {
        await sql`
          update bills
          set balance_due = balance_due - ${app.appliedAmount},
              status = case
                when balance_due - ${app.appliedAmount} <= 0.005 then 'paid'
                when balance_due - ${app.appliedAmount} < total then 'partially_paid'
                else status
              end,
              updated_at = now()
          where id = ${app.billId} and tenant_slug = ${payload.tenantSlug}
        `;
        try {
          const { markBillSchedulePaid } = await import("./credit-control");
          await markBillSchedulePaid(payload.tenantSlug, app.billId, app.appliedAmount);
        } catch { /* schedule is advisory */ }
      }));
    }

    // Keep the in-memory record consistent for the journal posting below
    record.applied_amount = totalApplied;
    record.unapplied_amount = payload.amount - totalApplied;
  }

  const payment = normalizePayment(record, applications);

  if (!gated) {
    // Create accounting journal entry — written back so a silent posting
    // failure is detectable (journal_entry_id IS NULL) and approval replay
    // dedup works.
    try {
      const je = await createPaymentJournalEntry(id, payment);
      if (je?.id) {
        await sql`update vendor_payments set journal_entry_id = ${je.id} where id = ${id}`;
      }
    } catch (accountingError) {
      console.error("Failed to create journal entry for payment:", accountingError);
      // Don't fail the payment creation if accounting fails — the ledger
      // integrity report flags posted payments with no journal_entry_id.
    }
  } else {
    try {
      await tryBlock(async () => {
      // Risk escalation: signals that push this payment to a company
      // officer regardless of amount.
      const riskFlags: string[] = [];
      let bankChangedAt: string | null = null;
      try {
await tryBlock(async () => {
        const [v] = (await sql`
          select bank_details_changed_at::text as changed_at
          from vendors where id = ${payload.vendorId} and tenant_slug = ${payload.tenantSlug}
        `) as any[];
        bankChangedAt = v?.changed_at ?? null;
        // Bank details changed <30d — the classic beneficiary-switch window.
        if (bankChangedAt && Date.now() - new Date(bankChangedAt).getTime() < 30 * 86400000) {
          riskFlags.push("vendor_bank_recently_changed");
        }
      
});
} catch { /* column may predate the gate migration */ }
      try {
await tryBlock(async () => {
        const [hist] = (await sql`
          select count(*)::int as prior,
                 count(*) filter (where created_at > now() - interval '7 days')::int as last_week
          from vendor_payments
          where tenant_slug = ${payload.tenantSlug} and vendor_id = ${payload.vendorId}
            and status in ('posted', 'pending_approval')
        `) as any[];
        // First-time payee — no prior payments to this vendor.
        if (Number(hist?.prior ?? 0) === 0) riskFlags.push("first_time_payee");
        // Velocity — 3+ payments to the same vendor inside a week.
        else if (Number(hist?.last_week ?? 0) >= 3) riskFlags.push("payment_velocity");
      
});
} catch { /* history check is best-effort */ }
      // Off-hours request — outside 07:00–19:00 WAT (UTC+1) or on a weekend.
      const now = new Date();
      const watHour = (now.getUTCHours() + 1) % 24;
      const watDay = new Date(now.getTime() + 3600000).getUTCDay();
      if (watHour < 7 || watHour >= 19 || watDay === 0 || watDay === 6) {
        riskFlags.push("off_hours");
      }
      const forceOfficerApproval = riskFlags.length > 0;
      const { initiateApproval } = await import("./approvals");
      const approval = await initiateApproval({
        tenantSlug: payload.tenantSlug,
        entityType: "payment",
        entityId: id,
        requestedBy: (payload.metadata as any)?.createdBy ?? "system",
        entityData: {
          amount: payload.amount,
          vendorId: payload.vendorId,
          paymentNumber,
          reference: paymentNumber,
          requestedByName: (payload.metadata as any)?.createdBy,
          forceOfficerApproval,
          riskFlags,
          bankDetailsChangedAt: bankChangedAt,
        },
      });
      await sql`update vendor_payments set approval_id = ${approval.id} where id = ${id}`;
      });
    } catch (approvalErr) {
      console.error("Vendor payment approval initiation failed:", approvalErr);
    }
  }

  try {
await tryBlock(async () => {
    const { emitEvent } = await import("@/lib/notify");
    const [v] = (await sql`select coalesce(display_name, legal_name) as name, email from vendors where id = ${payload.vendorId} and tenant_slug = ${payload.tenantSlug}`) as any[];
    void emitEvent({
      tenantSlug: payload.tenantSlug,
      eventType: "vendor_payment.made",
      sourceModule: "finance",
      sourceRecordId: id,
      payload: {
        paymentNumber,
        amount: payload.amount,
        method: payload.method,
        vendorName: v?.name ?? null,
        partyEmail: v?.email ?? null,
      },
    });
  
});
} catch (err) {
    console.error("Failed to emit vendor_payment.made:", err);
  }

  return payment;
}

export async function updateVendorPayment(paymentId: string, updates: Partial<VendorPayment>, tenantSlug?: string): Promise<VendorPayment | null> {
  const sql = SQL;
  await ensurePaymentTables(sql);

  // A payment awaiting its approval chain cannot be status-flipped directly —
  // the workflow outcome writes posted/rejected itself.
  if (updates.status) {
    const [pending] = (await sql`
      select id from vendor_payments
      where id = ${paymentId} and status = 'pending_approval'
        ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
      limit 1
    `) as any[];
    if (pending) {
      throw new Error("Payment is awaiting approval — decide it through the approvals workflow");
    }
  }

  const [record] = (await sql`
    update vendor_payments set
      status = coalesce(${updates.status || null}, status),
      metadata = coalesce(${updates.metadata || null}, metadata)
    where id = ${paymentId}
      ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
    returning *
  `) as VendorPaymentRecord[];

  if (!record) return null;

  const applications = (await sql`
    select * from vendor_payment_applications where payment_id = ${paymentId} order by created_at
  `) as PaymentApplicationRecord[];

  return normalizePayment(record, applications);
}

export async function deleteVendorPayment(paymentId: string, tenantSlug?: string): Promise<boolean> {
  const sql = SQL;
  await ensurePaymentTables(sql);

  // Get payment details to reverse applications
  const payment = await getVendorPayment(paymentId, tenantSlug);
  if (!payment) return false;

  // Reverse bill balance updates (tenant predicate protects against
  // applications referencing another tenant's bills)
  await Promise.all(payment.applications.map(async (app) => {
    await sql`
      update bills 
      set balance_due = balance_due + ${app.appliedAmount},
          updated_at = now()
      where id = ${app.billId} ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
    `;
  }));

  // Delete payment (cascade will delete applications)
  const result = tenantSlug
    ? await db.query(`delete from vendor_payments where id = $1 and tenant_slug = $2`, [paymentId, tenantSlug])
    : await db.query(`delete from vendor_payments where id = $1`, [paymentId]);
  return result.rowCount > 0;
}

export async function applyPaymentToBill(paymentId: string, billId: string, appliedAmount: number, tenantSlug?: string): Promise<VendorPayment | null> {
  const sql = SQL;
  await ensurePaymentTables(sql);

  // Get payment and bill details — both must belong to the caller's tenant
  const payment = await getVendorPayment(paymentId, tenantSlug);
  if (!payment) {
    throw new Error("Payment not found");
  }
  if (payment.status === "pending_approval" || payment.status === "rejected") {
    throw new Error(`Payment is ${payment.status} — cannot be applied to bills`);
  }

  const billRecords = tenantSlug
    ? (await db.query<any>(`select * from bills where id = $1 and tenant_slug = $2 limit 1`, [billId, tenantSlug])).rows
    : (await db.query<any>(`select * from bills where id = $1 limit 1`, [billId])).rows;

  if (!billRecords.length) {
    throw new Error("Bill not found");
  }

  const bill = billRecords[0];
  if (bill.status === "pending_approval" || bill.status === "rejected") {
    throw new Error(`Bill is ${bill.status} — cannot receive payments`);
  }

  // Check if application amount is valid
  if (appliedAmount > payment.unappliedAmount) {
    throw new Error("Applied amount exceeds unapplied payment amount");
  }

  const billBalance = Number(bill.balance_due ?? bill.balanceDue ?? 0);
  if (appliedAmount > billBalance) {
    throw new Error("Applied amount exceeds bill balance due");
  }

  // Create application
  const [appRecord] = (await db.query<PaymentApplicationRecord>(`insert into vendor_payment_applications (id, payment_id, bill_id, applied_amount, created_at) values ($1, $2, $3, $4, now()) returning *`, [randomUUID(), paymentId, billId, appliedAmount])).rows as PaymentApplicationRecord[];

  // Update payment applied amounts
  const newAppliedAmount = payment.appliedAmount + appliedAmount;
  const newUnappliedAmount = payment.unappliedAmount - appliedAmount;
  
  await sql`
    update vendor_payments 
    set applied_amount = ${newAppliedAmount},
        unapplied_amount = ${newUnappliedAmount}
    where id = ${paymentId} ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
  `;

  // Update bill balance + status (mirror the createVendorPayment path —
  // without this a fully-paid bill stays 'open' forever).
  await sql`
    update bills 
    set balance_due = balance_due - ${appliedAmount},
        status = case
          when balance_due - ${appliedAmount} <= 0.005 then 'paid'
          when balance_due - ${appliedAmount} < total then 'partially_paid'
          else status
        end,
        updated_at = now()
    where id = ${billId} ${tenantSlug ? sql`and tenant_slug = ${tenantSlug}` : sql``}
  `;
  try {
    const { markBillSchedulePaid } = await import("./credit-control");
    if (tenantSlug) await markBillSchedulePaid(tenantSlug, billId, appliedAmount);
  } catch { /* schedule is advisory */ }

  // Return updated payment
  return getVendorPayment(paymentId);
}

export async function getVendorPaymentSummary(tenantSlug: string, vendorId?: string): Promise<{
  totalPayments: number;
  totalApplied: number;
  totalUnapplied: number;
  paymentCount: number;
}> {
  const sql = SQL;
  await ensurePaymentTables(sql);

  const whereClause = vendorId 
    ? sql`where tenant_slug = ${tenantSlug} and vendor_id = ${vendorId}`
    : sql`where tenant_slug = ${tenantSlug}`;

  const summaryParams: any[] = [];
  let summaryWhere = "";
  let sidx = 1;
  if (vendorId) {
    summaryParams.push(tenantSlug, vendorId);
    summaryWhere = `where tenant_slug = $1 and vendor_id = $2 and status != 'cancelled'`;
  } else {
    summaryParams.push(tenantSlug);
    summaryWhere = `where tenant_slug = $1 and status != 'cancelled'`;
  }
  const summaryQ = `select sum(amount) as total_payments, sum(applied_amount) as total_applied, sum(unapplied_amount) as total_unapplied, count(*) as payment_count from vendor_payments ${summaryWhere}`;
  const summaryRows = (await db.query(summaryQ, summaryParams)).rows;
  const result = summaryRows[0] || {};
  return {
    totalPayments: Number(result.total_payments || 0),
    totalApplied: Number(result.total_applied || 0),
    totalUnapplied: Number(result.total_unapplied || 0),
    paymentCount: Number(result.payment_count || 0)
  };
}
