import { Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { BadgeComponent, IconComponent } from '../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import {
  kitchenStatusVariant,
  orderStateVariant,
} from '../../../../../../shared/utils/status-tone.util';
import { formatOrderLineQuantity } from '../../../orders/utils/order-line-quantity.util';
import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import {
  MovementOrderItem,
  MovementOrigin,
  MovementOriginDocumentType,
} from '../../interfaces';

interface OriginField {
  label: string;
  value: string;
}

const ORDER_STATES: Record<string, string> = {
  draft: 'Borrador',
  created: 'Creada',
  pending_payment: 'Pago pendiente',
  processing: 'Procesando',
  shipped: 'Enviada',
  delivered: 'Entregada',
  cancelled: 'Cancelada',
  refunded: 'Reembolsada',
  finished: 'Finalizada',
  pending_delivery: 'Pendiente de despacho',
};

const CHANNELS: Record<string, string> = {
  pos: 'POS',
  ecommerce: 'Online',
  agent: 'IA',
  whatsapp: 'WhatsApp',
  marketplace: 'Marketplace',
};

const KITCHEN_STATES: Record<string, string> = {
  pending: 'Pendiente en cocina',
  in_preparation: 'En preparación',
  ready: 'Listo',
  delivered: 'Entregado',
  cancelled: 'Cancelado',
  expired: 'Vencido',
};

const DOCUMENTS: Record<
  MovementOriginDocumentType,
  { label: string; link: (id: number) => { path: unknown[]; query?: Record<string, number> } }
> = {
  purchase_order: {
    label: 'Compra',
    link: (id) => ({ path: ['/admin/orders/purchase-orders', id] }),
  },
  transfer: {
    label: 'Traslado',
    link: (id) => ({ path: ['/admin/inventory/transfers'], query: { transferId: id } }),
  },
  dispatch_note: {
    label: 'Remisión',
    link: (id) => ({ path: ['/admin/orders/dispatch-notes', id] }),
  },
  adjustment: {
    label: 'Ajuste',
    link: (id) => ({ path: ['/admin/inventory/adjustments'], query: { adjustmentId: id } }),
  },
  production_order: {
    label: 'Producción',
    link: (id) => ({ path: ['/admin/restaurant-ops/production/orders', id] }),
  },
  plant_order: {
    label: 'Producción',
    link: (id) => ({ path: ['/admin/manufacturing/orders', id] }),
  },
  layaway: {
    label: 'Plan de separado',
    link: (id) => ({ path: ['/admin/orders/layaway', id] }),
  },
  return_order: { label: 'Devolución', link: () => ({ path: [] }) },
};

/**
 * QUI-1367 · De dónde viene el movimiento: la orden (con mesa o estación y el
 * producto dentro de ella) y el documento de inventario. Solo pinta lo que
 * existe: sin orden ni documento no ocupa espacio.
 */
@Component({
  selector: 'app-movement-origin',
  standalone: true,
  imports: [RouterLink, BadgeComponent, IconComponent, CurrencyPipe],
  template: `
    @if (origin().order; as order) {
      <section class="space-y-3" data-testid="movement-order">
        <h3 class="origin-title">
          <app-icon name="shopping-bag" [size]="16"></app-icon>
          Orden
        </h3>
        <div class="p-4 bg-surface rounded-xl border border-border space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="font-semibold text-text-primary break-all">{{ order.order_number }}</p>
            @if (order.state) {
              <app-badge [variant]="stateVariant()">{{ stateLabel() }}</app-badge>
            }
          </div>

          @if (order.can_open) {
            <dl class="grid grid-cols-2 gap-x-4 gap-y-3">
              @for (field of orderFields(); track field.label) {
                <div class="min-w-0">
                  <dt class="text-xs text-text-secondary">{{ field.label }}</dt>
                  <dd class="font-medium text-text-primary break-words">{{ field.value }}</dd>
                </div>
              }
              <div class="min-w-0">
                <dt class="text-xs text-text-secondary">Total</dt>
                <dd class="font-medium text-text-primary">{{ order.grand_total | currency }}</dd>
              </div>
              <div class="min-w-0">
                <dt class="text-xs text-text-secondary">Saldo por cobrar</dt>
                <dd class="font-medium text-text-primary">{{ order.pending_balance | currency }}</dd>
              </div>
            </dl>

            @if (order.item; as item) {
              <div class="pt-3 border-t border-border space-y-1" data-testid="movement-order-item">
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <p class="font-medium text-text-primary min-w-0 break-words">
                    {{ itemQuantity() }} × {{ item.product_name }}
                    @if (item.variant) {
                      <span class="text-text-secondary">· {{ item.variant }}</span>
                    }
                  </p>
                  @if (itemStatus(); as status) {
                    <app-badge [variant]="status.variant">{{ status.label }}</app-badge>
                  }
                </div>
                @if (partialCancellation(); as partial) {
                  <p class="text-sm text-text-secondary" data-testid="movement-partial-cancellation">
                    {{ partial }}
                  </p>
                }
                @if (itemStatus()?.detail; as detail) {
                  <p class="text-sm text-text-secondary">{{ detail }}</p>
                }
                @if (item.cancelled_at && item.cancellation_reason) {
                  <p class="text-sm text-text-secondary">Motivo: {{ item.cancellation_reason }}</p>
                }
                @if (item.notes) {
                  <p class="text-sm text-text-secondary">Nota: {{ item.notes }}</p>
                }
              </div>
            }

            <div class="flex flex-col sm:flex-row gap-2">
              <a
                class="origin-link"
                [routerLink]="['/admin/orders', order.id]"
                data-testid="movement-open-order"
              >
                Ver orden
                <app-icon name="arrow-right" [size]="16"></app-icon>
              </a>
              @if (order.table?.session_id; as sessionId) {
                <a
                  class="origin-link"
                  [routerLink]="['/admin/restaurant-ops/tables/session', sessionId]"
                  data-testid="movement-open-table"
                >
                  Ver mesa
                  <app-icon name="arrow-right" [size]="16"></app-icon>
                </a>
              }
            </div>
          }
        </div>
      </section>
    }

    @if (document(); as doc) {
      <section class="space-y-3" data-testid="movement-document">
        <h3 class="origin-title">
          <app-icon name="file-text" [size]="16"></app-icon>
          {{ doc.label }}
        </h3>
        <div
          class="p-4 bg-surface rounded-xl border border-border flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <p class="font-semibold text-text-primary break-all">{{ doc.number }}</p>
          @if (doc.link; as link) {
            <a
              class="origin-link"
              [routerLink]="link.path"
              [queryParams]="link.query"
              data-testid="movement-open-document"
            >
              Ver {{ doc.label.toLowerCase() }}
              <app-icon name="arrow-right" [size]="16"></app-icon>
            </a>
          }
        </div>
      </section>
    }
  `,
  styles: [
    `
      :host {
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
      }
      .origin-title {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
        color: var(--color-text-secondary);
        text-transform: uppercase;
        letter-spacing: 0.025em;
      }
      .origin-link {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.375rem;
        min-height: 44px;
        padding: 0 1rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        color: var(--color-text-primary);
        font-weight: var(--fw-semibold);
        white-space: nowrap;
      }
      .origin-link:hover {
        border-color: var(--color-primary);
      }
      .origin-link:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }
    `,
  ],
})
export class MovementOriginComponent {
  private readonly storeSettings = inject(StoreSettingsFacade);

