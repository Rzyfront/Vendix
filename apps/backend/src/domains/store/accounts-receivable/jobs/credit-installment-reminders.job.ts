import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { localCivil, resolveTimezoneCascade } from '../../../../common/utils/store-timezone.util';
import { mergeStoreSettingsWithDefaults } from '../../settings/defaults/default-store-settings';
import { ArCollectionActivityService } from '../services/ar-collection-activity.service';
import {
  evaluateContactFrequency,
  evaluateContactWindow,
  isLegalContactDay,
} from '../utils/ley-2300-contact-policy.util';

/**
 * Hora local de la tienda desde la que se envían los avisos del día. El cron
 * corre cada hora; antes de esta hora la tienda se salta (nadie recibe un
 * correo de cobro a medianoche) y el log evita repetir después.
 */
export const CREDIT_REMINDER_SEND_HOUR = 8;

/**
 * Lo más atrás que puede vencer una cuota avisable, contado desde hoy en UTC:
 * 7 días de recuperación (`customerCatchUpDays`) + 1 por la zona horaria + 1 de
 * margen.
 */
const OLDEST_DUE_DAYS = 9;

/** Solo cuotas con saldo vivo reciben aviso (pagadas/condonadas/anuladas no). */
const REMINDABLE_STATES = ['pending', 'partial'] as const;

export type CreditReminderChannel = 'staff' | 'customer';

/** Payload de `credit_installment.reminder` (una emisión por canal). */
export interface CreditInstallmentReminderEvent {
  store_id: number;
  store_name: string;
  installment_id: number;
  installment_number: number;
  installments_total: number;
  order_id: number;
  order_number: string;
  channel: CreditReminderChannel;
  days_before: number;
  /** `YYYY-MM-DD` (fecha civil, sin zona). */
  due_date: string;
  amount: number;
  installment_balance: number;
  credit_balance: number;
  customer_name: string | null;
  customer_email: string | null;
}

function pad(n: number) {
  return String(n).padStart(2, '0');
}

/** Días civiles entre dos `YYYY-MM-DD` (to - from). */
function civilDaysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * QUI-1113 · Ley 2300: el correo al cliente no sale domingos ni festivos. Un
 * aviso de esos días se recupera el siguiente día hábil: hoy cubre su propia
 * fecha y la de los días sin contacto inmediatamente anteriores.
 */
export function customerCatchUpDays(year: number, month: number, day: number): string[] {
  const days = [addDaysToCivilDate(year, month, day, 0)];
  for (let back = 1; back <= 7; back++) {
    const d = new Date(Date.UTC(year, month - 1, day - back));
    if (isLegalContactDay(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())) break;
    days.push(addDaysToCivilDate(year, month, day, -back));
  }
  return days;
}

