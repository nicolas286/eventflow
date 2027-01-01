-- Explicitly queued invoice-numbering correction. No data rows are inserted by this migration.
create table private.invoice_numbering_corrections (
  original_invoice_id uuid primary key references public.invoices(id),
  credit_number text not null unique check (credit_number ~ '^NC-[0-9]{4}-[0-9]{6}$'),
  replacement_number text not null unique check (replacement_number ~ '^[0-9]{4}-[0-9]{6}$'),
  expected jsonb not null,
  original_snapshot jsonb not null,
  replacement_not_before timestamptz not null,
  state text not null default 'queued' check (state in ('queued','sending','sent','replaced','review')),
  queued_at timestamptz not null default now(),
  claim_token uuid,
  credit_issued_at timestamptz,
  provider_receipt text,
  payload_sha256 text,
  credit_sent_at timestamptz,
  credit_pdf_path text,
  credit_xml_path text,
  cancelled_copy_path text,
  replacement_invoice_id uuid unique references public.invoices(id),
  error_code text
);
alter table private.invoice_numbering_corrections enable row level security;
revoke all on private.invoice_numbering_corrections from public, anon, authenticated, service_role;

-- Verify the private expected scope at both queue and claim.
create function private.assert_invoice_for_credit(p_id uuid,p_expected jsonb)
returns public.invoices
language plpgsql security definer
set search_path = pg_catalog, public, private
as $$
declare v public.invoices%rowtype;
begin
  select * into v from public.invoices where id=p_id for update;
  if not found or v.number is distinct from p_expected->>'number' or v.provider is distinct from 'manual'
     or v.status <> 'issued' or v.paid_at is not null or v.currency is distinct from p_expected->>'currency'
     or v.currency <> 'EUR' or v.number !~ '^[0-9]{4}-[0-9]{6}$'
     or v.subtotal_cents is distinct from (p_expected->>'subtotal_cents')::integer
     or v.vat_cents is distinct from (p_expected->>'vat_cents')::integer
     or v.total_cents is distinct from (p_expected->>'total_cents')::integer
     or v.vat_rate is distinct from (p_expected->>'vat_rate')::numeric
     or v.subtotal_cents <= 0 or v.vat_cents < 0 or v.total_cents <> v.subtotal_cents+v.vat_cents
     or v.issued_at is distinct from (p_expected->>'issued_at')::timestamptz
     or v.period_start is distinct from (p_expected->>'period_start')::timestamptz
     or v.period_end is distinct from (p_expected->>'period_end')::timestamptz
     or (v.billing_snapshot #>> '{billing,legalName}') is distinct from p_expected->>'legal_name'
     or nullif(p_expected->>'legal_name','') is null
     or v.pdf_path is null
     or not exists(select 1 from public.invoice_peppol p where p.invoice_id=v.id and p.status in ('sent','accepted'))
     or not exists(select 1 from public.subscriptions s where s.org_id=v.org_id and s.provider='manual'
          and s.status='active' and s.current_period_start=v.period_start and s.current_period_end=v.period_end)
  then raise exception 'INVOICE_CORRECTION_SCOPE_MISMATCH'; end if;
  return v;
end;
$$;
revoke all on function private.assert_invoice_for_credit(uuid,jsonb) from public, anon, authenticated, service_role;

create function public.queue_invoice_numbering_correction(p_original_invoice_id uuid, p_expected jsonb, p_credit_number text, p_replacement_number text, p_replacement_not_before timestamptz)
returns boolean language plpgsql security definer
set search_path = pg_catalog, public, private
as $$
declare v public.invoices%rowtype;
begin
  -- Same ordering as invoice producers; no test/live counter mutation here.
  perform private.lock_invoice_numbering();
  if exists(select 1 from private.invoice_numbering_corrections where original_invoice_id=p_original_invoice_id) then return false; end if;
  if p_credit_number !~ '^NC-[0-9]{4}-[0-9]{6}$'
     or p_replacement_number !~ '^[0-9]{4}-[0-9]{6}$'
     or substring(p_credit_number,4,4) <> to_char(now() at time zone 'Europe/Brussels','YYYY')
     or left(p_replacement_number,4) <> to_char(p_replacement_not_before at time zone 'Europe/Brussels','YYYY')
     or p_replacement_number=p_expected->>'number'
     or p_replacement_not_before is null
  then raise exception 'INVALID_CORRECTION_PARAMETERS'; end if;
  v := private.assert_invoice_for_credit(p_original_invoice_id,p_expected);
  insert into private.invoice_numbering_corrections(original_invoice_id,credit_number,replacement_number,expected,original_snapshot,replacement_not_before)
    values(p_original_invoice_id,p_credit_number,p_replacement_number,p_expected,to_jsonb(v) - 'updated_at' - 'status',p_replacement_not_before);
  return true;
end;
$$;
revoke all on function public.queue_invoice_numbering_correction(uuid,jsonb,text,text,timestamptz) from public, anon, authenticated;
grant execute on function public.queue_invoice_numbering_correction(uuid,jsonb,text,text,timestamptz) to service_role;

create function public.claim_invoice_numbering_correction()
returns jsonb language plpgsql security definer
set search_path = pg_catalog, public, private
as $$
declare
  j private.invoice_numbering_corrections%rowtype;
  v public.invoices%rowtype;
begin
  select * into j from private.invoice_numbering_corrections where state='queued' order by queued_at limit 1 for update skip locked;
  if not found then return null; end if;
  begin
    v := private.assert_invoice_for_credit(j.original_invoice_id,j.expected);
    if (to_jsonb(v)-'updated_at'-'status') is distinct from j.original_snapshot then raise exception 'INVOICE_CORRECTION_SCOPE_MISMATCH'; end if;
    if substring(j.credit_number,4,4) <> to_char(now() at time zone 'Europe/Brussels','YYYY') then raise exception 'CREDIT_YEAR_MISMATCH'; end if;
  exception when others then
    update private.invoice_numbering_corrections set state='review',error_code='SCOPE_MISMATCH'
      where original_invoice_id=j.original_invoice_id;
    return null;
  end;
  update private.invoice_numbering_corrections set state='sending',claim_token=gen_random_uuid(),credit_issued_at=now()
    where original_invoice_id=j.original_invoice_id returning * into j;
  return jsonb_build_object('token',j.claim_token,'credit_number',j.credit_number,
     'issued_at',j.credit_issued_at,'expected',j.expected,'invoice',jsonb_build_object(
       'id',v.id,'number',v.number,'currency',v.currency,'subtotal_cents',v.subtotal_cents,
       'vat_cents',v.vat_cents,'total_cents',v.total_cents,'vat_rate',v.vat_rate,'issued_at',v.issued_at,
       'period_start',v.period_start,'period_end',v.period_end,'billing_snapshot',v.billing_snapshot,
       'pdf_path',v.pdf_path));
end;
$$;
revoke all on function public.claim_invoice_numbering_correction() from public, anon, authenticated;
grant execute on function public.claim_invoice_numbering_correction() to service_role;

create function public.fail_invoice_numbering_correction(p_token uuid,p_error_code text)
returns boolean language plpgsql security definer
set search_path = pg_catalog, public, private
as $$
begin
  if p_error_code not in ('PREPARATION_FAILED','DELIVERY_UNKNOWN','PROVIDER_REJECTED') then
    raise exception 'INVALID_CORRECTION_ERROR_CODE';
  end if;
  update private.invoice_numbering_corrections set state='review',error_code=p_error_code
    where claim_token=p_token and state='sending';
  return found;
end;
$$;
revoke all on function public.fail_invoice_numbering_correction(uuid,text) from public, anon, authenticated;
grant execute on function public.fail_invoice_numbering_correction(uuid,text) to service_role;

create function public.complete_invoice_numbering_credit(p_token uuid,p_provider_receipt text,p_payload_sha256 text)
returns boolean language plpgsql security definer
set search_path = pg_catalog, public, private
as $$
declare j private.invoice_numbering_corrections%rowtype;
begin
  if coalesce(length(trim(p_provider_receipt)),0) not between 1 and 200
     or coalesce(p_payload_sha256,'') !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_CREDIT_RECEIPT'; end if;
  select * into j from private.invoice_numbering_corrections where claim_token=p_token and state='sending' for update;
  if not found then return false; end if;
  -- Persist confirmed provider submission even if a payment arrived while sending.
  update private.invoice_numbering_corrections set provider_receipt=p_provider_receipt,
    payload_sha256=p_payload_sha256,credit_sent_at=now(),
    credit_pdf_path='corrections/'||substring(j.credit_number,4,4)||'/'||j.credit_number||'/credit.pdf',
    credit_xml_path='corrections/'||substring(j.credit_number,4,4)||'/'||j.credit_number||'/credit.xml',
    cancelled_copy_path='corrections/'||substring(j.credit_number,4,4)||'/'||j.credit_number||'/cancelled-copy.pdf'
    where original_invoice_id=j.original_invoice_id;
  update public.invoices set status='void',updated_at=now()
    where id=j.original_invoice_id and number=j.expected->>'number' and status='issued' and paid_at is null
      and (to_jsonb(invoices)-'updated_at'-'status')=j.original_snapshot;
  if not found then
    update private.invoice_numbering_corrections set state='review',error_code='POST_SEND_SCOPE_MISMATCH'
      where original_invoice_id=j.original_invoice_id;
    return false;
  end if;
  update private.invoice_numbering_corrections set state='sent'
    where original_invoice_id=j.original_invoice_id;
  return true;
end;
$$;
revoke all on function public.complete_invoice_numbering_credit(uuid,text,text) from public, anon, authenticated;
grant execute on function public.complete_invoice_numbering_credit(uuid,text,text) to service_role;

create function public.replace_credited_invoice()
returns uuid language plpgsql security definer
set search_path = pg_catalog, public, private
as $$
declare
  j private.invoice_numbering_corrections%rowtype;
  v public.invoices%rowtype;
  v_now timestamptz := now();
  v_number text;
  v_id uuid;
  v_snapshot jsonb;
begin
  perform private.lock_invoice_numbering();
  select * into j from private.invoice_numbering_corrections
    where state='sent' and replacement_not_before <= v_now order by queued_at limit 1 for update skip locked;
  if not found then return null; end if;
  select * into v from public.invoices where id=j.original_invoice_id for update;
  if not found or v.status<>'void' or v.paid_at is not null
     or (to_jsonb(v)-'updated_at'-'status') is distinct from j.original_snapshot
     or j.credit_sent_at is null or j.provider_receipt is null
     or not exists(select 1 from public.subscriptions s where s.org_id=v.org_id and s.provider='manual'
       and s.status='active' and s.current_period_start=v.period_start and s.current_period_end=v.period_end)
  then
    update private.invoice_numbering_corrections set state='review',error_code='REPLACEMENT_SCOPE_MISMATCH'
      where original_invoice_id=j.original_invoice_id;
    return null;
  end if;
  -- Do not silently use a different number or backdate if another invoice won the race.
  begin
    v_number := private.next_invoice_number(v_now,false);
    if v_number <> j.replacement_number then raise exception 'REPLACEMENT_NUMBER_NOT_AVAILABLE'; end if;
  exception when raise_exception then
    if sqlerrm <> 'REPLACEMENT_NUMBER_NOT_AVAILABLE' then raise; end if;
    -- Roll back the allocation subtransaction, then stop for operator review.
    update private.invoice_numbering_corrections set state='review',error_code='REPLACEMENT_NUMBER_NOT_AVAILABLE'
      where original_invoice_id=j.original_invoice_id;
    return null;
  end;
  v_snapshot := jsonb_set(v.billing_snapshot,'{payment,communication}',to_jsonb('E-'||v_number),true)
    || jsonb_build_object('correction',jsonb_build_object('originalNumber',v.number,
        'originalIssuedAt',v.issued_at,'creditNumber',j.credit_number,'reason','Erreur de numérotation'));
  insert into public.invoices(org_id,number,status,issued_at,paid_at,due_at,payment_reference,
    period_start,period_end,currency,subtotal_cents,vat_cents,total_cents,vat_rate,billing_snapshot,
    provider,provider_invoice_id,pdf_path)
  values(v.org_id,v_number,'issued',v_now,null,v_now+interval '14 days','E-'||v_number,
    v.period_start,v.period_end,v.currency,v.subtotal_cents,v.vat_cents,v.total_cents,v.vat_rate,v_snapshot,
    'manual','manual-correction-'||v.number,null) returning id into v_id;
  insert into public.invoice_peppol(invoice_id,provider,status,attempt_count)
    values(v_id,'billit','not_sent',0);
  update private.invoice_numbering_corrections set state='replaced',replacement_invoice_id=v_id
    where original_invoice_id=j.original_invoice_id;
  return v_id;
end;
$$;
revoke all on function public.replace_credited_invoice() from public, anon, authenticated;
grant execute on function public.replace_credited_invoice() to service_role;
