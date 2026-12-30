/**
 * Modal de confirmación de la edición masiva (QUI-567).
 *
 * ## Consentimiento informado, no un "¿estás seguro?"
 *
 * Un modal que solo pregunte "¿Confirmas?" sobre 100 productos no es
 * consentimiento: el operador no puede saber qué está aceptando. Por eso al
 * abrirse llama a `POST /store/products/bulk-edit/preview` (dry-run que NO
 * escribe) y muestra cuatro cosas antes de habilitar el botón:
 *
 *  1. Cuántos productos se van a editar.
 *  2. El desglose `ok` / `warning` / `error`.
 *  3. Producto por producto, el diff `campo: actual → nuevo`.
 *  4. Los que van a fallar, con el motivo traducido a español.
 *
 * El botón de confirmar queda deshabilitado si NINGÚN producto es aplicable
 * (`ok + warning === 0`): confirmar entonces solo produciría 100 fallos.
 *
 * ## `warning` no significa "no se aplicará"
 *
 * Significa que se aplicará CON una neutralización silenciosa del backend: un
 * flag que la industria de la tienda no soporta se guardará en `false`, o el
 * sanitizer de insumo puro anulará los precios. Se muestra en ámbar y se
 * explica, porque el resultado no es el que el usuario pidió literalmente.
 *
 * ## Por qué el preview vive aquí y no en la página
 *
 * El preview es un artefacto EXCLUSIVO de esta confirmación: si el usuario
 * cierra el modal sin confirmar, el preview no le sirve a nadie más y debe
 * desaparecer. Guardarlo en la página lo dejaría vivo tras cerrar, y con el
 * `<ng-content>` de `app-modal` (que NO se destruye al cerrar) eso significaría
 * reabrir el modal mostrando el diff de una selección anterior. Se resetea de
 * forma explícita en la transición a cerrado.
 */

import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  ModalComponent,
  type SaveRequirement,
} from '../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ERROR_MESSAGES } from '../../../../../core/utils/error-messages';
import { isPresentableApiMessage } from '../../../../../core/utils/parse-api-error';
import type { SelectorOption } from '../../../../../shared/components/index';
import {
  PRODUCT_SAVE_ERROR_MAP,
  mapBackendErrorToRequirements,
} from '../utils/product-save-requirements';
import {
  BULK_DURATION_UNIT_LABELS,
  BULK_EDIT_PRODUCT_TYPE_LABELS,
  findBulkEditableField,
} from './bulk-editable-fields.constant';
import type {
  BulkEditFieldDiff,
  BulkEditItemStatus,
  BulkEditPreviewItem,
  BulkEditPreviewResult,
  BulkEditResult,
  BulkEditableChanges,
  BulkEditableFieldKey,
} from './bulk-edit.interface';
import {
  ProductsBulkEditService,
  type ProductNameResolver,
} from './products-bulk-edit.service';

/** Etapa del flujo del modal. */
export type BulkConfirmStage =
  | 'previewing'
  | 'ready'
  | 'preview-failed'
  | 'applying'
  | 'done';

/** Fila aplicable sin diferencias ni avisos. */
function isUnchanged(item: BulkEditPreviewItem): boolean {
  return item.status === 'ok' && item.changes.length === 0;
}

@Component({
  selector: 'app-bulk-confirm-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModalComponent, ButtonComponent, IconComponent, AlertBannerComponent],
  templateUrl: './bulk-confirm-modal.component.html',
})
export class BulkConfirmModalComponent {
  private readonly bulkEditService = inject(ProductsBulkEditService);
  private readonly currencyFormat = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  /** Visibilidad. Two-way con la página. */
  readonly modalOpen = model<boolean>(false);
  /** Ids seleccionados, en el orden del stack. */
  readonly ids = input<number[]>([]);
  /** Cambios activados por el usuario. Solo estos campos viajan al backend. */
  readonly changes = input<BulkEditableChanges>({});
  /** Resuelve nombres cuando un lote cae y el backend no devuelve fichas. */
  readonly resolveName = input<ProductNameResolver | undefined>(undefined);
  /** Estaciones KDS (value = id) para mostrar el nombre en vez del id. */
  readonly kdsOptions = input<readonly SelectorOption[]>([]);

  /** Nombres de los valores que el diff trae como id o código, por campo. */
  readonly valueLabels = input<
    Readonly<Record<string, readonly SelectorOption[]>>
  >({});

  /** La edición terminó (con o sin fallos). La página recarga el listado. */
  readonly applied = output<BulkEditResult>();

