-- HR alignment with the Diva Cakes working model (docs/erpnext-ref/HR-MODEL.md)
--
-- 1. Effective-dated compensation assignments (ERPNext Salary Structure
--    Assignment): employee → {structure, base, variable} from a date.
-- 2. Compositional salary components: percent_of named components +
--    depends_on_payment_days proration (widened amount_type check).
-- 3. Per-branch payroll costing: entries carry branch_id + proration inputs;
--    the accrual JE splits expense/payable lines per branch.
-- 4. Named holiday lists (employee → department → branch → tenant default) and
--    branch-manager approver resolution (role:branch_manager).
-- 5. Offboarding final-settlement breakdown stored on admin_offboarding.
-- Idempotent — mirrors ensureHrTables/ensureSalaryStructureTables/ensureBranchTables.

-- 1. Compensation assignments -------------------------------------------------
create table if not exists admin_compensation_assignments (
  id text primary key,
  tenant_slug text not null,
  employee_id text not null,
  structure_id text,
  base_amount numeric(15,2) not null default 0,
  variable_amount numeric(15,2) not null default 0,
  effective_from date not null,
  end_date date,
  status text not null default 'active' check (status in ('active','superseded')),
  created_by text,
  created_at timestamptz default now()
);
create index if not exists idx_admin_comp_assign_emp
  on admin_compensation_assignments (tenant_slug, employee_id, effective_from);

-- 2. Component rules ----------------------------------------------------------
alter table if exists admin_employee_components
  drop constraint if exists admin_employee_components_amount_type_check;
alter table if exists admin_employee_components
  add constraint admin_employee_components_amount_type_check
  check (amount_type in ('fixed','percent_of_base','percent_of'));
alter table if exists admin_employee_components add column if not exists percent_of_components jsonb;
alter table if exists admin_employee_components add column if not exists depends_on_payment_days boolean not null default false;

alter table if exists admin_salary_structure_components
  drop constraint if exists admin_salary_structure_components_amount_type_check;
alter table if exists admin_salary_structure_components
  add constraint admin_salary_structure_components_amount_type_check
  check (amount_type in ('fixed','percent_of_base','percent_of'));
alter table if exists admin_salary_structure_components add column if not exists percent_of_components jsonb;
alter table if exists admin_salary_structure_components add column if not exists depends_on_payment_days boolean not null default false;
alter table if exists admin_salary_structures add column if not exists grade text;

-- 3. Payroll entries ----------------------------------------------------------
alter table if exists admin_payroll_entries add column if not exists branch_id text;
alter table if exists admin_payroll_entries add column if not exists payment_days numeric(6,2);
alter table if exists admin_payroll_entries add column if not exists leave_without_pay_days numeric(6,2);

-- 4. Holiday lists + branch manager ------------------------------------------
alter table if exists admin_employees add column if not exists grade text;
alter table if exists admin_employees add column if not exists holiday_list text;
alter table if exists admin_departments add column if not exists holiday_list text;
alter table if exists admin_holidays add column if not exists holiday_list text;
alter table if exists admin_holidays
  drop constraint if exists admin_holidays_tenant_slug_holiday_date_key;
create unique index if not exists admin_holidays_list_date_uniq
  on admin_holidays (tenant_slug, holiday_date, coalesce(holiday_list, ''));
alter table if exists tenant_branches add column if not exists manager_user_id text;
alter table if exists tenant_branches add column if not exists holiday_list text;

-- 5. Offboarding settlement ---------------------------------------------------
alter table if exists admin_offboarding add column if not exists settlement jsonb;
