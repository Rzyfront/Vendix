import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, debounceTime, map, of, switchMap } from 'rxjs';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { QuantityControlComponent } from '../../../../../../shared/components/quantity-control/quantity-control.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  QuickCloseAction,
  QuickCloseItemRow,
  QuickCloseMethod,
  QuickClosePreview,
  QuickCloseRow,
  QuickCloseStopDto,
  QuickCloseWithholding,
  RouteCloseOptions,
} from '../../interfaces/planilla.interface';
import { RouteSerialsComponent } from '../route-serials/route-serials.component';
import { ConfirmDispatchNoteItemSerialsDto } from '../../../dispatch-notes/interfaces/dispatch-note.interface';
import { PlanillasRutasService } from '../../services/planillas-rutas.service';
import { CARD_TERMINAL_DUE_LABEL } from '../../utils/card-terminal-due.util';

/** What the user changed on a remisión; untouched ones have no entry. */
interface Choice {
  action?: QuickCloseAction;
  method?: QuickCloseMethod;
  /** Units not delivered, by remisión item. */
  back?: Record<number, number>;
  /** Serials that come back, by remisión item. */
  serials?: Record<number, number[]>;
  withholding?: QuickCloseWithholding;
  collected?: number;
}

const METHODS: Array<{ value: QuickCloseMethod; label: string }> = [
  { value: 'cash', label: 'Efectivo' },
  { value: 'transfer', label: 'Transferencia' },
  { value: 'card', label: 'Tarjeta' },
];
const WITHHOLDINGS: Array<{ key: keyof QuickCloseWithholding; label: string }> = [
  { key: 'retefuente', label: 'Retefuente' },
  { key: 'reteiva', label: 'Reteiva' },
  { key: 'reteica', label: 'Reteica' },
];
const toCents = (value: number): number => Math.round((Number(value) || 0) * 100);

/**
 * QUI-1376 — «Cierre rápido»: the whole route delivered and collected in one
 * step. Every figure comes from the server preview; this screen only sends the
 * choices and never computes the collection on its own.
 */
