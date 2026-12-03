import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import {
  AlertBannerComponent,
  CardComponent,
  DialogService,
  EmptyStateComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  ScrollableTabsComponent,
  SelectorComponent,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../shared/components/index';
import type { SelectorOption } from '../../../../shared/components/selector/selector.component';
import type { ScrollableTab } from '../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { SecretOnceModalComponent } from '../../store/workflows/integrations/components/secret-once-modal.component';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import { PartnerKeysService } from '../services/partner-keys.service';
import type {
  MerchantListItem,
  PartnerApiKey,
  PartnerApiKeyCreated,
  PartnerKeyEnvironment,
} from '../interfaces/partner.interface';
import { formatCutoff } from '../merchants/merchant-status.util';
import { CreateKeyModalComponent } from './create-key-modal.component';
import {
  KEY_ENVIRONMENT_LABEL,
  KEY_STATE_LABEL,
  KeyState,
  TEST_KEY_NOTICE,
  keyState,
} from './key-labels.util';

export interface KeyRow extends PartnerApiKey {
  environment_text: string;
  created_text: string;
  last_used_text: string;
  state: KeyState;
}

/**
 * «Llaves» (S5, I12, P26 = A): the API keys of one comercio. Production and
 * test keys never mix: each has its own tab, and test keys read «Prueba · sin
 * validez fiscal». The secret is shown once, at creation.
 */
@Component({
  selector: 'app-partner-keys-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    CardComponent,
    SelectorComponent,
    ScrollableTabsComponent,
    AlertBannerComponent,
    EmptyStateComponent,
    ResponsiveDataViewComponent,
    CreateKeyModalComponent,
    SecretOnceModalComponent,
  ],
  template: `
    <div class="w-full">
      <app-sticky-header
        title="Llaves"
        subtitle="Las llaves de API de cada comercio"
        icon="key-round"
        [actions]="headerActions()"
        (actionClicked)="createOpen.set(true)"
      />

      <div class="space-y-4 p-2 md:p-4">
        <app-card [responsive]="true">
          <app-selector
            label="Comercio"
            placeholder="Elige un comercio"
            [options]="merchantOptions()"
            [value]="storeId()"
            [searchable]="true"
            (valueChange)="selectMerchant($event)"
          />
        </app-card>

        @if (storeId()) {
          <app-scrollable-tabs
            [tabs]="tabs"
            [activeTab]="environment()"
            ariaLabel="Ambiente de las llaves"
            (tabChange)="environment.set($any($event))"
          />

          @if (environment() === 'test') {
            <app-alert-banner variant="info" icon="flask-conical" data-testid="keys-test-notice">
              {{ testNotice }}
            </app-alert-banner>
          }

          @if (loading()) {
            <p class="py-6 text-center text-sm text-text-secondary" role="status">Cargando llaves…</p>
          } @else if (visibleRows().length === 0) {
            <app-empty-state
              icon="key-round"
              [title]="environment() === 'test' ? 'Sin llaves de prueba' : 'Sin llaves de producción'"
              description="Crea una llave para que el sistema del comercio emita por la API."
              actionButtonText="Crear llave"
              (actionClick)="createOpen.set(true)"
            />
          } @else {
            <app-card [responsive]="true" [padding]="false">
              <app-responsive-data-view
                [data]="visibleRows()"
                [columns]="columns"
                [actions]="actions"
                [cardConfig]="card"
                [sortable]="false"
                emptyMessage="Sin llaves"
                emptyIcon="key-round"
              />
            </app-card>
          }
        } @else {
          <app-empty-state
            icon="store"
            title="Elige un comercio"
            description="Las llaves son de cada comercio: elige uno para verlas o crear una."
          />
        }
      </div>

      @if (storeId(); as id) {
        <app-create-key-modal
          [(isOpen)]="createOpen"
          [storeId]="id"
          [merchantName]="merchantName()"
          (created)="onCreated($event)"
        />
      }
      <app-secret-once-modal
        [(isOpen)]="secretOpen"
        title="Tu llave"
        [subtitle]="secretName()"
        label="Llave"
        [secret]="secret()"
      />
    </div>
  `,
})
export class PartnerKeysPageComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly merchants = inject(PartnerMerchantsService);
  private readonly keys = inject(PartnerKeysService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly merchantList = signal<MerchantListItem[]>([]);
  readonly storeId = signal<number | null>(null);
  readonly environment = signal<PartnerKeyEnvironment>('live');
  readonly keyList = signal<PartnerApiKey[]>([]);
  readonly loading = signal(false);
  readonly createOpen = signal(false);
  readonly secretOpen = signal(false);
  readonly secret = signal('');
  readonly secretName = signal('');

  readonly testNotice = TEST_KEY_NOTICE;
  readonly tabs: ScrollableTab[] = [
    { id: 'live', label: KEY_ENVIRONMENT_LABEL.live, icon: 'shield-check' },
    { id: 'test', label: KEY_ENVIRONMENT_LABEL.test, icon: 'flask-conical' },
  ];

  readonly merchantOptions = computed<SelectorOption[]>(() =>
    this.merchantList().map((m) => ({
      value: m.id,
      label: m.nit ? `${m.name} · NIT ${m.dv ? `${m.nit}-${m.dv}` : m.nit}` : m.name,
    })),
  );
  readonly merchantName = computed(
    () => this.merchantList().find((m) => m.id === this.storeId())?.name ?? '',
  );
  readonly headerActions = computed(() =>
    this.storeId() ? [{ id: 'create', label: 'Crear llave', icon: 'plus', variant: 'primary' as const }] : [],
  );

  readonly rows = computed<KeyRow[]>(() =>
    this.keyList().map((k) => ({
      ...k,
      environment_text: KEY_ENVIRONMENT_LABEL[k.environment] ?? k.environment,
      created_text: formatCutoff(k.created_at),
      last_used_text: k.last_used_at ? formatCutoff(k.last_used_at) : 'Nunca',
      state: keyState(k),
    })),
  );
  /** P26 = A: production and test keys are listed apart, never together. */
  readonly visibleRows = computed(() => this.rows().filter((r) => r.environment === this.environment()));

  readonly columns: TableColumn[] = [
    { key: 'name', label: 'Nombre', priority: 1 },
    { key: 'prefix', label: 'Prefijo', priority: 1, width: '160px' },
    { key: 'environment_text', label: 'Ambiente', priority: 2, badge: true, badgeConfig: { type: 'custom', colorFn: (v: string) => (v === KEY_ENVIRONMENT_LABEL.test ? '#d97706' : '#16a34a') } },
    { key: 'created_text', label: 'Creada', priority: 2, width: '160px' },
    { key: 'last_used_text', label: 'Último uso', priority: 2, width: '160px' },
    {
      key: 'state',
      label: 'Estado',
      priority: 1,
      width: '120px',
      badge: true,
      badgeConfig: { type: 'status' },
      transform: (value: KeyState) => KEY_STATE_LABEL[value] ?? value,
    },
  ];

  readonly card: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'prefix',
    avatarFallbackIcon: 'key-round',
    avatarShape: 'square',
    badgeKey: 'state',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (value: KeyState) => KEY_STATE_LABEL[value] ?? value,
    detailKeys: [
      { key: 'environment_text', label: 'Ambiente', icon: 'layers' },
      { key: 'created_text', label: 'Creada', icon: 'calendar' },
      { key: 'last_used_text', label: 'Último uso', icon: 'clock' },
    ],
  };

  readonly actions: TableAction[] = [
    {
      label: 'Revocar',
      icon: 'ban',
      variant: 'danger',
      show: (row: KeyRow) => row.state === 'active',
      action: (row: KeyRow) => void this.revoke(row),
    },
  ];

  ngOnInit(): void {
    const fromQuery = Number(this.route.snapshot.queryParamMap.get('store'));
    if (fromQuery > 0) this.setStore(fromQuery);
    this.merchants
      .list({ q: '', page: 1, limit: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.merchantList.set(res.data ?? []),
        error: (err) => this.toast.error(err?.error?.message || 'No se pudieron cargar los comercios'),
      });
  }

  selectMerchant(value: string | number | null): void {
    const id = Number(value);
    if (!(id > 0) || id === this.storeId()) return;
    this.setStore(id);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { store: id },
      replaceUrl: true,
    });
  }

  onCreated(key: PartnerApiKeyCreated): void {
    this.secret.set(key.secret);
    this.secretName.set(`${key.name} · ${KEY_ENVIRONMENT_LABEL[key.environment] ?? key.environment}`);
    this.secretOpen.set(true);
    this.environment.set(key.environment);
    this.load();
  }

  async revoke(row: KeyRow): Promise<void> {
    const storeId = this.storeId();
    if (!storeId) return;
    const confirmed = await this.dialog.confirm({
      title: 'Revocar llave',
      message: `¿Revocar «${row.name}»? El sistema que la use dejará de emitir de inmediato.`,
      confirmText: 'Revocar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.keys
      .revoke(storeId, row.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Llave revocada');
          this.load();
        },
        error: (err) => this.toast.error(err?.error?.message || 'No se pudo revocar la llave'),
      });
  }

  private setStore(id: number): void {
    this.storeId.set(id);
    this.keyList.set([]);
    this.load();
  }

  private load(): void {
    const storeId = this.storeId();
    if (!storeId) return;
    this.loading.set(true);
    this.keys
      .list(storeId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.storeId() !== storeId) return;
          this.keyList.set(res.data ?? []);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.toast.error(err?.error?.message || 'No se pudieron cargar las llaves');
        },
      });
  }
}