  readonly stage = signal<BulkConfirmStage>('previewing');
  readonly previewResult = signal<BulkEditPreviewResult | null>(null);
  readonly applyResult = signal<BulkEditResult | null>(null);
  /** Filas del modal de requisitos cuando la petición entera se cae. */
  readonly requestRequirements = signal<SaveRequirement[]>([]);

  /** Progreso del troceado, publicado por el servicio. */
  readonly progress = this.bulkEditService.progress;

  readonly progressPercent = computed<number>(() => {
    const progress = this.progress();
    if (progress.totalIds === 0) {
      return 0;
    }
    return Math.round((progress.doneIds / progress.totalIds) * 100);
  });

  /** Productos que el backend SÍ va a intentar escribir. */
  readonly applicableCount = computed<number>(() => {
    const preview = this.previewResult();
    if (!preview) {
      return 0;
    }
    return preview.ok + preview.warnings;
  });

  /** Ya tenían el valor pedido: se envían, pero nada cambia en ellos. */
  readonly unchangedCount = computed<number>(
    () => (this.previewResult()?.items ?? []).filter(isUnchanged).length,
  );

  readonly canConfirm = computed<boolean>(
    () => this.stage() === 'ready' && this.applicableCount() > 0,
  );

  /** Items ordenados: primero los errores, para que no pasen desapercibidos. */
  readonly previewItems = computed<BulkEditPreviewItem[]>(() => {
    const preview = this.previewResult();
    if (!preview) {
      return [];
    }
    const rank: Record<BulkEditItemStatus, number> = {
      error: 0,
      warning: 1,
      ok: 2,
    };
    return [...preview.items].sort(
      (a, b) => rank[a.status] - rank[b.status],
    );
  });

  readonly failedResults = computed(() =>
    (this.applyResult()?.results ?? []).filter((row) => row.status === 'error'),
  );

  /**
   * Filas de lotes caídos con ajustes relativos: no se sabe si se aplicaron.
   * Van aparte de las fallidas porque reintentarlas podría sumar el ajuste dos
   * veces.
   */
  readonly unconfirmedResults = computed(() =>
    (this.applyResult()?.results ?? []).filter(
      (row) => row.status === 'unknown',
    ),
  );

  /**
   * Formateador de valores del diff.
   *
   * Es un `computed` que DEVUELVE una función, no un método, y eso es
   * deliberado: leer `currencyFormat.currentCurrency()` aquí dentro ata el
   * formateo a la señal de moneda. Un método normal invocado desde el template
   * no volvería a evaluarse cuando la moneda de la tienda termina de cargar, y
   * el diff se quedaría con el formato de arranque.
   */
  readonly formatValue = computed<(field: string, value: unknown) => string>(
    () => {
      // Dependencia explícita: cualquier cambio de moneda re-crea el formateador.
      this.currencyFormat.currentCurrency();
      return (field: string, value: unknown): string =>
        this.describeValue(field, value);
    },
  );

  /** Un lado del diff. Costo y precio se leen por la unidad en que se vende. */
  readonly formatDiff = computed<
    (diff: BulkEditFieldDiff, side: 'current' | 'next') => string
  >(() => {
    const formatValue = this.formatValue();
    return (diff, side) => {
      const money = diff.per_unit?.[side];
      if (!money || money.amount === null) {
        return formatValue(diff.field, diff[side]);
      }
      // El costo de un gramo suele tener centavos: no se redondean.
      const decimals = Number.isInteger(money.amount) ? undefined : 2;
      return `${this.currencyFormat.format(money.amount, decimals)} por ${money.unit}`;
    };
  });

  constructor() {
    // Al abrirse, dispara el dry-run. Al cerrarse, borra TODO: `app-modal`
    // proyecta su contenido con `<ng-content>` y no lo destruye al cerrar, así
    // que sin este reset el modal reabriría mostrando el diff anterior.
    effect(() => {
      if (!this.modalOpen()) {
        untracked(() => this.reset());
        return;
      }
      untracked(() => this.runPreview());
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Acciones
  // ───────────────────────────────────────────────────────────────────────────

  onRetryPreview(): void {
    this.runPreview();
  }

  onConfirm(): void {
    if (!this.canConfirm()) {
      return;
    }
    const ids = this.ids();
    const changes = this.changes();

    this.stage.set('applying');
    this.requestRequirements.set([]);

    this.bulkEditService
      .applyInBatches(ids, changes, this.resolveName())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.applyResult.set(result);
          this.stage.set('done');
          this.applied.emit(result);
        },
        error: (err: unknown) => {
          // `applyInBatches` degrada los lotes caídos internamente, así que
          // llegar aquí es excepcional (fallo de composición, no de red).
          this.requestRequirements.set(mapBackendErrorToRequirements(err));
          this.stage.set('done');
        },
      });
  }

