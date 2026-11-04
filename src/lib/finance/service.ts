
import type { FinanceDashboardSnapshot, FinanceFilters } from "@/lib/finance/types";
import {
  ensureFinanceTables,
  type FinanceAccountRecord,
  type FinanceScheduleRecord,
  type FinanceExpenseCategoryRecord,
  type FinanceTrendPointRecord,
} from "@/lib/finance/db";
import { db, sql as SQL, tryBlock } from "../sql-client";

/* using imported SQL */
const DEFAULT_CURRENCY = "₦";
const MS_PER_DAY = 24 * 60 * 60 * 1000;

type FinanceDataSets = {
  accounts: FinanceAccountRecord[];
  receivables: FinanceScheduleRecord[];
  payables: FinanceScheduleRecord[];
  expenses: FinanceExpenseCategoryRecord[];
  trendPoints: FinanceTrendPointRecord[];
};

export async function getFinanceDashboardSnapshot(filters: FinanceFilters): Promise<FinanceDashboardSnapshot> {
  const sql = SQL;
  await ensureFinanceTables(sql);

  const data = await fetchFinanceData(filters);

  const mappedTrend: FinanceDashboardSnapshot["trend"] = data.trendPoints.length ? mapTrendSeries(data.trendPoints) : { labels: [], revenue: [], expenses: [] };

  return {
    metrics: buildFinanceMetrics({ accounts: data.accounts, receivables: data.receivables, trend: mappedTrend }),
    trend: mappedTrend,
    receivables: data.receivables.length ? data.receivables.map(mapScheduleRow) : [],
    payables: data.payables.length ? data.payables.map(mapScheduleRow) : [],
    cashAccounts: data.accounts.length ? data.accounts.map(mapAccountRow) : [],
    expenseBreakdown: data.expenses.length ? data.expenses.map(mapExpenseRow) : [],
  };
}

async function fetchFinanceData(filters: FinanceFilters): Promise<FinanceDataSets> {
  // Use parameterized queries via db.query to avoid template-tag nested-array typing
  const paramsA: any[] = [filters.tenantSlug];
  let idx = 1;
  let whereExtra = "";
  if (filters.regionId) {
    idx++;
    paramsA.push(filters.regionId);
    whereExtra += ` and (region_id is null or region_id = $${idx})`;
  }
  if (filters.branchId) {
    idx++;
    paramsA.push(filters.branchId);
    whereExtra += ` and (branch_id is null or branch_id = $${idx})`;
  }

  const accountsQ = `select * from finance_accounts where tenant_slug = $1 ${whereExtra} order by balance desc`;
  const accountsP = db.query<FinanceAccountRecord>(accountsQ, paramsA).then((r) => r.rows);

  const paramsR: any[] = [filters.tenantSlug];
  idx = 1;
  let whereR = " and document_type = 'receivable'";
  if (filters.regionId) {
    idx++;
    paramsR.push(filters.regionId);
    whereR += ` and (region_id is null or region_id = $${idx})`;
  }
  if (filters.branchId) {
    idx++;
    paramsR.push(filters.branchId);
    whereR += ` and (branch_id is null or branch_id = $${idx})`;
  }
  const receivablesQ = `select * from finance_schedules where tenant_slug = $1 ${whereR} order by due_date asc limit 12`;
  const receivablesP = db.query<FinanceScheduleRecord>(receivablesQ, paramsR).then((r) => r.rows);

  const paramsP: any[] = [filters.tenantSlug];
  idx = 1;
  let whereP = " and document_type = 'payable'";
  if (filters.regionId) {
    idx++;
    paramsP.push(filters.regionId);
    whereP += ` and (region_id is null or region_id = $${idx})`;
  }
  if (filters.branchId) {
    idx++;
    paramsP.push(filters.branchId);
    whereP += ` and (branch_id is null or branch_id = $${idx})`;
  }
  const payablesQ = `select * from finance_schedules where tenant_slug = $1 ${whereP} order by due_date asc limit 12`;
  const payablesP = db.query<FinanceScheduleRecord>(payablesQ, paramsP).then((r) => r.rows);

  const paramsE: any[] = [filters.tenantSlug];
  idx = 1;
  let whereE = "";
  if (filters.regionId) {
    idx++;
    paramsE.push(filters.regionId);
    whereE += ` and (region_id is null or region_id = $${idx})`;
  }
  if (filters.branchId) {
    idx++;
    paramsE.push(filters.branchId);
    whereE += ` and (branch_id is null or branch_id = $${idx})`;
  }
  const expensesQ = `select * from finance_expense_categories where tenant_slug = $1 ${whereE} order by amount desc limit 10`;
  const expensesP = db.query<FinanceExpenseCategoryRecord>(expensesQ, paramsE).then((r) => r.rows);

  const paramsT: any[] = [filters.tenantSlug, filters.timeframe];
  idx = 2;
  let whereT = " and timeframe = $2";
  if (filters.regionId) {
    idx++;
    paramsT.push(filters.regionId);
    whereT += ` and (region_id is null or region_id = $${idx})`;
  }
  if (filters.branchId) {
    idx++;
    paramsT.push(filters.branchId);
    whereT += ` and (branch_id is null or branch_id = $${idx})`;
  }
  const trendQ = `select * from finance_trend_points where tenant_slug = $1 ${whereT} order by created_at asc`;
  const trendPointsP = db.query<FinanceTrendPointRecord>(trendQ, paramsT).then((r) => r.rows);

  const [accounts, receivables, payables, expenses, trendPoints] = await Promise.all([
    accountsP, receivablesP, payablesP, expensesP, trendPointsP,
  ]);
  return { accounts, receivables, payables, expenses, trendPoints };
}

