import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { forkJoin } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  BadgeComponent,
  ButtonComponent,
  StickyHeaderComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../shared/components';
import { formatStoreDateTime } from '../../../../../shared/utils/date.util';
import {
  MCP_CHANGES_LISTED,
  MCP_CHANGES_ROUTE,
  type McpChange,
  type McpChangeSettings,
  McpChangesService,
  changeStatusView,
} from './mcp-changes.service';

/** QUI-1385 · Changes proposed by the person's AI, and the switch of the store. */
@Component({
  selector: 'app-mcp-changes-list',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BadgeComponent, ButtonComponent, RouterLink, StickyHeaderComponent, ToggleComponent],
  template: `
    <section class="w-full">
      <app-sticky-header
        title="Cambios por aprobar"
        subtitle="Los que propone tu inteligencia artificial."
        icon="bot"
        [showBackButton]="true"
        backRoute="/admin/integrations/connectors"
      />

      @if (settings(); as s) {
        <div class="space-y-4">
          @if (s.can_manage) {
            <div
              class="flex items-center gap-4 rounded-2xl border border-border bg-surface p-4 md:p-6"
            >
              <div class="min-w-0 flex-1">
                <p class="text-sm font-semibold text-text-primary">
                  Permitir que proponga cambios en esta tienda
                </p>
                <p class="text-xs text-text-secondary">Cada persona aprueba los suyos.</p>
              </div>
              <app-toggle
                ariaLabel="Permitir que proponga cambios en esta tienda"
                [checked]="s.changes_enabled"
                [disabled]="busy() || (!open() && !s.changes_enabled)"
                (toggled)="turn($event)"
              />
            </div>
          }

          @if (rows().length) {
            <ul class="divide-y divide-border rounded-2xl border border-border bg-surface">
              @for (row of rows(); track row.id) {
                <li>
                  <a
                    class="flex min-h-14 items-center gap-3 px-4 py-3 hover:bg-primary/5"
                    [routerLink]="[route, row.id]"
                  >
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-sm font-semibold text-text-primary">
                        {{ row.title }}
                      </span>
                      <span class="block truncate text-xs text-text-secondary">
                        {{ row.connection_name }} · {{ row.date }}
                      </span>
                    </span>
                    <app-badge [variant]="row.view.variant" size="xs">{{ row.view.label }}</app-badge>
                  </a>
                </li>
              }
            </ul>
            @if (rows().length >= listed) {
              <p class="text-xs text-text-secondary">
                Se muestran los {{ listed }} más recientes.
              </p>
            }
          } @else {
            <p
              class="rounded-2xl border border-border bg-surface p-6 text-center text-sm text-text-secondary"
            >
              No hay cambios.
            </p>
          }
        </div>
      } @else if (error()) {
        <div
          class="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface p-4"
          role="alert"
        >
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else {
        <p class="text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </section>
  `,
})
export class McpChangesListComponent {
  private readonly api = inject(McpChangesService);
  private readonly toast = inject(ToastService);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly route = MCP_CHANGES_ROUTE;
  protected readonly listed = MCP_CHANGES_LISTED;
  readonly settings = signal<McpChangeSettings | null>(null);
  private readonly changes = signal<McpChange[]>([]);
  protected readonly error = signal('');
  protected readonly busy = signal(false);

  /** The connection itself is on: without it, proposing changes nothing. */
  protected readonly open = computed(() => {
    const s = this.settings();
    return !!s && s.platform_enabled && s.enabled && !s.blocked;
  });

  /** The ones waiting go first; the rest, newest first as they come. */
  protected readonly rows = computed(() => {
    const rows = this.changes().map((change) => ({
      ...change,
      view: changeStatusView(change.status),
      date: formatStoreDateTime(change.created_at, this.storeSettings.timezone()),
    }));
    const waiting = (row: McpChange) => row.status === 'pending';
    return [...rows.filter(waiting), ...rows.filter((row) => !waiting(row))];
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.error.set('');
    forkJoin({ settings: this.api.settings(), changes: this.api.list() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ settings, changes }) => {
          this.changes.set(changes);
          this.settings.set(settings);
        },
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
  }

  turn(changes_enabled: boolean): void {
    const before = this.settings();
    if (!before || this.busy()) return;
    this.settings.set({ ...before, changes_enabled });
    this.busy.set(true);
    this.api
      .setEnabled(changes_enabled)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (settings) => {
          this.busy.set(false);
          this.settings.set(settings);
        },
        error: (error: unknown) => {
          this.busy.set(false);
          this.settings.set(before);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }
}
