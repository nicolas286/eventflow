import { PDFDocument, StandardFonts } from "pdf-lib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { EdgeLogger } from "../_shared/modules/logger/types.ts";
import { assertBillitEnabled, isRestrictedEnvironment } from "../_shared/environment-safety.ts";
import {
  belgianEndpoint,
  brusselsDate,
  buildUblInvoice,
  buyerPeppolIdentity,
  CREDIT_VAT_NOTICE,
  type SellerConfig,
} from "../_shared/services/billit/index.ts";

const BUCKET = "invoices";

const Claim = z.object({
  token: z.uuid(),
  credit_number: z.string().regex(/^NC-[0-9]{4}-[0-9]{6}$/),
  expected: z.object({ number: z.string(), subtotal_cents: z.number(), vat_cents: z.number(), total_cents: z.number() }),
  issued_at: z.string(),
  invoice: z.object({
    id: z.uuid(),
    number: z.string().regex(/^[0-9]{4}-[0-9]{6}$/),
    currency: z.literal("EUR"),
    subtotal_cents: z.number().int().positive(),
    vat_cents: z.number().int().nonnegative(),
    total_cents: z.number().int().positive(),
    vat_rate: z.union([z.number(), z.string()]).refine((value) => Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 100),
    issued_at: z.string(),
    period_start: z.string(),
    period_end: z.string(),
    billing_snapshot: z.object({
      billing: z.record(z.string(), z.unknown()),
    }).passthrough(),
    pdf_path: z.string().min(1),
  }),
});
type CorrectionClaim = z.infer<typeof Claim>;

function configString(key: string) {
  const value = Deno.env.get(key)?.trim();
  if (!value) throw new Error("BILLIT_CONFIG_MISSING");
  return value;
}

function productionBillitConfig() {
  assertBillitEnabled();
  const base = (Deno.env.get("BILLIT_BASE_URL") ?? "https://api.billit.be").replace(/\/+$/, "");
  if (base !== "https://api.billit.be") throw new Error("BILLIT_ENDPOINT_MISMATCH");
  const seller: SellerConfig = {
    name: configString("BILLIT_SELLER_NAME"),
    vat: configString("BILLIT_SELLER_VAT"),
    country: Deno.env.get("BILLIT_SELLER_COUNTRY")?.trim() || "BE",
    endpointId: belgianEndpoint(configString("BILLIT_SELLER_ENDPOINT_ID")),
    street: configString("BILLIT_SELLER_STREET"),
    city: configString("BILLIT_SELLER_CITY"),
    postalCode: configString("BILLIT_SELLER_POSTAL_CODE"),
  };
  if (!seller.endpointId || seller.country !== "BE") throw new Error("BILLIT_SELLER_INVALID");
  return { seller, apiKey: configString("BILLIT_API_KEY"), partyId: configString("BILLIT_PARTY_ID"), base };
}

async function documentPage(
  doc: PDFDocument,
  title: string,
  lines: string[],
) {
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([595.28, 841.89]);
  page.drawText(title, { x: 48, y: 765, font: bold, size: 23 });
  let y = 725;
  for (const line of lines) {
    // All values here are plain, single-line document data.
    const normalized = line.replace(/[\r\n\t]+/g, " ");
    const words = normalized.split(" ");
    let current = "";
    for (const word of words) {
      const proposed = current ? current + " " + word : word;
      if (font.widthOfTextAtSize(proposed, 11) > 499 && current) {
        page.drawText(current, { x: 48, y, font, size: 11 });
        y -= 18;
        current = word;
      } else {
        current = proposed;
      }
    }
    if (y < 55 || font.widthOfTextAtSize(current, 11) > 499) throw new Error("CREDIT_PDF_LAYOUT");
    if (current) page.drawText(current, { x: 48, y, font, size: 11 });
    y -= 20;
  }
}

