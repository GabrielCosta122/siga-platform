-- Run after 005 in a disposable/test project. The transaction always rolls back.
begin;
do $$
declare owner_a uuid := '10000000-0000-4000-8000-000000000005'; owner_b uuid := '20000000-0000-4000-8000-000000000005';
  property_a uuid; property_b uuid; first_property uuid; result bigint;
  op_a uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'; op_b uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  op_c uuid := 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'; op_d uuid := 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
begin
  insert into auth.users(id,instance_id,aud,role,email,encrypted_password,created_at,updated_at) values
    (owner_a,'00000000-0000-0000-0000-000000000000','authenticated','authenticated','finance-v2-a@example.test','',now(),now()),
    (owner_b,'00000000-0000-0000-0000-000000000000','authenticated','authenticated','finance-v2-b@example.test','',now(),now());
  set local role authenticated;
  perform set_config('request.jwt.claim.sub',owner_a::text,true);
  select (public.create_property_with_owner('Finance v2 A')).id into property_a;
  select (public.create_property_with_owner('Primeira importacao')).id into first_property;
  perform set_config('request.jwt.claim.sub',owner_b::text,true);
  select (public.create_property_with_owner('Finance v2 B')).id into property_b;
  perform set_config('request.jwt.claim.sub',owner_a::text,true);
  select public.replace_property_financial_snapshot_v2(property_a,0,op_a,'[]','[]','[]','[]') into result;
  if result <> 1 then raise exception 'First revision mismatch'; end if;
  select public.replace_property_financial_snapshot_v2(property_a,0,op_a,'[]','[]','[]','[]') into result;
  if result <> 1 then raise exception 'Idempotent replay changed revision'; end if;
  begin
    perform public.replace_property_financial_snapshot_v2(property_a,0,op_b,'[]','[]','[]','[]');
    raise exception 'Stale revision unexpectedly succeeded';
  exception when sqlstate 'P0001' then if sqlerrm <> 'finance_revision_conflict' then raise; end if; end;
  if (select revision from public.property_finance_sync where property_id=property_a) <> 1 then raise exception 'Conflict modified marker'; end if;
  if (select last_operation_id from public.property_finance_sync where property_id=property_a) <> op_a then raise exception 'Conflict modified operation'; end if;
  select public.replace_property_financial_snapshot_v2(first_property,0,op_c,'[]','[]','[]','[]') into result;
  begin
    perform public.replace_property_financial_snapshot_v2(first_property,0,op_d,'[]','[]','[]','[]');
    raise exception 'Concurrent first import unexpectedly succeeded';
  exception when sqlstate 'P0001' then null; end;
  perform set_config('request.jwt.claim.sub',owner_b::text,true);
  begin
    perform public.replace_property_financial_snapshot_v2(property_a,1,op_b,'[]','[]','[]','[]');
    raise exception 'Cross-owner replace unexpectedly succeeded';
  exception when insufficient_privilege then null; end;
  if exists(select 1 from public.property_finance_sync where property_id=property_a) then raise exception 'RLS leaked marker'; end if;
end $$;
rollback;
