import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { deflateRawSync, inflateRawSync } from 'zlib';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { assertManualAcquirerEmail } from '../../store/invoicing/utils/acquirer-email.util';
import { assertSupportWithholdingDeclared } from '../../store/withholding-tax/practiced-withholding-lines';
import type { CreateInvoiceDto } from '../../store/invoicing/dto/create-invoice.dto';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import {
  isSupportKind,
  type V1DianResponse,
  type V1Document,
  type V1DocumentKind,
  type V1Party,
} from './api-v1-documents.service';
import { requestHash } from './api-v1-idempotency.service';
import type { V1Emission } from './api-v1-fiscal.util';

/** Every simulated document id starts with this prefix. */
export const TEST_ID_PREFIX = 'test_';
export const TEST_NUMBER_PREFIX = 'PRUEBA-';
export const TEST_CUFE_PREFIX = 'TEST';
export const TEST_WATERMARK = 'PRUEBA · SIN VALIDEZ FISCAL';
const TEST_NOTICE =
  'SIMULACIÓN · Vendix Factura API, llave de prueba (vdx_test_). Documento ficticio SIN VALIDEZ FISCAL: no consumió numeración, no se guardó, no se firmó ni se envió a la DIAN.';

/**
 * Longest `test_` id accepted. Checked BEFORE anything else (signature,
 * base64, inflate): a longer id is a 404 without any work. Every id this
 * service issues fits by construction (bounded seed, see `TEXT_MAX`).
 */
export const TEST_ID_MAX_LENGTH = 2048;
/** Ceiling of the inflated seed: a compression bomb stops here (404). */
export const TEST_SEED_MAX_BYTES = 4096;
/** Environment variable with the secret that signs `test_` ids. */
export const TEST_ID_SECRET_ENV = 'API_V1_TEST_ID_SECRET';

/** Bytes of the HMAC-SHA256 tag kept in the id (128 bits). */
const SIGNATURE_BYTES = 16;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HASH_RE = /^[0-9a-f]{24}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS: readonly V1DocumentKind[] = [
  'invoice',
  'credit_note',
  'debit_note',
  'support_document',
  'support_adjustment_note',
];
/** Kinds that carry their own counterpart (`i` is null). */
const ROOT_KINDS: readonly V1DocumentKind[] = ['invoice', 'support_document'];
/** The document a note must be issued over. */
const PARENT_KIND: Partial<Record<V1DocumentKind, V1DocumentKind>> = {
  credit_note: 'invoice',
  debit_note: 'invoice',
  support_adjustment_note: 'support_document',
};
/** Simulated amounts never go beyond this (the DTOs cap far below). */
const MAX_AMOUNT = 1e15;
/** Longest text a seed carries (same cut on creation and on decoding). */
const TEXT_MAX = { c: 3, n: 120, t: 30, e: 120, cc: 4 } as const;

const NUMBER_PREFIX: Record<V1DocumentKind, string> = {
  invoice: TEST_NUMBER_PREFIX,
  credit_note: `${TEST_NUMBER_PREFIX}NC-`,
  debit_note: `${TEST_NUMBER_PREFIX}ND-`,
  support_document: `${TEST_NUMBER_PREFIX}DS-`,
  support_adjustment_note: `${TEST_NUMBER_PREFIX}NAS-`,
};

/**
 * One simulated document. Short keys keep the id compact. Texts are cut to
 * `TEXT_MAX` (control characters out) so every id fits `TEST_ID_MAX_LENGTH`.
 */
interface DocSeed {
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
  /**
   * counterpart name, tax id, email (the buyer; the seller on support
   * documents). Null on notes: they come from `i`.
   */
  n: string | null;
  t: string | null;
  e: string | null;
  /** subtotal, tax, total */
  st: number;
  tx: number;
  tt: number;
  /** note concept code */
  cc: string | null;
}

/**
 * Everything a simulated document needs, carried inside its own id (no
 * state anywhere). A note carries its related invoice in `i`, so the
 * invoice id is rebuilt from it instead of being nested (that keeps the
 * note id under `TEST_ID_MAX_LENGTH`).
 */
interface TestSeed extends DocSeed {
  v: 1;
  /** store */
  s: number;
  /** related invoice (notes only) */
  i: DocSeed | null;
}

