import {
  Component,
  ChangeDetectionStrategy,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Subscription, catchError, map, of, startWith } from 'rxjs';

import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  SelectorComponent,
  StepsLineComponent,
  StepsLineItem,
  ToastService,
} from '../../../../../../shared/components';
import { StoreUserSelectComponent } from '../../../../../../shared/components/store-user-select/store-user-select.component';
import { StoreUserMultiSelectComponent } from '../../../../../../shared/components/store-user-multi-select/store-user-multi-select.component';
import { SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';

import { Address, Order, OrderItem } from '../../interfaces/order.interface';
import { dispatchLineValue, dispatchPriceRatio } from '../../utils/dispatch-line-value.util';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';
import { DispatchNotesService } from '../../../dispatch-notes/services/dispatch-notes.service';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import {
  CreateDispatchFromOrderDto,
  CreateDispatchFromOrderItemDto,
  CreateDispatchFromOrderNewRouteDto,
  CreateDispatchFromOrderRouteAssignmentDto,
  DispatchNote,
} from '../../../dispatch-notes/interfaces/dispatch-note.interface';
import { PlanillasRutasService } from '../../../planillas-rutas/services/planillas-rutas.service';
import { FleetService } from '../../../fleet/services/fleet.service';
import { LocationsService } from '../../../inventory/services/locations.service';
import { Vehicle, CreateVehicleDto } from '../../../fleet/interfaces/vehicle.interface';
import { VehicleFormModalComponent } from '../../../fleet/components/vehicle-form-modal/vehicle-form-modal.component';
import { extractApiError } from '../../../../../../shared/utils/http-error.util';

/** Per-item editable row state for step 1. */
interface DispatchItemRow {
  order_item_id: number;
  product_name: string;
  /** Lo pedido menos lo que ya salió en otras remisiones. */
  pending_quantity: number;
  unit_price: number;
  /** Unidades de precio por unidad despachada (`dispatchPriceRatio`). */
  price_ratio: number;
  /** "kg" cuando el precio no es el de la unidad despachada. */
  price_unit: string | null;
  // F-004 (C.8, blocker) — este campo existía pero nunca se leía (ni en el
  // template ni en `totalToDispatch()`, que recalcula `qty × unit_price` por
  // su cuenta): se eliminó en vez de "arreglarlo", porque su valor
  // (`final_total_price ?? total_price`) mezclaba BRUTO con NETO en la misma
  // fila (`final_unit_price ?? unit_price` de arriba SÍ es bruto) sin que
  // nada consumiera esa inconsistencia — dejarlo habría sido una trampa para
  // el próximo lector que asumiera que sí se usa.
}

type RouteMode = 'none' | 'existing' | 'new';

/**
 * Shape of one entry in `details.items[]` of DISPATCH_NOTE_INSUFFICIENT_STOCK
 * (QUI-557). `reason` es lo que decide qué acción se le pide al operador.
 */
interface StockBlockerDetail {
  product_id: number;
  product_variant_id: number | null;
  product_name: string | null;
  location_id: number | null;
  location_name: string | null;
  requested: number;
  on_hand: number;
  reserved_for_this_order: number;
  reserved_by_others: number;
  available: number;
  reason:
    | 'no_stock'
    | 'reserved_by_others'
    | 'variant_required'
    | 'location_unresolved';
}

/**
 * "Generar Remisión" wizard launched from the order details page.
 *
 * 3 steps (Items → Datos + estado → Ruta) collected into a SINGLE call to
 * `DispatchNotesService.createFromOrder` mirroring the backend
 * `POST /store/dispatch-notes/from-order/:order_id` contract. On backend
 * failure the modal keeps the user's data and surfaces a mapped DSP_* message.
 *
 * Fully zoneless: signal inputs/outputs only, no legacy change-detection APIs.
 * Reactive forms drive the CVA selectors (driver / assistants / vehicle).
 */
@Component({
  selector: 'app-generate-dispatch-wizard',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    SelectorComponent,
    StoreUserSelectComponent,
    StoreUserMultiSelectComponent,
    StepsLineComponent,
    CurrencyPipe,
    VehicleFormModalComponent,
  ],
  templateUrl: './generate-dispatch-wizard.component.html',
})
export class GenerateDispatchWizardComponent {
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);
  private readonly dispatchNotesService = inject(DispatchNotesService);
  private readonly planillasService = inject(PlanillasRutasService);
  private readonly fleetService = inject(FleetService);
  private readonly locationsService = inject(LocationsService);
  private readonly toast = inject(ToastService);
  private readonly dispatchTicketPrint = inject(DispatchTicketPrintService);
  private destroyed = false;

  // ── Inputs / Outputs ──────────────────────────────────────────────────
  readonly isOpen = input<boolean>(false);
  readonly order = input<Order | null>(null);

  /** Emitted once the dispatch note is created; payload = new dispatch note id. */
  readonly generated = output<Pick<DispatchNote, 'id' | 'status'>>();
  readonly closed = output<void>();

  /**
   * Emitted when the order has no shipping address and the user taps the CTA
   * to capture one. The parent (order-details) owns the capture flow
   * (`promptAddShippingAddress` + `app-shipping-address-modal`); the wizard
   * only signals intent so we don't duplicate the modal here.
   */
  readonly requestAddress = output<void>();

  // ── Shipping address (Bug 2: dirección de entrega obligatoria) ─────────
  /**
   * Shipping address resolved from the order's populated relation
   * (`addresses_orders_shipping_address_idToaddresses`). The backend rejects
   * `createFromOrder` with `DISPATCH_NOTE_NO_SHIPPING_ADDRESS` when this is
   * absent, so the wizard surfaces it and gates the submit button.
   */
  readonly shippingAddress = computed<Address | null>(() => {
    const order = this.order();
    const relation = order?.addresses_orders_shipping_address_idToaddresses;
    if (relation?.address_line1?.trim()) return relation;
    // Hotfix remision-direccion-pos: las ventas POS a domicilio guardan la
    // dirección elegida como `shipping_address_snapshot`. El backend ya la
    // acepta para la remisión (`buildCustomerAddressSnapshot`), así que el
    // wizard no debe bloquear cuando solo existe la snapshot.
    const snap = order?.shipping_address_snapshot;
    if (snap && typeof snap === 'object' && !Array.isArray(snap)) {
      const s = snap as Record<string, unknown>;
      const line1 = typeof s['address_line1'] === 'string' ? s['address_line1'] : '';
      if (line1.trim()) {
        const str = (k: string): string =>
          typeof s[k] === 'string' ? (s[k] as string) : '';
        return {
          id: 0,
          address_line1: line1,
          address_line2: str('address_line2') || undefined,
          city: str('city'),
          state_province: str('state_province'),
          postal_code: str('postal_code'),
          country_code: str('country_code'),
        };
      }
    }
    return relation ?? null;
  });

  /** True when the order carries a usable delivery address. */
  readonly hasShippingAddress = computed<boolean>(() => {
    // Recogida en tienda: el backend no exige dirección para la remisión.
    if (this.order()?.delivery_type === 'pickup') return true;
    const addr = this.shippingAddress();
    return !!addr && !!addr.address_line1?.trim();
  });

  /** One-line formatted address: `address_line1, city, state_province`. */
  readonly shippingAddressLabel = computed<string>(() => {
    const addr = this.shippingAddress();
    if (!addr) return '';
    return [addr.address_line1, addr.city, addr.state_province]
      .map((p) => p?.trim())
      .filter(Boolean)
      .join(', ');
  });

  // ── Wizard navigation ─────────────────────────────────────────────────
  readonly step = signal<1 | 2 | 3>(1);
  readonly submitting = signal<boolean>(false);

  /** Steps for the shared app-steps-line indicator (replaces the header pills). */
  readonly stepperItems: StepsLineItem[] = [
    { label: 'Items' },
    { label: 'Datos' },
    { label: 'Ruta' },
  ];

  // ── Step 1: item rows ─────────────────────────────────────────────────
  readonly itemRows = signal<DispatchItemRow[]>([]);
  /** Leyendo lo ya remitido: todavía no se sabe qué queda pendiente. */
  readonly loadingItems = signal<boolean>(false);
  /** Editable dispatched quantity per order_item_id. */
  readonly quantities = signal<Record<number, number>>({});

  readonly totalToDispatch = computed(() => {
    const qty = this.quantities();
    return this.itemRows().reduce(
      (sum, row) =>
        sum + dispatchLineValue(row.unit_price, qty[row.order_item_id] ?? 0, row.price_ratio),
      0,
    );
  });

  readonly hasDispatchableItems = computed(() => {
    const qty = this.quantities();
    return this.itemRows().some((row) => (qty[row.order_item_id] ?? 0) > 0);
  });

  // ── Step 2: dispatch data ─────────────────────────────────────────────
  readonly dataForm = this.fb.group({
    dispatch_location_id: this.fb.control<number | null>(null),
    // Default the delivery date to TODAY (local timezone) so the wizard opens
    // with a sensible, editable value. Use toLocalDateString() — never
    // toISOString() — to avoid the UTC off-by-one bug (see vendix-date-timezone).
    agreed_delivery_date: this.fb.control<string>(toLocalDateString()),
    notes: this.fb.control<string>(''),
    target_status: this.fb.control<'draft' | 'confirmed'>('draft', {
      nonNullable: true,
    }),
  });

  readonly locationOptions = signal<SelectorOption[]>([]);

  /**
   * Id of the warehouse the wizard pre-selects as the dispatch origin
   * (Bug 1). The order object does not carry the active POS reservation's
   * location, so we fall back to the store's default warehouse (the one that
   * `is_default`), which is the same fallback the backend uses after the
   * active reservation. Drives the "Bodega del POS" hint in the UI.
   */
  readonly posLocationId = signal<number | null>(null);

  /**
   * Signal mirror of the dispatch_location_id form control so the template
   * can reactively decide whether to show the "Bodega del POS" hint without
   * reading the plain form value in a non-reactive context (zoneless rule).
   */
  readonly selectedLocationId = toSignal(
    this.dataForm.controls.dispatch_location_id.valueChanges.pipe(
      startWith(this.dataForm.controls.dispatch_location_id.value),
    ),
    { initialValue: this.dataForm.controls.dispatch_location_id.value },
  );

  /** True when the pre-selected POS/default warehouse is the current choice. */
  readonly isPosLocationSelected = computed<boolean>(() => {
    const posId = this.posLocationId();
    return posId != null && this.selectedLocationId() === posId;
  });

  // ── Step 3: route assignment ──────────────────────────────────────────
  readonly routeMode = signal<RouteMode>('none');

  /** Contextual guidance describing what the selected route mode does. */
  readonly routeModeHint = computed<string>(() => {
    switch (this.routeMode()) {
      case 'existing':
        return 'Asigna esta remisión a una ruta ya creada (en borrador o despachada).';
      case 'new':
        return 'Crea una nueva ruta (conductor, vehículo y fecha) y asígnale esta remisión.';
      default:
        return 'La remisión se genera sin asignarla a ninguna ruta de despacho. Al confirmarla, la orden queda enviada. Podrás asignarla a una ruta más adelante.';
    }
  });

  readonly routeForm = this.fb.group({
    // existing
    route_id: this.fb.control<number | null>(null),
    // new
    driver_user_id: this.fb.control<number | null>(null),
    assistant_ids: this.fb.control<number[]>([], { nonNullable: true }),
    vehicle_id: this.fb.control<number | null>(null),
    planned_date: this.fb.control<string>(''),
    route_code: this.fb.control<string>(''),
    currency: this.fb.control<string>('COP', { nonNullable: true }),
    notes: this.fb.control<string>(''),
  });

  readonly routeOptions = signal<SelectorOption[]>([]);
  readonly vehicleOptions = signal<SelectorOption[]>([]);

  /** Driver id used to exclude the driver from the assistants multi-select. */
  readonly driverId = computed(() => this.routeForm.controls.driver_user_id.value);
  readonly driverExcludeIds = computed<number[]>(() => {
    const id = this.driverId();
    return id != null ? [id] : [];
  });

  // ── Inline vehicle creation ───────────────────────────────────────────
  readonly showVehicleModal = signal<boolean>(false);
  readonly savingVehicle = signal<boolean>(false);

  /** Orden ya cargada en el asistente; `undefined` con la ventana cerrada. */
  private loadedOrderId: number | null | undefined;

  /** Unidades ya remitidas por línea; `null` hasta la primera lectura. */
  private sentUnits: Map<number, number> | null = null;
  private pendingRead?: Subscription;

  constructor() {
    this.destroyRef.onDestroy(() => (this.destroyed = true));
    // Reset + hydrate when the wizard opens or the order changes. A live re-read
    // of the same order keeps the step and form, but its lines and quantities
    // follow the order so nothing extra is dispatched (QUI-1368).
    effect(() => {
      // Cambia también cuando cambian las líneas de la orden.
      const orderId = this.order()?.id ?? null;
      const open = this.isOpen();
      untracked(() => {
        if (!open) {
          this.loadedOrderId = undefined;
          this.pendingRead?.unsubscribe();
          return;
        }
        if (this.loadedOrderId !== orderId) {
          this.loadedOrderId = orderId;
          this.sentUnits = null;
          this.resetWizard();
          this.hydrateItems([]);
          this.loadLocations();
        }
        this.readPendingItems(orderId);
      });
    });
  }

  /**
   * QUI-1460 — propone lo que falta por remitir, no el total de la orden. Si no
   * se pudo leer, usa lo último que supo: el servidor rechaza lo que sobre.
   */
  private readPendingItems(orderId: number | null): void {
    this.pendingRead?.unsubscribe();
    this.loadingItems.set(orderId !== null && this.sentUnits === null);
    if (orderId === null) return;
    this.pendingRead = this.dispatchNotesService
      .getByOrder(orderId)
      .pipe(
        map((notes) => this.sumSentUnits(notes)),
        catchError(() => of(this.sentUnits ?? new Map<number, number>())),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((sent) => {
        const first = this.sentUnits === null;
        this.sentUnits = sent;
        const rows = this.buildItemRows(sent);
        if (first) this.hydrateItems(rows);
        else this.syncItems(rows);
        this.loadingItems.set(false);
      });
  }

  private sumSentUnits(notes: DispatchNote[]): Map<number, number> {
    const sent = new Map<number, number>();
    for (const line of notes.flatMap((note) => note.dispatch_note_items ?? [])) {
      const id = line.sales_order_item_id;
      if (id == null) continue;
      sent.set(
        id,
        (sent.get(id) ?? 0) + Number(line.dispatched_quantity) - (line.returned_quantity ?? 0),
      );
    }
    return sent;
  }

  // ── Lifecycle helpers ─────────────────────────────────────────────────
  private resetWizard(): void {
    this.step.set(1);
    this.submitting.set(false);
    this.routeMode.set('none');
    this.posLocationId.set(null);
    this.dataForm.reset({
      dispatch_location_id: null,
      // Re-seed the delivery date to TODAY (local) on every open/reset.
      agreed_delivery_date: toLocalDateString(),
      notes: '',
      target_status: 'draft',
    });
    this.routeForm.reset({
      route_id: null,
      driver_user_id: null,
      assistant_ids: [],
      vehicle_id: null,
      planned_date: '',
      route_code: '',
      currency: 'COP',
      notes: '',
    });
  }

  private buildItemRows(sent: ReadonlyMap<number, number>): DispatchItemRow[] {
    return (this.order()?.order_items ?? [])
      // Una línea cancelada conserva su cantidad: se excluye por `cancelled_at`.
      // Un ítem libre no tiene producto y no cabe en una remisión.
      .filter(
        (it: OrderItem) =>
          !it.cancelled_at && it.product_id !== null && Number(it.quantity) > 0,
      )
      .map((it: OrderItem) => {
        const ratio = dispatchPriceRatio(it);
        return {
          order_item_id: it.id,
          product_name: it.product_name,
          // Lo reembolsado ya no se debe: la misma cuenta del servidor.
          pending_quantity:
            Number(it.quantity) - Number(it.refunded_qty ?? 0) - (sent.get(it.id) ?? 0),
          // Contexto de venta: el wizard muestra el valor de la mercancía al
          // precio del cliente (display-only; el DTO solo envía ids+cantidades).
          unit_price: Number(it.final_unit_price ?? it.unit_price) || 0,
          price_ratio: ratio,
          price_unit: ratio === 1 ? null : it.price_unit_code_snapshot || null,
        };
      })
      .filter((row) => row.pending_quantity > 0);
  }

  private hydrateItems(rows: DispatchItemRow[]): void {
    this.itemRows.set(rows);
    // Default each line to its full pending quantity.
    const qty: Record<number, number> = {};
    for (const row of rows) qty[row.order_item_id] = row.pending_quantity;
    this.quantities.set(qty);
  }

  /**
   * Pone las líneas al día sin perder lo escrito: una cantidad parcial solo baja
   * si supera el nuevo máximo; una línea completa sigue completa.
   */
  private syncItems(rows: DispatchItemRow[]): void {
    const typed = this.quantities();
    const previousMax = new Map(
      this.itemRows().map((row) => [row.order_item_id, row.pending_quantity]),
    );
    const qty: Record<number, number> = {};
    for (const row of rows) {
      const id = row.order_item_id;
      const current = typed[id];
      qty[id] =
        current === undefined || current === previousMax.get(id)
          ? row.pending_quantity
          : Math.min(current, row.pending_quantity);
    }
    const ids = new Set([...Object.keys(typed), ...Object.keys(qty)].map(Number));
    const changed = [...ids].some((id) => (typed[id] ?? 0) !== (qty[id] ?? 0));
    this.itemRows.set(rows);
    this.quantities.set(qty);
    // Puede estar en un paso donde las cantidades no se ven.
    if (changed) this.toast.warning('La orden cambió. Revisa las cantidades a despachar.');
  }

  private loadLocations(): void {
    this.locationsService
      .getLocations({ is_active: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const list = res?.data ?? [];
          const defaultLoc = list.find((l) => l.is_default) ?? null;
          this.posLocationId.set(defaultLoc?.id ?? null);
          this.locationOptions.set(
            list.map((l) => ({
              value: l.id,
              // Bug 1: surface which warehouse reserved the stock at the POS.
              label:
                l.name +
                (l.is_default ? ' · Bodega del POS (reservó el stock)' : ''),
            })),
          );
          // Pre-select the POS/default warehouse when the user hasn't picked
          // one yet, so the remisión deducts from the warehouse that reserved
          // the units (matching the backend's reservation→default fallback).
          if (
            defaultLoc &&
            this.dataForm.controls.dispatch_location_id.value == null
          ) {
            this.dataForm.controls.dispatch_location_id.setValue(defaultLoc.id);
          }
        },
        error: () => {
          this.locationOptions.set([]);
          this.posLocationId.set(null);
        },
      });
  }

  private loadRoutes(): void {
    this.planillasService
      .listRoutes({ status: 'draft,dispatched' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (routes) => {
          this.routeOptions.set(
            routes.map((r) => ({
              value: r.id,
              label: `${r.route_number}${r.route_code ? ' · ' + r.route_code : ''} (${this.routeStatusLabel(r.status)})`,
            })),
          );
        },
        error: (err) => {
          this.routeOptions.set([]);
          this.toast.error(err.message || 'No se pudieron cargar las rutas');
        },
      });
  }

  private loadVehicles(): void {
    this.fleetService
      .list({ is_active: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.setVehicleOptions(res?.data ?? []),
        error: () => this.vehicleOptions.set([]),
      });
  }

  private setVehicleOptions(vehicles: Vehicle[]): void {
    this.vehicleOptions.set(
      vehicles.map((v) => ({
        value: v.id,
        label: `${v.plate}${v.brand ? ' · ' + v.brand : ''}${v.model_name ? ' ' + v.model_name : ''}`,
      })),
    );
  }

  private routeStatusLabel(status: string): string {
    return status === 'dispatched' ? 'Despachada' : 'Borrador';
  }

  // ── Step 1 handlers ───────────────────────────────────────────────────
  /**
   * Clamp the user input to [0, pending_quantity] and persist the clamped
   * value. Returns the clamped value so the template can write it back
   * into the DOM (otherwise the input keeps the raw invalid value the
   * user typed until the next round-trip).
   */
  onQuantityChange(row: DispatchItemRow, raw: string | number): number {
    let value = Number(raw);
    if (!Number.isFinite(value) || value < 0) value = 0;
    if (value > row.pending_quantity) value = row.pending_quantity;
    this.quantities.update((q) => ({ ...q, [row.order_item_id]: value }));
    return value;
  }

  quantityOf(row: DispatchItemRow): number {
    return this.quantities()[row.order_item_id] ?? 0;
  }

  // ── Step 3 handlers ───────────────────────────────────────────────────
  setRouteMode(mode: RouteMode): void {
    this.routeMode.set(mode);
    if (mode === 'existing') {
      // Always reload on entry — the list may be stale (new routes were
      // created in another tab, or the wizard was opened earlier in this
      // session and the cache is from minutes ago).
      this.loadRoutes();
    }
    if (mode === 'new') {
      // Same rationale as 'existing': always reload vehicles.
      this.loadVehicles();
    }
  }

  // ── Inline vehicle creation ───────────────────────────────────────────
  openVehicleModal(): void {
    this.showVehicleModal.set(true);
  }

  onVehicleSaved(dto: CreateVehicleDto): void {
    this.savingVehicle.set(true);
    this.fleetService
      .create(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (vehicle) => {
          this.savingVehicle.set(false);
          this.showVehicleModal.set(false);
          // Prepend the new vehicle and auto-select it.
          this.vehicleOptions.update((opts) => [
            {
              value: vehicle.id,
              label: `${vehicle.plate}${vehicle.brand ? ' · ' + vehicle.brand : ''}${vehicle.model_name ? ' ' + vehicle.model_name : ''}`,
            },
            ...opts,
          ]);
          this.routeForm.controls.vehicle_id.setValue(vehicle.id);
          this.toast.success(`Vehículo ${vehicle.plate} creado`);
        },
        error: (err) => {
          this.savingVehicle.set(false);
          this.toast.error(extractApiError(err).message ?? 'Error al crear el vehículo');
        },
      });
  }

  // ── Navigation ────────────────────────────────────────────────────────
  next(): void {
    if (this.step() === 1) {
      if (!this.hasDispatchableItems()) {
        this.toast.error('Indica al menos un item a despachar');
        return;
      }
      this.step.set(2);
      return;
    }
    if (this.step() === 2) {
      this.step.set(3);
      return;
    }
  }

  back(): void {
    if (this.step() > 1) this.step.update((s) => (s - 1) as 1 | 2 | 3);
  }

  close(): void {
    if (this.submitting()) return;
    this.closed.emit();
  }

  /**
   * CTA shown when the order has no delivery address: delegate the capture to
   * the parent (order-details), which owns the shared
   * `app-shipping-address-modal`. We close this wizard first so the modals
   * don't stack; the parent reopens the wizard (or the user does) once the
   * address is saved.
   */
  requestShippingAddress(): void {
    if (this.submitting()) return;
    this.requestAddress.emit();
    this.closed.emit();
  }

  // ── Submit ────────────────────────────────────────────────────────────
  submit(): void {
    const order = this.order();
    if (!order) return;

    // Bug 2 guard: the backend rejects with DISPATCH_NOTE_NO_SHIPPING_ADDRESS.
    // Fail fast in the UI and steer the user to capture the address.
    if (!this.hasShippingAddress()) {
      this.toast.error(
        'La orden no tiene dirección de entrega. Agrégala antes de generar la remisión.',
      );
      return;
    }

    const dto = this.buildDto();
    if (!dto) return;

    this.submitting.set(true);
    this.dispatchNotesService
      .createFromOrder(order.id, dto)
      // Sin `takeUntilDestroyed`: salir no debe dejar la confirmada sin tiquete.
      .subscribe({
        next: (dispatchNote) => {
          this.submitting.set(false);
          this.toast.success(
            dispatchNote.status === 'draft'
              ? `Remisión ${dispatchNote.dispatch_number || ''} guardada en borrador`
              : `Remisión ${dispatchNote.dispatch_number || ''} generada exitosamente`,
          );
          if (!this.destroyed) {
            this.generated.emit({ id: dispatchNote.id, status: dispatchNote.status });
          } else if (dispatchNote.status !== 'draft') {
            // La pantalla ya no recibe el evento: el tiquete sale desde aquí.
            void this.dispatchTicketPrint.printOnDispatch({
              orderId: order.id,
              noteId: dispatchNote.id,
              order,
            });
          }
        },
        error: (err) => {
          this.submitting.set(false);
          // Modal stays open with the user's data; show a mapped message.
          this.toast.error(this.mapError(err));
          // Otra persona despachó con esta ventana abierta: muestra lo que queda.
          const code = extractApiError(err).code;
          if (
            !this.destroyed &&
            (code === 'DSP_VALIDATE_005' || code === 'DSP_ORDER_CONCURRENT_001')
          ) {
            this.readPendingItems(order.id);
          }
        },
      });
  }

  /** Build the single from-order body. Returns null + toasts on validation gaps. */
  private buildDto(): CreateDispatchFromOrderDto | null {
    const qty = this.quantities();
    const items: CreateDispatchFromOrderItemDto[] = this.itemRows()
      .map((row) => ({
        order_item_id: row.order_item_id,
        dispatched_quantity: qty[row.order_item_id] ?? 0,
      }))
      .filter((it) => it.dispatched_quantity > 0);

    if (items.length === 0) {
      this.step.set(1);
      this.toast.error('Indica al menos un item a despachar');
      return null;
    }

    const data = this.dataForm.getRawValue();
    const dto: CreateDispatchFromOrderDto = {
      items,
      target_status: data.target_status,
    };
    if (data.dispatch_location_id != null) {
      dto.dispatch_location_id = data.dispatch_location_id;
    }
    if (data.agreed_delivery_date) {
      dto.agreed_delivery_date = data.agreed_delivery_date;
    }
    if (data.notes?.trim()) dto.notes = data.notes.trim();

    const assignment = this.buildRouteAssignment();
    if (assignment === false) return null; // validation failed
    if (assignment) dto.route_assignment = assignment;

    return dto;
  }

  /**
   * Returns the assignment object, `undefined` for "none", or `false` when a
   * required field is missing (after toasting + navigating to step 3).
   */
  private buildRouteAssignment():
    | CreateDispatchFromOrderRouteAssignmentDto
    | undefined
    | false {
    const mode = this.routeMode();
    if (mode === 'none') return undefined;

    const raw = this.routeForm.getRawValue();

    if (mode === 'existing') {
      if (raw.route_id == null) {
        this.step.set(3);
        this.toast.error('Selecciona una ruta existente');
        return false;
      }
      return { mode: 'existing', route_id: raw.route_id };
    }

    // mode === 'new'
    if (raw.driver_user_id == null) {
      this.step.set(3);
      this.toast.error('Selecciona el conductor de la nueva ruta');
      return false;
    }
    if (!raw.planned_date) {
      this.step.set(3);
      this.toast.error('Indica la fecha planeada de la ruta');
      return false;
    }

    const newRoute: CreateDispatchFromOrderNewRouteDto = {
      driver_user_id: raw.driver_user_id,
      planned_date: raw.planned_date,
    };
    if (raw.vehicle_id != null) newRoute.vehicle_id = raw.vehicle_id;
    if (raw.assistant_ids?.length) newRoute.assistant_ids = raw.assistant_ids;
    if (raw.route_code?.trim()) newRoute.route_code = raw.route_code.trim();
    if (raw.currency?.trim()) newRoute.currency = raw.currency.trim();
    if (raw.notes?.trim()) newRoute.notes = raw.notes.trim();

    return { mode: 'new', new_route: newRoute };
  }

  /** Map backend DSP_* error codes to clear Spanish messages. */
  private mapError(err: any): string {
    const code: string | undefined = err?.error?.error_code || err?.error_code;
    const backendMsg: string | undefined =
      err?.error?.message || err?.message;

    const byCode: Record<string, string> = {
      DSP_ORDER_TARGET_STATUS_001:
        'El estado destino de la remisión no es válido para esta orden.',
      DSP_ROUTE_NOT_EDITABLE_001:
        'La ruta seleccionada ya no admite nuevas paradas (debe estar en borrador o despachada).',
      DSP_ROUTE_STOP_CONFLICT_001:
        'Esta remisión ya está asignada a la ruta seleccionada.',
      DSP_ROUTE_ASSIGN_001:
        'Los datos de asignación de ruta son inconsistentes. Revisa el conductor, vehículo y fecha.',
      DSP_ORDER_STATE_001:
        'La orden no está en un estado válido para generar una remisión.',
      DSP_ORDER_DELIVERY_001:
        'Las órdenes de entrega directa no generan remisión de despacho.',
      DISPATCH_NOTE_NO_SHIPPING_ADDRESS:
        'La orden no tiene dirección de entrega. Agrégala antes de generar la remisión.',
      DISPATCH_NOTE_INSUFFICIENT_STOCK:
        'No hay stock suficiente en la bodega seleccionada para uno o más ítems. Verifica las existencias o cambia la bodega de despacho.',
    };

    // QUI-557: el backend detalla por ítem por qué está bloqueado. Un texto
    // genérico obliga al operador a salir a investigar producto por producto,
    // que es lo que volvió bloqueante este error. Cada causa pide una acción
    // distinta, así que se nombran por separado.
    if (code === 'DISPATCH_NOTE_INSUFFICIENT_STOCK') {
      const detailed = this.describeStockBlockers(err);
      if (detailed) return detailed;
    }

    if (code && byCode[code]) return byCode[code];
    return backendMsg || 'Error al generar la remisión';
  }

  /**
   * Render one line per blocked item out of `details.items[]`.
   * Returns null when the payload does not carry the detail (older backend),
   * so `mapError` can fall back to the generic message.
   */
  private describeStockBlockers(err: any): string | null {
    const items: StockBlockerDetail[] | undefined =
      err?.error?.details?.items ?? err?.details?.items;
    if (!Array.isArray(items) || items.length === 0) return null;

    const lines = items.map((item) => {
      const name = item.product_name?.trim() || `Producto #${item.product_id}`;
      const where = item.location_name ? ` en ${item.location_name}` : '';

      switch (item.reason) {
        case 'reserved_by_others':
          return `${name}: pides ${item.requested}, disponibles ${item.available}${where} — hay ${item.on_hand} en bodega pero ${item.reserved_by_others} están reservadas para otras órdenes. Libera esas reservas o prioriza esta orden.`;
        case 'variant_required':
          return `${name}: la línea no tiene variante seleccionada y el inventario de este producto se lleva por variante. Corrige la línea en la orden.`;
        case 'location_unresolved':
          return `${name}: no se pudo determinar la bodega de despacho. Configura la bodega por defecto de la tienda.`;
        default:
          return `${name}: pides ${item.requested}, disponibles ${item.available}${where}. No hay existencias suficientes.`;
      }
    });

    return lines.join('\n');
  }

  // Expose for template constant binding.
  protected readonly Validators = Validators;
}
