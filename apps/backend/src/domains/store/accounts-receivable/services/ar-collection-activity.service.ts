import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { resolveStoreTimezone } from '../../../../common/utils/store-timezone.util';
import { CreateCollectionActivityDto } from '../dto/create-collection-activity.dto';
import {
  ContactFrequencyBlockReason,
  ContactWindowBlockReason,
  PriorContact,
  evaluateContactFrequency,
  evaluateContactWindow,
  startOfLocalWeek,
} from '../utils/ley-2300-contact-policy.util';

/** Margen para relojes desfasados: un contacto «de ahora» no se rechaza como futuro. */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

export interface CustomerContactPolicy {
  /** ¿Puede la tienda contactar al cliente en este momento? */
  window: {
    allowed: boolean;
    reason: ContactWindowBlockReason | null;
    next_allowed_at: Date;
  };
  /** Contactos salientes de esta semana (gestiones y recordatorios automáticos). */
  contacted_today: boolean;
  week_channels: string[];
}

/**
 * QUI-1113 (FQ8) — Gestiones de cobro de cartera.
 *
 * Cada gestión guarda fecha, usuario, canal, sentido y resultado; es solo de
 * inserción. Un contacto SALIENTE se evalúa contra la Ley 2300 (horario y
 * frecuencia) y, si la incumple, se registra igual (es un hecho que ocurrió y
 * el rastro no puede perderse) pero queda marcado `outside_legal_window` con
 * su motivo. La pantalla muestra el estado legal ANTES de contactar.
 *
 * Todas las lecturas van por `StorePrismaService` (filtra por tienda): una
 * cuenta de otra tienda responde 404.
 */
@Injectable()
export class ArCollectionActivityService {
  constructor(private readonly prisma: StorePrismaService) {}

  async list(accounts_receivable_id: number) {
    const ar = await this.findReceivable(accounts_receivable_id);
    const [activities, contact_policy] = await Promise.all([
      this.prisma.ar_collection_activities.findMany({
        where: { accounts_receivable_id },
        orderBy: [{ contacted_at: 'desc' }, { id: 'desc' }],
        include: {
          created_by: { select: { id: true, first_name: true, last_name: true } },
        },
      }),
      this.contactPolicy(ar.store_id, ar.customer_id, new Date()),
    ]);

    return {
      activities: activities.map(({ created_by, ...row }) => ({
        ...row,
        created_by: created_by
          ? {
              id: created_by.id,
              name: `${created_by.first_name ?? ''} ${created_by.last_name ?? ''}`.trim(),
            }
          : null,
      })),
      contact_policy,
    };
  }

  async create(accounts_receivable_id: number, dto: CreateCollectionActivityDto, user_id: number) {
    const ar = await this.findReceivable(accounts_receivable_id);
    const now = new Date();
    const contacted_at = dto.contacted_at ? new Date(dto.contacted_at) : now;
    if (contacted_at.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) {
      throw new BadRequestException('La fecha del contacto no puede ser futura.');
    }
    if (dto.result === 'promise_to_pay' && !dto.promise_date) {
      throw new BadRequestException('Indica la fecha en que el cliente se compromete a pagar.');
    }

    const direction = dto.direction ?? 'outbound';
    let legal_reason: ContactWindowBlockReason | ContactFrequencyBlockReason | null = null;
    if (direction === 'outbound') {
      const timezone = await resolveStoreTimezone(this.prisma, ar.store_id);
      const window = evaluateContactWindow(contacted_at, timezone);
      if (!window.allowed) {
        legal_reason = window.reason;
      } else {
        const prior = await this.priorOutboundContacts(ar.store_id, ar.customer_id, contacted_at, timezone);
        legal_reason = evaluateContactFrequency(prior, contacted_at, timezone, dto.channel).reason;
      }
    }

    return this.prisma.ar_collection_activities.create({
      data: {
        store_id: ar.store_id,
        organization_id: ar.organization_id,
        accounts_receivable_id,
        channel: dto.channel,
        direction,
        result: dto.result,
        notes: dto.notes?.trim() || null,
        contacted_at,
        promise_date: dto.result === 'promise_to_pay' && dto.promise_date ? new Date(dto.promise_date) : null,
        promise_amount: dto.result === 'promise_to_pay' ? (dto.promise_amount ?? null) : null,
        outside_legal_window: legal_reason !== null,
        legal_window_reason: legal_reason,
        created_by_user_id: user_id,
      },
    });
  }

  /** Estado legal de contacto del cliente en `now` (horario y frecuencia). */
  async contactPolicy(store_id: number, customer_id: number, now: Date): Promise<CustomerContactPolicy> {
    const timezone = await resolveStoreTimezone(this.prisma, store_id);
    const prior = await this.priorOutboundContacts(store_id, customer_id, now, timezone);
    const window = evaluateContactWindow(now, timezone);
    const sameDay = evaluateContactFrequency(prior, now, timezone, '__probe__');
    return {
      window: {
        allowed: window.allowed,
        reason: window.reason,
        next_allowed_at: window.next_allowed_at,
      },
      contacted_today: sameDay.reason === 'already_contacted_today',
      week_channels: [...new Set(prior.map((c) => c.channel))],
    };
  }

  /**
   * Contactos salientes al cliente en la semana local de `until`: gestiones
   * manuales de esta tienda y correos automáticos de recordatorio de cuotas.
   */
  async priorOutboundContacts(
    store_id: number,
    customer_id: number,
    until: Date,
    timezone: string,
  ): Promise<PriorContact[]> {
    const since = startOfLocalWeek(until, timezone);
    // Sin scope pero con `store_id` explícito: el job de recordatorios corre
    // fuera de un request (sin contexto de tienda) y reutiliza esta consulta.
    const db = this.prisma.withoutScope();
    const [manual, reminders] = await Promise.all([
      db.ar_collection_activities.findMany({
        where: {
          store_id,
          direction: 'outbound',
          contacted_at: { gte: since, lte: until },
          accounts_receivable: { customer_id },
        },
        select: { contacted_at: true, channel: true },
      }),
      db.credit_installment_reminder_logs.findMany({
        where: {
          store_id,
          channel: 'email',
          sent_at: { gte: since, lte: until },
          installment: { orders: { customer_id } },
        },
        select: { sent_at: true },
      }),
    ]);
    return [
      ...manual,
      ...reminders
        .filter((r): r is { sent_at: Date } => r.sent_at !== null)
        .map((r) => ({ contacted_at: r.sent_at, channel: 'email' })),
    ];
  }

  private async findReceivable(id: number) {
    const ar = await this.prisma.accounts_receivable.findFirst({
      where: { id },
      select: { id: true, store_id: true, organization_id: true, customer_id: true },
    });
    if (!ar) throw new NotFoundException(`Cuenta por cobrar #${id} no encontrada`);
    return ar;
  }
}
