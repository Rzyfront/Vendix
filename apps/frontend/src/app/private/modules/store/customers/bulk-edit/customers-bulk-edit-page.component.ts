/**
 * Página de edición masiva de clientes.
 *
 * ## Layout
 *
 * Dos paneles: a la izquierda buscar/filtrar/seleccionar; a la derecha el stack
 * de seleccionados y, debajo, el panel de cambios. Arriba, `app-sticky-header`
 * con «Volver» y «Aplicar cambios», que es la única puerta a la escritura (y esa
 * puerta es un modal con preview obligatorio).
 *
 * Sigue el lenguaje visual y la estructura del masivo de productos: los mismos
 * dos paneles, los mismos contadores en vivo, el mismo patrón de
 * «activar campo → definir valor → previsualizar → aplicar».
 *
 * ## Quién es dueño de qué
 *
 * Esta página es dueña de TODO el estado compartido, igual que el masivo de
 * productos:
 *
 * - **`selectedIds`** — el `Set` vive aquí y no en el panel de resultados: es lo
 *   que hace que la selección sobreviva a cambiar de página y de filtro. Si
 *   viviera en el panel, cada recarga lo vaciaría.
 * - **`rowCache`** — mapa `id → fila` que solo crece. Alimenta el stack con
 *   nombre y documento de clientes que ya no están en la página cargada, y se
 *   rellena por dos vías: cada página que se carga y `GET /bulk-edit/list?ids=`
 *   para los ids que «seleccionar todos» trajo sin materializar.
 * - **`changesForm` + `activeFields`** — están aquí porque esta página construye
 *   el payload de `preview`/`apply`.
 *
 * ## El formulario se crea UNA vez, con todos los controles
 *
 * `buildChangesForm()` crea un control por campo del contrato al arrancar y no
 * los toca nunca más. Activar o desactivar un campo cambia qué viaja, no qué
 * existe; así se evita la clase de bug en la que un validador sobre un campo
 * oculto bloquea el guardado.
 *
 * Ningún control lleva validadores: las reglas cruzadas las evalúa el backend
 * fila por fila y el preview las devuelve como `warning`/`error` antes de
 * escribir.
 */

import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { AbstractControl, FormControl, FormGroup } from '@angular/forms';
import type { Observable, Subscription } from 'rxjs';

import {
  ButtonComponent,
  IconComponent,
  StickyHeaderComponent,
  ToastService,
  type SelectorOption,
  type StickyHeaderActionButton,
} from '../../../../../shared/components/index';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import {
  PriceTiersService,
} from '../../price-tiers/services/price-tiers.service';
import { VexFabClearDirective } from '../../../../../shared/components/vex-floating-avatar/vex-fab-clear.directive';
import { BulkCustomerChangesPanelComponent } from './bulk-customer-changes-panel.component';
import { BulkCustomerConfirmModalComponent } from './bulk-customer-confirm-modal.component';
import {
  BulkCustomerSelectedStackComponent,
  type BulkCustomerSelectedEntry,
} from './bulk-customer-selected-stack.component';
import {
  BulkCustomerSelectionPanelComponent,
  displayCustomerName,
} from './bulk-customer-selection-panel.component';
import { customerFilterCatalogs } from './bulk-customer-filters.util';
import {
  BULK_CUSTOMER_EDITABLE_FIELDS,
  BulkCustomerField,
  BulkCustomerFieldKey,
  EMPTY_OPTION_VALUE,
  findBulkCustomerField,
  NO_OWNER_VALUE,
  NO_PRICE_TIER_VALUE,
} from './bulk-editable-customer-fields.constant';
import {
  BulkCustomerFilters,
  BulkCustomerOptions,
  BulkCustomerRow,
  BulkCustomerResult,
  BulkEditableCustomerChanges,
  EMPTY_BULK_CUSTOMER_FILTERS,
  EMPTY_BULK_CUSTOMER_OPTIONS,
  MAX_BULK_CUSTOMER_FILTER_IDS,
  MAX_CONSENT_ORIGIN_LENGTH,
  MIN_CONSENT_ORIGIN_LENGTH,
} from './bulk-edit-customers.interface';
import { CustomersBulkEditService } from './customers-bulk-edit.service';
import { PanelHistoryService } from '../../../../../shared/services/panel-history.service';
import { ListUrlStateService } from '../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

