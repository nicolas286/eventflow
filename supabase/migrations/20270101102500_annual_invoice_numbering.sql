begin;

-- Keep issued numbers and the old sequence intact. A new counter row is created
-- transactionally for each Brussels calendar year and series. Its high-water
-- mark includes every already allocated matching number, even void invoices.
create table private.invoice_number_counters (
  invoice_year integer not null check (invoice_year between 1 and 9999),
  is_test boolean not null,
  last_number integer not null check (last_number between 1 and 999999),
  primary key (invoice_year, is_test)
);
alter table private.invoice_number_counters enable row level security;
revoke all on table private.invoice_number_counters from public, anon, authenticated, service_role;

-- Every producer, including the renewal batch, must acquire this lock before
-- organization/subscription row locks. This prevents a deadlock between a
-- batch holding a counter row and a concurrent producer holding a later org.
-- The allocator also acquires it defensively for internal callers.
create function private.lock_invoice_numbering()
returns void
language sql
security invoker
set search_path = pg_catalog
as $$
  select pg_advisory_xact_lock(203910184, 1);
$$;
revoke all on function private.lock_invoice_numbering()
  from public, anon, authenticated, service_role;

create function private.next_invoice_number(
  p_issued_at timestamptz,
  p_test boolean default false
)
returns text
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  v_year integer;
  v_prefix text;
  v_existing integer;
  v_number integer;
begin
  if p_issued_at is null or p_test is null then
    raise exception 'INVALID_INVOICE_NUMBER_SERIES';
  end if;

  perform private.lock_invoice_numbering();
  v_year := extract(year from p_issued_at at time zone 'Europe/Brussels')::integer;
  if v_year < 1 or v_year > 9999 then
    raise exception 'INVALID_INVOICE_YEAR';
  end if;
  v_prefix := lpad(v_year::text, 4, '0') ||
    case when p_test then '-TEST-' else '-' end;

  -- Fixed width and explicit range exploit the existing unique number index.
  -- Reconcile with existing numbers on each allocation (including history
  -- created before this migration). Never reuse an already allocated number.
  select substring(i.number from char_length(v_prefix) + 1)::integer
    into v_existing
  from public.invoices i
  where i.number >= v_prefix || '000000'
    and i.number <= v_prefix || '999999'
    and i.number ~ ('^' || v_prefix || '[0-9]{6}$')
  order by i.number desc
  limit 1;

  if coalesce(v_existing, 0) >= 999999 then
    raise exception 'INVOICE_NUMBER_SERIES_EXHAUSTED';
  end if;

  insert into private.invoice_number_counters as c (invoice_year, is_test, last_number)
    values (v_year, p_test, coalesce(v_existing, 0) + 1)
  on conflict (invoice_year, is_test) do update
    set last_number = greatest(c.last_number + 1, excluded.last_number)
  returning last_number into v_number;

  -- Unlike nextval(), this change rolls back together with a failed invoice.
  return v_prefix || lpad(v_number::text, 6, '0');
end;
$$;
revoke all on function private.next_invoice_number(timestamptz, boolean)
  from public, anon, authenticated, service_role;


create or replace function public.create_manual_subscription_invoice(
  p_org_id uuid,
  p_plan text,
  p_total_cents integer,
  p_currency text default 'EUR',
  p_promo_code text default null,
  p_discount_percent integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, private
as $$
declare
  v_role text := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(auth.role(), ''),
    current_user
  );
  v_now timestamptz := now();
  v_plan text := lower(trim(coalesce(p_plan, '')));
  v_currency text := upper(trim(coalesce(p_currency, 'EUR')));
  v_period_start timestamptz := v_now;
  v_period_end timestamptz := v_now + interval '1 month';
  v_due_at timestamptz := now() + interval '14 days';
  v_subtotal_cents integer;
  v_vat_cents integer;
  v_vat_rate numeric(6, 4) := 21.0000;
  v_number text;
  v_reference text;
  v_snapshot jsonb;
  v_existing_sub public.subscriptions%rowtype;
  v_invoice public.invoices%rowtype;
