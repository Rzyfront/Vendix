import {
  Component,
  DestroyRef,
  TemplateRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import {
  ButtonComponent,
  DialogService,
  IconComponent,
  ModalComponent,
  ResponsiveDataViewComponent,
  ToastService,
} from '../../../../../../shared/components';
import type {
  ItemListCardConfig,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { InventoryService } from '../../../inventory/services/inventory.service';
import type {
  ProductReservationRefType,
  ProductReservationRow,
  ProductReservationsSummary,
} from '../../../inventory/interfaces';

const TYPE_LABELS: Record<ProductReservationRefType, string> = {
  order: 'Orden',
  transfer: 'Transferencia',
  adjustment: 'Ajuste',
  layaway: 'Separado',
  dispatch_note: 'Remisión',
};

/** Detail route per reservation type (verified in store_admin.routes.ts). */
const REFERENCE_ROUTES: Partial<Record<ProductReservationRefType, string>> = {
  order: '/admin/orders',
  layaway: '/admin/orders/layaway',
  dispatch_note: '/admin/orders/dispatch-notes',
};

/**
 * QUI-575 — single source for the product "Reservado" indicator: the
 * read-model total (same number as the mini section and the modal footer)
 * when it is loaded, otherwise the stock_levels fallback.
 */
export function resolveReservedIndicator(
  readModelTotal: number | null,
  stockLevelsReserved: number,
): number {
  return readModelTotal ?? stockLevelsReserved;
}

const EMPTY_SUMMARY: ProductReservationsSummary = {
  total_quantity: 0,
  reservation_count: 0,
  reference_count: 0,
  order_count: 0,
};

/**
 * QUI-575 — "Tienes N unidades reservadas en M órdenes" + modal with the
 * per-order detail of the product's active reservations and the release of
 * ONE reservation. The mini section and the modal read the same signals, so
 * the count, the table and the footer total never disagree.
 */
@Component({
  selector: 'app-product-reservations',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    ModalComponent,
    ResponsiveDataViewComponent,
    RouterLink,
  ],
  template: `
    @if (summary().reservation_count > 0) {
      <div
        class="mt-2 p-2.5 bg-surface rounded-lg border border-border flex items-center justify-between gap-2 text-xs"
        data-testid="product-reservations-summary"
      >
        <div class="flex items-center gap-1.5 text-text-secondary">
          <app-icon name="lock" size="14" class="text-amber-500"></app-icon>
          <span>{{ summaryText() }}</span>
        </div>
        <button
          type="button"
          class="font-bold text-primary-600 hover:text-primary-700 shrink-0 cursor-pointer"
          (click)="openDetail()"
          data-testid="product-reservations-open"
        >
          Ver detalle
        </button>
      </div>
    }

    @if (loadError(); as error) {
      <p
        class="mt-2 text-xs text-text-muted flex items-center gap-1.5"
        data-testid="product-reservations-error"
      >
        <app-icon name="alert-circle" size="12"></app-icon>
        <span>No se pudo cargar el detalle de reservas: {{ error }}</span>
      </p>
    }

    <app-modal
      [(isOpen)]="isOpen"
      title="Reservas activas"
      subtitle="Quién tiene reservadas unidades de este producto"
      size="xl"
      [fullScreenOnMobile]="true"
    >
      <p class="text-xs text-text-secondary mb-3">
        Liberar una reserva quita su protección: las unidades vuelven a estar
        disponibles para otra venta. La orden no se cancela; si se culmina
        después, igual descontará el stock. Si la orden aún es borrador o no
        está pagada, al promoverla o cobrarla el sistema vuelve a reservar lo
        que falte.
      </p>
      @if (loadError(); as error) {
        <p class="text-xs text-destructive mb-3" data-testid="product-reservations-modal-error">
          No se pudo cargar el detalle de reservas: {{ error }}
        </p>
      }

      <app-responsive-data-view
        [data]="rows()"
        [columns]="columns()"
        [cardConfig]="cardConfig"
        [actions]="actions"
        [mobileActions]="mobileActions"
        [loading]="loading()"
        emptyMessage="Este producto no tiene reservas activas"
        emptyIcon="inbox"
      />

      <!-- Pagination exception: bounded set (active reservations of ONE product);
           the footer total must add up every row to match the indicator. -->
      <div
        class="mt-3 flex items-center justify-between text-sm font-semibold text-text-primary"
        data-testid="product-reservations-total"
      >
        <span>Total reservado</span>
        <span>{{ summary().total_quantity }} {{ unitsLabel(summary().total_quantity) }}</span>
      </div>

      <div slot="footer" class="flex flex-col-reverse sm:flex-row justify-end gap-2">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cerrar</app-button>
        @if (summary().reservation_count > 0) {
          <app-button
            variant="outline"
            [loading]="releasingAll()"
            [disabled]="releasingId() !== null"
            (clicked)="releaseAll()"
            data-testid="product-reservations-release-all"
          >
            Liberar todas
          </app-button>
        }
      </div>
    </app-modal>

    <ng-template #referenceCell let-row>
      @if (referenceRoute(row); as route) {
        <a
          class="font-semibold text-primary-600 hover:underline"
          [routerLink]="route"
        >
          {{ referenceLabel(row) }}
        </a>
      } @else {
        <span class="font-semibold">{{ referenceLabel(row) }}</span>
      }
    </ng-template>
  `,
})
export class ProductReservationsComponent {
  private readonly inventoryService = inject(InventoryService);
  private readonly dialogService = inject(DialogService);
  private readonly toastService = inject(ToastService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  /** Monotonic id of the latest load; older answers are ignored. */
  private loadSeq = 0;

  /** Product whose reservations (all variants included) are listed. */
  readonly productId = input<number | null>(null);
  /** Emitted after any release so the parent refreshes its stock numbers. */
  readonly changed = output<void>();
  /**
   * Read-model total (summary.total_quantity) so the parent's "Reservado"
   * indicator shows the same number as this section and the modal.
   * Emits null when it is unknown (no product or the load failed).
   */
  readonly totalChange = output<number | null>();

  readonly isOpen = signal(false);
  readonly loading = signal(false);
  readonly rows = signal<ProductReservationRow[]>([]);
  readonly summary = signal<ProductReservationsSummary>(EMPTY_SUMMARY);
  readonly releasingId = signal<number | null>(null);
  readonly releasingAll = signal(false);
  /** Error of the last by-product load (null when it loaded fine). */
  readonly loadError = signal<string | null>(null);

  private readonly timezone = computed(() => this.settings.timezone());
  private readonly referenceCell =
    viewChild<TemplateRef<unknown>>('referenceCell');

  readonly summaryText = computed(() => {
    const s = this.summary();
    const refs =
      s.order_count === s.reference_count
        ? `${s.order_count} ${s.order_count === 1 ? 'orden' : 'órdenes'}`
        : `${s.reference_count} ${s.reference_count === 1 ? 'referencia' : 'referencias'}`;
    return `Tienes ${s.total_quantity} ${this.unitsLabel(s.total_quantity)} reservadas en ${refs}`;
  });

  readonly columns = computed<TableColumn[]>(() => [
    {
      key: 'reserved_for_id',
      label: 'Orden',
      template: this.referenceCell(),
      transform: (_v, row) => this.referenceLabel(row),
    },
    {
      key: 'customer_name',
      label: 'Cliente',
      transform: (_v, row) => this.partyLabel(row),
    },
    {
      key: 'variant_name',
      label: 'Variante',
      priority: 2,
      transform: (v) => v || '—',
    },
    {
      key: 'location_name',
      label: 'Almacén',
      priority: 2,
      transform: (v) => v || '—',
    },
    { key: 'quantity', label: 'Cantidad', align: 'right' },
    {
      key: 'created_at',
      label: 'Fecha',
      priority: 3,
      transform: (v) => this.formatDate(v),
    },
    {
      key: 'expires_at',
      label: 'Vence',
      priority: 3,
      transform: (v) => (v ? this.formatDate(v) : 'Sin vencimiento'),
    },
  ]);

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'reserved_for_id',
    titleTransform: (row: ProductReservationRow) => this.referenceLabel(row),
    subtitleKey: 'customer_name',
    subtitleTransform: (row: ProductReservationRow) => this.partyLabel(row),
    detailKeys: [
      { key: 'quantity', label: 'Cantidad', icon: 'package' },
      {
        key: 'variant_name',
        label: 'Variante',
        transform: (v: string | null) => v || '—',
      },
      {
        key: 'location_name',
        label: 'Almacén',
        transform: (v: string | null) => v || '—',
      },
      {
        key: 'created_at',
        label: 'Fecha',
        transform: (v: string | null) => this.formatDate(v),
      },
      {
        key: 'expires_at',
        label: 'Vence',
        transform: (v: string | null) =>
          v ? this.formatDate(v) : 'Sin vencimiento',
      },
    ],
  };

  private readonly releaseAction: TableAction = {
    label: 'Liberar reserva',
    icon: 'unlock',
    variant: 'danger',
    action: (row: ProductReservationRow) => void this.releaseOne(row),
    // Only order reservations are released one by one (see backend).
    show: (row: ProductReservationRow) => row.reserved_for_type === 'order',
    disabled: () => this.releasingId() !== null || this.releasingAll(),
  };

  readonly actions: TableAction[] = [this.releaseAction];

  /** Mobile cards cannot render the reference link, so they get an action. */
  readonly mobileActions: TableAction[] = [
    {
      label: 'Ver documento',
      icon: 'external-link',
      variant: 'secondary',
      action: (row: ProductReservationRow) => this.openReference(row),
      show: (row: ProductReservationRow) => this.referenceRoute(row) !== null,
    },
    this.releaseAction,
  ];

  constructor() {
    effect(() => {
      const id = this.productId();
      untracked(() => {
        if (id) {
          // New product: the parent falls back to stock_levels until loaded.
          this.totalChange.emit(null);
          this.load(id);
        } else {
          this.loadSeq++;
          this.rows.set([]);
          this.summary.set(EMPTY_SUMMARY);
          this.loading.set(false);
          this.loadError.set(null);
          this.totalChange.emit(null);
        }
      });
    });
  }

  openDetail(): void {
    this.isOpen.set(true);
    const id = this.productId();
    if (id) this.load(id);
  }

  /** Reloads the read model (used by the parent after its own release-all). */
  reload(): void {
    const id = this.productId();
    if (id) this.load(id);
  }

  /** Detail route of the reservation's document, or null when it has none. */
  referenceRoute(row: ProductReservationRow): (string | number)[] | null {
    const base = REFERENCE_ROUTES[row.reserved_for_type];
    return base ? [base, row.reserved_for_id] : null;
  }

  openReference(row: ProductReservationRow): void {
    const route = this.referenceRoute(row);
    if (route) void this.router.navigate(route);
  }

  referenceLabel(row: ProductReservationRow): string {
    const ref = row.reference_number ?? `#${row.reserved_for_id}`;
    return row.reserved_for_type === 'order'
      ? ref
      : `${TYPE_LABELS[row.reserved_for_type] ?? row.reserved_for_type} ${ref}`;
  }

  partyLabel(row: ProductReservationRow): string {
    if (row.reserved_for_type !== 'order') {
      return TYPE_LABELS[row.reserved_for_type] ?? row.reserved_for_type;
    }
    return row.customer_name || 'Venta anónima';
  }

  unitsLabel(quantity: number): string {
    return quantity === 1 ? 'unidad' : 'unidades';
  }

  async releaseOne(row: ProductReservationRow): Promise<void> {
    if (this.releasingId() !== null) return;
    const units = `${row.quantity} ${this.unitsLabel(row.quantity)}`;
    const confirmed = await this.dialogService.confirm({
      title: 'Liberar reserva',
      message:
        `Se liberarán ${units} reservadas para la orden ${this.referenceLabel(row)}. ` +
        'Quedarán disponibles para otras ventas. La orden NO se cancela: si se ' +
        'culmina después, igual descontará estas unidades del inventario. Si para ' +
        'entonces no hay stock suficiente, la entrega se bloqueará por falta de ' +
        'stock o, si la tienda permite sobreventa, el inventario quedará en negativo. ' +
        'Si la orden aún es borrador o no está pagada, al promoverla o cobrarla el ' +
        'sistema vuelve a reservar lo que falte; si ya no hay stock, ese paso ' +
        'puede fallar.',
      confirmText: 'Liberar reserva',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;

    this.releasingId.set(row.id);
    this.inventoryService
      .releaseReservation(row.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.releasingId.set(null);
          this.toastService.success(`Reserva liberada (${units})`);
          this.reload();
          this.changed.emit();
        },
        error: (message: string) => {
          this.releasingId.set(null);
          this.toastService.error(message || 'No se pudo liberar la reserva');
          this.reload();
        },
      });
  }

  async releaseAll(): Promise<void> {
    const id = this.productId();
    const total = this.summary().total_quantity;
    if (!id || total === 0) return;
    const otherDocs = this.rows().filter((r) => r.reserved_for_type !== 'order');
    const otherUnits = otherDocs.reduce((sum, r) => sum + r.quantity, 0);
    const otherWarning = otherDocs.length
      ? ` Ojo: también se liberan ${otherUnits} ${this.unitsLabel(otherUnits)} de ` +
        'otros documentos (separados, transferencias, remisiones o ajustes); un ' +
        'separado liberado se entrega sin descontar esas unidades del inventario.'
      : '';
    const confirmed = await this.dialogService.confirm({
      title: 'Liberar todas las reservas',
      message:
        `Se liberarán las ${total} ${this.unitsLabel(total)} reservadas de este producto. ` +
        'Quedarán disponibles para otras ventas. Las órdenes NO se cancelan: si se ' +
        'culminan después, igual descontarán el stock.' +
        otherWarning,
      confirmText: 'Liberar todas',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;

    this.releasingAll.set(true);
    this.inventoryService
      .releaseReservationsByProduct(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.releasingAll.set(false);
          this.toastService.success(
            `${response.data.released_count} reserva(s) liberadas (${response.data.total_quantity} unidades)`,
          );
          this.reload();
          this.changed.emit();
        },
        error: (message: string) => {
          this.releasingAll.set(false);
          this.toastService.error(message || 'No se pudieron liberar las reservas');
        },
      });
  }

  private load(productId: number): void {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    // A late answer of an older load (or another product) is ignored; the
    // newest load, or the productId reset, owns `loading`.
    const isStale = () =>
      seq !== this.loadSeq || this.productId() !== productId;
    this.inventoryService
      .getProductReservations(productId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (isStale()) return;
          const summary = response.data?.summary ?? EMPTY_SUMMARY;
          this.rows.set(response.data?.rows ?? []);
          this.summary.set(summary);
          this.loadError.set(null);
          this.loading.set(false);
          this.totalChange.emit(summary.total_quantity);
        },
        error: (message: string) => {
          if (isStale()) return;
          // Drop stale rows so the modal never shows outdated reservations.
          this.rows.set([]);
          this.summary.set(EMPTY_SUMMARY);
          this.loadError.set(message || 'error desconocido');
          this.loading.set(false);
          this.totalChange.emit(null);
        },
      });
  }

  private formatDate(value: string | null): string {
    return value ? formatStoreDateTime(value, this.timezone()) : '—';
  }
}
