import { Injectable, Logger, Optional } from '@nestjs/common';
import { CreditNotesService } from '../../store/invoicing/credit-notes/credit-notes.service';
import {
  CreateCreditNoteDto,
  CreateDebitNoteDto,
} from '../../store/invoicing/credit-notes/dto/create-credit-note.dto';
import { InvoicingService } from '../../store/invoicing/invoicing.service';
import { QueryInvoiceDto } from '../../store/invoicing/dto/query-invoice.dto';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import { V1DocumentsQueryDto } from '../dto/api-v1-fiscal.dto';
import {
  ApiV1DocumentsService,
  toV1Document,
  V1_DOCUMENT_TYPES,
  V1Document,
  V1DocumentKind,
} from './api-v1-documents.service';
import { ApiV1FiscalEnvironmentService } from './api-v1-fiscal-environment.service';
import {
  ApiV1IdempotencyService,
  noteRequestIdFor,
  requestHash,
} from './api-v1-idempotency.service';
import {
  describeEmissionError,
  rejectReservedFields,
  V1Emission,
} from './api-v1-fiscal.util';
import { validateV1Body, validationError } from './api-v1-validation';
import { ApiV1WebhookEmitter } from '../webhooks/api-v1-webhook-emitter.service';
import {
  ApiV1TestModeService,
  TEST_ID_MAX_LENGTH,
  TEST_ID_PREFIX,
} from './api-v1-test-mode.service';

export type V1NoteKind = 'credit_note' | 'debit_note';

const RESERVED_NOTE_FIELDS = ['store_id', 'organization_id'] as const;

/**
 * Credit and debit notes over `/v1` (S8, I5). They are `invoices` rows with
 * `invoice_type` credit_note / debit_note and `related_invoice_id`; the
 * existing `CreditNotesService` creates (and numbers) them and `issueNote`
 * validates and sends them to the DIAN. The related invoice must be visible
 * to the key (same store, same environment): otherwise 404.
 *
 * Idempotency of live notes has two barriers, like invoices: the
 * `api_v1_idempotency_keys` row, and the note itself marked with a
 * `client_request_id` derived from the key (`noteRequestIdFor`, existing
 * unique `(store_id, client_request_id)` index). If the first request died
 * after creating the note (or could not complete its row), the TTL takeover
 * finds the marked note and replays it instead of numbering a second one.
 *
 * Test keys only get simulations (P26): the body is validated exactly as for
 * a live key, the related invoice must be a simulated `test_` invoice of the
 * same store, and nothing is stored, numbered nor sent.
 */
@Injectable()
export class ApiV1NotesService {
  private readonly logger = new Logger(ApiV1NotesService.name);

  constructor(
    private readonly notes: CreditNotesService,
    private readonly invoicing: InvoicingService,
    private readonly documents: ApiV1DocumentsService,
    private readonly environment: ApiV1FiscalEnvironmentService,
    private readonly idempotency: ApiV1IdempotencyService,
    private readonly testMode: ApiV1TestModeService,
    // Optional: specs build the service with `new`; the app always has it.
    @Optional() private readonly webhookEvents?: ApiV1WebhookEmitter,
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

    const scope = {
      store_id: principal.store_id,
      environment: principal.environment,
      resource: kind === 'credit_note' ? ('credit-notes' as const) : ('debit-notes' as const),
      key,
      api_key_id: principal.api_key_id,
    };
    const start = await this.idempotency.begin(scope, requestHash(body));
    if (start.kind === 'replay') {
      const row = await this.documents.findRow(
        principal.environment,
        start.document_id,
        [kind],
      );
      return { document: toV1Document(row), replayed: true };
    }

    // Second barrier: a note already marked with this key (its first request
    // died before completing the row) is replayed, never numbered again.
    const request_id = noteRequestIdFor(scope);
    const prior = await this.documents.findByRequestId(request_id, [kind]);
    if (prior) {
      await this.idempotency.complete(start.row_id, prior.id);
      return { document: toV1Document(prior), replayed: true };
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

    const mark = await this.documents.markRequest(created.id, request_id);
    if (mark === 'duplicate') {
      // Another request with this key created (and marked) its note while this
      // one was in flight: answer with that note and never send this one.
      const winner = await this.documents.findByRequestId(request_id, [kind]);
      if (winner) {
        this.logger.error(
          `Duplicate /v1 ${kind} ${created.id} (store ${principal.store_id}) left as draft, not sent: the Idempotency-Key already produced ${kind} ${winner.id}. Void the draft.`,
        );
        await this.idempotency.complete(start.row_id, winner.id);
        return { document: toV1Document(winner), replayed: true };
      }
    } else if (mark === 'failed') {
      this.logger.warn(
        `Could not mark /v1 ${kind} ${created.id} (store ${principal.store_id}) with its client_request_id; the idempotency row stays the only barrier.`,
      );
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
   * every other rule answers exactly the same 422. The `test_` id itself is
   * then checked by `ApiV1TestModeService` (length cap before anything,
   * signature, bounded inflate, typed seed): any failure is the 404 of a
   * missing invoice.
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
    const oversized =
      typeof related === 'string' && related.length > TEST_ID_MAX_LENGTH;
    const dto =
      kind === 'credit_note'
        ? await validateV1Body(CreateCreditNoteDto, input)
        : await validateV1Body(CreateDebitNoteDto, input);
    // An integer id is a stored (live) invoice: a test key never sees it.
    if (!simulated || oversized) throw this.documents.notFound();
    const document = this.testMode.note(kind, principal, key, body, dto, related);
    // Test subscriptions get the events of the simulation (S4).
    await this.webhookEvents?.publishSimulation(principal.store_id, document);
    return { document, replayed: false };
  }

  /** Also lists support documents and their notes (any `/v1` kind). */
  async list(kind: V1DocumentKind, principal: ApiKeyPrincipal, query: unknown) {
    const q = await validateV1Body(V1DocumentsQueryDto, query ?? {});
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    if (principal.environment !== 'live') {
      return { data: [] as V1Document[], total: 0, page, limit };
    }
    const listQuery: QueryInvoiceDto = {
      page,
      limit,
      status: q.status,
      date_from: q.date_from,
      date_to: q.date_to,
      invoice_type: V1_DOCUMENT_TYPES[kind],
      sort_by: 'created_at',
      sort_order: 'desc',
    };
    const r = await this.invoicing.findAll(listQuery);
    return {
      data: (r.data ?? []).map(toV1Document),
      total: r.meta?.total ?? 0,
      page,
      limit,
    };
  }
}