begin
  if v_role not in ('service_role', 'postgres') then
    raise exception 'FORBIDDEN';
  end if;

  if p_org_id is null then
    raise exception 'VALIDATION_ERROR: org_id is required';
  end if;

  if v_plan not in ('starter', 'pro') then
    raise exception 'VALIDATION_ERROR: unknown plan';
  end if;

  if p_total_cents is null or p_total_cents < 0 then
    raise exception 'VALIDATION_ERROR: total_cents must be positive';
  end if;

  if v_currency !~ '^[A-Z]{3}$' then
    raise exception 'VALIDATION_ERROR: currency invalid';
  end if;

  if p_discount_percent is not null and (p_discount_percent < 0 or p_discount_percent > 100) then
    raise exception 'VALIDATION_ERROR: discount_percent invalid';
  end if;

  -- Serialize all invoice producers before taking business row locks.
  perform private.lock_invoice_numbering();

  perform 1
  from public.organizations
  where id = p_org_id
  for update;

  if not found then
    raise exception 'NOT_FOUND';
  end if;

  select *
  into v_existing_sub
  from public.subscriptions
  where org_id = p_org_id
  for update;

  if found
     and v_existing_sub.provider = 'manual'
     and v_existing_sub.status = 'active'
     and v_existing_sub.plan = v_plan
     and v_existing_sub.current_period_end > v_now
  then
    select *
    into v_invoice
    from public.invoices
    where org_id = p_org_id
      and provider = 'manual'
      and status in ('issued', 'paid')
      and period_start = v_existing_sub.current_period_start
    order by issued_at desc, id desc
    limit 1;

    if found then
      return jsonb_build_object(
        'ok', true,
        'org_id', p_org_id,
        'plan', v_plan,
        'provider', 'manual',
        'status', 'active',
        'invoice_id', v_invoice.id,
        'invoice_number', v_invoice.number,
        'due_at', v_invoice.due_at,
        'current_period_end', v_existing_sub.current_period_end,
        'reused', true
      );
    end if;
  end if;

  -- Preserve the billing boundary during the bounded scheduler grace period.
  -- After a longer outage, start at now: never generate retroactive arrears.
  if v_existing_sub.provider = 'manual'
     and v_existing_sub.status = 'active'
     and v_existing_sub.plan = v_plan
     and v_existing_sub.current_period_end <= v_now
     and v_existing_sub.current_period_end >= v_now - interval '1 hour'
  then
    v_period_start := v_existing_sub.current_period_end;
    v_period_end := v_period_start + interval '1 month';
  end if;

  select jsonb_build_object(
    'legalName', ob.legal_name,
    'vatCountryCode', ob.vat_country_code,
    'vatNumber', ob.vat_number,
    'addressLine1', ob.address_line1,
    'addressLine2', ob.address_line2,
    'postalCode', ob.postal_code,
    'city', ob.city,
    'countryCode', ob.country_code,
    'billingEmail', ob.billing_email,
    'invoiceReference', ob.invoice_reference
  )
  into v_snapshot
  from public.organization_billing ob
  where ob.org_id = p_org_id;

  if v_snapshot is null then
    raise exception 'VALIDATION_ERROR: billing profile missing for org';
  end if;

  v_subtotal_cents := round(
    p_total_cents::numeric * 100 / (100 + v_vat_rate)
  )::integer;
  v_vat_cents := p_total_cents - v_subtotal_cents;
  v_number := private.next_invoice_number(v_now);
  v_reference := 'E-' || v_number;

  insert into public.invoices (
    org_id,
    number,
    status,
    issued_at,
    paid_at,
    due_at,
    payment_reference,
    period_start,
    period_end,
    currency,
    subtotal_cents,
    vat_cents,
    total_cents,
    vat_rate,
    billing_snapshot,
    provider,
    provider_invoice_id,
    pdf_path
  ) values (
    p_org_id,
    v_number,
    'issued',
    v_now,
    null,
    v_due_at,
    v_reference,
    v_period_start,
    v_period_end,
    v_currency,
    v_subtotal_cents,
    v_vat_cents,
    p_total_cents,
    v_vat_rate,
    jsonb_build_object(
      'billing', v_snapshot,
      'payment', jsonb_build_object(
        'beneficiary', 'Eventflow - Nicolas Manns',
        'iban', 'BE51732081025262',
        'termsDays', 14,
        'communication', v_reference
      ),
      'subscription', jsonb_build_object(
        'plan', v_plan,
        'promoCode', nullif(trim(coalesce(p_promo_code, '')), ''),
        'discountPercent', p_discount_percent
      )
    ),
    'manual',
    'manual-subscription-' || gen_random_uuid()::text,
    null
  )
  returning * into v_invoice;

  insert into public.subscriptions (
    org_id,
    provider,
    plan,
    status,
    current_period_start,
    current_period_end,
    promo_code,
    discount_percent,
    billing_price_value,
    billing_currency,
    created_at,
    updated_at
  ) values (
    p_org_id,
    'manual',
    v_plan,
    'active',
    v_period_start,
    v_period_end,
    nullif(trim(coalesce(p_promo_code, '')), ''),
    p_discount_percent,
    to_char(p_total_cents::numeric / 100, 'FM999999990.00'),
    v_currency,
    v_now,
    v_now
  )
  on conflict (org_id) do update
  set
    mollie_legacy_snapshot = case
      when subscriptions.provider = 'mollie'
       and subscriptions.mollie_subscription_id is not null
       and subscriptions.mollie_legacy_snapshot is null
      then jsonb_build_object(
        'customer_id', subscriptions.mollie_customer_id,
        'subscription_id', subscriptions.mollie_subscription_id,
        'status', subscriptions.status,
        'plan', subscriptions.plan,
        'current_period_end', subscriptions.current_period_end,
        'promo_code', subscriptions.promo_code,
        'discount_percent', subscriptions.discount_percent,
        'captured_at', v_now
      )
      else subscriptions.mollie_legacy_snapshot
    end,
    provider = 'manual',
    plan = excluded.plan,
    status = 'active',
    current_period_start = excluded.current_period_start,
    current_period_end = excluded.current_period_end,
    promo_code = excluded.promo_code,
    discount_percent = excluded.discount_percent,
    billing_price_value = excluded.billing_price_value,
    billing_currency = excluded.billing_currency,
    updated_at = v_now;

  update public.organizations
  set
    plan_started_at = case when plan is distinct from v_plan then v_now else plan_started_at end,
    plan = v_plan,
    plan_expires_at = v_period_end,
    updated_at = v_now
  where id = p_org_id;

  -- Same initial state as rpc_create_invoice_peppol, within this transaction.
  -- The public legacy helper remains service-JWT-only; cron has no JWT.
  insert into public.invoice_peppol (invoice_id, provider, status, attempt_count)
  values (v_invoice.id, 'billit', 'not_sent', 0)
  on conflict (invoice_id) do nothing;

  return jsonb_build_object(
    'ok', true,
    'org_id', p_org_id,
    'plan', v_plan,
    'provider', 'manual',
    'status', 'active',
    'invoice_id', v_invoice.id,
    'invoice_number', v_invoice.number,
    'due_at', v_invoice.due_at,
    'current_period_end', v_period_end,
    'reused', false
  );
