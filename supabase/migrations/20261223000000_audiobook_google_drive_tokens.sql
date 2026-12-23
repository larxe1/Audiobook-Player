create table if not exists public.audiobook_google_drive_tokens (
  user_id uuid primary key references auth.users(id) on delete cascade,
  google_email text not null,
  refresh_token text not null,
  scope text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.audiobook_google_drive_pending_claims (
  claim_id uuid primary key default gen_random_uuid(),
  google_email text not null,
  refresh_token text not null,
  scope text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_audiobook_drive_pending_claims_expires_at
  on public.audiobook_google_drive_pending_claims (expires_at);

alter table public.audiobook_google_drive_tokens enable row level security;
alter table public.audiobook_google_drive_pending_claims enable row level security;

revoke all on table public.audiobook_google_drive_tokens from public, anon, authenticated;
revoke all on table public.audiobook_google_drive_pending_claims from public, anon, authenticated;
