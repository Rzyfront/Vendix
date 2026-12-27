import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { NgClass } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';
import type { InventoryAction, ReturnSerial } from '../../interfaces/order.interface';
import {
  asksReplacementSerials,
  asksReturnedSerials,
  blockedAction,
  blockedChoice,
  isMixedBack,
  isSharedReplaceSplit,
  isShort,
  lostSplitOf,
  MoneyBlocks,
  namesOf,
  PRODUCT_ACTIONS,
  productActionLabel,
  RETURN_CHOICES,
  ReturnChoice,
  ReturnItemState,
  returnedSerialsNeeded,
  ReturnSplit,
  serialsNeeded,
  splitOf,
} from './return-decision.util';

/** `id` nulo: el cambio es para todos los productos elegidos. */
export interface ReturnItemChange {
  id: number | null;
  patch: Partial<ReturnItemState>;
}

interface DecisionGroup {
  id: number | null;
  items: ReturnItemState[];
}

interface SerialPick {
  key: 'returnedSerialIds' | 'replacementSerialIds';
  label: string;
  serials: ReturnSerial[];
  chosen: number[];
  /** Cuántos hay que elegir. */
  needed: number;
}

export const OPTION =
  'w-full rounded-xl border text-left transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20';

/**
 * QUI-1402 — «¿Qué hacemos con esta devolución?». Una decisión para todo o una por
 * producto. Nada viene marcado y el motivo no cambia lo que se puede elegir.
 */
