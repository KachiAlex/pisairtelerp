import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "../lib/sql-client";

/**
 * Accounting correctness audit — runs a full mini accounting cycle on a
 * scratch tenant and asserts the invariants an auditor would check:
 *   - every journal entry balances (debits == credits)
 *   - document flows post the right journal entries
 *   - GL control accounts tie to the AR/AP subledgers
 *   - period close sweeps P&L to retained earnings; reopen unwinds cleanly
 *   - reversals net to zero
 *
 * Requires DATABASE_URL. Test data lives under `__audit_<ts>__` and is
 * deleted before/after the run.
 */
const TENANT = `__audit_${Date.now()}__`;
const T = 300000;

const TABLES = [
  "vendor_payment_applications", "vendor_payments", "bill_items", "bills", "vendors",
  "payment_applications", "finance_payments", "finance_invoice_lines", "finance_invoices",
  "account_closing_balance", "account_balances",
  "journal_entry_lines", "journal_entries", "chart_of_accounts", "fiscal_periods",
];

async function cleanup() {
  for (const t of TABLES) {
    await db.query(`delete from ${t} where tenant_slug = $1`, [TENANT]).catch(() => undefined);
  }
  // JEL has no tenant_slug — sweep orphans left by the JE delete.
  await db
    .query(`delete from journal_entry_lines where journal_entry_id not in (select id from journal_entries)`)
    .catch(() => undefined);
}
beforeAll(cleanup, 120000);
afterAll(cleanup, 120000);

const lines = async (entryId: string) =>
  (await db.query(
    `select * from journal_entry_lines where entry_id = $1 or journal_entry_id = $1`,
    [entryId],
  )).rows as any[];

const postedJEs = async () =>
  (await db.query(
    `select * from journal_entries where tenant_slug = $1 and status = 'posted' order by created_at`,
    [TENANT],
  )).rows as any[];

