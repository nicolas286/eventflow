-- Synthetic database regression. Run only on a disposable DB; never production.
begin;
do $$
begin
  if has_function_privilege('authenticated','public.queue_invoice_numbering_correction(uuid,jsonb,text,text,timestamptz)','execute')
     or has_function_privilege('anon','public.claim_invoice_numbering_correction()','execute')
     or has_function_privilege('authenticated','public.complete_invoice_numbering_credit(uuid,text,text)','execute')
     or has_function_privilege('anon','public.replace_credited_invoice()','execute')
     or not has_function_privilege('service_role','public.claim_invoice_numbering_correction()','execute') then
    raise exception 'incorrect correction grants';
  end if;
end $$;
insert into public.organizations(id,type,name) values
 ('94800000-0000-4000-8000-000000000001','association','Synthetic original'),
 ('94800000-0000-4000-8000-000000000002','association','Synthetic other');
insert into public.subscriptions(org_id,provider,plan,status,current_period_start,current_period_end)
values ('94800000-0000-4000-8000-000000000001','manual','starter','active',
 '2031-11-18 13:42:00+00','2031-12-18 13:42:00+00');
insert into public.invoices(id,org_id,number,status,issued_at,period_start,period_end,currency,subtotal_cents,vat_cents,total_cents,vat_rate,billing_snapshot,provider,pdf_path)
values ('94800000-0000-4000-8000-000000000003','94800000-0000-4000-8000-000000000001','2031-000123','issued',
 '2031-11-18 13:42:00+00','2031-11-18 13:42:00+00','2031-12-18 13:42:00+00','EUR',10000,2100,12100,21,
 '{"billing":{"legalName":"Synthetic Buyer"},"payment":{"communication":"E-2031-000123"}}','manual','fixture/original.pdf');
insert into public.invoice_peppol(invoice_id,provider,status,attempt_count)
values ('94800000-0000-4000-8000-000000000003','billit','sent',1);
do $$
declare token uuid; v jsonb; replacement uuid; yr int := extract(year from now() at time zone 'Europe/Brussels'); credit_no text := 'NC-'||yr||'-000042'; replacement_no text := yr||'-000003'; threshold timestamptz := now()+interval '1 minute';
expected jsonb := '{"number":"2031-000123","currency":"EUR","subtotal_cents":10000,"vat_cents":2100,"total_cents":12100,"vat_rate":21,"issued_at":"2031-11-18 13:42:00+00","period_start":"2031-11-18 13:42:00+00","period_end":"2031-12-18 13:42:00+00","legal_name":"Synthetic Buyer"}';
begin
  update public.invoices set subtotal_cents=10001,total_cents=12101 where number='2031-000123';
  begin
    perform public.queue_invoice_numbering_correction('94800000-0000-4000-8000-000000000003',expected,credit_no,replacement_no,threshold);
    raise exception 'accepted wrong total';
  exception when raise_exception then
    if sqlerrm <> 'INVOICE_CORRECTION_SCOPE_MISMATCH' then raise; end if;
  end;
  update public.invoices set subtotal_cents=10000,total_cents=12100,period_end=period_end+interval '1 day' where number='2031-000123';
  begin
    perform public.queue_invoice_numbering_correction('94800000-0000-4000-8000-000000000003',expected,credit_no,replacement_no,threshold);
    raise exception 'accepted wrong period';
  exception when raise_exception then
    if sqlerrm <> 'INVOICE_CORRECTION_SCOPE_MISMATCH' then raise; end if;
  end;
  update public.invoices set period_end='2031-12-18 13:42:00+00' where number='2031-000123';
  if not public.queue_invoice_numbering_correction('94800000-0000-4000-8000-000000000003',expected,credit_no,replacement_no,threshold)
     or public.queue_invoice_numbering_correction('94800000-0000-4000-8000-000000000003',expected,credit_no,replacement_no,threshold)
  then raise exception 'queue not idempotent'; end if;
  v:=public.claim_invoice_numbering_correction();
  token:=(v->>'token')::uuid;
  if token is null or public.claim_invoice_numbering_correction() is not null then raise exception 'duplicate claim'; end if;
  if public.fail_invoice_numbering_correction('94800000-0000-4000-8000-000000000004','DELIVERY_UNKNOWN') then
    raise exception 'wrong token accepted';
  end if;
  begin
    perform public.complete_invoice_numbering_credit(token,'',repeat('a',64));
    raise exception 'missing receipt accepted';
  exception when raise_exception then
    if sqlerrm <> 'INVALID_CREDIT_RECEIPT' then raise; end if;
  end;
  if (select status from public.invoices where number='2031-000123') <> 'issued' then
    raise exception 'original voided without provider receipt';
  end if;
  if not public.complete_invoice_numbering_credit(token,'fixture-receipt',repeat('a',64))
     or public.complete_invoice_numbering_credit(token,'fixture-receipt',repeat('a',64))
  then raise exception 'completion not idempotent'; end if;
  if not exists(select 1 from public.invoices i join public.invoice_peppol p on p.invoice_id=i.id
    where i.number='2031-000123' and i.status='void' and p.status='sent' and i.pdf_path='fixture/original.pdf')
  then raise exception 'original history changed'; end if;
  if public.replace_credited_invoice() is not null then raise exception 'early replacement'; end if;
  update private.invoice_numbering_corrections set replacement_not_before=now()-interval '1 second';
  insert into private.invoice_number_counters(invoice_year,is_test,last_number) values(yr,false,2);
  begin
    replacement:=public.replace_credited_invoice();
    if replacement is null or public.replace_credited_invoice() is not null then raise exception 'replacement repeated'; end if;
    if not exists(select 1 from public.invoices i join public.invoice_peppol p on p.invoice_id=i.id
      where i.id=replacement and i.number=replacement_no and i.status='issued' and p.status='not_sent'
       and i.period_start='2031-11-18 13:42:00+00' and i.period_end='2031-12-18 13:42:00+00'
       and i.total_cents=12100 and i.payment_reference='E-'||replacement_no
       and i.billing_snapshot #>> '{correction,originalNumber}'='2031-000123'
       and i.billing_snapshot #>> '{correction,creditNumber}'=credit_no)
    then raise exception 'replacement fields incorrect'; end if;
    if not exists(select 1 from public.subscriptions where org_id='94800000-0000-4000-8000-000000000001'
      and current_period_start='2031-11-18 13:42:00+00' and current_period_end='2031-12-18 13:42:00+00')
      then raise exception 'subscription period changed'; end if;
    -- Simulate a competing already-issued replacement number on the same ledger in this disposable transaction.
    update private.invoice_numbering_corrections set state='sent',replacement_invoice_id=null;
    if public.replace_credited_invoice() is not null then raise exception 'collision replacement issued'; end if;
    if not exists(select 1 from private.invoice_numbering_corrections where state='review' and error_code='REPLACEMENT_NUMBER_NOT_AVAILABLE')
      then raise exception 'collision did not stop for review'; end if;
    if not exists(select 1 from private.invoice_number_counters where invoice_year=yr and not is_test and last_number=3)
      then raise exception 'failed allocation consumed number'; end if;
    if public.replace_credited_invoice() is not null then raise exception 'review state replayed'; end if;
  end;
end $$;
rollback;
