-- ERPNext ops-parity batch (docs/erpnext-ref/GAP-ANALYSIS.md)
--
-- 1. Two-step stock transfers: pending → dispatched (goods parked in a
--    per-destination transit warehouse) → partially_received → completed,
--    with receipt variance (shortage JE / return-to-source) and cancel
--    that returns in-flight stock.
-- 2. Per-branch invoice numbering series (finance_settings toggle).
-- 3. POS register tender allow-list (ERPNext POS Profile payment modes).
-- 4. Vendor/customer groups.
-- Idempotent — mirrors ensureStockTransferTables/ensureFinanceSettingsTable/
-- ensureVendorTables/ensureFinanceCustomerTables/ensurePosTables.

-- 1. Two-step transfers -------------------------------------------------------
alter table if exists inventory_stock_transfers add column if not exists from_warehouse_id text;
alter table if exists inventory_stock_transfers add column if not exists to_warehouse_id text;
alter table if exists inventory_stock_transfers add column if not exists product_sku text;
alter table if exists inventory_stock_transfers add column if not exists serial_nos jsonb;
alter table if exists inventory_stock_transfers add column if not exists lot_no text;
alter table if exists inventory_stock_transfers add column if not exists dispatched_at timestamptz;
alter table if exists inventory_stock_transfers add column if not exists dispatched_by text;
alter table if exists inventory_stock_transfers add column if not exists in_transit_warehouse_id text;
alter table if exists inventory_stock_transfers add column if not exists received_quantity numeric not null default 0;
alter table if exists inventory_stock_transfers add column if not exists received_at timestamptz;
alter table if exists inventory_stock_transfers add column if not exists received_by text;
alter table if exists inventory_stock_transfers add column if not exists shortage_quantity numeric not null default 0;
alter table if exists inventory_stock_transfers add column if not exists variance_journal_entry_id uuid;
alter table if exists inventory_stock_transfers drop constraint if exists inventory_stock_transfers_status_check;
alter table if exists inventory_stock_transfers add constraint inventory_stock_transfers_status_check
  check (status in ('pending','dispatched','partially_received','completed','cancelled'));
create index if not exists idx_stock_transfers_tenant on inventory_stock_transfers (tenant_slug);
create index if not exists idx_stock_transfers_in_transit on inventory_stock_transfers (tenant_slug, status) where status in ('dispatched','partially_received');

-- 2. Per-branch invoice series ------------------------------------------------
alter table if exists finance_settings add column if not exists branch_invoice_series boolean not null default false;

-- 3. Register tender allow-list -----------------------------------------------
alter table if exists pos_registers add column if not exists allowed_tenders jsonb;

-- 4. Vendor/customer groups ----------------------------------------------------
alter table if exists vendors add column if not exists vendor_group text;
alter table if exists finance_customers add column if not exists customer_group text;
