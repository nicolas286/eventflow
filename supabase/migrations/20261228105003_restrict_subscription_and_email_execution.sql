-- Production only. Preserve the browser RPCs and the SECURITY DEFINER wrappers.
BEGIN;
REVOKE EXECUTE ON FUNCTION
  public.admin_grant_subscription(uuid,text,integer,timestamptz),
  public.check_in_ticket_internal(uuid,uuid),
  public.claim_order_confirmation_email(uuid),
  public.log_email_once(uuid,text),
  public.mark_order_confirmation_email_error(uuid,text),
  public.mark_order_confirmation_email_sent(uuid),
  public.rpc_create_invoice_peppol(jsonb),
  public.rpc_update_invoice_peppol_status(jsonb)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.admin_grant_subscription(uuid,text,integer,timestamptz),
  public.check_in_ticket_internal(uuid,uuid),
  public.claim_order_confirmation_email(uuid),
  public.log_email_once(uuid,text),
  public.mark_order_confirmation_email_error(uuid,text),
  public.mark_order_confirmation_email_sent(uuid),
  public.rpc_create_invoice_peppol(jsonb),
  public.rpc_update_invoice_peppol_status(jsonb)
TO service_role;
DO $test$
DECLARE
  target regprocedure;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'public.admin_grant_subscription(uuid,text,integer,timestamptz)'::regprocedure,
    'public.check_in_ticket_internal(uuid,uuid)'::regprocedure,
    'public.claim_order_confirmation_email(uuid)'::regprocedure,
    'public.log_email_once(uuid,text)'::regprocedure,
    'public.mark_order_confirmation_email_error(uuid,text)'::regprocedure,
    'public.mark_order_confirmation_email_sent(uuid)'::regprocedure,
    'public.rpc_create_invoice_peppol(jsonb)'::regprocedure,
    'public.rpc_update_invoice_peppol_status(jsonb)'::regprocedure
  ] LOOP
    IF has_function_privilege('anon', target, 'EXECUTE')
       OR has_function_privilege('authenticated', target, 'EXECUTE')
       OR NOT has_function_privilege('service_role', target, 'EXECUTE')
       OR EXISTS (
         SELECT FROM pg_proc p,
           LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
         WHERE p.oid = target AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
       ) THEN
      RAISE EXCEPTION 'Unexpected EXECUTE privileges on %', target;
    END IF;
  END LOOP;
END
$test$;
COMMIT;
