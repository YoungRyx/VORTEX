-- Run once in Supabase: SQL Editor > New query > paste > Run
create table if not exists accounts (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  name text not null,
  salt text not null,
  hash text not null,
  plan text not null default 'free',
  paid_until timestamptz,
  status text not null default 'active',
  created timestamptz not null default now()
);
-- no public access: only the server's secret key can read or write
alter table accounts enable row level security;
