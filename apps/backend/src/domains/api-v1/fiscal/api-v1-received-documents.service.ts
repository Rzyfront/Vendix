import { createHash } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { ManualReceivedDocumentDto } from '../../received-documents/dto/received-document.dto';
import {
  ReceivedDocumentsContext,
  ReceivedDocumentsService,
} from '../../received-documents/received-documents.service';
import { ReceivedDocumentParserService } from '../../received-documents/services/received-document-parser.service';
import {
  operationalValidationStatus,
  receivedDocumentValidationSnapshot,
} from '../../received-documents/services/received-document-validation';
import { ReceivedDocumentsContextService } from '../../received-documents/services/received-documents-context.service';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import type { ApiKeyEnvironment } from '../../store/integrations/api-keys/api-key.constants';
import { V1ReceivedQueryDto, V1ReceivedXmlDto } from '../dto/api-v1-received.dto';
import { parseLiveId } from './api-v1-fiscal.util';
import { canonicalJson } from './api-v1-idempotency.service';
import { TEST_ID_PREFIX } from './api-v1-test-mode.service';
import { validateV1Body, validationError } from './api-v1-validation';

const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);
const iso = (v: unknown): string | null =>
  v ? new Date(v as string).toISOString() : null;
const day = (v: unknown): string | null => (v ? iso(v)!.slice(0, 10) : null);

/**
 * Public shape of a supplier document received over `/v1`. A contract like
 * `V1Document`: fields are only added. Never exposes the stored files, the
 * raw payload nor the internal metadata.
 */
export interface V1ReceivedDocument {
  /** Integer for real documents; `test_rcv_…` string for simulated ones. */
  id: number | string;
  environment: ApiKeyEnvironment;
  /** `true` only on simulations: nothing was stored. */
  test: boolean;
  /** `invoice`, `credit_note`, `debit_note` or `non_electronic`. */
  document_type: string;
  number: string | null;
  /** CUFE/CUDE of the supplier's document, when it has one. */
  cufe: string | null;
  issuer: { tax_id: string | null; name: string | null };
  receiver: { tax_id: string | null; name: string | null };
  issue_date: string | null;
  due_date: string | null;
  currency: string | null;
  subtotal: number | null;
  tax_total: number | null;
  total: number | null;
  /** Reception: `processing`, `ready`, `pending_ocr`, `duplicate` or `error`. */
  reception_status: string | null;
  /** Structural/arithmetic validation: `valid`, `needs_review`, `invalid`; `not_checked` on JSON simulations. */
  validation_status: string | null;
  /** Review by the store: `pending` or `reviewed`. */
  review_status: string | null;
  /** `api` (XML over `/v1`), `manual` (structured), `email`, `automated`… */
  source_channel: string | null;
  created_at: string | null;
}

export function toV1ReceivedDocument(row: Record<string, any>): V1ReceivedDocument {
  return {
    id: row.id,
    environment: 'live',
    test: false,
    document_type: row.document_type,
    number: row.invoice_number ?? null,
    cufe: row.document_key ?? null,
    issuer: { tax_id: row.issuer_tax_id ?? null, name: row.issuer_name ?? null },
    receiver: { tax_id: row.receiver_tax_id ?? null, name: row.receiver_name ?? null },
    issue_date: day(row.issue_date),
    due_date: day(row.due_date),
    currency: row.currency ?? null,
    subtotal: num(row.subtotal_amount),
    tax_total: num(row.tax_amount),
    total: num(row.total_amount),
    reception_status: row.processing_status ?? null,
    validation_status: row.validation_status ?? null,
    review_status: row.review_status ?? null,
    source_channel: row.source_channel ?? null,
    created_at: iso(row.created_at),
  };
}

export interface V1ReceptionResult {
  document: V1ReceivedDocument;
  /** `true` = the same document was already received: nothing new was stored. */
  duplicate: boolean;
}

