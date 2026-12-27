import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { AuditResource, AuditService } from '../../../../common/audit/audit.service';
import {
  STORE_SETTINGS_UPDATED_EVENT,
  type StoreSettingsUpdatedEvent,
} from '../../../../common/constants/store-settings-events';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { lockStoreSettings } from '../../../../common/utils/store-settings-lock.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { lockPurchaseOrderRow } from '../../orders/purchase-orders/purchase-order-row-lock';
import { getPersistableDefaultStoreSettings } from '../../settings/defaults/default-store-settings';
import { AccountsPayableService } from '../accounts-payable.service';
import type {
  SavePurchaseDueRuleDto,
  SetPurchaseDueRuleDto,
} from '../dto/purchase-due-rule.dto';
import {
  DEFAULT_DUE_DAYS,
  type PayableDueState,
  type PurchaseDueRuleValue,
  PURCHASES_SETTINGS_KEY,
  purchaseDueColumns,
  refreshInstallmentDueDate,
  storedPurchaseDueRule,
} from '../utils/ap-due-date.util';
import { AP_OWED_STATUSES } from '../utils/ap-due-window.util';
import { findOrderPayable } from '../utils/ap-order-payable.util';

/** La de siempre, para quien nunca cambió la opción. */
const DEFAULT_RULE: PurchaseDueRuleValue = { rule: 'days', days: DEFAULT_DUE_DAYS };

/** Compras de la tienda que todavía se deben y siguen la configuración. */
const openPurchases = (organization_id: number, store_id: number) =>
  ({
    organization_id,
    location: { store_id },
    status: { not: 'cancelled' },
    payment_status: { not: 'paid' },
    payment_due_rule_custom: false,
  }) satisfies Prisma.purchase_ordersWhereInput;

/**
 * QUI-1453 — cada comercio elige cuándo vence una compra a cuotas. La regla se
 * guarda en la configuración y en cada compra; la fecha la calcula siempre
 * `refreshInstallmentDueDate`.
 */
@Injectable()
export class PurchaseDueRuleService {
  private readonly logger = new Logger(PurchaseDueRuleService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly payables: AccountsPayableService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
  ) {}

  /** La regla de la tienda y cuántas compras a cuotas abiertas la siguen. */
  async getStoreRule() {
    const { store_id, organization_id } = this.context();
    const [row, open_purchases] = await Promise.all([
      this.prisma.store_settings.findUnique({
        where: { store_id },
        select: { settings: true },
      }),
      this.prisma.purchase_orders.count({
        where: {
          ...openPurchases(organization_id, store_id),
          payment_due_date: null,
          payment_schedules: { some: {} },
        },
      }),
    ]);
    return { ...(storedPurchaseDueRule(row?.settings) ?? DEFAULT_RULE), open_purchases };
  }

  /**
   * Guarda la regla de la tienda. Con `apply_to_open` la pasa también a las
   * compras abiertas, todo o nada en la misma transacción. No toca las pagadas,
   * las que tienen una fecha escogida ni las que tienen su propia regla.
   */
  async saveStoreRule(dto: SavePurchaseDueRuleDto) {
    const { store_id, organization_id, user_id } = this.context();
    const value: PurchaseDueRuleValue = {
      rule: dto.rule,
      days: dto.days ?? DEFAULT_DUE_DAYS,
    };

    const { previous, updated_payables } = await this.prisma.$transaction(
      async (tx: any) => {
        // Dos guardados a la vez van uno detrás de otro.
        await lockStoreSettings(tx, store_id);
        const row = await tx.store_settings.findUnique({
          where: { store_id },
          select: { settings: true },
        });
        const settings = {
          ...((row?.settings ?? getPersistableDefaultStoreSettings()) as object),
          [PURCHASES_SETTINGS_KEY]: { due_rule: value.rule, due_days: value.days },
        };
        await tx.store_settings.upsert({
          where: { store_id },
          update: { settings, updated_at: new Date() },
          create: { store_id, settings },
        });
        return {
          previous: storedPurchaseDueRule(row?.settings) ?? DEFAULT_RULE,
          updated_payables: dto.apply_to_open
            ? await this.applyToOpen(tx, organization_id, store_id, value)
            : 0,
        };
      },
      // Una tienda con muchas compras abiertas las recorre todas.
      { maxWait: 10_000, timeout: 120_000 },
    );

    const event: StoreSettingsUpdatedEvent = { store_id };
    this.events.emit(STORE_SETTINGS_UPDATED_EVENT, event);
    await this.log(() =>
      this.audit.logUpdate(
        user_id,
        AuditResource.SETTINGS,
        store_id,
        previous,
        value,
        {
          sections_updated: [PURCHASES_SETTINGS_KEY],
          store_id,
          apply_to_open: dto.apply_to_open,
          updated_payables,
        },
      ),
    );
    return { ...value, updated_payables };
  }

