-- Run only against a disposable migrated database. All business fixtures roll back.
BEGIN;

INSERT INTO auth.users (id, aud, role, email, encrypted_password, created_at, updated_at)
VALUES
  ('94800000-0000-4000-8000-000000000101', 'authenticated', 'authenticated', 'number-a@example.test', '', now(), now()),
  ('94800000-0000-4000-8000-000000000102', 'authenticated', 'authenticated', 'number-b@example.test', '', now(), now());

INSERT INTO public.organizations (id, type, name, created_by)
VALUES
  ('94800000-0000-4000-8000-000000000001', 'association', 'Synthetic Number A', '94800000-0000-4000-8000-000000000101'),
  ('94800000-0000-4000-8000-000000000002', 'association', 'Synthetic Number B', '94800000-0000-4000-8000-000000000102');

INSERT INTO public.organization_billing (org_id, legal_name, address_line1, postal_code, city, country_code, billing_email)
VALUES
  ('94800000-0000-4000-8000-000000000001', 'Synthetic A', 'Test Street 1', '1000', 'Brussels', 'BE', 'number-a@example.test'),
  ('94800000-0000-4000-8000-000000000002', 'Synthetic B', 'Test Street 2', '1000', 'Brussels', 'BE', 'number-b@example.test');

-- First year has occupied numbers, including a void one and old test artifacts
-- in the legacy series. The next year is completely empty.
INSERT INTO public.invoices (org_id, number, status, issued_at, provider)
VALUES
  ('94800000-0000-4000-8000-000000000001', '2097-000028', 'issued', '2097-12-30 23:00:00+00', 'manual'),
  ('94800000-0000-4000-8000-000000000001', '2097-000043', 'void', '2097-12-31 12:00:00+00', 'mollie'),
  ('94800000-0000-4000-8000-000000000001', '2097-000044', 'void', '2097-12-31 13:00:00+00', 'manual');

DO $$
DECLARE
  v_number text;
BEGIN
  IF private.next_invoice_number('2097-12-31 22:59:59+00') <> '2097-000045' THEN
    RAISE EXCEPTION 'Existing numbers must define the initial high-water mark';
  END IF;
  IF private.next_invoice_number('2097-12-31 23:00:00+00') <> '2098-000001' THEN
    RAISE EXCEPTION 'New year must start at one at Brussels midnight, not UTC midnight';
  END IF;
  IF private.next_invoice_number('2097-12-31 23:01:00+00', true) <> '2098-TEST-000001' THEN
    RAISE EXCEPTION 'Mollie tests must use an independent series';
  END IF;
  IF private.next_invoice_number('2098-01-01 01:00:00+00') <> '2098-000002' THEN
    RAISE EXCEPTION 'Test allocations must not consume production numbers';
  END IF;

  BEGIN
    v_number := private.next_invoice_number('2098-01-01 01:00:00+00');
    IF v_number <> '2098-000003' THEN
      RAISE EXCEPTION 'Unexpected number before rollback: %', v_number;
    END IF;
    RAISE SQLSTATE 'P1234' USING MESSAGE = 'synthetic rollback';
  EXCEPTION WHEN SQLSTATE 'P1234' THEN
    NULL;
  END;
  IF private.next_invoice_number('2098-01-01 01:00:00+00') <> '2098-000003' THEN
    RAISE EXCEPTION 'Rolled-back allocation must not burn a number';
  END IF;

  -- Reconcile imports already in the ledger even after the counter exists.
  INSERT INTO public.invoices (org_id, number, status, issued_at, provider)
  VALUES ('94800000-0000-4000-8000-000000000001', '2098-000009', 'void', '2098-01-01 02:00:00+00', 'manual');
  IF private.next_invoice_number('2098-01-01 03:00:00+00') <> '2098-000010' THEN
    RAISE EXCEPTION 'The high-water mark must not reuse a number imported later';
  END IF;
END $$;

DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_function_privilege(v_role, 'private.next_invoice_number(timestamptz,boolean)', 'EXECUTE')
       OR has_function_privilege(v_role, 'private.lock_invoice_numbering()', 'EXECUTE')
       OR has_table_privilege(v_role, 'private.invoice_number_counters', 'INSERT,UPDATE,DELETE,SELECT') THEN
      RAISE EXCEPTION 'Invoice number internals must not be callable by %', v_role;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', 'public.create_manual_subscription_invoice(uuid,text,integer,text,text,integer)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.rpc_create_invoice_from_mollie_payment(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Server invoice creation privileges must remain available';
  END IF;
END $$;

SET LOCAL ROLE service_role;
SET LOCAL "request.jwt.claim.role" = 'service_role';

DO $$
DECLARE
  v_first jsonb;
  v_retry jsonb;
  v_test jsonb;
  v_live jsonb;
  v_next_manual jsonb;
  v_payload jsonb := jsonb_build_object(
    'org_id', '94800000-0000-4000-8000-000000000001',
    'mollie_payment_id', 'tr_number_fixture_test_948',
    'currency', 'EUR',
    'total_value', '15.99',
    'paid_at', '2099-01-01T00:00:00+01:00',
    'raw', jsonb_build_object('mode','test')
  );
  v_year text := to_char(now() at time zone 'Europe/Brussels', 'YYYY');
BEGIN
  v_first := public.create_manual_subscription_invoice(
    '94800000-0000-4000-8000-000000000001', 'starter', 1599
  );
  v_retry := public.create_manual_subscription_invoice(
    '94800000-0000-4000-8000-000000000001', 'starter', 1599
  );
  IF (v_first->>'reused')::boolean OR NOT (v_retry->>'reused')::boolean
     OR v_first->>'invoice_id' IS DISTINCT FROM v_retry->>'invoice_id'
     OR v_first->>'invoice_number' NOT LIKE v_year || '-%' THEN
    RAISE EXCEPTION 'Manual invoices must retain their number on retry';
  END IF;
  v_next_manual := public.create_manual_subscription_invoice(
    '94800000-0000-4000-8000-000000000002', 'starter', 1599
  );
  IF split_part(v_next_manual->>'invoice_number','-',2)::integer
       <> split_part(v_first->>'invoice_number','-',2)::integer + 1 THEN
    RAISE EXCEPTION 'Repeated manual calls must not consume an extra number';
  END IF;

  v_test := public.rpc_create_invoice_from_mollie_payment(v_payload);
  v_retry := public.rpc_create_invoice_from_mollie_payment(v_payload);
  IF v_test->>'number' <> '2099-TEST-000001'
     OR v_retry->>'id' IS DISTINCT FROM v_test->>'id' THEN
    RAISE EXCEPTION 'Test Mollie numbering/retry mismatch';
  END IF;
  v_live := public.rpc_create_invoice_from_mollie_payment(
    v_payload || jsonb_build_object(
      'mollie_payment_id', 'tr_number_fixture_live_948',
      'raw', jsonb_build_object('mode','live')
    )
  );
  IF v_live->>'number' <> '2099-000001' THEN
    RAISE EXCEPTION 'The production series must start at one independently of tests';
  END IF;
  v_retry := public.rpc_create_invoice_from_mollie_payment(
    v_payload || jsonb_build_object('mollie_payment_id', 'tr_number_fixture_test_948_2')
  );
  IF v_retry->>'number' <> '2099-TEST-000002' THEN
    RAISE EXCEPTION 'Repeated test payments must not burn a number';
  END IF;
END $$;

RESET ROLE;
SET LOCAL "request.jwt.claim.role" = '';

-- The scheduled producer shares the same series and lock order. Simulate an
-- expired manual period inside the grace interval and verify its next number.
DO $$
DECLARE
  v_org constant uuid := '94800000-0000-4000-8000-000000000001';
  v_end timestamptz := now() - interval '1 minute';
  v_result jsonb;
  v_number text;
  v_previous integer;
  v_year text := to_char(now() at time zone 'Europe/Brussels', 'YYYY');
BEGIN
  SELECT max(substring(number from 6)::integer)
    INTO v_previous
    FROM public.invoices
    WHERE number ~ ('^' || v_year || '-[0-9]{6}$');

  UPDATE public.subscriptions
    SET current_period_start = v_end - interval '1 month', current_period_end = v_end
    WHERE org_id = v_org;
  UPDATE public.organizations SET plan_expires_at = v_end WHERE id = v_org;

  v_result := public.renew_manual_subscriptions();
  SELECT number INTO v_number FROM public.invoices
    WHERE org_id = v_org AND period_start = v_end AND provider = 'manual';

  IF v_number IS NULL OR v_number <> v_year || '-' || lpad((v_previous + 1)::text, 6, '0') THEN
    RAISE EXCEPTION 'Renewal must use the same annual numbering series: %', v_result;
  END IF;
  PERFORM public.renew_manual_subscriptions();
  IF (SELECT count(*) FROM public.invoices
      WHERE org_id = v_org AND period_start = v_end AND provider = 'manual') <> 1 THEN
    RAISE EXCEPTION 'Renewal retry must not duplicate the invoice';
  END IF;
END $$;

ROLLBACK;
