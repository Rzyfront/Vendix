import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { forkJoin } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  ButtonComponent,
  DialogService,
  IconComponent,
  type ItemListCardConfig,
  ResponsiveDataViewComponent,
  type TableAction,
  type TableColumn,
  ToastService,
  ToggleComponent,
} from '../../../../../shared/components';
import { formatStoreDateTime } from '../../../../../shared/utils/date.util';
import { SecretOnceModalComponent } from '../../workflows/integrations/components/secret-once-modal.component';
import type { ConnectionState } from '../connectors/connectors.list';
import { MCP_CHANGES_ROUTE } from '../mcp-changes/mcp-changes.service';
import { McpActivityModalComponent } from './mcp-activity-modal.component';
import { McpCreateModalComponent } from './mcp-create-modal.component';
import { McpGuideComponent } from './mcp-guide.component';
import { McpModeModalComponent } from './mcp-mode-modal.component';
import {
  type McpConnection,
  type McpConnectionCreated,
  McpService,
  type McpSettings,
} from './mcp.service';

const STATUS_LABEL: Record<McpConnection['status'], string> = {
  active: 'Activa',
  expired: 'Vencida',
  revoked: 'Desconectada',
};
const statusLabel = (value: McpConnection['status']) => STATUS_LABEL[value] ?? value;

const allowsText = ({ can_propose, personal_data }: McpConnection): string => {
  const what = can_propose ? 'Consultar y proponer cambios' : 'Consultar';
  if (personal_data) return `${what}, con datos personales`;
  return can_propose ? what : 'Solo consultar';
};

/**
 * QUI-1385 · Conectores › Inteligencia artificial (MCP): the switch of the
 * store, its connections and the guide. Only for whoever has the permission.
 */
