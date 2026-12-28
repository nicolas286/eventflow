-- Emergency only. Restores the explicit browser grants observed on 2026-12-28.
-- This reopens access to privileged operations. Never run as a forward migration.
BEGIN;
GRANT EXECUTE ON FUNCTION
  public.admin_grant_subscription(uuid,text,integer,timestamptz),
  public.check_in_ticket_internal(uuid,uuid),
  public.claim_order_confirmation_email(uuid),
  public.log_email_once(uuid,text),
  public.mark_order_confirmation_email_error(uuid,text),
  public.mark_order_confirmation_email_sent(uuid),
  public.rpc_create_invoice_peppol(jsonb),
  public.rpc_update_invoice_peppol_status(jsonb)
TO anon, authenticated;
COMMIT;