/** Tamaño de página del panel de resultados. */
const PAGE_SIZE = 20;

@Component({
  selector: 'app-customers-bulk-edit-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonComponent,
    IconComponent,
    StickyHeaderComponent,
    BulkCustomerSelectionPanelComponent,
    BulkCustomerSelectedStackComponent,
    BulkCustomerChangesPanelComponent,
    BulkCustomerConfirmModalComponent,
    VexFabClearDirective,
  ],
  templateUrl: './customers-bulk-edit-page.component.html',
})
export class CustomersBulkEditPageComponent {
  private readonly panelHistory = inject(PanelHistoryService);
  private readonly bulkEditService = inject(CustomersBulkEditService);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly priceTiersService = inject(PriceTiersService);
  private readonly authFacade = inject(AuthFacade);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  // ───────────────────────────────────────────────────────────────────────────
  // Resultados y paginación
  // ───────────────────────────────────────────────────────────────────────────

  readonly rows = signal<BulkCustomerRow[]>([]);
  readonly fetching = signal<boolean>(false);
  readonly page = signal<number>(1);
  readonly limit = initialPageSize(PAGE_SIZE);
  readonly totalItems = signal<number>(0);
  readonly totalPages = computed<number>(() =>
    Math.max(1, Math.ceil(this.totalItems() / this.limit)),
  );

