import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { PaginationComponent } from '../../../../../../shared/components/pagination/pagination.component';
import {
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { roleLabel } from '../../../../../../shared/utils/role-label.util';
import { StoreSecurityService } from '../services/store-security.service';
import {
  CloseSessionsResult,
  SECURITY_PAGE_LIMIT,
  SecurityMeta,
  WithPlace,
  StaffSession,
  securityLoadError,
  withPlace,
} from '../store-security.interface';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

/** La última actividad se guarda cada minuto: dentro de este margen es «Ahora». */
const NOW_MARGIN_MS = 2 * 60_000;
const HOUR_MS = 60 * 60_000;
const CURRENT_LABEL = 'Esta sesión';
const OPEN_LABEL = 'Abierta';
const stateColor = (current: boolean): string =>
  current ? '#22c55e' : '#94a3b8';

/** Sesiones abiertas del personal en la tienda. */
@Component({
  selector: 'app-security-sessions',
  standalone: true,
  imports: [
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    <app-card [responsive]="true" [padding]="false">
      <div
        class="flex items-center justify-between gap-2 px-2 py-2 md:border-b md:border-border md:px-6 md:py-4"
      >
        <h2 class="text-sm font-semibold text-text-primary md:text-lg">
          Sesiones activas
        </h2>
        @if (mayClose()) {
          <app-button
            variant="outline-danger"
            size="sm"
            [disabled]="closing()"
            (clicked)="closeOthers()"
          >
            Cerrar todas las demás
          </app-button>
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
            [actions]="actions"
            [loading]="loading()"
            emptyMessage="No hay sesiones abiertas"
            emptyIcon="monitor"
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
export class SecuritySessionsComponent {
  private readonly security = inject(StoreSecurityService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly limit = initialPageSize(SECURITY_PAGE_LIMIT);
  readonly rows = signal<WithPlace<StaffSession>[]>([]);
  readonly meta = signal<SecurityMeta>({});
  readonly loading = signal(false);
  readonly closing = signal(false);
  readonly error = signal<string | null>(null);
  readonly currentPage = signal(1);
  readonly totalItems = computed(() => this.meta().total ?? 0);
  readonly mayClose = computed(() => this.meta().may_close === true);
  readonly totalPages = computed(() => Math.ceil(this.totalItems() / this.limit));

  private readonly activity = (value: string | null): string => {
    if (!value) return '—';
    const elapsed = Date.now() - new Date(value).getTime();
    if (elapsed < NOW_MARGIN_MS) return 'Ahora';
    if (elapsed < HOUR_MS) return `Hace ${Math.floor(elapsed / 60_000)} min`;
    return formatPanelDateTime(value, this.settings.timezone());
  };
  private readonly state = (current: boolean): string =>
    current ? CURRENT_LABEL : OPEN_LABEL;
  private readonly person = (row: StaffSession): string =>
    [row.user_name, row.roles.map((role) => roleLabel(role)).join(', ')]
      .filter(Boolean)
      .join(' · ');

  readonly columns: TableColumn[] = [
    {
      key: 'user_name',
      label: 'Persona',
      transform: (_: unknown, row: StaffSession) => this.person(row),
    },
    { key: 'device', label: 'Dispositivo' },
    { key: 'place', label: 'Lugar' },
    {
      key: 'last_activity',
      label: 'Última actividad',
      transform: this.activity,
    },
    {
      key: 'is_current',
      label: 'Estado',
      badge: true,
      transform: this.state,
      badgeConfig: { type: 'custom', colorFn: stateColor },
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'user_name',
    titleTransform: this.person,
    subtitleKey: 'device',
    avatarFallbackIcon: 'monitor',
    badgeKey: 'is_current',
    badgeTransform: this.state,
    badgeConfig: { type: 'custom', size: 'sm', colorFn: stateColor },
    detailKeys: [
      { key: 'place', label: 'Lugar', icon: 'map-pin' },
      {
        key: 'last_activity',
        label: 'Última actividad',
        icon: 'clock',
        transform: this.activity,
      },
    ],
  };

  readonly actions: TableAction[] = [
    {
      label: 'Cerrar',
      icon: 'log-out',
      variant: 'danger',
      show: (row: StaffSession) => row.can_close,
      disabled: () => this.closing(),
      action: (row: StaffSession) => void this.closeOne(row),
    },
    {
      label: 'Cerrar todas las de esta persona',
      icon: 'user-x',
      variant: 'danger',
      show: (row: StaffSession) => row.can_close,
      disabled: () => this.closing(),
      action: (row: StaffSession) => void this.closePerson(row),
    },
  ];

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.security
      .sessions(this.currentPage(), this.limit)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data, meta }) => {
          // Al cerrar sesiones la última página puede quedar vacía.
          if (data.length === 0 && this.currentPage() > 1) {
            this.onPageChange(1);
            return;
          }
          this.rows.set(data.map(withPlace));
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

  closeOne(row: StaffSession): Promise<void> {
    return this.confirmAndClose(
      'Cerrar sesión',
      `${row.user_name} tendrá que entrar de nuevo en ${row.device}.`,
      () => this.security.closeSession(row.id),
    );
  }

  closePerson(row: StaffSession): Promise<void> {
    return this.confirmAndClose(
      'Cerrar todas sus sesiones',
      `${row.user_name} tendrá que entrar de nuevo en todos sus equipos de esta tienda. Si conectó una inteligencia artificial, también se desconecta.`,
      () => this.security.closeUserSessions(row.user_id),
    );
  }

  closeOthers(): Promise<void> {
    return this.confirmAndClose(
      'Cerrar todas las demás',
      'Todo el equipo tendrá que entrar de nuevo. Tu sesión sigue abierta. También se desconectan las inteligencias artificiales, incluida la tuya.',
      () => this.security.closeOtherSessions(),
    );
  }

  private async confirmAndClose(
    title: string,
    message: string,
    request: () => Observable<CloseSessionsResult>,
  ): Promise<void> {
    if (this.closing()) return;
    const accepted = await this.dialog.confirm(
      {
        title,
        message,
        confirmText: 'Cerrar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      },
      { size: 'sm' },
    );
    if (!accepted || this.closing()) return;
    this.closing.set(true);
    request()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.closing.set(false);
          this.announce(result);
          this.load();
        },
        error: (err: unknown) => {
          this.closing.set(false);
          this.toast.error(parseApiError(err).userMessage);
          this.load();
        },
      });
  }

  /** Green only when something was closed and no AI was left connected. */
  private announce(result: CloseSessionsResult): void {
    const message = this.closedMessage(result);
    const done = result.closed || result.disconnected;
    if (result.still_connected || (!done && result.skipped)) this.toast.warning(message);
    else if (done) this.toast.success(message);
    else this.toast.info(message);
  }

  private closedMessage({
    closed,
    skipped,
    disconnected,
    still_connected,
  }: CloseSessionsResult): string {
    const sessions =
      closed === 1 ? '1 sesión cerrada' : `${closed} sesiones cerradas`;
    const cut =
      disconnected === 1
        ? '1 inteligencia artificial desconectada'
        : `${disconnected} inteligencias artificiales desconectadas`;
    const kept: string[] = [];
    if (skipped) {
      kept.push(
        `${skipped === 1 ? 'Sigue abierta 1' : `Siguen abiertas ${skipped}`} de alguien con un rol superior al tuyo.`,
      );
    }
    if (still_connected) {
      kept.push(
        still_connected === 1
          ? 'Sigue conectada la inteligencia artificial de 1 persona con un rol superior al tuyo.'
          : `Siguen conectadas las inteligencias artificiales de ${still_connected} personas con un rol superior al tuyo.`,
      );
    }
    const nothing = kept.length ? 'No se cerró nada' : 'No había nada más que cerrar';
    const done =
      !closed && !disconnected
        ? nothing
        : !disconnected
          ? sessions
          : closed
            ? `${sessions} y ${cut}`
            : cut;
    return kept.length ? `${done}. ${kept.join(' ')}` : done;
  }
}