/** XML body (`xml` / `xml_base64`) vs the structured (already parsed) one. */
const isXmlBody = (body: unknown): boolean =>
  !!body &&
  typeof body === 'object' &&
  !Array.isArray(body) &&
  ('xml' in body || 'xml_base64' in body);

/**
 * Supplier invoices received over `/v1/received-invoices` (post-pilot F3).
 * Thin over the reception inbox (`ReceivedDocumentsService`): the same
 * parser, validations, deduplication and statuses the store panel uses.
 *
 *  - Deduplication is the inbox's own: by CUFE when the document has one,
 *    otherwise by supplier NIT + type + number + issue date, inside the
 *    store's fiscal entity. Same identity and same facts → the existing
 *    document (`duplicate: true`); same identity with other facts → 409.
 *  - Isolation: the context comes from the key's store; reads filter by it.
 *  - No accounting: reception never posts (the store reviews and posts later).
 *  - Test keys get stateless simulations: same structural validation (422),
 *    nothing stored, no supplier, no DIAN event, no accounting.
 */
@Injectable()
export class ApiV1ReceivedDocumentsService {
  constructor(
    private readonly received: ReceivedDocumentsService,
    private readonly contexts: ReceivedDocumentsContextService,
    private readonly parser: ReceivedDocumentParserService,
    private readonly prisma: GlobalPrismaService,
  ) {}

  notFound(): VendixHttpException {
    return new VendixHttpException(ErrorCodes.API_V1_DOCUMENT_NOT_FOUND);
  }

  async create(principal: ApiKeyPrincipal, body: unknown): Promise<V1ReceptionResult> {
    if (isXmlBody(body)) {
      const dto = await validateV1Body(V1ReceivedXmlDto, body);
      const xml = this.xmlBytes(dto);
      const fileName = dto.file_name ?? 'documento.xml';
      return principal.environment === 'test'
        ? this.simulateXml(principal, xml)
        : this.importXml(xml, fileName);
    }
    const dto = await validateV1Body(ManualReceivedDocumentDto, body);
    return principal.environment === 'test'
      ? this.simulateStructured(principal, dto)
      : this.createStructured(dto);
  }

  async list(principal: ApiKeyPrincipal, rawQuery: Record<string, unknown>) {
    const query = await validateV1Body(V1ReceivedQueryDto, rawQuery ?? {});
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // Simulations are never stored, and a test key sees no real document.
    if (principal.environment !== 'live') return { data: [], total: 0, page, limit };
    const ctx = await this.contexts.resolveStore();
    const r = await this.received.list(ctx, {
      page,
      limit,
      processing_status: query.reception_status,
      review_status: query.review_status,
      search: query.search,
    } as never);
    return {
      data: r.data.map((row) => toV1ReceivedDocument(row as Record<string, any>)),
      total: r.total,
      page,
      limit,
    };
  }

  async get(principal: ApiKeyPrincipal, rawId: string): Promise<V1ReceivedDocument> {
    if (principal.environment !== 'live') throw this.notFound();
    const id = await parseLiveId(rawId);
    const ctx = await this.contexts.resolveStore();
    return toV1ReceivedDocument(await this.findOne(ctx, id));
  }

  // ─── Live ────────────────────────────────────────────────────

  private async importXml(xml: Buffer, fileName: string): Promise<V1ReceptionResult> {
    const ctx = await this.contexts.resolveStore();
    const file = {
      fieldname: 'file',
      originalname: fileName,
      encoding: '7bit',
      mimetype: 'application/xml',
      size: xml.length,
      buffer: xml,
    } as Express.Multer.File;
    const outcome = await this.mapErrors(
      () => this.received.importXmlWithOutcome(ctx, file, 'api'),
      'xml',
    );
    if (outcome.outcome === 'duplicate_other_store') {
      throw new VendixHttpException(ErrorCodes.API_V1_RECEIVED_DOCUMENT_OTHER_STORE);
    }
    return {
      document: toV1ReceivedDocument(outcome.document as Record<string, any>),
      duplicate: !outcome.created,
    };
  }

