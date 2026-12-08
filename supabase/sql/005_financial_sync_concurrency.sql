-- Apply once after 004. Optimistic concurrency and idempotent financial snapshots.
begin;
alter table public.property_finance_sync add column last_operation_id uuid;
create unique index property_finance_sync_operation_idx on public.property_finance_sync(last_operation_id) where last_operation_id is not null;
create function public.replace_property_financial_snapshot_v2(
  p_property_id uuid, p_expected_revision bigint, p_operation_id uuid,
  p_loans jsonb, p_installments jsonb, p_commitments jsonb, p_transactions jsonb
) returns bigint language plpgsql security invoker set search_path = '' as $$
declare current_revision bigint; current_operation_id uuid; next_revision bigint;
begin
  if auth.uid() is null then raise exception using errcode='28000', message='Authentication required'; end if;
  if p_expected_revision < 0 or p_operation_id is null then raise exception using errcode='22023', message='Expected revision and operation id are required'; end if;
  perform 1 from public.properties where id=p_property_id and owner_id=auth.uid() for update;
  if not found then raise exception using errcode='42501', message='Property access denied'; end if;
  select revision, last_operation_id into current_revision, current_operation_id from public.property_finance_sync where property_id=p_property_id;
  if found and current_operation_id = p_operation_id then return current_revision; end if;
  current_revision := coalesce(current_revision, 0);
  if current_revision <> p_expected_revision then raise exception using errcode='P0001', message='finance_revision_conflict', detail=format('expected=%s actual=%s', p_expected_revision, current_revision); end if;
  if jsonb_typeof(p_loans) <> 'array' or jsonb_typeof(p_installments) <> 'array'
    or jsonb_typeof(p_commitments) <> 'array' or jsonb_typeof(p_transactions) <> 'array' then
    raise exception using errcode='22023', message='Financial snapshot arrays required';
  end if;
  delete from public.financial_commitments where property_id=p_property_id;
  delete from public.loan_installments where property_id=p_property_id;
  delete from public.financial_loans where property_id=p_property_id;
  delete from public.financial_transactions where property_id=p_property_id;
  insert into public.financial_transactions (id, property_id, title, description, amount, transaction_date,
    type, status, category, chapter_id, document_ids, asset_id, maintenance_id, created_at, updated_at)
  select x.id,p_property_id,x.title,x.description,x.amount,x.transaction_date,x.type,x.status,x.category,
    x.chapter_id,x.document_ids,x.asset_id,x.maintenance_id,x.created_at,x.updated_at
  from jsonb_to_recordset(p_transactions) as x(id text,title text,description text,amount numeric,
    transaction_date date,type text,status text,category text,chapter_id text,document_ids text[],
    asset_id text,maintenance_id text,created_at timestamptz,updated_at timestamptz);
  insert into public.financial_loans (id,property_id,title,institution,contract_number,start_date,first_due_date,
    expected_end_date,original_amount,financed_amount,initial_balance,current_balance,installment_count,
    interest_rate_annual,amortization_system,status,notes,created_at,updated_at)
  select x.id,p_property_id,x.title,x.institution,x.contract_number,x.start_date,x.first_due_date,x.expected_end_date,
    x.original_amount,x.financed_amount,x.initial_balance,x.current_balance,x.installment_count,x.interest_rate_annual,
    x.amortization_system,x.status,x.notes,x.created_at,x.updated_at
  from jsonb_to_recordset(p_loans) as x(id text,title text,institution text,contract_number text,start_date date,
    first_due_date date,expected_end_date date,original_amount numeric,financed_amount numeric,initial_balance numeric,
    current_balance numeric,installment_count integer,interest_rate_annual numeric,amortization_system text,
    status text,notes text,created_at timestamptz,updated_at timestamptz);
  insert into public.loan_installments (id,property_id,loan_id,installment_number,due_date,expected_amount,
    expected_principal,expected_interest,expected_insurance,expected_fees,paid_amount,paid_date,balance_before,
    balance_after,status,financial_transaction_id,document_ids,source,created_at,updated_at)
  select x.id,p_property_id,x.loan_id,x.installment_number,x.due_date,x.expected_amount,x.expected_principal,
    x.expected_interest,x.expected_insurance,x.expected_fees,x.paid_amount,x.paid_date,x.balance_before,
    x.balance_after,x.status,x.financial_transaction_id,x.document_ids,x.source,x.created_at,x.updated_at
  from jsonb_to_recordset(p_installments) as x(id text,loan_id text,installment_number integer,due_date date,
    expected_amount numeric,expected_principal numeric,expected_interest numeric,expected_insurance numeric,
    expected_fees numeric,paid_amount numeric,paid_date date,balance_before numeric,balance_after numeric,
    status text,financial_transaction_id text,document_ids text[],source text,created_at timestamptz,updated_at timestamptz);
  insert into public.financial_commitments (id,property_id,title,amount,due_date,status,category,chapter_id,
    series_id,installment_number,installment_count,loan_id,loan_installment_id,created_at,updated_at)
  select x.id,p_property_id,x.title,x.amount,x.due_date,x.status,x.category,x.chapter_id,x.series_id,
    x.installment_number,x.installment_count,x.loan_id,x.loan_installment_id,x.created_at,x.updated_at
  from jsonb_to_recordset(p_commitments) as x(id text,title text,amount numeric,due_date date,status text,
    category text,chapter_id text,series_id text,installment_number integer,installment_count integer,
    loan_id text,loan_installment_id text,created_at timestamptz,updated_at timestamptz);
  next_revision := current_revision + 1;
  insert into public.property_finance_sync(property_id,revision,last_operation_id,updated_at)
    values(p_property_id,next_revision,p_operation_id,now())
    on conflict(property_id) do update set revision=excluded.revision,
      last_operation_id=excluded.last_operation_id,updated_at=excluded.updated_at;
  return next_revision;
end;
$$;
revoke all on function public.replace_property_financial_snapshot_v2(uuid,bigint,uuid,jsonb,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.replace_property_financial_snapshot_v2(uuid,bigint,uuid,jsonb,jsonb,jsonb,jsonb) to authenticated;
revoke execute on function public.replace_property_financial_snapshot(uuid,jsonb,jsonb,jsonb,jsonb) from authenticated;
commit;