export interface V1TestDocument extends V1Document {
  /** Always a signed `test_…` id. */
  id: string;
  test: true;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Trimmed text without control characters nor broken pairs, at most `max` units. */
const cut = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const clean = v.replace(CONTROL_CHARS, ' ').trim().slice(0, max);
  const whole = clean.replace(LONE_SURROGATE, '').trim();
  return whole || null;
};
const dateOnly = (v: unknown): string | null =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;

/** Key of the `test_` id signature: never a public constant. */
function signingKey(config: Pick<ConfigService, 'get'>, logger: Logger): Buffer {
  const own = config.get<string>(TEST_ID_SECRET_ENV)?.trim();
  const jwt = config.get<string>('JWT_SECRET')?.trim();
  const base = own ? `own:${own}` : jwt ? `jwt:${jwt}` : null;
  if (!base) {
    // Random per process: ids only verify inside it, nothing can be forged.
    logger.warn(
      `${TEST_ID_SECRET_ENV} and JWT_SECRET are missing: simulated test_ ids only resolve in this process.`,
    );
  }
  return createHash('sha256')
    .update(`vendix:api-v1-test-id:v1:${base ?? randomBytes(32).toString('hex')}`)
    .digest();
}

const isText = (v: unknown, max: number): v is string | null =>
  v === null || (typeof v === 'string' && v.length > 0 && cut(v, max) === v);
const isAmount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_AMOUNT;

/** The decoded JSON as a `DocSeed`, or null if any field has another type. */
function docSeedOf(raw: unknown): DocSeed | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const ok =
    KINDS.includes(o.k as V1DocumentKind) &&
    typeof o.h === 'string' &&
    HASH_RE.test(o.h) &&
    typeof o.d === 'string' &&
    DATE_RE.test(o.d) &&
    (o.dd === null || (typeof o.dd === 'string' && DATE_RE.test(o.dd))) &&
    typeof o.c === 'string' &&
    isText(o.c, TEXT_MAX.c) &&
    isText(o.n, TEXT_MAX.n) &&
    isText(o.t, TEXT_MAX.t) &&
    isText(o.e, TEXT_MAX.e) &&
    isAmount(o.st) &&
    isAmount(o.tx) &&
    isAmount(o.tt) &&
    isText(o.cc, TEXT_MAX.cc);
  if (!ok) return null;
  return {
    k: o.k as V1DocumentKind,
    h: o.h as string,
    d: o.d as string,
    dd: o.dd as string | null,
    c: o.c as string,
    n: o.n as string | null,
    t: o.t as string | null,
    e: o.e as string | null,
    st: o.st as number,
    tx: o.tx as number,
    tt: o.tt as number,
    cc: o.cc as string | null,
  };
}

/** Full seed check: store, kind and (for notes) a valid related invoice. */
function testSeedOf(raw: unknown): TestSeed | null {
  const doc = docSeedOf(raw);
  if (!doc) return null;
  const o = raw as Record<string, unknown>;
  if (o.v !== 1 || !Number.isSafeInteger(o.s) || (o.s as number) <= 0) return null;
  const s = o.s as number;
  if (ROOT_KINDS.includes(doc.k)) {
    return o.i === null && doc.cc === null ? { v: 1, s, ...doc, i: null } : null;
  }
  const i = docSeedOf(o.i);
  if (!i || i.k !== PARENT_KIND[doc.k] || doc.n !== null || doc.t !== null || doc.e !== null) {
    return null;
  }
  return { v: 1, s, ...doc, i };
}

/** Fixed key order: the same seed always encodes to the same id. */
function canonicalSeed(s: number, doc: DocSeed, i: DocSeed | null): TestSeed {
  const pick = (d: DocSeed): DocSeed => ({
    k: d.k,
    h: d.h,
    d: d.d,
    dd: d.dd,
    c: d.c,
    n: d.n,
    t: d.t,
    e: d.e,
    st: d.st,
    tx: d.tx,
    tt: d.tt,
    cc: d.cc,
  });
  return { v: 1, s, ...pick(doc), i: i ? pick(i) : null };
}

