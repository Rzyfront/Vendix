import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import type { ApiKeyEnvironment } from '../../store/integrations/api-keys/api-key.constants';
import type { InvoiceDianStatusReport } from '../../store/invoicing/invoice-flow/invoice-flow.service';

/** Public kinds of `/v1` documents and the `invoice_type` each one maps to. */
export const V1_DOCUMENT_TYPES = {
  invoice: 'sales_invoice',
  credit_note: 'credit_note',
  debit_note: 'debit_note',
  support_document: 'support_document',
  support_adjustment_note: 'support_adjustment_note',
} as const;
export type V1DocumentKind = keyof typeof V1_DOCUMENT_TYPES;

/** Kinds whose counterpart is the seller (`supplier`), not the buyer. */
export const V1_SUPPORT_KINDS: readonly V1DocumentKind[] = [
  'support_document',
  'support_adjustment_note',
];
export const isSupportKind = (kind: V1DocumentKind) =>
  V1_SUPPORT_KINDS.includes(kind);

/** A party of a `/v1` document (buyer or seller). */
export interface V1Party {
  name: string | null;
  tax_id: string | null;
  email: string | null;
}

const KIND_BY_TYPE: Record<string, V1DocumentKind> = Object.fromEntries(
  Object.entries(V1_DOCUMENT_TYPES).map(([k, t]) => [t, k as V1DocumentKind]),
);

/** `invoice_type` values of the given kinds. */
const typesOf = (kinds: readonly V1DocumentKind[]) =>
  kinds.map((k) => V1_DOCUMENT_TYPES[k]);

const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const iso = (v: unknown): string | null =>
  v ? new Date(v as string).toISOString() : null;

/**
 * Public shape of a `/v1` document. It is a contract: fields are only added,
 * never renamed or removed without a new version. Never exposes the internal
 * row (provider responses, XML, storage keys).
 */
export interface V1Document {
  /** Integer for real documents; `test_…` string for simulated ones. */
  id: number | string;
  kind: V1DocumentKind;
  /** `live` = real document; `test` = simulation of a test key (P26). */
  environment: ApiKeyEnvironment;
  /** `true` only on simulations: no fiscal validity, never sent to the DIAN. */
  test: boolean;
  number: string | null;
  status: string | null;
  dian_status: string | null;
  cufe: string | null;
  qr_code: string | null;
  issue_date: string | null;
  due_date: string | null;
  currency: string | null;
  subtotal: number | null;
  tax_total: number | null;
  total: number | null;
  /** Buyer. On support documents the buyer is the store itself: all null. */
  customer: V1Party;
  /**
   * Seller, only on support documents and their adjustment notes (the
   * supplier not obliged to invoice). Absent on every other kind.
   */
  supplier?: V1Party;
  related_invoice_id: number | string | null;
  note_concept_code: string | null;
  sent_at: string | null;
  accepted_at: string | null;
  created_at: string | null;
}

export function toV1Document(row: Record<string, any>): V1Document {
  const kind = KIND_BY_TYPE[row.invoice_type] ?? 'invoice';
  // The core keeps the counterpart snapshot in `customer_*`; on a support
  // document that counterpart is the seller.
  const party: V1Party = {
    name: row.customer_name ?? null,
    tax_id: row.customer_tax_id ?? null,
    email: row.customer_email ?? null,
  };
  const support = isSupportKind(kind);
  return {
    id: row.id,
    kind,
    environment: 'live',
    test: false,
    number: row.invoice_number ?? null,
    status: row.status ?? null,
    dian_status: row.dian_status ?? null,
    cufe: row.cufe ?? null,
    qr_code: row.qr_code ?? null,
    issue_date: iso(row.issue_date),
    due_date: iso(row.due_date),
    currency: row.currency ?? null,
    subtotal: num(row.subtotal_amount),
    tax_total: num(row.tax_amount),
    total: num(row.total_amount),
    customer: support ? { name: null, tax_id: null, email: null } : party,
    ...(support ? { supplier: party } : {}),
    related_invoice_id: row.related_invoice_id ?? null,
    note_concept_code: row.note_concept_code ?? null,
    sent_at: iso(row.sent_at),
    accepted_at: iso(row.accepted_at),
    created_at: iso(row.created_at),
  };
}

