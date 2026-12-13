/**
 * PlatformDianEventsService — eventos RADIAN de las facturas de plataforma
 * (QUI-1188).
 *
 * ## Dónde viven los datos
 *
 * Una factura de plataforma es una fila de `fiscal_transmissions`
 * (`source_type='platform_invoice'`), no de `invoices`; por eso sus eventos van
 * en `platform_dian_events`, ligada a la transmisión. `dian_document_events`
 * y `DianEventsService` (riel tienda) no se tocan.
 *
 * ## Qué puede hacer Vendix (decisión de alcance)
 *
 * Vendix es el EMISOR. Los eventos 030/031/032/033 los registra el comercio
 * (receptor), así que aquí solo se:
 *  - CONSULTAN en la DIAN (`GetStatusEvent`) y se guardan (`source='dian_sync'`);
 *  - registra el 034 «aceptación tácita» (`source='vendix'`) cuando las reglas
 *    de `platform-radian.rules.ts` lo permiten, reconfirmando antes en la DIAN
 *    que no haya reclamo ni aceptación expresa.
 *
 * Solo facturas de venta aceptadas con CUFE: notas y documentos soporte de
 * plataforma no admiten eventos.
 */
import { Injectable, Logger } from '@nestjs/common';

import { ErrorCodes, VendixHttpException } from '@common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { PLATFORM_TIMEZONE } from '../../../../common/constants/platform-fiscal.constants';
import { localDateString } from '../../../../common/utils/store-timezone.util';
import { onlyDigits } from '../../../../common/utils/nit.util';

import { DianDirectProvider } from '../../../store/invoicing/providers/dian-direct/dian-direct.provider';
import { DIAN_ID_TYPES } from '../../../store/invoicing/providers/dian-direct/constants/dian-document-types';
import {
  DIAN_EVENT_CODES,
  DIAN_EVENT_LABELS,
} from '../../../store/invoicing/providers/dian-direct/constants/dian-endpoints';
import { DianEventParty } from '../../../store/invoicing/providers/dian-direct/xml/ubl-application-response.builder';
import { PLATFORM_NOTE_SOURCE_TYPES } from './platform-note.helpers';
import {
  deriveRadianStatus,
  PlatformRadianStatus,
  tacitAcceptanceEligibility,
  TacitAcceptanceEligibility,
} from './platform-radian.rules';

/** Statuses persisted in `platform_dian_events.status`. */
export const PLATFORM_DIAN_EVENT_STATUS = {
  PENDING: 'pending',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  ERROR: 'error',
} as const;

/** `platform_dian_events.source`. */
export const PLATFORM_DIAN_EVENT_SOURCE = {
  /** Read from DIAN: registered by the buyer. */
  DIAN_SYNC: 'dian_sync',
  /** Issued by Vendix (034). */
  VENDIX: 'vendix',
} as const;

const PLATFORM_INVOICE_SOURCE = 'platform_invoice';

/**
 * Events this card tracks: the acceptance cycle 030-034. Each happens at most
 * once per invoice, which is what the (transmission, event_code) unique key
 * assumes. Repeatable RADIAN events (endorsements 037-039, limitations…) do not
 * apply to platform invoices — they are not traded — and are not stored.
 */
const ACCEPTANCE_CYCLE_CODES = new Set(['030', '031', '032', '033', '034']);

/** DIAN `StatusCode` of an answered, successful query. */
const DIAN_STATUS_OK = '00';

/**
 * A `pending` 034 older than this is an attempt that never finished (process
 * died mid-flight); a retry may take it over. Younger ones are in flight.
 */
const STALE_PENDING_MS = 5 * 60 * 1000;

/**
 * `cbc:Note` of the 034 (Anexo técnico RADIAN, Res. 000085/2022): the issuer's
 * sworn statement that the buyer neither accepted nor rejected the invoice within
 * the legal term after the receipt (032).
 */
export function tacitAcceptanceNote(args: {
  receipt_date: string;
  buyer_name: string;
  buyer_id: string;
}): string {
  return (
    'Manifiesto bajo la gravedad de juramento que transcurridos 3 días hábiles ' +
    `contados desde la creación del Recibo de bienes y servicios ${args.receipt_date} ` +
    `el adquirente ${args.buyer_name} identificado con NIT ${args.buyer_id} ` +
    'no manifestó expresamente la aceptación o rechazo de la referida factura en el término establecido.'
  );
}

