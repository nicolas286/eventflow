-- Synthetic fixtures only. Tests EXECUTE as real SQL roles, not mocked clients.
BEGIN;
INSERT INTO auth.users(id,aud,role,email,encrypted_password,created_at,updated_at)
VALUES ('a1000000-0000-4000-8000-000000000001','authenticated','authenticated','acl-a@example.test','',now(),now());
INSERT INTO public.organizations(id,type,name) VALUES
 ('a1000000-0000-4000-8000-000000000002','association','ACL organization A'),
 ('a1000000-0000-4000-8000-000000000003','association','ACL organization B');
INSERT INTO public.organization_members(org_id,user_id,role)
VALUES ('a1000000-0000-4000-8000-000000000002','a1000000-0000-4000-8000-000000000001','owner');
INSERT INTO public.events(id,org_id,slug,title) VALUES
 ('a1000000-0000-4000-8000-000000000004','a1000000-0000-4000-8000-000000000003','acl-b','ACL event B');
INSERT INTO public.orders(id,org_id,event_id,currency,total_cents,buyer_email,booking_token,status)
VALUES ('a1000000-0000-4000-8000-000000000005','a1000000-0000-4000-8000-000000000003',
 'a1000000-0000-4000-8000-000000000004','EUR',1000,'acl-b@example.test','synthetic-acl-booking-token-0123456789','awaiting_payment');
-- All rows are synthetic. Neither Peppol nor email delivery is invoked.
INSERT INTO auth.users(id,aud,role,email,encrypted_password,created_at,updated_at)
VALUES ('a1000000-0000-4000-8000-000000000006','authenticated','authenticated','acl-b@example.test','',now(),now());
INSERT INTO public.organization_members(org_id,user_id,role)
VALUES ('a1000000-0000-4000-8000-000000000003','a1000000-0000-4000-8000-000000000006','owner');
INSERT INTO public.event_products(id,event_id,name,price_cents,stock_qty,creates_attendees)
VALUES ('a1000000-0000-4000-8000-000000000007','a1000000-0000-4000-8000-000000000004','ACL ticket',1000,3,true);
INSERT INTO public.order_items(id,order_id,product_id,product_name_snapshot,unit_price_cents_snapshot,quantity)
VALUES ('a1000000-0000-4000-8000-000000000008','a1000000-0000-4000-8000-000000000005',
        'a1000000-0000-4000-8000-000000000007','ACL ticket',1000,1);
INSERT INTO public.tickets(id,order_id,order_item_id,event_id,product_id,ticket_index,qr_token,status)
VALUES ('a1000000-0000-4000-8000-000000000009','a1000000-0000-4000-8000-000000000005',
        'a1000000-0000-4000-8000-000000000008','a1000000-0000-4000-8000-000000000004',
        'a1000000-0000-4000-8000-000000000007',1,'acl-qr-fixture','valid');
INSERT INTO public.invoices(id,org_id,number,status,issued_at,total_cents,subtotal_cents)
VALUES ('a1000000-0000-4000-8000-000000000010','a1000000-0000-4000-8000-000000000003','ACL-1','issued',now(),1000,1000);

CREATE FUNCTION pg_temp.assert_sensitive_calls_denied() RETURNS void LANGUAGE plpgsql AS $$
DECLARE call_sql text;
BEGIN
 FOR call_sql IN SELECT unnest(ARRAY[
  'SELECT public.admin_grant_subscription(''a1000000-0000-4000-8000-000000000003'',''pro'',30,NULL)',
  'SELECT public.claim_order_confirmation_email(''a1000000-0000-4000-8000-000000000005'')',
  'SELECT public.log_email_once(''a1000000-0000-4000-8000-000000000005'',''confirmation_v1'')',
  'SELECT public.mark_order_confirmation_email_error(''a1000000-0000-4000-8000-000000000005'',''unauthorized'')',
  'SELECT public.mark_order_confirmation_email_sent(''a1000000-0000-4000-8000-000000000005'')',
  'SELECT public.check_in_ticket_internal(NULL::uuid,NULL::uuid)',
  'SELECT public.rpc_create_invoice_peppol(NULL::jsonb)',
  'SELECT public.rpc_update_invoice_peppol_status(NULL::jsonb)'])
 LOOP
  BEGIN
   EXECUTE call_sql;
   RAISE EXCEPTION 'Unauthorized RPC executed by %: %',current_user,call_sql;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
 END LOOP;
END $$;
-- Test helper runs with the invoker’s privileges.
GRANT EXECUTE ON FUNCTION pg_temp.assert_sensitive_calls_denied() TO anon,authenticated,service_role;

SET LOCAL ROLE anon;
SET LOCAL "request.jwt.claim.role" = 'anon';
SELECT pg_temp.assert_sensitive_calls_denied();
RESET ROLE;
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claim.role" = 'authenticated';
SET LOCAL "request.jwt.claim.sub" = 'a1000000-0000-4000-8000-000000000001';
SELECT pg_temp.assert_sensitive_calls_denied();
-- The old browser uses these two wrappers. Both must still enforce membership.
DO $foreign_member$
BEGIN
  BEGIN
    PERFORM public.mark_ticket_checked_in('a1000000-0000-4000-8000-000000000009','a1000000-0000-4000-8000-000000000004');
    RAISE EXCEPTION 'Foreign owner could check in a ticket';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'FORBIDDEN' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.mark_ticket_checked_in_by_qr('acl-qr-fixture','a1000000-0000-4000-8000-000000000004');
    RAISE EXCEPTION 'Foreign owner could check in by QR';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM IS DISTINCT FROM 'FORBIDDEN' THEN RAISE; END IF;
  END;
