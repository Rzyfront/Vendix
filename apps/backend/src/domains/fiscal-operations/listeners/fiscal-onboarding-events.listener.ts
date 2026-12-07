import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import {
  FISCAL_ONBOARDING_EVENT_TYPES,
  FISCAL_ONBOARDING_TRANSITION_EVENT,
  FiscalOnboardingTransitionEvent,
} from '@common/constants/fiscal-onboarding-events';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

/**
 * Persiste cada transición del onboarding fiscal en `fiscal_onboarding_events`
 * (QUI-1081). Append-only: solo inserta; la tabla bloquea UPDATE/DELETE.
 *
 * Doble nivel según `fiscal_scope`: el alcance se lee de la organización AL
 * MOMENTO del evento, así el historial conserva si la transición fue de una
 * configuración de tienda o de organización aunque el alcance cambie después.
 *
 * Usa el cliente global porque también se dispara desde jobs (sondeo del set de
 * pruebas) sin contexto de tienda; organization_id y store_id van explícitos.
 * Nunca rompe el flujo que lo originó: cualquier fallo solo se registra.
 */
@Injectable()
export class FiscalOnboardingEventsListener {
  private readonly logger = new Logger(FiscalOnboardingEventsListener.name);

  constructor(private readonly prisma: GlobalPrismaService) {}

  @OnEvent(FISCAL_ONBOARDING_TRANSITION_EVENT, { async: true })
  async handle(event: FiscalOnboardingTransitionEvent): Promise<boolean> {
    try {
      if (
        !event?.organization_id ||
        !FISCAL_ONBOARDING_EVENT_TYPES.includes(event.event_type)
      ) {
        this.logger.warn(
          `Transición de onboarding fiscal descartada por datos inválidos: ${JSON.stringify(
            { event_type: event?.event_type, organization_id: event?.organization_id },
          )}`,
        );
        return false;
      }

      const organization = await this.prisma.organizations.findUnique({
        where: { id: event.organization_id },
        select: { fiscal_scope: true },
      });
      if (!organization) {
        this.logger.warn(
          `Transición ${event.event_type} descartada: la organización ${event.organization_id} no existe`,
        );
        return false;
      }

      await this.prisma.fiscal_onboarding_events.create({
        data: {
          organization_id: event.organization_id,
          store_id: event.store_id ?? null,
          fiscal_scope: organization.fiscal_scope,
          accounting_entity_id: event.accounting_entity_id ?? null,
          event_type: event.event_type,
          dian_configuration_id: event.dian_configuration_id ?? null,
          configuration_type: event.configuration_type ?? null,
          invoice_resolution_id: event.invoice_resolution_id ?? null,
          actor_user_id: event.actor_user_id ?? null,
          actor_source: event.actor_source ?? 'system',
          payload: (event.payload ?? undefined) as
            | Prisma.InputJsonValue
            | undefined,
        },
      });
      return true;
    } catch (error) {
      this.logger.error(
        `No se pudo registrar ${event?.event_type} del onboarding fiscal (org ${event?.organization_id}, tienda ${event?.store_id ?? '-'}): ${(error as Error).message}`,
        (error as Error).stack,
      );
      return false;
    }
  }
}
