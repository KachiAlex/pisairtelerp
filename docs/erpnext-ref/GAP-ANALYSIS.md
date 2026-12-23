# Diva Cakes ERPNext vs Pisairtel ERP — module-by-module gap analysis

Study source: live API dumps in `docs/erpnext-ref/` (MODEL.md, HR-MODEL.md, ops/*.json).
Date: 2026-12-23. Prior batches already shipped: per-branch GL enforcement, POS register→branch binding,
scoped tender accounts, compensation assignments, per-branch payroll costing, holiday lists.

## What we already match or beat

| Area | Diva Cakes ERPNext | Ours | Verdict |
|---|---|---|---|
| GL dimension on lines | cost_center on every JEL | branch_id on JEL + enforce + required_for | **Parity** |
| User doc restriction | User Permission → cost center | tenant_user_branches + assertUserBranchAllowed | **Parity** |
| POS profile | cost_center + warehouse + 16 payment modes bound | register → branch + warehouse | **Parity minus tender allow-list** |
| Per-branch tender acct | 50+ per-branch Zenith MoPs | `pos_tender_<m>@<branchId>` overrides | **Parity** |
| Payroll per-branch GL | PAYROLL PAYABLE split per cost center | accrual split per branch_id | **Parity** |
| Statutory config | PAYE as string formulas across 38 cloned structures | versioned admin_statutory_profiles, structured bands/CRA | **Better** |
| Compensation history | Salary Structure Assignment docs | admin_compensation_assignments effective-dated | **Parity** |
| Stock reconciliation | Opening Stock/variance → cost center JE | stock-control recon → variance JE | **Parity** |
| Physical counts | Stock Reconciliation purpose | inventory_stock_reconciliations + items | **Parity** |
| Quality inspections | (QI doctype, lightly used) | inventory_quality_inspections | **Parity+** |
| UoM | single conversion factor per item | chain-walking conversion graph | **Better** |
| Lots/serials | Batch/Serial | lot-tracking + serials | **Parity** |
| Landed cost | Landed Cost Voucher | landed-cost.ts (allocated → MA fold-in → JE) | **Parity** |
| 3-way match | PO→PR→PI | PO → purchase_receipts → bill match | **Parity** |
| Delivery notes | DN per SO | delivery_notes with over-delivery rejection | **Parity** |
| Approval engine | Workflow states (flat) | authorityMatrix bands + gated-action registry + SLA | **Better** |
| Assets | Asset register (all 'Cancelled' — broken) | finance/assets + depreciation + gated lifecycle | **Better** |
| POS session | POS Closing Entry — UNUSED (0 rows) | shifts with cash movements + tender recon | **Better** |
| Leave policy | flat per-type fields, drifted dupes | effective-dated admin_leave_policies | **Better** |
| Attendance | Present/Absent | GPS + confidence + task rollups | **Better** |
| Pricing/promos | Pricing Rules (19) | price-lists + promotions + loyalty + caps | **Parity+** |
| Offboarding | none (status flip only) | checklist + final settlement staging | **Better** |

## Genuine gaps vs the working model

### 1. Two-step transfers with in-transit accountability — HIGH
Diva's single biggest ops loop: branch raises Material Request (type=Material Transfer) →
central kitchen/warehouse dispatches → goods sit in `Goods In Transit <lane>` warehouse →
branch receives. We have MR `transfer` type → `inventory_stock_transfers`, but the transfer is
**atomic pending→completed**: goods appear at the destination instantly. There is no
dispatched-but-not-received window, so a van full of stock "belongs" to no location and
nothing records receive-qty ≠ dispatched-qty (spoilage/shortage at handover — daily reality
for a cakes company).

**Build:** transfer lifecycle `pending → dispatched → received` (+ `partially_received`).
Dispatch posts stock to a system `in_transit` warehouse (per destination or shared);
receive moves it out, `received_qty` per line, shortage → optional variance JE
(reuse stock-control variance machinery). MR `transfer` conversion creates pending;
fulfillment tracked on items.

### 2. Per-branch document naming series — MEDIUM
Diva: `DC-SINV-UYO-.MM./.YYYY.-.#####` — invoice number embeds company + branch + period.
We did `branchJournalSeries` for JEs only; sales invoices still use shared numbering.
**Build:** extend the same toggle to invoice/payment numbering — `settings.numbering` template
per doc type with `{COMPANY}/{DOCTYPE}/{BRANCH}/{MM}/{YYYY}/{SEQ}` tokens, sequences keyed per branch.

### 3. Register tender allow-list — LOW-MEDIUM
ERPNext POS Profile binds the *exact* payment modes valid at that station (their 50+ modes are
per-branch bank accounts). Our register binds branch+warehouse but accepts any tender.
**Build:** `pos_registers.allowed_tenders[]`; sale validation rejects unlisted methods;
tender list drives the checkout UI. Also enables per-branch MoP display names.

### 4. Multi-company in one tenant — ARCHITECTURAL
Diva runs DIVA CAKES + CRAVE CITY + holding co in one ERP — separate CoAs/CC trees/warehouses,
internal customers/suppliers (`Uyo (Crave City) - WIC`) for intercompany billing. We have
`finance/intercompany` (JE mirroring) but a tenant = one company. True parity = a `companies`
dimension above branch — big lift. **Interim:** treat branches as lightweight "sub-companies"
for reporting (branch-grouped CoA views already possible via JEL.branch_id); internal
customer/supplier docs could model inter-branch billing if ever needed.

### 5. Branch replenishment demand view — MEDIUM
Diva implicitly gets per-branch demand from MR history. Ours creates auto-MRs from reorder
rules but there's no consolidated "branch wants X, kitchen capacity Y" view pairing requests
against production/FG stock at the source warehouse. **Build:** MR list grouped by
source→destination lane with source-warehouse availability, one-click convert→transfer batch.

### 6. UI surfaces for API-only config — MEDIUM
Shipped features still API-only: register branch binding + warehouse, user branch access
(`/api/finance/branches/access`), finance toggles (`requireBranch`, `branchJournalSeries`),
dimension requirements, employee `grade`/`holiday_list`/branch manager, compensation
assignments, holiday lists. **Build:** settings screens + employee form fields + branch form.

### 7. Expiry-date enforcement at POS — LOW-MEDIUM (food-specific)
Lot tracking exists; check whether sale of expired/near-expiry lots warns at POS. Diva relies
on batch expiry; for food retail a `shelf_life_days` + FEFO pick suggestion + block-expired
sale toggle is the durable pattern.

### 8. Supplier/customer groups + defaults — LOW
Supplier groups (Raw Material/PACKAGING/Diesel/Services) drive spend analytics and default
payment terms/CoA. We have vendor analytics but no group layer. Cheap: `vendors.group`,
`finance_customers.group` + group-level default payment terms.

### 9. Internal billing docs — LOW
Branches modeled as customers/suppliers let Diva bill inter-branch transfers and
consolidate receivables. Only needed if multi-branch billing is a requirement; transit
warehouse model (gap 1) covers the stock side without invoicing.

## Not worth chasing

- **POS Closing Entry**: unused at Diva; our shifts are strictly better.
- **Delivery Trip**: unused; revisit if logistics dispatch becomes a request.
- **Territory tree**: 3 rows, no value; our reporting is branch-based which is richer.
- **POS Invoice doctype**: they barely use it (2 rows) — regular invoices carry POS fine.
- **Opening Stock migration mode**: stock recon already posts variances; an "opening" flag is cosmetic.

## Suggested next batch (priority order)

1. **Two-step transfer + in-transit warehouse + receipt variance** (the heart of their ops loop)
2. Per-branch naming series for sales invoices
3. Register tender allow-list + checkout enforcement
4. UI pass over the API-only config surfaces
5. MR source→destination lane view w/ availability
6. Shelf-life/expiry POS enforcement (toggle)
