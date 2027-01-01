import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { createClient } from "@supabase/supabase-js";
import { decodePDFRawStream, PDFArray, PDFDocument, PDFRawStream } from "pdf-lib";
import { buildPdfBytes } from "../_shared/services/invoice-pdf/index.ts";
import { buildUblInvoice, CREDIT_VAT_NOTICE } from "../_shared/services/billit/index.ts";
import {
  buildCorrectionDocuments,
  parseBillitCreditReceipt,
  processInvoiceNumberingCorrection,
} from "../workers/invoice-numbering-correction.ts";

const seller = {
  name: "Synthetic Seller", vat: "BE0123456749", country: "BE", endpointId: "0123456749",
  street: "Fixture 1", city: "Brussels", postalCode: "1000",
};
const buyerDigits = "01234568" + String(97 - Number("01234568") % 97).padStart(2, "0");
const fixtureClaim = {
  expected: { number: "2031-000123", subtotal_cents: 10000, vat_cents: 2100, total_cents: 12100 },
  token: "a6100000-0000-4000-8000-000000000004",
  credit_number: "NC-2032-000042",
  issued_at: "2032-02-13T10:00:00Z",
  invoice: {
    id: "a6100000-0000-4000-8000-000000000003",
    number: "2031-000123", currency: "EUR", subtotal_cents: 10000, vat_cents: 2100, total_cents: 12100,
    vat_rate: 21, issued_at: "2031-11-18T13:42:00Z", period_start: "2031-11-18T13:42:00Z",
    period_end: "2031-12-18T13:42:00Z", pdf_path: "fixture/original.pdf",
    billing_snapshot: { billing: {
      legalName: "Synthetic Buyer", vatCountryCode: "BE", vatNumber: buyerDigits,
      countryCode: "BE", addressLine1: "Example 1", postalCode: "1000", city: "Brussels",
    } },
  },
};
async function originalPdf() {
  const doc = await PDFDocument.create();
  doc.addPage();
  return await doc.save();
}

Deno.test("credit note UBL 381 preserves amount, period and original reference; creates separate PDF copies", async () => {
  const original = await originalPdf();
  const result = await buildCorrectionDocuments(fixtureClaim, seller, original);
  assertStringIncludes(result.xml, "<CreditNote");
  assertStringIncludes(result.xml, "<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>");
  assertStringIncludes(result.xml, "<cbc:ID>NC-2032-000042</cbc:ID>");
  assertStringIncludes(result.xml, "<cbc:IssueDate>2032-02-13</cbc:IssueDate>");
  assertStringIncludes(result.xml, "<cbc:ID>2031-000123</cbc:ID>");
  assertStringIncludes(result.xml, "<cbc:StartDate>2031-11-18</cbc:StartDate>");
  assertStringIncludes(result.xml, "<cbc:EndDate>2031-12-18</cbc:EndDate>");
  assertStringIncludes(result.xml, '<cbc:TaxAmount currencyID="EUR">21.00</cbc:TaxAmount>');
  assertStringIncludes(result.xml, '<cbc:PayableAmount currencyID="EUR">121.00</cbc:PayableAmount>');
  assertStringIncludes(result.xml, '<cbc:LineExtensionAmount currencyID="EUR">100.00</cbc:LineExtensionAmount>');
  assertStringIncludes(result.xml, CREDIT_VAT_NOTICE.replace("'", "&apos;"));
  assertStringIncludes(result.xml, '<cbc:CreditedQuantity unitCode="C62">1</cbc:CreditedQuantity>');
  assert(!result.xml.includes("<cac:PaymentMeans>"));
  assert(!result.xml.includes("<cbc:DueDate>"));
  assertEquals((await PDFDocument.load(original)).getPageCount(), 1);
  assertEquals((await PDFDocument.load(result.pdf)).getPageCount(), 1);
  assertEquals((await PDFDocument.load(result.cancelledCopy)).getPageCount(), 2);
});

Deno.test("invalid credit amount or non-original number is rejected before document generation", async () => {
  const original = await originalPdf();
  await assertRejects(() => buildCorrectionDocuments({ ...fixtureClaim, invoice: { ...fixtureClaim.invoice, total_cents: 12101 } }, seller, original));
  await assertRejects(() => buildCorrectionDocuments({ ...fixtureClaim, invoice: { ...fixtureClaim.invoice, number: "2031-000124" } }, seller, original));
});