  private async createStructured(dto: ManualReceivedDocumentDto): Promise<V1ReceptionResult> {
    const ctx = await this.contexts.resolveStore();
    const before = await this.findSameIdentity(ctx, dto);
    const result = (await this.mapErrors(
      () => this.received.createManual(ctx, dto),
      'body',
    )) as Record<string, any>;
    if (result.outcome === 'duplicate_other_store') {
      throw new VendixHttpException(ErrorCodes.API_V1_RECEIVED_DOCUMENT_OTHER_STORE);
    }
    return {
      document: toV1ReceivedDocument(result),
      duplicate: before != null && before === result.id,
    };
  }

  /**
   * Id of the document of this fiscal entity with the same `idempotency_key`
   * the inbox deduplicates by (`key:<cufe>` or `doc:<sha256>`), before creating.
   * `createManual` answers the existing document on a duplicate without
   * saying so; querying the unique `idempotency_key` matches `ReceivedDocumentsService`
   * 1-to-1 and avoids false negatives when keyed and unkeyed rows coexist.
   */
  private async findSameIdentity(
    ctx: ReceivedDocumentsContext,
    dto: ManualReceivedDocumentDto,
  ): Promise<number | null> {
    const idempotency_key = this.manualIdempotencyKey(dto);
    const row = await this.prisma.received_documents.findFirst({
      where: {
        organization_id: ctx.organization_id,
        accounting_entity_id: ctx.accounting_entity_id,
        idempotency_key,
      },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  private manualIdempotencyKey(dto: ManualReceivedDocumentDto): string {
    const key = dto.document_key?.trim().toLowerCase();
    if (key) {
      return key.length <= 128
        ? `key:${key}`
        : `key:${createHash('sha256').update(key, 'utf8').digest('hex')}`;
    }
    const identity = [
      dto.issuer_tax_id.trim().toLowerCase(),
      dto.document_type,
      dto.invoice_number.trim().toLowerCase(),
      dto.issue_date.slice(0, 10),
    ].join('|');
    return `doc:${createHash('sha256').update(identity, 'utf8').digest('hex')}`;
  }

  private async findOne(ctx: ReceivedDocumentsContext, id: number) {
    try {
      return (await this.received.findOne(ctx, id)) as Record<string, any>;
    } catch (err) {
      if (err instanceof NotFoundException) throw this.notFound();
      throw err;
    }
  }

  /**
   * The inbox answers Nest exceptions meant for the panel; `/v1` answers its
   * stable codes: unreadable XML → 422 by field, same identity with other
   * facts → 409 `API_V1_RECEIVED_DOCUMENT_CONFLICT`.
   */
  private async mapErrors<T>(run: () => Promise<T>, field: string): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof VendixHttpException) throw err;
      if (err instanceof ConflictException) {
        throw new VendixHttpException(ErrorCodes.API_V1_RECEIVED_DOCUMENT_CONFLICT);
      }
      if (err instanceof BadRequestException) {
        throw validationError({ [field]: [this.messageOf(err)] });
      }
      throw err;
    }
  }

  private messageOf(err: BadRequestException): string {
    const r = err.getResponse() as string | { message?: string | string[] };
    const m = typeof r === 'string' ? r : r?.message;
    return (Array.isArray(m) ? m.join('; ') : m) || err.message;
  }

  private xmlBytes(dto: V1ReceivedXmlDto): Buffer {
    const hasXml = typeof dto.xml === 'string';
    const hasB64 = typeof dto.xml_base64 === 'string';
    if (hasXml === hasB64) {
      throw validationError({ xml: ['Envía exactamente uno de xml o xml_base64.'] });
    }
    const bytes = hasXml
      ? Buffer.from(dto.xml!, 'utf8')
      : Buffer.from(dto.xml_base64!, 'base64');
    if (!bytes.length) throw validationError({ xml: ['El XML está vacío.'] });
    return bytes;
  }

