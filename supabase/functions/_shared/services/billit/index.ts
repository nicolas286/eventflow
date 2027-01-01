import type { SupabaseClient } from "@supabase/supabase-js";
import { runInBackground } from "../../app/background.ts";
import { generateInvoicePdf } from "../invoice-pdf/index.ts";
import { assertBillitEnabled } from "../../environment-safety.ts";
import { hasVerifiedTestPayment, isTestInvoiceSeries } from "../invoice-test-mode.ts";
import { createConsoleLogger } from "../../modules/logger/mod.ts";
function json(data: Record<string, unknown>, status: number) {
  return {
    data,
    error: status >= 400
      ? { message: String(data.error ?? "BILLIT_FAILED") }
      : null,
  };
}
type Logger = {
  info: (
    event: string,
    metadata?: Record<
      string,
      unknown
    >,
  ) => void;

  warn: (
    event: string,
    metadata?: Record<
      string,
      unknown
    >,
  ) => void;

  error: (
    event: string,
    metadata?: Record<
      string,
      unknown
    >,
  ) => void;
};

export type SellerConfig = {
  name: string;

  vat: string;

  country: string;

  endpointId: string;

  street: string;

  city: string;

  postalCode: string;
};

function escapeXml(
  value: unknown,
): string {
  if (
    value === null ||
    value === undefined
  ) {
    return "";
  }

  return String(
    value,
  )
    .replace(
      /&/g,
      "&amp;",
    )
    .replace(
      /</g,
      "&lt;",
    )
    .replace(
      />/g,
      "&gt;",
    )
    .replace(
      /"/g,
      "&quot;",
    )
    .replace(
      /'/g,
      "&apos;",
    );
}

function money(
  cents: number,
): string {
  return (
    cents /
    100
  ).toFixed(
    2,
  );
}

function isoDate(
  value:
    | string
    | Date
    | null
    | undefined,
): string {
  if (
    !value
  ) {
    return new Date()
      .toISOString()
      .slice(
        0,
        10,
      );
  }

  const date = typeof value ===
      "string"
    ? new Date(
      value,
    )
    : value;

  return date
    .toISOString()
    .slice(
      0,
      10,
    );
}

function safeStr(
  value: unknown,
  max = 500,
): string {
  const stringValue = String(
    value ??
      "",
  );

  if (
    stringValue.length <=
      max
  ) {
    return stringValue;
  }

  return stringValue.slice(
    0,
    max,
  );
}

function clean(
  value: unknown,
  fallback = "",
): string {
  const stringValue = String(
    value ??
      "",
  ).trim();

  return (
    stringValue ||
    fallback
  );
}

function formatVatPercent(
  value: unknown,
): string {
  const rate = Number(
    value ??
      0,
  );

  if (
    !Number.isFinite(
      rate,
    )
  ) {
    return "0";
  }

  return rate
    .toFixed(
      2,
    )
    .replace(
      /\.00$/,
      "",
    );
}

// Peppol 0208 is the BCE number. Keep leading zeros and reserve BE for VAT.
export function belgianEndpoint(value: string): string {
  const raw = value.replace(/\s+/g, "").replace(/^0208:/, "").replace(/^BE/i, "");
  const digits = /^\d{4}\.\d{3}\.\d{3}$/.test(raw) ? raw.replaceAll(".", "") : raw;
  if (!/^[01]\d{9}$/.test(digits)) return "";
  const check = 97 - Number(digits.slice(0, 8)) % 97;
  return check === Number(digits.slice(8)) ? digits : "";
}

export function buyerPeppolIdentity(billing: Record<string, unknown>) {
  const country = clean(billing.vatCountryCode).toUpperCase();
  const number = clean(billing.vatNumber);
  if (!country || !number) return { error: "BILLIT_BUYER_VAT_MISSING" };
  if (!clean(billing.legalName) || !clean(billing.countryCode)) {
    return { error: "BILLIT_BUYER_IDENTITY_MISSING" };
  }
  // This UBL template only supports the Belgian enterprise scheme.
  if (country !== "BE") return { error: "BILLIT_BUYER_SCHEME_UNSUPPORTED" };
  const endpoint = belgianEndpoint(number);
  if (!endpoint) return { error: "BILLIT_BUYER_ENDPOINT_INVALID" };
  return { endpoint };
}

