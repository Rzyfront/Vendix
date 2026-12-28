import {
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable } from 'rxjs';
import { Router, RouterLink } from '@angular/router';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  AlertBannerComponent,
  DialogService,
  FilterValues,
  SelectorOption,
  StatsComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import {
  OrgInventoryService,
  OrgLocationRow,
} from '../../services/org-inventory.service';
import { OrgTransfersService } from '../../services/org-transfers.service';
import {
  CompleteOrgTransferItemRequest,
  CreateOrgTransferRequest,
  normalizeOrgTransferStatus,
  OrgTransfer,
  OrgTransferQuery,
  OrgTransferStats,
  OrgTransferStatus,
} from '../../interfaces/org-transfer.interface';
import { OrgTransferListComponent } from './components/transfer-list.component';
import { OrgTransferCreateModalComponent } from './components/transfer-create-modal.component';
import { OrgTransferDetailModalComponent } from './components/transfer-detail-modal.component';
import { TransferQuickMoveModalComponent } from '../../../../store/inventory/transfers/quick-move/transfer-quick-move-modal.component';
import type {
  TransferDispatchRequest,
} from '../../../../store/inventory/transfers/advanced/transfer-flow-panel.component';
import {
  isTransferConflict,
  SHORTAGE_SUCCESS,
  transferMoved,
  type ShortageDecision,
  type TransferShortageRequest,
} from '../../../../store/inventory/transfers/advanced/transfer-shortage';
import type { TransferFlowNote } from '../../../../store/inventory/transfers/advanced/transfer-advanced';
import type {
  TransferPayload,
  TransferPickerRow,
  TransferProductSearchFn,
} from '../../../../store/inventory/transfers/quick-move/transfer-draft';
import { ListUrlConfig, ListUrlStateService, lastPageIfEmptied, urlOneOf } from '../../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

const LIST_URL: ListUrlConfig = {
  path: '/admin/inventory/transfers',
  rules: {
    status: urlOneOf([
      'pending',
      'approved',
      'in_transit',
      'partially_received',
      'received',
      'closed_with_loss',
      'cancelled',
    ]),
    alert: urlOneOf(['with_alert']),
  },
};

/**
 * ORG_ADMIN — Transferencias de stock con lifecycle completo
 * (pending → approved → in_transit → received) y opción de cancelar en cualquier
 * estado no terminal.
 *
 * Permission gating:
 *   - `organization:inventory:transfers:read`     → entrar
 *   - `organization:inventory:transfers:create`   → "Nueva transferencia"
 *   - `organization:inventory:transfers:approve`  → "Aprobar"
 *   - `organization:inventory:transfers:dispatch` → "Despachar" (origen pierde stock)
 *   - `organization:inventory:transfers:complete` → "Completar recepción"
 *   - `organization:inventory:transfers:cancel`   → "Cancelar"
 *
 * Todos los gates exigen además `operatingScope === 'ORGANIZATION'`. STORE-scoped
 * orgs siguen usando `/store/inventory/transfers`.
 */