  onClose(): void {
    this.modalOpen.set(false);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Presentación
  // ───────────────────────────────────────────────────────────────────────────

  /** Etiqueta humana de un campo del contrato, tomada del registro. */
  describeField(key: string): string {
    if (key === 'tax_categories' || key === 'tax_category_action') {
      return 'Impuestos';
    }
    if (key === 'price_tiers' || key === 'price_tier_action') {
      return 'Tarifas';
    }
    if (key === 'categories' || key === 'category_action') {
      return 'Categorías';
    }
    if (key === 'brand' || key === 'brand_action') {
      return 'Marca';
    }
    if (key === 'price_adjustments') {
      return 'Ajustes de precio';
    }
    if (key === 'service_duration_unit') {
      return 'Unidad de la duración';
    }
    if (key === 'sale_uoms') {
      return 'Se vende por';
    }
    if (key === 'price_unit_quantity') {
      return 'Unidades de inventario que cubre el precio';
    }
    return (
      findBulkEditableField(key as BulkEditableFieldKey)?.label ?? key
    );
  }

  /**
   * Motivo traducido de un fallo o una neutralización.
   *
   * Cascada: catálogo curado de productos → catálogo global de `error_code` →
   * mensaje del backend. Nunca se muestra un código crudo como único texto.
   */
  describeFailure(code?: string, message?: string): string {
    return describeBulkFailure(code, message);
  }

  statusLabel(item: BulkEditPreviewItem): string {
    switch (item.status) {
      case 'ok':
        return isUnchanged(item) ? 'Ya estaba así' : 'Se aplicará';
      case 'warning':
        return 'Se aplicará con ajustes';
      default:
        return 'No se aplicará';
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Internos
  // ───────────────────────────────────────────────────────────────────────────

  private runPreview(): void {
    const ids = this.ids();
    const changes = this.changes();

    this.stage.set('previewing');
    this.previewResult.set(null);
    this.applyResult.set(null);
    this.requestRequirements.set([]);

    this.bulkEditService
      .previewInBatches(ids, changes, this.resolveName())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.previewResult.set(result);
          this.stage.set('ready');
        },
        error: (err: unknown) => {
          this.requestRequirements.set(mapBackendErrorToRequirements(err));
          this.stage.set('preview-failed');
        },
      });
  }

  private reset(): void {
    this.stage.set('previewing');
    this.previewResult.set(null);
    this.applyResult.set(null);
    this.requestRequirements.set([]);
    this.bulkEditService.resetProgress();
  }

  /** Formatea un valor del diff según el tipo de control de su campo. */
  private describeValue(field: string, value: unknown): string {
    // QUI-1122 — la duración viaja en minutos con la unidad en que se escribió.
    if (field === 'service_duration_unit') {
      return BULK_DURATION_UNIT_LABELS[String(value)] ?? '—';
    }
    if (field === 'min_stock_level') {
      if (value === null || value === undefined || value === '' || Number(value) === 0) {
        return 'Por defecto (tienda)';
      }
      return `${value} uds`;
    }

    if (field === 'kds_delivery' || field === 'paper_delivery') {
      return value === true ? 'Sí' : value === false ? 'No' : 'Según la tienda';
    }
    if (field === 'kds_id' && (value === null || value === undefined)) {
      return 'KDS por defecto';
    }
    if (field === 'kds_id') {
      const match = this.kdsOptions().find(
        (option) => String(option.value) === String(value),
      );
      if (match) return match.label;
    }
    if (field === 'account_code' && (value === null || value === undefined || value === '')) {
      return 'Cuenta por defecto';
    }
    if (
      ['max_stock_level', 'reorder_point', 'reorder_quantity'].includes(field) &&
      (value === null || value === undefined || value === '')
    ) {
      return 'Sin definir';
    }

    // QUI-753 — la marca viaja como `{ id, name }` o `null` (sin marca).
    if (field === 'brand') {
      if (value && typeof value === 'object' && 'name' in value) {
        return String((value as { name: unknown }).name);
      }
      return 'Sin marca';
    }

    // QUI-1410 — unidades de venta: la principal va primero.
    if (field === 'sale_uoms' && Array.isArray(value)) {
      return value.length
        ? (value as { name: string; is_principal?: boolean }[])
            .map((uom) =>
              uom.is_principal && value.length > 1
                ? `${uom.name} (principal)`
                : uom.name,
            )
            .join(', ')
        : 'Pieza / unidad';
    }
    if (value === null || value === undefined || value === '') {
      return NULL_VALUE_LABELS[field] ?? '—';
    }
    const named = this.valueLabels()[field]?.find(
      (option) => String(option.value) === String(value),
    );
    if (named) return named.label;
    if (typeof value === 'boolean') {
      return value ? 'Sí' : 'No';
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return field === 'price_tiers' || field === 'categories'
          ? 'Ninguna'
          : 'Ninguno';
      }
      // Diffs relacionales (`price_tiers`, `tax_categories`) viajan como
      // `{ id, name }`: se muestran por nombre, no como `[object Object]`.
      return value
        .map((entry) =>
          entry && typeof entry === 'object' && 'name' in entry
            ? String((entry as { name: unknown }).name)
            : String(entry),
        )
        .join(', ');
    }