export const CREDIT_VAT_NOTICE = "TVA à reverser à l'État dans la mesure où elle a été initialement déduite";

export function brusselsDate(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("INVALID_DOCUMENT_DATE");
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Brussels", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function buildUblInvoice(
  invoice: Record<
    string,
    unknown
  >,
  seller: SellerConfig,
  buyerEndpointId: string,
  credit?: { originalNumber: string; originalIssuedAt: string },
): string {
  const snapshot = invoice.billing_snapshot as {
    billing?: Record<
      string,
      unknown
    >;
    correction?: { originalNumber?: string; originalIssuedAt?: string; creditNumber?: string };
  } | null;

  const billing = snapshot?.billing ??
    {};

  const sellerVat = clean(
    seller.vat,
  );

  const buyerName = clean(
    billing.legalName,
  );

  const buyerCountry = clean(
    billing.countryCode,
  );

  const buyerStreet = clean(
    billing.addressLine1,
  );

  const buyerStreet2 = clean(
    billing.addressLine2,
  );

  const buyerCity = clean(
    billing.city,
  );

  const buyerPostalCode = clean(
    billing.postalCode,
  );

  const buyerVat = buyerEndpointId ? `BE${buyerEndpointId}` : "";

  const currency = clean(
    invoice.currency,
    "EUR",
  );

  const subtotalCents = Number(
    invoice.subtotal_cents ??
      0,
  );

  const vatCents = Number(
    invoice.vat_cents ??
      0,
  );

  const totalCents = Number(
    invoice.total_cents ??
      0,
  );

  /*
   * Ne pas recalculer le taux avec vat/subtotal.
   *
   * Les montants sont arrondis au centime, ce qui pourrait
   * produire un faux taux comme 21,04 %.
   */
  const vatPercent = formatVatPercent(
    invoice.vat_rate,
  );

  const subtotal = money(
    subtotalCents,
  );

  const vat = money(
    vatCents,
  );

  const total = money(
    totalCents,
  );

  const correction = snapshot?.correction;
  const replacement = !credit && typeof correction?.originalNumber === "string" && /^[0-9]{4}-[0-9]{6}$/.test(correction.originalNumber) && typeof correction.creditNumber === "string" && /^NC-[0-9]{4}-[0-9]{6}$/.test(correction.creditNumber) && typeof correction.originalIssuedAt === "string";
  const issueDate = credit || replacement
    ? brusselsDate(String(invoice.issued_at))
    : isoDate(invoice.issued_at as string | null | undefined);

  const dueDate = replacement ? brusselsDate(String(invoice.due_at ?? invoice.issued_at)) : isoDate(
    (
      invoice.due_at ??
        invoice.paid_at ??
        invoice.issued_at
    ) as
      | string
      | null
      | undefined,
  );

  const documentType = credit ? "CreditNote" : "Invoice";
  const reference = credit ?? (replacement ? { originalNumber: correction!.originalNumber!, originalIssuedAt: correction!.originalIssuedAt! } : null);
  return `<?xml version="1.0" encoding="UTF-8"?>
<${documentType}
  xmlns="urn:oasis:names:specification:ubl:schema:xsd:${documentType}-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">

  <cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0</cbc:CustomizationID>
  <cbc:ProfileID>urn:fdc:peppol.eu:2017:poacc:billing:01:1.0</cbc:ProfileID>

  <cbc:ID>${escapeXml(invoice.number)}</cbc:ID>
  <cbc:IssueDate>${issueDate}</cbc:IssueDate>
  ${credit ? `<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>
  <cbc:Note>${escapeXml("Annulation intégrale pour erreur de numérotation. " + CREDIT_VAT_NOTICE)}</cbc:Note>` : `<cbc:DueDate>${dueDate}</cbc:DueDate>
  <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>${replacement ? `
  <cbc:Note>${escapeXml("Remplace la facture " + correction!.originalNumber + ", annulée par " + correction!.creditNumber + " pour erreur de numérotation.")}</cbc:Note>` : ""}`}
  <cbc:DocumentCurrencyCode>${escapeXml(currency)}</cbc:DocumentCurrencyCode>
  <cbc:BuyerReference>Eventflow Subscription</cbc:BuyerReference>
  ${reference && typeof invoice.period_start === "string" && typeof invoice.period_end === "string" ? `<cac:InvoicePeriod>
    <cbc:StartDate>${brusselsDate(invoice.period_start)}</cbc:StartDate>
    <cbc:EndDate>${brusselsDate(invoice.period_end)}</cbc:EndDate>
  </cac:InvoicePeriod>` : ""}
  ${reference ? `<cac:BillingReference>
    <cac:InvoiceDocumentReference>
      <cbc:ID>${escapeXml(reference.originalNumber)}</cbc:ID>
      <cbc:IssueDate>${brusselsDate(reference.originalIssuedAt)}</cbc:IssueDate>
    </cac:InvoiceDocumentReference>
  </cac:BillingReference>` : ""}

  <cac:AccountingSupplierParty>
    <cac:Party>
      <cbc:EndpointID schemeID="0208">${
    escapeXml(seller.endpointId)
  }</cbc:EndpointID>

      <cac:PartyName>
        <cbc:Name>${escapeXml(seller.name)}</cbc:Name>
      </cac:PartyName>

      <cac:PostalAddress>
        <cbc:StreetName>${escapeXml(seller.street)}</cbc:StreetName>
        <cbc:CityName>${escapeXml(seller.city)}</cbc:CityName>
        <cbc:PostalZone>${escapeXml(seller.postalCode)}</cbc:PostalZone>

        <cac:Country>
          <cbc:IdentificationCode>${
    escapeXml(seller.country)
  }</cbc:IdentificationCode>
        </cac:Country>
      </cac:PostalAddress>

      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeXml(sellerVat)}</cbc:CompanyID>

        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:PartyTaxScheme>

      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeXml(seller.name)}</cbc:RegistrationName>
        <cbc:CompanyID>${escapeXml(sellerVat)}</cbc:CompanyID>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>

  <cac:AccountingCustomerParty>
    <cac:Party>
      <cbc:EndpointID schemeID="0208">${
    escapeXml(buyerEndpointId)
  }</cbc:EndpointID>

      <cac:PartyName>
        <cbc:Name>${escapeXml(buyerName)}</cbc:Name>
      </cac:PartyName>

      <cac:PostalAddress>
        <cbc:StreetName>${escapeXml(buyerStreet)}</cbc:StreetName>
        ${
    buyerStreet2
      ? `<cbc:AdditionalStreetName>${
        escapeXml(buyerStreet2)
      }</cbc:AdditionalStreetName>`
      : ""
  }
        <cbc:CityName>${escapeXml(buyerCity)}</cbc:CityName>
        <cbc:PostalZone>${escapeXml(buyerPostalCode)}</cbc:PostalZone>

        <cac:Country>
          <cbc:IdentificationCode>${
    escapeXml(buyerCountry)
  }</cbc:IdentificationCode>
        </cac:Country>
      </cac:PostalAddress>

      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeXml(buyerVat)}</cbc:CompanyID>

        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:PartyTaxScheme>

      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeXml(buyerName)}</cbc:RegistrationName>
        <cbc:CompanyID>${escapeXml(buyerVat)}</cbc:CompanyID>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingCustomerParty>

  ${credit ? "" : `<cac:PaymentMeans>
    <cbc:PaymentMeansCode name="Credit transfer">30</cbc:PaymentMeansCode>
    <cbc:PaymentID>${
    escapeXml(invoice.payment_reference ?? `E-${invoice.number}`)
  }</cbc:PaymentID>
    <cac:PayeeFinancialAccount>
      <cbc:ID>BE51732081025262</cbc:ID>
      <cbc:Name>Eventflow - Nicolas Manns</cbc:Name>
    </cac:PayeeFinancialAccount>
  </cac:PaymentMeans>

  <cac:PaymentTerms>
    <cbc:Note>Paiement par virement dans les 14 jours.</cbc:Note>
  </cac:PaymentTerms>`}

  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${escapeXml(currency)}">${vat}</cbc:TaxAmount>

    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${
    escapeXml(currency)
  }">${subtotal}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${escapeXml(currency)}">${vat}</cbc:TaxAmount>

      <cac:TaxCategory>
        <cbc:ID>S</cbc:ID>
        <cbc:Percent>${escapeXml(vatPercent)}</cbc:Percent>

        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>

  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${
    escapeXml(currency)
  }">${subtotal}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="${
    escapeXml(currency)
  }">${subtotal}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="${
    escapeXml(currency)
  }">${total}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${
    escapeXml(currency)
  }">${total}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>

  <cac:${credit ? "CreditNoteLine" : "InvoiceLine"}>
    <cbc:ID>1</cbc:ID>
    <cbc:${credit ? "CreditedQuantity" : "InvoicedQuantity"} unitCode="C62">1</cbc:${credit ? "CreditedQuantity" : "InvoicedQuantity"}>
    <cbc:LineExtensionAmount currencyID="${
    escapeXml(currency)
  }">${subtotal}</cbc:LineExtensionAmount>

    <cac:Item>
      <cbc:Name>Abonnement Eventflow</cbc:Name>

      <cac:ClassifiedTaxCategory>
        <cbc:ID>S</cbc:ID>
        <cbc:Percent>${escapeXml(vatPercent)}</cbc:Percent>

        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>

    <cac:Price>
      <cbc:PriceAmount currencyID="${
    escapeXml(currency)
  }">${subtotal}</cbc:PriceAmount>
    </cac:Price>
  </cac:${credit ? "CreditNoteLine" : "InvoiceLine"}>

</${documentType}>`;
}

