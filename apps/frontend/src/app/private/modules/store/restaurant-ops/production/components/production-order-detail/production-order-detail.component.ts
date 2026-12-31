import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  SpinnerComponent,
  ToastService,
  TooltipComponent,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { formatStockWarningSummary } from '../../../../../../../core/utils/stock-shortage.util';
import {
  ProductionOrder,
  ProductionOrderLine,
  PLANTA_ORDER_DETAIL_BASE,
  ProductionOrderComponent,
  finishesInPlanta,
  isProductionRunning,
} from '../../interfaces';
import { ProductionOrdersService, ProductionSseService } from '../../services';
import { formatYieldQuantity } from '../../services/yield-unit.util';
import { ProductionSaleLinesComponent } from '../production-sale-lines/production-sale-lines.component';
import { formatProductionQty } from '../production-day-supplies/production-day-supplies.util';
import { openDialogOnce, productionErrorMessage } from '../../utils/production-action-guard.util';
import { AppImageDirective } from '../../../../../../../shared/directives/app-image.directive';

/**
 * Shared detail of one production order (QUI-995 / T13): product, quantity,
 * status, base recipe, sale link with every line, notes and add-ons, plus the
 * Iniciar / Completar / Cancelar actions over the existing endpoints. Hosts:
 * the restaurant detail route and the modal opened from the sale detail,
 * the scheduled-orders screens and Planta.
 */