@Component({
  selector: 'vendix-org-transfers',
  standalone: true,
  imports: [
    RouterLink,
    AlertBannerComponent,
    StatsComponent,
    OrgTransferListComponent,
    OrgTransferCreateModalComponent,
    OrgTransferDetailModalComponent,
    TransferQuickMoveModalComponent,
  ],
  template: `
    <div class="w-full">
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <app-stats
          title="Total"
          [value]="stats().total"
          smallText="Transferencias creadas"
          iconName="repeat"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="statsLoading()"
        />
        <app-stats
          title="Pendientes"
          [value]="stats().pending"
          smallText="Por aprobar"
          iconName="clock"
          iconBgColor="bg-gray-100"
          iconColor="text-gray-500"
          [loading]="statsLoading()"
        />
        <app-stats
          title="En tránsito"
          [value]="stats().in_transit"
          smallText="En camino"
          iconName="truck"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="statsLoading()"
        />
        <app-stats
          title="Recibidas"
          [value]="stats().received"
          smallText="Stock aplicado"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="statsLoading()"
        />
      </div>

      @if (!isOrgScope()) {
        <app-alert-banner variant="warning" icon="lock" class="mx-2 md:mx-0 mb-2 md:mb-4">
          <div class="flex flex-col md:flex-row md:items-center md:justify-between gap-2">
            <span>
              Modo STORE activo. Las transferencias inter-tienda están disponibles solo en modo ORGANIZATION.
            </span>
            <a
              routerLink="/admin/settings/operating-scope"
              class="text-sm font-medium underline hover:no-underline whitespace-nowrap"
            >
              Cambiar modo →
            </a>
          </div>
        </app-alert-banner>
      }

      <app-org-transfer-list
        [transfers]="transfers()"
        [isLoading]="loading()"
        [paginationData]="pagination()"
        [canCreate]="canCreate()"
        [searchValue]="searchTerm()"
        [filterValues]="filterValues()"
        (search)="onSearch($event)"
        (filterChange)="onFilterChange($event)"
        (clearFilters)="onClearFilters()"
        (actionClick)="onActionClick($event)"
        (viewDetail)="onViewDetail($event)"
        (pageChange)="onPageChange($event)"
      />

      @defer (when showQuickMoveModal()) {
        <app-transfer-quick-move-modal
          [isOpen]="showQuickMoveModal()"
          [isSubmitting]="isSubmitting()"
          [locations]="locationOptions()"
          [searchFn]="searchProductsFn"
          advancedRoute="/admin/inventory/transfers/new"
          (isOpenChange)="showQuickMoveModal.set($event)"
          (cancel)="showQuickMoveModal.set(false)"
          (quickMove)="onQuickMove($event)"
          (useDetailedFlow)="onUseDetailedFlow()"
        ></app-transfer-quick-move-modal>
      }

      @defer (when showCreateModal()) {
        <app-org-transfer-create-modal
          [isOpen]="showCreateModal()"
          [isSubmitting]="isSubmitting()"
          [locations]="locationOptions()"
          (isOpenChange)="showCreateModal.set($event)"
          (cancel)="showCreateModal.set(false)"
          (save)="onCreate($event)"
        />
      }

      @defer (when showDetailModal()) {
        <app-org-transfer-detail-modal
          [isOpen]="showDetailModal()"
          [transfer]="selectedTransfer()"
          [isProcessing]="isSubmitting()"
          [canApprove]="canApprove()"
          [canDispatch]="canDispatch()"
          [canComplete]="canComplete()"
          [canCancel]="canCancel()"
          (isOpenChange)="showDetailModal.set($event)"
          (closed)="showDetailModal.set(false)"
          (approveTransfer)="onApprove($event)"
          (dispatchTransfer)="onDispatch($event)"
          (dispatchWithCount)="onDispatchWithCount($event)"
          (shortage)="onShortage($event)"
          (openNote)="onOpenNote($event)"
          (completeTransfer)="onComplete($event.transfer, $event.items, $event.shortages)"
          (cancelTransfer)="onCancel($event)"
        />
      }
    </div>
  `,
})
export class OrgTransfersComponent implements OnInit {
  private readonly authFacade = inject(AuthFacade);
  private readonly destroyRef = inject(DestroyRef);
  private readonly orgInventory = inject(OrgInventoryService);
  private readonly orgTransfers = inject(OrgTransfersService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly router = inject(Router);
  private readonly listUrl = inject(ListUrlStateService);

  readonly transfers = signal<OrgTransfer[]>([]);
  readonly loading = signal(false);
  readonly statsLoading = signal(false);
  readonly isSubmitting = signal(false);

  readonly showCreateModal = signal(false);
  readonly showQuickMoveModal = signal(false);
  readonly showDetailModal = signal(false);
  readonly selectedTransfer = signal<OrgTransfer | null>(null);

  readonly locationOptions = signal<SelectorOption[]>([]);
  readonly pagination = signal({
    page: 1,
    limit: initialPageSize(25),
    total: 0,
    totalPages: 0,
  });
  readonly stats = signal<OrgTransferStats>({
    total: 0,
    pending: 0,
    approved: 0,
    in_transit: 0,
    received: 0,
    cancelled: 0,
  });

  readonly searchTerm = signal('');
  readonly filterValues = signal<FilterValues>({});

  // ─── Permission / scope gating ──────────────────────────────────────────
  readonly isOrgScope = computed(
    () => this.authFacade.operatingScope() === 'ORGANIZATION',
  );
  readonly canCreate = computed(
    () =>
      this.isOrgScope() &&
      this.authFacade.hasPermission('organization:inventory:transfers:create'),
  );
  readonly canApprove = computed(
    () =>
      this.isOrgScope() &&
      this.authFacade.hasPermission('organization:inventory:transfers:approve'),
  );
  readonly canDispatch = computed(
    () =>
      this.isOrgScope() &&
      this.authFacade.hasPermission('organization:inventory:transfers:dispatch'),
  );
  readonly canComplete = computed(
    () =>
      this.isOrgScope() &&
      this.authFacade.hasPermission('organization:inventory:transfers:complete'),
  );
  readonly canCancel = computed(
    () =>
      this.isOrgScope() &&
      this.authFacade.hasPermission('organization:inventory:transfers:cancel'),
  );

  ngOnInit(): void {
    const { search, page, values } = this.listUrl.read(LIST_URL);
    this.searchTerm.set(search);
    this.filterValues.set(values);
    this.pagination.update((p) => ({ ...p, page }));
    this.loadStats();
    this.loadTransfers();
    this.loadLocations();
  }

  loadStats(): void {
    this.statsLoading.set(true);
    this.orgTransfers
      .getStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.stats.set(s);
          this.statsLoading.set(false);
        },
        error: () => {
          this.statsLoading.set(false);
        },
      });
  }

  loadTransfers(): void {
    this.loading.set(true);
    const pag = this.pagination();
    const { status, alert } = this.filterValues();
    const search = this.searchTerm();
    const query: OrgTransferQuery = {
      page: pag.page,
      limit: pag.limit,
      ...(status ? { status: status as OrgTransferStatus } : {}),
      ...(alert === 'with_alert' ? { with_alert: true } : {}),
      ...(search ? { search } : {}),
    };
    this.orgTransfers
      .list(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const data = res.data ?? [];
          const last = lastPageIfEmptied(data.length, res.meta?.total, pag.page, pag.limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.transfers.set(data);
          const total = res.meta?.total ?? data.length;
          const limit = res.meta?.limit ?? pag.limit;
          this.pagination.update((p) => ({
            ...p,
            total,
            limit,
            page: res.meta?.page ?? p.page,
            totalPages: res.meta?.total_pages ?? Math.ceil(total / Math.max(limit, 1)),
          }));
          this.loading.set(false);
        },
        error: (err) => {
          this.toast.error(err?.message || 'Error al cargar transferencias');
          this.loading.set(false);
        },
      });
  }

  loadLocations(): void {
    this.orgInventory
      .getLocations({ is_active: true, limit: 200 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const rows: OrgLocationRow[] = Array.isArray(res?.data) ? res.data : [];
          this.locationOptions.set(rows.map((row) => this.toLocationOption(row)));
        },
        error: () => this.locationOptions.set([]),
      });
  }

  // ─── Filter / search handlers ──────────────────────────────────────────

  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.pagination.update((p) => ({ ...p, page: 1 }));
    this.saveAndLoad();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set(values);
    this.pagination.update((p) => ({ ...p, page: 1 }));
    this.saveAndLoad();
  }

  onClearFilters(): void {
    this.searchTerm.set('');
    this.filterValues.set({});
    this.pagination.update((p) => ({ ...p, page: 1 }));
    this.saveAndLoad();
  }

  onPageChange(page: number): void {
    this.pagination.update((p) => ({ ...p, page }));
    this.saveAndLoad();
  }

  private saveAndLoad(): void {
    this.listUrl.write(LIST_URL, {
      search: this.searchTerm(),
      page: this.pagination().page,
      values: this.filterValues(),
    });
    this.loadTransfers();
  }

  onActionClick(action: string): void {
    if (action === 'create') {
      if (!this.canCreate()) {
        this.toast.error('No tienes permisos para crear transferencias');
        return;
      }
      // El movimiento rápido despacha y recibe en un paso: el backend exige
      // `dispatch`. Sin ese permiso se abre el asistente detallado.
      if (this.canDispatch()) {
        this.showQuickMoveModal.set(true);
      } else {
        this.showCreateModal.set(true);
      }
    } else if (action === 'advanced') {
      if (!this.canCreate()) {
        this.toast.error('No tienes permisos para crear transferencias');
        return;
      }
      void this.router.navigate(['/admin/inventory/transfers/new']);
    } else if (action === 'refresh') {
      this.refresh();
    }
  }

  onViewDetail(transfer: OrgTransfer): void {
    this.selectedTransfer.set(transfer);
    this.showDetailModal.set(true);
    this.reloadSelected(transfer.id);
  }

  /** El detalle completo trae remisiones, lotes y transporte. */
  private reloadSelected(id: number, only_if_moved = false): void {
    this.orgTransfers
      .findOne(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (full) => {
          const shown = this.selectedTransfer();
          if (!full || shown?.id !== id) return;
          if (only_if_moved && !transferMoved(shown, full)) return;
          this.selectedTransfer.set(full);
        },
        error: () => {
          /* se conserva la fila del listado */
        },
      });
  }

  /** D3 — despacho con conteo de salida desde el panel de la orden avanzada. */
  onDispatchWithCount(body: TransferDispatchRequest): void {
    const transfer = this.selectedTransfer();
    if (!transfer || !this.canDispatch() || this.isSubmitting()) return;
    this.isSubmitting.set(true);
    this.orgTransfers
      .dispatch(transfer.id, body)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.toast.success(
            updated?.dispatch_note
              ? `Despachada. Remisión de salida ${updated.dispatch_note.dispatch_number}.`
              : 'Transferencia despachada',
          );
          if (updated) this.selectedTransfer.set(updated);
          this.isSubmitting.set(false);
          this.refresh();
        },
        error: (err) => {
          this.toast.error(err?.message || 'Error al despachar');
          this.isSubmitting.set(false);
        },
      });
  }

  /** Decidir lo que falta, envío de ajuste o llegada de algo perdido (QUI-1452). */
  onShortage(request: TransferShortageRequest): void {
    const transfer = this.selectedTransfer();
    const allowed =
      request.path === 'resend' ? this.canDispatch() : this.canComplete();
    if (!transfer || !allowed || this.isSubmitting()) return;
    this.isSubmitting.set(true);
    this.orgTransfers
      .shortage(transfer.id, request)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.toast.success(SHORTAGE_SUCCESS[request.path]);
          if (updated) this.selectedTransfer.set(updated);
          this.isSubmitting.set(false);
          this.refresh();
        },
        error: (err) => {
          this.toast.error(err?.message || 'No se pudo registrar lo que faltaba');
          this.isSubmitting.set(false);
          // Otra persona registró algo: la ventana muestra lo que de verdad falta.
          if (isTransferConflict(err)) this.reloadSelected(transfer.id, true);
        },
      });
  }

  /**
   * Las remisiones viven en una tienda (`dispatch_notes` es por tienda) y el
   * panel de organización no tiene módulo de remisiones: se indica dónde verla.
   */
  onOpenNote(note: TransferFlowNote): void {
    const where = note.store?.name ? `la tienda ${note.store.name}` : 'su tienda';
    this.toast.info(
      `La remisión ${note.dispatch_number} está en ${where}: ábrela desde Remisiones de esa tienda para imprimirla.`,
      undefined,
      4000,
    );
  }

  // ─── Mutations ─────────────────────────────────────────────────────────

  /** Picker del movimiento rápido: una fila por variante (shape compartido). */
  readonly searchProductsFn: TransferProductSearchFn = (
    term: string,
    from: number,
    to: number,
  ): Observable<TransferPickerRow[]> =>
    this.orgTransfers.searchTransferableProducts(term, from, to, 30);

  /** D1: mover ahora entre bodegas de la organización, en una transacción. */
  onQuickMove(payload: TransferPayload): void {
    if (this.isSubmitting()) return;
    this.isSubmitting.set(true);
    this.orgTransfers
      .createAndComplete(payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success(
            'Inventario movido: el origen ya descontó y el destino ya sumó.',
          );
          this.isSubmitting.set(false);
          this.showQuickMoveModal.set(false);
          this.refresh();
        },
        error: (err) => {
          this.toast.error(err?.message || 'Error al mover el inventario');
          this.isSubmitting.set(false);
        },
      });
  }

  /** Flujo con borrador, aprobación y despacho (transferencia pendiente). */
  onUseDetailedFlow(): void {
    this.showQuickMoveModal.set(false);
    this.showCreateModal.set(true);
  }

  onCreate(dto: CreateOrgTransferRequest): void {
    if (!this.canCreate()) return;
    this.isSubmitting.set(true);
    this.orgTransfers
      .create(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success(
            'Transferencia creada en estado pendiente. Aprueba y despacha desde el detalle.',
          );
          this.showCreateModal.set(false);
          this.isSubmitting.set(false);
          this.refresh();
        },
        error: (err) => {
          this.toast.error(err?.message || 'Error al crear transferencia');
          this.isSubmitting.set(false);
        },
      });
  }

  async onApprove(transfer: OrgTransfer): Promise<void> {
    if (!this.canApprove()) return;
    const confirmed = await this.dialog.confirm({
      title: 'Aprobar transferencia',
      message: `¿Aprobar la transferencia ${transfer.transfer_number}? El stock aún no se moverá; el siguiente paso es despacharla.`,
      confirmText: 'Aprobar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;

    this.isSubmitting.set(true);
    this.orgTransfers
      .approve(transfer.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.toast.success('Transferencia aprobada');
          this.selectedTransfer.set(updated);
          this.isSubmitting.set(false);
          this.refresh();
        },
        error: (err) => {
          this.toast.error(err?.message || 'Error al aprobar');
          this.isSubmitting.set(false);
        },
      });
  }

  async onDispatch(transfer: OrgTransfer): Promise<void> {
    if (!this.canDispatch()) return;
    const confirmed = await this.dialog.confirm({
      title: 'Despachar transferencia',
      message: `Al despachar ${transfer.transfer_number} el origen perderá stock inmediatamente. ¿Continuar?`,
      confirmText: 'Despachar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;

    this.isSubmitting.set(true);
    this.orgTransfers
      .dispatch(transfer.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.toast.success('Transferencia despachada');
          this.selectedTransfer.set(updated);
          this.isSubmitting.set(false);
          this.refresh();
        },
        error: (err) => {
          this.toast.error(err?.message || 'Error al despachar');
          this.isSubmitting.set(false);
        },
      });
  }

  onComplete(
    transfer: OrgTransfer,
    items: CompleteOrgTransferItemRequest[],
    shortages?: ShortageDecision[],
  ): void {
    if (!this.canComplete()) return;
    if (items.length === 0 && !shortages?.length) {
      this.toast.error('Indica al menos una cantidad recibida.');
      return;
    }
    this.isSubmitting.set(true);
    this.orgTransfers
      .complete(transfer.id, {
        items,
        ...(shortages?.length ? { shortages } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          const fully =
            normalizeOrgTransferStatus(updated.status) === 'received';
          this.toast.success(
            fully
              ? 'Transferencia recibida en su totalidad'
              : shortages?.length
                ? 'Recepción registrada con lo que faltó'
                : 'Recepción parcial registrada',
          );
          this.selectedTransfer.set(updated);
          this.isSubmitting.set(false);
          this.refresh();
        },
        error: (err) => {
          this.toast.error(err?.message || 'Error al completar la recepción');
          this.isSubmitting.set(false);
          if (isTransferConflict(err)) this.reloadSelected(transfer.id, true);
        },
      });
  }

  async onCancel(transfer: OrgTransfer): Promise<void> {
    if (!this.canCancel()) return;
    const reason = await this.dialog.prompt({
      title: 'Cancelar transferencia',
      message:
        'Indica el motivo de la cancelación. Si la transferencia ya está en tránsito, el stock pendiente se devolverá al origen.',
      placeholder: 'Motivo de la cancelación',
      confirmText: 'Cancelar transferencia',
      cancelText: 'Volver',
    });
    // `undefined` means user dismissed the prompt; empty string is allowed.
    if (reason === undefined) return;

    this.isSubmitting.set(true);
    this.orgTransfers
      .cancel(transfer.id, { reason: reason || undefined })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.toast.success('Transferencia cancelada');
          this.selectedTransfer.set(updated);
          this.isSubmitting.set(false);
          this.refresh();
        },
        error: (err) => {
          this.toast.error(err?.message || 'Error al cancelar');
          this.isSubmitting.set(false);
        },
      });
  }

  refresh(): void {
    this.orgTransfers.invalidateCache();
    this.loadStats();
    this.loadTransfers();
  }

  // ─── Helpers ───────────────────────────────────────────────────────────

  private toLocationOption(row: OrgLocationRow): SelectorOption {
    const storeLabel = row.is_central_warehouse
      ? '📦 Bodega Central'
      : `🏪 ${row.store_name || (row.store_id ? `Tienda #${row.store_id}` : 'Sin tienda')}`;
    return {
      value: row.id,
      label: `${row.name} · ${storeLabel}`,
    };
  }
}