end;
$$;

revoke all on function public.create_manual_subscription_invoice(
  uuid, text, integer, text, text, integer
) from public, anon, authenticated;
grant execute on function public.create_manual_subscription_invoice(
  uuid, text, integer, text, text, integer
) to service_role;

create or replace function public.renew_manual_subscriptions()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, private
as $$
declare
  v_role text := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(auth.role(), ''),
    current_user
  );
  v_org_id uuid;
  v_org public.organizations%rowtype;
  v_subscription public.subscriptions%rowtype;
  v_result jsonb;
  v_renewed integer := 0;
  v_failed integer := 0;
  v_errors jsonb := '[]'::jsonb;
begin
  if v_role not in ('service_role', 'postgres') then
    raise exception 'FORBIDDEN';
  end if;

  perform private.lock_invoice_numbering();

  for v_org_id in
    select s.org_id
    from public.subscriptions s
    where s.provider = 'manual'
      and s.status = 'active'
      and s.plan in ('starter', 'pro')
      and s.current_period_end <= now()
    order by s.current_period_end, s.org_id
  loop
    begin
      -- Same lock order as invoice creation. Re-read after locking so a stale
      -- cursor cannot revive a canceled subscription or restore an old plan.
      select * into v_org
      from public.organizations
      where id = v_org_id
      for update;

      if not found then
        continue;
      end if;

      select * into v_subscription
      from public.subscriptions
      where org_id = v_org_id
      for update;

      if not found
         or v_subscription.provider <> 'manual'
         or v_subscription.status <> 'active'
         or v_subscription.plan not in ('starter', 'pro')
         or v_subscription.current_period_end is null
         or v_subscription.current_period_end > now()
         or v_org.plan is distinct from v_subscription.plan
         or v_org.plan_expires_at is distinct from v_subscription.current_period_end
      then
        continue;
      end if;

      if trim(coalesce(v_subscription.billing_price_value, '')) !~ '^\d+(\.\d{1,2})?$' then
        raise exception 'INVALID_SUBSCRIPTION_PRICE';
      end if;

      v_result := public.create_manual_subscription_invoice(
        v_org_id,
        v_subscription.plan,
        round(v_subscription.billing_price_value::numeric * 100)::integer,
        coalesce(nullif(trim(v_subscription.billing_currency), ''), 'EUR'),
        v_subscription.promo_code,
        v_subscription.discount_percent
      );

      if coalesce((v_result->>'reused')::boolean, false) = false then
        v_renewed := v_renewed + 1;
      end if;
    exception when others then
      v_failed := v_failed + 1;
      v_errors := v_errors || jsonb_build_array(jsonb_build_object(
        'org_id', v_org_id,
        'error', left(sqlerrm, 500)
      ));
    end;
  end loop;

  return jsonb_build_object(
    'ok', v_failed = 0,
    'renewed', v_renewed,
    'failed', v_failed,
    'errors', v_errors
  );
