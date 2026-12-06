import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import type { ApiKeyEnvironment } from '../../store/integrations/api-keys/api-key.constants';
import { RegisterDianEventDto } from '../../store/invoicing/dto/register-dian-event.dto';
import { DIAN_EVENT_LABELS } from '../../store/invoicing/providers/dian-direct/constants/dian-endpoints';
import {
  DIAN_EVENT_STATUS,
  DianEventsService,
} from '../../store/invoicing/services/dian-events.service';
import { ApiV1DocumentsService } from './api-v1-documents.service';
import { ApiV1FiscalEnvironmentService } from './api-v1-fiscal-environment.service';
import { parseLiveId } from './api-v1-fiscal.util';
import { canonicalJson } from './api-v1-idempotency.service';
import { TEST_CUFE_PREFIX, TEST_ID_PREFIX, ApiV1TestModeService } from './api-v1-test-mode.service';
import { validateV1Body } from './api-v1-validation';

const iso = (v: unknown): string | null =>
  v ? new Date(v as string).toISOString() : null;

/**
 * Public shape of a RADIAN event (`dian_document_events`). A contract like
 * `V1Document`: fields are only added. Never exposes the signed request nor
 * the DIAN response XML.
 */
export interface V1DocumentEvent {
  /** Integer for real events; `test_evt_…` string for simulated ones. */
  id: number | string;
  invoice_id: number | string;
  environment: ApiKeyEnvironment;
  /** `true` only on simulations: nothing was signed, stored nor sent. */
  test: boolean;
  event_code: string;
  event_name: string | null;
  /** `pending`, `accepted`, `rejected` (by the DIAN) or `error` (no answer). */
  status: string;
  event_number: string | null;
  cude: string | null;
  referenced_cufe: string | null;
  dian_status_code: string | null;
  dian_status_message: string | null;
  issued_at: string | null;
  created_at: string | null;
}

export function toV1DocumentEvent(row: Record<string, any>): V1DocumentEvent {
  return {
    id: row.id,
    invoice_id: row.invoice_id,
    environment: 'live',
    test: false,
    event_code: row.event_code,
    event_name: DIAN_EVENT_LABELS[row.event_code] ?? null,
    status: row.status,
    event_number: row.event_number ?? null,
    cude: row.cude ?? null,
    referenced_cufe: row.referenced_cufe ?? null,
    dian_status_code: row.dian_status_code ?? null,
    dian_status_message: row.dian_status_message ?? null,
    issued_at: iso(row.issued_at),
    created_at: iso(row.created_at),
  };
}

/**
 * RADIAN events of the key's invoices over `/v1/invoices/{id}/events`
 * (post-pilot F3). Thin over the ERP `DianEventsService`: same codes, same
 * rules, same `dian_document_events` rows and statuses; nothing new is
 * invented here.
 *
 *  - Isolation: the invoice is read with the store-scoped Prisma of the key's
 *    store, so an invoice of another store is 404 before any event logic.
 *  - Live keys register only when the store's DIAN configuration in use is
 *    `production` (same rule as every real `/v1` emission).
 *  - Test keys only get simulations over a simulated invoice (`test_…`):
 *    the same input validation, but no row, no consecutive, no DIAN.
 */
@Injectable()
export class ApiV1EventsService {
  constructor(
    private readonly events: DianEventsService,
    private readonly documents: ApiV1DocumentsService,
    private readonly fiscalEnvironment: ApiV1FiscalEnvironmentService,
    private readonly testMode: ApiV1TestModeService,
  ) {}

  async list(principal: ApiKeyPrincipal, rawId: string): Promise<V1DocumentEvent[]> {
    if (principal.environment === 'test') {
      // 404 unless it is a simulated invoice of this store. Simulated events
      // are never stored, so the list is always empty.
      this.testMode.find(principal, rawId, ['invoice']);
      return [];
    }
    const id = await parseLiveId(rawId);
    await this.documents.findRow(principal.environment, id, ['invoice']);
    const rows = await this.events.findByInvoice(id);
    return rows.map((r) => toV1DocumentEvent(r as Record<string, any>));
  }

  async register(
    principal: ApiKeyPrincipal,
    rawId: string,
    body: unknown,
  ): Promise<V1DocumentEvent> {
    const dto = await validateV1Body(RegisterDianEventDto, body);
    if (principal.environment === 'test') {
      const invoice = this.testMode.find(principal, rawId, ['invoice']);
      const { event_code } = this.events.validateInput(dto);
      return this.simulate(principal, invoice.id as string, invoice.cufe, event_code, dto);
    }
    const id = await parseLiveId(rawId);
    await this.documents.findRow(principal.environment, id, ['invoice']);
    // Fail before the core spends a consecutive when the input is invalid.
    this.events.validateInput(dto);
    await this.fiscalEnvironment.assertCanEmit(principal);
    const row = await this.events.register(id, dto);
    return toV1DocumentEvent(row as Record<string, any>);
  }

  /** Same request over the same invoice → same id and CUDE (dates are "now"). */
  private simulate(
    principal: Pick<ApiKeyPrincipal, 'store_id'>,
    invoiceId: string,
    cufe: string | null,
    event_code: string,
    dto: RegisterDianEventDto,
  ): V1DocumentEvent {
    const hash = createHash('sha256')
      .update(`api-v1-event:${principal.store_id}:${invoiceId}:${canonicalJson(dto)}`)
      .digest('hex');
    const now = new Date().toISOString();
    return {
      id: `${TEST_ID_PREFIX}evt_${hash.slice(0, 24)}`,
      invoice_id: invoiceId,
      environment: 'test',
      test: true,
      event_code,
      event_name: DIAN_EVENT_LABELS[event_code] ?? null,
      status: DIAN_EVENT_STATUS.ACCEPTED,
      event_number: null,
      cude: `${TEST_CUFE_PREFIX}${hash}`,
      referenced_cufe: cufe,
      dian_status_code: null,
      dian_status_message: 'Simulación de prueba: no se envió a la DIAN.',
      issued_at: now,
      created_at: now,
    };
  }
}