  readonly filters = signal<BulkCustomerFilters>({
    ...EMPTY_BULK_CUSTOMER_FILTERS,
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Selección
  // ───────────────────────────────────────────────────────────────────────────

  readonly selectedIds = signal<Set<string | number>>(new Set<string | number>());
  readonly pickingAll = signal<boolean>(false);
  readonly capped = signal<boolean>(false);
  readonly cappedLimit = MAX_BULK_CUSTOMER_FILTER_IDS;

  /** `id → fila`. Solo crece: es lo que hace que el stack no pierda fichas. */
  private readonly rowCache = signal<Map<number, BulkCustomerRow>>(new Map());
  readonly hydrating = signal<boolean>(false);
  /** Ids ya pedidos al backend, para que la hidratación no entre en bucle. */
  private readonly requestedIds = new Set<number>();

  readonly selectedIdList = computed<number[]>(() =>
    [...this.selectedIds()].map((id) => Number(id)),
  );

  readonly selectedCount = computed<number>(() => this.selectedIds().size);

  /** Filas del stack. Sin ficha todavía → se dice que está cargando, nunca su número. */
  readonly selectedEntries = computed<BulkCustomerSelectedEntry[]>(() => {
    const cache = this.rowCache();
    return this.selectedIdList().map((id) => {
      const row = cache.get(id);
      if (!row) {
        return {
          id,
          name: 'Cargando cliente…',
          document: null,
          hydrated: false,
        };
      }
      return {
        id,
        name: displayCustomerName(row),
        document: row.document_number ?? null,
        hydrated: true,
      };
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Catálogo de campos y formulario
  // ───────────────────────────────────────────────────────────────────────────

  readonly changesForm = buildChangesForm();

  /**
   * Valor del formulario como señal.
   *
   * `computed()` leyendo `changesForm.value` NO sería reactivo — `value` es una
   * propiedad plana, no una señal — y el payload se congelaría en el estado
   * inicial. El puente correcto es `toSignal(valueChanges)`.
   */
  readonly formValue = toSignal(
    this.changesForm.valueChanges as Observable<Record<string, unknown>>,
    { initialValue: this.changesForm.getRawValue() as Record<string, unknown> },
  );

  readonly activeFields = signal<ReadonlySet<BulkCustomerFieldKey>>(
    new Set<BulkCustomerFieldKey>(),
  );

  /** Campos que viajan: activados y existentes en el contrato. */
  readonly changes = computed<BulkEditableCustomerChanges>(() => {
    const value = this.formValue();
    const active = this.activeFields();
    const payload: Record<string, unknown> = {};

    for (const key of active) {
      const field = findBulkCustomerField(key);
      if (!field) continue;
      const coerced = coerceCustomerFieldValue(field, value[key]);
      if (coerced === undefined) continue;
      payload[key] = coerced;
    }

    return payload as BulkEditableCustomerChanges;
  });

  /** Primer campo activado al que le falta un valor: no se aplica a medias. */
  readonly incompleteReason = computed<string>(() => {
    const value = this.formValue();
    const changes = this.changes() as Record<string, unknown>;
    for (const key of this.activeFields()) {
      const field = findBulkCustomerField(key);
      if (!field || changes[key] !== undefined) continue;
      const consents = value[key] as { contact?: string; smart_ads?: string };
      return field.control === 'consent' &&
        [consents?.contact, consents?.smart_ads].includes('grant')
        ? 'Escribe de dónde salió la autorización para registrar el permiso'
        : field.control === 'text' || field.control === 'multiselect'
          ? `Completa «${field.label}», elige «Borrar en todos» o desactívalo`
          : `Elige un valor en «${field.label}» o desactívalo`;
    }
    return '';
  });

  readonly changedFieldKeys = computed<string[]>(() => Object.keys(this.changes()));

  // ───────────────────────────────────────────────────────────────────────────
  // Catálogos
  // ───────────────────────────────────────────────────────────────────────────

  private readonly priceTierCatalog = signal<readonly SelectorOption[]>([]);
  /** Ciudades, etiquetas, segmentos, responsables y qué puede usar la persona. */
  private readonly options = signal<BulkCustomerOptions>(
    EMPTY_BULK_CUSTOMER_OPTIONS,
  );

  readonly filterCatalogs = computed(() =>
    customerFilterCatalogs(this.options(), this.priceTierCatalog()),
  );
  readonly tagOptions = computed(() => this.filterCatalogs().tags);

  readonly segmentOptions = computed(() => this.filterCatalogs().segments);

  readonly staffOptions = computed<SelectorOption[]>(() => [
    { value: NO_OWNER_VALUE, label: 'Sin asignar' },
    ...this.options().staff.map(({ id, name }) => ({ value: id, label: name })),
  ]);

  /** Lo que esta persona no puede cambiar no se le ofrece. */
  readonly hiddenFields = computed<BulkCustomerFieldKey[]>(() => {
    const { can_assign_owner, can_manage_segments } = this.options();
    const hidden: BulkCustomerFieldKey[] = [];
    if (!can_assign_owner) hidden.push('owner_user_id');
    if (!can_manage_segments) hidden.push('segment_action');
    return hidden;
  });

  /** Opciones del selector de tarifa: «Sin tarifa» + catálogo de cliente. */
  readonly priceTierOptions = computed<SelectorOption[]>(() => [
    { value: NO_PRICE_TIER_VALUE, label: 'Sin tarifa' },
    ...this.priceTierCatalog(),
  ]);

  // ───────────────────────────────────────────────────────────────────────────
  // Confirmación
  // ───────────────────────────────────────────────────────────────────────────

  readonly modalOpen = signal<boolean>(false);

  readonly canApply = computed<boolean>(
    () =>
      this.selectedCount() > 0 &&
      this.changedFieldKeys().length > 0 &&
      !this.incompleteReason(),
  );

  /** Permiso de edición de clientes: la vista es afordancia, el backend manda. */
  readonly canEditCustomers = computed<boolean>(() =>
    this.authFacade.isOwner() ||
    this.authFacade.isAdmin() ||
    this.authFacade.hasPermission('store:customers:update'),
  );

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    { id: 'back', label: 'Volver', variant: 'outline', icon: 'arrow-left' },
    {
      id: 'apply',
      label: 'Aplicar cambios',
      variant: 'primary',
      icon: 'save',
      disabled: !this.canApply() || !this.canEditCustomers(),
    },
  ]);

  readonly applyBlockedReason = computed<string>(() => {
    if (!this.canEditCustomers()) {
      return 'Tu usuario no tiene permiso para editar clientes';
    }
    if (this.selectedCount() === 0) {
      return 'Selecciona al menos un cliente';
    }
    if (this.incompleteReason()) return this.incompleteReason();
    if (this.changedFieldKeys().length === 0) {
      return 'Activa al menos un campo para aplicar';
    }
    return '';
  });

  readonly headerMetadata = computed<string>(() => {
    const selected = this.selectedCount();
    const changed = this.changedFieldKeys().length;
    return [
      `${selected} ${selected === 1 ? 'seleccionado' : 'seleccionados'}`,
      `${changed} ${changed === 1 ? 'campo' : 'campos'}`,
    ].join(' · ');
  });

  /** Resuelve nombres para los lotes que el backend no alcanza a devolver. */
  readonly nameResolver = computed<(id: number) => string | undefined>(() => {
    const cache = this.rowCache();
    return (id: number) => {
      const row = cache.get(id);
      return row ? displayCustomerName(row) : undefined;
    };
  });

  constructor() {
    // Hidratación del stack. Se dispara SOLO cuando cambia la selección: la
    // caché se lee con `untracked` porque, si se leyera de forma reactiva, cada
    // respuesta re-ejecutaría el efecto.
    effect(() => {
      const ids = this.selectedIdList();
      untracked(() => this.hydrateMissing(ids));
    });

    this.fetchPage();
    this.loadPriceTiers();
    this.loadOptions();
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Carga de datos
  // ───────────────────────────────────────────────────────────────────────────

  private pageRequest?: Subscription;

  private fetchPage(): void {
    // Solo vale la última consulta: una anterior más lenta pintaría la lista y
    // el total de otro filtro.
    this.pageRequest?.unsubscribe();
    this.fetching.set(true);
    this.pageRequest = this.bulkEditService
      .getPage(this.filters(), this.page(), this.limit)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.rows.set(result.data);
          this.totalItems.set(result.total);
          this.mergeIntoCache(result.data);
          this.fetching.set(false);
        },
        error: (err: unknown) => {
          this.toastService.error(extractApiErrorMessage(err));
          this.fetching.set(false);
        },
      });
  }

  /** Tarifas de CLIENTE activas de la tienda (nunca unidades de venta). */
  private loadPriceTiers(): void {
    this.priceTiersService
      .list({ is_active: true, kind: 'customer_tier', limit: 200 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (tiers) =>
          this.priceTierCatalog.set(
            (tiers ?? [])
              .filter(
                (tier) =>
                  (tier.kind ?? 'customer_tier') === 'customer_tier' &&
                  tier.is_active !== false,
              )
              .map((tier) => ({ value: tier.id, label: tier.name })),
          ),
        // Sin catálogo el selector queda vacío y el campo no se puede activar:
        // es exactamente lo que debe pasar si la tienda no tiene tarifas.
        error: () => this.priceTierCatalog.set([]),
      });
  }

  /** Etiquetas, segmentos, lugares y responsables para filtros y cambios. */
  private loadOptions(): void {
    this.bulkEditService
      .getOptions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (options) => this.options.set(options),
        error: (err: unknown) =>
          this.toastService.error(extractApiErrorMessage(err)),
      });
  }