@Component({
  selector: 'app-production-order-detail',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AppImageDirective,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    CurrencyPipe,
    IconComponent,
    SpinnerComponent,
    TooltipComponent,
    ProductionSaleLinesComponent,
  ],
  template: `
    @if (loading() && !order()) {
      <div class="flex justify-center py-10"><app-spinner /></div>
    } @else if (order(); as o) {
      <div class="flex flex-col gap-4">
        <div class="flex items-start gap-3">
          @if (o.product?.image_url) {
            <img
              [appImage]="o.product!.image_url"
              display="112px"
              [alt]="o.product!.name"
              class="h-16 w-16 shrink-0 rounded-xl object-cover"
            />
          } @else {
            <div
              class="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl bg-muted text-text-secondary"
            >
              <app-icon name="flame" [size]="24" />
            </div>
          }
          <div class="min-w-0 flex-1">
            <p class="truncate text-base font-semibold text-text-primary">
              {{ displayName() || 'Producción #' + o.id }}
            </p>
            <p class="text-sm text-text-secondary">
              {{ o.order_number || '#' + o.id }} · Planeado:
              {{ qty(o.planned_qty) }}
              @if (o.produced_qty != null) {
                · Producido: {{ qty(o.produced_qty) }}
              }
            </p>
            @if (o.plant) {
              <p class="text-sm text-text-secondary" data-testid="order-plant">
                Planta: {{ o.plant.name }}
              </p>
            }
            <div class="mt-1 flex flex-wrap items-center gap-1">
              <app-badge [variant]="statusVariant(o.status)" size="sm">
                {{ statusLabel(o.status) }}
              </app-badge>
              @if (o.source === 'order') {
                <app-badge variant="neutral" size="sm" badgeStyle="outline">Venta</app-badge>
              }
            </div>
          </div>
        </div>

        @if (hasMissingRecipe()) {
          <div class="flex flex-wrap items-center gap-2" role="status">
            <app-tooltip
              content="Esta línea va a producción y no tiene receta vigente"
              color="default"
              size="sm"
            >
              <span tabindex="0" data-testid="missing-recipe-pill">
                <app-badge variant="warning" size="sm">
                  <span class="inline-flex items-center gap-1">
                    <app-icon name="alert-triangle" [size]="12" />
                    Sin receta
                  </span>
                </app-badge>
              </span>
            </app-tooltip>
            <button
              type="button"
              class="inline-flex items-center gap-1 rounded-md border border-amber-400 bg-white px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100 transition-colors cursor-pointer"
              (click)="openCreateRecipe()"
            >
              Crear receta
            </button>
          </div>
        }

        @if (baseComponents().length > 0) {
          <section>
            <h3 class="mb-1 text-sm font-semibold text-text-primary">Receta base</h3>
            <ul class="flex flex-col gap-1 text-sm">
              @for (c of baseComponents(); track $index) {
                <li class="flex items-center gap-2">
                  @if (c.image_url) {
                    <img
                      [appImage]="c.image_url"
                      display="112px"
                      [alt]="c.name"
                      class="h-8 w-8 shrink-0 rounded-md object-cover"
                      loading="lazy"
                    />
                  }
                  <span class="text-text-primary">{{ c.name }}</span>
                  <span class="ml-auto text-text-secondary">
                    {{ c.quantity }}{{ c.unit ? ' ' + c.unit : '' }}
                  </span>
                </li>
              }
            </ul>
          </section>
        }

        @if (o.sale_order || (o.order_lines?.length ?? 0) > 0) {
          <section>
            <h3 class="mb-1 text-sm font-semibold text-text-primary">Pedido de venta</h3>
            <app-production-sale-lines
              [saleOrder]="o.sale_order ?? null"
              [lines]="o.order_lines ?? []"
              [productName]="displayName()"
            />
          </section>
        }

        <app-card title="Insumos: planificado vs consumido" [responsive]="true">
          @if (lines().length === 0) {
            <p class="text-sm text-text-secondary">Sin desglose de consumo</p>
          } @else {
            <div class="overflow-x-auto">
              <table class="w-full text-sm">
                <thead>
                  <tr class="text-left text-[11px] uppercase text-text-secondary">
                    <th class="py-1 pr-2">Insumo</th>
                    <th class="py-1 pr-2 text-right">Planificado</th>
                    <th class="py-1 pr-2 text-right">Consumido</th>
                    <th class="py-1 pr-2 text-right">Costo unit.</th>
                    <th class="py-1 text-right">Costo total</th>
                  </tr>
                </thead>
                <tbody>
                  @for (line of lines(); track line.id) {
                    <tr class="border-t border-border">
                      <td class="py-1 pr-2 text-text-primary">
                        {{ lineName(line) }}
                        @if (line.component_product?.stock_unit) {
                          <span class="text-text-secondary"> ({{ line.component_product?.stock_unit }})</span>
                        }
                      </td>
                      <td class="py-1 pr-2 text-right">{{ num(line.planned_qty) }}</td>
                      <td class="py-1 pr-2 text-right">{{ num(line.consumed_qty ?? 0) }}</td>
                      <td class="py-1 pr-2 text-right">
                        @if (toNumber(line.unit_cost) != null) {
                          {{ toNumber(line.unit_cost) | currency }}
                        } @else {
                          —
                        }
                      </td>
                      <td class="py-1 text-right font-medium">
                        @if (toNumber(line.total_cost) != null) {
                          {{ toNumber(line.total_cost) | currency }}
                        } @else {
                          —
                        }
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </app-card>

        @if (canStart() || canComplete() || canCancel() || canRestart()) {
          <div class="flex flex-wrap justify-end gap-2">
            @if (canRestart()) {
              <app-button variant="primary" [loading]="busy()" [disabled]="dialogOpen()" (clicked)="restart()">
                Volver a iniciar
              </app-button>
            }
            @if (canCancel()) {
              <app-button variant="outline-danger" [disabled]="busy() || dialogOpen()" (clicked)="cancel()">
                Cancelar
              </app-button>
            }
            @if (canStart()) {
              <app-button variant="outline" [disabled]="busy() || dialogOpen()" (clicked)="start()">
                Iniciar
              </app-button>
            }
            @if (canComplete()) {
              <app-button variant="primary" [loading]="busy()" [disabled]="dialogOpen()" (clicked)="complete()">
                Completar
              </app-button>
            }
          </div>
        }
      </div>
    } @else {
      <p class="py-6 text-center text-sm text-text-secondary">
        No se pudo cargar la orden de producción.
      </p>
    }
  `,
})
export class ProductionOrderDetailComponent {
  private readonly service = inject(ProductionOrdersService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly sse = inject(ProductionSseService);
  private readonly router = inject(Router);

  readonly orderId = input<number | null>(null);
  /** Emitted after start / complete / cancel so hosts refresh their lists. */
  readonly changed = output<void>();

  readonly order = signal<ProductionOrder | null>(null);
  readonly loading = signal(false);
  readonly busy = signal(false);
  /** A confirm/prompt dialog is open: blocks a second one from a double click. */
  readonly dialogOpen = signal(false);

  readonly baseComponents = computed<ProductionOrderComponent[]>(
    () => this.order()?.base_recipe?.components ?? [],
  );
  readonly hasMissingRecipe = computed<boolean>(() => {
    const state = this.order()?.production_recipe_state;
    return state === 'missing' || state === 'inactive';
  });
  readonly lines = computed<ProductionOrderLine[]>(() => this.order()?.lines ?? []);
  readonly canStart = computed(() => this.order()?.status === 'draft');
  readonly canComplete = computed(() => {
    const s = this.order()?.status;
    // A partially finished order (Planta) stays running until it is completed.
    return s === 'draft' || (s != null && isProductionRunning(s));
  });
  readonly canCancel = computed(() => {
    const s = this.order()?.status;
    return s === 'draft' || s === 'in_progress';
  });
  /** S21: the backend decides (cancelled order, active sale, live production line). */
  readonly canRestart = computed(() => {
    const o = this.order();
    return o?.status === 'cancelled' && o.can_restart === true;
  });
  /** S19: "Producto · Variante". */
  readonly displayName = computed(() => {
    const o = this.order();
    return o?.product?.name
      ? ProductionOrdersService.displayName(o.product.name, o.product_variant?.name)
      : '';
  });

  constructor() {
    effect(() => {
      const id = this.orderId();
      untracked(() => {
        this.order.set(null);
        if (id != null) this.load(id);
      });
    });
    // Only events of the order on screen reload it (and silently).
    this.sse.listen(
      this.destroyRef,
      () => {
        const id = this.orderId();
        if (id != null && !this.busy()) this.load(id);
      },
      (event) => event.id === this.orderId(),
    );
  }

  statusLabel = ProductionOrdersService.statusLabelSafe;
  statusVariant = ProductionOrdersService.statusBadgeVariant;

  lineName(line: ProductionOrderLine): string {
    return line.component_product?.name ?? `Producto #${line.component_product_id}`;
  }

  /** Plain quantity for the supplies table (no yield unit: each line has its own), as the day panel shows it. */
  num(value: number | string | null | undefined): string {
    return formatProductionQty(value);
  }

  toNumber(value: number | string | null | undefined): number | null {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  qty(value: number | string | null | undefined): string {
    const o = this.order();
    const n = Number(value ?? 0);
    const text = Number.isInteger(n) ? String(n) : n.toFixed(2);
    return formatYieldQuantity(value, o?.recipe?.yield_unit, text);
  }

  /** In-flight detail request: a newer load cancels it so a late answer never overwrites the order on screen. */
  private loadSub: Subscription | null = null;

  private load(id: number): void {
    this.loadSub?.unsubscribe();
    this.loading.set(true);
    this.loadSub = this.service
      .getById(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (o) => {
          if (id !== this.orderId()) return;
          this.order.set(o);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.toast.error(typeof err === 'string' ? err : 'Error al cargar la orden de producción');
        },
      });
  }

  openCreateRecipe(): void {
    const o = this.order();
    if (!o?.product_id) return;
    const variantId = o.product_variant_id ?? o.product_variant?.id ?? null;
    void this.router.navigate(['/admin/restaurant-ops/recipes/new'], {
      queryParams: {
        product_id: o.product_id,
        ...(variantId != null ? { product_variant_id: variantId } : {}),
        returnUrl: this.router.url,
      },
    });
  }

  async start(): Promise<void> {
    const o = this.order();
    if (!o || this.busy() || this.dialogOpen()) return;
    const ok = await this.confirm({
      title: 'Iniciar producción',
      message: '¿Iniciar esta orden de producción?',
      confirmText: 'Iniciar',
      cancelText: 'Cancelar',
    });
    if (!ok) return;
    this.run(this.service.start(o.id), 'Producción iniciada', 'Error al iniciar la producción');
  }

  async complete(): Promise<void> {
    const o = this.order();
    if (!o || this.busy() || this.dialogOpen()) return;
    if (finishesInPlanta(o.status)) {
      void this.router.navigate([PLANTA_ORDER_DETAIL_BASE, o.id]);
      return;
    }
    const name = this.displayName() || `#${o.id}`;

    if (o.source === 'order') {
      // Linked to a sale: the quantity is the purchased one, no batch rounding.
      const ok = await this.confirm({
        title: `Completar producción de ${name}`,
        message: `Se registrará lo producido (${this.qty(o.planned_qty)}) y quedará reservado para el pedido ${o.sale_order?.order_number ?? ''}.`,
        confirmText: 'Completar',
        cancelText: 'Cancelar',
      });
      if (!ok) return;
      this.doComplete(o, Number(o.planned_qty));
      return;
    }

    // Manual order: same whole-batch UX as the production list (QUI-965).
    const rawYield = Number(o.recipe?.yield_quantity);
    const yieldQty = Number.isFinite(rawYield) && rawYield > 0 ? rawYield : 1;
    const unit = o.recipe?.yield_unit ?? 'unidades';
    const plannedBatches = Math.max(1, Math.round(Number(o.planned_qty) / yieldQty));
    const value = await openDialogOnce(this.dialogOpen, () => this.dialog.prompt({
      title: `Completar producción de ${name}`,
      message: `Indica cuántas tandas de la receta se hicieron (cada tanda rinde ${formatYieldQuantity(yieldQty, unit, String(yieldQty))}). Al confirmar, se descuentan los insumos y se suma el stock del producto terminado.`,
      placeholder: 'Número de tandas',
      defaultValue: String(plannedBatches),
      confirmText: 'Completar y registrar stock',
      cancelText: 'Cancelar',
      inputType: 'number',
    }));
    if (value == null) return;
    const batches = Number(value);
    if (!Number.isInteger(batches) || batches < 1) {
      this.toast.error('Las tandas deben ser un número entero mayor o igual a 1');
      return;
    }
    this.doComplete(o, batches * yieldQty);
  }

  async restart(): Promise<void> {
    const o = this.order();
    if (!o || this.busy() || this.dialogOpen()) return;
    const ok = await this.confirm({
      title: 'Volver a iniciar',
      message: `La orden de "${this.displayName() || `#${o.id}`}" volverá a quedar en espera con la cantidad y la entrega vigentes de la venta.`,
      confirmText: 'Volver a iniciar',
      cancelText: 'Cancelar',
    });
    if (!ok) return;
    this.run(this.service.restart(o.id), 'Producción reiniciada', 'Error al volver a iniciar la producción');
  }

  async cancel(): Promise<void> {
    const o = this.order();
    if (!o || this.busy() || this.dialogOpen()) return;
    const ok = await this.confirm({
      title: 'Cancelar producción',
      message: `¿Cancelar la producción de "${o.product?.name ?? `#${o.id}`}"? Esta acción no se puede deshacer.`,
      confirmText: 'Cancelar producción',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (!ok) return;
    this.run(this.service.cancel(o.id), 'Producción cancelada', 'Error al cancelar la producción');
  }

  private confirm(options: Parameters<DialogService['confirm']>[0]): Promise<boolean | null> {
    return openDialogOnce(this.dialogOpen, () => this.dialog.confirm(options));
  }

  private doComplete(o: ProductionOrder, producedQty: number): void {
    this.busy.set(true);
    this.service
      .complete(o.id, { produced_qty: producedQty })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (done) => {
          this.toast.success('Producción completada: stock generado y consumos registrados');
          if (done?.stock_warnings?.length) {
            this.toast.warning(formatStockWarningSummary(done.stock_warnings));
          }
          this.afterAction(o.id);
        },
        error: (err) => this.onError(err, 'Error al completar la producción'),
      });
  }

  private run(
    call: ReturnType<ProductionOrdersService['start']>,
    okMessage: string,
    errorMessage: string,
  ): void {
    const id = this.order()?.id;
    if (id == null) return;
    this.busy.set(true);
    call.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.toast.success(okMessage);
        this.afterAction(id);
      },
      error: (err) => this.onError(err, errorMessage),
    });
  }

  private afterAction(id: number): void {
    this.busy.set(false);
    this.changed.emit();
    this.load(id);
  }

  private onError(err: unknown, fallback: string): void {
    this.busy.set(false);
    this.toast.error(productionErrorMessage(err, fallback));
  }
}
