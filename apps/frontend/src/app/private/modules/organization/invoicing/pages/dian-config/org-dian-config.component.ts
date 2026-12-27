import { Component, DestroyRef, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Subscription, firstValueFrom, timeout } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  FilterConfig,
  FilterValues,
  IconComponent,
  ListSearchBarComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components/index';
import { toApiErrorView } from '../../../../../../core/utils/api-error-view';
import type { ApiMissingItem, ApiSuggestedAction } from '../../../../../../core/utils/parse-api-error';
import { ApiMissingListComponent } from '../../../../../../shared/components/api-missing-list/api-missing-list.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { EnvironmentSwitchService } from '../../../../../../core/services/environment-switch.service';
import { OrganizationStoresService } from '../../../stores/services/organization-stores.service';
import { describeApiFailure } from '../../../../store/invoicing/utils/invoicing-errors.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import { OrgFiscalScopeSelectorComponent } from '../../../shared/components/org-fiscal-scope-selector.component';
import { OrgSupportDocumentSetupComponent } from './org-support-document-setup.component';
import { ReceivedDocumentsConfigurationComponent } from '../../../../store/invoicing/received-documents/received-documents-configuration.component';
import {
  OrgDianConfigRow,
  OrgFiscalIdentity,
  OrgInvoicingService,
} from '../../services/org-invoicing.service';

/** C7 · a DIAN configuration row with the NIT taken from the fiscal identity. */
type OrgDianConfigDisplayRow = OrgDianConfigRow & {
  identity_nit: string;
  nit_mismatch: boolean;
};

const NIT_TYPE_LABELS: Record<string, string> = {
  NIT: 'NIT',
  CC: 'Cédula de Ciudadanía (CC)',
  CE: 'Cédula de Extranjería (CE)',
  TI: 'Tarjeta de Identidad (TI)',
  PP: 'Pasaporte (PP)',
  NIT_EXTRANJERIA: 'NIT Extranjería',
};

function nitDigits(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '');
}

