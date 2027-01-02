import { Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, map, of, startWith, switchMap } from 'rxjs';

import {
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  ItemListCardConfig,
  ListSearchBarComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  TableColumn,
} from '../../../../../../shared/components';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { GiveRewardModalComponent } from '../../components/give-reward-modal/give-reward-modal.component';
import { Reward, RewardNoticeStatus, RewardsAdminService } from '../../services/rewards-admin.service';

const NOTICE_LABELS: Record<RewardNoticeStatus, string> = {
  pending: 'sin confirmar',
  sent: 'enviado',
  failed: 'falló',
  no_address: 'sin dirección',
  off: 'apagado en la tienda',
  not_linked: 'sin celular conectado',
  template_pending: 'falta la aprobación de Meta',
  limit: 'llegó al tope del mes',
  unknown: 'sin confirmar',
};

export interface RewardRow {
  id: number;
  store_name: string;
  organization_name: string;
  summary: string;
  reason: string;
  date: string;
  granted_by: string;
  notices: string;
}

export function toRewardRow(reward: Reward): RewardRow {
  return {
    id: reward.id,
    store_name: reward.store.name,
    organization_name: reward.store.organization_name ?? '',
    summary: reward.summary,
    reason: reward.reason,
    date: formatPanelDateTime(reward.created_at, 'America/Bogota'),
    granted_by: reward.granted_by ?? '—',
    notices: [
      `Panel: ${reward.seen_at ? 'visto' : 'sin ver'}`,
      `Correo: ${NOTICE_LABELS[reward.store_email_status]}`,
      `WhatsApp: ${NOTICE_LABELS[reward.whatsapp_status]}`,
      // Vendix's own copy only matters when it did not go out.
      ...(reward.admin_email_status === 'sent'
        ? []
        : [`Copia a Vendix: ${NOTICE_LABELS[reward.admin_email_status]}`]),
    ].join(' · '),
  };
}

/** QUI-1531 — rewards given to stores, and the button to give one. */
@Component({
  selector: 'app-rewards',
  standalone: true,
  imports: [
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    GiveRewardModalComponent,
    IconComponent,
    ListSearchBarComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    <app-card [responsive]="true" [padding]="false" customClasses="md:min-h-[600px]">
      <app-list-search-bar
        label="Recompensas entregadas"
        placeholder="Buscar por tienda o motivo..."
        [debounceTime]="500"
        [showOptions]="false"
        (searchChange)="onSearch($event)"
      >
        <app-button variant="primary" (clicked)="isGiving.set(true)">
          <app-icon slot="icon" name="gift" [size]="16"></app-icon>
          Dar recompensa
        </app-button>
      </app-list-search-bar>

      @if (loading()) {
        <p class="p-6 text-center text-sm text-text-secondary" role="status">Cargando…</p>
      } @else if (error(); as message) {
        <div class="flex flex-col items-center gap-3 p-6 text-center" role="alert">
          <p class="text-sm text-text-secondary">{{ message }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else if (!rows().length) {
        <app-empty-state
          icon="gift"
          [title]="search() ? 'Sin resultados' : 'Aún no has dado recompensas'"
          [description]="
            search()
              ? 'Ninguna recompensa coincide con la búsqueda.'
              : 'Premia a una tienda con suscripción activa: IA, días de su plan o un plan superior.'
          "
          [showActionButton]="false"
        ></app-empty-state>
      } @else {
        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view [data]="rows()" [columns]="columns" [cardConfig]="cardConfig" />
          @if (totalPages() > 1) {
            <div class="mt-4 flex justify-center">
              <app-pagination
                [currentPage]="page()"
                [totalPages]="totalPages()"
                [total]="total()"
                [limit]="limit"
                infoStyle="none"
                (pageChange)="goTo($event)"
              />
            </div>
          }
        </div>
      }
    </app-card>

    @if (isGiving()) {
      <app-give-reward-modal (closed)="isGiving.set(false)" (granted)="onGranted()" />
    }
  `,
})
export class RewardsComponent {
  private readonly api = inject(RewardsAdminService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly reload$ = new Subject<void>();

  readonly rows = signal<RewardRow[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly search = signal('');
  readonly page = signal(1);
  readonly total = signal(0);
  readonly totalPages = signal(0);
  readonly isGiving = signal(false);
  readonly limit = initialPageSize(10);

  readonly columns: TableColumn[] = [
    { key: 'store_name', label: 'Tienda', priority: 1 },
    { key: 'summary', label: 'Recompensa', priority: 1 },
    { key: 'reason', label: 'Motivo', priority: 2 },
    { key: 'date', label: 'Fecha', priority: 2, width: '160px' },
    { key: 'granted_by', label: 'Quién la dio', priority: 2 },
    { key: 'notices', label: 'Avisos', priority: 3 },
  ];
  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'store_name',
    subtitleKey: 'summary',
    detailKeys: [
      { key: 'reason', label: 'Motivo' },
      { key: 'date', label: 'Fecha' },
      { key: 'granted_by', label: 'Quién la dio' },
      { key: 'notices', label: 'Avisos' },
    ],
  };

  constructor() {
    this.reload$
      .pipe(
        startWith(undefined),
        switchMap(() =>
          this.api
            .list({ page: this.page(), limit: this.limit, search: this.search() })
            .pipe(
              map((page) => ({ page, message: null })),
              catchError((error) => of({ page: null, message: extractApiErrorMessage(error) })),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ page, message }) => {
        this.loading.set(false);
        this.error.set(message);
        if (!page) return;
        this.rows.set(page.data.map(toRewardRow));
        this.total.set(page.meta.total);
        this.totalPages.set(page.meta.totalPages);
      });
  }

  load(): void {
    this.loading.set(true);
    this.reload$.next();
  }

  onSearch(text: string): void {
    this.search.set(text.trim());
    this.goTo(1);
  }

  goTo(page: number): void {
    this.page.set(page);
    this.load();
  }

  onGranted(): void {
    this.isGiving.set(false);
    this.goTo(1);
  }
}
