import { Injectable, Optional } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import { SuppliersService } from '../../store/inventory/suppliers/suppliers.service';
import { CreateInvoiceDto } from '../../store/invoicing/dto/create-invoice.dto';
import { InvoicingService } from '../../store/invoicing/invoicing.service';
import { lacksSupportPostalCode } from '../../store/invoicing/utils/support-document-precheck.util';
import { ManualInvoiceEmissionService } from '../../store/invoicing/manual-invoice-emission.service';
import {
  V1SupportDocumentDto,
  V1SupportSupplierDto,
} from '../dto/api-v1-support.dto';
import {
  ApiV1DocumentsService,
  toV1Document,
  V1Document,
} from './api-v1-documents.service';
import { ApiV1FiscalEnvironmentService } from './api-v1-fiscal-environment.service';
import {
  ApiV1IdempotencyService,
  IdempotencyScope,
  noteRequestIdFor,
  requestHash,
} from './api-v1-idempotency.service';
import {
  rejectReservedFields,
  toV1Emission,
  V1Emission,
} from './api-v1-fiscal.util';
import {
  ApiV1TestModeService,
  TEST_ID_MAX_LENGTH,
  TEST_ID_PREFIX,
} from './api-v1-test-mode.service';
import { FieldErrors, validateV1Body, validationError } from './api-v1-validation';
import { ApiV1WebhookEmitter } from '../webhooks/api-v1-webhook-emitter.service';

export type V1SupportKind = 'support_document' | 'support_adjustment_note';

/** Body fields `/v1` sets itself (idempotency, emission, tenant). */
const RESERVED_FIELDS = [
  'client_request_id',
  'emit_immediately',
  'store_id',
  'organization_id',
] as const;

/**
 * The support document's buyer is the key's store: no buyer fields. The core
 * snapshots the seller (the supplier) into the same `customer_*` columns, so
 * a `customer_*` in the body would overwrite the supplier's identity.
 */
const BUYER_FIELDS = [
  'customer_id',
  'inline_customer',
  'customer_name',
  'customer_tax_id',
  'customer_email',
  'customer_phone',
  'customer_document_type',
  'customer_verification_digit',
  'customer_tax_regime',
  'customer_person_type',
  'customer_fiscal_responsibilities',
  'customer_address',
] as const;
const BUYER_MESSAGE =
  'En el documento soporte el adquiriente es el comercio de la llave: los datos del vendedor van en supplier (o supplier_id).';

const SUPPLIER_FIELDS = ['supplier', 'supplier_id'] as const;

const RESOURCE = {
  support_document: 'support-documents',
  support_adjustment_note: 'support-adjustment-notes',
} as const;

type Created = { id: number; invoice_type?: string | null } & Record<string, any>;

/**
 * Support documents (purchase to a seller not obliged to invoice) and their
 * adjustment notes over `/v1` (post-pilot F1). Thin over the core, like
 * invoices: `InvoicingService.createIdempotently` creates and numbers them
 * (`invoice_type` support_document / support_adjustment_note, `supplier_id`
 * required by the core) and `ManualInvoiceEmissionService.emitCreated`
 * validates and sends them (the panel's two buttons). The DIAN outcome
 * travels in `emission`; the document exists even when the DIAN rejects it.
 *
 * Seller: `supplier_id` (a supplier of the store) or `supplier` inline. An
 * inline supplier reuses the store's supplier with the same `tax_id`, or
 * creates it with `SuppliersService.create`. The adjustment note takes the
 * supplier of its original support document (`related_invoice_id`), which
 * must be visible to the key (same store) and accepted by the DIAN (core).
 *
 * Idempotency, two barriers like invoices: the `api_v1_idempotency_keys` row
 * and the document's `client_request_id` (`noteRequestIdFor`, with the
 * resource in it, so it never collides with an invoice or a note of the
 * same key).
 *
 * Test keys only get simulations (P26): the same validation, the same
 * response shape, and nothing stored, numbered, sent nor posted to
 * accounting (no supplier is created either).
 */
@Injectable()
export class ApiV1SupportDocumentsService {
  constructor(
    private readonly invoicing: InvoicingService,
    private readonly emission: ManualInvoiceEmissionService,
    private readonly suppliers: SuppliersService,
    private readonly documents: ApiV1DocumentsService,
    private readonly environment: ApiV1FiscalEnvironmentService,
    private readonly idempotency: ApiV1IdempotencyService,
    private readonly testMode: ApiV1TestModeService,
    @Optional() private readonly webhookEvents?: ApiV1WebhookEmitter,
  ) {}