async function updatePeppolStatus(
  admin: SupabaseClient,
  invoiceId: string,
  input: {
    status: string;

    providerMessageId?: string | null;

    errorCode?: string | null;
  },
  logger: Logger,
  claimToken: string,
): Promise<void> {
  const {
    data: completed,
    error,
  } = await admin.rpc(
    "complete_invoice_billit_delivery",
    {
      p_invoice_id: invoiceId,
      p_claim_token: claimToken,
      p_status: input.status,
      p_provider_message_id: input.providerMessageId ?? null,
      p_error_code: input.errorCode ??
        (input.status === "failed" ? "BILLIT_SEND_FAILED" : null),
    },
  );

  if (
    error || !completed
  ) {
    logger.error(
      "peppol_status_update_failed",
      {
        invoiceId,

        status: input.status,

        message: error?.message ?? "DELIVERY_CLAIM_LOST",
      },
    );

    throw new Error(
      "PEPPOL_STATUS_UPDATE_FAILED",
    );
  }

  logger.info(
    "peppol_status_updated",
    {
      invoiceId,

      status: input.status,

      code: input.errorCode,
    },
  );
}

export async function sendInvoiceToBillit(
  admin: SupabaseClient,
  invoiceId: string,
  options: { debug?: boolean; dryRun?: boolean } = {},
) {
  assertBillitEnabled();
  if (options.debug || options.dryRun) {
    return await sendClaimedInvoiceToBillit(admin, invoiceId, {
      claimToken: "",
      providerAttempted: false,
    }, options);
  }
  const { data: claim, error } = await admin.rpc(
    "claim_invoice_billit_delivery",
    { p_invoice_id: invoiceId },
  );
  if (error) throw new Error("BILLIT_DELIVERY_CLAIM_FAILED");
  if (!claim?.claimed) {
    return json({
      ok: true,
      reused: true,
      reason: claim?.reason ?? "in_progress",
    }, 200);
  }
  if (typeof claim.claimToken !== "string" || !claim.claimToken) {
    throw new Error("BILLIT_DELIVERY_CLAIM_INVALID");
  }
  const delivery = { claimToken: claim.claimToken, providerAttempted: false };
  try {
    const result = await sendClaimedInvoiceToBillit(
      admin,
      invoiceId,
      delivery,
      options,
    );
    // Errors before the provider request (query/validation) remain retryable.
    if (result.error && !delivery.providerAttempted) {
      await admin.rpc("complete_invoice_billit_delivery", {
        p_invoice_id: invoiceId,
        p_claim_token: delivery.claimToken,
        p_status: "failed",
        p_error_code: result.data.error === "BILLIT_SELLER_ENDPOINT_INVALID"
          ? "BILLIT_SELLER_ENDPOINT_INVALID"
          : "BILLIT_PREPARATION_FAILED",
      });
    }
    return result;
  } catch {
    const errorCode = delivery.providerAttempted
      ? "BILLIT_DELIVERY_UNKNOWN"
      : "BILLIT_PREPARATION_FAILED";
    try {
      await admin.rpc("complete_invoice_billit_delivery", {
        p_invoice_id: invoiceId,
        p_claim_token: delivery.claimToken,
        p_status: "failed",
        p_error_code: errorCode,
      });
    } catch {
      /* A stale sending claim also requires reconciliation; it is never blindly retried. */
    }
    return json({ ok: false, error: errorCode }, 502);
  }
}