/** Subtotal, tax and total of the body lines (approximate: a simulation). */
function totalsOf(items: unknown): { st: number; tx: number; tt: number } {
  const num = (v: unknown) => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? n : 0;
  };
  let st = 0;
  let tx = 0;
  for (const raw of Array.isArray(items) ? items : []) {
    const item = (raw ?? {}) as Record<string, unknown>;
    const base =
      num(item.quantity) * num(item.unit_price) - num(item.discount_amount);
    st += base;
    if (item.tax_amount !== undefined && item.tax_amount !== null) {
      tx += num(item.tax_amount);
    } else if (Array.isArray(item.taxes)) {
      for (const t of item.taxes as Array<Record<string, unknown>>) {
        tx +=
          t?.tax_amount !== undefined && t?.tax_amount !== null
            ? num(t.tax_amount)
            : num(t?.taxable_amount ?? base) * (num(t?.tax_rate) / 100);
      }
    }
  }
  const bound = (n: number) => Math.max(-MAX_AMOUNT, Math.min(MAX_AMOUNT, round2(n)));
  return { st: bound(st), tx: bound(tx), tt: bound(st + tx) };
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
 *
 * The id is `test_<deflated seed, base64url>.<HMAC-SHA256 tag>` signed with
 * a server secret (`API_V1_TEST_ID_SECRET`, else derived from `JWT_SECRET`
 * with its own label): nobody outside the server can forge one. A `test_` id
 * is decoded only after its length (≤ `TEST_ID_MAX_LENGTH`) and signature
 * are checked; inflating stops at `TEST_SEED_MAX_BYTES` and every seed field
 * is type-checked. Any failure is the same 404 as a missing document.
 */
@Injectable()
export class ApiV1TestModeService {
  private readonly logger = new Logger(ApiV1TestModeService.name);
  private readonly key: Buffer;

  constructor(config: ConfigService) {
    this.key = signingKey(config, this.logger);
  }

  private sign(payload: string): Buffer {
    return createHmac('sha256', this.key)
      .update(`api-v1-test-id:${payload}`)
      .digest()
      .subarray(0, SIGNATURE_BYTES);
  }

  private encodeId(seed: TestSeed): string {
    const payload = deflateRawSync(
      Buffer.from(JSON.stringify(seed), 'utf8'),
    ).toString('base64url');
    const id = `${TEST_ID_PREFIX}${payload}.${this.sign(payload).toString('base64url')}`;
    if (id.length > TEST_ID_MAX_LENGTH) {
      // Unreachable: the seed is bounded (TEXT_MAX). Never issue an id GET refuses.
      throw new Error(`Simulated id of ${id.length} characters exceeds ${TEST_ID_MAX_LENGTH}.`);
    }
    return id;
  }