@Component({
  selector: 'app-return-decision-step',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    NgClass, FormsModule, AppImageDirective, ButtonComponent, IconComponent, SelectorComponent,
    TextareaComponent,
  ],
  host: { class: 'block space-y-3 min-w-0' },
  template: `
    <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <h4 class="text-sm font-bold text-text-primary min-w-0">¿Qué hacemos con esta devolución?</h4>
      @if (items().length > 1) {
        <button
          type="button"
          data-testid="return-per-product"
          (click)="perProductChange.emit(!perProduct())"
          class="flex-shrink-0 min-h-11 px-2.5 inline-flex items-center rounded-xl text-xs font-semibold text-primary-on-tint hover:bg-primary/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
        >
          {{ perProduct() ? 'Una decisión para todo' : 'Decidir por producto' }}
        </button>
      }
    </div>

    @for (group of groups(); track group.id) {
      @let first = group.items[0];
      <section
        class="space-y-3 min-w-0"
        [ngClass]="perProduct() ? 'p-3 rounded-2xl border border-border bg-surface' : ''"
        [attr.data-testid]="'return-group-' + (group.id ?? 'all')"
      >
        @if (perProduct()) {
          <div class="flex items-center gap-2">
            <div class="w-8 h-8 rounded-md flex-shrink-0 flex items-center justify-center border border-border overflow-hidden">
              @if (first.orderItem.products?.image_url) {
                <img [appImage]="first.orderItem.products!.image_url" display="112px" alt="" class="w-full h-full object-cover" />
              } @else {
                <app-icon name="image" [size]="14" class="text-text-secondary" />
              }
            </div>
            <p class="min-w-0 flex-1 text-sm font-semibold text-text-primary break-words">{{ names(group.items) }}</p>
          </div>
        }

        <div class="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Qué hacemos con esta devolución">
          @for (choice of choices; track choice.value) {
            @let blocked = blockedIn(group, choice.value);
            @let chosen = first.decision === choice.value;
            <button
              type="button"
              role="radio"
              [attr.aria-checked]="chosen"
              [attr.data-testid]="'return-choice-' + choice.value"
              [disabled]="blocked !== null"
              (click)="choose(group, choice.value)"
              [class]="option + ' min-h-16 p-3 flex items-center gap-2.5'"
              [ngClass]="chosen
                ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                : 'border-border bg-surface text-text-primary enabled:hover:border-text-secondary'"
            >
              <app-icon [name]="choice.icon" [size]="18" class="flex-shrink-0" />
              <span class="min-w-0 flex-1">
                <span class="block text-sm font-semibold break-words">{{ choice.label }}</span>
                @if (blocked) {
                  <span class="block text-xs mt-0.5 break-words">{{ blocked }}</span>
                }
              </span>
              @if (chosen) {
                <app-icon name="check" [size]="16" class="flex-shrink-0" />
              }
            </button>
          }
        </div>

        @if (first.decision === 'refund' && !perProduct()) {
          <div role="radiogroup" aria-label="Cuánto dinero" class="grid grid-cols-2 gap-2">
            @for (part of parts; track part.label) {
              <button
                type="button"
                role="radio"
                [attr.aria-checked]="isPart() === part.value"
                [attr.data-testid]="part.value ? 'return-part' : 'return-whole'"
                (click)="isPartChange.emit(part.value)"
                [class]="option + ' min-h-11 px-3 text-sm font-semibold'"
                [ngClass]="isPart() === part.value
                  ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                  : 'border-border bg-surface text-text-primary hover:border-text-secondary'"
              >{{ part.label }}</button>
            }
          </div>
        }

        @if (first.decision) {
          @for (item of group.items; track item.orderItem.id) {
            @if (splitIn(group, item); as parts) {
              <div
                class="p-3 rounded-xl border border-warning/25 bg-warning/10 flex flex-wrap items-center justify-between gap-2"
                role="status"
                data-testid="return-split"
              >
                <p class="text-sm text-text-primary min-w-0">
                  De {{ item.quantity }} × «{{ item.orderItem.product_name }}»,
                  {{ parts.in_store }} ya {{ parts.in_store === 1 ? 'está' : 'están' }} en la tienda y
                  {{ parts.missing }} {{ parts.missing === 1 ? 'falta' : 'faltan' }} por volver.
                  @if (parts.later > 0) {
                    Hazlo en dos devoluciones: ahora
                    {{ parts.is_store_first ? 'lo que ya está en la tienda' : 'lo que falta por volver' }}
                    y después otra solo por {{ parts.later }}.
                    @if (isCardRefund() && item.decision === 'refund') {
                      <span class="block mt-1" data-testid="return-split-card">
                        Para devolver todo a la tarjeta: sigue con {{ parts.now }}, elige «El cliente lo asume»
                        y di qué pasa con lo que vuelve. Después devuelve el dinero de todo junto.
                      </span>
                    }
                    @if (isMoney(item)) {
                      <span class="block mt-1">
                        Si lo que falta no va a volver, dilo aquí y devuelve todo de una vez.
                      </span>
                    }
                  } @else {
                    Sigue solo con lo que falta por volver.
                  }
                </p>
                <div class="flex flex-wrap gap-2">
                  <app-button
                    variant="outline"
                    size="sm"
                    data-testid="return-split-now"
                    (clicked)="keepNow(group, item, parts)"
                  >Seguir con {{ parts.now }}</app-button>
                  @if (isMoney(item) && !item.isPart) {
                    <app-button
                      variant="ghost"
                      size="sm"
                      data-testid="return-split-lost"
                      (clicked)="setLost(group, item, parts.missing)"
                    >Lo que falta no va a volver</app-button>
                  }
                </div>
              </div>
            }
            @if (lost(item); as parts) {
              <div
                class="p-3 rounded-xl border border-warning/25 bg-warning/10 flex flex-wrap items-center justify-between gap-2"
                role="status"
                data-testid="return-lost"
              >
                <p class="text-sm text-text-primary min-w-0">
                  De {{ item.quantity }} × «{{ item.orderItem.product_name }}»,
                  {{ parts.in_store }} ya {{ parts.in_store === 1 ? 'está' : 'están' }} en la tienda y
                  {{ parts.missing }} no {{ parts.missing === 1 ? 'va' : 'van' }} a volver.
                  No entra nada más a bodega.
                </p>
                <app-button
                  variant="ghost"
                  size="sm"
                  data-testid="return-lost-undo"
                  (clicked)="setLost(group, item, 0)"
                >Cambiar</app-button>
              </div>
            }
          }
          @if (mixed(group.items)) {
            <div
              class="p-3 rounded-xl border border-warning/25 bg-warning/10 flex flex-wrap items-center justify-between gap-2"
              role="status"
              data-testid="return-mixed"
            >
              <p class="text-sm text-text-primary min-w-0">
                Unos productos ya están en la tienda y otros faltan por volver.
                @if (first.isPart) {
                  Vuelve al paso anterior y deja solo los que faltan por volver.
                } @else {
                  Decide cada uno por aparte.
                }
              </p>
              @if (!first.isPart) {
                <app-button
                  variant="outline"
                  size="sm"
                  data-testid="return-mixed-split"
                  (clicked)="perProductChange.emit(true)"
                >Decidir por producto</app-button>
              }
            </div>
          }
          <div>
            <p class="text-xs font-semibold text-text-secondary mb-2">¿Qué pasa con el producto?</p>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2" role="radiogroup" aria-label="Qué pasa con el producto">
              @for (action of actions; track action.value) {
                @let picked = first.inventoryAction === action.value;
                <button
                  type="button"
                  role="radio"
                  [attr.aria-checked]="picked"
                  [attr.data-testid]="'return-product-' + action.value"
                  [disabled]="isActionBlocked(group, action.value)"
                  (click)="setAction(group, action.value)"
                  [class]="option + ' min-h-11 px-3 flex items-center gap-2 text-sm font-semibold'"
                  [ngClass]="picked
                    ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                    : 'border-border bg-surface text-text-primary enabled:hover:border-text-secondary'"
                >
                  <app-icon [name]="action.icon" [size]="16" class="flex-shrink-0" />
                  <span class="min-w-0">{{ actionLabel(shownIn(group), action.value) }}</span>
                </button>
              }
            </div>
          </div>

          @if (first.inventoryAction && first.inventoryAction !== 'no_return' && locations().length !== 1) {
            <app-selector
              label="¿A qué ubicación?"
              placeholder="Seleccionar ubicación..."
              size="sm"
              [options]="locations()"
              [ngModel]="first.locationId"
              (ngModelChange)="change.emit({ id: group.id, patch: { locationId: $event } })"
            ></app-selector>
          }
        }

        @for (item of group.items; track item.orderItem.id) {
          @if (item.isPreparedDish && item.inventoryAction === 'restock') {
            <p class="text-xs text-text-secondary">
              «{{ item.orderItem.product_name }}»: vuelven a existencias los insumos de la receta.
            </p>
          }
          @if (item.isPreparedDish && item.inventoryAction === 'write_off' && isMoney(item)) {
            <app-textarea
              [label]="'Motivo de la baja de «' + item.orderItem.product_name + '» (opcional)'"
              [ngModel]="item.dishReason"
              (ngModelChange)="patch(item, { dishReason: $event })"
              [rows]="1"
            ></app-textarea>
          }

          @if (short(item)) {
            <div
              class="p-3 rounded-xl border border-warning/25 bg-warning/10 flex flex-wrap items-center justify-between gap-2"
              role="status"
              data-testid="return-short"
            >
              <p class="text-sm text-text-primary min-w-0">
                @if (item.replaceLater) {
                  «{{ item.orderItem.product_name }}» queda por reponer.
                } @else {
                  No hay existencias de «{{ item.orderItem.product_name }}». Elige otra opción o:
                }
              </p>
              <app-button
                [variant]="item.replaceLater ? 'ghost' : 'outline'"
                size="sm"
                data-testid="return-later"
                (clicked)="patch(item, { replaceLater: !item.replaceLater })"
              >{{ item.replaceLater ? 'Cambiar' : 'Reponer cuando llegue' }}</app-button>
            </div>
          }

          @for (pick of serialPicks(item); track pick.key) {
            <div [attr.data-testid]="'return-serials-' + pick.key">
              <p class="text-xs font-semibold text-text-secondary mb-2">
                {{ pick.label }} «{{ item.orderItem.product_name }}» ({{ pick.chosen.length }}/{{ pick.needed }})
              </p>
              <div class="flex flex-wrap gap-2 max-h-40 overflow-y-auto">
                @for (serial of pick.serials; track serial.id) {
                  @let on = pick.chosen.includes(serial.id);
                  <button
                    type="button"
                    role="checkbox"
                    [attr.aria-checked]="on"
                    [disabled]="!on && pick.needed > 1 && pick.chosen.length >= pick.needed"
                    (click)="toggleSerial(item, pick, serial.id)"
                    class="min-h-11 px-3 rounded-xl border text-sm font-mono break-all transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                    [ngClass]="on
                      ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                      : 'border-border bg-surface text-text-primary'"
                  >{{ serial.serial_number }}</button>
                }
              </div>
            </div>
          }
        }
      </section>
    }
  `,
})
export class ReturnDecisionStepComponent {
  /** Los productos elegidos. */
  readonly items = input.required<ReturnItemState[]>();
  readonly perProduct = input(false);
  /** «Una parte» del dinero (`true`), todo (`false`) o sin elegir. */
  readonly isPart = input<boolean | null>(null);
  readonly money = input.required<MoneyBlocks>();
  readonly locations = input<SelectorOption[]>([]);
  /** El pago todavía puede volver completo a la tarjeta; por partes no. */
  readonly isCardRefund = input(false);