  readonly origin = input.required<MovementOrigin>();

  readonly stateLabel = computed(() => {
    const state = this.origin().order?.state ?? '';
    return ORDER_STATES[state] ?? state;
  });
  readonly stateVariant = computed(() => orderStateVariant(this.origin().order?.state));

  /** Solo los datos que la orden tiene; mesa o estación, nunca las dos (R40). */
  readonly orderFields = computed<OriginField[]>(() => {
    const order = this.origin().order;
    if (!order?.can_open) return [];
    const table = order.table;
    const fields: Array<[string, string | null | undefined]> = [
      ['Fecha y hora', this.dateTime(order.created_at)],
      ['Canal', order.channel ? (CHANNELS[order.channel] ?? order.channel) : null],
      ['Cliente', order.customer_name],
      ['Mesa', table?.name],
      ['Zona', table?.zone],
      ['Estación', table ? null : order.station],
      [order.attended_by?.role === 'waiter' ? 'Mesero' : 'Vendedor', order.attended_by?.name],
    ];
    return fields.flatMap(([label, value]) => (value ? [{ label, value }] : []));
  });

  readonly itemStatus = computed(() => {
    const item = this.origin().order?.item;
    return item ? this.describeItem(item) : null;
  });

  /** Misma cantidad con unidad que muestra el detalle de la orden. */
  readonly itemQuantity = computed(() => {
    const item = this.origin().order?.item;
    return item ? formatOrderLineQuantity(item) : '';
  });

  /** «Canceló 2 de 4 · Ana Paz · fecha»: la línea puede seguir viva. */
  readonly partialCancellation = computed(() => {
    const partial = this.origin().order?.item?.partial_cancellation;
    if (!partial) return null;
    return [
      `Canceló ${partial.quantity} de ${partial.quantity_before}`,
      partial.cancelled_by,
      this.dateTime(partial.cancelled_at),
    ]
      .filter(Boolean)
      .join(' · ');
  });

  readonly document = computed(() => {
    const doc = this.origin().document;
    if (!doc) return null;
    const config = DOCUMENTS[doc.type];
    return {
      label: config.label,
      number: doc.number,
      link: doc.can_open ? config.link(doc.id) : null,
    };
  });

  private describeItem(
    item: MovementOrderItem,
  ): { label: string; variant: BadgeVariant; detail: string | null } | null {
    if (item.cancelled_at) {
      return {
        label: 'Cancelado',
        variant: kitchenStatusVariant('cancelled'),
        detail: this.byWhom('Canceló', item.cancelled_by, item.cancelled_at),
      };
    }
    if (item.delivered_at) {
      return {
        label: 'Entregado',
        variant: kitchenStatusVariant('delivered'),
        detail: this.byWhom('Entregó', item.delivered_by, item.delivered_at),
      };
    }
    return item.kitchen_status
      ? {
          label: KITCHEN_STATES[item.kitchen_status] ?? item.kitchen_status,
          variant: kitchenStatusVariant(item.kitchen_status),
          detail: null,
        }
      : null;
  }

  private byWhom(verb: string, name: string | null | undefined, at: string): string {
    const when = this.dateTime(at);
    return name ? `${verb} ${name} · ${when}` : when;
  }

  private dateTime(value: string | null | undefined): string {
    return value ? formatStoreDateTime(value, this.storeSettings.timezone()) : '';
  }
}