/** `StatusCode` values that are not a DIAN verdict (transport or parse outcome). */
const NO_VERDICT_STATUS_CODES = new Set([
  'unknown',
  'PARSE_ERROR',
  'TIMEOUT',
  'NETWORK_ERROR',
  'DIAN_UNAVAILABLE',
]);

/**
 * True only when DIAN answered the 034 with a verdict: a SOAP envelope with a
 * real `StatusCode`. Presence of text alone proves nothing (a timeout yields
 * status 'unknown' and an empty response).
 */
export function hasDianVerdict(
  result: { status_code?: string | null; response_xml?: string | null } | null,
): boolean {
  const status_code = result?.status_code?.trim();
  return (
    Boolean(result?.response_xml?.includes('Envelope')) &&
    Boolean(status_code) &&
    !NO_VERDICT_STATUS_CODES.has(status_code as string)
  );
}

const EVENT_SELECT = {
  id: true,
  event_code: true,
  source: true,
  event_number: true,
  cude: true,
  referenced_cufe: true,
  status: true,
  event_date: true,
  dian_status_code: true,
  dian_status_message: true,
  issued_at: true,
  synced_at: true,
  created_at: true,
} as const;

export interface PlatformDianEventRow {
  id: number;
  event_code: string;
  source: string;
  event_number: string | null;
  cude: string | null;
  referenced_cufe: string | null;
  status: string;
  event_date: Date | null;
  dian_status_code: string | null;
  dian_status_message: string | null;
  issued_at: Date | null;
  synced_at: Date | null;
  created_at: Date | null;
}

export interface PlatformRadianSummary {
  invoice_id: number;
  document_number: string;
  cufe: string;
  status: PlatformRadianStatus;
  events: PlatformDianEventRow[];
  last_synced_at: Date | null;
  tacit_acceptance: TacitAcceptanceEligibility;
}

export interface PlatformRadianSyncResult extends PlatformRadianSummary {
  sync: { success: boolean; status_code: string; message: string };
}

interface AcceptedPlatformInvoice {
  id: number;
  organization_id: number;
  document_number: string;
  cufe: string;
  sent_at: Date | null;
  created_at: Date | null;
}

@Injectable()
export class PlatformDianEventsService {
  private readonly logger = new Logger(PlatformDianEventsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformOrg: PlatformOrgService,
    private readonly dianProvider: DianDirectProvider,
  ) {}

  /** Events stored for a platform invoice, newest first. */
  async listEvents(invoice_id: number): Promise<PlatformDianEventRow[]> {
    const invoice = await this.loadAcceptedInvoice(invoice_id);
    return this.loadEvents(invoice.id);
  }

  /** Card state: acceptance status, history and whether 034 is possible. */
  async getSummary(invoice_id: number): Promise<PlatformRadianSummary> {
    const invoice = await this.loadAcceptedInvoice(invoice_id);
    return this.buildSummary(invoice);
  }

  /**
   * «Actualizar desde la DIAN»: reads the events DIAN holds for the CUFE and
   * upserts them. A failed query keeps what was stored and reports why.
   */
  async syncFromDian(invoice_id: number): Promise<PlatformRadianSyncResult> {
    const invoice = await this.loadAcceptedInvoice(invoice_id);
    const sync = await this.pullFromDian(invoice);
    const summary = await this.buildSummary(invoice);
    // A successful query with no events leaves no row to carry `synced_at`; the
    // answer still is "DIAN was consulted now".
    const last_synced_at = sync.success ? new Date() : summary.last_synced_at;
    return { ...summary, last_synced_at, sync };
  }