  readonly change = output<ReturnItemChange>();
  readonly perProductChange = output<boolean>();
  readonly isPartChange = output<boolean>();

  readonly option = OPTION;
  readonly choices = RETURN_CHOICES;
  readonly actions = PRODUCT_ACTIONS;
  readonly parts = [
    { value: false, label: 'Todo' },
    { value: true, label: 'Una parte' },
  ];
  readonly names = namesOf;
  readonly short = isShort;
  readonly lost = lostSplitOf;
  readonly mixed = isMixedBack;
  readonly actionLabel = productActionLabel;

  readonly groups = computed<DecisionGroup[]>(() =>
    this.perProduct()
      ? this.items().map((item) => ({ id: item.orderItem.id, items: [item] }))
      : [{ id: null, items: this.items() }],
  );

  blockedIn(group: DecisionGroup, choice: ReturnChoice): string | null {
    for (const item of group.items) {
      const reason = blockedChoice(item, choice, this.money());
      if (!reason) continue;
      const is_shared = group.items.length > 1 && (choice === 'replace' || choice === 'customer_assumes');
      return is_shared ? `«${item.orderItem.product_name}»: ${reason}` : reason;
    }
    return null;
  }

  /** Al reponer varios juntos no basta con bajar la cantidad: primero se decide por producto. */
  splitIn(group: DecisionGroup, item: ReturnItemState): ReturnSplit | null {
    return isSharedReplaceSplit(group.items) ? null : splitOf(item);
  }