  private hydrateMissing(ids: readonly number[]): void {
    const cache = this.rowCache();
    const missing = ids.filter(
      (id) => !cache.has(id) && !this.requestedIds.has(id),
    );
    if (missing.length === 0) return;

    missing.forEach((id) => this.requestedIds.add(id));
    this.hydrating.set(true);

    this.bulkEditService
      .getByIds(missing)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.mergeIntoCache(rows);
          this.hydrating.set(false);
        },
        error: () => this.hydrating.set(false),
      });
  }

  /** Publica SIEMPRE un `Map` nuevo: mutarlo no notificaría a la señal. */
  private mergeIntoCache(rows: readonly BulkCustomerRow[]): void {
    if (rows.length === 0) return;
    this.rowCache.update((prev) => {
      const next = new Map(prev);
      for (const row of rows) {
        next.set(row.id, row);
        this.requestedIds.add(row.id);
      }
      return next;
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Handlers
  // ───────────────────────────────────────────────────────────────────────────

  onFiltersChanged(filters: BulkCustomerFilters): void {
    this.filters.set(filters);
    // Filtro nuevo ⇒ la paginación anterior ya no significa nada.
    this.page.set(1);
    this.capped.set(false);
    this.fetchPage();
  }

  onPageChanged(page: number): void {
    this.page.set(page);
    this.fetchPage();
  }

  onRefresh(): void {
    this.fetchPage();
  }

  /**
   * «Seleccionar todos los del filtro». Resuelve ids en el servidor porque
   * seleccionar «todos» no puede significar «todos los que cargué».
   */
  onSelectAllFiltered(): void {
    this.pickingAll.set(true);
    this.bulkEditService
      .getIds(this.filters())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          const next = new Set(this.selectedIds());
          result.ids.forEach((id) => next.add(id));
          this.selectedIds.set(next);
          this.capped.set(result.capped);
          this.pickingAll.set(false);
        },
        error: (err: unknown) => {
          this.toastService.error(extractApiErrorMessage(err));
          this.pickingAll.set(false);
        },
      });
  }

  onRemoveFromStack(id: number): void {
    const next = new Set(this.selectedIds());
    next.delete(id);
    next.delete(String(id));
    this.selectedIds.set(next);
  }

  onClearStack(): void {
    this.selectedIds.set(new Set<string | number>());
    this.capped.set(false);
  }

  /** Desactiva todos los campos y devuelve el formulario a su estado inicial. */
  onResetChanges(): void {
    this.activeFields.set(new Set<BulkCustomerFieldKey>());
    this.changesForm.reset(buildChangesFormDefaults());
  }

  onHeaderAction(actionId: string): void {
    if (actionId === 'back') {
      this.panelHistory.back('/admin/customers/all', {
        queryParams: this.listUrl.returnParams('/admin/customers/all'),
      });
      return;
    }
    if (actionId === 'apply') {
      if (!this.canApply() || !this.canEditCustomers()) {
        this.toastService.warning(this.applyBlockedReason());
        return;
      }
      this.modalOpen.set(true);
    }
  }

  /**
   * La edición terminó. Se recarga la página para que el listado refleje el
   * estado real y se invalida la caché de las fichas tocadas: su tarifa y sus
   * datos cambiaron y seguir mostrando los viejos sería mentir.
   */
  onApplied(result: BulkCustomerResult): void {
    const touched = result.results
      .filter((row) => row.status === 'ok')
      .map((row) => row.id);

    // Un fallo tras la escritura escalar (p. ej. las etiquetas) deja al cliente
    // con parte de los cambios: la ficha cacheada tampoco sirve y se invalida.
    const stale = result.results
      .filter((row) => row.status === 'error')
      .map((row) => row.id);

    if (touched.length > 0 || stale.length > 0) {
      this.rowCache.update((prev) => {
        const next = new Map(prev);
        touched.forEach((id) => {
          next.delete(id);
          this.requestedIds.delete(id);
        });
        stale.forEach((id) => next.delete(id));
        return next;
      });
    }

    if (result.failed === 0) {
      this.toastService.success(
        `${result.successful} ${result.successful === 1 ? 'cliente editado' : 'clientes editados'} correctamente`,
      );
    } else {
      this.toastService.warning(
        `${result.successful} editados y ${result.failed} con error`,
      );
    }

    this.fetchPage();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers puros
// ─────────────────────────────────────────────────────────────────────────────

/** Valores iniciales del formulario, uno por campo del contrato. */
export function buildChangesFormDefaults(): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const field of BULK_CUSTOMER_EDITABLE_FIELDS) {
    switch (field.control) {
      case 'toggle':
        defaults[field.key] = false;
        break;
      case 'multiselect':
        defaults[field.key] = [];
        break;
      case 'tag-action':
        defaults[field.key] = { mode: 'add', ids: [] };
        break;
      case 'consent':
        defaults[field.key] = { contact: 'keep', smart_ads: 'keep', origin: '' };
        break;
      default:
        defaults[field.key] = null;
    }
  }
  return defaults;
}

