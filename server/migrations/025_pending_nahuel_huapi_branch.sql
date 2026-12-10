update branches
set address = 'Nahuel Huapi 4240'
where lower(name) = 'nahuel huapi'
  and (address is null or btrim(address) = '')
  and organization_id in (
    select organization_id from branches
    where external_code = 'villa-urquiza' and lower(btrim(address)) = 'juramento 4823'
  );

insert into branches (id, organization_id, name, address, external_code, active)
select juramento.id || ':nahuel-huapi', juramento.organization_id,
       'Nahuel Huapi', 'Nahuel Huapi 4240', null, false
from branches juramento
where juramento.external_code = 'villa-urquiza'
  and lower(btrim(juramento.address)) = 'juramento 4823'
  and not exists (
    select 1 from branches existing
    where existing.organization_id = juramento.organization_id
      and (lower(existing.name) = 'nahuel huapi'
        or lower(btrim(existing.address)) = 'nahuel huapi 4240')
  )
on conflict (id) do nothing;