/**
 * Public answer of the DIAN to `GET …/dian-status?refresh=true`. A contract
 * like `V1Document`: a fixed shape, never the internal report.
 */
export interface V1DianResponse {
  /** `unavailable` = the DIAN did not answer (not a rejection). */
  dian_status: InvoiceDianStatusReport['dian_status'];
  status_code: string | null;
  message: string | null;
  /** Validation rules the DIAN reported (`FAD06`…). */
  rules: Array<{ code: string; text: string; severity: string }>;
  checked_at: string;
  /** `true` only on simulations of a test key: the DIAN was not asked. */
  simulated: boolean;
}

export function toV1DianResponse(report: InvoiceDianStatusReport): V1DianResponse {
  return {
    dian_status: report.dian_status,
    status_code: report.dian_status_code ?? null,
    message: report.message ?? null,
    rules: (report.rules ?? []).map((r) => ({
      code: r.code,
      text: r.text,
      severity: r.severity,
    })),
    checked_at: report.checked_at,
    simulated: false,
  };
}

/**
 * Store-scoped reads of `/v1` documents (the request context carries the
 * key's store, so a document of another store is simply not found).
 *
 * Environment isolation (I12): every stored document is `live`. Test keys
 * only get simulations (`ApiV1TestModeService`, P26) that are never stored,
 * so a `test` key sees no stored document: lists are empty and any integer
 * id is 404.
 */
@Injectable()
export class ApiV1DocumentsService {
  constructor(private readonly prisma: StorePrismaService) {}

  notFound(): VendixHttpException {
    return new VendixHttpException(ErrorCodes.API_V1_DOCUMENT_NOT_FOUND);
  }

  /** The row (internal shape) or 404 for another store, kind or environment. */
  async findRow(
    environment: ApiKeyEnvironment,
    id: number,
    kinds: readonly V1DocumentKind[],
  ): Promise<Record<string, any>> {
    if (environment !== 'live') throw this.notFound();
    const row = await this.prisma.invoices.findFirst({
      where: {
        id,
        invoice_type: { in: typesOf(kinds) },
      },
    });
    if (!row) throw this.notFound();
    return row as Record<string, any>;
  }

  /**
   * The note of this store marked with `client_request_id` (second
   * idempotency barrier of `/v1` notes), or null.
   */
  async findByRequestId(
    client_request_id: string,
    kinds: readonly V1DocumentKind[],
  ): Promise<Record<string, any> | null> {
    const row = await this.prisma.invoices.findFirst({
      where: { client_request_id, invoice_type: { in: typesOf(kinds) } },
    });
    return (row as Record<string, any> | null) ?? null;
  }

  /**
   * Marks a just-created `/v1` note with its `client_request_id` (the
   * existing unique `(store_id, client_request_id)` index). `duplicate` means
   * another note of this store already carries it: this request lost a race
   * after an idempotency takeover. Any other failure is `failed` (the note
   * exists; the idempotency row stays the first barrier).
   */
  async markRequest(
    id: number,
    client_request_id: string,
  ): Promise<'marked' | 'duplicate' | 'failed'> {
    try {
      await this.prisma.invoices.updateMany({
        where: { id, client_request_id: null },
        data: { client_request_id },
      });
      return 'marked';
    } catch (err) {
      return (err as { code?: string })?.code === 'P2002' ? 'duplicate' : 'failed';
    }
  }

  async findXml(
    environment: ApiKeyEnvironment,
    id: number,
    kinds: readonly V1DocumentKind[],
  ): Promise<string> {
    const row = await this.findRow(environment, id, kinds);
    if (!row.xml_document) {
      throw new VendixHttpException(ErrorCodes.API_V1_XML_NOT_AVAILABLE);
    }
    return row.xml_document as string;
  }

  /** Stored DIAN state, for polling (webhooks push the same changes). */
  dianState(row: Record<string, any>) {
    return {
      id: row.id,
      kind: KIND_BY_TYPE[row.invoice_type] ?? 'invoice',
      status: row.status ?? null,
      dian_status: row.dian_status ?? null,
      transmission_status: row.transmission_status ?? null,
      cufe: row.cufe ?? null,
      sent_at: iso(row.sent_at),
      accepted_at: iso(row.accepted_at),
    };
  }
}