function mapAccountRow(row: FinanceAccountRecord): FinanceDashboardSnapshot["cashAccounts"][number] {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    balance: formatCurrencyCompact(Number(row.balance ?? 0), row.currency ?? DEFAULT_CURRENCY),
    currency: row.currency ?? DEFAULT_CURRENCY,
    trend: row.trend === "down" ? "down" : "up",
    change: formatAccountChange(row),
    region: humanizeOrgLabel(row.region_id) ?? "Global",
    bankName: row.bank_name ?? null,
    accountName: row.account_name ?? null,
    maskedAccountNumber: row.account_number
      ? `•••• ${String(row.account_number).slice(-4)}`
      : null,
  };
}

function mapScheduleRow(row: FinanceScheduleRecord): FinanceDashboardSnapshot["receivables"][number] {
  return {
    id: row.id,
    entity: row.entity_name,
    amount: formatCurrencyCompact(Number(row.amount ?? 0), row.currency ?? DEFAULT_CURRENCY),
    dueDate: formatDueDate(row.due_date),
    status: normalizeScheduleStatus(row.status),
    branch: humanizeOrgLabel(row.branch_id) ?? humanizeOrgLabel(row.region_id) ?? "Global",
  };
}

function mapExpenseRow(row: FinanceExpenseCategoryRecord): FinanceDashboardSnapshot["expenseBreakdown"][number] {
  return {
    label: row.label,
    amount: formatCurrencyCompact(Number(row.amount ?? 0), DEFAULT_CURRENCY),
    delta: formatPercentDelta(row.delta_percent ?? 0),
    direction: row.direction === "down" ? "down" : "up",
  };
}

function mapTrendSeries(rows: FinanceTrendPointRecord[]): FinanceDashboardSnapshot["trend"] {
  const sorted = [...rows].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  return {
    labels: sorted.map((row) => row.label),
    revenue: sorted.map((row) => Number(row.revenue ?? 0)),
    expenses: sorted.map((row) => Number(row.expenses ?? 0)),
  };
}