@Component({
  selector: 'app-planilla-quick-close',
  standalone: true,
  imports: [
    FormsModule,
    BadgeComponent,
    CurrencyPipe,
    IconComponent,
    InputComponent,
    ModalComponent,
    QuantityControlComponent,
    RouteSerialsComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      title="Cierre rápido"
      [subtitle]="routeNumber()"
      size="xl"
      [fullScreenOnMobile]="true"
      [closeOnEscape]="!dirty()"
      [canClose]="canClose"
      (cancel)="close.emit()"
    >
      @if (notice() ?? optionsError(); as message) {
        <p
          role="alert"
          data-testid="notice"
          class="mb-3 flex items-start gap-2 rounded-xl border border-error/25 bg-error/10 px-3 py-2 text-sm text-error"
        >
          <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0"></app-icon>
          <span class="flex-1">{{ message }}</span>
          @if (!synced() || optionsError()) {
            <button
              type="button"
              data-testid="retry"
              class="shrink-0 font-semibold underline"
              (click)="retry()"
            >
              Reintentar
            </button>
          }
        </p>
      }

      @if (preview(); as p) {
        <div class="mb-3 flex flex-wrap items-end gap-2">
          @if (options(); as opts) {
            @if (opts.cash_required && opts.sessions.length === 0) {
              <p class="rounded-xl border border-warning/25 bg-warning/10 px-3 py-2 text-sm text-text-primary">
                No hay cajas abiertas. Abre una para entregar el recaudo.
              </p>
            } @else if (opts.sessions.length > 0) {
              <label class="flex w-full flex-col gap-1 text-xs font-semibold text-text-secondary sm:w-auto">
                Caja donde se entrega el recaudo
                <select
                  data-testid="session"
                  class="h-10 rounded-xl border border-border bg-surface px-3 text-sm font-medium text-text-primary sm:h-11"
                  (change)="sessionId.set(+$any($event.target).value || null)"
                >
                  <option value="" [selected]="sessionId() === null">
                    {{ opts.cash_required ? 'Selecciona una caja' : 'Sin caja' }}
                  </option>
                  @for (s of opts.sessions; track s.id) {
                    <option [value]="s.id" [selected]="sessionId() === s.id">
                      {{ s.register_name }} · {{ s.opened_by.name }}
                    </option>
                  }
                </select>
              </label>
            }
          }

          @if (picked(); as set) {
            <div
              class="flex w-full flex-wrap items-center gap-2 rounded-xl border border-primary/25 bg-primary/5 p-2 sm:w-auto"
              data-testid="group-bar"
            >
              <button type="button" [class]="neutralBtn" (click)="pickAll()">
                {{ set.size === payable().length ? 'Ninguna' : 'Todas' }}
              </button>
              @for (m of methods; track m.value) {
                <button
                  type="button"
                  [class]="tintedBtn"
                  [disabled]="set.size === 0"
                  [attr.data-testid]="'group-' + m.value"
                  (click)="applyMethod(m.value)"
                >
                  {{ m.label }}
                </button>
              }
              <button type="button" [class]="neutralBtn" (click)="picked.set(null)">Cancelar</button>
            </div>
          } @else if (payable().length > 1) {
            <button
              type="button"
              data-testid="group-start"
              [class]="neutralBtn"
              (click)="picked.set(emptySet)"
            >
              Cambiar medio de pago a varias
            </button>
          }
        </div>

        <!-- Encabezado de la tabla; en el celular cada fila es una tarjeta. -->
        <div
          aria-hidden="true"
          class="hidden items-center gap-3 border-b border-border px-3 pb-2 text-xs font-semibold text-text-secondary md:flex"
        >
          <span class="w-5"></span>
          <div class="grid flex-1 grid-cols-12 gap-3">
            <span class="col-span-3">Cliente</span>
            <span class="col-span-2">Remisión</span>
            <span class="col-span-1 text-right">Ítems</span>
            <span class="col-span-2 text-right">Valor</span>
            <span class="col-span-2 text-right">Por cobrar</span>
            <span class="col-span-2">Medio de pago</span>
          </div>
          <span class="w-16"></span>
        </div>

        <ul class="space-y-2 md:space-y-0" (keydown)="onListKey($event)">
          @for (row of p.stops; track row.stop_id) {
            @let action = actionOf(row);
            @let quick = row.source === 'quick';
            @let open = expanded().has(row.stop_id);
            <li
              class="rounded-2xl border border-border bg-surface md:rounded-none md:border-0 md:border-b"
              [class.bg-text-secondary/5]="action !== 'deliver'"
              [attr.data-testid]="'row-' + row.stop_id"
            >
              <div class="flex items-start gap-3 p-3 md:items-center md:py-2">
                @if (picked(); as set) {
                  <input
                    type="checkbox"
                    data-row
                    [attr.data-stop]="row.stop_id"
                    class="mt-0.5 h-5 w-5 shrink-0 accent-primary md:mt-0"
                    [class.invisible]="!isPayable(row)"
                    [disabled]="!isPayable(row)"
                    [checked]="set.has(row.stop_id)"
                    [attr.aria-label]="'Elegir ' + row.dispatch_number"
                    (change)="togglePick(row.stop_id)"
                  />
                } @else if (quick) {
                  <input
                    type="checkbox"
                    data-row
                    [attr.data-stop]="row.stop_id"
                    class="mt-0.5 h-5 w-5 shrink-0 accent-primary md:mt-0"
                    [checked]="action === 'deliver'"
                    [attr.aria-label]="'Entregada: ' + row.dispatch_number"
                    (change)="toggleRow(row)"
                  />
                } @else {
                  <app-icon
                    name="check-circle"
                    [size]="20"
                    class="mt-0.5 shrink-0 text-text-secondary md:mt-0"
                  ></app-icon>
                }

                <div class="grid min-w-0 flex-1 grid-cols-2 gap-x-3 gap-y-1 text-sm md:grid-cols-12 md:items-center">
                  <div class="col-span-2 min-w-0 md:col-span-3">
                    <p class="truncate font-semibold text-text-primary">
                      {{ row.customer_name || 'Sin cliente' }}
                    </p>
                    @if (!quick) {
                      <app-badge variant="neutral" size="xsm">Ya registrada</app-badge>
                    } @else if (paysInstallments(row)) {
                      <app-badge variant="warning" size="xsm" [attr.data-testid]="'installments-' + row.stop_id">
                        A cuotas
                      </app-badge>
                    }
                  </div>
                  <div class="col-span-2 min-w-0 text-xs text-text-secondary">
                    <p class="truncate">{{ row.dispatch_number }}</p>
                    @if (row.order_number) {
                      <p class="truncate">{{ row.order_number }}</p>
                    }
                  </div>

                  @if (action === 'deliver') {
                    <p class="text-text-secondary md:col-span-1 md:text-right">
                      <span class="md:hidden">Ítems </span>{{ unitsLabel(row) }}
                    </p>
                    <p
                      class="text-right text-text-primary transition-opacity md:col-span-2"
                      [class.opacity-50]="!synced()"
                    >
                      <span class="text-text-secondary md:hidden">Valor </span>
                      {{ row.delivered_amount | currency }}
                    </p>
                    <div
                      class="transition-opacity md:col-span-2 md:text-right"
                      [class.opacity-50]="!synced()"
                    >
                      @if (row.card_due_amount > 0) {
                        <p class="text-xs text-text-secondary">
                          {{ cardDueLabel }} {{ row.card_due_amount | currency }}
                        </p>
                      } @else if (row.is_prepaid) {
                        <app-badge variant="success" size="xsm">Pagada</app-badge>
                      } @else {
                        <p class="font-bold text-text-primary" [attr.data-testid]="'due-' + row.stop_id">
                          <span class="font-normal text-text-secondary md:hidden">Por cobrar </span>
                          <span class="whitespace-nowrap">{{ row.collected_amount | currency }}</span>
                        </p>
                        @if (row.already_paid > 0) {
                          <p class="text-xs text-text-secondary">
                            Ya pagado {{ row.already_paid | currency }}
                          </p>
                        }
                      }
                    </div>
                    <div class="text-right md:col-span-2 md:text-left">
                      @if (isPayable(row)) {
                        <select
                          class="h-10 w-full rounded-xl border border-border bg-surface px-2 text-sm text-text-primary"
                          [attr.aria-label]="'Medio de pago de ' + row.dispatch_number"
                          [attr.data-testid]="'method-' + row.stop_id"
                          (change)="patch(row.stop_id, { method: $any($event.target).value })"
                        >
                          @for (m of methods; track m.value) {
                            <option [value]="m.value" [selected]="methodOf(row) === m.value">
                              {{ m.label }}
                            </option>
                          }
                        </select>
                      } @else if (!quick && !row.is_prepaid) {
                        <span class="text-text-secondary">{{ methodLabel(row.payment_method) }}</span>
                      }
                    </div>
                  } @else if (quick) {
                    <fieldset
                      class="col-span-2 flex flex-col gap-1 md:col-span-7 md:flex-row md:flex-wrap md:gap-x-4"
                    >
                      <legend class="sr-only">¿Qué pasó con {{ row.dispatch_number }}?</legend>
                      @for (o of removals; track o.value) {
                        <label class="flex min-h-8 cursor-pointer items-center gap-2 text-sm text-text-primary">
                          <input
                            type="radio"
                            class="h-4 w-4 shrink-0 accent-primary"
                            [name]="'removal-' + row.stop_id"
                            [checked]="action === o.value"
                            [attr.data-testid]="o.value + '-' + row.stop_id"
                            (change)="patch(row.stop_id, { action: o.value })"
                          />
                          {{ o.label }}
                        </label>
                      }
                    </fieldset>
                  } @else {
                    <p class="col-span-2 text-text-secondary md:col-span-7">
                      {{ action === 'reject' ? 'La rechazó el cliente' : 'Quedó para otra ruta' }}
                    </p>
                  }
                </div>

                <div class="flex shrink-0 justify-end gap-1 md:w-16">
                  <button
                    type="button"
                    [class]="iconBtn"
                    [class.invisible]="action !== 'deliver'"
                    [attr.aria-expanded]="open"
                    [attr.aria-label]="'Ver ítems de ' + row.dispatch_number"
                    [attr.data-testid]="'expand-' + row.stop_id"
                    (click)="toggleExpand(row.stop_id)"
                  >
                    <app-icon [name]="open ? 'chevron-up' : 'chevron-down'" [size]="16"></app-icon>
                  </button>
                  @if (quick) {
                    <button
                      type="button"
                      [class]="action === 'deliver' ? dangerIconBtn : iconBtn"
                      [attr.aria-label]="
                        (action === 'deliver' ? 'Sacar del cierre ' : 'Volver a incluir ') +
                        row.dispatch_number
                      "
                      [title]="action === 'deliver' ? 'Sacar del cierre' : 'Volver a incluir'"
                      [attr.data-testid]="'remove-' + row.stop_id"
                      (click)="toggleRow(row)"
                    >
                      <app-icon
                        [name]="action === 'deliver' ? 'trash-2' : 'undo-2'"
                        [size]="16"
                      ></app-icon>
                    </button>
                  }
                </div>
              </div>

              @if (row.refund_due > 0) {
                <p class="px-3 pb-2 text-sm text-text-primary md:pl-11" data-testid="refund">
                  <app-icon name="alert-triangle" [size]="14" class="mr-1 inline-block text-warning"></app-icon>
                  Hay que devolverle {{ row.refund_due | currency }} al cliente por lo que volvió.
                </p>
              }
              @if (row.card_undiscounted > 0) {
                <p class="px-3 pb-2 text-sm text-text-primary md:pl-11" data-testid="card-warning">
                  <app-icon name="alert-triangle" [size]="14" class="mr-1 inline-block text-warning"></app-icon>
                  @if (row.card_due_amount > 0) {
                    Cobra con datáfono solo {{ row.card_due_amount | currency }}.
                  }
                  El pago pendiente de la orden todavía incluye
                  {{ row.card_undiscounted | currency }} de lo que volvió.
                </p>
              }
              @if (row.credit_undiscounted > 0) {
                <p class="px-3 pb-2 text-sm text-text-secondary md:pl-11" data-testid="credit-debt">
                  Venta a crédito: la deuda sigue incluyendo
                  {{ row.credit_undiscounted | currency }} de lo que volvió.
                </p>
              }
              @if (row.error && synced()) {
                <p class="px-3 pb-2 text-sm text-error md:pl-11" role="alert" [attr.data-testid]="'error-' + row.stop_id">
                  {{ row.error }}
                </p>
              }

              @if (open && action === 'deliver') {
                <div class="space-y-2 px-3 pb-3 md:pl-11">
                  @for (item of row.items; track item.id) {
                    @let delivered = deliveredUnits(row, item);
                    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-text-secondary/5 px-3 py-2 text-sm">
                      <div class="min-w-0 flex-1 basis-40">
                        <p class="break-words text-text-primary" [class.line-through]="delivered === 0">
                          {{ item.name }}
                        </p>
                        <p class="text-xs text-text-secondary">
                          {{ delivered }} de {{ item.dispatched_quantity }} entregadas
                        </p>
                      </div>
                      <span class="text-text-primary" [class.opacity-50]="!synced()">
                        {{ item.total - item.undelivered_amount | currency }}
                      </span>
                      @if (quick) {
                        <app-quantity-control
                          size="md"
                          [value]="delivered"
                          [min]="0"
                          [max]="item.dispatched_quantity"
                          (valueChange)="setDelivered(row, item, $event)"
                        ></app-quantity-control>
                        <button
                          type="button"
                          [class]="delivered > 0 ? dangerIconBtn : iconBtn"
                          [attr.aria-label]="(delivered > 0 ? 'Quitar ' : 'Volver a incluir ') + item.name"
                          [attr.data-testid]="'remove-item-' + item.id"
                          (click)="setDelivered(row, item, delivered > 0 ? 0 : item.dispatched_quantity)"
                        >
                          <app-icon [name]="delivered > 0 ? 'trash-2' : 'undo-2'" [size]="16"></app-icon>
                        </button>
                        @if (asksSerials(row, item)) {
                          <fieldset class="basis-full" [attr.data-testid]="'serials-' + item.id">
                            <legend class="text-xs font-semibold text-text-secondary">
                              ¿Cuáles vuelven? ({{ serialsBack(row, item).length }} de
                              {{ item.dispatched_quantity - delivered }})
                            </legend>
                            <div class="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
                              @for (serial of item.serials; track serial.id) {
                                <label class="flex min-h-10 cursor-pointer items-center gap-2 text-text-primary">
                                  <input
                                    type="checkbox"
                                    class="h-4 w-4 shrink-0 accent-primary"
                                    [checked]="serialsBack(row, item).includes(serial.id)"
                                    (change)="toggleSerial(row, item, serial.id)"
                                  />
                                  <span class="min-w-0 break-all">{{ serial.serial_number }}</span>
                                </label>
                              }
                            </div>
                          </fieldset>
                        }
                      }
                    </div>
                  }

                  @if (quick && row.needs_withholding) {
                    <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      @for (w of withholdings; track w.key) {
                        <app-input
                          [label]="w.label"
                          [currency]="true"
                          [ngModel]="choices().get(row.stop_id)?.withholding?.[w.key] ?? 0"
                          (ngModelChange)="setWithholding(row.stop_id, w.key, $event)"
                        ></app-input>
                      }
                    </div>
                  }
                  @if (paysInstallments(row)) {
                    <app-input
                      class="block sm:max-w-xs"
                      label="Cuánto pagó el cliente"
                      [currency]="true"
                      [ngModel]="choices().get(row.stop_id)?.collected ?? row.collected_amount"
                      (ngModelChange)="setCollected(row, $event)"
                    ></app-input>
                  }
                </div>
              }
            </li>
          }
        </ul>
      } @else if (!notice()) {
        <p class="py-8 text-center text-sm text-text-secondary">Cargando...</p>
      }

      <div slot="footer" class="space-y-2">
        @if (preview()?.summary; as s) {
          <div class="flex flex-col gap-2 lg:flex-row lg:items-end lg:justify-between lg:gap-6">
            <div
              class="min-w-0 space-y-1 text-xs text-text-secondary transition-opacity sm:text-sm"
              [class.opacity-50]="!synced()"
              data-testid="summary"
              aria-live="polite"
            >
              <p>
                <strong class="text-text-primary">{{ s.delivered_count }}</strong> entregadas ·
                <strong class="text-text-primary">{{ s.removed_count }}</strong> sacadas ·
                <strong class="text-text-primary">{{ s.items_delivered }}</strong> ítems entregados ·
                <strong class="text-text-primary">{{ s.items_returned }}</strong> devueltos
              </p>
              <p>
                Valor entregado
                <strong class="text-text-primary">{{ s.delivered_amount | currency }}</strong> · Ya
                pagado <strong class="text-text-primary">{{ s.already_paid | currency }}</strong>
                @if (s.withholding_total > 0) {
                  · Retenciones
                  <strong class="text-text-primary">{{ s.withholding_total | currency }}</strong>
                }
                @if (s.refund_due_total > 0) {
                  · Por devolver
                  <strong class="text-text-primary">{{ s.refund_due_total | currency }}</strong>
                }
              </p>
              <p>
                @for (m of s.by_method; track m.method) {
                  {{ $first ? '' : '· ' }}{{ methodLabel(m.method) }}
                  <strong class="text-text-primary">{{ m.amount | currency }}</strong>
                }
              </p>
            </div>

            <div class="flex flex-wrap items-end gap-x-4 gap-y-2">
              <div [class.opacity-50]="!synced()">
                <p class="text-xs font-semibold text-text-secondary">Recaudo esperado</p>
                <p class="text-lg font-bold text-text-primary" data-testid="expected">
                  {{ s.expected_total | currency }}
                </p>
              </div>
              <app-input
                class="block w-36"
                label="Recibido"
                [currency]="true"
                [ngModel]="received()"
                (ngModelChange)="setReceived($event)"
              ></app-input>
              @if (difference() !== 0) {
                <div data-testid="difference">
                  <p class="text-xs font-semibold text-text-secondary">Diferencia</p>
                  <p class="font-bold" [class]="difference() < 0 ? 'text-error' : 'text-info'">
                    {{ difference() < 0 ? 'Faltan' : 'Sobran' }} {{ absDifference() | currency }}
                  </p>
                </div>
              }
              <button
                type="button"
                data-testid="submit"
                class="h-10 flex-1 rounded-xl bg-primary px-6 text-sm font-semibold text-on-primary transition active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50 sm:h-11"
                [disabled]="!canSubmit()"
                (click)="submit()"
              >
                {{ submitting() ? 'Cerrando...' : 'Cerrar ruta' }}
              </button>
            </div>
          </div>

          @if (difference() !== 0) {
            @if (shortageTooBig()) {
              <p class="text-sm text-error" role="alert">
                La diferencia no puede ser mayor que el efectivo esperado
                ({{ s.expected_cash | currency }}).
              </p>
            } @else {
              <app-input
                label="Motivo de la diferencia"
                [required]="true"
                [maxlength]="300"
                [ngModel]="reason()"
                (ngModelChange)="reason.set($event ?? '')"
              ></app-input>
            }
          }
          @if (s.errors_count > 0 && synced()) {
            <p class="text-sm text-error">
              {{ s.errors_count === 1 ? 'Falta corregir una remisión' : 'Falta corregir ' + s.errors_count + ' remisiones' }}
              para poder cerrar.
            </p>
          }
        }
      </div>
    </app-modal>
    <app-route-serials></app-route-serials>
  `,
})
export class PlanillaQuickCloseComponent implements OnInit {
  private readonly serials = viewChild(RouteSerialsComponent);
  readonly routeId = input.required<number>();
  readonly routeNumber = input<string>('');
  readonly close = output<void>();
  /** The route is closed (by this confirmation or by another device). */
  readonly closed = output<void>();

  private readonly service = inject(PlanillasRutasService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly methods = METHODS;
  readonly withholdings = WITHHOLDINGS;
  readonly cardDueLabel = CARD_TERMINAL_DUE_LABEL;
  readonly removals: Array<{ value: QuickCloseAction; label: string }> = [
    { value: 'release', label: 'No se entregó, queda para otra ruta' },
    { value: 'reject', label: 'El cliente la rechazó, vuelve a bodega' },
  ];
  readonly emptySet: ReadonlySet<number> = new Set<number>();

  readonly neutralBtn =
    'h-10 rounded-xl border border-border bg-surface px-3 text-sm font-medium text-text-primary transition hover:bg-text-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 sm:h-11';
  readonly tintedBtn =
    'h-10 rounded-xl border border-primary/25 bg-primary/10 px-3 text-sm font-semibold text-primary-on-tint transition hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50 sm:h-11';
  readonly iconBtn =
    'inline-flex h-10 w-10 items-center justify-center rounded-md border border-border bg-surface text-text-secondary transition-colors hover:bg-text-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 md:h-7 md:w-7';
  readonly dangerIconBtn =
    'inline-flex h-10 w-10 items-center justify-center rounded-md border border-error/25 bg-error/10 text-error transition-colors hover:bg-error/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error/20 md:h-7 md:w-7';

  readonly preview = signal<QuickClosePreview | null>(null);
  /** Choices the shown figures were computed with. */
  private readonly previewKey = signal<string | null>(null);
  readonly choices = signal<ReadonlyMap<number, Choice>>(new Map());
  readonly expanded = signal<ReadonlySet<number>>(new Set());
  /** Remisiones picked to change their payment method together; null = off. */
  readonly picked = signal<ReadonlySet<number> | null>(null);
  readonly options = signal<RouteCloseOptions | null>(null);
  /** Without the cash sessions the route cannot be closed: stays until loaded. */
  readonly optionsError = signal<string | null>(null);
  readonly sessionId = signal<number | null>(null);
  readonly notice = signal<string | null>(null);
  readonly submitting = signal(false);
  readonly reason = signal('');
  /** What the user typed; null follows the expected collection. */
  private readonly receivedInput = signal<number | null>(null);
  private readonly recalc$ = new Subject<void>();

  readonly dirty = computed(
    () => this.choices().size > 0 || this.receivedInput() !== null,
  );
  private readonly payload = computed<QuickCloseStopDto[]>(() =>
    (this.preview()?.stops ?? []).flatMap((row) => {
      const choice = this.choices().get(row.stop_id);
      return choice && row.source === 'quick' ? [this.toDto(row, choice)] : [];
    }),
  );
  private readonly key = computed(() => JSON.stringify(this.payload()));
  /** The figures on screen belong to the choices on screen. */
  readonly synced = computed(
    () => this.previewKey() !== null && this.previewKey() === this.key(),
  );
  readonly payable = computed(() =>
    (this.preview()?.stops ?? []).filter((r) => this.isPayable(r)),
  );

  readonly received = computed(
    () => this.receivedInput() ?? this.preview()?.summary.expected_total ?? 0,
  );
  readonly difference = computed(
    () =>
      (toCents(this.received()) -
        toCents(this.preview()?.summary.expected_total ?? 0)) /
      100,
  );
  readonly absDifference = computed(() => Math.abs(this.difference()));
  /** Transfers and cards are not handed in: only cash can be short. */
  readonly shortageTooBig = computed(
    () =>
      toCents(this.difference()) +
        toCents(this.preview()?.summary.expected_cash ?? 0) <
      0,
  );

  readonly canSubmit = computed(() => {
    const p = this.preview();
    const opts = this.options();
    if (!p || !opts || this.submitting() || !this.synced()) return false;
    if (p.summary.errors_count > 0) return false;
    if (opts.cash_required && this.sessionId() === null) return false;
    return (
      this.difference() === 0 ||
      (!this.shortageTooBig() && this.reason().trim().length > 0)
    );
  });

  /** While the close travels, leaving would hide its result. */
  readonly canClose = (): boolean => !this.submitting();

  constructor() {
    this.recalc$
      .pipe(
        debounceTime(250),
        switchMap(() => {
          const stops = this.payload();
          return this.service.previewQuickClose(this.routeId(), stops).pipe(
            map((preview) => ({ preview, key: JSON.stringify(stops) })),
            catchError((e: unknown) => {
              this.onError(e);
              return of(null);
            }),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((result) => {
        if (!result) return;
        this.preview.set(result.preview);
        this.previewKey.set(result.key);
        // A remisión registered elsewhere drops its choice, so these figures no
        // longer match the choices left: ask again instead of staying blocked.
        if (!this.synced()) this.recalc$.next();
      });
  }

  ngOnInit(): void {
    this.reload();
    this.loadOptions();
  }

  private loadOptions(): void {
    this.optionsError.set(null);
    this.service
      .getCloseOptions(this.routeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (opts) => {
          this.options.set(opts);
          if (opts.cash_required && opts.sessions.length === 1) {
            this.sessionId.set(opts.sessions[0].id);
          }
        },
        error: (e) =>
          this.optionsError.set(
            parseApiError(e).userMessage || 'No se pudieron cargar las cajas abiertas.',
          ),
      });
  }

  /**
   * Reads the route again. Choices of remisiones that are still pending are
   * kept; those registered or removed elsewhere meanwhile are dropped.
   */
  reload(): void {
    this.previewKey.set(null);
    this.service
      .previewQuickClose(this.routeId(), [])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (p) => {
          const first = this.preview() === null;
          const pending = new Set(
            p.stops.filter((r) => r.source === 'quick').map((r) => r.stop_id),
          );
          this.preview.set(p);
          this.previewKey.set('[]');
          this.choices.update(
            (all) => new Map([...all].filter(([id]) => pending.has(id))),
          );
          if (first) {
            this.expanded.set(
              new Set(
                p.stops
                  .filter((r) => r.needs_withholding || this.paysInstallments(r))
                  .map((r) => r.stop_id),
              ),
            );
          }
          if (this.choices().size > 0) this.recalc$.next();
        },
        error: (e) => this.onError(e),
      });
  }

  retry(): void {
    this.notice.set(null);
    if (this.optionsError()) this.loadOptions();
    if (!this.synced()) this.reload();
  }

  // ===== Rows =====

  actionOf(row: QuickCloseRow): QuickCloseAction {
    if (row.source === 'registered') return row.action;
    return this.choices().get(row.stop_id)?.action ?? 'deliver';
  }

  methodOf(row: QuickCloseRow): string {
    return this.choices().get(row.stop_id)?.method ?? row.payment_method;
  }

  methodLabel(method: string): string {
    // Cobrada antes con varios medios, en el cierre detallado.
    if (method === 'mixed') return 'Combinado';
    return METHODS.find((m) => m.value === method)?.label ?? method;
  }

  /** Something is collected here, so its payment method can be chosen. */
  isPayable(row: QuickCloseRow): boolean {
    return (
      row.source === 'quick' && !row.is_prepaid && this.actionOf(row) === 'deliver'
    );
  }

  /** What the customer paid may be less than the balance: it must be looked at. */
  paysInstallments(row: QuickCloseRow): boolean {
    return row.source === 'quick' && row.is_installments && !row.is_prepaid;
  }

  deliveredUnits(row: QuickCloseRow, item: QuickCloseItemRow): number {
    if (row.source === 'registered') return item.delivered_quantity;
    const back = this.choices().get(row.stop_id)?.back?.[item.id] ?? 0;
    return item.dispatched_quantity - back;
  }

  unitsLabel(row: QuickCloseRow): string {
    const total = row.items.reduce((sum, i) => sum + i.dispatched_quantity, 0);
    const delivered = row.items.reduce((sum, i) => sum + this.deliveredUnits(row, i), 0);
    return delivered === total ? `${total}` : `${delivered} de ${total}`;
  }

  patch(stopId: number, change: Partial<Choice>): void {
    this.notice.set(null);
    this.choices.update((all) =>
      new Map(all).set(stopId, { ...all.get(stopId), ...change }),
    );
    this.recalc$.next();
  }

  toggleRow(row: QuickCloseRow): void {
    this.patch(row.stop_id, {
      action: this.actionOf(row) === 'deliver' ? 'release' : 'deliver',
    });
  }

  toggleExpand(stopId: number): void {
    this.expanded.update((set) => this.toggled(set, stopId));
  }

  setDelivered(row: QuickCloseRow, item: QuickCloseItemRow, delivered: number): void {
    const back = {
      ...this.choices().get(row.stop_id)?.back,
      [item.id]: item.dispatched_quantity - Number(delivered),
    };
    // Nothing left to deliver: it is a whole remisión that comes back.
    if (row.items.every((i) => (back[i.id] ?? 0) >= i.dispatched_quantity)) {
      this.patch(row.stop_id, { action: 'reject', back: undefined, serials: undefined });
      return;
    }
    this.patch(row.stop_id, { back });
  }

  /** Part of a line with serials comes back: the user says which ones. */
  asksSerials(row: QuickCloseRow, item: QuickCloseItemRow): boolean {
    const back = item.dispatched_quantity - this.deliveredUnits(row, item);
    return back > 0 && back < (item.serials?.length ?? 0);
  }

  serialsBack(row: QuickCloseRow, item: QuickCloseItemRow): number[] {
    return this.choices().get(row.stop_id)?.serials?.[item.id] ?? [];
  }

  toggleSerial(row: QuickCloseRow, item: QuickCloseItemRow, serialId: number): void {
    const picked = this.serialsBack(row, item);
    this.patch(row.stop_id, {
      serials: {
        ...this.choices().get(row.stop_id)?.serials,
        [item.id]: picked.includes(serialId)
          ? picked.filter((id) => id !== serialId)
          : [...picked, serialId],
      },
    });
  }

  setWithholding(stopId: number, key: keyof QuickCloseWithholding, value: unknown): void {
    this.patch(stopId, {
      withholding: {
        ...this.choices().get(stopId)?.withholding,
        [key]: Number(value) || 0,
      },
    });
  }

  setCollected(row: QuickCloseRow, value: unknown): void {
    this.patch(row.stop_id, { collected: Number(value) || 0 });
  }

  // ===== Payment method of several remisiones =====

  togglePick(stopId: number): void {
    this.picked.update((set) => this.toggled(set ?? this.emptySet, stopId));
  }

  pickAll(): void {
    const all = this.payable().map((r) => r.stop_id);
    this.picked.update((set) => new Set(set?.size === all.length ? [] : all));
  }

  applyMethod(method: QuickCloseMethod): void {
    for (const stopId of this.picked() ?? []) this.patch(stopId, { method });
    this.picked.set(null);
  }

  // ===== Keyboard: arrows move between rows, Supr removes the row =====

  onListKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement;
    if (!target.hasAttribute('data-row')) return;
    const boxes = Array.from(
      this.host.nativeElement.querySelectorAll<HTMLInputElement>('input[data-row]:enabled'),
    );
    const index = boxes.indexOf(target as HTMLInputElement);
    const stopId = Number(target.getAttribute('data-stop'));
    const row = this.preview()?.stops.find((r) => r.stop_id === stopId);
    switch (event.key) {
      case 'ArrowDown':
        boxes[index + 1]?.focus();
        break;
      case 'ArrowUp':
        boxes[index - 1]?.focus();
        break;
      case 'ArrowRight':
      case 'ArrowLeft':
        if (this.expanded().has(stopId) === (event.key === 'ArrowLeft')) {
          this.toggleExpand(stopId);
        }
        break;
      case 'Delete':
        if (row && !this.picked() && this.actionOf(row) === 'deliver') this.toggleRow(row);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  // ===== Confirmation =====

  setReceived(value: unknown): void {
    const amount = Number(value) || 0;
    const expected = this.preview()?.summary.expected_total ?? 0;
    this.receivedInput.set(toCents(amount) === toCents(expected) ? null : amount);
  }

  submit(item_serials?: ConfirmDispatchNoteItemSerialsDto[]): void {
    const p = this.preview();
    if (!p || !this.canSubmit()) return;
    const sessionId = this.sessionId();
    this.submitting.set(true);
    this.notice.set(null);
    this.service
      .quickClose(this.routeId(), {
        stops: this.payload(),
        preview_token: p.token,
        received_total: this.received(),
        ...(this.difference() !== 0 ? { difference_reason: this.reason().trim() } : {}),
        ...(sessionId !== null ? { cash_register_session_id: sessionId } : {}),
        ...(item_serials ? { item_serials } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ already_closed }) => {
          this.submitting.set(false);
          if (already_closed) {
            this.onAlreadyClosed();
            return;
          }
          this.toast.success('Ruta cerrada');
          this.closed.emit();
        },
        error: (e) => {
          this.submitting.set(false);
          if (this.serials()?.ask(e, (s) => this.submit(s))) return;
          this.onError(e, true);
        },
      });
  }

  /** Another device closed it first: nothing of this screen was applied. */
  private onAlreadyClosed(): void {
    this.toast.info('Esta ruta ya estaba cerrada. Revisa cómo quedó.');
    this.closed.emit();
  }

  private onError(e: unknown, reload = false): void {
    const parsed = parseApiError(e);
    if (parsed.errorCode === 'DISPATCH_ROUTE_ALREADY_CLOSED') {
      this.onAlreadyClosed();
      return;
    }
    // `userMessage` keeps the server text (which remisión failed and why) when
    // it is written for the user, and never shows a technical one.
    this.notice.set(parsed.userMessage);
    if (reload || parsed.errorCode === 'DISPATCH_ROUTE_QUICK_CLOSE_STALE') this.reload();
  }

  private toggled(set: ReadonlySet<number>, id: number): ReadonlySet<number> {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  }

  private toDto(row: QuickCloseRow, choice: Choice): QuickCloseStopDto {
    const action = choice.action ?? 'deliver';
    if (action !== 'deliver') return { stop_id: row.stop_id, action };
    const items = Object.entries(choice.back ?? {})
      .filter(([, quantity]) => quantity > 0)
      .map(([id, undelivered_quantity]) => {
        const item = row.items.find((i) => i.id === Number(id));
        return {
          dispatch_note_item_id: Number(id),
          undelivered_quantity,
          ...(item && this.asksSerials(row, item)
            ? { serial_number_ids: this.serialsBack(row, item) }
            : {}),
        };
      });
    return {
      stop_id: row.stop_id,
      action,
      ...(choice.method ? { payment_method: choice.method } : {}),
      ...(items.length > 0 ? { items } : {}),
      ...(choice.withholding ? { withholding_breakdown: choice.withholding } : {}),
      ...(choice.collected !== undefined ? { collected_amount: choice.collected } : {}),
    };
  }
}