export async function buildCorrectionDocuments(
  rawClaim: unknown,
  seller: SellerConfig,
  originalPdf: Uint8Array,
) {
  const claim = Claim.parse(rawClaim);
  const invoice = claim.invoice;
  if (invoice.number !== claim.expected.number || invoice.subtotal_cents !== claim.expected.subtotal_cents ||
      invoice.vat_cents !== claim.expected.vat_cents || invoice.total_cents !== claim.expected.total_cents ||
      invoice.total_cents !== invoice.subtotal_cents+invoice.vat_cents) throw new Error("CREDIT_SCOPE_MISMATCH");
  const amount = (cents: number) => (cents/100).toFixed(2).replace(".", ",") + " EUR";
  const billing = invoice.billing_snapshot.billing;
  const buyer = buyerPeppolIdentity(billing);
  if (!buyer.endpoint) throw new Error("BILLIT_BUYER_INVALID");
  if (brusselsDate(claim.issued_at).slice(0, 4) !== claim.credit_number.slice(3, 7)) throw new Error("CREDIT_YEAR_MISMATCH");

  const xml = buildUblInvoice({
    ...invoice,
    number: claim.credit_number,
    issued_at: claim.issued_at,
  }, seller, buyer.endpoint, { originalNumber: invoice.number, originalIssuedAt: invoice.issued_at });

  const date = brusselsDate(claim.issued_at);
  const originalDate = brusselsDate(invoice.issued_at);
  const credit = await PDFDocument.create();
  await documentPage(credit, "NOTE DE CRÉDIT", [
    `N° ${claim.credit_number} - Émise le ${date}`,
    `Annulation intégrale de la facture ${invoice.number} (émise le ${originalDate}).`,
    "Motif : erreur de numérotation.",
    "",
    "Émetteur",
    seller.name, seller.street, `${seller.postalCode} ${seller.city}, ${seller.country}`, `TVA : ${seller.vat}`,
    "",
    "Client",
    String(billing.legalName), String(billing.addressLine1 ?? ""),
    String(billing.addressLine2 ?? ""), `${billing.postalCode ?? ""} ${billing.city ?? ""}, ${billing.countryCode ?? ""}`,
    `TVA : BE${buyer.endpoint}`,
    "",
    "Abonnement Eventflow",
    `Période : ${brusselsDate(invoice.period_start)} au ${brusselsDate(invoice.period_end)}`,
    `Montant crédité HTVA : ${amount(invoice.subtotal_cents)}`,
    `TVA ${invoice.vat_rate} % : ${amount(invoice.vat_cents)}`,
    `Montant total crédité TVAC : ${amount(invoice.total_cents)}`,
    "Facture impayée : cette note annule la créance, aucun remboursement prévu.",
    CREDIT_VAT_NOTICE,
  ]);
  const cancelled = await PDFDocument.create();
  await documentPage(cancelled, "FACTURE ANNULÉE - COPIE", [
    `Facture originale ${invoice.number} (émise le ${originalDate}).`,
    `Annulée intégralement par la note de crédit ${claim.credit_number} du ${date}.`,
    "Motif : erreur de numérotation.",
    `Montant annulé : ${amount(invoice.total_cents)} TVAC.`,
    "Ne pas payer la facture originale. Le document original est conservé sans modification.",
    "Les pages de la facture d'origine suivent.",
  ]);
  const original = await PDFDocument.load(originalPdf);
  const pages = await cancelled.copyPages(original, original.getPageIndices());
  for (const page of pages) cancelled.addPage(page);
  return { xml, pdf: await credit.save(), cancelledCopy: await cancelled.save() };
}

export function parseBillitCreditReceipt(status: number, body: unknown): string | null {
  if (status !== 200 || typeof body !== "object" || !body) return null;
  const receipt = (body as Record<string, unknown>).InboxItemID;
  if (typeof receipt !== "string" && typeof receipt !== "number") return null;
  const normalized = String(receipt).trim();
  return normalized.length > 0 && normalized.length <= 200 ? normalized : null;
}

async function uploadPrivate(admin: SupabaseClient, path: string, value: Uint8Array, contentType: string) {
  // upsert:false: never overwrite evidence or permit an automatic repeat of a send.
  const { error } = await admin.storage.from(BUCKET).upload(path, value, { contentType, upsert: false });
  if (error) throw new Error("CREDIT_ARCHIVE_FAILED");
}