describe.skipIf(!process.env.DATABASE_URL)("accounting correctness audit", () => {
  it("rejects unbalanced entries; stores consistent totals on balanced ones", async () => {
    const { postGLEntry, GL_ACCOUNTS } = await import("../lib/finance/gl");
    const { seedChartOfAccounts } = await import("../lib/tenant/onboarding");
    await seedChartOfAccounts(TENANT);

    await expect(
      postGLEntry({
        tenantSlug: TENANT,
        entryDate: "2026-03-01",
        referenceType: "manual",
        description: "unbalanced",
        lines: [
          { accountCode: GL_ACCOUNTS.CASH, debitAmount: 100, creditAmount: 0 },
          { accountCode: GL_ACCOUNTS.SALES_REVENUE, debitAmount: 0, creditAmount: 99 },
        ],
      }),
    ).rejects.toThrow(/balance/i);

    const e = await postGLEntry({
      tenantSlug: TENANT,
      entryDate: "2026-03-01",
      referenceType: "manual",
      description: "opening cash",
      lines: [
        { accountCode: GL_ACCOUNTS.CASH, debitAmount: 5000, creditAmount: 0 },
        { accountCode: "3000", debitAmount: 0, creditAmount: 5000 },
      ],
    });
    const je = (await db.query(`select * from journal_entries where id = $1`, [e.id])).rows[0] as any;
    const ls = await lines(e.id);
    const sumD = ls.reduce((s, l) => s + Number(l.debit_amount ?? l.debit ?? 0), 0);
    const sumC = ls.reduce((s, l) => s + Number(l.credit_amount ?? l.credit ?? 0), 0);
    expect(Number(je.total_debit)).toBeCloseTo(sumD, 2);
    expect(Number(je.total_credit)).toBeCloseTo(sumC, 2);
    // Both line column families agree (debit_amount vs debit)
    for (const l of ls) {
      expect(Number(l.debit_amount)).toBeCloseTo(Number(l.debit ?? l.debit_amount), 2);
      expect(Number(l.credit_amount)).toBeCloseTo(Number(l.credit ?? l.credit_amount), 2);
      expect(Number(l.debit_amount) > 0 && Number(l.credit_amount) > 0).toBe(false);
      expect(l.account_code).toBeTruthy();
    }
  }, T);

  it("AR cycle: invoice → JE → partial + full payment → subledger ties to GL", async () => {
    const { insertFinanceInvoice, receiveInvoicePayment } = await import("../lib/finance/db");
    const { GL_ACCOUNTS } = await import("../lib/finance/gl");
    const { glVsSubledgerComparison } = await import("../lib/finance/ledger-integrity");

    const inv = await insertFinanceInvoice({
      tenantSlug: TENANT,
      customerName: "Audit Customer",
      customerCode: "AC-1",
      invoiceNumber: `INV-AUD-${Date.now()}`,
      issuedDate: "2026-03-05",
      dueDate: "2026-04-05",
      currency: "NGN",
      amount: 2650,
      status: "sent",
      lineItems: [
        { description: "Goods", quantity: 2, unitPrice: 1000, amount: 2000, taxRate: 7.5 },
        { description: "Service", quantity: 1, unitPrice: 500, amount: 500, taxRate: 0 },
      ],
    } as any);
    // gross = 2500 + 150 VAT = 2650
    expect(Number(inv.amount)).toBeCloseTo(2650, 2);
    expect(inv.journalEntryId).toBeTruthy();

    const invLines = await lines(inv.journalEntryId!);
    const dr = invLines.filter((l) => Number(l.debit_amount) > 0);
    const cr = invLines.filter((l) => Number(l.credit_amount) > 0);
    expect(dr).toHaveLength(1);
    expect(dr[0].account_code).toBe(GL_ACCOUNTS.ACCOUNTS_RECEIVABLE);
    expect(Number(dr[0].debit_amount)).toBeCloseTo(2650, 2);
    expect(cr.reduce((s, l) => s + Number(l.credit_amount), 0)).toBeCloseTo(2650, 2);
    expect(cr.find((l) => l.account_code === GL_ACCOUNTS.VAT_OUTPUT)).toBeTruthy();

    // Partial payment
    const p1 = await receiveInvoicePayment({
      tenantSlug: TENANT,
      invoiceId: inv.id,
      amount: 1000,
      method: "bank_transfer",
      paymentDate: "2026-03-10",
    });
    expect(Number(p1.invoice.balanceDue)).toBeCloseTo(1650, 2);
    expect(p1.invoice.status).toBe("partially_paid");

    // Overpayment beyond balance must be rejected, not clamped
    await expect(
      receiveInvoicePayment({
        tenantSlug: TENANT,
        invoiceId: inv.id,
        amount: 99999,
        method: "bank_transfer",
        paymentDate: "2026-03-10",
      }),
    ).rejects.toThrow();

    // Full payment
    const p2 = await receiveInvoicePayment({
      tenantSlug: TENANT,
      invoiceId: inv.id,
      amount: 1650,
      method: "cash",
      paymentDate: "2026-03-12",
    });
    expect(p2.invoice.status).toBe("paid");

    // Every posted JE still balances
    for (const je of await postedJEs()) {
      expect(Number(je.total_debit)).toBeCloseTo(Number(je.total_credit), 2);
    }

    const cmp = await glVsSubledgerComparison({ tenantSlug: TENANT });
    expect(cmp.receivable.difference).toBeCloseTo(0, 2);
  }, T);

  it("AP cycle: bill (WHT+VAT) → payment → subledger ties to GL", async () => {
    const { createVendor } = await import("../lib/finance/vendors");
    const { createBill } = await import("../lib/finance/bills");
    const { createVendorPayment } = await import("../lib/finance/vendor-payments");
    const { GL_ACCOUNTS } = await import("../lib/finance/gl");
    const { glVsSubledgerComparison } = await import("../lib/finance/ledger-integrity");

    const vendor = await createVendor({ tenantSlug: TENANT, name: "Audit Vendor", code: "AV-1" } as any);

    const bill = await createBill({
      tenantSlug: TENANT,
      vendorId: vendor.id,
      billDate: "2026-03-06",
      dueDate: "2026-04-06",
      whtRate: 5, // 5% of 2000 = 100 withheld
      items: [
        { description: "Supplies", quantity: 2, unitPrice: 1000, taxRate: 7.5, accountCode: "6100" },
      ],
    });
    // total = 2000 + 150 VAT = 2150; balanceDue = 2150 - 100 WHT = 2050
    expect(Number(bill.total)).toBeCloseTo(2150, 2);
    expect(Number(bill.balanceDue)).toBeCloseTo(2050, 2);

    const billJE = (await postedJEs()).find((j) => j.reference_type === "bill" && j.reference_id === bill.id);
    expect(billJE).toBeTruthy();
    const bl = await lines(billJE.id);
    const apCr = bl.find((l) => l.account_code === GL_ACCOUNTS.ACCOUNTS_PAYABLE);
    expect(Number(apCr.credit_amount)).toBeCloseTo(2050, 2);
    expect(bl.find((l) => l.account_code === GL_ACCOUNTS.WHT_PAYABLE && Number(l.credit_amount) === 100)).toBeTruthy();
    expect(bl.find((l) => l.account_code === GL_ACCOUNTS.VAT_INPUT && Number(l.debit_amount) === 150)).toBeTruthy();

    // Vendor payment covering the bill + an unapplied advance
    const pay = await createVendorPayment({
      tenantSlug: TENANT,
      vendorId: vendor.id,
      method: "bank_transfer",
      amount: 3000,
      paymentDate: "2026-03-15",
      applications: [{ billId: bill.id, appliedAmount: 2050 }],
    });
    expect(Number(pay.unappliedAmount)).toBeCloseTo(950, 2);

    const payJE = (await postedJEs()).find((j) => j.reference_type === "payment" && j.reference_id === pay.id);
    expect(payJE).toBeTruthy();
    const pl = await lines(payJE.id);
    // Unapplied portion must sit on AP as a vendor advance (ERPNext model),
    // NOT on a prepaid expense account — otherwise AP never nets advances.
    const apDebits = pl.filter((l) => l.account_code === GL_ACCOUNTS.ACCOUNTS_PAYABLE && Number(l.debit_amount) > 0);
    expect(apDebits.reduce((s, l) => s + Number(l.debit_amount), 0)).toBeCloseTo(3000, 2);

    const cmp = await glVsSubledgerComparison({ tenantSlug: TENANT });
    expect(cmp.payable.difference).toBeCloseTo(0, 2);
  }, T);

  it("reversal produces a mirror entry and nets the accounts to zero", async () => {
    const { postGLEntry, reverseGLEntry, GL_ACCOUNTS } = await import("../lib/finance/gl");

    const e = await postGLEntry({
      tenantSlug: TENANT,
      entryDate: "2026-03-20",
      referenceType: "manual",
      description: "to be reversed",
      lines: [
        { accountCode: "6100", debitAmount: 777, creditAmount: 0 },
        { accountCode: GL_ACCOUNTS.CASH, debitAmount: 0, creditAmount: 777 },
      ],
    });
    const rev = await reverseGLEntry(e.id, "audit reversal", "auditor");
    const rl = await lines(rev.id);
    expect(rl.find((l) => l.account_code === "6100" && Number(l.credit_amount) === 777)).toBeTruthy();
    expect(rl.find((l) => l.account_code === GL_ACCOUNTS.CASH && Number(l.debit_amount) === 777)).toBeTruthy();

    // Net effect on 6100 across both entries is zero
    const net = (await db.query(
      `select coalesce(sum(l.debit_amount - l.credit_amount),0) net
       from journal_entry_lines l join journal_entries j on l.entry_id = j.id
       where j.tenant_slug = $1 and j.status='posted' and l.account_code = '6100'
         and j.id in ($2, $3)`,
      [TENANT, e.id, rev.id],
    )).rows[0] as any;
    expect(Number(net.net)).toBeCloseTo(0, 2);

    await expect(reverseGLEntry(e.id, "again")).rejects.toThrow();
  }, T);

  it("period close sweeps P&L to retained earnings; reopen unwinds cleanly", async () => {
    const { postGLEntry, closeFiscalPeriod, GL_ACCOUNTS } = await import("../lib/finance/gl");
    const { createFiscalPeriod, reopenFiscalPeriod } = await import("../lib/finance/fiscal-periods");

    const period = await createFiscalPeriod({
      tenantSlug: TENANT,
      name: "Audit Apr 2026",
      fiscalYear: 2026,
      periodNumber: 4,
      periodType: "month",
      startDate: "2026-04-01",
      endDate: "2026-04-30",
    });

    await postGLEntry({
      tenantSlug: TENANT,
      entryDate: "2026-04-10",
      referenceType: "manual",
      description: "april income",
      lines: [
        { accountCode: GL_ACCOUNTS.BANK, debitAmount: 4000, creditAmount: 0 },
        { accountCode: GL_ACCOUNTS.SALES_REVENUE, debitAmount: 0, creditAmount: 4000 },
      ],
    });
    await postGLEntry({
      tenantSlug: TENANT,
      entryDate: "2026-04-11",
      referenceType: "manual",
      description: "april expense",
      lines: [
        { accountCode: "6300", debitAmount: 1500, creditAmount: 0 },
        { accountCode: GL_ACCOUNTS.BANK, debitAmount: 0, creditAmount: 1500 },
      ],
    });

    const { closingEntryId } = await closeFiscalPeriod(period.id, "auditor");
    expect(closingEntryId).toBeTruthy();

    const cl = await lines(closingEntryId!);
    // Revenue debited to zero, expense credited to zero, RE credited with net 2500
    expect(cl.find((l) => l.account_code === GL_ACCOUNTS.SALES_REVENUE && Number(l.debit_amount) === 4000)).toBeTruthy();
    expect(cl.find((l) => l.account_code === "6300" && Number(l.credit_amount) === 1500)).toBeTruthy();
    const re = cl.find((l) => l.account_code === GL_ACCOUNTS.RETAINED_EARNINGS);
    expect(Number(re.credit_amount)).toBeCloseTo(2500, 2);

    // Posting into the closed period is rejected
    await expect(
      postGLEntry({
        tenantSlug: TENANT,
        entryDate: "2026-04-15",
        referenceType: "manual",
        description: "late posting",
        lines: [
          { accountCode: GL_ACCOUNTS.CASH, debitAmount: 1, creditAmount: 0 },
          { accountCode: GL_ACCOUNTS.SALES_REVENUE, debitAmount: 0, creditAmount: 1 },
        ],
      }),
    ).rejects.toThrow(/period/i);

    // Reopen unwinds: flags cleared so posting works again, closing JE reversed
    await reopenFiscalPeriod(period.id, TENANT);
    const reopened = (await db.query(`select * from fiscal_periods where id = $1`, [period.id])).rows[0] as any;
    expect(reopened.status).toBe("open");
    expect(reopened.allow_posting).not.toBe(false);
    expect(reopened.locked_at).toBeNull();

    // The closing JE must be reversed on reopen (ERPNext cancels the PCV)
    const closingNet = (await db.query(
      `select coalesce(sum(l.debit_amount - l.credit_amount),0) net
       from journal_entry_lines l join journal_entries j on l.entry_id = j.id
       where j.tenant_slug = $1 and j.status='posted' and l.account_code = $2
         and coalesce(j.posting_date, j.entry_date) between '2026-04-01' and '2026-04-30'`,
      [TENANT, GL_ACCOUNTS.SALES_REVENUE],
    )).rows[0] as any;
    expect(Number(closingNet.net)).toBeCloseTo(-4000, 2); // original credit stands again
  }, T);

  it("account merge rewrites GL lines and redirects new postings to the target", async () => {
    const { postGLEntry, GL_ACCOUNTS } = await import("../lib/finance/gl");
    const { mergeAccount } = await import("../lib/finance/merge");

    // Two scratch leaf accounts under the same root — codes are globally
    // unique, so stamp them per run.
    const stamp = String(Date.now()).slice(-6);
    const srcCode = `9${stamp}0`;
    const tgtCode = `9${stamp}1`;
    const mk = async (code: string, name: string) => {
      await db.query(
        `insert into chart_of_accounts (id, tenant_slug, code, name, type, account_code, account_name, account_type, currency, is_active, created_at, updated_at)
         values (gen_random_uuid(), $1, $2, $3, 'expense', $2, $3, 'EXPENSE', 'NGN', true, now(), now())`,
        [TENANT, code, name],
      );
      return (await db.query(`select id::text as id from chart_of_accounts where code = $1 and tenant_slug = $2`, [code, TENANT])).rows[0].id as string;
    };
    const srcId = await mk(srcCode, "Audit Merge Source");
    const tgtId = await mk(tgtCode, "Audit Merge Target");

    await postGLEntry({
      tenantSlug: TENANT,
      entryDate: "2026-03-22",
      referenceType: "manual",
      description: "pre-merge",
      lines: [
        { accountCode: srcCode, debitAmount: 500, creditAmount: 0 },
        { accountCode: GL_ACCOUNTS.CASH, debitAmount: 0, creditAmount: 500 },
      ],
    });

    const { rewrote } = await mergeAccount({ tenantSlug: TENANT, sourceId: srcId, targetId: tgtId });
    expect(rewrote.journal_entry_lines).toBe(1);

    // Historical line now carries the target
    const hist = (await db.query(
      `select l.account_code from journal_entry_lines l
       join journal_entries j on l.entry_id = j.id
       where j.tenant_slug = $1 and l.account_id = $2`,
      [TENANT, tgtId],
    )).rows[0] as any;
    expect(hist.account_code).toBe(tgtCode);

    // Posting to the merged code redirects to the target
    const e = await postGLEntry({
      tenantSlug: TENANT,
      entryDate: "2026-03-23",
      referenceType: "manual",
      description: "post-merge",
      lines: [
        { accountCode: srcCode, debitAmount: 250, creditAmount: 0 },
        { accountCode: GL_ACCOUNTS.CASH, debitAmount: 0, creditAmount: 250 },
      ],
    });
    const ls = await lines(e.id);
    expect(ls.find((l) => l.account_code === tgtCode && Number(l.debit_amount) === 250)).toBeTruthy();
    expect(ls.find((l) => l.account_code === srcCode)).toBeFalsy();
  }, T);

  it("global invariant: trial balance ties for the whole tenant", async () => {
    const r = (await db.query(
      `select coalesce(sum(total_debit),0) d, coalesce(sum(total_credit),0) c
       from journal_entries where tenant_slug = $1 and status = 'posted'`,
      [TENANT],
    )).rows[0] as any;
    expect(Number(r.d)).toBeCloseTo(Number(r.c), 2);
    // No JE line is an orphan; no JE has <2 lines
    const orphans = (await db.query(
      `select count(*)::int n from journal_entry_lines l
       left join journal_entries j on l.entry_id = j.id where j.id is null`,
    )).rows[0] as any;
    expect(orphans.n).toBe(0);
    const thin = (await db.query(
      `select count(*)::int n from journal_entries j
       where tenant_slug = $1 and status='posted'
         and (select count(*) from journal_entry_lines l where l.entry_id = j.id) < 2`,
      [TENANT],
    )).rows[0] as any;
    expect(thin.n).toBe(0);
  }, T);
});