END
$foreign_member$;
SET LOCAL "request.jwt.claim.sub" = 'a1000000-0000-4000-8000-000000000006';
DO $owner$
BEGIN
  IF public.mark_ticket_checked_in('a1000000-0000-4000-8000-000000000009','a1000000-0000-4000-8000-000000000004')->>'outcome'
      IS DISTINCT FROM 'validated' THEN RAISE EXCEPTION 'Owner check-in failed'; END IF;
  IF public.mark_ticket_checked_in_by_qr('acl-qr-fixture','a1000000-0000-4000-8000-000000000004')->>'outcome'
      IS DISTINCT FROM 'already_checked' THEN RAISE EXCEPTION 'QR retry failed'; END IF;
END
$owner$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT plan FROM public.organizations WHERE id='a1000000-0000-4000-8000-000000000003') IS DISTINCT FROM 'free'
  OR EXISTS (SELECT 1 FROM public.subscriptions WHERE org_id='a1000000-0000-4000-8000-000000000003')
  OR EXISTS (SELECT 1 FROM public.order_email_logs WHERE order_id='a1000000-0000-4000-8000-000000000005')
  OR EXISTS (SELECT 1 FROM public.orders WHERE id='a1000000-0000-4000-8000-000000000005'
    AND (confirmation_email_claimed_at IS NOT NULL OR confirmation_email_sent_at IS NOT NULL OR confirmation_email_error IS NOT NULL))
 THEN RAISE EXCEPTION 'Denied calls changed subscription or email state'; END IF;
END $$;

SET LOCAL ROLE service_role;
SET LOCAL "request.jwt.claim.role" = 'service_role';
SET LOCAL "request.jwt.claim.sub" = '';
DO $invoice$
DECLARE
  input jsonb := '{"invoice_id":"a1000000-0000-4000-8000-000000000010"}';
BEGIN
  IF public.rpc_create_invoice_peppol(input)->>'status' IS DISTINCT FROM 'not_sent' THEN
    RAISE EXCEPTION 'Could not create synthetic Peppol record';
  END IF;
  IF public.rpc_update_invoice_peppol_status(input || '{"status":"skipped"}'::jsonb)->>'status'
      IS DISTINCT FROM 'skipped' THEN
    RAISE EXCEPTION 'Could not update synthetic Peppol record';
  END IF;
END
$invoice$;
DO $$
DECLARE claim record;
BEGIN
 PERFORM public.admin_grant_subscription('a1000000-0000-4000-8000-000000000003','pro',30,NULL);
 SELECT * INTO claim FROM public.claim_order_confirmation_email('a1000000-0000-4000-8000-000000000005');
 IF claim.ok IS DISTINCT FROM true OR claim.booking_token IS DISTINCT FROM 'synthetic-acl-booking-token-0123456789'
  OR claim.buyer_email IS DISTINCT FROM 'acl-b@example.test' THEN RAISE EXCEPTION 'Server confirmation claim failed'; END IF;
 SELECT * INTO claim FROM public.claim_order_confirmation_email('a1000000-0000-4000-8000-000000000005');
 IF claim.ok IS DISTINCT FROM false OR claim.booking_token IS NOT NULL THEN RAISE EXCEPTION 'Email claim was not idempotent'; END IF;
 IF public.log_email_once('a1000000-0000-4000-8000-000000000005','confirmation_v1') IS DISTINCT FROM true THEN
  RAISE EXCEPTION 'Missing first email log'; END IF;
 IF public.log_email_once('a1000000-0000-4000-8000-000000000005','confirmation_v1') IS DISTINCT FROM false THEN
  RAISE EXCEPTION 'Server email logging failed idempotence'; END IF;
 PERFORM public.mark_order_confirmation_email_error('a1000000-0000-4000-8000-000000000005','synthetic failure');
 IF (SELECT confirmation_email_error FROM public.orders WHERE id='a1000000-0000-4000-8000-000000000005') IS DISTINCT FROM 'synthetic failure'
 THEN RAISE EXCEPTION 'Server email error not stored'; END IF;
 PERFORM public.mark_order_confirmation_email_sent('a1000000-0000-4000-8000-000000000005');
END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT plan FROM public.organizations WHERE id='a1000000-0000-4000-8000-000000000003') IS DISTINCT FROM 'pro'
  OR (SELECT status FROM public.subscriptions WHERE org_id='a1000000-0000-4000-8000-000000000003') IS DISTINCT FROM 'active'
  OR NOT EXISTS (SELECT 1 FROM public.orders WHERE id='a1000000-0000-4000-8000-000000000005'
    AND confirmation_email_sent_at IS NOT NULL AND confirmation_email_error IS NULL)
 THEN RAISE EXCEPTION 'Legitimate server mutations did not persist'; END IF;
END $$;
ROLLBACK;