  isActionBlocked(group: DecisionGroup, action: InventoryAction): boolean {
    return isMixedBack(group.items) || group.items.some((item) => blockedAction(item, action));
  }

  /** Si algo del grupo ya se entregó, «Sigue en el pedido» no vale para todos. */
  shownIn(group: DecisionGroup): ReturnItemState {
    return group.items.find((item) => item.limits.is_delivered) ?? group.items[0];
  }

  isMoney(item: ReturnItemState): boolean {
    return item.decision === 'refund' || item.decision === 'store_credit';
  }

  choose(group: DecisionGroup, decision: ReturnChoice): void {
    this.change.emit({
      id: group.id,
      patch: {
        decision, replaceLater: false, isOutOfStock: false, lostUnits: 0,
        // «Sigue en el pedido» solo responde por una parte del dinero, y «no vuelve nada más», por todo.
        ...(group.items.some((item) => lostSplitOf(item) || (item.isPart && item.decision !== decision))
          ? { inventoryAction: null }
          : {}),
        returnedSerialIds: [], replacementSerialIds: [],
      },
    });
  }

  setAction(group: DecisionGroup, inventoryAction: InventoryAction): void {
    this.change.emit({ id: group.id, patch: { inventoryAction, returnedSerialIds: [], replaceLater: false } });
  }

  /** Deja en esta devolución solo las que admiten una misma respuesta. */
  keepNow(group: DecisionGroup, item: ReturnItemState, { now, is_store_first }: ReturnSplit): void {
    // Las que ya están en la tienda no vuelven a entrar.
    const inventoryAction = is_store_first ? 'no_return' : null;
    this.change.emit({ id: group.id, patch: { inventoryAction } });
    this.patch(item, {
      quantity: now, isOutOfStock: false, replaceLater: false,
      returnedSerialIds: [], replacementSerialIds: [],
    });
  }

  /** Con `units`, la persona dice que esas no van a volver; con 0, lo deshace. */
  setLost(group: DecisionGroup, item: ReturnItemState, units: number): void {
    // Compartida, la respuesta es de todos: se vuelve a preguntar.
    const inventoryAction = units > 0 && group.items.length === 1 ? 'no_return' : null;
    this.change.emit({ id: group.id, patch: { inventoryAction } });
    this.patch(item, { lostUnits: units });
  }

  patch(item: ReturnItemState, patch: Partial<ReturnItemState>): void {
    this.change.emit({ id: item.orderItem.id, patch });
  }

  serialPicks(item: ReturnItemState): SerialPick[] {
    return [
      ...(asksReturnedSerials(item)
        ? [{
            key: 'returnedSerialIds' as const,
            label: item.inventoryAction === 'no_return' ? 'Seriales que se reponen de' : 'Seriales que volvieron de',
            serials: item.limits.sold_serials,
            chosen: item.returnedSerialIds,
            needed: returnedSerialsNeeded(item),
          }]
        : []),
      ...(asksReplacementSerials(item)
        ? [{
            key: 'replacementSerialIds' as const,
            label: 'Seriales que entregas de',
            serials: item.limits.available_serials,
            chosen: item.replacementSerialIds,
            needed: serialsNeeded(item),
          }]
        : []),
    ];
  }

  toggleSerial(item: ReturnItemState, { key, chosen, needed }: SerialPick, id: number): void {
    const next = chosen.includes(id)
      ? chosen.filter((row) => row !== id)
      : [...(needed === 1 ? [] : chosen), id];
    this.patch(item, { [key]: next });
  }
}