  /** Cambia la regla de una sola compra, también si ya se recibió. */
  async setPurchaseRule(purchase_order_id: number, dto: SetPurchaseDueRuleDto) {
    const { store_id, user_id } = this.context();
    // Con el alcance de la tienda: una compra ajena no existe.
    const visible = await this.prisma.purchase_orders.findFirst({
      where: { id: purchase_order_id },
      select: { id: true },
    });
    if (!visible) {
      throw new VendixHttpException(
        ErrorCodes.PO_FIND_001,
        `La orden de compra ${purchase_order_id} no existe.`,
        { purchase_order_id },
      );
    }

    const { previous, columns, due_date } = await this.prisma.$transaction(
      async (tx: any) => {
        await lockPurchaseOrderRow(tx, purchase_order_id);
        const order = await tx.purchase_orders.findUniqueOrThrow({
          where: { id: purchase_order_id },
          select: {
            status: true,
            payment_status: true,
            payment_due_date: true,
            payment_due_rule: true,
            payment_due_days: true,
            payment_due_rule_custom: true,
          },
        });
        if (order.status === 'cancelled' || order.payment_status === 'paid') {
          throw new ConflictException(
            'La compra ya está pagada o cancelada: su vencimiento no cambia.',
          );
        }
        const columns = {
          ...purchaseDueColumns(
            dto.rule === 'store'
              ? await this.storeRule(tx, store_id)
              : { rule: dto.rule, days: dto.days ?? DEFAULT_DUE_DAYS },
          ),
          payment_due_rule_custom: dto.rule !== 'store',
        };
        await tx.purchase_orders.update({
          where: { id: purchase_order_id },
          data: columns,
        });
        const payable = await findOrderPayable(tx, purchase_order_id);
        let moved: PayableDueState | null = null;
        if (payable) {
          await this.payables.lockPayable(tx, payable.id);
          moved = await refreshInstallmentDueDate(tx, payable.id, {
            payment_due_date: order.payment_due_date,
            ...columns,
          });
        }
        return { previous: order, columns, due_date: moved?.due_date ?? null };
      },
    );

    await this.log(() =>
      this.audit.logCustom(
        user_id,
        'PO_DUE_RULE_CHANGED',
        'purchase_orders',
        {
          previous: {
            rule: previous.payment_due_rule,
            days: previous.payment_due_days,
            custom: previous.payment_due_rule_custom,
          },
          rule: columns.payment_due_rule,
          days: columns.payment_due_days,
          custom: columns.payment_due_rule_custom,
          due_date,
        },
        purchase_order_id,
      ),
    );
    return { purchase_order_id, ...columns };
  }

  /** Devuelve cuántas cuentas cambiaron de fecha. */
  private async applyToOpen(
    tx: any,
    organization_id: number,
    store_id: number,
    value: PurchaseDueRuleValue,
  ): Promise<number> {
    const columns = purchaseDueColumns(value);
    const where = openPurchases(organization_id, store_id);
    // Deja cada compra bloqueada hasta el final: un pago o una recepción espera
    // y ya encuentra la regla nueva. Mismo orden de siempre: compra → cuenta.
    await tx.purchase_orders.updateMany({ where, data: columns });
    const orders: Array<{ id: number }> = await tx.purchase_orders.findMany({
      where: { ...where, payment_due_date: null, payment_schedules: { some: {} } },
      select: { id: true },
    });
    const payables: Array<{ id: number }> = await tx.accounts_payable.findMany({
      where: {
        organization_id,
        source_type: 'purchase_order',
        source_id: { in: orders.map((o) => o.id) },
        status: { in: AP_OWED_STATUSES },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    let updated = 0;
    for (const { id } of payables) {
      await this.payables.lockPayable(tx, id);
      const moved = await refreshInstallmentDueDate(tx, id, {
        payment_due_date: null,
        ...columns,
      });
      if (moved) updated += 1;
    }
    return updated;
  }

  private async storeRule(tx: any, store_id: number): Promise<PurchaseDueRuleValue> {
    const row = await tx.store_settings.findUnique({
      where: { store_id },
      select: { settings: true },
    });
    return storedPurchaseDueRule(row?.settings) ?? DEFAULT_RULE;
  }

  private context() {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context.organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return {
      store_id: context.store_id,
      organization_id: context.organization_id,
      user_id: context.user_id ?? 0,
    };
  }

  /** Lo guardado ya quedó: un fallo de la auditoría no lo deshace. */
  private async log(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.logger.error(
        `Failed to audit purchase due rule: ${(error as Error).message}`,
      );
    }
  }
}