Deno.test("replacement invoice UBL references original and credit, preserving Brussels issue date and original period", () => {
  const inv = {
    ...fixtureClaim.invoice, number: "2032-000043", issued_at: "2032-02-13T23:00:00Z", due_at: "2032-02-27T23:00:00Z",
    billing_snapshot: { ...fixtureClaim.invoice.billing_snapshot, correction: {
      originalNumber: "2031-000123", originalIssuedAt: "2031-11-18T13:42:00Z", creditNumber: "NC-2032-000042",
    } },
  };
  const xml = buildUblInvoice(inv, seller, buyerDigits);
  assertStringIncludes(xml, "<Invoice");
  assertStringIncludes(xml, "<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>");
  assertStringIncludes(xml, "<cbc:IssueDate>2032-02-14</cbc:IssueDate>");
  assertStringIncludes(xml, "<cbc:DueDate>2032-02-28</cbc:DueDate>");
  assertStringIncludes(xml, "<cbc:ID>2031-000123</cbc:ID>");
  assertStringIncludes(xml, "NC-2032-000042");
  assertStringIncludes(xml, "<cbc:StartDate>2031-11-18</cbc:StartDate>");
});
Deno.test("Billit success requires actual HTTP 200 and InboxItemID, not generic id or other 2xx", () => {
  assertEquals(parseBillitCreditReceipt(200, { InboxItemID: 42 }), "42");
  assertEquals(parseBillitCreditReceipt(200, { InboxItemID: "ref" }), "ref");
  assertEquals(parseBillitCreditReceipt(200, { id: "wrong" }), null);
  assertEquals(parseBillitCreditReceipt(201, { InboxItemID: 42 }), null);
  assertEquals(parseBillitCreditReceipt(503, null), null);
});

const logger = { requestId: "fixture", info() {}, warn() {}, error() {} };
async function workerFixture(mode: "missing_id" | "success" | "timeout" | "staging") {
  const original = await originalPdf();
  const env = {
    APP_ENV: mode === "staging" ? "staging" : "production",
    SUPABASE_URL: mode === "staging" ? "https://fixture.supabase.co" : "https://dixirvllhfkvqoahhfqh.supabase.co",
    BILLIT_BASE_URL: "https://api.billit.be", BILLIT_API_KEY: "fixture", BILLIT_PARTY_ID: "fixture",
    BILLIT_SELLER_NAME: seller.name, BILLIT_SELLER_VAT: seller.vat, BILLIT_SELLER_COUNTRY: seller.country,
    BILLIT_SELLER_ENDPOINT_ID: seller.endpointId, BILLIT_SELLER_STREET: seller.street,
    BILLIT_SELLER_CITY: seller.city, BILLIT_SELLER_POSTAL_CODE: seller.postalCode,
  };
  const previous = new Map(Object.keys(env).map((key) => [key, Deno.env.get(key)]));
  const oldFetch = globalThis.fetch;
  let state = "queued";
  let attempts = 0;
  let completed = 0;
  let failures = 0;
  let claims = 0;
  const archived: string[] = [];
  try {
    for (const [k,v] of Object.entries(env)) Deno.env.set(k,v);
    globalThis.fetch = (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "api.billit.be") {
        assertEquals(url.pathname, "/v1/peppol/sendxml");
        const body = JSON.parse(String(init?.body));
        assertStringIncludes(body.XML, "<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>");
        attempts++;
        if (mode === "timeout") return Promise.reject(new Error("timeout"));
        return Promise.resolve(Response.json(mode === "success" ? { InboxItemID: "credit-ref" } : {}));
      }
      const path = url.pathname;
      if (path.endsWith("/claim_invoice_numbering_correction")) {
        claims++;
        if (state !== "queued") return Promise.resolve(Response.json(null));
        state = "sending";
        return Promise.resolve(Response.json(fixtureClaim));
      }
      if (path.endsWith("/fail_invoice_numbering_correction")) {
        failures++;
        state = "review";
        assertEquals(JSON.parse(String(init?.body)).p_error_code, "DELIVERY_UNKNOWN");
        return Promise.resolve(Response.json(true));
      }
      if (path.endsWith("/complete_invoice_numbering_credit")) {
        completed++;
        const body = JSON.parse(String(init?.body));
        assertEquals(body.p_provider_receipt, "credit-ref");
        assert(/^[a-f0-9]{64}$/.test(body.p_payload_sha256));
        state = "sent";
        return Promise.resolve(Response.json(true));
      }
      if (path.endsWith("/replace_credited_invoice")) {
        return Promise.resolve(Response.json(null));
      }
      if (path.startsWith("/storage/v1/object/") && init?.method === "GET") {
        return Promise.resolve(new Response(original as Uint8Array<ArrayBuffer>, { headers: { "Content-Type": "application/pdf" } }));
      }
      if (path.startsWith("/storage/v1/object/")) {
        archived.push(path);
        assert(!path.endsWith("fixture/original.pdf"));
        return Promise.resolve(Response.json({ Key: path }));
      }
      throw new Error("Unmocked fixture request: " + path);
    };
    const admin = createClient(env.SUPABASE_URL, "fixture-service");
    await processInvoiceNumberingCorrection(admin, logger);
    await processInvoiceNumberingCorrection(admin, logger);
    assertEquals(attempts, mode === "staging" ? 0 : 1);
    assertEquals(claims, mode === "staging" ? 0 : 2);
    assertEquals(completed, mode === "success" ? 1 : 0);
    assertEquals(failures, mode === "missing_id" || mode === "timeout" ? 1 : 0);
    assertEquals(state, mode === "staging" ? "queued" : mode === "success" ? "sent" : "review");
    if (mode !== "staging") assert(archived.some((path) => path.endsWith("credit.xml")));
  } finally {
    globalThis.fetch = oldFetch;
    for (const [k,v] of previous) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k,v);
  }
}
Deno.test("credit worker sends only once on 200, even after next cron", () => workerFixture("success"));
Deno.test("credit worker missing provider id remains review and never retries", () => workerFixture("missing_id"));
Deno.test("credit worker timeout remains review and never retries", () => workerFixture("timeout"));
Deno.test("staging never claims or sends credit note", () => workerFixture("staging"));


