import {Component,
  ChangeDetectionStrategy,
  OnInit,
  inject,
  signal,
  computed,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { RouterModule, Router } from '@angular/router';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import {
  ShippingMethodStats,
  StoreShippingMethod,
  SystemShippingMethod} from '../../interfaces/shipping-methods.interface';
import {
  ShippingZoneWithRates,
  ShippingRate,
  ZoneStats,
  ZoneWithRates} from '../../interfaces/shipping-zones.interface';
import {
  ToastService,
  DialogService,
  StatsComponent,
  ButtonComponent,
  IconComponent,
  ListSearchBarComponent,
  BadgeComponent,
  EmptyStateComponent,
  ToggleComponent,
  ExpandableCardComponent,
  CardComponent} from '../../../../../../../shared/components/index';
import { ShippingMethodsModalComponent } from '../../components/shipping-methods-modal.component';
import {
  MethodZonesInlineComponent,
  AddRateWizardModalComponent} from '../../components/index';

@Component({
  selector: 'app-shipping-dashboard',
  standalone: true,
  imports: [
    RouterModule,
    StatsComponent,
    ButtonComponent,
    IconComponent,
    ListSearchBarComponent,
    BadgeComponent,
    EmptyStateComponent,
    ToggleComponent,
    ExpandableCardComponent,
    CardComponent,
    MethodZonesInlineComponent,
    ShippingMethodsModalComponent,
    AddRateWizardModalComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="w-full md:space-y-4">
      <!-- Stats Cards (sticky on mobile, static on desktop) -->
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <app-stats
          title="Métodos Activos"
          [value]="method_stats()?.enabled_methods ?? 0"
          smallText="Habilitados en tu tienda"
          iconName="truck"
          iconBgColor="bg-indigo-100"
          iconColor="text-indigo-600"
          [loading]="is_loading()"
        ></app-stats>
        <app-stats
          title="Zonas Config."
          [value]="zone_stats()?.total_zones ?? zone_stats()?.store_zones ?? 0"
          smallText="Zonas de envío"
          iconName="map-pin"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-600"
          [loading]="is_loading()"
        ></app-stats>
        <app-stats
          title="Tarifas Activas"
          [value]="zone_stats()?.total_rates ?? zone_stats()?.store_rates ?? 0"
          smallText="Tarifas configuradas"
          iconName="tag"
          iconBgColor="bg-violet-100"
          iconColor="text-violet-600"
          [loading]="is_loading()"
        ></app-stats>
        <app-stats
          title="Pedidos c/Envío"
          [value]="method_stats()?.orders_using_shipping ?? 0"
          smallText="Con método de envío"
          iconName="package"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-600"
          [loading]="is_loading()"
        ></app-stats>
      </div>

      <!-- Aviso de cobertura incompleta. El comerciante configura zonas por
           ciudad sin darse cuenta de que cualquier comprador de otra ciudad
           queda sin poder finalizar la compra: el checkout no tiene forma de
           cotizarle el envío. Se lo decimos acá, que es donde puede arreglarlo. -->
      @if (!is_loading() && hasRestrictedCoverageOnly()) {
        <div
          class="flex flex-wrap items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm"
        >
          <app-icon
            name="alert-triangle"
            size="18"
            class="text-amber-600 shrink-0 mt-0.5"
          ></app-icon>
          <div class="flex-1 min-w-[14rem]">
            @if (hasNoActiveZones()) {
              <p class="font-semibold text-[var(--color-text-primary)]">
                No tienes ninguna zona de envío activa
              </p>
              <p class="text-[var(--color-text-secondary)] mt-0.5">
                Sin zonas no se puede calcular el envío de ningún pedido: los
                compradores con productos físicos no podrán finalizar la compra.
                Crea al menos una zona.
              </p>
            } @else {
              <p class="font-semibold text-[var(--color-text-primary)]">
                Tu cobertura de envío está limitada a
                {{ coveredPlacesLabel() }}
              </p>
              <p class="text-[var(--color-text-secondary)] mt-0.5">
                Los compradores de cualquier otra ciudad no podrán finalizar la
                compra. Crea una zona sin departamento ni ciudad para cubrir el
                resto del país, o agrega las ciudades que te faltan a una zona
                existente.
              </p>
            }
          </div>
        </div>
      }

      <!-- Zonas a medio configurar: el cliente no las ve y nada lo decía. -->
      @if (zones_without_rates().length > 0) {
        <div class="flex items-center gap-3 rounded-xl border border-warning/25 bg-warning/10 px-4 py-2 max-md:my-2 text-xs text-text-primary">
          <app-icon name="alert-triangle" [size]="14" class="shrink-0 text-warning" />
          <span class="min-w-0 flex-1">
            {{ zones_without_rates().length === 1
              ? '«' + zones_without_rates()[0].name + '» no tiene tarifa: no se ofrece al cliente'
              : zones_without_rates().length + ' zonas sin tarifa: no se ofrecen al cliente' }}
          </span>
          <app-button size="sm" variant="ghost" (clicked)="goToZones()">Resolver</app-button>
        </div>
      }

      <!-- Content Card -->
      <app-card [responsive]="true" [padding]="false">
        @if (shipping_methods().length > 0) {
          <app-list-search-bar
            label="Métodos de envío"
            [total]="filtered_methods().length"
            itemsName="métodos de envío"
            placeholder="Buscar método..."
            (searchChange)="onSearchChange($event)"
            [showOptions]="false"
          >
            <app-button
              class="shrink-0"
              variant="outline"
              (clicked)="goToZones()"
            >
              <app-icon slot="icon" name="map-pin" [size]="16" />
              Gestionar zonas
            </app-button>
            <app-button
              class="shrink-0"
              [iconOnlyMobile]="true"
              ariaLabel="Agregar método"
              (clicked)="openMethodsModal()"
            >
              <app-icon slot="icon" name="plus" [size]="16" />
              Agregar Método
            </app-button>
          </app-list-search-bar>
        } @else {
          <div class="flex justify-end gap-2 px-2 py-1.5 md:border-b md:border-border md:px-6 md:py-4">
            <app-button variant="outline" (clicked)="goToZones()">
              <app-icon slot="icon" name="map-pin" [size]="16" />
              Gestionar zonas
            </app-button>
            <app-button (clicked)="openMethodsModal()">
              <app-icon slot="icon" name="plus" [size]="16" />
              Agregar Método
            </app-button>
          </div>
        }

        <!-- Method Cards List -->
        <div class="px-2 pb-2 pt-2 md:p-4">
          <div class="flex flex-col gap-3">
            @for (method of filtered_methods(); track method.id) {
              <app-expandable-card
                [expanded]="expanded_method_id() === method.id"
                (expandedChange)="onMethodExpand(method.id, $event)"
              >
                <!-- Header slot -->
                <div
                  slot="header"
                  class="flex items-center gap-3 md:gap-4 flex-1 min-w-0"
                >
                  <div
                    class="w-10 h-10 md:w-11 md:h-11 rounded-[10px] flex items-center justify-center shrink-0"
                    [style.background]="getMethodIconBg(method.type)"
                  >
                    <app-icon class="vx-ink"
                      [name]="getMethodIcon(method.type)"
                      [size]="20"
                      [style.--vx-ink]="getMethodIconColor(method.type)"
                    />
                  </div>
                  <div class="flex flex-col gap-0.5 min-w-0">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span
                        class="font-semibold text-sm md:text-base text-text-primary capitalize"
                        >{{ method.name }}</span
                      >
                      <app-badge variant="primary" size="xs">{{
                        getTypeLabel(method.type)
                      }}</app-badge>
                    </div>
                    <div class="flex items-center gap-3 text-text-secondary">
                      <span class="flex items-center gap-1">
                        <app-icon name="clock" [size]="12" />
                        <span class="text-xs">{{
                          formatDeliveryTime(method.min_days, method.max_days)
                        }}</span>
                      </span>
                      <span class="flex items-center gap-1">
                        <app-icon name="map-pin" [size]="12" />
                        <span class="text-xs font-medium">{{
                          getMethodZoneCount(method.id)
                        }}</span>
                        <span class="text-xs hidden md:inline">zonas</span>
                      </span>
                      <span class="flex items-center gap-1">
                        <app-icon name="tag" [size]="12" />
                        <span class="text-xs font-medium">{{
                          getMethodRateCount(method.id)
                        }}</span>
                        <span class="text-xs hidden md:inline">tarifas</span>
                      </span>
                    </div>
                  </div>
                </div>

                <!-- Actions slot -->
                <div slot="actions" class="flex items-center gap-2 shrink-0">
                  <app-button
                    size="sm"
                    variant="outline"
                    (clicked)="goToMethodDetail(method.id)"
                  >
                    <app-icon slot="icon" name="settings" [size]="16" />
                    Gestionar
                  </app-button>
                  <app-toggle
                    [checked]="method.is_active"
                    [ariaLabel]="'Activar método ' + method.name"
                    (toggled)="toggleMethod(method)"
                  />
                </div>

                <!-- Expandable body -->
                <app-method-zones-inline
                  [zones]="getZonesForMethod(method.id)"
                  [is_loading]="loading_zones()"
                  (addRate)="openRateWizard(method.id)"
                  (editRate)="onEditRate($event, method.id)"
                  (deleteRate)="confirmDeleteRate($event)"
                />
              </app-expandable-card>
            }

            <!-- Empty state -->
            @if (filtered_methods().length === 0 && !is_loading()) {
              <app-empty-state
                icon="truck"
                title="No hay métodos de envío configurados"
                description="Agrega tu primer método de envío para empezar a configurar tus tarifas"
                actionButtonText="Agregar Método"
                actionButtonIcon="plus"
                [showActionButton]="true"
                (actionClick)="openMethodsModal()"
              />
            }

            <!-- Loading skeleton -->
            @if (is_loading()) {
              @for (i of [1, 2, 3]; track i) {
                <div class="h-20 bg-surface rounded-xl animate-pulse"></div>
              }
            }
          </div>
        </div>
      </app-card>

      <!-- Methods Modal -->
      @if (show_methods_modal()) {
        <app-shipping-methods-modal
          [available_methods]="available_methods()"
          [is_loading]="false"
          [is_enabling]="is_enabling()"
          (enable)="enableShippingMethod($event)"
          (close)="closeMethodsModal()"
        />
      }

      @if (show_rate_wizard() && rate_wizard_method_id()) {
        <app-add-rate-wizard-modal
          [method_id]="rate_wizard_method_id()!"
          [existing_zones]="store_zones()"
          [edit_rate]="rate_wizard_edit_rate()"
          [method_distance_enabled]="rate_wizard_distance_enabled()"
          (close)="closeRateWizard()"
          (saved)="onRateSaved()"
          (zones_changed)="onZonesChanged()"
        />
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
    }

    .no-scrollbar {
      scrollbar-width: none;
      -ms-overflow-style: none;
      &::-webkit-scrollbar {
        display: none;
      }
    }

    :host ::ng-deep app-stats {
      min-width: 140px;

      @media (min-width: 768px) {
        min-width: auto;
      }
    }
  `})
export class ShippingDashboardComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private router = inject(Router);
  private shippingService = inject(ShippingMethodsService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
// ===== DATA =====
  shipping_methods = signal<StoreShippingMethod[]>([]);
  available_methods = signal<SystemShippingMethod[]>([]);
  method_stats = signal<ShippingMethodStats | null>(null);
  zone_stats = signal<ZoneStats | null>(null);
  /** Zonas con las tarifas de todos los métodos, en una sola consulta. */
  store_zones = signal<ShippingZoneWithRates[]>([]);

  // ===== UI STATE =====
  is_loading = signal<boolean>(true);
  is_enabling = signal<boolean>(false);
  search_term = signal<string>('');
  expanded_method_id = signal<number | null>(null);
  loading_zones = signal<boolean>(true);

  // ===== MODALS =====
  show_methods_modal = signal<boolean>(false);
  show_rate_wizard = signal<boolean>(false);
  rate_wizard_method_id = signal<number | null>(null);
  rate_wizard_edit_rate = signal<ShippingRate | null>(null);
  rate_wizard_distance_enabled = signal<boolean>(false);

  // ===== COMPUTED =====
  /** Tarifas por método, siempre derivadas de las zonas ya cargadas. */
  private readonly zones_by_method = computed(() => {
    const by_method = new Map<number, ZoneWithRates[]>();
    for (const zone of this.store_zones()) {
      for (const rate of zone.shipping_rates) {
        const list = by_method.get(rate.shipping_method_id) ?? [];
        list.push({ zone, rate });
        by_method.set(rate.shipping_method_id, list);
      }
    }
    return by_method;
  });

  readonly zones_without_rates = computed(() =>
    this.store_zones().filter((z) => z.shipping_rates.length === 0),
  );

  filtered_methods = computed(() => {
    const term = this.search_term().toLowerCase();
    if (!term) return this.shipping_methods();
    return this.shipping_methods().filter(
      (m) =>
        m.name?.toLowerCase().includes(term) ||
        this.getTypeLabel(m.type).toLowerCase().includes(term) ||
        m.provider_name?.toLowerCase().includes(term),
    );
  });

  /**
   * True cuando la tienda tiene zonas activas pero TODAS restringen por
   * departamento o ciudad, o sea que no existe ninguna cobertura de respaldo.
   *
   * El backend resuelve la zona más específica que cubra la dirección; si
   * ninguna la cubre, no hay tarifa que cotizar y el comprador no puede
   * cerrar la compra. Una zona sin `regions` ni `cities` cubre todo el país y
   * evita ese callejón.
   */
  readonly hasRestrictedCoverageOnly = computed(() => {
    const zones = this.store_zones().filter((z) => z.is_active);
    // Sin ninguna zona activa no hay NADA que cotizar: es el caso más grave y
    // también el más frecuente (tienda recién creada que nunca configuró
    // envíos). Se avisa igual, con otro texto.
    if (zones.length === 0) return true;
    return !zones.some(
      (z) => (z.regions?.length ?? 0) === 0 && (z.cities?.length ?? 0) === 0,
    );
  });

  /** True cuando no hay ninguna zona activa configurada. */
  readonly hasNoActiveZones = computed(
    () => this.store_zones().filter((z) => z.is_active).length === 0,
  );

  /** Lista legible de lo que la tienda sí cubre hoy, para el aviso. */
  readonly coveredPlacesLabel = computed(() => {
    const zones = this.store_zones().filter((z) => z.is_active);
    // Cada zona aporta sus ciudades o, si no las tiene, sus departamentos.
    const places = [
      ...new Set(zones.flatMap((z) => (z.cities?.length ? z.cities : (z.regions ?? [])))),
    ];
    if (places.length > 3) return `${places.slice(0, 3).join(', ')} y ${places.length - 3} más`;
    if (places.length > 0) return places.join(', ');
    return 'las zonas configuradas';
  });

  // ===== LIFECYCLE =====

  ngOnInit(): void {
    this.loadAll();
  }
// ===== DATA LOADING =====

  loadAll(): void {
    this.is_loading.set(true);
    this.loadShippingMethods();
    this.loadShippingMethodStats();
    this.loadZoneStats();
    this.loadStoreZones();
    this.loadAvailableShippingMethods();
  }

  loadShippingMethods(): void {
    this.shippingService
      .getStoreShippingMethods()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          this.shipping_methods.set(response.data || response);
          this.is_loading.set(false);
        },
        error: (error: any) => {
          this.toastService.show({
            variant: 'error',
            description: 'Error al cargar métodos de envío: ' + error.message});
          this.shipping_methods.set([]);
          this.is_loading.set(false);
        }});
  }

  loadShippingMethodStats(): void {
    this.shippingService
      .getShippingMethodStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stats: any) => {
          this.method_stats.set(stats.data || stats);
        },
        error: (error: any) => {
          this.toastService.show({
            variant: 'error',
            description: 'Error al cargar estadísticas: ' + error.message});
          this.method_stats.set(null);
        }});
  }

  loadZoneStats(): void {
    this.shippingService
      .getZoneStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stats) => this.zone_stats.set(stats),
        error: () =>
          this.toastService.show({
            variant: 'error',
            description: 'Error al cargar estadísticas de zonas'})});
  }

  loadStoreZones(): void {
    this.shippingService
      .getStoreZonesWithRates()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (zones) => {
          this.store_zones.set(zones);
          this.loading_zones.set(false);
        },
        error: () => {
          this.loading_zones.set(false);
          this.toastService.show({
            variant: 'error',
            description: 'Error al cargar tus zonas'});
        }});
  }

  loadAvailableShippingMethods(): void {
    this.shippingService
      .getAvailableShippingMethods()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (methods: any) => {
          const methods_data = methods.data || methods;
          this.available_methods.set(this.sortAvailableMethods(methods_data));
        },
        error: (error: any) => {
          this.toastService.show({
            variant: 'error',
            description:
              'Error al cargar métodos disponibles: ' + error.message});
          this.available_methods.set([]);
        }});
  }

  // ===== METHOD OPERATIONS =====

  enableShippingMethod(method: SystemShippingMethod): void {
    this.dialogService
      .confirm({
        title: 'Activar Método de Envío',
        message: `Al activar "${method.name}", se copiaran automáticamente las zonas y tarifas preconfiguradas del sistema. Continuar?`,
        confirmText: 'Activar',
        cancelText: 'Cancelar',
        confirmVariant: 'primary'})
      .then((confirmed) => {
        if (confirmed) {
          this.is_enabling.set(true);
          this.shippingService
            .enableShippingMethod(method.id, { name: method.name })
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: (result: any) => {
                const data = result.data || result;
                const copyStats = data._copy_stats;
                let message = 'Método de envío activado correctamente';
                if (
                  copyStats &&
                  (copyStats.zones_copied > 0 || copyStats.rates_copied > 0)
                ) {
                  message = `Método activado con ${copyStats.zones_copied} zonas y ${copyStats.rates_copied} tarifas copiadas`;
                }
                this.toastService.show({
                  variant: 'success',
                  description: message});

                // Reload all data
                this.loadShippingMethods();
                this.loadShippingMethodStats();
                this.loadAvailableShippingMethods();
                this.loadStoreZones();
                this.loadZoneStats();
                this.is_enabling.set(false);

                if (this.available_methods().length === 0) {
                  this.closeMethodsModal();
                }
              },
              error: (error: any) => {
                this.toastService.show({
                  variant: 'error',
                  description:
                    'Error al activar método de envío: ' + error.message});
                this.is_enabling.set(false);
              }});
        }
      });
  }

  toggleMethod(method: StoreShippingMethod): void {
    if (method.is_active) {
      this.shippingService
        .disableShippingMethod(method.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.toastService.show({
              variant: 'success',
              description: 'Método de envío desactivado'});
            this.loadShippingMethods();
            this.loadShippingMethodStats();
            // Desactivar un método apaga también sus tarifas.
            this.loadStoreZones();
          },
          error: (error: any) => {
            this.toastService.show({
              variant: 'error',
              description: 'Error al desactivar método: ' + error.message});
          }});
    } else {
      this.shippingService
        .enableStoreShippingMethod(method.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.toastService.show({
              variant: 'success',
              description: 'Método de envío activado'});
            this.loadShippingMethods();
            this.loadShippingMethodStats();
            this.loadStoreZones();
          },
          error: (error: any) => {
            this.toastService.show({
              variant: 'error',
              description: 'Error al activar método: ' + error.message});
          }});
    }
  }

  confirmDeleteShippingMethod(method: StoreShippingMethod): void {
    this.dialogService
      .confirm({
        title: 'Eliminar Método de Envío',
        message: `Estás seguro de eliminar "${method.name}"? Se eliminaran también todas sus zonas y tarifas.`,
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger'})
      .then((confirmed) => {
        if (confirmed) {
          this.shippingService
            .deleteShippingMethod(method.id)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: () => {
                this.toastService.show({
                  variant: 'success',
                  description: 'Método de envío eliminado correctamente'});
                this.loadShippingMethods();
                this.loadShippingMethodStats();
                this.loadAvailableShippingMethods();
                this.loadStoreZones();
                this.loadZoneStats();
              },
              error: (error: any) => {
                this.toastService.show({
                  variant: 'error',
                  description: 'Error al eliminar método: ' + error.message});
              }});
        }
      });
  }

  // ===== EXPANDABLE CARD =====

  onMethodExpand(methodId: number, expanded: boolean): void {
    if (expanded) {
      this.expanded_method_id.set(methodId);
    } else {
      this.expanded_method_id.set(null);
    }
  }

  getZonesForMethod(methodId: number): ZoneWithRates[] {
    return this.zones_by_method().get(methodId) ?? [];
  }

  getMethodZoneCount(methodId: number): number {
    return new Set(this.getZonesForMethod(methodId).map((zr) => zr.zone.id)).size;
  }

  getMethodRateCount(methodId: number): number {
    return this.getZonesForMethod(methodId).length;
  }

  // ===== RATE OPERATIONS =====

  onEditRate(rate: ShippingRate, methodId: number): void {
    this.rate_wizard_edit_rate.set(rate);
    this.rate_wizard_method_id.set(methodId);
    this.rate_wizard_distance_enabled.set(
      this.isDistanceEnabled(methodId),
    );
    this.show_rate_wizard.set(true);
  }

  confirmDeleteRate(rate: ShippingRate): void {
    this.dialogService
      .confirm({
        title: 'Eliminar Tarifa',
        message:
          'Estás seguro de eliminar esta tarifa? Esta acción no se puede deshacer.',
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger'})
      .then((confirmed) => {
        if (confirmed) {
          this.shippingService
            .deleteRate(rate.id)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: () => {
                this.toastService.show({
                  variant: 'success',
                  description: 'Tarifa eliminada correctamente'});
                this.loadStoreZones();
                this.loadZoneStats();
                this.loadShippingMethodStats();
              },
              error: (error: any) => {
                this.toastService.show({
                  variant: 'error',
                  description: 'Error al eliminar tarifa: ' + error.message});
              }});
        }
      });
  }

  // ===== MODALS =====

  openMethodsModal(): void {
    this.loadAvailableShippingMethods();
    this.show_methods_modal.set(true);
  }

  closeMethodsModal(): void {
    this.show_methods_modal.set(false);
  }

  openRateWizard(methodId: number): void {
    this.rate_wizard_edit_rate.set(null);
    this.rate_wizard_method_id.set(methodId);
    this.rate_wizard_distance_enabled.set(
      this.isDistanceEnabled(methodId),
    );
    this.show_rate_wizard.set(true);
  }

  closeRateWizard(): void {
    this.show_rate_wizard.set(false);
    this.rate_wizard_method_id.set(null);
    this.rate_wizard_edit_rate.set(null);
  }

  onRateSaved(): void {
    this.loadStoreZones();
    this.loadZoneStats();
    this.loadShippingMethodStats();
    this.closeRateWizard();
  }

  /** Una zona creada o editada desde la ventana de tarifa. */
  onZonesChanged(): void {
    this.loadStoreZones();
    this.loadZoneStats();
  }

  // ===== HELPERS =====

  getTypeLabel(type: string): string {
    const label_map: Record<string, string> = {
      custom: 'Personalizado',
      pickup: 'Recogida en tienda',
      own_fleet: 'Flota propia',
      carrier: 'Transportadora',
      third_party_provider: 'Externo'};
    return label_map[type] || type;
  }

  formatDeliveryTime(min_days?: number, max_days?: number): string {
    if (min_days == null && max_days == null) return 'Sin definir';
    if (min_days === max_days) return `${min_days} días`;
    if (!max_days) return `${min_days}+ dias`;
    return `${min_days}-${max_days} días`;
  }

  getMethodIcon(type: string): string {
    const icon_map: Record<string, string> = {
      custom: 'package',
      pickup: 'store',
      own_fleet: 'truck',
      carrier: 'send',
      third_party_provider: 'globe'};
    return icon_map[type] || 'truck';
  }

  getMethodIconBg(type: string): string {
    const bg_map: Record<string, string> = {
      custom: 'var(--dark-paper-soft, #F1F5F9)',
      pickup: 'var(--dark-tint-success, #ECFDF5)',
      own_fleet: 'var(--color-info-50, #EFF6FF)',
      carrier: 'var(--dark-tint-warning, var(--color-orange-50, #FFF7ED))',
      third_party_provider: 'var(--dark-tint-violet, var(--color-violet-50, #F5F3FF))'};
    return bg_map[type] || 'var(--dark-paper-soft, #F1F5F9)';
  }

  getMethodIconColor(type: string): string {
    const color_map: Record<string, string> = {
      custom: '#64748B',
      pickup: '#10B981',
      own_fleet: '#3B82F6',
      carrier: '#F59E0B',
      third_party_provider: '#8B5CF6'};
    return color_map[type] || '#64748B';
  }

  onSearchChange(term: string): void {
    this.search_term.set(term);
  }

  /**
   * Detalle del método por UI (shipping-distance-pricing plan paso 4).
   * El detalle nunca se alcanza adivinando URLs: este botón es el acceso.
   */
  goToMethodDetail(methodId: number): void {
    this.router.navigate(['/admin/settings/shipping', methodId]);
  }

  goToZones(): void {
    this.router.navigate(['/admin/settings/shipping/zonas']);
  }

  /** El wizard solo muestra el editor de tiers si el método cobra por distancia. */
  private isDistanceEnabled(methodId: number): boolean {
    return (
      this.shipping_methods().find((m) => m.id === methodId)
        ?.distance_pricing_enabled ?? false
    );
  }

  private sortAvailableMethods(
    methods: SystemShippingMethod[],
  ): SystemShippingMethod[] {
    return methods.sort((a, b) => {
      if (a.display_order !== b.display_order) {
        return a.display_order - b.display_order;
      }
      return a.name.localeCompare(b.name);
    });
  }
}
