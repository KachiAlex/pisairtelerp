-- Intercompany mirrored journal pairs between entities (tenants) sharing a
-- consolidation_group. Mirrors src/lib/finance/intercompany.ts ensure*Tables.
-- Idempotent — safe to re-run.
create table if not exists intercompany_transactions (
  id uuid primary key default gen_random_uuid(),
  consolidation_group text not null,
  from_tenant text not null,          -- entity that is owed (books Dr 1250 IC receivable)
  to_tenant text not null,            -- entity that owes (books Cr 2150 IC payable)
  amount numeric(18,2) not null,
  description text not null,
  entry_date date not null,
  from_entry_id uuid,
  to_entry_id uuid,
  from_contra_account text,
  to_contra_account text,
  status text not null default 'posted',
  created_by text,
  created_at timestamptz not null default now()
);

create index if not exists idx_ic_tx_group on intercompany_transactions (consolidation_group, created_at);
create index if not exists idx_ic_tx_tenants on intercompany_transactions (from_tenant, to_tenant);