  async create(
    kind: V1SupportKind,
    principal: ApiKeyPrincipal,
    key: string,
    body: Record<string, unknown>,
  ): Promise<{ document: V1Document & { emission?: V1Emission }; replayed: boolean }> {
    return kind === 'support_document'
      ? this.createSupportDocument(principal, key, body)
      : this.createAdjustmentNote(principal, key, body);
  }

  /** Reserved, buyer and `invoice_type` fields: the same 422 for every key. */
  private shapeErrors(kind: V1SupportKind, raw: Record<string, unknown>): FieldErrors {
    const fields = rejectReservedFields(raw, RESERVED_FIELDS);
    for (const f of BUYER_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(raw, f)) fields[f] = [BUYER_MESSAGE];
    }
    if (raw.invoice_type !== undefined && raw.invoice_type !== kind) {
      fields.invoice_type = [
        `Por este endpoint solo se emite ${kind}. Omite invoice_type: lo fija la API.`,
      ];
    }
    return fields;
  }

  private async parseSupportDocument(raw: Record<string, unknown>) {
    const fields = this.shapeErrors('support_document', raw);
    const hasInline = raw.supplier !== undefined && raw.supplier !== null;
    const hasId = raw.supplier_id !== undefined && raw.supplier_id !== null;
    if (hasInline && hasId) {
      fields.supplier = [
        'Envía supplier (proveedor en línea) o supplier_id (proveedor existente), no ambos.',
      ];
    } else if (!hasInline && !hasId) {
      fields.supplier = [
        'El documento soporte exige el proveedor: envía supplier (en línea) o supplier_id (existente).',
      ];
    }
    if (Object.keys(fields).length) throw validationError(fields);
    const dto = await validateV1Body(V1SupportDocumentDto, {
      ...raw,
      invoice_type: 'support_document',
    });
    const { supplier, ...core } = dto;
    return { core: core as CreateInvoiceDto, supplier };
  }

  /**
   * `related` replaced by `relatedStandIn` for the DTO (a `test_` id against
   * an integer field), so test and live keys answer the same 422.
   */
  private async parseAdjustmentNote(
    raw: Record<string, unknown>,
    relatedStandIn?: number,
  ): Promise<CreateInvoiceDto> {
    const fields = this.shapeErrors('support_adjustment_note', raw);
    for (const f of SUPPLIER_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(raw, f)) {
        fields[f] = [
          'La nota de ajuste toma el proveedor del documento soporte original (related_invoice_id).',
        ];
      }
    }
    if (raw.related_invoice_id === undefined || raw.related_invoice_id === null) {
      fields.related_invoice_id = [
        'La nota de ajuste exige el documento soporte original (related_invoice_id).',
      ];
    }
    if (Object.keys(fields).length) throw validationError(fields);
    return validateV1Body(CreateInvoiceDto, {
      ...raw,
      ...(relatedStandIn !== undefined ? { related_invoice_id: relatedStandIn } : {}),
      invoice_type: 'support_adjustment_note',
    });
  }

  private scopeOf(kind: V1SupportKind, principal: ApiKeyPrincipal, key: string): IdempotencyScope {
    return {
      store_id: principal.store_id,
      environment: principal.environment,
      resource: RESOURCE[kind],
      key,
      api_key_id: principal.api_key_id,
    };
  }

  private async createSupportDocument(
    principal: ApiKeyPrincipal,
    key: string,
    body: Record<string, unknown>,
  ) {
    const raw = (body ?? {}) as Record<string, unknown>;
    const { core, supplier } = await this.parseSupportDocument(raw);
    if (principal.environment === 'test') {
      this.testMode.assertSupportDocumentRules(core);
      if (supplier) this.assertSupplierPostalCode(supplier);
      const document = this.testMode.supportDocument(principal, key, body, core, supplier);
      await this.webhookEvents?.publishSimulation(principal.store_id, document);
      return {
        document,
        replayed: false,
      };
    }
    await this.environment.assertCanEmit(principal, 'support_document');
    return this.createLive('support_document', principal, key, body, async () => ({
      ...core,
      supplier_id: core.supplier_id ?? (await this.resolveSupplier(supplier!)),
    }));
  }

  private async createAdjustmentNote(
    principal: ApiKeyPrincipal,
    key: string,
    body: Record<string, unknown>,
  ) {
    const raw = (body ?? {}) as Record<string, unknown>;
    if (principal.environment === 'test') {
      const related = raw.related_invoice_id;
      const simulated = typeof related === 'string' && related.startsWith(TEST_ID_PREFIX);
      const dto = await this.parseAdjustmentNote(raw, simulated ? 1 : undefined);
      // An integer id is a stored (live) document: a test key never sees it.
      if (!simulated || (related as string).length > TEST_ID_MAX_LENGTH) {
        throw this.documents.notFound();
      }
      const document = this.testMode.note('support_adjustment_note', principal, key, body, dto, related);
      await this.webhookEvents?.publishSimulation(principal.store_id, document);
      return {
        document,
        replayed: false,
      };
    }
    const dto = await this.parseAdjustmentNote(raw);
    await this.environment.assertCanEmit(principal, 'support_document');
    // Original of another store (or not a support document) → 404, before numbering.
    const original = await this.documents.findRow(
      principal.environment,
      dto.related_invoice_id!,
      ['support_document'],
    );
    return this.createLive('support_adjustment_note', principal, key, body, async () => ({
      ...dto,
      related_invoice_id: original.id,
      supplier_id: original.supplier_id ?? undefined,
    }));
  }

  /**
   * Shared live path: idempotency row → create (numbering) → mark → emit.
   * `input` runs after the idempotency row exists, so an inline supplier is
   * only resolved (maybe created) by the request that owns the key.
   */
  private async createLive(
    kind: V1SupportKind,
    principal: ApiKeyPrincipal,
    key: string,
    body: Record<string, unknown>,
    input: () => Promise<CreateInvoiceDto>,
  ) {
    const scope = this.scopeOf(kind, principal, key);
    const start = await this.idempotency.begin(scope, requestHash(body));
    if (start.kind === 'replay') {
      const row = await this.documents.findRow(principal.environment, start.document_id, [kind]);
      return { document: toV1Document(row), replayed: true };
    }

    let created: Created;
    let replayed: boolean;
    try {
      const dto = await input();
      ({ invoice: created, replayed } = await this.invoicing.createIdempotently({
        ...dto,
        invoice_type: kind,
        client_request_id: noteRequestIdFor(scope),
      }));
    } catch (err) {
      await this.idempotency.release(start.row_id);
      throw err;
    }
    if (created.invoice_type !== kind) {
      // Unreachable by construction (the id carries the resource): never
      // answer with a document of another kind.
      await this.idempotency.release(start.row_id);
      throw new VendixHttpException(ErrorCodes.API_V1_IDEMPOTENCY_CONFLICT);
    }
    await this.idempotency.complete(start.row_id, created.id);
    if (replayed) return { document: toV1Document(created), replayed: true };

    const { invoice, emission } = await this.emission.emitCreated(created);
    return {
      document: { ...toV1Document(invoice), emission: toV1Emission(emission) },
      replayed: false,
    };
  }

  /** The DIAN requires it for a resident seller: refused before creating anything. */
  private assertSupplierPostalCode(s: V1SupportSupplierDto): void {
    if (!lacksSupportPostalCode(s, s.address?.postal_code)) return;
    throw validationError({
      'supplier.address.postal_code': [
        'El código postal del proveedor es obligatorio (6 dígitos): la DIAN lo exige a un proveedor residente en Colombia.',
      ],
    });
  }

  /** The store's supplier with this `tax_id`, or a new one with these data. */
  private async resolveSupplier(s: V1SupportSupplierDto): Promise<number> {
    const tax_id = s.tax_id.trim();
    const existing = await this.suppliers.findIdByTaxId(tax_id);
    if (existing != null) {
      await this.suppliers.completePostalCode(existing, s.address);
      return existing;
    }
    this.assertSupplierPostalCode(s);
    try {
      const created = await this.suppliers.create({
        name: s.name.trim(),
        code: `API-${tax_id}`.slice(0, 50),
        tax_id,
        document_type: s.document_type,
        verification_digit: s.verification_digit,
        email: s.email,
        phone: s.phone,
        address: s.address,
      });
      return created.id;
    } catch (err) {
      // A concurrent request (another key) created it first: the unique
      // supplier code (`API-<tax_id>`) refused this one. Reuse the winner.
      if ((err as { code?: string })?.code !== 'P2002') throw err;
      const winner = await this.suppliers.findIdByTaxId(tax_id);
      if (winner == null) throw err;
      return winner;
    }
  }
}
