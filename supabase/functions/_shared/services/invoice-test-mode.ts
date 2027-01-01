// The TEST series is assigned server-side by the annual allocator. Never export
// it as accounting or transmit it to Peppol, even if its snapshot is malformed.
export function isTestInvoiceSeries(number: unknown): boolean {
  return typeof number === "string" && /^\d{4}-TEST-\d{6}$/.test(number);
}

export function hasVerifiedTestPayment(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== "object" || !("rawPayment" in snapshot)) return false;
  const payment = snapshot.rawPayment;
  return !!payment && typeof payment === "object" && "mode" in payment && payment.mode === "test";
}