function buildFinanceMetrics(input: {
  accounts: FinanceAccountRecord[];
  receivables: FinanceScheduleRecord[];
  trend: FinanceDashboardSnapshot["trend"];
}): FinanceDashboardSnapshot["metrics"] {
  const totalRevenue = sumArray(input.trend.revenue);
  const totalExpenses = sumArray(input.trend.expenses);
  const revenueDelta = computeSeriesDelta(input.trend.revenue);
  const expenseDelta = computeSeriesDelta(input.trend.expenses);
  const netCash = input.accounts.reduce((total, account) => total + Number(account.balance ?? 0), 0);
  const netCashDelta = input.accounts.reduce((total, account) => total + Number(account.change_value ?? 0), 0);
  const dsoDays = calculateDsoDays(input.receivables);
  const dsoDelta = dsoDays - 45; // target benchmark
  const monthlyBurn = totalExpenses || 1;
  const cashRunwayMonths = Math.max(netCash / (monthlyBurn / 4 || 1), 0); // approximate quarter view
  const cashRunwayDelta = cashRunwayMonths - 12;

  return [
    {
      label: "Monthly revenue",
      value: formatCurrencyCompact(totalRevenue, DEFAULT_CURRENCY),
      delta: formatPercentDelta(revenueDelta),
      trend: revenueDelta >= 0 ? "up" : "down",
      description: "vs start of period",
    },
    {
      label: "OpEx burn",
      value: formatCurrencyCompact(totalExpenses, DEFAULT_CURRENCY),
      delta: formatPercentDelta(expenseDelta),
      trend: expenseDelta >= 0 ? "up" : "down",
      description: "timeframe spend",
    },
    {
      label: "Days sales outstanding",
      value: `${dsoDays} days`,
      delta: formatSignedNumber(dsoDelta, 0),
      trend: dsoDelta <= 0 ? "up" : "down",
      description: "collections velocity",
    },
    {
      label: "Cash runway",
      value: `${cashRunwayMonths.toFixed(1)} mo`,
      delta: formatSignedNumber(cashRunwayDelta, 1),
      trend: cashRunwayDelta >= 0 ? "up" : "down",
      description: formatCurrencyCompact(netCash, DEFAULT_CURRENCY),
    },
  ];
}

function normalizeScheduleStatus(status?: string | null): "current" | "due_soon" | "overdue" {
  if (status === "due_soon" || status === "overdue") {
    return status;
  }
  return "current";
}

function formatAccountChange(row: FinanceAccountRecord): string {
  if (row.change_value === null || row.change_value === undefined) {
    return "Stable";
  }
  const value = Number(row.change_value);
  if (!Number.isFinite(value) || value === 0) {
    return "Stable";
  }
  const formatted = formatCurrencyCompact(Math.abs(value), row.currency ?? DEFAULT_CURRENCY);
  const prefix = value >= 0 ? "+" : "-";
  const period = row.change_period ? ` vs ${row.change_period}` : "";
  return `${prefix}${formatted} ${period}`.trim();
}

function formatDueDate(dateInput: string | Date): string {
  const due = new Date(dateInput);
  if (Number.isNaN(due.getTime())) {
    return "No due date";
  }
  const diffMs = due.getTime() - Date.now();
  const diffDays = Math.round(diffMs / MS_PER_DAY);
  if (diffDays > 1) {
    return `Due in ${diffDays}d`;
  }
  if (diffDays === 1) {
    return "Due tomorrow";
  }
  if (diffDays === 0) {
    return "Today";
  }
  return `${Math.abs(diffDays)}d overdue`;
}

function formatCurrencyCompact(value: number, currency = DEFAULT_CURRENCY): string {
  if (!Number.isFinite(value)) {
    return `${currency}0`;
  }
  const formatter = new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: value >= 1_000_000 ? 1 : 0,
  });
  const formatted = formatter.format(Math.abs(value));
  return `${value < 0 ? "-" : ""}${currency}${formatted}`;
}