/**
 * `FormGroup` con UN control por campo del contrato, creado una sola vez.
 *
 * Sin validadores, a propósito: ver la cabecera del componente.
 */
export function buildChangesForm(): FormGroup<{
  [key: string]: AbstractControl;
}> {
  const controls: { [key: string]: AbstractControl } = {};

  for (const field of BULK_CUSTOMER_EDITABLE_FIELDS) {
    if (field.control === 'toggle') {
      controls[field.key] = new FormControl<boolean>(false, {
        nonNullable: true,
      });
      continue;
    }
    if (field.control === 'multiselect') {
      controls[field.key] = new FormControl<string[]>([], {
        nonNullable: true,
      });
      continue;
    }
    if (field.control === 'tag-action') {
      controls[field.key] = new FormGroup({
        mode: new FormControl<string>('add', { nonNullable: true }),
        ids: new FormControl<number[]>([], { nonNullable: true }),
      });
      continue;
    }
    if (field.control === 'consent') {
      controls[field.key] = new FormGroup({
        contact: new FormControl<string>('keep', { nonNullable: true }),
        smart_ads: new FormControl<string>('keep', { nonNullable: true }),
        origin: new FormControl<string>('', { nonNullable: true }),
      });
      continue;
    }
    controls[field.key] = new FormControl<string | number | null>(null);
  }

  return new FormGroup<{ [key: string]: AbstractControl }>(controls);
}

