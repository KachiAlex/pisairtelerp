# Diva Cakes ERPNext — Working Model Study

Source: live instance `erp.divacakes.com.ng` (API pulls in this directory).
Pulled: 2026-12-22. Companies observed: DIVA GROUP OF COMPANIES (holding),
DIVA CAKES (DC — bakery retail + production), CRAVE CITY MEGA LIMITED
(CCML — food retail + central kitchen production).

This documents how a real multi-branch manufacturing+retail company runs
ERPNext — the patterns ours should align to.

## 1. Structural hierarchy

```
Company (legal entity, own CoA + own suffix -DC / -CCML / -DGOC)
└── Cost Center tree = the organizational profit-responsibility tree
    ├── Branch cost centers  (Akowonjo, Lekki 2, UYO, Ogudu… ~45)
    ├── Head Office group → departments (Finance, IT, HR&Admin, Audit…)
    └── (CCML) <Branch> CC (MAIN) group →
            <Branch> (Crave City)        ← selling P&L
            <Branch> Production (CC)     ← production P&L
└── Warehouse tree = physical stock locations (~300 for DC)
    ├── Branch retail warehouses (AKOWONJO - DC…)
    ├── Branch bakery/production floors (Uyo Production Floor - CCML)
    ├── Central kitchens / FG warehouses (CENTRAL FG WAREHOUSE BARIGA)
    ├── Per-lane transit warehouses (Goods In Transit SURULERE - DC)
    └── Goods In Transit (default_in_transit_warehouse)
└── Department tree = people/org view (~100; finer grain than cost
    centers — e.g. "Butter Icing (Ajao) - DC" per-branch function)
```

Cost centers, warehouses, and departments are **three independent trees**:
cost center = money responsibility, warehouse = stock location,
department = staff org. A branch typically appears in all three.

## 2. Access control — who can post where

- **User Permission** rows bind a user to `Cost Center = <branch>` with
  `apply_to_all_doctypes = 1`. The user cannot see or create documents
  tagged with any other cost center — this is document-level scoping,
  not menu hiding. Cashiers literally cannot invoice outside their shop.
- **POS Profile per outlet** binds `cost_center + warehouse + company +
  payment methods`. The operator never picks a cost center; the profile
  imposes it. ~16 modes of payment per profile, each mapped (via the
  Mode of Payment doctype) to a **per-branch bank or suspense account**
  (e.g. `GTBank Akowonjo` → `1130043 - GTBANK AKOWONJO 8199 - DC`;
  card payments first hit `* POS SUSPENSE` accounts and are cleared at
  bank reconciliation when settlement lands).
- **Naming series embeds the branch**: `DC-SINV-UYO-.MM./.YYYY.-.#####`.
  Invoice number reveals outlet at a glance; audit trail friendly.

## 3. Posting rules — every GL line is dimensioned

Every `journal/GL` line carries `cost_center`. A UYO POS sale posts:

| Account | Dr/Cr | Cost center |
|---|---|---|
| OPAY Collection (bank/suspense) | Dr 16,447.5 | UYO - DC |
| SUNDRY DEBTORS (AR) | Cr 16,447.5 | UYO - DC |
| CAKE -COGS | Dr 6,360 | UYO - DC |
| ACCESSORIES - COGS | Dr 250 | UYO - DC |
| Stock In Hand | Cr 6,610 | UYO - DC |
| CAKE (revenue) | Cr 14,300 | UYO - DC |
| ACCESSORIES (revenue) | Cr 1,000 | UYO - DC |
| VAT | Cr 1,147.5 | Finance department - DC (head office) |

Consequences:
- Per-branch P&L = `WHERE cost_center = ?` — no parallel ledgers.
- Perpetual inventory: the invoice itself posts COGS/stock relief at the
  branch (update_stock on POS invoices).
- Shared/overhead dimensions route to head-office cost centers.
- Company master provides fallback dimensions for every posting path:
  `cost_center` (Finance department), `round_off_cost_center`,
  `depreciation_cost_center`, `default_income/expense/receivable/
  payable/bank/cash/payroll_payable` accounts.

Centralization: purchase invoices post to `Finance department - DC`
(procurement is head-office controlled even though consumption is
distributed).

## 4. Manufacturing loop (perpetual, valued)

```
BOM (per product variant)
  → Work Order (production_item, qty,
      source_wh → wip_wh → fg_wh)
  → Stock Entry [Manufacture]
      consumes RMs at their valuation   (Dr WIP/FG value)
      produces FG at Σ RM cost          (Cr WIP, Dr FG)
  → Stock Entry [Material Transfer]
      Central FG → Goods In Transit <branch> → branch retail wh
```

Observed BOM (STAFF CAKE UNICED): 8 raw materials in Kg/Gram/Ml plus
**"Labour Overhead" and "Other Overhead" as BOM items** — conversion
costs folded into product cost via pseudo-items rather than an
operations table. BOM total ₦3,007/unit drives WIP→FG valuation.

Observed Manufacture entry (CCML): 5 raw materials consumed from
`Uyo Production Floor` → `SHAWARMA SAUCE PREPARATION` received at
`UYO CENTRAL KITCHEN RM` valued at ₦71,935 = Σ consumed RM value.
So FG cost = actual consumed material valuation, not a standard cost.

## 5. Sales loop

- Branch cashier → POS Profile (Akowonjo) → POS invoice (is_pos=1,
  consolidated payments child) → GL lines stamped `Akowonjo - DC`.
- Payment Entries for non-POS receipts carry `mode_of_payment` +
  `cost_center` + party — reconciled per channel per branch
  (OPAY transfers, GTB-CHOWDECK aggregator, Glovo…).
- Aggregators (Chowdeck, Glovo) get their own suspense/bank accounts —
  settlement reconciliation happens at the bank statement level.

## 6. Payroll

Payroll Entry posts with `payment_account` (the disbursing bank) +
`cost_center` (`Main - CCML` / `Finance department - DC`); salary slips
carry the employee's `department`. Payroll posts a single company-level
JE; department is the per-person dimension.

## 7. Design principles to adopt

1. **Dimension-first ledger**: cost_center (our analog: branch_id)
   stamped on every GL line — enables per-branch P&L without extra books.
2. **Profile-imposed dimensions**: operators inherit cost
   center/warehouse from their POS profile or workstation — never
   free-text.
3. **Document-level permission scoping**: user → allowed cost centers,
   enforced on every doctype.
4. **Suspense accounts for channel money**: each payment processor gets
   a clearing account; bank reconciliation moves suspense → bank.
5. **Per-lane transit warehouses**: in-transit stock is a first-class
   location, never "lost in flight".
6. **Three orthogonal trees**: money (cost center), stock (warehouse),
   people (department) — modeled separately, linked at document level.
7. **Head-office fallback dimensions**: every posting path has a company
   default so GL lines are never dimension-less; centralized functions
   (procurement, payroll) post to head-office centers.
8. **Valued production**: FG received at consumed-RM valuation via
   Manufacture stock entries; conversion costs via overhead BOM lines.
9. **Naming series carries context**: `DC-SINV-<BRANCH>-.MM./.YYYY.-#`
   makes provenance visible in the document id itself.