  /** The seed of a genuine id, or null (never throws, never inflates a forged id). */
  private decodeId(id: unknown): TestSeed | null {
    if (
      typeof id !== 'string' ||
      id.length > TEST_ID_MAX_LENGTH ||
      !id.startsWith(TEST_ID_PREFIX)
    ) {
      return null;
    }
    const parts = id.slice(TEST_ID_PREFIX.length).split('.');
    if (parts.length !== 2) return null;
    const [payload, tag] = parts;
    if (!BASE64URL.test(payload) || !BASE64URL.test(tag)) return null;
    const given = Buffer.from(tag, 'base64url');
    const expected = this.sign(payload);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return null;
    }
    try {
      const json = inflateRawSync(Buffer.from(payload, 'base64url'), {
        maxOutputLength: TEST_SEED_MAX_BYTES,
      }).toString('utf8');
      return testSeedOf(JSON.parse(json));
    } catch {
      return null;
    }
  }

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

  /**
   * Same rule the core applies before numbering a support document: a withheld
   * amount without its concept is refused, with the same error as a live key.
   */
  assertSupportDocumentRules(dto: CreateInvoiceDto): void {
    assertSupportWithholdingDeclared(dto);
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
    const seed = canonicalSeed(
      principal.store_id,
      {
        k: 'invoice',
        h: this.hashOf(principal.store_id, 'invoice', key, body),
        d: dateOnly(dto.issue_date) ?? '1970-01-01',
        dd: dateOnly(dto.due_date),
        c: cut(dto.currency, TEXT_MAX.c) ?? 'COP',
        n: cut(dto.customer_name ?? inlineName(inline), TEXT_MAX.n),
        t: cut(dto.customer_tax_id ?? inline?.document_number, TEXT_MAX.t),
        e: cut(dto.customer_email ?? inline?.email, TEXT_MAX.e),
        ...totalsOf(dto.items),
        cc: null,
      },
      null,
    );
    return { ...this.toDocument(seed, this.encodeId(seed)), emission: this.emission() };
  }

  /**
   * Simulated support document of an already validated body. The seller is
   * the inline `supplier`; with `supplier_id` (a stored supplier, which a
   * test key never reads) its name and tax id are null.
   */
  supportDocument(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    key: string,
    body: Record<string, unknown>,
    dto: CreateInvoiceDto,
    supplier?: { name?: string; tax_id?: string; email?: string },
  ): V1TestDocument & { emission: V1Emission } {
    const seed = canonicalSeed(
      principal.store_id,
      {
        k: 'support_document',
        h: this.hashOf(principal.store_id, 'support_document', key, body),
        d: dateOnly(dto.issue_date) ?? '1970-01-01',
        dd: dateOnly(dto.due_date),
        c: cut(dto.currency, TEXT_MAX.c) ?? 'COP',
        n: cut(supplier?.name, TEXT_MAX.n),
        t: cut(supplier?.tax_id, TEXT_MAX.t),
        e: cut(supplier?.email, TEXT_MAX.e),
        ...totalsOf(dto.items),
        cc: null,
      },
      null,
    );
    return { ...this.toDocument(seed, this.encodeId(seed)), emission: this.emission() };
  }

  /**
   * Simulated note. `related` is the raw `related_invoice_id` of the body: it
   * must be a simulated invoice (a simulated support document for a
   * support adjustment note) of the same store (a test key never sees
   * live documents, like on reads), otherwise 404. The note carries the
   * customer of that invoice; its amounts are those of its own items (the
   * invoice's tax ratio applied to their subtotal), or the whole invoice
   * when the body has no items (full note).
   */
  note(
    kind: 'credit_note' | 'debit_note' | 'support_adjustment_note',
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    key: string,
    body: Record<string, unknown>,
    dto: {
      issue_date?: string;
      currency?: string;
      note_concept_code?: string;
      items?: ReadonlyArray<object>;
    },
    related: unknown,
  ): V1TestDocument & { emission: V1Emission } {
    const invoice = this.seedOf(principal, related, [PARENT_KIND[kind]!]);
    let amounts = { st: invoice.st, tx: invoice.tx, tt: invoice.tt };
    if (dto.items?.length) {
      const { st } = totalsOf(dto.items);
      const tx = invoice.st > 0 ? round2((st * invoice.tx) / invoice.st) : 0;
      amounts = { st, tx, tt: round2(st + tx) };
    }
    const seed = canonicalSeed(
      principal.store_id,
      {
        k: kind,
        h: this.hashOf(principal.store_id, kind, key, body),
        d: dateOnly(dto.issue_date) ?? invoice.d,
        dd: null,
        c: cut(dto.currency, TEXT_MAX.c) ?? invoice.c,
        n: null,
        t: null,
        e: null,
        ...amounts,
        cc: cut(dto.note_concept_code, TEXT_MAX.cc),
      },
      invoice,
    );
    return { ...this.toDocument(seed, this.encodeId(seed)), emission: this.emission() };
  }

  /** Seed of a simulated id of the key's store and of one of `kinds`, or 404. */
  private seedOf(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    id: unknown,
    kinds: readonly V1DocumentKind[],
  ): TestSeed {
    const seed = this.decodeId(id);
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
    const holder = seed.i ?? seed;
    const party: V1Party = { name: holder.n, tax_id: holder.t, email: holder.e };
    const support = isSupportKind(seed.k);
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
      customer: support ? { name: null, tax_id: null, email: null } : party,
      ...(support ? { supplier: party } : {}),
      // Rebuilt from the carried invoice: the same id the client sent.
      related_invoice_id: seed.i ? this.encodeId(canonicalSeed(seed.s, seed.i, null)) : null,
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
    const dian_response: V1DianResponse = {
      dian_status: 'accepted',
      status_code: '00',
      message: 'Simulación: documento de prueba, no se consultó a la DIAN.',
      rules: [],
      checked_at: doc.accepted_at ?? `${doc.issue_date?.slice(0, 10)}T12:00:00.000Z`,
      simulated: true,
    };
    return { ...state, dian_response };
  }

  xml(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    id: string,
    kinds: readonly V1DocumentKind[],
  ): string {
    const doc = this.find(principal, id, kinds);
    const root =
      doc.kind === 'credit_note' || doc.kind === 'support_adjustment_note'
        ? 'CreditNote'
        : doc.kind === 'debit_note'
          ? 'DebitNote'
          : 'Invoice';
    const typeTag = {
      invoice: '<cbc:InvoiceTypeCode>01</cbc:InvoiceTypeCode>',
      credit_note: '<cbc:CreditNoteTypeCode>91</cbc:CreditNoteTypeCode>',
      debit_note: '',
      support_document: '<cbc:InvoiceTypeCode>05</cbc:InvoiceTypeCode>',
      support_adjustment_note: '<cbc:CreditNoteTypeCode>95</cbc:CreditNoteTypeCode>',
    }[doc.kind];
    const support = isSupportKind(doc.kind);
    // On a support document the counterpart is the seller.
    const partyTag = support ? 'AccountingSupplierParty' : 'AccountingCustomerParty';
    const party = (support ? doc.supplier : doc.customer) ?? doc.customer;
    const money = (tag: string, v: number | null) =>
      `<cbc:${tag} currencyID="${xmlEscape(doc.currency)}">${(v ?? 0).toFixed(2)}</cbc:${tag}>`;
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<!-- ${TEST_NOTICE} -->`,
      `<${root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${root}-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">`,
      '  <cbc:UBLVersionID>UBL 2.1</cbc:UBLVersionID>',
      '  <cbc:ProfileExecutionID>2</cbc:ProfileExecutionID>',
      `  <cbc:ID>${xmlEscape(doc.number)}</cbc:ID>`,
      `  <cbc:UUID schemeName="${support ? 'CUDS' : 'CUFE'}-SHA384">${xmlEscape(doc.cufe)}</cbc:UUID>`,
      `  <cbc:IssueDate>${xmlEscape(doc.issue_date?.slice(0, 10))}</cbc:IssueDate>`,
      typeTag ? `  ${typeTag}` : null,
      `  <cbc:Note>${xmlEscape(`${TEST_WATERMARK}. ${TEST_NOTICE}`)}</cbc:Note>`,
      `  <cbc:DocumentCurrencyCode>${xmlEscape(doc.currency)}</cbc:DocumentCurrencyCode>`,
      `  <cac:${partyTag}><cac:Party>`,
      `    <cac:PartyName><cbc:Name>${xmlEscape(party.name)}</cbc:Name></cac:PartyName>`,
      `    <cac:PartyTaxScheme><cbc:CompanyID>${xmlEscape(party.tax_id)}</cbc:CompanyID></cac:PartyTaxScheme>`,
      `  </cac:Party></cac:${partyTag}>`,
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
    const title = {
      invoice: 'Factura electrónica de venta',
      credit_note: 'Nota crédito electrónica',
      debit_note: 'Nota débito electrónica',
      support_document: 'Documento soporte electrónico',
      support_adjustment_note: 'Nota de ajuste al documento soporte',
    }[doc.kind];
    const support = isSupportKind(doc.kind);
    const party = (support ? doc.supplier : doc.customer) ?? doc.customer;
    const pdf = buildPdf([
      `${title} · ${TEST_WATERMARK}`,
      `Número: ${doc.number}`,
      `Fecha de emisión: ${doc.issue_date?.slice(0, 10) ?? ''}`,
      `${support ? 'Proveedor' : 'Cliente'}: ${party.name ?? ''}  ${party.tax_id ?? ''}`,
      `Subtotal: ${doc.subtotal ?? 0}  Impuestos: ${doc.tax_total ?? 0}  Total: ${doc.total ?? 0} ${doc.currency ?? ''}`,
      `${support ? 'CUDS' : 'CUFE'}: ${doc.cufe?.slice(0, 48) ?? ''}`,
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
