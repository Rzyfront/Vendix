import {Component,
  ChangeDetectionStrategy,
  OnInit,
  inject,
  signal,
  computed,
  viewChild,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { RouterModule, ActivatedRoute, Router } from '@angular/router';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../../../../environments/environment';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import {
  StoreShippingMethod,
  ShippingMethodType,
} from '../../interfaces/shipping-methods.interface';
import { ShippingZoneWithRates } from '../../interfaces/shipping-zones.interface';
import {
  StickyHeaderComponent,
  StickyHeaderActionButton,
  StatsComponent,
  ButtonComponent,
  IconComponent,
  ModalComponent,
  ToggleComponent,
  ToastService,
  DialogService} from '../../../../../../../shared/components/index';
import {
  ShippingOriginComponent,
  methodOrigin,
} from '../../components/shipping-origin/shipping-origin.component';
import { ShippingZonesManagerComponent } from '../../components/shipping-zones-manager/shipping-zones-manager.component';

@Component({
  selector: 'app-method-detail',
  standalone: true,
  imports: [
    RouterModule,
    StickyHeaderComponent,
    StatsComponent,
    ButtonComponent,
    IconComponent,
    ModalComponent,
    ToggleComponent,
    ShippingOriginComponent,
    ShippingZonesManagerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="w-full">
      <!-- Sticky Header -->
      <app-sticky-header
        [title]="method()?.name ?? 'Cargando...'"
        [subtitle]="getSubtitle()"
        icon="truck"
        variant="glass"
        [showBackButton]="true"
        [backRoute]="['/admin/settings/shipping']"
        [badgeText]="method() ? getTypeLabel(method()!.type) : ''"
        badgeColor="blue"
        [actions]="header_actions()"
        (actionClicked)="onHeaderAction($event)"
      />

      <!-- Mini Stats (4 horizontal): app-stats as DIRECT children of the global
           stats-container (it is itself the grid). No inner wrapper: a nested
           div becomes a single 1/4-width grid item and collapses the cards.
           iconBgColor/iconColor take Tailwind classes, not var() strings. -->
      <div
        class="stats-container sticky top-[52px] z-20 bg-background py-3 md:static md:bg-transparent md:py-0 mb-4"
      >
        <app-stats
          title="Zonas"
          [value]="zones_failed() ? '—' : zones_count()"
          iconName="map-pin"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="zones() === null && !zones_failed()"
        />
        <app-stats
          title="Tarifas activas"
          [value]="zones_failed() ? '—' : active_rates_count()"
          iconName="tag"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="zones() === null && !zones_failed()"
        />
        <app-stats
          title="Entrega"
          [value]="getSubtitle()"
          iconName="clock"
          iconBgColor="bg-orange-100"
          iconColor="text-orange-500"
          [loading]="!method()"
        />
        <app-stats
          title="Estado"
          [value]="method()?.is_active ? 'Activo' : 'Apagado'"
          iconName="truck"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="!method()"
        />
      </div>

      @if (method(); as m) {
        <div class="mx-4 mb-4 flex flex-col gap-4 md:mx-0">
          <!-- Punto de salida: se guarda solo, con o sin cobro por distancia. -->
          <section class="rounded-2xl border border-border bg-surface p-4">
            <div class="flex items-center justify-between gap-3">
              <div>
                <h3 class="text-sm font-semibold text-text-primary md:text-base">
                  Punto de salida
                </h3>
                <p class="text-xs text-text-secondary">
                  {{ has_origin() ? 'Guardado' : 'Sin definir. Solo hace falta para cobrar por distancia' }}
                </p>
              </div>
              <app-button
                class="shrink-0"
                size="sm"
                variant="outline"
                (clicked)="editing_origin.set(!editing_origin())"
              >
                {{ editing_origin() ? 'Cerrar' : has_origin() ? 'Cambiar' : 'Definir' }}
              </app-button>
            </div>
            @if (editing_origin()) {
              <div class="mt-4">
                <app-shipping-origin [method]="m" (saved)="onOriginSaved($event)" />
              </div>
            }
          </section>

          <!-- Zonas y tarifas -->
          <section>
            <div class="mb-3 flex items-center justify-between gap-3">
              <h3 class="text-sm font-semibold text-text-primary md:text-base">
                Zonas y tarifas
              </h3>
              <app-button size="sm" variant="outline" (clicked)="goToZones()">
                <app-icon slot="icon" name="map-pin" [size]="16" />
                Gestionar zonas
              </app-button>
            </div>
            <app-shipping-zones-manager
              [method_id]="m.id"
              [methods]="method_as_list()"
              (loaded)="zones.set($event)"
            />
          </section>

          <!-- Reglas de cobro -->
          <section class="rounded-2xl border border-border bg-surface p-4">
            <div class="flex items-center justify-between gap-3">
              <div>
                <h3 class="text-sm font-semibold text-text-primary md:text-base">
                  Cobro por distancia
                </h3>
                <p class="text-xs text-text-secondary">
                  Cobra por los km desde el punto de salida. Sin escala de km, rige
                  el precio de la tarifa.
                </p>
              </div>
              <app-toggle
                [checked]="distance_enabled()"
                ariaLabel="Cobro por distancia"
                (toggled)="onDistanceToggle($event)"
              />
            </div>
            @if (distance_dirty()) {
              <div class="mt-3 flex justify-end">
                <app-button
                  size="sm"
                  [loading]="saving_distance()"
                  (clicked)="saveDistanceConfig()"
                >
                  Guardar
                </app-button>
              </div>
            }
          </section>
        </div>
      }

      <!--
        Plan Despacho Economía — FASE 2 paso 10.
        Panel "Comportamiento por defecto" del método de envío.
        Configura la política tipada (recaudo, costo, ejecutor por defecto).
      -->
      <div class="mx-4 md:mx-0 mb-4">
        <div class="bg-surface rounded-xl border border-border p-4">
          <div class="flex items-center justify-between mb-3">
            <div class="flex items-center gap-2">
              <app-icon name="sliders-horizontal" [size]="18" class="text-text-secondary" />
              <h3 class="text-sm md:text-base font-semibold text-text-primary">
                Recaudo y costo del transportador
              </h3>
            </div>
            <app-button
              size="sm"
              variant="primary"
              (clicked)="saveMethodPolicy()"
              [disabled]="!policy_dirty() || saving_policy()"
              [loading]="saving_policy()"
            >
              Guardar
            </app-button>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <!-- Recaudo en ruta -->
            <div class="md:col-span-2 flex items-center justify-between rounded-lg border border-border p-3">
              <div>
                <p class="text-sm font-medium text-text-primary">Recauda en ruta</p>
                <p class="text-xs text-text-secondary">
                  El transportador cobra al cliente al momento de la entrega.
                </p>
              </div>
              <label class="relative inline-flex items-center cursor-pointer">
                <input
                  type="checkbox"
                  class="sr-only peer"
                  [checked]="policy_collects_payment()"
                  (change)="policy_collects_payment.set(!policy_collects_payment()); markPolicyDirty()"
                />
                <div class="w-11 h-6 bg-gray-200 peer-checked:bg-primary rounded-full transition"></div>
                <div class="vx-track vx-track--knob absolute left-1 top-1 w-4 h-4 bg-white rounded-full transition-transform peer-checked:translate-x-5"></div>
              </label>
            </div>

            <!-- Timing de pago -->
            @if (policy_collects_payment()) {
              <div>
                <label class="block text-xs font-medium text-text-secondary mb-1">
                  Cuándo se paga el envío
                </label>
                <select
                  class="w-full px-3 py-2 min-h-[40px] rounded-lg border border-border bg-surface text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                  [value]="policy_payment_timing() ?? 'on_delivery'"
                  (change)="policy_payment_timing.set($any($event.target).value); markPolicyDirty()"
                >
                  <option value="on_delivery">Contra entrega (COD)</option>
                  <option value="prepaid">Prepagado</option>
                </select>
              </div>
            }

            <!-- Tipo de costo del transportador -->
            <div>
              <label class="block text-xs font-medium text-text-secondary mb-1">
                Costo del transportador
              </label>
              <select
                class="w-full px-3 py-2 min-h-[40px] rounded-lg border border-border bg-surface text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                [value]="policy_generates_cost()"
                (change)="policy_generates_cost.set($any($event.target).value); markPolicyDirty()"
              >
                <option value="none">No genera costo (interno)</option>
                <option value="per_delivery">Por entrega</option>
                <option value="per_route">Por ruta cerrada</option>
              </select>
            </div>

            <!-- Ejecutor por defecto: solo si genera costo -->
            @if (policy_generates_cost() !== 'none') {
              @if (is_own_fleet()) {
                <div>
                  <label class="block text-xs font-medium text-text-secondary mb-1">
                    Vehículo por defecto
                  </label>
                  <select
                    class="w-full px-3 py-2 min-h-[40px] rounded-lg border border-border bg-surface text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                    [value]="policy_default_vehicle_id() ?? ''"
                    (change)="policy_default_vehicle_id.set(+$any($event.target).value || null); markPolicyDirty()"
                  >
                    <option value="">— Selecciona —</option>
                    @for (v of available_vehicles(); track v.id) {
                      <option [value]="v.id">{{ v.plate }}</option>
                    }
                  </select>
                </div>
                <div>
                  <label class="block text-xs font-medium text-text-secondary mb-1">
                    Conductor por defecto
                  </label>
                  <select
                    class="w-full px-3 py-2 min-h-[40px] rounded-lg border border-border bg-surface text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                    [value]="policy_default_driver_user_id() ?? ''"
                    (change)="policy_default_driver_user_id.set(+$any($event.target).value || null); markPolicyDirty()"
                  >
                    <option value="">— Opcional —</option>
                    @for (d of available_drivers(); track d.id) {
                      <option [value]="d.id">{{ d.first_name }} {{ d.last_name }}</option>
                    }
                  </select>
                </div>
              } @else if (is_carrier()) {
                <div class="md:col-span-2">
                  <label class="block text-xs font-medium text-text-secondary mb-1">
                    Transportista (proveedor carrier) por defecto
                  </label>
                  <select
                    class="w-full px-3 py-2 min-h-[40px] rounded-lg border border-border bg-surface text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                    [value]="policy_default_carrier_supplier_id() ?? ''"
                    (change)="policy_default_carrier_supplier_id.set(+$any($event.target).value || null); markPolicyDirty()"
                  >
                    <option value="">— Selecciona —</option>
                    @for (s of available_carriers(); track s.id) {
                      <option [value]="s.id">{{ s.name }}</option>
                    }
                  </select>
                </div>
              }
            }
          </div>
        </div>
      </div>

      <!-- Dispatch route shortcut (only own_fleet / custom methods) -->
      @if (supports_dispatch_routes()) {
        <div class="mx-4 md:mx-0 mb-4">
          <div
            class="flex flex-col md:flex-row md:items-center justify-between gap-3 rounded-xl border border-border bg-surface p-4"
          >
            <div class="flex items-start gap-3">
              <div
                class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary-50"
              >
                <app-icon name="truck" [size]="20" class="text-primary-600" />
              </div>
              <div>
                <h3 class="text-sm md:text-base font-semibold text-text-primary">
                  Despacho con flota propia
                </h3>
                <p class="text-xs md:text-sm text-text-secondary">
                  Crea una ruta (DSD) para agrupar remisiones y
                  recaudar en ruta con este método.
                </p>
              </div>
            </div>
            <app-button
              size="sm"
              variant="primary"
              (clicked)="goToCreateRoute()"
            >
              <app-icon slot="icon" name="clipboard-list" [size]="16" />
              Crear ruta
            </app-button>
          </div>
        </div>
      }

      <!-- Activar la distancia sin punto de salida lo pide aquí mismo. -->
      @if (asking_origin() && method(); as m) {
        <app-modal
          [isOpen]="true"
          title="¿Desde dónde salen los envíos?"
          size="md"
          (closed)="cancelOriginRequest()"
        >
          <app-shipping-origin
            [method]="m"
            [activate_distance]="true"
            (saved)="onOriginSaved($event)"
          />
        </app-modal>
      }
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .no-scrollbar {
        scrollbar-width: none;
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
    `,
  ]})
export class MethodDetailComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private shippingService = inject(ShippingMethodsService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private http = inject(HttpClient);
// ─── State ───
  method = signal<StoreShippingMethod | null>(null);
  private readonly zones_manager = viewChild(ShippingZonesManagerComponent);
  /** `null` mientras `app-shipping-zones-manager` las lee. */
  zones = signal<ShippingZoneWithRates[] | null>(null);
  /** La lista de zonas toma de aquí si el método cobra por distancia. */
  method_as_list = computed(() => {
    const m = this.method();
    return m ? [m] : [];
  });

  // Plan Despacho Economía — FASE 2 paso 10.
  // Estado de la política tipada del método (signals para reactividad sin zona).
  policy_collects_payment = signal<boolean>(false);
  policy_payment_timing = signal<'prepaid' | 'on_delivery' | null>('on_delivery');
  policy_generates_cost = signal<'none' | 'per_delivery' | 'per_route'>('none');
  policy_default_vehicle_id = signal<number | null>(null);
  policy_default_driver_user_id = signal<number | null>(null);
  policy_default_carrier_supplier_id = signal<number | null>(null);
  saving_policy = signal<boolean>(false);
  policy_dirty = signal<boolean>(false);

  // Catálogos para los selectores de ejecutor por defecto.
  available_vehicles = signal<Array<{ id: number; plate: string }>>([]);
  available_drivers = signal<Array<{ id: number; first_name: string; last_name: string }>>([]);
  available_carriers = signal<Array<{ id: number; name: string }>>([]);

  // Cobro por distancia (shipping-distance-pricing plan paso 4).
  distance_enabled = signal<boolean>(false);
  saving_distance = signal<boolean>(false);
  distance_dirty = signal<boolean>(false);
  has_origin = computed(() => methodOrigin(this.method()) !== null);
  editing_origin = signal<boolean>(false);
  /** Se pidió activar la distancia y falta el punto de salida. */
  asking_origin = signal<boolean>(false);

  /** Tipo de método: helpers para gating del ejecutor por defecto. */
  is_own_fleet = computed(() => this.method()?.type === ShippingMethodType.OWN_FLEET);
  is_carrier = computed(
    () =>
      this.method()?.type === ShippingMethodType.CARRIER ||
      this.method()?.type === ShippingMethodType.THIRD_PARTY_PROVIDER,
  );

  // ─── Computed ───
  private readonly method_rates = computed(() =>
    (this.zones() ?? []).flatMap((zone) =>
      zone.shipping_rates.filter((r) => r.shipping_method_id === this.method()?.id),
    ),
  );
  /** Si nunca cargaron, los indicadores no se quedan esperando. */
  zones_failed = computed(
    () => this.zones() === null && (this.zones_manager()?.load_failed() ?? false),
  );
  zones_count = computed(
    () => new Set(this.method_rates().map((r) => r.shipping_zone_id)).size,
  );
  active_rates_count = computed(
    () => this.method_rates().filter((r) => r.is_active).length,
  );

  // Shortcut: own_fleet / custom methods are dispatched via route planillas (DSD)
  supports_dispatch_routes = computed<boolean>(() => {
    const t = this.method()?.type;
    return t === ShippingMethodType.OWN_FLEET || t === ShippingMethodType.CUSTOM;
  });

  header_actions = computed<StickyHeaderActionButton[]>(() => {
    const m = this.method();
    if (!m) return [];
    // Sin acción "Configurar": la config vive inline (política + distancia) y
    // el botón anterior estaba muerto (onHeaderAction nunca lo atendía).
    const actions: StickyHeaderActionButton[] = [
      {
        id: 'toggle',
        label: m.is_active ? 'Desactivar' : 'Activar',
        variant: (m.is_active ? 'outline-danger' : 'primary') as any,
        icon: m.is_active ? 'pause' : 'play'},
    ];
    if (this.supports_dispatch_routes()) {
      actions.unshift({
        id: 'create_route',
        label: 'Crear ruta',
        variant: 'primary' as const,
        icon: 'clipboard-list'});
    }
    return actions;
  });

  // ─── Lifecycle ───

  ngOnInit(): void {
    this.route.params.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const methodId = Number(params['methodId']);
      if (methodId) {
        this.loadMethodData(methodId);
      }
    });
  }
// ─── Data Loading ───

  loadMethodData(methodId: number): void {
    // Plan Despacho Economía — FASE 2 paso 10: inicializa la política desde
    // el método cargado (single source of truth).
    this.shippingService
      .getShippingMethod(methodId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (method) => {
          this.method.set(method);
          this.distance_enabled.set(method.distance_pricing_enabled ?? false);
          this.distance_dirty.set(false);
          this.policy_collects_payment.set(method.collects_payment ?? false);
          this.policy_payment_timing.set(method.payment_timing ?? 'on_delivery');
          this.policy_generates_cost.set(method.generates_transport_cost ?? 'none');
          this.policy_default_vehicle_id.set(method.default_vehicle_id ?? null);
          this.policy_default_driver_user_id.set(method.default_driver_user_id ?? null);
          this.policy_default_carrier_supplier_id.set(
            method.default_carrier_supplier_id ?? null,
          );
          this.policy_dirty.set(false);
          // Cargar catálogos según el tipo del método (lazy).
          this.loadExecutorCatalogs();
        },
        error: () => {
          this.toastService.show({
            variant: 'error',
            description: 'Error al cargar el método'});
          this.router.navigate(['/admin/settings/shipping']);
        }});
  }

  /**
   * Plan Despacho Economía — FASE 2 paso 10.
   * Carga vehículos/conductores/transportistas para los selectores del
   * ejecutor por defecto. Se invoca lazy al cargar el método.
   */
  loadExecutorCatalogs(): void {
    // Vehículos y conductores (catálogos de la tienda actual).
    this.http
      .get<any>(`${environment.apiUrl}/store/vehicles?limit=200`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const data = res?.data ?? res;
          if (Array.isArray(data)) {
            this.available_vehicles.set(
              data.map((v: any) => ({ id: v.id, plate: v.plate })),
            );
            // Deriva drivers desde cada vehicle.primary_driver cuando exista.
            const driverMap = new Map<number, { id: number; first_name: string; last_name: string }>();
            data.forEach((v: any) => {
              const d = v.primary_driver;
              if (d && !driverMap.has(d.id)) {
                driverMap.set(d.id, {
                  id: d.id,
                  first_name: d.first_name ?? '',
                  last_name: d.last_name ?? '',
                });
              }
            });
            this.available_drivers.set([...driverMap.values()]);
          }
        },
        error: () => undefined,
      });

    // Transportistas (supplier_category='carrier') — store-scoped.
    this.http
      .get<any>(
        `${environment.apiUrl}/store/inventory/suppliers?supplier_category=carrier&limit=200`,
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const data = res?.data ?? res;
          if (Array.isArray(data)) {
            this.available_carriers.set(
              data.map((s: any) => ({ id: s.id, name: s.name })),
            );
          }
        },
        error: () => undefined,
      });
  }

  /**
   * Marca la política como dirty (mostrando el botón Guardar). Llamado por
   * cualquier cambio en las signals de la sección "Comportamiento por defecto".
   */
  markPolicyDirty(): void {
    this.policy_dirty.set(true);
  }

  /**
   * PATCH /store/shipping-methods/:id con la política actual. Backend valida
   * reglas cruzadas (tipo de método ↔ ejecutor por defecto).
   */
  saveMethodPolicy(): void {
    const method = this.method();
    if (!method) return;
    this.saving_policy.set(true);
    this.shippingService
      .updateStoreShippingMethod(method.id, {
        collects_payment: this.policy_collects_payment(),
        payment_timing: this.policy_payment_timing() ?? 'on_delivery',
        generates_transport_cost: this.policy_generates_cost(),
        default_vehicle_id: this.policy_default_vehicle_id() ?? undefined,
        default_driver_user_id: this.policy_default_driver_user_id() ?? undefined,
        default_carrier_supplier_id:
          this.policy_default_carrier_supplier_id() ?? undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (m) => {
          this.method.set(m);
          this.policy_dirty.set(false);
          this.saving_policy.set(false);
          this.toastService.show({
            variant: 'success',
            description: 'Política de despacho guardada',
          });
        },
        error: () => {
          this.saving_policy.set(false);
          this.toastService.show({
            variant: 'error',
            description: 'No se pudo guardar la política',
          });
        },
      });
  }

  // ─── Cobro por distancia ───

  /**
   * Sin punto de salida se pide ahí mismo y se sigue: el interruptor nunca
   * queda bloqueado. `distance_enabled` refleja el clic para poder devolverlo
   * si se cierra la ventana.
   */
  onDistanceToggle(next: boolean): void {
    this.distance_enabled.set(next);
    if (next && !methodOrigin(this.method())) {
      this.asking_origin.set(true);
      return;
    }
    this.distance_dirty.set(next !== (this.method()?.distance_pricing_enabled ?? false));
  }

  cancelOriginRequest(): void {
    if (!this.asking_origin()) return;
    this.asking_origin.set(false);
    this.distance_enabled.set(this.method()?.distance_pricing_enabled ?? false);
  }

  /** El origen ya quedó guardado; un cambio de distancia sin guardar se respeta. */
  onOriginSaved(method: StoreShippingMethod): void {
    this.method.set(method);
    this.editing_origin.set(false);
    if (this.asking_origin()) {
      this.asking_origin.set(false);
      this.distance_enabled.set(method.distance_pricing_enabled ?? false);
      this.distance_dirty.set(false);
    }
  }

  saveDistanceConfig(): void {
    const method = this.method();
    if (!method) return;
    this.saving_distance.set(true);
    this.shippingService
      .updateStoreShippingMethod(method.id, {
        distance_pricing_enabled: this.distance_enabled(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (m) => {
          this.method.set(m);
          this.distance_dirty.set(false);
          this.saving_distance.set(false);
          this.toastService.show({
            variant: 'success',
            description: m.distance_pricing_enabled
              ? 'Cobro por distancia activado'
              : 'Cobro por distancia desactivado',
          });
        },
        error: () => {
          this.saving_distance.set(false);
          this.toastService.show({
            variant: 'error',
            description: 'No se pudo guardar el cobro por distancia',
          });
        },
      });
  }

  // ─── Header Actions ───

  onHeaderAction(actionId: string): void {
    if (actionId === 'toggle') {
      this.toggleMethod();
    } else if (actionId === 'create_route') {
      this.goToCreateRoute();
    }
  }

  /**
   * Shortcut método → planilla. Navega al módulo de planillas de ruta con el
   * método preasignado vía queryParams; el wizard abre en modo creación y
   * precarga el contexto del método (ver planillas-rutas.component / wizard).
   * El módulo de planillas sigue siendo configurable de forma independiente.
   */
  goToCreateRoute(): void {
    const m = this.method();
    if (!m) return;
    this.router.navigate(['/admin/orders/rutas'], {
      queryParams: { shipping_method_id: m.id, prefill: 1 },
    });
  }

  async toggleMethod(): Promise<void> {
    const m = this.method();
    if (!m) return;

    const action = m.is_active ? 'desactivar' : 'activar';
    const confirmed = await this.dialogService.confirm({
      title: `${m.is_active ? 'Desactivar' : 'Activar'} método`,
      message: `¿Estás seguro de ${action} el método "${m.name}"?${m.is_active ? ' Sus tarifas también se apagan.' : ''}`,
      confirmText: m.is_active ? 'Desactivar' : 'Activar',
      confirmVariant: m.is_active ? 'danger' : 'primary'});

    if (!confirmed) return;

    const request$ = m.is_active
      ? this.shippingService.disableShippingMethod(m.id)
      : this.shippingService.enableStoreShippingMethod(m.id);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (updated) => {
        this.method.set(updated);
        // Desactivar apaga también las tarifas del método: se releen.
        this.zones_manager()?.load();
        this.toastService.show({
          variant: 'success',
          description: `Método ${m.is_active ? 'desactivado' : 'activado'} correctamente`});
      },
      error: () => {
        this.toastService.show({
          variant: 'error',
          description: `Error al ${action} el método`});
      }});
  }

  goToZones(): void {
    this.router.navigate(['/admin/settings/shipping/zonas'], {
      queryParams: { metodo: this.method()?.id },
    });
  }

  // ─── Helpers ───

  getSubtitle(): string {
    const m = this.method();
    if (!m) return '';
    return this.formatDeliveryTime(m.min_days, m.max_days);
  }

  getTypeLabel(type: string): string {
    return this.shippingService.getShippingMethodTypeLabel(type);
  }

  formatDeliveryTime(min?: number | null, max?: number | null): string {
    if (!min && !max) return 'Sin estimación';
    if (min && max) return `${min}-${max} días hábiles`;
    if (min) return `${min}+ días hábiles`;
    return `Hasta ${max} días hábiles`;
  }
}
