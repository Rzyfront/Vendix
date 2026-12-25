import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { NgClass } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subscription } from 'rxjs';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  BadgeComponent,
  CardComponent,
  DialogService,
  ModalComponent,
  ToastService,
} from '../../../../../../shared/components';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import type { ReturnDecisionRecord, ReturnLineOptions } from '../../interfaces/order.interface';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { StoreOrdersService } from '../../services/store-orders.service';

const MONEY_DECISIONS = new Set(['refund', 'partial_refund', 'store_credit']);
const MOVING_STATES = new Set(['requested', 'approved', 'pending_approval', 'processing']);

/** Qué se decidió, en palabras de la persona. */
export function returnDecisionLabel(
  row: Pick<ReturnDecisionRecord, 'decision' | 'replacement_status' | 'refunds'>,
): string {
  if (MONEY_DECISIONS.has(row.decision) && row.refunds?.state !== 'completed') {
    const is_moving = row.refunds && MOVING_STATES.has(row.refunds.state);
    return is_moving ? 'Dinero en proceso' : 'El dinero no salió';
  }
  if (row.decision === 'refund') return 'Se devolvió el dinero';
  if (row.decision === 'partial_refund') return 'Se devolvió una parte del dinero';
  if (row.decision === 'store_credit') return 'Quedó como saldo a favor';
  if (row.decision === 'customer_assumes') return 'Lo asumió el cliente';
  if (row.replacement_status === 'pending') return 'Por reponer';
  return row.replacement_status === 'delivered' ? 'Se repuso' : 'Ya no se repone';
}

const PRODUCT_LABELS: Record<ReturnDecisionRecord['inventory_action'], string> = {
  restock: 'volvió a la venta',
  write_off: 'dañado',
  no_return: 'no volvió',
};

/**
 * QUI-1402 — qué se decidió con cada producto devuelto: decisión, motivo, quién y cuándo.
 * Lo que quedó por reponer se entrega desde aquí.
 */
@Component({
  selector: 'app-order-return-decisions',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    NgClass, BadgeComponent, ButtonComponent, CardComponent, IconComponent, ModalComponent,
  ],
  template: `
    @if (rows().length > 0 || hasLoadError()) {
      <app-card shadow="sm" [responsivePadding]="true" data-testid="return-decisions-card">
        <h2 class="text-xs font-bold text-text-primary uppercase tracking-wider mb-3 flex items-center gap-2">
          <app-icon name="package-check" [size]="14" class="text-primary" />
          Devoluciones
        </h2>
        @if (hasLoadError()) {
          <div
            role="alert"
            data-testid="return-load-error"
            class="flex flex-wrap items-center justify-between gap-2 text-sm text-text-secondary"
            [class.mb-3]="rows().length > 0"
          >
            <span>{{ rows().length > 0 ? 'No se pudo actualizar.' : 'No se pudo cargar.' }}</span>
            <app-button variant="outline" size="sm" data-testid="return-retry" (clicked)="retry()">Reintentar</app-button>
          </div>
        }
        <ul class="space-y-2">
          @for (row of rows(); track row.id) {
            <li class="p-3 bg-surface rounded-xl border border-border min-w-0">
              <div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                <p class="text-sm font-semibold text-text-primary break-words min-w-0">
                  {{ row.quantity }} × {{ row.order_items.product_name }}
                </p>
                <app-badge [variant]="needsAttention(row) ? 'warning' : 'neutral'" size="xs">
                  {{ label(row) }}
                </app-badge>
              </div>
              <p class="text-xs text-text-secondary mt-1 break-words">
                {{ row.reason }} · {{ productLabel(row) }}
              </p>
              @if (row.replacement_serials) {
                <p class="text-xs text-text-secondary mt-0.5 break-all">Serial entregado: {{ row.replacement_serials }}</p>
              }
              <p class="text-xs text-text-secondary mt-0.5">
                {{ nameOf(row.decided_by) }} · {{ dateTime(row.created_at) }}
              </p>
              @if (row.replacement_status === 'pending' && canAct()) {
                <div class="mt-2 flex flex-wrap gap-2">
                  <app-button
                    variant="primary"
                    size="sm"
                    data-testid="return-deliver"
                    [disabled]="busyId() !== null"
                    (clicked)="deliver(row)"
                  >{{ busyId() === row.id ? 'Guardando…' : 'Entregar reposición' }}</app-button>
                  <app-button
                    variant="ghost"
                    size="sm"
                    data-testid="return-cancel"
                    [disabled]="busyId() !== null"
                    (clicked)="cancel(row)"
                  >Ya no se repone</app-button>
                </div>
              }
            </li>
          }
        </ul>
      </app-card>
    }

    @if (picking(); as pick) {
      <app-modal
        [isOpen]="true"
        (isOpenChange)="$event ? null : picking.set(null)"
        title="Seriales que entregas"
        size="sm"
        [fullScreenOnMobile]="true"
      >
        <p class="text-sm text-text-primary mb-3">
          {{ pick.row.order_items.product_name }} ({{ picked().length }}/{{ pick.needed }})
        </p>
        <div class="flex flex-wrap gap-2">
          @for (serial of pick.line.available_serials; track serial.id) {
            @let on = picked().includes(serial.id);
            <button
              type="button"
              role="checkbox"
              [attr.aria-checked]="on"
              [disabled]="!on && pick.needed > 1 && picked().length >= pick.needed"
              (click)="toggle(serial.id, pick.needed)"
              class="min-h-11 px-3 rounded-xl border text-sm font-mono break-all transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              [ngClass]="on
                ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                : 'border-border bg-surface text-text-primary'"
            >{{ serial.serial_number }}</button>
          } @empty {
            <p class="text-sm text-text-secondary">No hay seriales disponibles de este producto.</p>
          }
        </div>
        <div slot="footer" class="flex justify-end gap-2">
          <app-button variant="ghost" (clicked)="picking.set(null)">Cancelar</app-button>
          <app-button
            variant="primary"
            [disabled]="picked().length !== pick.needed || busyId() !== null"
            (clicked)="run(pick.row, picked())"
          >Entregar reposición</app-button>
        </div>
      </app-modal>
    }
  `,
})
export class OrderReturnDecisionsComponent {
  readonly orderId = input.required<string | number>();
  /** Cambia cuando la orden se vuelve a leer. */
  readonly tick = input(0);
  readonly canAct = input(false);
  readonly changed = output<void>();