  // ─── Test keys (simulation) ─────────────────────────────────

  private simulatedId(principal: Pick<ApiKeyPrincipal, 'store_id'>, seed: string): string {
    const hash = createHash('sha256')
      .update(`api-v1-received:${principal.store_id}:${seed}`)
      .digest('hex');
    return `${TEST_ID_PREFIX}rcv_${hash.slice(0, 24)}`;
  }

  private simulateXml(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    xml: Buffer,
  ): V1ReceptionResult {
    let parsed: ReturnType<ReceivedDocumentParserService['parseDetailed']>;
    try {
      parsed = this.parser.parseDetailed(xml.toString('utf8'));
    } catch (err) {
      if (err instanceof BadRequestException) {
        throw validationError({ xml: [this.messageOf(err)] });
      }
      throw err;
    }
    const n = parsed.normalized;
    const now = new Date().toISOString();
    return {
      duplicate: false,
      document: {
        id: this.simulatedId(principal, createHash('sha256').update(xml).digest('hex')),
        environment: 'test',
        test: true,
        document_type: n.document_type,
        number: n.invoice_number ?? null,
        cufe: n.document_key?.toLowerCase() ?? null,
        issuer: { tax_id: n.issuer_tax_id ?? null, name: n.issuer_name ?? null },
        receiver: { tax_id: n.receiver_tax_id ?? null, name: n.receiver_name ?? null },
        issue_date: n.issue_date ?? null,
        due_date: n.due_date ?? null,
        currency: n.currency ?? null,
        subtotal: num(n.subtotal_amount),
        tax_total: num(n.tax_amount),
        total: num(n.total_amount),
        reception_status: 'ready',
        validation_status: operationalValidationStatus(
          receivedDocumentValidationSnapshot(n.validation),
        ),
        review_status: 'pending',
        source_channel: 'api',
        created_at: now,
      },
    };
  }

  private simulateStructured(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    dto: ManualReceivedDocumentDto,
  ): V1ReceptionResult {
    const fields: Record<string, string[]> = {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dto.issue_date)) {
      fields.issue_date = ['issue_date debe tener formato YYYY-MM-DD.'];
    }
    if (dto.due_date && !/^\d{4}-\d{2}-\d{2}$/.test(dto.due_date)) {
      fields.due_date = ['due_date debe tener formato YYYY-MM-DD.'];
    }
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      fields.items = ['Envía al menos un ítem en items.'];
    } else if (dto.items.some((it) => !(Number(it.quantity) > 0))) {
      fields.items = ['La cantidad (quantity) de cada ítem debe ser mayor a cero.'];
    }
    if (Object.keys(fields).length) throw validationError(fields);

    const now = new Date().toISOString();
    return {
      duplicate: false,
      document: {
        id: this.simulatedId(principal, canonicalJson(dto)),
        environment: 'test',
        test: true,
        document_type: dto.document_type,
        number: dto.invoice_number.trim(),
        cufe: dto.document_key?.trim().toLowerCase() ?? null,
        issuer: { tax_id: dto.issuer_tax_id.trim(), name: dto.issuer_name.trim() },
        receiver: { tax_id: dto.receiver_tax_id.trim(), name: dto.receiver_name.trim() },
        issue_date: dto.issue_date.slice(0, 10),
        due_date: dto.due_date?.slice(0, 10) ?? null,
        currency: dto.currency,
        subtotal: num(dto.subtotal_amount),
        tax_total: num(dto.tax_amount),
        total: num(dto.total_amount),
        reception_status: 'ready',
        validation_status: 'not_checked',
        review_status: 'pending',
        source_channel: 'manual',
        created_at: now,
      },
    };
  }
}
