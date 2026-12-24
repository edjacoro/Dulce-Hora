alter table products
  add column if not exists cost_basis text not null default 'legacy_line'
  check (cost_basis in ('legacy_line', 'unit', 'kg'));
