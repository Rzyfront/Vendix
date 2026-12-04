import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import {
  AlertBannerComponent,
  BadgeComponent,
  CardComponent,
  EmptyStateComponent,
  ResponsiveDataViewComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../shared/components';
import type { ItemListCardConfig } from '../../../../../../shared/components';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { SuperadminTenantApiService } from '../../services/superadmin-tenant-api.service';
import { TenantContextStore } from '../../state/tenant-context.store';
import {
  DIAN_ENABLEMENT_LABELS,
  OrganizationStoreDian,
  OrganizationStoreFiscalEntry,
  OrganizationStoreRow,
  OrganizationStores,
} from '../../interfaces/tenant-profile.interface';

export const SUBSCRIPTION_STATE_LABEL: Record<string, string> = {
  draft: 'Borrador',
  trial: 'Prueba',
  pending_payment: 'Pago pendiente',
  active: 'Activa',
  grace_soft: 'En gracia',
  grace_hard: 'En gracia',
  expired: 'Vencida',
  suspended: 'Suspendida',
  blocked: 'Bloqueada',
  cancelled: 'Cancelada',
};

const SUBSCRIPTION_BADGE: Record<string, string> = {
  active: 'active',
  trial: 'active',
  pending_payment: 'warning',
  grace_soft: 'warning',
  grace_hard: 'warning',
  expired: 'error',
  suspended: 'error',
  blocked: 'error',
  cancelled: 'inactive',
  draft: 'pending',
};

export const DIAN_TYPE_LABEL: Record<string, string> = {
  invoicing: 'Factura',
  support_document: 'Doc. soporte',
  payroll: 'Nómina',
  equivalent_document: 'Doc. equivalente',
};

const ENVIRONMENT_LABEL: Record<string, string> = { production: 'producción', test: 'pruebas' };

/** «Factura: Habilitado (producción) · Doc. soporte: Sin iniciar (pruebas)». */
export function dianSummary(dian: readonly OrganizationStoreDian[]): string {
  if (!dian.length) return 'Sin configurar';
  return dian
    .map((d) => {
      const type = DIAN_TYPE_LABEL[d.configuration_type] ?? d.configuration_type;
      const status = DIAN_ENABLEMENT_LABELS[d.enablement_status] ?? d.enablement_status;
      const env = ENVIRONMENT_LABEL[d.environment] ?? d.environment;
      return `${type}: ${status} (${env})`;
    })
    .join(' · ');
}

type StoreRow = OrganizationStoreRow & {
  nit_text: string;
  subscription_key: string;
  subscription_text: string;
  cutoff_text: string;
  dian_text: string;
};

/**
 * Pestaña «Tiendas» del perfil de organización (S19, C5): cada tienda con su
 * NIT, el estado de su suscripción y la DIAN por tipo de documento. Cada fila
 * abre la ficha de la tienda. Una organización aliada lleva la marca
 * «Aliado API».
 *
 * «Configuración fiscal» abre la pantalla fiscal existente de la consola de
 * tenants. Antes de navegar, el backend resuelve la tienda DENTRO de esta
 * organización (404 si es de otra) y dice dónde vive su configuración fiscal:
 * en la tienda o, con NIT único, en la organización.
 */
@Component({
  selector: 'app-tenant-stores',
  standalone: true,
  imports: [
    CardComponent,
    BadgeComponent,
    AlertBannerComponent,
    EmptyStateComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    <app-card [responsive]="true" [padding]="false">
      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 md:border-b md:border-border">
        <h2 class="text-base font-semibold text-text-primary">
          Tiendas ({{ rows().length }})
        </h2>
        @if (data()?.organization?.is_api_partner) {
          <app-badge variant="primary" size="sm" data-testid="tenant-stores-api-partner">Aliado API</app-badge>
        }
      </div>
      @if (data()?.organization?.is_api_partner && rows().length > 0) {
        <p class="px-4 pt-3 text-sm text-text-secondary" data-testid="tenant-stores-fiscal-hint">
          Cada tienda del aliado tiene su propia configuración fiscal. Ábrela con «Configuración fiscal».
        </p>
      }

      @if (error(); as message) {
        <div class="p-4">
          <app-alert-banner variant="danger" icon="alert-circle">{{ message }}</app-alert-banner>
        </div>
      } @else if (!loading() && rows().length === 0) {
        <app-empty-state
          icon="store"
          title="Sin tiendas"
          description="Esta organización todavía no tiene tiendas."
          [showActionButton]="false"
        />
      } @else {
        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="rows()"
            [columns]="columns"
            [cardConfig]="card"
            [actions]="actions"
            [loading]="loading()"
            [sortable]="false"
            emptyMessage="Sin tiendas"
            emptyIcon="store"
            (rowClick)="open($event)"
          />
        </div>
      }
    </app-card>
  `,
})
export class TenantStoresComponent implements OnInit {
  private readonly context = inject(TenantContextStore);
  private readonly api = inject(SuperadminTenantApiService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly data = signal<OrganizationStores | null>(null);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);

  readonly rows = computed<StoreRow[]>(() =>
    (this.data()?.stores ?? []).map((s) => {
      const state = s.subscription?.state ?? null;
      return {
        ...s,
        nit_text: s.nit ? (s.dv ? `${s.nit}-${s.dv}` : s.nit) : '—',
        subscription_key: state ? (SUBSCRIPTION_BADGE[state] ?? 'pending') : 'pending',
        subscription_text: state ? (SUBSCRIPTION_STATE_LABEL[state] ?? state) : 'Sin plan',
        cutoff_text: s.subscription?.current_period_end
          ? formatStoreDateTime(s.subscription.current_period_end, 'America/Bogota')
          : '—',
        dian_text: dianSummary(s.dian),
      };
    }),
  );

  readonly columns: TableColumn[] = [
    { key: 'name', label: 'Tienda', priority: 1 },
    { key: 'nit_text', label: 'NIT', priority: 1, width: '150px' },
    {
      key: 'subscription_key',
      label: 'Suscripción',
      priority: 1,
      width: '140px',
      badge: true,
      badgeConfig: { type: 'status' },
      transform: (_v: unknown, row?: StoreRow) => row?.subscription_text ?? '',
    },
    { key: 'cutoff_text', label: 'Corte', priority: 3, width: '160px' },
    { key: 'dian_text', label: 'DIAN por tipo', priority: 2 },
  ];

  readonly card: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'nit_text',
    avatarFallbackIcon: 'store',
    avatarShape: 'square',
    detailKeys: [
      { key: 'subscription_text', label: 'Suscripción', icon: 'credit-card' },
      { key: 'dian_text', label: 'DIAN', icon: 'file-check' },
    ],
  };

  readonly actions: TableAction[] = [
    {
      label: 'Configuración fiscal',
      icon: 'file-check',
      variant: 'primary',
      action: (row: StoreRow) => this.openFiscal(row),
    },
    { label: 'Abrir ficha', icon: 'eye', variant: 'info', action: (row: StoreRow) => this.open(row) },
  ];

  ngOnInit(): void {
    const organizationId = this.context.tenantId();
    if (!organizationId) return;
    this.loading.set(true);
    this.api
      .getOrganizationStores(organizationId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.data.set(res.data ?? null);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.error.set(err?.error?.message || 'No se pudieron cargar las tiendas.');
        },
      });
  }

  open(row: OrganizationStoreRow): void {
    void this.router.navigate(['/super-admin/stores', row.id]);
  }

  openFiscal(row: OrganizationStoreRow): void {
    const organizationId = this.context.tenantId();
    if (!organizationId) return;
    this.api
      .getOrganizationStoreFiscalEntry(organizationId, row.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const target: OrganizationStoreFiscalEntry['target'] | undefined = res.data?.target;
          if (!target) return;
          void this.router.navigate(['/super-admin', target.scope, target.tenant_id, 'configuration', 'fiscal']);
        },
        error: (err) => {
          this.toast.error(
            err?.status === 404
              ? 'Esta tienda no pertenece a la organización.'
              : err?.error?.message || 'No se pudo abrir la configuración fiscal.',
          );
        },
      });
  }
}
