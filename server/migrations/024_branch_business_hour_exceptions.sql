create table if not exists branch_business_hour_exceptions (
  id text primary key,
  branch_id text not null references branches(id) on delete cascade,
  business_date date not null,
  open_time time,
  close_time time,
  active boolean not null default true,
  created_by text references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (branch_id, business_date),
  check ((active and open_time is not null and close_time is not null and open_time < close_time)
    or (not active and open_time is null and close_time is null))
);