    const meta = findBulkEditableField(field as BulkEditableFieldKey);

    if (field === 'product_type') {
      const key = String(
        value,
      ) as keyof typeof BULK_EDIT_PRODUCT_TYPE_LABELS;
      return BULK_EDIT_PRODUCT_TYPE_LABELS[key] ?? String(value);
    }

    if (meta?.control === 'currency') {
      return this.currencyFormat.format(Number(value) || 0);
    }

    if (meta?.options) {
      const match = meta.options.find(
        (option) => String(option.value) === String(value),
      );
      if (match) {
        return match.label;
      }
    }

    if (typeof value === 'object') {
      // `dimensions` es el único objeto del contrato.
      const dims = value as Record<string, unknown>;
      const parts = ['length', 'width', 'height']
        .map((axis) => dims[axis])
        .filter((axis) => axis !== undefined && axis !== null);
      if (parts.length > 0) {
        return `${parts.join(' × ')} cm`;
      }
      return JSON.stringify(value);
    }

    const suffix = meta?.suffix ? ` ${meta.suffix}` : '';
    return `${String(value)}${suffix}`;
  }
}

/** Qué significa «vacío» en cada campo de QUI-1410. */
const NULL_VALUE_LABELS: Readonly<Record<string, string>> = {
  sale_uoms: 'No se vende',
  fiscal_category_code: 'Sin categoría fiscal',
  production_site: 'Sin definir',
  production_plant_id: 'Planta principal',
  rental_pricing_mode: 'No es un alquiler',
  booking_slot_capacity: 'Sin límite',
  plan_min_pax: 'Sin mínimo',
  plan_max_pax: 'Sin máximo',
  purchase_to_stock_factor: 'Sin conversión',
  stock_uom_id: 'Por pieza',
  purchase_uom_id: 'Sin unidad de compra',
};

/**
 * Códigos que el backend reutiliza para reglas distintas: el texto curado de
 * `PRODUCT_SAVE_ERROR_MAP` / `ERROR_MESSAGES` describe solo UNA de ellas (p. ej.
 * `PROD_VALIDATE_001` habla de variantes y stock), así que el `message` del
 * backend, que redacta la regla exacta, gana cuando es presentable.
 */
const OVERLOADED_FAILURE_CODES: ReadonlySet<string> = new Set([
  'PROD_VALIDATE_001',
  'PROD_TAX_COMBO_001',
  'PROD_SALE_PRICE_001',
  // El genérico «El recurso ya existe o esta en conflicto.» oculta el aviso
  // de la guardia de ajustes («El precio … cambió … Vuelve a previsualizar.»).
  'SYS_CONFLICT_001',
]);

/**
 * Motivo traducido de un fallo o una neutralización de la edición masiva.
 *
 * Cascada: para códigos sobrecargados, `message` del backend si es una frase
 * en español; luego catálogo curado de productos → catálogo global de
 * `error_code` → mensaje del backend. Nunca un código crudo como único texto.
 */
export function describeBulkFailure(code?: string, message?: string): string {
  const backendMessage = message?.trim();
  if (
    code &&
    OVERLOADED_FAILURE_CODES.has(code) &&
    backendMessage &&
    backendMessage !== code &&
    // El fallback de un lote caído trae el copy enlatado si el backend no dio
    // una frase presentable: ese no desambigua, se usa el curado.
    backendMessage !== ERROR_MESSAGES[code]?.trim() &&
    isPresentableApiMessage(backendMessage)
  ) {
    return backendMessage;
  }
  if (code && PRODUCT_SAVE_ERROR_MAP[code]) {
    return PRODUCT_SAVE_ERROR_MAP[code].reason;
  }
  if (code && ERROR_MESSAGES[code]) {
    return ERROR_MESSAGES[code];
  }
  return backendMessage || 'No se pudo determinar el motivo.';
}