async function sendClaimedInvoiceToBillit(
  admin: SupabaseClient,
  invoiceId: string,
  delivery: { claimToken: string; providerAttempted: boolean },
  options: { debug?: boolean; dryRun?: boolean },
) {
  const logger = createConsoleLogger("billit");
  const { debug = false, dryRun = false } = options;
  assertBillitEnabled();
  const billitApiKey = Deno.env.get(
    "BILLIT_API_KEY",
  );

  const billitPartyId = Deno.env.get(
    "BILLIT_PARTY_ID",
  );

  const billitBaseUrl = Deno.env.get(
    "BILLIT_BASE_URL",
  ) ??
    "https://api.billit.be";

  const billitEndpoint = `${billitBaseUrl}/v1/peppol/sendxml`;

  const seller: SellerConfig = {
    name: clean(
      Deno.env.get(
        "BILLIT_SELLER_NAME",
      ),
      "Eventflow",
    ),

    vat: clean(
      Deno.env.get(
        "BILLIT_SELLER_VAT",
      ),
    ),

    country: clean(
      Deno.env.get(
        "BILLIT_SELLER_COUNTRY",
      ),
      "BE",
    ),

    endpointId: belgianEndpoint(clean(Deno.env.get("BILLIT_SELLER_ENDPOINT_ID"))),

    street: clean(
      Deno.env.get(
        "BILLIT_SELLER_STREET",
      ),
    ),

    city: clean(
      Deno.env.get(
        "BILLIT_SELLER_CITY",
      ),
    ),

    postalCode: clean(
      Deno.env.get(
        "BILLIT_SELLER_POSTAL_CODE",
      ),
    ),
  };

  logger.info(
    "runtime_config_resolved",
    {
      invoiceId,

      billitBaseUrl,

      hasBillitApiKey: Boolean(
        billitApiKey,
      ),

      hasBillitPartyId: Boolean(
        billitPartyId,
      ),

      hasSellerVat: Boolean(
        seller.vat,
      ),

      hasSellerEndpointId: Boolean(
        seller.endpointId,
      ),
    },
  );

  const {
    data: invoice,

    error: invoiceError,
  } = await admin
    .from(
      "invoices",
    )
    .select(
      `
              id,
              number,
              currency,
              subtotal_cents,
              vat_cents,
              total_cents,
              vat_rate,
              issued_at,
              paid_at,
              due_at,
              period_start,
              period_end,
              payment_reference,
              billing_snapshot,
              pdf_path
            `,
    )
    .eq(
      "id",
      invoiceId,
    )
    .maybeSingle();

  if (
    invoiceError
  ) {
    logger.error(
      "invoice_load_failed",
      {
        invoiceId,

        message: invoiceError.message,

        code: invoiceError.code ??
          null,
      },
    );

    return json(
      {
        ok: false,

        error: "invoice_query_error",
      },
      500,
    );
  }

  if (
    !invoice
  ) {
    logger.warn(
      "invoice_not_found",
      {
        invoiceId,
      },
    );

    return json(
      {
        ok: false,

        error: "invoice_not_found",

        invoice_id: invoiceId,
      },
      404,
    );
  }

  logger.info(
    "invoice_loaded",
    {
      invoiceId: invoice.id,

      invoiceNumber: invoice.number,

      subtotalCents: invoice.subtotal_cents,

      vatCents: invoice.vat_cents,

      totalCents: invoice.total_cents,

      vatRate: invoice.vat_rate,

      hasPdf: Boolean(
        invoice.pdf_path,
      ),
    },
  );

  if (isTestInvoiceSeries(invoice.number)) {
    const verified = hasVerifiedTestPayment(invoice.billing_snapshot);
    if (!debug && !dryRun) {
      await updatePeppolStatus(admin, invoiceId, {
        status: "skipped",
        errorCode: verified ? "BILLIT_TEST_INVOICE" : "BILLIT_TEST_SERIES_METADATA_MISMATCH",
      }, logger, delivery.claimToken);
    }
    return json({
      ok: true, skipped: true, reason: verified ? "test_invoice" : "test_series_metadata_mismatch",
    }, 200);
  }

  const {
    data: peppolRow,

    error: peppolError,
  } = await admin
    .from(
      "invoice_peppol",
    )
    .select(
      `
              status,
              attempt_count,
              error_message,
              provider_message_id,
              sent_at
            `,
    )
    .eq(
      "invoice_id",
      invoiceId,
    )
    .eq(
      "provider",
      "billit",
    )
    .maybeSingle();

  if (
    peppolError
  ) {
    logger.error(
      "peppol_row_load_failed",
      {
        invoiceId,

        message: peppolError.message,
      },
    );

    return json(
      {
        ok: false,

        error: "peppol_query_error",
      },
      500,
    );
  }

  logger.info(
    "peppol_state_loaded",
    {
      invoiceId,

      status: peppolRow?.status ??
        null,

      attemptCount: peppolRow?.attempt_count ??
        0,

      hasProviderMessageId: Boolean(
        peppolRow?.provider_message_id,
      ),
    },
  );

  if (
    peppolRow?.status ===
      "sent" &&
    !debug &&
    !dryRun
  ) {
    logger.info(
      "already_sent_reused",
      {
        invoiceId,

        providerMessageId: peppolRow.provider_message_id ??
          null,
      },
    );

    return json(
      {
        ok: true,

        reused: true,

        reason: "already_sent",

        providerMessageId: peppolRow.provider_message_id,

        sentAt: peppolRow.sent_at,
      },
      200,
    );
  }

  const snapshot = invoice.billing_snapshot as {
    billing?: Record<
      string,
      unknown
    >;
  } | null;

  const billing = snapshot?.billing ??
    {};

  const buyer = buyerPeppolIdentity(billing);
  const buyerPeppolDataOk = Boolean(buyer.endpoint);
  const ublXml = buildUblInvoice(invoice, seller, buyer.endpoint ?? "");

  logger.info(
    "ubl_built",
    {
      invoiceId,

      invoiceNumber: invoice.number,

      buyerPeppolDataOk,

      xmlLength: ublXml.length,
    },
  );

  if (
    debug ||
    dryRun
  ) {
    logger.info(
      "dry_run_completed",
      {
        invoiceId,

        debug,

        dryRun,
      },
    );

    return json(
      {
        ok: true,

        debug: true,

        dryRun: true,

        invoice: {
          id: invoice.id,

          number: invoice.number,

          currency: invoice.currency,

          subtotal_cents: invoice.subtotal_cents,

          vat_cents: invoice.vat_cents,

          total_cents: invoice.total_cents,

          vat_rate: invoice.vat_rate,

          issued_at: invoice.issued_at,

          paid_at: invoice.paid_at,

          pdf_path: invoice.pdf_path,
        },

        peppol: peppolRow,

        billit: {
          endpoint: billitEndpoint,

          baseUrl: billitBaseUrl,

          hasApiKey: Boolean(
            billitApiKey,
          ),

          hasPartyId: Boolean(
            billitPartyId,
          ),

          partyId: billitPartyId ??
            null,
        },

        seller,

        buyer: billing,

        buyerPeppolDataOk,

        ublPreview: safeStr(
          ublXml,
          4000,
        ),
      },
      200,
    );
  }

  if (
    !billitApiKey ||
    !billitPartyId
  ) {
    logger.warn(
      "billit_not_configured",
      {
        invoiceId,

        hasApiKey: Boolean(
          billitApiKey,
        ),

        hasPartyId: Boolean(
          billitPartyId,
        ),
      },
    );

    await updatePeppolStatus(
      admin,
      invoiceId,
      {
        status: "skipped",
        errorCode: "BILLIT_NOT_CONFIGURED",
      },
      logger,
      delivery.claimToken,
    );

    return json(
      {
        ok: true,

        skipped: true,

        reason: "billit_not_configured",
      },
      200,
    );
  }

  if (buyer.error) {
    logger.info("buyer_peppol_unavailable", { invoiceId, code: buyer.error });
    await updatePeppolStatus(admin, invoiceId, {
      status: "skipped",
      errorCode: buyer.error,
    }, logger, delivery.claimToken);
    return json({
      ok: true,
      skipped: true,
      reason: buyer.error.endsWith("_MISSING")
        ? "missing_buyer_peppol_data"
        : "invalid_buyer_peppol_endpoint",
      code: buyer.error,
    }, 200);
  }

  if (!seller.endpointId) {
    return json({ ok: false, error: "BILLIT_SELLER_ENDPOINT_INVALID" }, 500);
  }

  if (
    !invoice.pdf_path
  ) {
    logger.info(
      "pdf_generation_requested",
      {
        invoiceId,
      },
    );

    await runInBackground(
      generateInvoicePdf(admin, invoiceId)
        .then(
          (
            result,
          ) => {
            if (
              result.error
            ) {
              logger.error(
                "pdf_generation_invoke_failed",
                {
                  invoiceId,

                  message: result.error.message,
                },
              );

              return;
            }

            logger.info(
              "pdf_generation_invoked",
              {
                invoiceId,
              },
            );
          },
        )
        .catch(
          (
            error,
          ) => {
            logger.error(
              "pdf_generation_invoke_crashed",
              {
                invoiceId,

                message: error instanceof
                    Error
                  ? error.message
                  : String(
                    error,
                  ),
              },
            );
          },
        ),
    );
  }

  logger.info(
    "billit_send_start",
    {
      invoiceId,

      invoiceNumber: invoice.number,

      endpoint: billitEndpoint,
    },
  );

  delivery.providerAttempted = true;
  const response = await fetch(
    billitEndpoint,
    {
      method: "POST",
      signal: AbortSignal.timeout(30_000),

      headers: {
        "Content-Type": "application/json",

        Accept: "application/json",

        ApiKey: billitApiKey,

        PartyID: billitPartyId,
      },

      body: JSON.stringify(
        {
          XML: ublXml,
        },
      ),
    },
  );

  const responseText = await response
    .text()
    .catch(
      () => "",
    );

  logger.info("billit_response_received", { invoiceId, status: response.status });

  if (!response.ok) {
    // A timeout or server error can hide a successful delivery.
    const ambiguous = response.status >= 500 || response.status === 408;
    if (!ambiguous && responseText.includes("TheCustomerDoesNotSupportPeppolForType")) {
      await updatePeppolStatus(admin, invoiceId, {
        status: "skipped",
        errorCode: "BILLIT_PEPPOL_INVOICE_UNSUPPORTED",
      }, logger, delivery.claimToken);
      return json({
        ok: true,
        skipped: true,
        reason: "customer_does_not_support_peppol_invoice",
        billitStatus: response.status,
      }, 200);
    }

    const code = ambiguous ? "BILLIT_DELIVERY_UNKNOWN" : "BILLIT_SEND_FAILED";
    logger.error("billit_send_failed", { invoiceId, status: response.status, code });
    await updatePeppolStatus(admin, invoiceId, {
      status: "failed",
      errorCode: code,
    }, logger, delivery.claimToken);
    return json({
      ok: false,
      error: ambiguous ? code : "billit_send_failed",
      status: response.status,
    }, 502);
  }

  let payload: Record<
    string,
    unknown
  > = {};

  try {
    payload = responseText
      ? JSON.parse(
        responseText,
      )
      : {};
  } catch {
    payload = {
      raw: responseText,
    };
  }

  const providerMessageId = clean(
    payload.message_id ??
      payload.messageId ??
      payload.id,
  ) ||
    null;

  await updatePeppolStatus(
    admin,
    invoiceId,
    {
      status: "sent",

      providerMessageId,
    },
    logger,
    delivery.claimToken,
  );

  logger.info(
    "completed",
    {
      invoiceId,

      invoiceNumber: invoice.number,

      providerMessageId,
    },
  );

  return json(
    {
      ok: true,

      messageId: providerMessageId,

      payload,
    },
    200,
  );
}
