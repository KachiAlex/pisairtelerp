# Diva Cakes ERPNext — HR & Payroll working model

Study of `erp.divacakes.com.ng` (live, ~1,000 employees across 2 payroll
companies). Raw dumps in `docs/erpnext-ref/hr/`. Companion to `MODEL.md`
(finance side). Observed December 2026.

## Headline numbers

- ~1,000 Employee records: **230 Active, 592 Left, 176 Inactive, 2 Suspended**
  (retail/manufacturing churn — offboarding is a first-class flow, not an edge case)
- **949 employees carry a `Branch` link** — HR people are branch-dimensioned
  the same way GL lines are
- 157 Designations, 140 Departments, 45 Branches
- 38 Salary Structures — combinatorial naming, see below
- 11 Leave Types, 6 Holiday Lists, 1 Shift Type (they barely use shifts;
  attendance is largely imported/manual)

## The payroll engine

### Salary structures = band × pension-variant × tax-law-version

Naming pattern: `SALARY STRUCTURE FOR <WORKFORCE> <BAND> [WITHOUT PENSION]
[(NEW TAX LAW)]` per company — e.g. `ADMIN - JUNIOR STAFF - NOPENSION`,
`CRAVE CITY SENIOR STAFF (NEW TAX LAW)`. Workforces: ADMIN, PRODUCTION, SDM
(sales/distribution mgmt), COS, D-LABOUR, DLC; bands: JUNIOR / SENIOR /
MANAGEMENT. They clone a whole structure when tax law or pension policy
changes — **a combinatorial explosion that's a maintenance smell we can beat**.

### Formula engine (structure detail: `ADMIN - MANAGEMENT`)

Earnings are formula rows evaluated against `base` and `variable` (the two
numbers on the Salary Structure Assignment):

- Basic = `base*0.3`, Housing = `base*0.15`, Transport = `base*0.10`,
  Meal = `base*0.10`, Education = `base*0.15`, Other = `base*0.05`,
  Furniture/Utility/Wardrobe = `base*0.05` each
- Economic Relief split `variable*0.8` / `variable*0.2`
- Variable inputs like `si` (skilled incentive), blank-formula rows =
  manual amounts

Deductions chain intermediate *statistical* components — the entire
Nigerian PAYE model encoded as string formulas:

- Employee Pension = `(BADMM+HADMM+TADMM)*0.08`, Employer = `*0.1`
  (on Basic+Housing+Transport, per Pension Reform Act)
- CRA (Consolidated Relief Allowance) = `(base*12)*0.2 + 200000`
- Taxable Income = `(base*12) - CRA - EEP*12`
- PAYE1..6 = progressive brackets (7/11/15/19/21/24%)
- Income Tax = `(P1+...+P6)/12` — annualized, divided back to monthly

**Assessment:** works, but fragile — string-parsed formulas, statistical
components as hidden intermediate state, silent breakage on rename, and a
full structure clone per tax-law change.

### Salary Structure Assignment = effective-dated compensation history

`HR-SSA-*` docs bind `employee → structure + {base, variable} + from_date`,
docstatus-tracked. Cancelled versions (`-1`, `-2`, `-3` suffixes) keep the
full salary-change audit trail. Payroll evaluates the assignment in force
at period end.

### Payroll accrual JE — the branch split that matters

`PAYROLL PAYABLE` credits are split **one row per employee branch cost
center** (Akowonjo ₦61k, Surulere ₦2.5k, Bariga ₦1k, IPAJA ₦44k,
Bariga Bakery ₦21.5k…, Finance dept ₦29.6M for head-office staff), while
expense debits hit functional accounts (`GROSS SALARIES MANAGEMENT/SENIOR/
JUNIOR - ADMIN/SDM/COS/D-LABOUR/DLC` — account dimension = workforce).
Payment is a separate JV: `Dr PAYROLL PAYABLE / Cr ZENITH BANK - OPEBI 2 /
ZENITH BANK GBAGADA 2` — bulk bank disbursement clearing the payable.