function formatPercentDelta(value: number): string {
  if (!Number.isFinite(value) || value === 0) {
    return "0%";
  }
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(1)}%`;
}

function formatSignedNumber(value: number, digits: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < Math.pow(10, -digits) / 2) {
    return "0";
  }
  const formatted = value.toFixed(digits);
  if (value > 0) {
    return `+${formatted}`;
  }
  return formatted;
}

function sumArray(values: number[]): number {
  return values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
}

function computeSeriesDelta(series: number[]): number {
  if (series.length < 2) {
    return 0;
  }
  const first = series[0] ?? 0;
  const last = series[series.length - 1] ?? 0;
  const baseline = Math.abs(first) > 1 ? Math.abs(first) : 1;
  return ((last - first) / baseline) * 100;
}

function calculateDsoDays(receivables: FinanceScheduleRecord[]): number {
  if (!receivables.length) {
    return 42;
  }
  const now = Date.now();
  const totalDays = receivables.reduce((total, doc) => {
    const due = new Date(doc.due_date).getTime();
    if (Number.isNaN(due)) {
      return total;
    }
    const diffDays = (now - due) / MS_PER_DAY;
    return total + Math.max(diffDays, 0);
  }, 0);
  return Math.max(Math.round(totalDays / receivables.length), 15);
}

function humanizeOrgLabel(value?: string | null): string | undefined {
  if (!value) {
    return undefined;
  }
  return value
    .split(/[-_]/g)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
}
// GL Posting and Journal Entry Service

import type { Expense, ExpenseTaxType } from "@/lib/finance/types";

export type JournalEntry = {
  id?: string;
  tenant_id?: string;
  expenseId?: string;
  account?: string;
  accountId?: string;
  debit?: number;
  credit?: number;
  description?: string;
  reference?: string;
  entryDate?: string;
  lines?: Array<{ tenant_id: string; account_id: string; amount: number; side: "debit" | "credit" }>;
  status?: string;
  created_at?: string;
  posted_at?: string;
  createdAt?: string;
};

/**
 * Generate journal entries for an expense based on its type and tax treatment
 * Supports 6 scenarios: Standard Vendor, VAT, WHT, Prepaid, Reimbursement, Cash
 */
export function generateExpenseJournalEntries(expense: Expense): JournalEntry[] {
  const entries: JournalEntry[] = [];
  const date = new Date().toISOString();
  const baseRef = `EXP-${expense.id.substring(0, 8)}`;

  switch (expense.type) {
    case "vendor": {
      // Scenario 1 & 2: Standard Vendor Purchase (with optional VAT/WHT)
      // Debit: Expense GL account (category-specific)
      const expenseGl = getGLAccountForCategory(expense.categoryId);
      entries.push({
        id: `je_${expense.id}_1`,
        expenseId: expense.id,
        account: `Expense - ${expense.category}`,
        accountId: expenseGl,
        debit: expense.amount,
        credit: 0,
        description: `Vendor expense: ${expense.description}`,
        reference: baseRef,
        entryDate: expense.date,
        createdAt: date,
      });

      // Credit: Payable (GL 2100)
      entries.push({
        id: `je_${expense.id}_2`,
        expenseId: expense.id,
        account: "Accounts Payable",
        accountId: "2100",
        debit: 0,
        credit: expense.amount,
        description: `Payable to ${expense.vendor || "vendor"}`,
        reference: baseRef,
        entryDate: expense.date,
        createdAt: date,
      });

      // Handle VAT or WHT if applicable
      if (expense.taxType === "VAT") {
        // Scenario 2: VAT Entry
        // Debit: Input Tax (GL 1050) - recoverable
        entries.push({
          id: `je_${expense.id}_3`,
          expenseId: expense.id,
          account: "Input Tax - VAT",
          accountId: "1050",
          debit: expense.taxAmount,
          credit: 0,
          description: `VAT 7.5% on vendor purchase`,
          reference: baseRef,
          entryDate: expense.date,
          createdAt: date,
        });

        // Credit: Payable (increase by tax)
        entries.push({
          id: `je_${expense.id}_4`,
          expenseId: expense.id,
          account: "Accounts Payable",
          accountId: "2100",
          debit: 0,
          credit: expense.taxAmount,
          description: `VAT payable on vendor purchase`,
          reference: baseRef,
          entryDate: expense.date,
          createdAt: date,
        });
      } else if (expense.taxType === "WHT") {
        // Scenario 3: WHT Entry (professional services)
        // Debit: WHT Receivable (GL 1600)
        entries.push({
          id: `je_${expense.id}_3`,
          expenseId: expense.id,
          account: "Withholding Tax Receivable",
          accountId: "1600",
          debit: expense.taxAmount,
          credit: 0,
          description: `WHT 5% on professional services`,
          reference: baseRef,
          entryDate: expense.date,
          createdAt: date,
        });

        // Credit: Payable (already includes WHT)
        // Amount paid to vendor = gross - WHT
        const netAmount = expense.amount - expense.taxAmount;
        entries.push({
          id: `je_${expense.id}_4`,
          expenseId: expense.id,
          account: "Accounts Payable",
          accountId: "2100",
          debit: 0,
          credit: netAmount,
          description: `Net payable to vendor (after WHT)`,
          reference: baseRef,
          entryDate: expense.date,
          createdAt: date,
        });
      }
      break;
    }

    case "reimbursement": {
      // Scenario 5: Employee Reimbursement
      // Debit: Expense GL account
      const expenseGl = getGLAccountForCategory(expense.categoryId);
      entries.push({
        id: `je_${expense.id}_1`,
        expenseId: expense.id,
        account: `Expense - ${expense.category}`,
        accountId: expenseGl,
        debit: expense.amount,
        credit: 0,
        description: `Employee reimbursement: ${expense.description}`,
        reference: baseRef,
        entryDate: expense.date,
        createdAt: date,
      });

      // Credit: Employee Receivable (GL 1300) - will be offset when reimbursed
      entries.push({
        id: `je_${expense.id}_2`,
        expenseId: expense.id,
        account: "Employee Advances/Receivables",
        accountId: "1300",
        debit: 0,
        credit: expense.amount,
        description: `Reimbursement to employee`,
        reference: baseRef,
        entryDate: expense.date,
        createdAt: date,
      });

      // Handle tax on reimbursement
      if (expense.taxType === "VAT") {
        entries.push({
          id: `je_${expense.id}_3`,
          expenseId: expense.id,
          account: "Input Tax - VAT",
          accountId: "1050",
          debit: expense.taxAmount,
          credit: 0,
          description: `VAT on reimbursable expense`,
          reference: baseRef,
          entryDate: expense.date,
          createdAt: date,
        });

        entries.push({
          id: `je_${expense.id}_4`,
          expenseId: expense.id,
          account: "Employee Advances/Receivables",
          accountId: "1300",
          debit: 0,
          credit: expense.taxAmount,
          description: `VAT component of reimbursement`,
          reference: baseRef,
          entryDate: expense.date,
          createdAt: date,
        });
      }
      break;
    }

    case "cash": {
      // Scenario 6: Cash Expense (petty cash)
      // Debit: Expense GL account
      const expenseGl = getGLAccountForCategory(expense.categoryId);
      entries.push({
        id: `je_${expense.id}_1`,
        expenseId: expense.id,
        account: `Expense - ${expense.category}`,
        accountId: expenseGl,
        debit: expense.amount,
        credit: 0,
        description: `Cash expense: ${expense.description}`,
        reference: baseRef,
        entryDate: expense.date,
        createdAt: date,
      });

      // Credit: Cash (GL 1000)
      entries.push({
        id: `je_${expense.id}_2`,
        expenseId: expense.id,
        account: "Cash on Hand",
        accountId: "1000",
        debit: 0,
        credit: expense.amount,
        description: `Cash payment for expense`,
        reference: baseRef,
        entryDate: expense.date,
        createdAt: date,
      });
      break;
    }

    case "prepaid": {
      // Scenario 4: Prepaid Expense (multi-period)
      // Debit: Prepaid GL (GL 1200) - amortized over periods
      entries.push({
        id: `je_${expense.id}_1`,
        expenseId: expense.id,
        account: "Prepaid Expenses",
        accountId: "1200",
        debit: expense.amount,
        credit: 0,
        description: `Prepaid ${expense.category} (to be amortized)`,
        reference: baseRef,
        entryDate: expense.date,
        createdAt: date,
      });

      // Credit: Payable or Cash
      const creditAccount = expense.vendor ? "2100" : "1000"; // Payable or Cash
      const creditLabel = expense.vendor ? "Accounts Payable" : "Cash on Hand";
      entries.push({
        id: `je_${expense.id}_2`,
        expenseId: expense.id,
        account: creditLabel,
        accountId: creditAccount,
        debit: 0,
        credit: expense.amount,
        description: `Payment for prepaid ${expense.category}`,
        reference: baseRef,
        entryDate: expense.date,
        createdAt: date,
      });

      // Add amortization note to metadata
      if (expense.prepaidSchedule) {
        entries.push({
          id: `je_${expense.id}_3`,
          expenseId: expense.id,
          account: "Prepaid Amortization Schedule",
          accountId: "1200",
          debit: 0,
          credit: 0,
          description: `Amortization: ${JSON.stringify(expense.prepaidSchedule)}`,
          reference: baseRef,
          entryDate: expense.date,
          createdAt: date,
        });
      }
      break;
    }
  }

  return entries;
}

/**
 * Get GL account for expense category
 */
export function getGLAccountForCategory(categoryId: string): string {
  const categoryGLMap: Record<string, string> = {
    cat_travel: "6010",
    cat_supplies: "6020",
    cat_meals: "6030",
    cat_insurance: "6040",
    cat_professional: "6050",
  };
  return categoryGLMap[categoryId] || "6999"; // Default to miscellaneous expense
}

/**
 * Get GL account for tax type
 */
function getGLAccountForTax(taxType: ExpenseTaxType): string {
  switch (taxType) {
    case "VAT":
      return "1050"; // Input Tax - Recoverable
    case "WHT":
      return "2080"; // Withholding Tax Payable
    default:
      return "";
  }
}

/**
 * Calculate budget usage for an expense
 */
export function calculateBudgetUsage(categoryLimit: number | undefined, spent: number): {
  usage: number;
  status: "normal" | "warning" | "critical";
} {
  if (!categoryLimit || categoryLimit === 0) {
    return { usage: 0, status: "normal" };
  }

  const percentage = (spent / categoryLimit) * 100;
  let status: "normal" | "warning" | "critical" = "normal";

  if (percentage >= 95) {
    status = "critical";
  } else if (percentage >= 80) {
    status = "warning";
  }

  return {
    usage: Math.min(percentage, 100),
    status,
  };
}

/**
 * Determine approval routing based on amount
 */
export function determineApprovalRoute(amount: number): {
  levels: Array<{ level: number; role: "MANAGER" | "FINANCE" | "EXECUTIVE"; threshold: number }>;
  routeDescription: string;
} {
  if (amount <= 50000) {
    return {
      levels: [{ level: 1, role: "MANAGER", threshold: 50000 }],
      routeDescription: "Manager approval only (≤ ₦50,000)",
    };
  } else if (amount <= 500000) {
    return {
      levels: [
        { level: 1, role: "MANAGER", threshold: 50000 },
        { level: 2, role: "FINANCE", threshold: 500000 },
      ],
      routeDescription: "Manager + Finance approval (₦50K - ₦500K)",
    };
  } else {
    return {
      levels: [
        { level: 1, role: "MANAGER", threshold: 50000 },
        { level: 2, role: "FINANCE", threshold: 500000 },
        { level: 3, role: "EXECUTIVE", threshold: Infinity },
      ],
      routeDescription: "All 3 levels required (> ₦500K)",
    };
  }
}

/**
 * Validate that journal lines are balanced (debits = credits)
 */
export function validateJournalLines(lines: Array<{ tenant_id: string; account_id: string; amount: number; side: "debit" | "credit" }>): boolean {
  const debits = lines.filter(l => l.side === "debit").reduce((sum, l) => sum + l.amount, 0);
  const credits = lines.filter(l => l.side === "credit").reduce((sum, l) => sum + l.amount, 0);
  
  if (debits !== credits) {
    throw new Error(`Journal lines are unbalanced: debits (${debits}) != credits (${credits})`);
  }
  return true;
}

/**
 * Create a journal entry
 */
export function createJournalEntry(entry: any): any {
  return {
    id: `JE-${Date.now()}`,
    ...entry,
    status: "draft",
    created_at: new Date().toISOString(),
  };
}

/**
 * Post a journal entry
 */
export function postJournalEntry(entry: any): any {
  return {
    ...entry,
    status: "posted",
    posted_at: new Date().toISOString(),
  };
}

/**
 * Approve an expense with approval details
 */
export async function approveExpense(
  tenantSlug: string,
  expenseId: string,
  approval: { approverRole: string; approverId: string; approverName: string; action: "APPROVED" | "REJECTED" }
): Promise<Expense | null> {
  try {
    return await tryBlock(async () => {
      const result = await db.query(
        `UPDATE expenses SET approval_status = $1, approved_by = $2, approved_at = CURRENT_TIMESTAMP WHERE id = $3 AND tenant_slug = $4 RETURNING *`,
        [approval.action, approval.approverId, expenseId, tenantSlug]
      );
      return (result as any).rows?.[0] || null;
    });
  } catch (error) {
    console.error("Error approving expense:", error);
    return null;
  }
}