import type { EventEmitter2 } from '@nestjs/event-emitter';
import { Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { isHabilitacionResolution } from '@common/interfaces/fiscal-status.interface';

/**
 * Historial append-only del onboarding fiscal (QUI-1081, hijo de QUI-680).
 *
 * Los servicios que producen una transición REAL del onboarding emiten este
 * evento; `FiscalOnboardingEventsListener` lo persiste en
 * `fiscal_onboarding_events`. Es historial, no estado: el estado actual se
 * deriva siempre de `FiscalConfigChecklistService` +
 * `FiscalProductionReadinessService`.
 */
export const FISCAL_ONBOARDING_TRANSITION_EVENT = 'fiscal.onboarding.transition';

export const FISCAL_ONBOARDING_EVENT_TYPES = [
  'configuration_started',
  'certificate_uploaded',
  'test_set_passed',
  'production_enabled',
  'production_resolution_loaded',
] as const;

export type FiscalOnboardingEventType =
  (typeof FISCAL_ONBOARDING_EVENT_TYPES)[number];

export type FiscalOnboardingEventSource = 'http' | 'job' | 'system';

export interface FiscalOnboardingTransitionEvent {
  event_type: FiscalOnboardingEventType;
  organization_id: number;
  store_id?: number | null;
  accounting_entity_id?: number | null;
  dian_configuration_id?: number | null;
  configuration_type?: string | null;
  invoice_resolution_id?: number | null;
  actor_user_id?: number | null;
  actor_source?: FiscalOnboardingEventSource;
  payload?: Record<string, unknown> | null;
}

const logger = new Logger('FiscalOnboardingEvents');

/**
 * Emite una transición del onboarding fiscal. Nunca lanza: el historial no
 * puede romper la operación que lo origina (cargar un certificado, aprobar el
 * set, pasar a producción...).
 *
 * El actor se toma del contexto de la petición en curso (solo del
 * AsyncLocalStorage, nunca del contexto estático de respaldo, que puede ser de
 * otra petición). Sin usuario, la fuente es `system`.
 */
export function emitFiscalOnboardingTransition(
  events: EventEmitter2 | null | undefined,
  event: FiscalOnboardingTransitionEvent,
): void {
  if (!events) return;
  try {
    const actor_user_id =
      event.actor_user_id ??
      RequestContextService.asyncLocalStorage.getStore()?.user_id ??
      null;
    events.emit(FISCAL_ONBOARDING_TRANSITION_EVENT, {
      ...event,
      actor_user_id,
      actor_source: event.actor_source ?? (actor_user_id ? 'http' : 'system'),
    } satisfies FiscalOnboardingTransitionEvent);
  } catch (error) {
    logger.warn(
      `No se pudo emitir ${event.event_type} (org ${event.organization_id}): ${(error as Error).message}`,
    );
  }
}

/**
 * Emite «resolución de producción cargada» para una resolución recién creada.
 * Las resoluciones de habilitación (prefijo SETP, las del set de pruebas) no
 * cuentan: no son numeración de producción.
 */
export function emitProductionResolutionLoaded(
  events: EventEmitter2 | null | undefined,
  resolution: {
    id: number;
    organization_id: number;
    store_id: number | null;
    accounting_entity_id: number | null;
    document_type: string | null;
    prefix: string | null;
    resolution_number: string | null;
    range_from: number | null;
    range_to: number | null;
    is_active?: boolean | null;
  },
  via: 'manual' | 'dian_numbering_sync',
): void {
  if (isHabilitacionResolution(resolution.prefix)) return;
  emitFiscalOnboardingTransition(events, {
    event_type: 'production_resolution_loaded',
    organization_id: resolution.organization_id,
    store_id: resolution.store_id,
    accounting_entity_id: resolution.accounting_entity_id,
    invoice_resolution_id: resolution.id,
    payload: {
      document_type: resolution.document_type,
      prefix: resolution.prefix,
      resolution_number: resolution.resolution_number,
      range_from: resolution.range_from,
      range_to: resolution.range_to,
      is_active: resolution.is_active ?? null,
      via,
    },
  });
}