@Component({
  selector: 'app-mcp-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [
    ButtonComponent,
    IconComponent,
    McpActivityModalComponent,
    McpCreateModalComponent,
    McpGuideComponent,
    McpModeModalComponent,
    ResponsiveDataViewComponent,
    SecretOnceModalComponent,
    ToggleComponent,
  ],
  template: `
    @if (settings(); as s) {
      <div class="space-y-4">
        <section
          class="flex items-center gap-4 rounded-2xl border border-border bg-surface p-4 md:p-6"
          aria-label="Inteligencia artificial en esta tienda"
        >
          <div class="min-w-0 flex-1">
            <p class="text-sm font-semibold text-text-primary">
              Permitir que una inteligencia artificial consulte esta tienda
            </p>
            <p class="text-xs text-text-secondary" data-testid="mcp-status">{{ status() }}</p>
          </div>
          @if (s.can_manage) {
            <app-toggle
              ariaLabel="Permitir que una inteligencia artificial consulte esta tienda"
              [checked]="s.enabled"
              [disabled]="busy() || (!available() && !s.enabled)"
              (toggled)="turn($event)"
            />
          }
        </section>

        @if (open() || rows().length) {
          <section
            class="rounded-2xl border border-border bg-surface"
            aria-labelledby="mcp-connections"
          >
            <div class="flex items-center gap-2 border-b border-border p-4">
              <h2 id="mcp-connections" class="min-w-0 flex-1 text-sm font-bold text-text-primary">
                Conexiones
              </h2>
              @if (open()) {
                <app-button size="sm" (clicked)="createOpen.set(true)">
                  <app-icon name="plus" [size]="14" slot="icon" />
                  Conectar
                </app-button>
              }
            </div>
            <div class="p-4">
              <app-responsive-data-view
                [data]="rows()"
                [columns]="columns()"
                [actions]="actions"
                [cardConfig]="card()"
                [sortable]="false"
                emptyMessage="Aún no hay conexiones"
                emptyIcon="bot"
              />
            </div>
          </section>
        }

        @if (open() && (s.can_manage || s.changes_enabled)) {
          <section
            class="flex items-center gap-4 rounded-2xl border border-border bg-surface p-4"
            aria-label="Cambios propuestos"
          >
            <div class="min-w-0 flex-1">
              <p class="text-sm font-semibold text-text-primary">Cambios por aprobar</p>
              <p class="text-xs text-text-secondary">
                {{ s.changes_enabled ? 'Tu inteligencia artificial los propone, también de la configuración. Tú apruebas cada uno.' : 'Apagado en esta tienda. Ábrelo para encenderlo.' }}
              </p>
            </div>
            <app-button size="sm" variant="outline" (clicked)="openChanges()">Abrir</app-button>
          </section>
        }

        @if (open()) {
          <app-mcp-guide />
        }
      </div>

      <app-mcp-create-modal
        [(isOpen)]="createOpen"
        [consent]="s.consent"
        [changesEnabled]="s.changes_enabled"
        (created)="onCreated($event)"
      />
      <app-secret-once-modal
        [isOpen]="!!secret()"
        (isOpenChange)="!$event && secret.set('')"
        title="Tu llave"
        subtitle="Pégala en tu programa. Nadie de Vendix te la va a pedir."
        label="Llave"
        [secret]="secret()"
      />
      <app-mcp-mode-modal
        [(connection)]="changingMode"
        [changesEnabled]="s.changes_enabled"
        (changed)="onModeChanged($event)"
      />
      <app-mcp-activity-modal [(connection)]="viewing" />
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
  `,
})
export class McpPanelComponent {
  private readonly api = inject(McpService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly router = inject(Router);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly settings = signal<McpSettings | null>(null);
  private readonly connections = signal<McpConnection[]>([]);
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  private readonly loading = signal(false);
  readonly createOpen = signal(false);
  /** The new key, only while its window is open. */
  readonly secret = signal('');
  readonly viewing = signal<McpConnection | null>(null);
  readonly changingMode = signal<McpConnection | null>(null);

  /** Vendix lets this store use it. */
  protected readonly available = computed(() => {
    const s = this.settings();
    return !!s && s.platform_enabled && !s.blocked;
  });
  protected readonly open = computed(() => this.available() && !!this.settings()?.enabled);

  protected readonly status = computed(() => {
    const s = this.settings();
    if (!s?.platform_enabled) return 'Vendix aún no la ha habilitado.';
    if (s.blocked) return 'Vendix la apagó en esta tienda. Escríbenos por soporte.';
    if (s.enabled) {
      return s.changes_enabled
        ? 'Consulta y propone cambios, con los permisos de cada persona.'
        : 'Solo consulta, con los permisos de cada persona.';
    }
    return s.can_manage
      ? 'Está apagada.'
      : 'Está apagada. La enciende quien administra la tienda.';
  });

  /** Its state in the list of Conectores. */
  readonly connection = computed<ConnectionState>(() => {
    if (this.loading()) return 'loading';
    if (!this.settings()) return 'unknown';
    return this.open() && this.connections().some(({ status }) => status === 'active')
      ? 'connected'
      : 'disconnected';
  });

  protected readonly rows = computed(() =>
    this.connections().map((row) => ({
      ...row,
      person: row.user_name || '—',
      allows: allowsText(row),
      last_used: row.last_used_at ? this.date(row.last_used_at) : 'Sin uso',
      expires: row.expires_at ? this.date(row.expires_at) : '—',
    })),
  );

  protected readonly columns = computed<TableColumn[]>(() => [
    { key: 'name', label: 'Nombre', priority: 1 },
    ...(this.settings()?.can_manage ? [{ key: 'person', label: 'Persona', priority: 1 }] : []),
    { key: 'allows', label: 'Qué permite', priority: 2 },
    { key: 'last_used', label: 'Último uso', priority: 2, width: '160px' },
    { key: 'expires', label: 'Vence', priority: 3, width: '160px' },
    {
      key: 'status',
      label: 'Estado',
      priority: 1,
      width: '130px',
      badge: true,
      badgeConfig: { type: 'status' },
      transform: statusLabel,
    },
  ]);

  protected readonly card = computed<ItemListCardConfig>(() => ({
    titleKey: 'name',
    subtitleKey: this.settings()?.can_manage ? 'person' : 'allows',
    avatarFallbackIcon: 'bot',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: statusLabel,
    detailKeys: [
      { key: 'allows', label: 'Qué permite', icon: 'shield' },
      { key: 'last_used', label: 'Último uso', icon: 'clock' },
      { key: 'expires', label: 'Vence', icon: 'calendar' },
    ],
  }));

  readonly actions: TableAction[] = [
    {
      label: 'Ver actividad',
      icon: 'history',
      variant: 'secondary',
      opensDetail: true,
      action: (row: McpConnection) => this.viewing.set(row),
    },
    {
      label: 'Cambiar modo',
      icon: 'sliders',
      variant: 'secondary',
      // Somebody else's can only go back to consulting.
      show: (row: McpConnection) => row.status === 'active' && (row.is_mine || row.can_propose),
      action: (row: McpConnection) => this.changingMode.set(row),
    },
    {
      label: 'Desconectar',
      icon: 'ban',
      variant: 'danger',
      show: (row: McpConnection) => row.status === 'active',
      action: (row: McpConnection) => void this.disconnect(row),
    },
  ];

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.error.set('');
    forkJoin({ settings: this.api.settings(), connections: this.api.connections() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ settings, connections }) => {
          this.settings.set(settings);
          this.connections.set(connections);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.settings.set(null);
          this.loading.set(false);
          this.error.set(parseApiError(error).userMessage);
        },
      });
  }

  turn(enabled: boolean): void {
    const before = this.settings();
    if (!before || this.busy()) return;
    this.settings.set({ ...before, enabled });
    this.busy.set(true);
    this.api
      .setEnabled(enabled)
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

  openChanges(): void {
    void this.router.navigateByUrl(MCP_CHANGES_ROUTE);
  }

  onCreated({ secret }: McpConnectionCreated): void {
    this.secret.set(secret);
    this.reloadConnections();
  }

  onModeChanged({ can_propose }: McpConnection): void {
    this.toast.success(can_propose ? 'Ya puede proponer cambios' : 'Ahora solo consulta');
    this.reloadConnections();
  }

  async disconnect(row: McpConnection): Promise<void> {
    const accepted = await this.dialog.confirm({
      title: 'Desconectar',
      message: `«${row.name}» dejará de consultar la tienda de inmediato. Para usarla otra vez hay que conectarla de nuevo.`,
      confirmText: 'Desconectar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!accepted) return;
    this.api
      .disconnect(row.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Desconectada');
          this.reloadConnections();
        },
        error: (error: unknown) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  /** Only the list: reloading everything would close what is open. */
  private reloadConnections(): void {
    this.api
      .connections()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (connections) => this.connections.set(connections),
        error: (error: unknown) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  private date(value: string): string {
    return formatStoreDateTime(value, this.storeSettings.timezone());
  }
}