  /**
   * Registers an event issued by Vendix. Only 034 (aceptación tácita): the
   * reception events are acts of the buyer.
   */
  async registerEvent(
    invoice_id: number,
    input: { event_code?: string; description?: string },
  ): Promise<PlatformDianEventRow> {
    const event_code = String(input?.event_code ?? '').trim();
    if (event_code !== DIAN_EVENT_CODES.TACIT_ACCEPTANCE) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_EVENT_007,
        `En las facturas de plataforma Vendix es el emisor: el evento ${event_code || '(vacío)'} lo registra el comercio. Vendix solo registra la aceptación tácita (034).`,
        { invoice_id, event_code, allowed: [DIAN_EVENT_CODES.TACIT_ACCEPTANCE] },
      );
    }

    const invoice = await this.loadAcceptedInvoice(invoice_id);

    // The buyer may have claimed since the last sync: confirm with DIAN first.
    // Only an answered query with DIAN's OK verdict counts as a confirmation
    // (`pullFromDian` reports any other StatusCode as a failure).
    const sync = await this.pullFromDian(invoice);
    if (!sync.success) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_EVENT_006,
        `No se pudo confirmar en la DIAN el estado de la factura ${invoice.document_number} (${sync.message}); la aceptación tácita no se registra sin esa confirmación.`,
        { invoice_id, status_code: sync.status_code },
      );
    }

    const events = await this.loadEvents(invoice.id);
    const already = events.find(
      (e) => e.event_code === event_code && e.status === PLATFORM_DIAN_EVENT_STATUS.ACCEPTED,
    );
    if (already) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_EVENT_003,
        `El evento ${event_code} (${DIAN_EVENT_LABELS[event_code]}) ya fue aceptado para la factura ${invoice.document_number}.`,
        { invoice_id, event_code, existing_event_id: already.id, existing_cude: already.cude },
      );
    }

    const today = localDateString(new Date(), PLATFORM_TIMEZONE);
    const eligibility = tacitAcceptanceEligibility(events, today);
    if (!eligibility.allowed) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_EVENT_006,
        eligibility.reason ?? 'La aceptación tácita todavía no procede.',
        { invoice_id, event_code, available_from: eligibility.available_from },
      );
    }

    // Data the XML needs, before any row exists: a document without them must
    // not leave a pending event behind.
    const customer = await this.loadCustomerParty(invoice.id);
    const referenced_date = await this.loadReferencedDate(invoice);
    const receipt = events.find(
      (e) =>
        e.event_code === DIAN_EVENT_CODES.GOODS_RECEIVED &&
        e.status === PLATFORM_DIAN_EVENT_STATUS.ACCEPTED,
    );
    const note = tacitAcceptanceNote({
      receipt_date: receipt?.event_date ? receipt.event_date.toISOString().slice(0, 10) : '',
      buyer_name: customer.legal_name,
      buyer_id: customer.document_dv
        ? `${customer.document_number}-${customer.document_dv}`
        : customer.document_number,
    });

    // Row BEFORE transmitting: its id is the event consecutive, and a retry of a
    // failed attempt reuses it so the CUDE stays stable. Claiming the row is
    // atomic so two simultaneous clicks never transmit twice.
    const previous = events.find((e) => e.event_code === event_code);
    const row = previous
      ? await this.claimForRetry(previous, invoice, event_code)
      : await this.createPending(invoice, event_code);
    const event_number = String(row.id);

    let result: Awaited<ReturnType<DianDirectProvider['sendDocumentEvent']>> | null = null;
    let failure: string | null = null;
    try {
      result = await this.runAsPlatform(invoice, `034-${row.id}`, () =>
        this.dianProvider.sendDocumentEvent({
          event_code: DIAN_EVENT_CODES.TACIT_ACCEPTANCE,
          event_number,
          generated_by: 'issuer',
          referenced_document_number: invoice.document_number,
          referenced_document_key: invoice.cufe,
          referenced_document_date: referenced_date,
          customer,
          issue_date: today,
          description: input.description,
          note,
        }),
      );
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Platform RADIAN 034 failed before SOAP (transmission=${invoice.id} event=${row.id}): ${failure}`,
      );
    }

    // "Rejected" only when DIAN actually answered with a verdict. On a timeout,
    // network error or DIAN outage the SOAP client does not throw: it returns an
    // empty raw response that `sendDocumentEvent` parses to status 'unknown'
    // (likewise a SOAP fault carries no StatusCode). The outcome is then unknown
    // — DIAN may have registered it — so it is an `error`; a retry syncs first
    // and picks up a 034 DIAN did register.
    const dian_answered = hasDianVerdict(result);
    const status = result?.success
      ? PLATFORM_DIAN_EVENT_STATUS.ACCEPTED
      : dian_answered
        ? PLATFORM_DIAN_EVENT_STATUS.REJECTED
        : PLATFORM_DIAN_EVENT_STATUS.ERROR;
    const status_message =
      result?.success || dian_answered
        ? (result?.message ?? null)
        : `Sin veredicto de la DIAN (${failure ?? result?.message ?? 'sin respuesta'}): el resultado del envío es desconocido. Al reintentar se consulta primero la DIAN.`;
    const now = new Date();

    const persisted = await this.prisma.withoutScope().platform_dian_events.update({
      where: { id: row.id },
      data: {
        dian_configuration_id: result?.dian_configuration_id ?? null,
        event_number,
        cude: result?.cude ?? null,
        referenced_cufe: invoice.cufe,
        status,
        event_date: result?.success ? new Date(`${today}T00:00:00.000Z`) : null,
        dian_status_code: result?.status_code ?? null,
        dian_status_message: status_message,
        request_xml: result?.request_xml ?? null,
        response_xml: result?.response_xml ?? null,
        issued_at: result?.success ? now : null,
        updated_at: now,
      },
      select: EVENT_SELECT,
    });

    this.logger.log(
      `Platform RADIAN 034 for transmission #${invoice.id} (${invoice.document_number}): ${status} (CUDE ${persisted.cude ?? '-'})`,
    );
    return persisted;
  }

  // ─── Private helpers ────────────────────────────────────────────────────

  /** New `pending` 034 row. A concurrent creation (unique key) is a 409. */
  private async createPending(
    invoice: AcceptedPlatformInvoice,
    event_code: string,
  ): Promise<PlatformDianEventRow> {
    try {
      return await this.prisma.withoutScope().platform_dian_events.create({
        data: {
          organization_id: invoice.organization_id,
          fiscal_transmission_id: invoice.id,
          event_code,
          source: PLATFORM_DIAN_EVENT_SOURCE.VENDIX,
          referenced_cufe: invoice.cufe,
          status: PLATFORM_DIAN_EVENT_STATUS.PENDING,
        },
        select: EVENT_SELECT,
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw this.inFlightError(invoice, event_code);
      }
      throw error;
    }
  }

  /**
   * Takes over a previous failed attempt (`rejected`/`error`, or a `pending`
   * abandoned for longer than STALE_PENDING_MS) with a conditional update, so
   * only one of two simultaneous retries wins; the other gets a 409.
   */
  private async claimForRetry(
    previous: PlatformDianEventRow,
    invoice: AcceptedPlatformInvoice,
    event_code: string,
  ): Promise<PlatformDianEventRow> {
    const now = new Date();
    const claimed = await this.prisma.withoutScope().platform_dian_events.updateMany({
      where: {
        id: previous.id,
        OR: [
          {
            status: {
              in: [PLATFORM_DIAN_EVENT_STATUS.REJECTED, PLATFORM_DIAN_EVENT_STATUS.ERROR],
            },
          },
          {
            status: PLATFORM_DIAN_EVENT_STATUS.PENDING,
            updated_at: { lt: new Date(now.getTime() - STALE_PENDING_MS) },
          },
        ],
      },
      data: { status: PLATFORM_DIAN_EVENT_STATUS.PENDING, updated_at: now },
    });
    if (claimed.count !== 1) {
      throw this.inFlightError(invoice, event_code);
    }
    return { ...previous, status: PLATFORM_DIAN_EVENT_STATUS.PENDING };
  }

  private inFlightError(invoice: AcceptedPlatformInvoice, event_code: string) {
    return new VendixHttpException(
      ErrorCodes.DIAN_EVENT_003,
      `El evento ${event_code} de la factura ${invoice.document_number} ya se está registrando en este momento. Actualice desde la DIAN en unos minutos.`,
      { invoice_id: invoice.id, event_code, in_flight: true },
    );
  }

  /**
   * Loads a platform SALES invoice accepted by DIAN with CUFE. Notes and
   * support documents of the platform rail are refused explicitly; any other id
   * is "not found" for the platform organization.
   */
  private async loadAcceptedInvoice(invoice_id: number): Promise<AcceptedPlatformInvoice> {
    const { organization_id } = await this.platformOrg.requirePlatformContext();

    const transmission = await this.prisma.withoutScope().fiscal_transmissions.findFirst({
      where: { id: invoice_id, organization_id },
      select: {
        id: true,
        organization_id: true,
        source_type: true,
        document_type: true,
        document_number: true,
        dian_status: true,
        cufe: true,
        sent_at: true,
        created_at: true,
      },
    });

    const is_platform_document =
      transmission &&
      (transmission.source_type === PLATFORM_INVOICE_SOURCE ||
        transmission.source_type === 'platform_support_document' ||
        PLATFORM_NOTE_SOURCE_TYPES.includes(transmission.source_type));
    if (!transmission || !is_platform_document) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_FIND_001,
        `La factura ${invoice_id} no pertenece a la organización plataforma ${organization_id}.`,
        { invoice_id, platform_organization_id: organization_id },
      );
    }

    if (
      transmission.source_type !== PLATFORM_INVOICE_SOURCE ||
      transmission.document_type !== 'sales_invoice'
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_DOCUMENT_UNSUPPORTED,
        `El documento ${transmission.document_number} no es una factura de venta: las notas y los documentos soporte no admiten eventos RADIAN.`,
        { invoice_id, source_type: transmission.source_type },
      );
    }

    if (transmission.dian_status !== 'accepted' || !transmission.cufe) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_EVENT_001,
        `La factura ${transmission.document_number} no está aceptada por la DIAN o no tiene CUFE; no admite eventos RADIAN.`,
        {
          invoice_id,
          dian_status: transmission.dian_status,
          has_cufe: Boolean(transmission.cufe),
        },
      );
    }

    return {
      id: transmission.id,
      organization_id: transmission.organization_id,
      document_number: transmission.document_number,
      cufe: transmission.cufe,
      sent_at: transmission.sent_at,
      created_at: transmission.created_at,
    };
  }

  private loadEvents(fiscal_transmission_id: number): Promise<PlatformDianEventRow[]> {
    return this.prisma.withoutScope().platform_dian_events.findMany({
      where: { fiscal_transmission_id },
      orderBy: { id: 'desc' },
      select: EVENT_SELECT,
    });
  }

  private async buildSummary(invoice: AcceptedPlatformInvoice): Promise<PlatformRadianSummary> {
    const events = await this.loadEvents(invoice.id);
    const synced = events
      .map((e) => e.synced_at)
      .filter((d): d is Date => d instanceof Date)
      .sort((a, b) => b.getTime() - a.getTime());
    return {
      invoice_id: invoice.id,
      document_number: invoice.document_number,
      cufe: invoice.cufe,
      status: deriveRadianStatus(events),
      events,
      last_synced_at: synced[0] ?? null,
      tacit_acceptance: tacitAcceptanceEligibility(
        events,
        localDateString(new Date(), PLATFORM_TIMEZONE),
      ),
    };
  }

  /** Queries DIAN and upserts each reported event. Never throws on a DIAN failure. */
  private async pullFromDian(
    invoice: AcceptedPlatformInvoice,
  ): Promise<PlatformRadianSyncResult['sync']> {
    let query: Awaited<ReturnType<DianDirectProvider['queryDocumentEvents']>>;
    try {
      query = await this.runAsPlatform(invoice, 'sync', () =>
        this.dianProvider.queryDocumentEvents(invoice.cufe),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Platform RADIAN sync failed (transmission=${invoice.id}): ${message}`);
      return { success: false, status_code: 'error', message };
    }

    if (!query.success) {
      return { success: false, status_code: query.status_code, message: query.message };
    }
    // An answered query with an error StatusCode (CUFE not found, credentials…)
    // says nothing about the events: same rule the 034 applies.
    if (query.status_code !== DIAN_STATUS_OK) {
      return {
        success: false,
        status_code: query.status_code,
        message: `La DIAN respondió con el código ${query.status_code}: ${query.message}`,
      };
    }

    const now = new Date();
    for (const event of query.events) {
      if (!ACCEPTANCE_CYCLE_CODES.has(event.event_code)) continue;
      const event_date = event.event_date ? new Date(`${event.event_date}T00:00:00.000Z`) : null;
      await this.prisma.withoutScope().platform_dian_events.upsert({
        where: {
          fiscal_transmission_id_event_code: {
            fiscal_transmission_id: invoice.id,
            event_code: event.event_code,
          },
        },
        create: {
          organization_id: invoice.organization_id,
          fiscal_transmission_id: invoice.id,
          dian_configuration_id: query.dian_configuration_id,
          event_code: event.event_code,
          source: PLATFORM_DIAN_EVENT_SOURCE.DIAN_SYNC,
          cude: event.cude,
          referenced_cufe: invoice.cufe,
          status: PLATFORM_DIAN_EVENT_STATUS.ACCEPTED,
          event_date,
          dian_status_code: query.status_code,
          dian_status_message: event.description,
          synced_at: now,
        },
        update: {
          // DIAN is the source of truth: an event it reports IS registered,
          // even if our own 034 attempt was left pending/error.
          status: PLATFORM_DIAN_EVENT_STATUS.ACCEPTED,
          ...(event.cude ? { cude: event.cude } : {}),
          ...(event_date ? { event_date } : {}),
          synced_at: now,
          updated_at: now,
        },
      });
    }

    return { success: true, status_code: query.status_code, message: query.message };
  }

  /**
   * Runs a DIAN call as the platform organization (ORGANIZATION scope,
   * `store_id` undefined) so `DianDirectProvider.loadConfig()` resolves the
   * platform fiscal entity — same pattern as `PlatformCreditNotesService`.
   */
  private runAsPlatform<T>(
    invoice: AcceptedPlatformInvoice,
    action: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return RequestContextService.run(
      {
        user_id: 0,
        organization_id: invoice.organization_id,
        store_id: undefined,
        is_super_admin: true,
        is_owner: false,
        app_type: 'VENDIX_ADMIN',
        roles: ['SUPER_ADMIN'],
        permissions: ['superadmin:fiscal:invoicing'],
        request_id: `platform-radian-${invoice.id}-${action}-${Date.now()}`,
      },
      fn,
    );
  }

  /** Snapshots written at emission (`fiscal_evidences.metadata.kind`). */
  private async loadSnapshots(
    fiscal_transmission_id: number,
  ): Promise<Array<Record<string, unknown>>> {
    const evidences = await this.prisma.withoutScope().fiscal_evidences.findMany({
      where: { fiscal_transmission_id, evidence_type: 'manual_support' },
      orderBy: { created_at: 'desc' },
      select: { metadata: true },
    });
    return evidences
      .map((e) => e.metadata as Record<string, unknown> | null)
      .filter((m): m is Record<string, unknown> => Boolean(m));
  }

  /** The buyer (receiver of 034) as it was snapshotted at emission. */
  private async loadCustomerParty(fiscal_transmission_id: number): Promise<DianEventParty> {
    const acquirer = (await this.loadSnapshots(fiscal_transmission_id)).find(
      (m) => m['kind'] === 'platform_acquirer_snapshot',
    );
    const document_number = onlyDigits(String(acquirer?.['tax_id'] ?? ''));
    if (!acquirer || !document_number) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_EVENT_006,
        'La factura no conserva la identificación del comercio adquirente; no se puede dirigir la aceptación tácita.',
        { fiscal_transmission_id },
      );
    }
    const dv = acquirer['tax_id_dv'] ? String(acquirer['tax_id_dv']) : undefined;
    // The snapshot records the DIAN identification type (NIT '31' in V1); older
    // snapshots without it fall back to person type / DV.
    const snapshot_type = acquirer['document_type'] ? String(acquirer['document_type']) : null;
    const is_company = snapshot_type
      ? snapshot_type === DIAN_ID_TYPES.NIT
      : acquirer['person_type'] !== '1' || Boolean(dv);
    return {
      document_type: is_company ? DIAN_ID_TYPES.NIT : DIAN_ID_TYPES.CC,
      document_number,
      document_dv: dv,
      legal_name: String(acquirer['legal_name'] ?? '') || document_number,
    };
  }

  /** `cbc:IssueDate` of the referenced invoice, `YYYY-MM-DD` in Colombia. */
  private async loadReferencedDate(invoice: AcceptedPlatformInvoice): Promise<string> {
    const snapshot = (await this.loadSnapshots(invoice.id)).find(
      (m) => m['kind'] === 'platform_invoice_snapshot',
    );
    const issue_date = snapshot?.['issue_date'];
    if (typeof issue_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(issue_date)) {
      return issue_date;
    }
    const reference =
      (typeof issue_date === 'string' && !Number.isNaN(Date.parse(issue_date))
        ? new Date(issue_date)
        : null) ??
      invoice.sent_at ??
      invoice.created_at ??
      new Date();
    return localDateString(reference, PLATFORM_TIMEZONE);
  }
}