@Component({
  selector: 'vendix-org-dian-config',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ApiMissingListComponent,
    EmptyStateComponent,
    IconComponent,
    RouterLink,
    ButtonComponent,
    CardComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    OrgFiscalScopeSelectorComponent,
    OrgSupportDocumentSetupComponent,
    ReceivedDocumentsConfigurationComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <app-org-fiscal-scope-selector
        [selectedStoreId]="selectedStoreId()"
        [showHeader]="false"
        [entityLevel]="true"
        (storeChange)="onFiscalStoreChange($event)"
      />

      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Configuraciones"
          [value]="rows().length"
          smallText="Perfiles DIAN"
          iconName="settings"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="Habilitadas"
          [value]="enabledCount()"
          smallText="Listas para operar"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        />
        <app-stats
          title="Producción"
          [value]="productionCount()"
          smallText="Ambiente productivo"
          iconName="shield-check"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        />
        <app-stats
          title="Por vencer"
          [value]="expiringCertificates()"
          smallText="Certificados 30 días"
          iconName="alert-triangle"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        />
      </div>

      @if (activationError(); as msg) {
        <app-alert-banner variant="warning" heading="No se pudo abrir la activación">
          {{ msg }}
        </app-alert-banner>
      }

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar configuración DIAN">
          {{ msg }}
          <app-api-missing-list [items]="errorMissing()" />
          @if (errorAction(); as action) {
            <div bannerActions class="mt-2">
              <a
                class="text-sm font-semibold underline underline-offset-2"
                [routerLink]="action.route"
                >{{ action.label }}</a
              >
            </div>
          }
        </app-alert-banner>
      }

      <app-card [responsive]="true" [padding]="false">
        <app-list-search-bar
          label="Configuración DIAN"
          placeholder="Buscar nombre, NIT o tienda..."
          (searchChange)="onSearch($event)"
          [filters]="filterConfigs"
          [filterValues]="filterValues()"
          [actions]="dropdownActions"
          [isLoading]="loading()"
          triggerLabel="Filtros"
          triggerIcon="filter"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clearFilters()"
          (actionClick)="onActionClick($event)"
        >
          <app-button
            size="sm"
            class="shrink-0"
            [iconOnlyMobile]="true"
            customClasses="min-h-11 !w-11 !px-0 md:!w-auto md:!px-3"
            [ariaLabel]="activationLabel()"
            [disabled]="needsStore() || activating()"
            (clicked)="goToActivation()"
          >
            <app-icon slot="icon" name="zap" [size]="16" />
            {{ activationLabel() }}
          </app-button>
          @if (!requiresStoreSelector()) {
            <app-button
              size="sm"
              variant="outline"
              class="shrink-0"
              [iconOnlyMobile]="true"
              customClasses="min-h-11 !w-11 !px-0 md:!w-auto md:!px-3"
              ariaLabel="Nómina electrónica"
              (clicked)="goToPayrollActivation()"
            >
              <app-icon slot="icon" name="users" [size]="16" />
              Nómina electrónica
            </app-button>
          }
          @if (!requiresStoreSelector() && !readOnly()) {
            <app-org-support-document-setup class="shrink-0" (closed)="loadData()" />
          }
        </app-list-search-bar>

        <div class="px-2 pb-2 pt-3 md:p-4">
          @if (!needsStore()) {
            <!-- C7 (Parte C): NIT, DV y tipo salen de la Identidad fiscal y aqui solo se leen. -->
            <section
              class="mb-3 flex flex-col gap-2 rounded-xl border border-border bg-surface px-3 py-2 md:flex-row md:items-center md:justify-between"
              aria-label="Identidad fiscal del emisor"
              data-testid="org-dian-identity"
            >
              <div class="flex flex-col gap-0.5">
                <span class="text-xs font-semibold text-text-secondary">Identidad fiscal del emisor</span>
                @if (identityLoading()) {
                  <span class="text-sm text-text-secondary">Cargando identidad fiscal…</span>
                } @else if (identityError()) {
                  <span class="text-sm text-error" role="alert" data-testid="org-dian-identity-error">
                    No pudimos leer la Identidad fiscal.
                    <button type="button" class="font-medium underline" (click)="loadIdentity()">Reintentar</button>
                  </span>
                } @else if (identityNitLabel()) {
                  <span class="text-sm text-text-primary">
                    <span data-testid="org-dian-identity-type">{{ identityTypeLabel() }}</span>
                    <span class="font-bold" data-testid="org-dian-identity-nit">{{ identityNitLabel() }}</span>
                  </span>
                } @else {
                  <span class="text-sm text-text-secondary" data-testid="org-dian-identity-missing">Aún no hay NIT registrado en la Identidad fiscal.</span>
                }
                <span class="text-xs text-text-secondary">El NIT, el DV y el tipo se toman de la Identidad fiscal y no se editan aquí.</span>
              </div>
              @if (identityEditableHere()) {
                <a
                  routerLink="/admin/fiscal/identity"
                  class="inline-flex min-h-11 items-center text-sm font-medium text-primary underline"
                  data-testid="org-dian-identity-link"
                  >Editar en Identidad fiscal</a
                >
              } @else {
                <!-- H18: the organization panel edits the organization identity, never a store's. -->
                <span class="text-xs text-text-secondary" data-testid="org-dian-identity-store-note">
                  Este NIT es el de la tienda elegida. Se edita desde la Identidad fiscal de esa tienda.
                </span>
              }
            </section>
            @if (mismatchedRows().length) {
              <p
                class="mb-3 flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/10 px-3 py-2 text-sm text-text-primary"
                role="status"
                data-testid="org-dian-nit-mismatch"
              >
                <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0 text-warning" />
                <span>
                  El NIT guardado no coincide con la identidad fiscal en: {{ mismatchedNames() }}.
                </span>
              </p>
            }
          }
          @if (errorMessage()) {
            <!-- FQ2 (RQ2.8): la carga falló; nunca «Sin configuración DIAN». -->
            <app-empty-state
              mode="error"
              title="No pudimos cargar la configuración DIAN"
              [description]="errorMessage()"
              (retry)="loadData()"
            />
          } @else {
          <app-responsive-data-view
            [data]="displayRows()"
            [columns]="tableColumns"
            [actions]="tableActions"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            [sortable]="true"
            [emptyTitle]="emptyTitle()"
            [emptyMessage]="emptyTitle()"
            [emptyDescription]="emptyDescription()"
            emptyIcon="shield-check"
            [showEmptyAction]="false"
            [showEmptyClearFilters]="hasActiveFilters() && !needsStore()"
            (emptyClearFiltersClick)="clearFilters()"
          />
          }
        </div>
      </app-card>

      @if (receptionEmailPilotAvailable()) {
      <app-card [responsive]="true">
        <section class="space-y-3" aria-label="Recepción por correo en una tienda">
          <h2 class="text-base font-semibold text-text-primary">Recepción por correo</h2>
          <p class="text-sm text-text-secondary">El correo se administra en el Buzón de una tienda. Esta vista de organización es sólo de consulta y no muestra direcciones ni códigos privados.</p>
          @if (selectedReceptionSlug()) {
            <app-button customClasses="min-h-11" [disabled]="switchingReceptionStore()" (clicked)="switchReceptionStore(selectedReceptionSlug()!)">Administrar en esta tienda</app-button>
          } @else if (canReadOperationalStores()) {
            <app-button customClasses="min-h-11" variant="outline" [disabled]="receptionStoresLoading() || switchingReceptionStore()" (clicked)="loadReceptionStores()">Elegir tienda operativa</app-button>
          } @else {
            <p class="text-sm text-text-secondary">Entra al panel de esta tienda para activar. Usa Tiendas en el menú lateral o solicita acceso a una persona autorizada.</p>
          }
          @if (receptionStoresLoaded()) {
            @if (receptionStoresForContext().length) {
              <label class="flex flex-col gap-2 text-sm text-text-primary" for="email-operational-store">Tienda para administrar el correo
                <select id="email-operational-store" class="min-h-11 rounded-lg border border-border bg-background px-3 text-text-primary" [disabled]="switchingReceptionStore()" [value]="chosenReceptionSlug()" (change)="chooseReceptionStore($event)">
                  <option value="">Selecciona una tienda</option>
                  @for (store of receptionStoresForContext(); track store.id) { <option [value]="store.slug">{{ store.name }}</option> }
                </select>
              </label>
              <app-button customClasses="min-h-11" [disabled]="!chosenReceptionSlug() || switchingReceptionStore()" (clicked)="switchReceptionStore(chosenReceptionSlug())">Entrar al Buzón de la tienda</app-button>
              <p class="text-xs text-text-secondary">Se muestran hasta 200 tiendas. Si falta una, usa Tiendas en el menú lateral.</p>
            } @else {
              <p class="text-sm text-text-secondary">No encontramos una tienda disponible. Entra al panel desde Tiendas en el menú lateral o solicita acceso.</p>
            }
          }
          @if (receptionStoreError()) { <p role="alert" class="text-sm text-error">{{ receptionStoreError() }}</p> }
        </section>
      </app-card>
      }
      <app-received-documents-configuration
        scope="organization"
        [selectedStoreId]="requiresStoreSelector() ? selectedStoreId() : null"
        [scopeReady]="receptionScopeReady()"
        [readOnly]="readOnly()"
      />
    </div>
  `,
})
export class OrgDianConfigComponent {
  private readonly service = inject(OrgInvoicingService);
  private readonly auth = inject(AuthFacade);
  private readonly operationalStores = inject(OrganizationStoresService);
  private readonly environmentSwitch = inject(EnvironmentSwitchService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  readonly loading = signal(false);
  readonly readOnly = input(false);

  readonly activating = signal(false);
  readonly activationError = signal<string | null>(null);

  /**
   * W-12: under fiscal_scope ORGANIZATION the NIT activates from here. Under
   * STORE every store owns its own DIAN configuration (the organization rail
   * answers 400 without a store), so the activation opens inside the selected
   * store instead of landing on a locked card.
   */
  readonly activationLabel = computed(() =>
    this.requiresStoreSelector() ? 'Activar en esta tienda' : 'Activar facturación electrónica',
  );

  goToPayrollActivation(): void {
    void this.router.navigate(['payroll'], { relativeTo: this.route });
  }

  goToActivation(): void {
    if (!this.requiresStoreSelector()) {
      void this.router.navigate(['/admin/invoicing/activation']);
      return;
    }
    void this.activateInSelectedStore();
  }

  private async activateInSelectedStore(): Promise<void> {
    const storeId = this.selectedStoreId();
    if (!storeId || this.activating()) return;
    this.activating.set(true);
    this.activationError.set(null);
    try {
      const response = await firstValueFrom(this.operationalStores.getStores({ limit: 200 }));
      const rows = (Array.isArray(response?.data) ? response.data : []) as unknown as Array<{
        id: number;
        slug?: string;
      }>;
      const slug = rows.find((row) => row.id === storeId)?.slug;
      if (!slug || !/^[a-zA-Z0-9-]{1,200}$/.test(slug)) {
        this.activationError.set('No encontramos esa tienda. Entra desde Tiendas en el menú lateral.');
        return;
      }
      const success = await this.environmentSwitch.performEnvironmentSwitch('STORE_ADMIN', slug);
      if (!success) {
        this.activationError.set('No se pudo entrar a la tienda. Solicita acceso a una persona autorizada.');
        return;
      }
      await this.router.navigate(['/admin/invoicing/activation']);
    } catch (error: unknown) {
      this.activationError.set(
        describeApiFailure(error).message || 'No se pudo entrar a la tienda. Usa Tiendas en el menú lateral.',
      );
    } finally {
      this.activating.set(false);
    }
  }
  readonly errorMessage = signal<string | null>(null);
  readonly errorAction = signal<ApiSuggestedAction | null>(null);
  readonly errorMissing = signal<ApiMissingItem[]>([]);
  readonly selectedStoreId = signal<number | null>(null);
  readonly searchTerm = signal('');
  readonly filterValues = signal<FilterValues>({});
  readonly rows = signal<OrgDianConfigRow[]>([]);

  // C7 (Parte C) — Identidad fiscal: fuente única de NIT, DV y tipo (solo lectura).
  readonly identity = signal<OrgFiscalIdentity | null>(null);
  readonly identityLoading = signal(false);
  readonly identityError = signal(false);
  private identityRequest?: Subscription;
  readonly identityNitLabel = computed(() => {
    const id = this.identity();
    const nit = String(id?.nit ?? '').trim();
    if (!nit) return '';
    const dv = String(id?.nit_dv ?? '').trim();
    return dv ? `${nit}-${dv}` : nit;
  });
  readonly identityTypeLabel = computed(() => {
    const type = String(this.identity()?.nit_type ?? '').trim() || 'NIT';
    return NIT_TYPE_LABELS[type] ?? type;
  });
  /** Rows with the identity NIT; the saved NIT only feeds the mismatch flag. */
  readonly displayRows = computed<OrgDianConfigDisplayRow[]>(() => {
    const identityNit = nitDigits(this.identity()?.nit);
    const label = this.identityNitLabel();
    return this.filteredRows().map((row) => ({
      ...row,
      identity_nit: label,
      nit_mismatch: !!identityNit && !!nitDigits(row.nit) && nitDigits(row.nit) !== identityNit,
    }));
  });
  readonly mismatchedRows = computed(() => this.displayRows().filter((row) => row.nit_mismatch));
  readonly mismatchedNames = computed(() =>
    this.mismatchedRows()
      .map((row) => `«${row.name}» (guardado ${row.nit}${row.nit_dv ? '-' + row.nit_dv : ''})`)
      .join(', '),
  );

  private readonly receptionConfiguration = viewChild(ReceivedDocumentsConfigurationComponent);
  readonly receptionEmailPilotAvailable = computed(() => this.receptionConfiguration()?.health()?.email?.pilot_available === true);
  readonly switchingReceptionStore = signal(false);
  readonly receptionStoresLoading = signal(false);
  readonly receptionStoresLoaded = signal(false);
  readonly receptionStores = signal<Array<{ id: number; name: string; slug: string }>>([]);
  readonly chosenReceptionSlug = signal('');
  private readonly receptionStoresSnapshotKey = signal('');
  private readonly fiscalRowsReceptionKey = signal('');
  readonly receptionStoreError = signal<string | null>(null);
  readonly canReadOperationalStores = computed(() => this.auth.hasPermission('organization:stores:read'));
  readonly selectedReceptionSlug = computed(() => {
    const selected = this.selectedStoreId();
    if (!selected || this.fiscalRowsReceptionKey() !== this.receptionFiscalContextKey()) return null;
    const store = this.rows().find((row) => row.store?.id === selected)?.store;
    return store?.slug && /^[a-zA-Z0-9-]{1,200}$/.test(store.slug) ? store.slug : null;
  });
  private receptionStoresRequest?: Subscription;
  private receptionStoresGeneration = 0;
  private readonly receptionFiscalContextKey = computed(() => JSON.stringify([this.auth.userId(), this.auth.userOrganization()?.id, this.selectedStoreId()]));
  private readonly receptionStoreContext = computed(() => JSON.stringify([this.auth.userId(), this.auth.userOrganization()?.id,
    this.selectedStoreId(), this.canReadOperationalStores()]));
  readonly receptionStoresForContext = computed(() => this.canReadOperationalStores()
    && this.receptionStoresSnapshotKey() === this.receptionStoreContext() ? this.receptionStores() : []);
  loadReceptionStores(): void {
    if (!this.receptionEmailPilotAvailable() || !this.canReadOperationalStores() || this.receptionStoresLoading() || this.switchingReceptionStore()) return;
    this.receptionStoresGeneration++; this.receptionStoresRequest?.unsubscribe();
    const generation = this.receptionStoresGeneration; const key = this.receptionStoreContext();
    const organizationId = this.auth.userOrganization()?.id;
    this.receptionStoresLoading.set(true); this.receptionStoreError.set(null);
    this.receptionStoresRequest = this.operationalStores.getStores({ limit: 200 }).pipe(timeout(20_000), takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        if (generation !== this.receptionStoresGeneration || key !== this.receptionStoreContext()) return;
        // Service's historical generic is nested; validate the actual paginated flat HTTP array without trusting that annotation.
        const rows: unknown = response.data;
        const choices: Array<{ id: number; name: string; slug: string }> = [];
        if (Array.isArray(rows)) for (const row of rows.slice(0, 200)) {
          if (typeof row !== 'object' || row === null) continue;
          if (Number.isSafeInteger(row.id) && row.id > 0 && row.organization_id === organizationId && row.is_active === true
            && typeof row.name === 'string' && typeof row.slug === 'string' && /^[a-zA-Z0-9-]{1,200}$/.test(row.slug))
            choices.push({ id: row.id, name: row.name.slice(0, 120), slug: row.slug });
        }
        this.receptionStores.set(choices); this.receptionStoresSnapshotKey.set(key); this.receptionStoresLoaded.set(true); this.receptionStoresLoading.set(false);
      },
      error: (error: unknown) => {
        if (generation !== this.receptionStoresGeneration || key !== this.receptionStoreContext()) return;
        this.receptionStoresLoading.set(false); this.receptionStoreError.set(describeApiFailure(error).message || 'No se pudieron consultar las tiendas. Usa Tiendas en el menú lateral.');
      },
    });
  }
  chooseReceptionStore(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.chosenReceptionSlug.set(this.receptionStoresForContext().some((store) => store.slug === value) ? value : '');
  }
  async switchReceptionStore(slug: string): Promise<void> {
    if (!this.receptionEmailPilotAvailable() || this.switchingReceptionStore() || !slug || (slug !== this.selectedReceptionSlug()
      && (!this.canReadOperationalStores() || !this.receptionStoresForContext().some((store) => store.slug === slug)))) return;
    this.switchingReceptionStore.set(true); this.receptionStoreError.set(null);
    try {
      const success = await this.environmentSwitch.performEnvironmentSwitch('STORE_ADMIN', slug);
      if (!success) { this.receptionStoreError.set('No se pudo entrar a la tienda. Solicita acceso a una persona autorizada.'); return; }
      // Only the successful authenticated switch replaces tokens/permissions/routes; no organization JWT is reused by this link.
      await this.router.navigate(['/admin/invoicing/received-documents'], { queryParams: { setup: 'email' } });
    } catch (error: unknown) {
      this.receptionStoreError.set(describeApiFailure(error).message || 'No se pudo entrar a la tienda. Usa Tiendas en el menú lateral o solicita acceso.');
    } finally { this.switchingReceptionStore.set(false); }
  }
  readonly requiresStoreSelector = computed(() => this.auth.fiscalScope() === 'STORE');
  /**
   * H18: the organization «Identidad fiscal» screen reads and saves the
   * organization's data only, so with a store chosen (STORE scope) the shown
   * NIT is the store's and the link would open a different identity.
   */
  readonly identityEditableHere = computed(
    () => !(this.requiresStoreSelector() && this.selectedStoreId()),
  );
  /** W-12/F-13: under STORE with no store chosen the screen asks for one. */
  readonly needsStore = computed(() => this.requiresStoreSelector() && !this.selectedStoreId());
  readonly emptyTitle = computed(() =>
    this.needsStore() ? 'Selecciona una tienda' : 'Sin configuración DIAN',
  );
  readonly emptyDescription = computed(() =>
    this.needsStore()
      ? 'Elige un establecimiento para ver y configurar su facturación electrónica.'
      : 'No hay configuración DIAN para el alcance fiscal seleccionado.',
  );
  readonly receptionScopeReady = computed(() => !this.requiresStoreSelector() || this.selectedStoreId() !== null);
  readonly enabledCount = computed(() =>
    this.rows().filter((row) => ['enabled', 'accepted', 'production'].includes(String(row.enablement_status).toLowerCase())).length,
  );
  readonly productionCount = computed(() =>
    this.rows().filter((row) => String(row.environment).toLowerCase() === 'production').length,
  );
  readonly expiringCertificates = computed(() => {
    const now = new Date();
    const limit = new Date(now);
    limit.setDate(limit.getDate() + 30);
    return this.rows().filter((row) => {
      if (!row.certificate_expiry) return false;
      const expiry = new Date(row.certificate_expiry);
      return expiry >= now && expiry <= limit;
    }).length;
  });

  readonly filteredRows = computed(() => {
    const search = this.searchTerm().trim().toLowerCase();
    const environment = this.filterValues()['environment'] as string | undefined;
    const status = this.filterValues()['status'] as string | undefined;
    return this.rows().filter((row) => {
      if (environment && row.environment !== environment) return false;
      if (status && row.enablement_status !== status) return false;
      if (!search) return true;
      return [
        row.name,
        row.nit,
        row.nit_dv,
        this.identityNitLabel(),
        row.store?.name,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(search));
    });
  });

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'environment',
      label: 'Ambiente',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'test', label: 'Pruebas' },
        { value: 'production', label: 'Producción' },
      ],
    },
    {
      key: 'status',
      label: 'Estado DIAN',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'not_started', label: 'No iniciado' },
        { value: 'testing', label: 'Pruebas' },
        { value: 'enabled', label: 'Habilitada' },
        { value: 'rejected', label: 'Rechazada' },
      ],
    },
  ];

  readonly dropdownActions = [
    { label: 'Manejo fiscal', icon: 'settings', action: 'fiscal-settings', variant: 'outline' as const },
  ];

  readonly tableActions: TableAction[] = [
    {
      label: 'Manejo fiscal',
      icon: 'settings',
      variant: 'secondary',
      action: () => this.onActionClick('fiscal-settings'),
    },
  ];

  readonly tableColumns: TableColumn[] = [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    {
      key: 'identity_nit',
      label: 'NIT',
      priority: 1,
      transform: (value, row) => this.nitCell(value, row),
    },
    { key: 'store.name', label: 'Tienda', priority: 2, defaultValue: 'Organización' },
    {
      key: 'environment',
      label: 'Ambiente',
      priority: 2,
      transform: (value) => this.environmentLabel(String(value || '')),
    },
    {
      key: 'certificate_expiry',
      label: 'Certificado',
      priority: 3,
      transform: (value) => this.formatDate(value),
    },
    {
      key: 'enablement_status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badgeConfig: {
        type: 'status',
        colorMap: {
          enabled: 'success',
          accepted: 'success',
          testing: 'info',
          not_started: 'warn',
          rejected: 'danger',
        },
      },
      transform: (value) => this.statusLabel(String(value || '')),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleTransform: (item) => `NIT ${this.nitCell(item?.identity_nit, item)}`,
    avatarFallbackIcon: 'shield-check',
    avatarShape: 'square',
    badgeKey: 'enablement_status',
    badgeConfig: {
      type: 'status',
      colorMap: {
        enabled: 'success',
        accepted: 'success',
        testing: 'info',
        not_started: 'warn',
        rejected: 'danger',
      },
    },
    badgeTransform: (value) => this.statusLabel(String(value || '')),
    detailKeys: [
      { key: 'store.name', label: 'Tienda', icon: 'store', transform: (value) => value || 'Organización' },
      { key: 'environment', label: 'Ambiente', icon: 'globe', transform: (value) => this.environmentLabel(String(value || '')) },
      { key: 'certificate_expiry', label: 'Certificado', icon: 'calendar', transform: (value) => this.formatDate(value) },
    ],
  };

  constructor() {
    effect(() => {
      this.receptionStoreContext();
      untracked(() => {
        this.receptionStoresGeneration++; this.receptionStoresRequest?.unsubscribe();
        this.receptionStores.set([]); this.receptionStoresSnapshotKey.set(''); this.receptionStoresLoaded.set(false); this.receptionStoresLoading.set(false);
        this.chosenReceptionSlug.set(''); this.receptionStoreError.set(null);
      });
    });
    this.destroyRef.onDestroy(() => { this.receptionStoresGeneration++; this.receptionStoresRequest?.unsubscribe(); this.identityRequest?.unsubscribe(); });

    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const storeId = this.requiresStoreSelector() ? params.get('store_id') : null;
        const parsedStoreId = storeId === null ? null : Number(storeId);
        this.selectedStoreId.set(parsedStoreId !== null && Number.isSafeInteger(parsedStoreId) && parsedStoreId > 0 ? parsedStoreId : null);
        this.loadData();
        this.loadIdentity();
      });
  }

  onFiscalStoreChange(storeId: number | null): void {
    if (storeId === this.selectedStoreId()) return;
    this.updateQuery({ store_id: storeId || null });
  }

  onSearch(search: string): void {
    this.searchTerm.set(search);
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.filterValues.set({});
  }

  onActionClick(action: string): void {
    if (action === 'fiscal-settings') {
      this.router.navigate(['/admin/fiscal']);
    }
  }

  hasActiveFilters(): boolean {
    return !!(
      this.searchTerm() ||
      this.filterValues()['environment'] ||
      this.filterValues()['status']
    );
  }

  /** C7: the identity NIT, flagged when the saved one differs. */
  nitCell(value: unknown, row: { nit_mismatch?: boolean } | null | undefined): string {
    const nit = String(value ?? '').trim() || '—';
    return row?.nit_mismatch ? `${nit} (el guardado no coincide)` : nit;
  }

  /** C7: reads NIT, DV and type of the issuer for the current fiscal scope. */
  loadIdentity(): void {
    this.identityRequest?.unsubscribe();
    if (this.needsStore()) {
      this.identity.set(null);
      this.identityLoading.set(false);
      this.identityError.set(false);
      return;
    }
    this.identityLoading.set(true);
    this.identityError.set(false);
    this.identityRequest = this.service
      .getFiscalIdentity(this.requiresStoreSelector() ? this.selectedStoreId() : null)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.identity.set(res?.fiscal_data ?? null);
          this.identityLoading.set(false);
        },
        error: () => {
          this.identity.set(null);
          this.identityError.set(true);
          this.identityLoading.set(false);
        },
      });
  }

  formatDate(value: string | null | undefined): string {
    return value ? formatDateOnlyUTC(value) : '-';
  }

  environmentLabel(value: string): string {
    return value === 'production' ? 'Producción' : value === 'test' ? 'Pruebas' : value || '-';
  }

  statusLabel(status: string): string {
    const labels: Record<string, string> = {
      not_started: 'No iniciado',
      testing: 'Pruebas',
      enabled: 'Habilitada',
      accepted: 'Aceptada',
      rejected: 'Rechazada',
    };
    return labels[status] || status || '-';
  }

  loadData(): void {
    if (this.requiresStoreSelector() && !this.selectedStoreId()) {
      this.rows.set([]);
      this.loading.set(false);
      return;
    }

    this.loading.set(true);
    this.errorMessage.set(null);
    this.errorAction.set(null);
    this.errorMissing.set([]);

    const receptionKey = this.receptionFiscalContextKey();
    this.fiscalRowsReceptionKey.set('');
    this.service
      .getDianConfigs(this.selectedStoreId() ? { store_id: this.selectedStoreId() } : undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.rows.set(res.data ?? []);
          if (receptionKey === this.receptionFiscalContextKey()) this.fiscalRowsReceptionKey.set(receptionKey);
          this.loading.set(false);
        },
        error: (err) => {
          // FQ2 · F-15: el mensaje real del código con su acción.
          const view = toApiErrorView(err, 'No se pudo cargar la configuración DIAN.');
          this.errorMessage.set(view.message);
          this.errorAction.set(view.suggestedAction);
          this.errorMissing.set(view.missing);
          this.rows.set([]);
          this.loading.set(false);
        },
      });
  }

  private updateQuery(queryParams: Record<string, string | number | null>): void {
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }
}
