-- 0034_dd_mlu_schema.sql
-- DD/MLU (Directional Drilling / Mud Logging Unit) report pipeline schema.
--
-- Two tables:
--   1. dd_contracts — reference/lookup for the Asset → Contract cascade (the dropdown
--      source). Seeded with the standard asset → contract-name list.
--   2. dd_reports   — one row per ingested DD/MLU report (one per contract + set + day),
--      with the full dashboard data contract stored in `data` (jsonb). Upsert key is
--      (contract_name, set_type, report_date). `asset` is denormalized for cheap filtering.
--
-- WRITE MODEL: rows are written by the ingest pipeline using the service_role key, which
-- bypasses RLS. There is NO browser/authenticated write path (no INSERT/UPDATE/DELETE
-- grant or policy) — only approved-user READS, so a dashboard can render the data.
--
-- Follows the same lockdown pattern as every other table (0008/0015/0018/0033): RLS on,
-- approved-only SELECT (InitPlan-wrapped like 0028/0033), anon explicitly revoked
-- (0025's default-privileges revoke already covers anon on new tables; the explicit
-- revoke below is belt-and-braces).
--
-- ⚠️ Confirm the Supabase project is "DDR-Tracker" (edrmbzcqffatjnommfcc),
--    NOT "JDIL-Navigation", before running. Idempotent + atomic; safe to re-run.

begin;

-- ===========================================================================
-- 1. dd_contracts — reference + dropdown source
-- ===========================================================================
create table if not exists public.dd_contracts (
  asset         text not null,
  contract_name text primary key,         -- full subject-line Contract Name (e.g. 'AHMD_GEMC-1')
  created_at    timestamptz default now()
);

-- Seed the standard Asset → Contract list (re-runnable). RJY / AGR / OIL INDIA have no
-- active contracts yet, so no rows for them.
insert into public.dd_contracts (asset, contract_name) values
  ('AHMD', 'AHMD_GEMC-1'),
  ('AHMD', 'AHMD_VDA-1'),
  ('AHMD', 'AHMD_VDA-2'),
  ('AHMD', 'AHMD_VDA-3'),
  ('MHSN', 'MHSN_GEM-1'),
  ('MHSN', 'MHSN_GEM-2'),
  ('MHSN', 'MHSN_VDA-1'),
  ('MHSN', 'MHSN_VDA-2'),
  ('CMBY', 'CMBY_VDA-1'),
  ('ANK',  'ANK_VBA-1'),
  ('TRP',  'TRP_GEMC-1'),
  ('KRK',  'KRK_VDA-1'),
  ('BKR',  'BKR_GEM-1'),
  ('DIL',  'DILR_GEM-1')
on conflict (contract_name) do nothing;

-- ===========================================================================
-- 2. dd_reports — one row per ingested report
-- ===========================================================================
create table if not exists public.dd_reports (
  id                uuid primary key default gen_random_uuid(),
  contract_name     text not null references public.dd_contracts(contract_name),
  set_type          text not null,            -- 'Main Set' | 'Split Set'
  report_date       date not null,
  asset             text not null,            -- denormalized for filtering
  report_no         text,
  well              text,
  rig               text,
  field             text,
  job_no            text,
  client            text,
  data              jsonb not null,           -- the full dashboard data contract
  source_file       text,
  extraction_status text default 'ok',
  raw_extract       jsonb,
  created_at        timestamptz default now(),
  -- One report per contract + set + day (the ingest upsert key).
  unique (contract_name, set_type, report_date)
);

create index if not exists dd_reports_asset_idx on public.dd_reports(asset);
create index if not exists dd_reports_contract_date_idx on public.dd_reports(contract_name, report_date);
create index if not exists dd_reports_report_date_idx on public.dd_reports(report_date);

-- ===========================================================================
-- 3. RLS — both tables: approved-read only, writes are service_role (bypasses RLS)
-- ===========================================================================
alter table public.dd_contracts enable row level security;
alter table public.dd_reports   enable row level security;

-- Approved users may READ (dropdowns + dashboard). No authenticated write grant/policy,
-- so the browser can never write; the ingest pipeline writes via service_role.
grant select on public.dd_contracts to authenticated;
grant select on public.dd_reports   to authenticated;

-- Explicitly ensure anon has nothing on these tables (consistent with 0025).
revoke all privileges on table public.dd_contracts from anon;
revoke all privileges on table public.dd_reports   from anon;

drop policy if exists "approved read dd_contracts" on public.dd_contracts;
create policy "approved read dd_contracts" on public.dd_contracts
  for select to authenticated using ((select public.is_approved()));

drop policy if exists "approved read dd_reports" on public.dd_reports;
create policy "approved read dd_reports" on public.dd_reports
  for select to authenticated using ((select public.is_approved()));

commit;
