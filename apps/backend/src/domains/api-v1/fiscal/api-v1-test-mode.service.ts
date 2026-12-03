import { createHash } from 'crypto';
import { deflateRawSync, inflateRawSync } from 'zlib';
import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { assertManualAcquirerEmail } from '../../store/invoicing/utils/acquirer-email.util';
import type { CreateInvoiceDto } from '../../store/invoicing/dto/create-invoice.dto';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import type { V1Document, V1DocumentKind } from './api-v1-documents.service';
import { requestHash } from './api-v1-idempotency.service';
import type { V1Emission } from './api-v1-fiscal.util';

/** Every simulated document id starts with this prefix. */
export const TEST_ID_PREFIX = 'test_';
export const TEST_NUMBER_PREFIX = 'PRUEBA-';
export const TEST_CUFE_PREFIX = 'TEST';
export const TEST_WATERMARK = 'PRUEBA · SIN VALIDEZ FISCAL';
const TEST_NOTICE =
  'SIMULACIÓN · Vendix Factura API, llave de prueba (vdx_test_). Documento ficticio SIN VALIDEZ FISCAL: no consumió numeración, no se guardó, no se firmó ni se envió a la DIAN.';

const NUMBER_PREFIX: Record<V1DocumentKind, string> = {
  invoice: TEST_NUMBER_PREFIX,
  credit_note: `${TEST_NUMBER_PREFIX}NC-`,
  debit_note: `${TEST_NUMBER_PREFIX}ND-`,
};

/**
 * Everything a simulated document needs, carried inside its own id (no
 * state anywhere). Short keys keep the id compact.
 */
interface TestSeed {
  v: 1;
  /** store */
  s: number;
  /** kind */
  k: V1DocumentKind;
  /** hash of (store, kind, Idempotency-Key, body hash) */
  h: string;
  /** issue date (YYYY-MM-DD) */
  d: string;
  /** due date */
  dd: string | null;
  /** currency */
  c: string;
  /** customer name, tax id, email */
  n: string | null;
  t: string | null;
  e: string | null;
  /** subtotal, tax, total */
  st: number;
  tx: number;
  tt: number;
  /** related invoice id (notes) */
  r: string | null;
  /** note concept code */
  cc: string | null;
}