/** `YYYY-MM-DD` de (hoy local + días). Aritmética en UTC sobre la fecha civil. */
export function addDaysToCivilDate(year: number, month: number, day: number, days: number): string {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * Recordatorios de cuotas de venta a crédito. Cada hora, por tienda activa con
 * `credit_reminders.enabled` y ya pasada la hora de envío local, y por regla
 * habilitada, busca cuotas pendientes/parciales de órdenes a crédito
 * (`payment_form = '2'`) no canceladas cuyo vencimiento es hoy local +
 * `days_before`, y emite `credit_installment.reminder` UNA sola vez por regla
 * y canal: el log tiene índice único (installment_id, rule_key, channel).
 *
 * QUI-1113 · Ley 2300 (solo el canal `customer`; la campana interna no es
 * contacto con el deudor): el correo sale únicamente en horario legal (lunes a
 * viernes 7:00-19:00, sábados 8:00-15:00, nunca domingos ni festivos), nunca
 * si el cliente ya fue contactado hoy (tampoco dos veces en la misma ejecución), ni si esta semana se le contactó por
 * otro canal. Lo de domingos y festivos se recupera el siguiente día hábil.
 */
@Injectable()
export class CreditInstallmentRemindersJob {
  private readonly logger = new Logger(CreditInstallmentRemindersJob.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly collectionActivities: ArCollectionActivityService,
  ) {}

  @Cron('0 * * * *')
  async handle() {
    try {
      const sent = await this.run(new Date());
      if (sent > 0) this.logger.log(`Recordatorios de cuotas a crédito enviados: ${sent}`);
    } catch (error) {
      this.logger.error('Error en recordatorios de cuotas a crédito', error as Error);
    }
  }

  /** Devuelve cuántos recordatorios (por canal) se emitieron. */
  async run(now: Date): Promise<number> {
    const db = this.prisma.withoutScope();
    // QUI-1439: solo las tiendas con cuotas que alguna regla aún pueda avisar.
    // Toda regla avisa antes o el mismo día del vencimiento: la fecha mínima no
    // deja a nadie por fuera y permite partir del índice de cuotas
    // (due_date, state) en vez de recorrer todas las órdenes.
    const oldestDue = addDaysToCivilDate(
      now.getUTCFullYear(),
      now.getUTCMonth() + 1,
      now.getUTCDate(),
      -OLDEST_DUE_DAYS,
    );
    const pending = await db.orders.groupBy({
      by: ['store_id'],
      where: {
        payment_form: '2',
        state: { not: 'cancelled' },
        order_installments: {
          some: {
            state: { in: [...REMINDABLE_STATES] },
            due_date: { gte: new Date(`${oldestDue}T00:00:00.000Z`) },
          },
        },
      },
    });
    if (pending.length === 0) return 0;
    const rows = await db.store_settings.findMany({
      where: {
        store_id: { in: pending.map((row) => row.store_id) },
        stores: { is_active: true },
      },
      select: { store_id: true, settings: true, stores: { select: { name: true, timezone: true } } },
    });

    let sent = 0;
    for (const row of rows) {
      const settings = mergeStoreSettingsWithDefaults(row.settings).credit_reminders;
      if (!settings?.enabled) continue;
      const timezone = resolveTimezoneCascade(
        row.stores?.timezone,
        (row.settings as { general?: { timezone?: string | null } } | null)?.general?.timezone,
      );
      const today = localCivil(now, timezone);
      if (today.hour < CREDIT_REMINDER_SEND_HOUR) continue;
      const todayStr = addDaysToCivilDate(today.year, today.month, today.day, 0);
      const customerAllowedNow = evaluateContactWindow(now, timezone).allowed;
      // Hoy y, si hoy se puede contactar, los días sin contacto anteriores.
      const coveredDays = customerAllowedNow
        ? customerCatchUpDays(today.year, today.month, today.day)
        : [todayStr];
      // Ley 2300 · un contacto por día: el log recién creado tiene `sent_at`
      // posterior a `now`, así que `priorOutboundContacts` no lo ve dentro de
      // esta misma ejecución. Se lleva aquí a quién ya se le escribió.
      const emailedThisRun = new Set<number>();

      for (const rule of settings.reminders ?? []) {
        for (const coveredDay of coveredDays) {
          const isToday = coveredDay === todayStr;
          if (!rule.enabled || !(rule.days_before >= 0)) continue;
          const channels: CreditReminderChannel[] = [
            // La campana es del día; la recuperación es solo para el cliente.
            ...(rule.notify_staff && isToday ? (['staff'] as const) : []),
            ...(rule.notify_customer && customerAllowedNow ? (['customer'] as const) : []),
          ];
          if (!channels.length) continue;

          const dueDate = addDaysToCivilDate(
            Number(coveredDay.slice(0, 4)),
            Number(coveredDay.slice(5, 7)),
            Number(coveredDay.slice(8, 10)),
            rule.days_before,
          );
          const installments = await db.order_installments.findMany({
            where: {
              state: { in: [...REMINDABLE_STATES] },
              // `@db.Date`: Prisma lo materializa como medianoche UTC.
              due_date: new Date(`${dueDate}T00:00:00.000Z`),
              orders: {
                store_id: row.store_id,
                payment_form: '2',
                state: { not: 'cancelled' },
              },
            },
            include: {
              orders: {
                select: {
                  id: true,
                  order_number: true,
                  remaining_balance: true,
                  customer_id: true,
                  users: { select: { first_name: true, last_name: true, email: true } },
                  order_installments: {
                    where: { state: { not: 'cancelled' } },
                    select: { id: true },
                  },
                },
              },
            },
          });

          for (const inst of installments) {
            const order = inst.orders;
            const customer = order.users;
            for (const channel of channels) {
              if (channel === 'customer' && !customer?.email) continue;
              if (channel === 'customer') {
                if (!order.customer_id) continue;
                if (emailedThisRun.has(order.customer_id)) continue;
                const prior = await this.collectionActivities.priorOutboundContacts(
                  row.store_id,
                  order.customer_id,
                  now,
                  timezone,
                );
                if (!evaluateContactFrequency(prior, now, timezone, 'email').allowed) continue;
              }
              // Dedupe atómico por el índice único: si ya existe, count = 0.
              const created = await db.credit_installment_reminder_logs.createMany({
                data: [
                  {
                    store_id: row.store_id,
                    installment_id: inst.id,
                    rule_key: `${rule.days_before}d`,
                    channel: channel === 'staff' ? 'bell' : 'email',
                  },
                ],
                skipDuplicates: true,
              });
              if (created.count === 0) continue;
              if (channel === 'customer' && order.customer_id) {
                emailedThisRun.add(order.customer_id);
              }

              const event: CreditInstallmentReminderEvent = {
                store_id: row.store_id,
                store_name: row.stores?.name ?? '',
                installment_id: inst.id,
                installment_number: inst.installment_number,
                installments_total: order.order_installments.length,
                order_id: order.id,
                order_number: order.order_number,
                channel,
                // Un aviso recuperado dice los días que de verdad faltan.
                days_before: isToday ? rule.days_before : civilDaysBetween(todayStr, dueDate),
                due_date: dueDate,
                amount: Number(inst.amount),
                installment_balance: Number(inst.remaining_balance),
                credit_balance: Math.max(Number(order.remaining_balance ?? 0), 0),
                customer_name: customer
                  ? `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim() || null
                  : null,
                customer_email: customer?.email ?? null,
              };
              this.eventEmitter.emit('credit_installment.reminder', event);
              sent++;
            }
          }
        }
      }
    }
    return sent;
  }
}