/**
 * Convierte el valor crudo de un control al tipo que el DTO espera.
 *
 * Devuelve `undefined` para «no mandar este campo». Es la última defensa contra
 * enviar `price_tier_id: ''` o `fiscal_responsibilities: null`, que el backend
 * rechazaría con un 400 para el lote entero.
 *
 * Criterio para el vacío:
 * - texto y responsabilidades → `undefined` en blanco; solo «Borrar en todos»
 *   envía el vacío (`emptyValue` del registro, o la lista vacía);
 * - selector, tarifa y responsable → `undefined` si no se eligió nada (no se
 *   toca), `null` solo con la opción explícita «Sin definir», «Sin tarifa»…;
 * - etiquetas y segmentos → `undefined` si no hay ids;
 * - permisos → `undefined` si nada cambia o falta de dónde salió el permiso.
 */
export function coerceCustomerFieldValue(
  field: BulkCustomerField,
  raw: unknown,
): unknown {
  switch (field.control) {
    case 'toggle':
      return Boolean(raw);

    case 'multiselect': {
      if (raw === EMPTY_OPTION_VALUE) return [];
      if (!Array.isArray(raw) || raw.length === 0) return undefined;
      return raw.map((entry) => String(entry));
    }

    case 'owner':
    case 'price-tier': {
      if (raw === null || raw === undefined || raw === '') return undefined;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) return undefined;
      // Centinela «Sin tarifa» / «Sin asignar» → `null` en el payload.
      const empty =
        field.control === 'owner' ? NO_OWNER_VALUE : NO_PRICE_TIER_VALUE;
      return parsed === empty ? null : parsed;
    }

    case 'tag-action': {
      if (!raw || typeof raw !== 'object') return undefined;
      const action = raw as { mode?: unknown; ids?: unknown };
      const ids = Array.isArray(action.ids)
        ? action.ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
        : [];
      if (ids.length === 0) return undefined;
      return {
        mode: action.mode === 'remove' ? 'remove' : 'add',
        ids: [...new Set(ids)],
      };
    }

    case 'consent': {
      const action = (raw ?? {}) as Record<string, unknown>;
      const decision = (value: unknown) =>
        value === 'grant' || value === 'revoke' ? value : undefined;
      const contact = decision(action['contact']);
      const smartAds = decision(action['smart_ads']);
      if (!contact && !smartAds) return undefined;
      const origin = String(action['origin'] ?? '')
        .trim()
        .slice(0, MAX_CONSENT_ORIGIN_LENGTH);
      const grants = contact === 'grant' || smartAds === 'grant';
      if (grants && origin.length < MIN_CONSENT_ORIGIN_LENGTH) return undefined;
      return {
        ...(contact && { contact }),
        ...(smartAds && { smart_ads: smartAds }),
        // Al retirar es opcional: uno demasiado corto no viaja.
        ...(origin.length >= MIN_CONSENT_ORIGIN_LENGTH && { origin }),
      };
    }

    case 'selector': {
      if (raw === null || raw === undefined || raw === '') return undefined;
      return raw === EMPTY_OPTION_VALUE ? null : String(raw);
    }

    case 'text':
    default: {
      if (raw === EMPTY_OPTION_VALUE) return field.emptyValue ?? null;
      const text = raw === null || raw === undefined ? '' : String(raw).trim();
      return text === '' ? undefined : text;
    }
  }
}