  private readonly orders = inject(StoreOrdersService);
  private readonly dialog = inject(DialogService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly rows = signal<ReturnDecisionRecord[]>([]);
  /** La última lectura falló: se conserva lo ya leído. */
  readonly hasLoadError = signal(false);
  readonly busyId = signal<number | null>(null);
  readonly picking = signal<{
    row: ReturnDecisionRecord;
    line: ReturnLineOptions;
    needed: number;
  } | null>(null);
  readonly picked = signal<number[]>([]);
  readonly label = returnDecisionLabel;
  private request: Subscription | null = null;
  private loadedId: string | null = null;

  constructor() {
    effect(() => {
      const id = String(this.orderId());
      this.tick();
      untracked(() => this.load(id));
    });
    this.destroyRef.onDestroy(() => this.request?.unsubscribe());
  }

  needsAttention(row: ReturnDecisionRecord): boolean {
    return (
      row.replacement_status === 'pending' ||
      (MONEY_DECISIONS.has(row.decision) && row.refunds?.state !== 'completed')
    );
  }

  productLabel(row: ReturnDecisionRecord): string {
    if (row.decision === 'partial_refund' && row.inventory_action === 'no_return') return 'solo dinero';
    return row.decision === 'customer_assumes' && row.inventory_action === 'no_return'
      ? 'se lo quedó el cliente'
      : PRODUCT_LABELS[row.inventory_action];
  }

  nameOf(person: ReturnDecisionRecord['decided_by']): string {
    return [person?.first_name, person?.last_name].filter(Boolean).join(' ') || 'Sin registrar';
  }

  dateTime(value: string): string {
    return formatPanelDateTime(value, this.settings.timezone());
  }

  /** Con serial, primero se elige cuál se entrega. */
  deliver(row: ReturnDecisionRecord): void {
    if (this.busyId() !== null) return;
    this.busyId.set(row.id);
    this.orders
      .getReturnOptions(String(this.orderId()))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ lines }) => {
          this.busyId.set(null);
          const line = lines.find((item) => item.order_item_id === row.order_item_id);
          if (!line?.is_serialized) return this.run(row, []);
          this.picked.set([]);
          this.picking.set({ row, line, needed: row.quantity * line.serials_per_unit });
        },
        error: (error) => this.fail(error),
      });
  }

  toggle(id: number, needed: number): void {
    this.picked.update((ids) =>
      ids.includes(id) ? ids.filter((row) => row !== id) : [...(needed === 1 ? [] : ids), id],
    );
  }

  run(row: ReturnDecisionRecord, serial_ids: number[]): void {
    this.send(
      row,
      this.orders.deliverReplacement(String(this.orderId()), row.id, serial_ids),
      'Producto repuesto',
    );
  }

  async cancel(row: ReturnDecisionRecord): Promise<void> {
    const is_sure = await this.dialog.confirm({
      title: 'Ya no se repone',
      message: `${row.quantity} × ${row.order_items.product_name} vuelve a quedar por decidir en el pedido.`,
      confirmText: 'Ya no se repone',
      cancelText: 'Volver',
      confirmVariant: 'primary',
    });
    if (!is_sure) return;
    this.send(
      row,
      this.orders.cancelReplacement(String(this.orderId()), row.id),
      'La reposición ya no está pendiente',
    );
  }

  retry(): void {
    this.load(String(this.orderId()));
  }

  private send(
    row: ReturnDecisionRecord,
    request: Observable<ReturnDecisionRecord[]>,
    done: string,
  ): void {
    if (this.busyId() !== null) return;
    this.busyId.set(row.id);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (rows) => {
        this.busyId.set(null);
        this.picking.set(null);
        this.hasLoadError.set(false);
        this.rows.set(rows);
        this.toast.success(done);
        this.changed.emit();
      },
      error: (error) => this.fail(error),
    });
  }

  private fail(error: unknown): void {
    this.busyId.set(null);
    this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar. Intenta de nuevo.');
    this.load(String(this.orderId()));
  }

  private load(orderId: string): void {
    this.request?.unsubscribe();
    if (orderId !== this.loadedId) {
      // Otro pedido: lo leído no es suyo.
      this.loadedId = orderId;
      this.rows.set([]);
      this.hasLoadError.set(false);
    }
    this.request = this.orders.getReturnDecisions(orderId).subscribe({
      next: (rows) => {
        this.hasLoadError.set(false);
        this.rows.set(Array.isArray(rows) ? rows : []);
      },
      error: () => this.hasLoadError.set(true),
    });
  }
}