export interface V1TestDocument extends V1Document {
  test: true;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const cut = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
const dateOnly = (v: unknown): string | null =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;

function checksum(payload: string): string {
  return createHash('sha256')
    .update(`vdx-api-v1-test:${payload}`)
    .digest('hex')
    .slice(0, 12);
}

function encodeId(seed: TestSeed): string {
  const payload = deflateRawSync(Buffer.from(JSON.stringify(seed), 'utf8'))
    .toString('base64url');
  return `${TEST_ID_PREFIX}${payload}.${checksum(payload)}`;
}

function decodeId(id: unknown): TestSeed | null {
  if (typeof id !== 'string' || !id.startsWith(TEST_ID_PREFIX)) return null;
  const [payload, sum, extra] = id.slice(TEST_ID_PREFIX.length).split('.');
  if (!payload || !sum || extra !== undefined || checksum(payload) !== sum) {
    return null;
  }
  try {
    const seed = JSON.parse(
      inflateRawSync(Buffer.from(payload, 'base64url')).toString('utf8'),
    ) as TestSeed;
    return seed?.v === 1 && typeof seed.s === 'number' && seed.k ? seed : null;
  } catch {
    return null;
  }
}

/** Subtotal, tax and total of the body lines (approximate: a simulation). */
function totalsOf(items: unknown): { st: number; tx: number; tt: number } {
  let st = 0;
  let tx = 0;
  for (const raw of Array.isArray(items) ? items : []) {
    const item = (raw ?? {}) as Record<string, any>;
    const base =
      Number(item.quantity ?? 0) * Number(item.unit_price ?? 0) -
      Number(item.discount_amount ?? 0);
    st += base;
    if (item.tax_amount !== undefined && item.tax_amount !== null) {
      tx += Number(item.tax_amount);
    } else if (Array.isArray(item.taxes)) {
      for (const t of item.taxes as Array<Record<string, any>>) {
        tx +=
          t.tax_amount !== undefined && t.tax_amount !== null
            ? Number(t.tax_amount)
            : Number(t.taxable_amount ?? base) * (Number(t.tax_rate ?? 0) / 100);
      }
    }
  }
  return { st: round2(st), tx: round2(tx), tt: round2(st + tx) };
}

function inlineName(inline: Record<string, any> | undefined): string | null {
  if (!inline) return null;
  const name =
    String(inline.legal_name ?? '').trim() ||
    `${inline.first_name ?? ''} ${inline.last_name ?? ''}`.trim();
  return name || null;
}

const xmlEscape = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** PDF string literal in WinAnsi: ASCII as is, Latin-1 as octal, rest `?`. */
function pdfText(v: string): string {
  let out = '';
  for (const ch of v) {
    const code = ch.codePointAt(0) ?? 63;
    if (ch === '\\' || ch === '(' || ch === ')') out += `\\${ch}`;
    else if (code >= 32 && code < 127) out += ch;
    else if (code >= 160 && code <= 255) out += `\\${code.toString(8)}`;
    else out += '?';
  }
  return out;
}

/** A one-page PDF (Helvetica, no dependencies) with a diagonal watermark. */
function buildPdf(lines: string[]): Buffer {
  const watermark =
    `q 0.82 g BT /F1 34 Tf 0.7071 0.7071 -0.7071 0.7071 110 200 Tm (${pdfText(TEST_WATERMARK)}) Tj ET Q`;
  const body = lines
    .map((l, i) => `BT /F1 ${i === 0 ? 14 : 10} Tf 50 ${790 - i * 18} Td (${pdfText(l)}) Tj ET`)
    .join('\n');
  const stream = `${watermark}\n${body}`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info << /Title (${pdfText(TEST_WATERMARK)}) >> >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/**
 * Test keys (`vdx_test_`) only emit simulations (P26, decision of 3-dic):
 * the response has the shape of the real one, with a fictitious number,
 * CUFE, DIAN state, XML and PDF, all marked as test.
 *
 * This service is pure: it never touches Prisma, the numbering, the
 * resolutions, the DIAN providers, queues nor email. The simulated document
 * is derived deterministically from (store, Idempotency-Key, body hash) and
 * carried inside its own `test_` id, so `GET` regenerates the same document
 * without storing anything. A live key never reaches this service.
 */
@Injectable()
export class ApiV1TestModeService {
  /**
   * Same pure rule the real emission applies before numbering (acquirer
   * email of an identified buyer). Rules that need the store's data
   * (`customer_id`, fiscal period, resolutions) only run on live keys.
   */
  assertInvoiceRules(dto: CreateInvoiceDto): void {
    if (dto.customer_id != null) return;
    const inline = dto.inline_customer as Record<string, any> | undefined;
    assertManualAcquirerEmail({
      email_candidates: [dto.customer_email, inline?.email],
      document_type: dto.customer_document_type ?? inline?.document_type,
      document_number: dto.customer_tax_id ?? inline?.document_number,
      name: dto.customer_name ?? inlineName(inline),
    });
  }

  private hashOf(store_id: number, kind: V1DocumentKind, key: string, body: unknown) {
    return createHash('sha256')
      .update(`api-v1-test:${store_id}:${kind}:${key}:${requestHash(body)}`)
      .digest('hex')
      .slice(0, 24);
  }

  /** Simulated invoice of an already validated body. */
  invoice(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    key: string,
    body: Record<string, unknown>,
    dto: CreateInvoiceDto,
  ): V1TestDocument & { emission: V1Emission } {
    const inline = dto.inline_customer as Record<string, any> | undefined;
    const seed: TestSeed = {
      v: 1,
      s: principal.store_id,
      k: 'invoice',
      h: this.hashOf(principal.store_id, 'invoice', key, body),
      d: dateOnly(dto.issue_date) ?? '1970-01-01',
      dd: dateOnly(dto.due_date),
      c: cut(dto.currency, 3) ?? 'COP',
      n: cut(dto.customer_name ?? inlineName(inline), 120),
      t: cut(dto.customer_tax_id ?? inline?.document_number, 30),
      e: cut(dto.customer_email ?? inline?.email, 120),
      ...totalsOf(dto.items),
      r: null,
      cc: null,
    };
    return { ...this.toDocument(seed, encodeId(seed)), emission: this.emission() };
  }

  /**
   * Simulated note. `related` is the raw `related_invoice_id` of the body: it
   * must be a simulated invoice of the same store (a test key never sees
   * live documents, like on reads), otherwise 404. The note carries the
   * customer and amounts of that invoice.
   */
  note(
    kind: 'credit_note' | 'debit_note',
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    key: string,
    body: Record<string, unknown>,
    dto: { issue_date?: string; currency?: string; note_concept_code?: string },
    related: unknown,
  ): V1TestDocument & { emission: V1Emission } {
    const invoiceId = String(related ?? '');
    const invoice = this.seedOf(principal, invoiceId, ['invoice']);
    const seed: TestSeed = {
      ...invoice,
      k: kind,
      h: this.hashOf(principal.store_id, kind, key, body),
      d: dateOnly(dto.issue_date) ?? invoice.d,
      dd: null,
      c: cut(dto.currency, 3) ?? invoice.c,
      r: invoiceId,
      cc: cut(dto.note_concept_code, 4),
    };
    return { ...this.toDocument(seed, encodeId(seed)), emission: this.emission() };
  }

  /** Seed of a simulated id of the key's store and of one of `kinds`, or 404. */
  private seedOf(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    id: string,
    kinds: readonly V1DocumentKind[],
  ): TestSeed {
    const seed = decodeId(id);
    if (!seed || seed.s !== principal.store_id || !kinds.includes(seed.k)) {
      throw new VendixHttpException(ErrorCodes.API_V1_DOCUMENT_NOT_FOUND);
    }
    return seed;
  }

  emission(): V1Emission {
    return {
      attempted: true,
      success: true,
      phase: null,
      error_code: null,
      message: 'Simulación de prueba: no se envió a la DIAN.',
    };
  }

  private numberOf(seed: TestSeed): string {
    const n = parseInt(seed.h.slice(0, 8), 16) % 100_000_000;
    return `${NUMBER_PREFIX[seed.k]}${String(n).padStart(8, '0')}`;
  }

  private cufeOf(seed: TestSeed): string {
    const hex = createHash('sha384')
      .update(`api-v1-test-cufe:${seed.s}:${seed.k}:${seed.h}`)
      .digest('hex');
    return `${TEST_CUFE_PREFIX}${hex.slice(0, 92)}`;
  }

  private toDocument(seed: TestSeed, id: string): V1TestDocument {
    const number = this.numberOf(seed);
    const cufe = this.cufeOf(seed);
    const at = `${seed.d}T12:00:00.000Z`;
    return {
      id,
      kind: seed.k,
      environment: 'test',
      test: true,
      number,
      status: 'accepted',
      dian_status: 'accepted',
      cufe,
      qr_code: `NumFac=${number}\nCUFE=${cufe}\n${TEST_WATERMARK}`,
      issue_date: `${seed.d}T00:00:00.000Z`,
      due_date: seed.dd ? `${seed.dd}T00:00:00.000Z` : null,
      currency: seed.c,
      subtotal: seed.st,
      tax_total: seed.tx,
      total: seed.tt,
      customer: { name: seed.n, tax_id: seed.t, email: seed.e },
      related_invoice_id: seed.r,
      note_concept_code: seed.cc,
      sent_at: at,
      accepted_at: at,
      created_at: at,
    };
  }

  /** `GET …/{test_id}`: the same document the creation returned. */
  find(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    id: string,
    kinds: readonly V1DocumentKind[],
  ): V1TestDocument {
    return this.toDocument(this.seedOf(principal, id, kinds), id);
  }

  dianState(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    id: string,
    kinds: readonly V1DocumentKind[],
    refresh: boolean,
  ) {
    const doc = this.find(principal, id, kinds);
    const state = {
      id: doc.id,
      kind: doc.kind,
      test: true as const,
      status: doc.status,
      dian_status: doc.dian_status,
      transmission_status: 'accepted',
      cufe: doc.cufe,
      sent_at: doc.sent_at,
      accepted_at: doc.accepted_at,
    };
    if (!refresh) return state;
    return {
      ...state,
      dian_response: {
        simulated: true,
        is_valid: true,
        status_code: '00',
        status_description: 'Simulación: documento de prueba, no se consultó a la DIAN.',
      },
    };
  }

  xml(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    id: string,
    kinds: readonly V1DocumentKind[],
  ): string {
    const doc = this.find(principal, id, kinds);
    const root =
      doc.kind === 'credit_note' ? 'CreditNote' : doc.kind === 'debit_note' ? 'DebitNote' : 'Invoice';
    const typeTag =
      doc.kind === 'credit_note'
        ? '<cbc:CreditNoteTypeCode>91</cbc:CreditNoteTypeCode>'
        : doc.kind === 'debit_note'
          ? ''
          : '<cbc:InvoiceTypeCode>01</cbc:InvoiceTypeCode>';
    const money = (tag: string, v: number | null) =>
      `<cbc:${tag} currencyID="${xmlEscape(doc.currency)}">${(v ?? 0).toFixed(2)}</cbc:${tag}>`;
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<!-- ${TEST_NOTICE} -->`,
      `<${root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${root}-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">`,
      '  <cbc:UBLVersionID>UBL 2.1</cbc:UBLVersionID>',
      '  <cbc:ProfileExecutionID>2</cbc:ProfileExecutionID>',
      `  <cbc:ID>${xmlEscape(doc.number)}</cbc:ID>`,
      `  <cbc:UUID schemeName="CUFE-SHA384">${xmlEscape(doc.cufe)}</cbc:UUID>`,
      `  <cbc:IssueDate>${xmlEscape(doc.issue_date?.slice(0, 10))}</cbc:IssueDate>`,
      typeTag ? `  ${typeTag}` : null,
      `  <cbc:Note>${xmlEscape(`${TEST_WATERMARK}. ${TEST_NOTICE}`)}</cbc:Note>`,
      `  <cbc:DocumentCurrencyCode>${xmlEscape(doc.currency)}</cbc:DocumentCurrencyCode>`,
      '  <cac:AccountingCustomerParty><cac:Party>',
      `    <cac:PartyName><cbc:Name>${xmlEscape(doc.customer.name)}</cbc:Name></cac:PartyName>`,
      `    <cac:PartyTaxScheme><cbc:CompanyID>${xmlEscape(doc.customer.tax_id)}</cbc:CompanyID></cac:PartyTaxScheme>`,
      '  </cac:Party></cac:AccountingCustomerParty>',
      '  <cac:LegalMonetaryTotal>',
      `    ${money('LineExtensionAmount', doc.subtotal)}`,
      `    ${money('TaxExclusiveAmount', doc.subtotal)}`,
      `    ${money('TaxInclusiveAmount', doc.total)}`,
      `    ${money('PayableAmount', doc.total)}`,
      '  </cac:LegalMonetaryTotal>',
      `</${root}>`,
      '',
    ]
      .filter((l) => l !== null)
      .join('\n');
  }

  /** Same shape as the real `{ url }`: a `data:` URL of a watermarked PDF. */
  pdf(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    id: string,
    kinds: readonly V1DocumentKind[],
  ): { url: string; test: true } {
    const doc = this.find(principal, id, kinds);
    const title =
      doc.kind === 'credit_note'
        ? 'Nota crédito electrónica'
        : doc.kind === 'debit_note'
          ? 'Nota débito electrónica'
          : 'Factura electrónica de venta';
    const pdf = buildPdf([
      `${title} · ${TEST_WATERMARK}`,
      `Número: ${doc.number}`,
      `Fecha de emisión: ${doc.issue_date?.slice(0, 10) ?? ''}`,
      `Cliente: ${doc.customer.name ?? ''}  ${doc.customer.tax_id ?? ''}`,
      `Subtotal: ${doc.subtotal ?? 0}  Impuestos: ${doc.tax_total ?? 0}  Total: ${doc.total ?? 0} ${doc.currency ?? ''}`,
      `CUFE: ${doc.cufe?.slice(0, 48) ?? ''}`,
      `      ${doc.cufe?.slice(48) ?? ''}`,
      'Documento simulado con una llave de prueba (vdx_test_).',
      'No consumió numeración ni se envió a la DIAN.',
    ]);
    return { url: `data:application/pdf;base64,${pdf.toString('base64')}`, test: true };
  }

  /** Same shape as the real delivery result; nothing is sent. */
  email(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    id: string,
    email: string,
  ) {
    const doc = this.find(principal, id, ['invoice']);
    return {
      invoice_id: doc.id,
      invoice_number: doc.number,
      recipient: email,
      zip_name: null,
      message_id: null,
      test: true as const,
      simulated: true as const,
    };
  }
}