→ Branch P&L includes its true labor cost; workforce segment cost is
carried on the expense account axis. Two dimensions, one posting.

### Staff loans

`Loan Repayment` vouchers debit PAYROLL PAYABLE against `STAFF ADVANCES`
— payroll deductions clear advance balances automatically.

## Leave model

11 types with per-type config: `max_leaves_allowed`, `applicable_after`
(waiting days — Executive 365d, Study 180d, Casual 1d),
`max_continuous_days_allowed` (Annual 21, Study 5), `is_lwp`,
`is_compensatory`, `is_carry_forward`, `earned_leave_frequency` (monthly
accrual), `rounding` (0.5-day steps). Note the config drift: both `Casual`
and `Casual Leave` exist — flat lists invite duplication.

Leave applications route to a named `leave_approver` email — Diva routes
branch staff to *area managers*, audit staff to the audit manager, i.e.
approver resolution is org-position-based.

Holiday lists per workforce segment: `OPERATION`, `NON OPERATIONS`,
`CRAVE CITY HOLIDAY LIST`, `SM 2022` — outlet staff and HQ keep different
calendars.

## What our system already does better

| Area | ERPNext | Ours |
|---|---|---|
| Statutory config | string formulas in 38 cloned structures | versioned `admin_statutory_profiles` — structured `tax_bands` + `paye_relief` (CRA) + `paye_annualize` + `employer_contributions`, recomputed **server-side** (client figures never trusted) |
| Leave policy | flat Leave Type fields, no versioning | `admin_leave_policies` effective-dated per type |
| Attendance | bare Present/Absent rows | GPS check-in/out, confidence scores, task-activity rollup, manager overrides |
| Payroll integrity | slip-by-slip | run-level anomaly detection vs prior period + compliance gate + atomic draft→processing claim |
| Employee master | separate Branch/Department/Cost Center trees | `admin_employees.branch_id` directly on the dimension the GL already uses |

## Gaps ours should close (priority order)

1. **Per-branch payroll GL split** — the single biggest gap. Our accrual is
   one Dr 6300 / Cr 2300 lump; Diva splits the payable per employee branch.
   Fix: group `admin_payroll_entries` by `admin_employees.branch_id`, emit
   one payable line per branch (and optionally per-branch expense debits).
   Branch P&L then includes labor — the reason the dimension exists.

2. **Effective-dated compensation** — our `admin_employee_components` are
   replaced wholesale by `applySalaryStructure`. Move to ERPNext's
   assignment model: versioned records `{fromDate, structureId, base,
   variable}`; payroll picks the assignment in force at period end;
   enables audit + retro/backpay diffs.

3. **Payment-day proration** — Diva slips carry `payment_days` /
   `leave_without_pay`. Our entries assume full periods. Derive payable
   days from approved `unpaid` leave + attendance; flag components
   `dependsOnPaymentDays` for proration (no-shows, mid-month joiners).

4. **Component rules beyond percent_of_base** — arbitrary named
   components with `percent_of` other components (pension on
   Basic+Housing+Transport) and conditional rows, as *structured data*,
   not formula strings. Our statutory profile already proves the
   structured approach is maintainable.

5. **Offboarding flow** — 60% churn means this is core: separation status,
   final settlement (leave encashment + advance/loan clawback folded into
   final slip), portal deactivation, asset return checklist.

6. **Grade → structure defaulting** — hire at grade X auto-proposes the
   band's structure instead of manual application.

7. **Branch-scoped approver resolution** — Diva routes leave to area
   managers by branch. Map to our `authorityMatrix`/`dept_manager` specs
   so leave/expense approval resolves to the employee's branch manager
   automatically.

8. **Holiday list per segment** — we have holidays; add list assignment
   to branch/department so ops and HQ calendars differ.