end;
$$;

revoke all on function public.renew_manual_subscriptions()
  from public, anon, authenticated;
grant execute on function public.renew_manual_subscriptions() to service_role;


create or replace function public.rpc_create_invoice_from_mollie_payment(
  p_input jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'private', 'pg_temp'
as $function$
declare
  v_role text := coalesce(
    nullif(
      current_setting(
        'request.jwt.claim.role',
        true
      ),
      ''
    ),
    nullif(
      auth.role(),
      ''
    ),
    current_user
  );

  v_org_id uuid;
  v_payment_id text;
  v_subscription_id text;

  v_currency text;
  v_total_value text;

  v_paid_at timestamptz;
  v_period_start timestamptz;
  v_period_end timestamptz;

  /*
   * Le montant reçu depuis Mollie est TVAC.
   */
  v_total_cents integer;
  v_subtotal_cents integer;
  v_vat_cents integer;
  v_vat_rate numeric(6, 4) := 21.0000;

  v_number text;
  v_snapshot jsonb;
  v_raw jsonb;

  v_existing_id uuid;
  v_result jsonb;


begin
  /* ============================================================
   * 1) Edge-only guard
   * ============================================================ */

  if v_role is distinct from 'service_role' then
    raise exception 'FORBIDDEN';
  end if;


  /* ============================================================
   * 2) Parse input
   * ============================================================ */

  if p_input is null
     or jsonb_typeof(p_input) <> 'object'
  then
    raise exception
      'VALIDATION_ERROR: p_input must be an object';
  end if;

  v_org_id :=
    nullif(
      trim(
        p_input->>'org_id'
      ),
      ''
    )::uuid;

  if v_org_id is null then
    raise exception
      'VALIDATION_ERROR: org_id is required';
  end if;


  v_payment_id :=
    nullif(
      trim(
        p_input->>'mollie_payment_id'
      ),
      ''
    );

  if v_payment_id is null then
    raise exception
      'VALIDATION_ERROR: mollie_payment_id is required';
  end if;


  v_subscription_id :=
    nullif(
      trim(
        p_input->>'mollie_subscription_id'
      ),
      ''
    );


  v_currency :=
    upper(
      nullif(
        trim(
          p_input->>'currency'
        ),
        ''
      )
    );

  if v_currency is null then
    v_currency := 'EUR';
  end if;

  if v_currency !~ '^[A-Z]{3}$' then
    raise exception
      'VALIDATION_ERROR: currency invalid';
  end if;


  v_total_value :=
    nullif(
      trim(
        p_input->>'total_value'
      ),
      ''
    );

  if v_total_value is null then
    raise exception
      'VALIDATION_ERROR: total_value is required';
  end if;


  v_paid_at :=
    nullif(
      trim(
        p_input->>'paid_at'
      ),
      ''
    )::timestamptz;

  if v_paid_at is null then
    raise exception
      'VALIDATION_ERROR: paid_at is required';
  end if;


  v_period_start :=
    nullif(
      trim(
        p_input->>'period_start'
      ),
      ''
    )::timestamptz;

  v_period_end :=
    nullif(
      trim(
        p_input->>'period_end'
      ),
      ''
    )::timestamptz;


  v_raw :=
    coalesce(
      p_input->'raw',
      '{}'::jsonb
    );


  /* ============================================================
   * 3) Basic validations
   * ============================================================ */

  if length(v_payment_id) > 80 then
    raise exception
      'VALIDATION_ERROR: mollie_payment_id too long';
  end if;

  if v_subscription_id is not null
     and length(v_subscription_id) > 80
  then
    raise exception
      'VALIDATION_ERROR: mollie_subscription_id too long';
  end if;

  if v_period_start is not null
     and v_period_end is not null
     and v_period_end < v_period_start
  then
    raise exception
      'VALIDATION_ERROR: period_end must be after period_start';
  end if;


  /*
   * Parse "15.99" safely into cents.
   * Ce montant est le TVAC réellement payé chez Mollie,
   * réduction éventuelle déjà comprise.
   */
  begin
    v_total_cents :=
      round(
        v_total_value::numeric
        * 100
      )::integer;
  exception
    when others then
      raise exception
        'VALIDATION_ERROR: total_value must be numeric string like "15.99"';
  end;

  if v_total_cents < 0 then
    raise exception
      'VALIDATION_ERROR: total_cents cannot be negative';
  end if;


  /*
   * Extraction de la TVA belge de 21 % depuis le TVAC.
   *
   * Exemple :
   *   15,99 € TVAC
   *   -> 13,21 € HTVA
   *   ->  2,78 € TVA
   *
   * vat_cents est calculé par différence afin de garantir :
   *
   * subtotal_cents + vat_cents = total_cents
   */
  v_subtotal_cents :=
    round(
      v_total_cents::numeric
      * 100
      / (
        100
        + v_vat_rate
      )
    )::integer;

  v_vat_cents :=
    v_total_cents
    - v_subtotal_cents;


  /* ============================================================
   * 4) Ensure org exists
   * ============================================================ */

  -- Serialize the duplicate-payment check and allocation with all producers.
  perform private.lock_invoice_numbering();

  perform 1
  from public.organizations o
  where o.id = v_org_id;

  if not found then
    raise exception 'NOT_FOUND';
  end if;


  /* ============================================================
   * 5) Build billing snapshot
   * ============================================================ */

  select jsonb_build_object(
    'legalName',
      ob.legal_name,

    'vatCountryCode',
      ob.vat_country_code,

    'vatNumber',
      ob.vat_number,

    'addressLine1',
      ob.address_line1,

    'addressLine2',
      ob.address_line2,

    'postalCode',
      ob.postal_code,

    'city',
      ob.city,

    'countryCode',
      ob.country_code,

    'billingEmail',
      ob.billing_email,

    'invoiceReference',
      ob.invoice_reference
  )
  into v_snapshot
  from public.organization_billing ob
  where ob.org_id = v_org_id;

  if v_snapshot is null then
    raise exception
      'VALIDATION_ERROR: billing profile missing for org';
  end if;


  /* ============================================================
   * 6) Idempotence
   *
   * Une facture déjà existante n'est pas recalculée.
   * Les anciennes factures à TVA 0 restent donc inchangées.
   * ============================================================ */

  select i.id
  into v_existing_id
  from public.invoices i
  where i.mollie_payment_id = v_payment_id
  limit 1;

  if v_existing_id is not null then
    select jsonb_build_object(
      'id',
        i.id,

      'orgId',
        i.org_id,

      'number',
        i.number,

      'status',
        i.status,

      'issuedAt',
        i.issued_at,

      'paidAt',
        i.paid_at,

      'periodStart',
        i.period_start,

      'periodEnd',
        i.period_end,

      'currency',
        i.currency,

      'subtotalCents',
        i.subtotal_cents,

      'vatCents',
        i.vat_cents,

      'totalCents',
        i.total_cents,

      'vatRate',
        i.vat_rate,

      'provider',
        i.provider,

      'molliePaymentId',
        i.mollie_payment_id,

      'mollieSubscriptionId',
        i.mollie_subscription_id,

      'billingSnapshot',
        i.billing_snapshot,

      'createdAt',
        i.created_at,

      'updatedAt',
        i.updated_at
    )
    into v_result
    from public.invoices i
    where i.id = v_existing_id;


    perform public.rpc_create_invoice_peppol(
      jsonb_build_object(
        'invoice_id',
        v_result->>'id'
      )
    );

    return v_result;
  end if;


  /* ============================================================
   * 7) Generate invoice number
   * ============================================================ */

  -- Match the year to the existing issued_at contract. Test-mode payment
  -- records use a visibly separate series without changing historic numbers.
  v_number := private.next_invoice_number(
    v_paid_at,
    lower(trim(coalesce(v_raw->>'mode', ''))) = 'test'
  );


  /* ============================================================
   * 8) Insert invoice
   * ============================================================ */

  insert into public.invoices (
    org_id,
    number,
    status,
    issued_at,
    paid_at,
    period_start,
    period_end,
    currency,
    subtotal_cents,
    vat_cents,
    total_cents,
    vat_rate,
    billing_snapshot,
    provider,
    mollie_payment_id,
    mollie_subscription_id,
    pdf_path
  )
  values (
    v_org_id,
    v_number,
    'paid'::public.invoice_status,
    v_paid_at,
    v_paid_at,
    v_period_start,
    v_period_end,
    v_currency,
    v_subtotal_cents,
    v_vat_cents,
    v_total_cents,
    v_vat_rate,
    jsonb_build_object(
      'billing',
        v_snapshot,

      'rawPayment',
        v_raw
    ),
    'mollie',
    v_payment_id,
    v_subscription_id,
    null
  )
  on conflict (
    mollie_payment_id
  )
  do update set
    /*
     * On conserve le numéro déjà attribué.
     */
    org_id =
      excluded.org_id,

    status =
      excluded.status,

    issued_at =
      excluded.issued_at,

    paid_at =
      excluded.paid_at,

    period_start =
      excluded.period_start,

    period_end =
      excluded.period_end,

    currency =
      excluded.currency,

    subtotal_cents =
      excluded.subtotal_cents,

    vat_cents =
      excluded.vat_cents,

    total_cents =
      excluded.total_cents,

    vat_rate =
      excluded.vat_rate,

    billing_snapshot =
      excluded.billing_snapshot,

    provider =
      excluded.provider,

    mollie_subscription_id =
      excluded.mollie_subscription_id,

    pdf_path =
      excluded.pdf_path,

    updated_at =
      now()

  returning jsonb_build_object(
    'id',
      id,

    'orgId',
      org_id,

    'number',
      number,

    'status',
      status,

    'issuedAt',
      issued_at,

    'paidAt',
      paid_at,

    'periodStart',
      period_start,

    'periodEnd',
      period_end,

    'currency',
      currency,

    'subtotalCents',
      subtotal_cents,

    'vatCents',
      vat_cents,

    'totalCents',
      total_cents,

    'vatRate',
      vat_rate,

    'provider',
      provider,

    'molliePaymentId',
      mollie_payment_id,

    'mollieSubscriptionId',
      mollie_subscription_id,

    'billingSnapshot',
      billing_snapshot,

    'createdAt',
      created_at,

    'updatedAt',
      updated_at
  )
  into v_result;


  /*
   * Protection supplémentaire contre une éventuelle course
   * entre le contrôle d'idempotence et l'insert.
   */
  if v_result is null then
    select jsonb_build_object(
      'id',
        i.id,

      'orgId',
        i.org_id,

      'number',
        i.number,

      'status',
        i.status,

      'issuedAt',
        i.issued_at,

      'paidAt',
        i.paid_at,

      'periodStart',
        i.period_start,

      'periodEnd',
        i.period_end,

      'currency',
        i.currency,

      'subtotalCents',
        i.subtotal_cents,

      'vatCents',
        i.vat_cents,

      'totalCents',
        i.total_cents,

      'vatRate',
        i.vat_rate,

      'provider',
        i.provider,

      'molliePaymentId',
        i.mollie_payment_id,

      'mollieSubscriptionId',
        i.mollie_subscription_id,

      'billingSnapshot',
        i.billing_snapshot,

      'createdAt',
        i.created_at,

      'updatedAt',
        i.updated_at
    )
    into v_result
    from public.invoices i
    where i.mollie_payment_id = v_payment_id
    limit 1;
  end if;


  if v_result is null then
    raise exception
      'INTERNAL_ERROR: invoice was not created';
  end if;


  /* ============================================================
   * 9) Ensure Peppol tracking row
   * ============================================================ */

  perform public.rpc_create_invoice_peppol(
    jsonb_build_object(
      'invoice_id',
      v_result->>'id'
    )
  );


  return v_result;
end;
$function$;

commit;
