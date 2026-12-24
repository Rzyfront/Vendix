import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { PaginationComponent } from '../../../../../../shared/components/pagination/pagination.component';
import {
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  TableColumn,
} from '../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { StoreSecurityService } from '../services/store-security.service';
import {
  AccessAttempt,
  SECURITY_PAGE_LIMIT,
  SecurityMeta,
  auditActionLabel,
  placeText,
  securityLoadError,
} from '../store-security.interface';

const RESULT_COLORS: Record<string, string> = {
  LOGIN: '#22c55e',
  LOGIN_FAILED: '#eab308',
  ACCOUNT_LOCKED: '#ef4444',
  ACCOUNT_UNLOCKED: '#3b82f6',
};

/** Entradas, contraseñas incorrectas y bloqueos del personal. */
@Component({
  selector: 'app-security-access',
  standalone: true,
  imports: [
    CardComponent,
    EmptyStateComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    <app-card [responsive]="true" [padding]="false">
      <div class="px-2 py-2 md:border-b md:border-border md:px-6 md:py-4">
        <h2 class="text-sm font-semibold text-text-primary md:text-lg">
          Intentos de acceso
        </h2>
        @if (meta().lock_rule; as rule) {
          <p class="text-xs text-text-secondary md:text-sm">
            {{ rule.max_attempts }} intentos fallidos bloquean el ingreso
            {{ rule.lock_minutes }} minutos.
          </p>
        }
      </div>

      <div class="px-2 pb-2 pt-3 md:p-4">
        @if (error(); as message) {
          <app-empty-state
            mode="error"
            size="sm"
            icon="shield-alert"
            [title]="message"
            (retry)="load()"
          ></app-empty-state>
        } @else {
          <app-responsive-data-view
            [data]="rows()"
            [columns]="columns"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            emptyMessage="Aún no hay intentos de acceso"
            emptyIcon="shield"
          ></app-responsive-data-view>
          <app-pagination
            [currentPage]="currentPage()"
            [totalPages]="totalPages()"
            [total]="totalItems()"
            [limit]="limit"
            (pageChange)="onPageChange($event)"
          ></app-pagination>
          @if (meta().location_source; as source) {
            <p class="mt-3 text-xs text-text-secondary">
              Lugar aproximado.
              <a
                class="underline"
                [href]="source.url"
                target="_blank"
                rel="noopener noreferrer"
                >{{ source.label }}</a
              >
            </p>
          }
        }
      </div>
    </app-card>
  `,
  styles: [`:host { display: block; width: 100%; }`],
})
export class SecurityAccessComponent {
  private readonly security = inject(StoreSecurityService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly limit = SECURITY_PAGE_LIMIT;
  readonly rows = signal<AccessAttempt[]>([]);
  readonly meta = signal<SecurityMeta>({});
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly currentPage = signal(1);
  readonly totalItems = computed(() => this.meta().total ?? 0);
  readonly totalPages = computed(() => Math.ceil(this.totalItems() / this.limit));

  private readonly when = (value: string): string =>
    formatStoreDateTime(value, this.settings.timezone());
  private readonly place = (_: unknown, row: AccessAttempt): string =>
    placeText(row);

  readonly columns: TableColumn[] = [
    { key: 'user_name', label: 'Persona' },
    {
      key: 'action',
      label: 'Resultado',
      badge: true,
      badgeConfig: { type: 'custom', colorMap: RESULT_COLORS },
      transform: auditActionLabel,
    },
    { key: 'device', label: 'Dispositivo' },
    { key: 'location', label: 'Lugar', transform: this.place },
    { key: 'created_at', label: 'Fecha', transform: this.when },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'user_name',
    subtitleKey: 'device',
    badgeKey: 'action',
    badgeConfig: { type: 'custom', size: 'sm', colorMap: RESULT_COLORS },
    badgeTransform: auditActionLabel,
    detailKeys: [
      { key: 'location', label: 'Lugar', icon: 'map-pin', transform: this.place },
      { key: 'created_at', label: 'Fecha', icon: 'clock', transform: this.when },
    ],
  };

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.security
      .accessAttempts(this.currentPage(), this.limit)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data, meta }) => {
          this.rows.set(data);
          this.meta.set(meta);
          this.loading.set(false);
        },
        error: (err: unknown) => {
          this.rows.set([]);
          this.meta.set({});
          this.loading.set(false);
          this.error.set(securityLoadError(err));
        },
      });
  }

  onPageChange(page: number): void {
    this.currentPage.set(page);
    this.load();
  }
}
