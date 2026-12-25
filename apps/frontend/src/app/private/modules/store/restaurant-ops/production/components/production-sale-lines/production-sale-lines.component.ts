import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import {
  IconComponent,
  TableNotePillComponent,
  TooltipComponent,
} from '../../../../../../../shared/components';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { bookingNoteText } from '../../../../../../../shared/utils/booking-note.util';
import {
  ProductionOrderComponent,
  ProductionOrderSaleLine,
  ProductionOrderSaleOrder,
} from '../../interfaces';
import { AppImageDirective } from '../../../../../../../shared/directives/app-image.directive';

/**
 * "Pedido de venta" block shared by the production order detail (restaurant),
 * its modal and the Planta detail: link to the sale, and every sale line with
 * its notes and add-ons (note, image and preparation recipe). Presentational.
 */
@Component({
  selector: 'app-production-sale-lines',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AppImageDirective, RouterLink, IconComponent, TableNotePillComponent, TooltipComponent],
  template: `
    @if (saleOrder(); as so) {
      <div
        class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface p-3 text-sm"
      >
        <div class="min-w-0">
          <a
            [routerLink]="['/admin/orders', so.id]"
            class="inline-flex items-center gap-1 font-semibold text-primary hover:underline"
          >
            Pedido {{ so.order_number }}
            <app-icon name="external-link" [size]="14" />
          </a>
          <p class="text-text-secondary truncate">
            {{ so.customer_name || 'Cliente general' }}
          </p>
          <!-- QUI-898 — nota informal de la mesa: píldora corta + tooltip. -->
          <app-table-note-pill [note]="so.table_note" />
        </div>
        @if (dueLabel(); as due) {
          <p class="text-text-secondary text-xs md:text-sm">Entrega: {{ due }}</p>
        }
      </div>
      @if (so.notes?.trim(); as orderNote) {
        <!-- The order note is always visible, never hidden in a tooltip. -->
        <div
          class="mt-2 flex gap-2 rounded-xl border border-warning/40 bg-warning/10 p-3 text-sm"
          role="note"
          data-testid="sale-order-note"
        >
          <app-icon name="sticky-note" [size]="16" class="mt-0.5 shrink-0 text-warning" />
          <div class="min-w-0">
            <p class="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Nota de la orden
            </p>
            <p class="vx-note-text font-medium text-text-primary" data-testid="sale-order-note-text">{{ orderNote }}</p>
          </div>
        </div>
      }
    }

    @if (lines().length > 0) {
      <div class="mt-3 flex flex-col gap-2">
        @for (line of lines(); track line.order_item_id) {
          <div class="rounded-xl border border-border bg-surface p-3 text-sm">
            <p class="font-semibold text-text-primary">
              {{ line.quantity }} × {{ productName() }}
            </p>
            @if (lineNote(line); as note) {
              <p class="vx-note-text mt-1 italic text-text-secondary" data-testid="sale-line-note">Nota: {{ note }}</p>
            }
            @for (addon of line.addons; track $index) {
              <div class="mt-2 flex gap-2 rounded-lg bg-muted p-2">
                @if (addon.image_url) {
                  <img
                    [appImage]="addon.image_url"
                    display="112px"
                    [alt]="addon.option_name"
                    class="h-10 w-10 shrink-0 rounded-md object-cover"
                    loading="lazy"
                  />
                }
                <div class="min-w-0 flex-1">
                  <p class="text-text-primary">
                    + {{ addon.option_name }}
                    <span class="text-xs text-text-secondary">({{ addon.group_name }})</span>
                  </p>
                  @if (addon.note) {
                    <p class="vx-note-text italic text-text-secondary">Nota: {{ addon.note }}</p>
                  }
                  @if (addon.recipe?.components?.length) {
                    <!-- QUI-1000 R4: la adición descuenta el stock de su insumo;
                         su receta es solo referencia para prepararla. -->
                    <app-tooltip
                      class="mt-1"
                      content="Receta de referencia: se descuenta del stock del insumo"
                      color="default"
                      size="sm"
                    >
                      <span
                        tabindex="0"
                        class="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[10px] font-medium text-text-secondary"
                        data-testid="addon-recipe-reference-label"
                      >
                        <app-icon name="info" [size]="11" />
                        Referencia
                      </span>
                    </app-tooltip>
                    <ul class="mt-1 text-xs text-text-secondary">
                      @for (c of addon.recipe!.components; track $index) {
                        <li>{{ componentText(c) }}</li>
                      }
                    </ul>
                  }
                </div>
              </div>
            }
          </div>
        }
      </div>
    }
  `,
})
export class ProductionSaleLinesComponent {
  private readonly settings = inject(StoreSettingsFacade);

  readonly saleOrder = input<ProductionOrderSaleOrder | null>(null);
  readonly lines = input<ProductionOrderSaleLine[]>([]);
  /** Product of the production order: all its lines are this product. */
  readonly productName = input<string>('');

  readonly dueLabel = computed(() => {
    const due = this.saleOrder()?.due_at;
    return due ? formatPanelDateTime(due, this.settings.timezone()) : '';
  });

  /** QUI-1152: the note a person wrote, never the `[BOOKING:{...}]` of a scheduled service. */
  lineNote(line: ProductionOrderSaleLine): string | null {
    return bookingNoteText(line.notes);
  }

  componentText(c: ProductionOrderComponent): string {
    return `${c.quantity}${c.unit ? ' ' + c.unit : ''} ${c.name}`;
  }
}