Deno.test("new test invoice series keeps client PDF but skips accounting storage and Peppol", async () => {
  const { generateInvoicePdf } = await import("../_shared/services/invoice-pdf/index.ts");
  const { sendInvoiceToBillit } = await import("../_shared/services/billit/index.ts");
  const oldFetch = globalThis.fetch;
  const previous = new Map(["APP_ENV", "SUPABASE_URL"].map((key) => [key, Deno.env.get(key)]));
  const uploads: string[] = [];
  let completion: Record<string, unknown> | null = null;
  let external = 0;
  try {
    Deno.env.set("APP_ENV","production");
    Deno.env.set("SUPABASE_URL","https://dixirvllhfkvqoahhfqh.supabase.co");
    globalThis.fetch = (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (url.hostname !== "dixirvllhfkvqoahhfqh.supabase.co") {
        external++;
        throw new Error("No external requests allowed");
      }
      if (path.endsWith("/invoices")) return Promise.resolve(Response.json({
        ...fixtureClaim.invoice,
        org_id: "a6100000-0000-4000-8000-000000000002",
        number: "2032-TEST-000043", pdf_path: null, paid_at: fixtureClaim.invoice.issued_at,
        billing_snapshot: { ...fixtureClaim.invoice.billing_snapshot, rawPayment: { mode: "test" } },
      }));
      if (path.endsWith("/rpc_set_invoice_pdf_path")) return Promise.resolve(Response.json(true));
      if (path.endsWith("/claim_invoice_billit_delivery")) return Promise.resolve(Response.json({ claimed: true, claimToken: fixtureClaim.token }));
      if (path.endsWith("/complete_invoice_billit_delivery")) {
        completion = JSON.parse(String(init?.body));
        return Promise.resolve(Response.json(true));
      }
      if (path.startsWith("/storage/v1/object/")) {
        uploads.push(path);
        return Promise.resolve(Response.json({ Key: path }));
      }
      throw new Error("Unmocked fixture request: " + path);
    };
    const admin = createClient("https://dixirvllhfkvqoahhfqh.supabase.co","fixture-service");
    const pdf = await generateInvoicePdf(admin, fixtureClaim.invoice.id);
    assertEquals(pdf.error,null);
    assertEquals(uploads.length,1);
    assert(uploads[0].endsWith("/2032/2032-TEST-000043.pdf"));
    assert(!uploads[0].includes("/accounting/"));
    const billit = await sendInvoiceToBillit(admin,fixtureClaim.invoice.id);
    assertEquals(billit.data.reason,"test_invoice");
    assertEquals(completion, {
      p_invoice_id: fixtureClaim.invoice.id, p_claim_token: fixtureClaim.token,
      p_status: "skipped", p_provider_message_id: null, p_error_code: "BILLIT_TEST_INVOICE",
    });
    assertEquals(external,0);
  } finally {
    globalThis.fetch = oldFetch;
    for (const [k,v] of previous) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k,v);
  }
});


Deno.test("replacement PDF actually renders original and credit references", async () => {
  const pdf = await PDFDocument.load(await buildPdfBytes({
    ...fixtureClaim.invoice, org_id: "a6100000-0000-4000-8000-000000000002",
    number: "2032-000043", issued_at: "2032-02-13T23:00:00Z", due_at: "2032-02-27T23:00:00Z",
    paid_at: null, payment_reference: "E-2032-000043", pdf_path: null,
    billing_snapshot: { ...fixtureClaim.invoice.billing_snapshot, correction: { originalNumber: "2031-000123", creditNumber: "NC-2032-000042" } },
  }));
  const contents = pdf.getPage(0).node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((entry) => pdf.context.lookup(entry)) : [contents];
  const text = streams.map((stream) => stream instanceof PDFRawStream ? new TextDecoder().decode(decodePDFRawStream(stream).decode()) : "").join("");
  const hex = (s: string) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2,"0")).join("").toUpperCase();
  assert(text.toUpperCase().includes(hex("Remplace la facture 2031-000123")));
  assert(text.toUpperCase().includes(hex("NC-2032-000042")));
});
