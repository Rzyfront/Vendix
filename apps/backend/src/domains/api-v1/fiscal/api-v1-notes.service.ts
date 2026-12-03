import { Injectable } from '@nestjs/common';
import { CreditNotesService } from '../../store/invoicing/credit-notes/credit-notes.service';
import {
  CreateCreditNoteDto,
  CreateDebitNoteDto,
} from '../../store/invoicing/credit-notes/dto/create-credit-note.dto';
import { InvoicingService } from '../../store/invoicing/invoicing.service';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import { V1DocumentsQueryDto } from '../dto/api-v1-fiscal.dto';
import {
  ApiV1DocumentsService,
  toV1Document,
  V1_DOCUMENT_TYPES,
  V1Document,
} from './api-v1-documents.service';
import { ApiV1FiscalEnvironmentService } from './api-v1-fiscal-environment.service';
import {
  ApiV1IdempotencyService,
  requestHash,
} from './api-v1-idempotency.service';
import {
  describeEmissionError,
  rejectReservedFields,
  V1Emission,
} from './api-v1-fiscal.util';
import { validateV1Body, validationError } from './api-v1-validation';
import { ApiV1TestModeService, TEST_ID_PREFIX } from './api-v1-test-mode.service';

export type V1NoteKind = 'credit_note' | 'debit_note';

const RESERVED_NOTE_FIELDS = ['store_id', 'organization_id'] as const;

/**
 * Credit and debit notes over `/v1` (S8, I5). They are `invoices` rows with
 * `invoice_type` credit_note / debit_note and `related_invoice_id`; the
 * existing `CreditNotesService` creates (and numbers) them and `issueNote`
 * validates and sends them to the DIAN. The related invoice must be visible
 * to the key (same store, same environment): otherwise 404.
 *
 * Test keys only get simulations (P26): the body is validated exactly as for
 * a live key, the related invoice must be a simulated `test_` invoice of the
 * same store, and nothing is stored, numbered nor sent.
 */
@Injectable()
export class ApiV1NotesService {
  constructor(
    private readonly notes: CreditNotesService,
    private readonly invoicing: InvoicingService,
    private readonly documents: ApiV1DocumentsService,
    private readonly environment: ApiV1FiscalEnvironmentService,
    private readonly idempotency: ApiV1IdempotencyService,
    private readonly testMode: ApiV1TestModeService,
  ) {}

  async create(
    kind: V1NoteKind,
    principal: ApiKeyPrincipal,
    key: string,
    body: Record<string, unknown>,
  ): Promise<{ document: V1Document & { emission?: V1Emission }; replayed: boolean }> {
    const reserved = rejectReservedFields(body ?? {}, RESERVED_NOTE_FIELDS);
    if (Object.keys(reserved).length) throw validationError(reserved);
    if (principal.environment === 'test') {
      return this.simulate(kind, principal, key, body);
    }
    const dto =
      kind === 'credit_note'
        ? await validateV1Body(CreateCreditNoteDto, body)
        : await validateV1Body(CreateDebitNoteDto, body);

    await this.environment.assertCanEmit(principal);
    // Related invoice of another store (or environment) → 404, before numbering.
    await this.documents.findRow(principal.environment, dto.related_invoice_id, [
      'invoice',
    ]);

    const start = await this.idempotency.begin(
      {
        store_id: principal.store_id,
        environment: principal.environment,
        resource: kind === 'credit_note' ? 'credit-notes' : 'debit-notes',
        key,
        api_key_id: principal.api_key_id,
      },
      requestHash(body),
    );
    if (start.kind === 'replay') {
      const row = await this.documents.findRow(
        principal.environment,
        start.document_id,
        [kind],
      );
      return { document: toV1Document(row), replayed: true };
    }

    let created: Record<string, any>;
    try {
      created = (
        kind === 'credit_note'
          ? await this.notes.createCreditNote(dto as CreateCreditNoteDto)
          : await this.notes.createDebitNote(dto as CreateDebitNoteDto)
      ) as Record<string, any>;
    } catch (err) {
      await this.idempotency.release(start.row_id);
      throw err;
    }
    await this.idempotency.complete(start.row_id, created.id);

    let emission: V1Emission;
    try {
      await this.notes.issueNote(created.id);
      emission = {
        attempted: true,
        success: true,
        phase: null,
        error_code: null,
        message: null,
      };
    } catch (err) {
      emission = describeEmissionError(err, 'send');
    }
    const row = await this.documents.findRow(principal.environment, created.id, [
      kind,
    ]);
    return { document: { ...toV1Document(row), emission }, replayed: false };
  }

  /**
   * Test key: the same validation as live. A `test_` related invoice is
   * validated with an integer stand-in (the DTO types it as an integer), so
   * every other rule answers exactly the same 422.
   */
  private async simulate(
    kind: V1NoteKind,
    principal: ApiKeyPrincipal,
    key: string,
    body: Record<string, unknown>,
  ) {
    const related = body?.related_invoice_id;
    const simulated =
      typeof related === 'string' && related.startsWith(TEST_ID_PREFIX);
    const input = simulated ? { ...body, related_invoice_id: 1 } : body;
    const dto =
      kind === 'credit_note'
        ? await validateV1Body(CreateCreditNoteDto, input)
        : await validateV1Body(CreateDebitNoteDto, input);
    // An integer id is a stored (live) invoice: a test key never sees it.
    if (!simulated) throw this.documents.notFound();
    return {
      document: this.testMode.note(kind, principal, key, body, dto, related),
      replayed: false,
    };
  }

  async list(kind: V1NoteKind, principal: ApiKeyPrincipal, query: unknown) {
    const q = await validateV1Body(V1DocumentsQueryDto, query ?? {});
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    if (principal.environment !== 'live') {
      return { data: [] as V1Document[], total: 0, page, limit };
    }
    const r = await this.invoicing.findAll({
      page,
      limit,
      status: q.status,
      date_from: q.date_from,
      date_to: q.date_to,
      invoice_type: V1_DOCUMENT_TYPES[kind],
      sort_by: 'created_at',
      sort_order: 'desc',
    } as any);
    return {
      data: (r.data ?? []).map(toV1Document),
      total: r.meta?.total ?? 0,
      page,
      limit,
    };
  }
}