export async function processInvoiceNumberingCorrection(admin: SupabaseClient, logger: EdgeLogger) {
  if (isRestrictedEnvironment()) return; // staging never sends Peppol documents
  const { data: raw, error } = await admin.rpc("claim_invoice_numbering_correction");
  if (error) throw new Error("CREDIT_CLAIM_FAILED");
  if (raw) {
    const claim = Claim.parse(raw);
    const root = `corrections/${claim.credit_number.slice(3,7)}/${claim.credit_number}`;
    let providerAttempted = false;
    let providerConfirmed = false;
    try {
      const config = productionBillitConfig();
      const { data: original, error: downloadError } = await admin.storage.from(BUCKET)
        .download(claim.invoice.pdf_path);
      if (downloadError || !original) throw new Error("ORIGINAL_PDF_UNAVAILABLE");
      const documents = await buildCorrectionDocuments(claim, config.seller, new Uint8Array(await original.arrayBuffer()));
      const xmlBytes = new TextEncoder().encode(documents.xml);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", xmlBytes));
      const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
      await uploadPrivate(admin, root + "/credit.xml", xmlBytes, "application/xml");
      await uploadPrivate(admin, root + "/credit.pdf", documents.pdf, "application/pdf");
      // This pending artifact is private and is never substituted for the original.
      await uploadPrivate(admin, root + "/cancelled-copy.pdf", documents.cancelledCopy, "application/pdf");

      providerAttempted = true;
      const response = await fetch(config.base + "/v1/peppol/sendxml", {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json", Accept: "application/json", ApiKey: config.apiKey, PartyID: config.partyId },
        body: JSON.stringify({ XML: documents.xml }),
      });
      const body: unknown = await response.json().catch(() => null);
      const receipt = parseBillitCreditReceipt(response.status, body);
      if (!receipt) {
        const code = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429
          ? "PROVIDER_REJECTED" : "DELIVERY_UNKNOWN";
        const failure = await admin.rpc("fail_invoice_numbering_correction", { p_token: claim.token, p_error_code: code });
        if (failure.error) throw new Error("CREDIT_FAILURE_RECORD_FAILED");
        logger.warn("invoice_numbering_credit_review_required", { code, httpStatus: response.status });
        return;
      }
      providerConfirmed = true;
      // Preserve provider receipt independently of the DB response. Never send twice to recover it.
      try {
        await uploadPrivate(admin, root + "/receipt.json", new TextEncoder().encode(JSON.stringify({
          httpStatus: 200, InboxItemID: receipt, sha256, submittedAt: new Date().toISOString(),
        })), "application/json");
      } catch {
        logger.warn("invoice_numbering_credit_receipt_archive_pending", {});
      }
      const result = await admin.rpc("complete_invoice_numbering_credit", {
        p_token: claim.token, p_provider_receipt: receipt, p_payload_sha256: sha256,
      });
      if (result.error || result.data !== true) throw new Error("CREDIT_COMPLETION_REVIEW_REQUIRED");
      const accountingCopy = await admin.storage.from(BUCKET).copy(root + "/credit.pdf", `accounting/${claim.credit_number.slice(3,7)}/${claim.credit_number}.pdf`);
      if (accountingCopy.error) logger.warn("invoice_numbering_credit_accounting_copy_pending", {});
      logger.info("invoice_numbering_credit_submitted", { creditNumber: claim.credit_number });
    } catch {
      const code = providerAttempted ? "DELIVERY_UNKNOWN" : "PREPARATION_FAILED";
      if (!providerConfirmed) {
        const failure = await admin.rpc("fail_invoice_numbering_correction", { p_token: claim.token, p_error_code: code });
        if (failure.error) logger.error("invoice_numbering_credit_failure_record_failed", {});
      }
      logger.error("invoice_numbering_credit_review_required", { code });
      // Confirmed-provider but failed DB completion stays sending/review, not automatically retried.
      return;
    }
  }
  // SQL checks not-before and verified credit submission; preserves original subscription period.
  const replacement = await admin.rpc("replace_credited_invoice");
  if (replacement.error) throw new Error("INVOICE_REPLACEMENT_REVIEW_REQUIRED");
  if (replacement.data) logger.info("invoice_numbering_replacement_created", {});
}
