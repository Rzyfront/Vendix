/**
 * Registro declarativo de la edición masiva de productos (QUI-567).
 *
 * ## Qué resuelve
 *
 * El catálogo de configuraciones editables SIGUE AL TIPO DE PRODUCTO elegido, y
 * además se filtra por las industrias activas de la tienda. Este archivo hace
 * EXPLÍCITA la matriz `product_type → grupos → campos` que hoy está implícita y
 * dispersa en el formulario individual
 * (`pages/product-create-page/product-create-page.component.{ts,html}`), y que
 * ese formulario expresa como una maraña de `@if (isService)`,
 * `@if (isRestaurant())`, `@if (!isIngredient())`, etc.
 *
 * ## Reglas de este archivo
 *
 * 1. **Contrato cerrado.** Las claves salen de `BulkEditableChanges`, espejo 1:1
 *    de `BulkEditableChangesDto`. El `ValidationPipe` global corre con
 *    `forbidNonWhitelisted: true` (`apps/backend/src/main.ts:57-65`), así que un
 *    campo de más devuelve 400. `_NoMissingBulkEditFields` /
 *    `_NoExtraBulkEditFields` (final del archivo) lo verifican EN COMPILACIÓN.
 * 2. **Etiquetas y agrupaciones copiadas del formulario individual.** Cada
 *    entrada cita la línea de `product-create-page.component.html` (o `.ts`) de
 *    donde sale su `label`, su `description` y su tipo de control. No inventar
 *    textos nuevos: el usuario debe reconocer el mismo campo en ambos sitios.
 * 3. **Módulo puro.** Sin `inject()`, sin señales, sin Angular. El estado vive
 *    en la vista (señales, `vendix-zoneless-signals`); aquí solo hay datos y
 *    funciones puras, de forma que la vista pueda envolver
 *    `getVisibleBulkEditGroups()` en un `computed()` sin efectos colaterales.
 * 4. **Industrias: una sola fuente.** No se reimplementa ninguna regla de
 *    industria. `industriesSupportIngredients()` e `INDUSTRY_METADATA` se
 *    importan de `shared/constants/industry-modules.constant.ts`, y la cascada
 *    de resolución se expone una única vez en
 *    `resolveEffectiveStoreIndustries()`.
 */

import {
  INDUSTRIES_SUPPORTING_INGREDIENTS,
  INDUSTRY_METADATA,
  industriesSupportIngredients,
  type StoreIndustry,
} from '../../../../../shared/constants/industry-modules.constant';
import {
  DURATION_INTEGER_MESSAGE,
  DURATION_UNIT_MINUTES,
  isDurationUnit,
  parseDurationAmount,
  type DurationUnitKey,
} from '../../../../../shared/utils/service-rules.util';
import {
  PricingType,
  ProductState,
  ServiceModality,
  ServicePricingType,
} from '../interfaces/product.interface';
import {
  USAGE_NATURE_HELP,
  USAGE_NATURE_LABELS,
  USAGE_NATURE_ORDER,
} from '../utils/usage-nature.util';
import type {
  BulkEditFieldContext,
  BulkEditFieldGroup,
  BulkEditFieldOption,
  BulkEditGroupKey,
  BulkEditProductTypeValue,
  BulkEditVisibleGroup,
  BulkEditableField,
  BulkEditableFieldKey,
} from './bulk-edit.interface';

// ─────────────────────────────────────────────────────────────────────────────
// Cascada de industrias — reutilización, no cuarta variante
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Industrias EFECTIVAS de la tienda. Cascada IDÉNTICA a la ya establecida en el
 * repo (misma precedencia, mismo operador `||`, mismo default):
 *
 * - `core/services/menu-filter.service.ts:253-256` (capa 1 del filtro de menú)
 * - `pages/product-create-page/product-create-page.component.ts:502-511`
 * - `core/store/auth/auth.facade.ts:227-231` (variante con default `[]`, usada
 *   solo para resolver capacidades)
 *
 * Se expone aquí como función pura EXPORTADA para que la vista de edición masiva
 * no escriba una cuarta copia en línea. Los tres consumidores anteriores son
 * candidatos naturales a colapsar sobre esta función en un refactor posterior
 * (fuera del alcance de QUI-567: tocarlos requiere editar archivos de otro
 * agente).
 *
 * Precedencia:
 *   1. `store_settings.general.industries` — fuente de verdad, se actualiza al
 *      guardar en Ajustes → General (live, sin re-login).
 *   2. `user.store.industries` — snapshot de login; puede no traer el campo.
 *   3. `['retail']` — default canónico (default de la columna DB + de settings).
 */
export function resolveEffectiveStoreIndustries(
  fromSettings: readonly string[] | null | undefined,
  fromLogin: readonly string[] | null | undefined,
): readonly string[] {
  return (
    fromSettings ||
    (Array.isArray(fromLogin) ? fromLogin : null) ||
    (['retail'] as const)
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Opciones estáticas — copiadas del formulario individual
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `product-create-page.component.ts:826-830` (`stateOptions`, en español), MENOS
 * `ARCHIVED`.
 *
 * ## Por qué `Archivado` NO está aquí (QUI-567 paso 13)
 *
 * `state = 'archived'` ES el soft-delete de la aplicación
 * (`products.service.ts:2779-2800`). Dejarlo como una opción más de este
 * `input-buttons` abría DOS caminos de severidad distinta al MISMO efecto:
 *
 * | camino                       | permiso                        | preview            | confirmación |
 * | ---------------------------- | ------------------------------ | ------------------ | ------------ |
 * | `{state:'archived'}` en lote | `store:products:bulk_update`   | diff de campos     | botón        |
 * | zona peligrosa               | `store:products:admin_delete`  | bloqueos + avisos  | casilla + botón |
 *
 * Por la vía del selector, eliminar 100 productos compartía permiso con
 * `is_featured`, no avisaba de reservas de stock ni de pedidos abiertos, y se
 * confirmaba con un clic — para una operación que NO SE PUEDE DESHACER desde la
 * app (no existe ruta que saque un producto de `archived`: `update()` y
 * `deactivate()` filtran `state != archived` en `products.service.ts:1903-1907`
 * y `:2761-2765`, y no hay `activate`/`restore`).
 *
 * Retirar la opción cierra ese camino y deja el archivado con una sola puerta: la
 * zona peligrosa del panel de cambios. `ProductState.ARCHIVED` sigue existiendo
 * en el enum y el backend sigue aceptándolo en `BulkEditableChangesDto` (el
 * contrato no cambia); lo que desaparece es la AFORDANCIA de UI.
 */
const STATE_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: ProductState.ACTIVE, label: 'Activo' },
  { value: ProductState.INACTIVE, label: 'Inactivo' },
];

/** `product-create-page.component.ts:832-835` (`pricingTypeOptions`). */
const PRICING_TYPE_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: PricingType.UNIT, label: 'Venta por unidad' },
  { value: PricingType.WEIGHT, label: 'Venta por peso (kg)' },
];

/** QUI-1122 — unidades de la duración, iguales al formulario individual. */
export const BULK_DURATION_UNIT_LABELS: Readonly<Record<string, string>> = {
  minute: 'Minutos',
  hour: 'Horas',
  day: 'Días',
};

export const BULK_DURATION_UNIT_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: 'minute', label: 'Minutos' },
  { value: 'hour', label: 'Horas' },
  { value: 'day', label: 'Días' },
];

/** QUI-1122 — mismo texto que el formulario individual. */
export const BULK_DURATION_INVALID_MESSAGE = DURATION_INTEGER_MESSAGE;

/**
 * QUI-1122 — `{ amount, unit }` del control de duración → minutos + unidad.
 * `null` si el número no es un entero ≥ 1 («1,5», 0, vacío): nunca se redondea.
 */
export function resolveBulkDuration(
  raw: unknown,
): { service_duration_minutes: number; service_duration_unit: DurationUnitKey } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { amount, unit } = raw as { amount?: unknown; unit?: unknown };
  const value = parseDurationAmount(amount);
  if (value === null) return null;
  const picked: DurationUnitKey = isDurationUnit(unit) ? unit : 'minute';
  return {
    service_duration_minutes: value * DURATION_UNIT_MINUTES[picked],
    service_duration_unit: picked,
  };
}

/** `product-create-page.component.ts:862-866` (`serviceModalityOptions`). */
const SERVICE_MODALITY_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: ServiceModality.IN_PERSON, label: 'Presencial' },
  { value: ServiceModality.VIRTUAL, label: 'Virtual' },
  { value: ServiceModality.HYBRID, label: 'Híbrido' },
];

/** `product-create-page.component.ts:868-873` (`servicePricingTypeOptions`). */
const SERVICE_PRICING_TYPE_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: ServicePricingType.PER_HOUR, label: 'Por hora' },
  { value: ServicePricingType.PER_SESSION, label: 'Por sesión' },
  { value: ServicePricingType.PACKAGE, label: 'Paquete' },
  { value: ServicePricingType.SUBSCRIPTION, label: 'Suscripción' },
];

/**
 * `product-create-page.component.html:1489-1492` (opciones en línea del
 * selector "Modo de reserva"). `BookingMode` no existe como enum en el
 * frontend, igual que en el formulario individual.
 */
const BOOKING_MODE_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: 'provider_required', label: 'Con profesional' },
  { value: 'free_booking', label: 'Reserva libre' },
  { value: 'hybrid', label: 'Híbrido' },
];

/** «¿Para qué es este producto?», con los mismos textos del formulario. */
const USAGE_NATURE_OPTIONS: readonly BulkEditFieldOption[] =
  USAGE_NATURE_ORDER.map((value) => ({
    value,
    label: USAGE_NATURE_LABELS[value],
    description: USAGE_NATURE_HELP[value],
  }));

/**
 * Valor de las opciones que significan «ninguno» (sin categoría fiscal, no es
 * un alquiler): viaja como `null`. Vacío seguiría siendo «no elegí».
 */
export const BULK_NONE_OPTION_VALUE = 'none';

const RENTAL_PRICING_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: BULK_NONE_OPTION_VALUE, label: 'No es un alquiler' },
  { value: 'fixed_price', label: 'Precio fijo del pase' },
  { value: 'station_rate', label: 'Tarifa por tiempo de la estación' },
];

const PLAN_DEPARTURE_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: 'fixed', label: 'Fechas fijas' },
  { value: 'on_demand', label: 'Fecha libre' },
  { value: 'both', label: 'Ambos' },
];

const PLAN_PRICE_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: 'per_person', label: 'Precio por persona' },
  { value: 'per_group', label: 'Precio por paquete completo' },
];

/** Opciones de «Entrega por KDS» (QUI-1278) e «Incluir en la comanda» (QUI-1518); `inherit` viaja como `null`. */
const KDS_DELIVERY_OPTIONS: readonly BulkEditFieldOption[] = [
  { value: 'inherit', label: 'Según la tienda' },
  { value: 'yes', label: 'Sí' },
  { value: 'no', label: 'No' },
];

/**
 * Etiqueta de cada `product_type`, copiada de `productTypeOptions()`
 * (`product-create-page.component.ts:843-859`). La visibilidad de cada opción
 * la resuelve `getBulkEditProductTypeOptions()`, no esta constante.
 */
export const BULK_EDIT_PRODUCT_TYPE_LABELS: Record<
  BulkEditProductTypeValue,
  string
> = {
  physical: 'Producto Físico',
  service: 'Servicio',
  prepared: 'Plato preparado',
};

/**
 * Atajos de legibilidad para la matriz `productTypes` de cada campo. Se usan
 * literales de string (no miembros de `ProductType`) porque el contrato que
 * viaja al backend son strings y `BulkEditProductTypeValue` es la unión de
 * literales; así no hay conversiones enum↔literal en cada entrada.
 */
const ALL_TYPES = [
  'physical',
  'service',
  'prepared',
] as const satisfies readonly BulkEditProductTypeValue[];

/** Tipos "de inventario": los que NO son servicio (`@if (!isService)`). */
const STOCKABLE_TYPES = [
  'physical',
  'prepared',
] as const satisfies readonly BulkEditProductTypeValue[];

const SERVICE_ONLY = [
  'service',
] as const satisfies readonly BulkEditProductTypeValue[];

const PREPARED_ONLY = [
  'prepared',
] as const satisfies readonly BulkEditProductTypeValue[];

const PLAN_KEYWORDS = ['plan', 'turismo', 'viaje', 'paquete', 'tour'] as const;

// ─────────────────────────────────────────────────────────────────────────────
// Grupos de UI — una entrada por sección real del formulario individual
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Orden de renderizado = orden de este array, que replica el orden vertical del
 * formulario individual. Los `icon` son claves ya registradas en
 * `shared/components/icon/icons.registry.ts` (verificado) y son las MISMAS que
 * usa cada sección del formulario individual.
 */
export const BULK_EDIT_FIELD_GROUPS: readonly BulkEditFieldGroup[] = [
  {
    // html:44-61 — sección "Tipo de Producto", icono `layers` (html:50).
    key: 'type',
    label: 'Tipo de Producto',
    icon: 'layers',
    hint: 'El tipo elegido decide qué configuraciones se pueden editar en lote.',
  },
  {
    // QUI-753 — categorías y marca, con modo explícito por campo.
    key: 'classification',
    label: 'Categorías y Marca',
    icon: 'folder',
    hint: 'Elige si añades, quitas o reemplazas: el preview muestra cómo queda cada producto.',
  },
  {
    // html:182-195 — sección "Precios y Rentabilidad", icono `dollar-sign`.
    key: 'pricing',
    label: 'Precios y Rentabilidad',
    icon: 'dollar-sign',
  },
  {
    // html:378-397 — sección "Precios Multi-Tarifa", icono `tags` (html:383).
    key: 'price_tiers',
    label: 'Precios Multi-Tarifa',
    icon: 'tags',
  },
  {
    // html:805-818 — sección "Disponibilidad y Estado", icono `check-circle`.
    key: 'availability',
    label: 'Disponibilidad y Estado',
    icon: 'check-circle',
  },
  {
    // Umbrales de reposición (min/max/punto y cantidad de reorden). Sub-bloque
    // de inventario del formulario individual, promovido a grupo propio.
    key: 'replenishment',
    label: 'Reposición',
    icon: 'refresh-cw',
    hint: 'Umbrales para alertas y sugerencias de compra; no mueven el stock',
  },
  {
    key: 'usage',
    label: '¿Para qué es el producto?',
    icon: 'package',
  },
  {
    // html:855-889 — sub-bloque `@if (isRestaurant())` DENTRO de
    // "Disponibilidad y Estado". Se promueve a grupo propio porque su gating es
    // distinto (industria) y el usuario debe entender por qué aparece o no.
    key: 'restaurant',
    label: 'Suite Restaurante',
    icon: 'utensils',
    hint: 'Solo disponible en tiendas con la industria Restaurante activa.',
  },
  {
    key: 'production',
    label: 'Producción',
    icon: 'factory',
  },
  {
    key: 'sale_units',
    label: 'Unidades de Venta y Conversión',
    icon: 'package',
  },
  {
    // html:920-936 — sub-bloque "Unidad de medida del insumo", icono `package`
    // (html:925), gate `@if (isIngredient() && storeSupportsIngredients())`.
    key: 'uom',
    label: 'Unidad de medida del insumo',
    icon: 'package',
    hint: 'Aplica a productos usados como insumo de recetas.',
  },
  {
    // html:1358-1416 — sub-bloque "Dimensiones y Peso" dentro de "Información
    // General", icono `package` (html:1362), gate `@if (!isService)`.
    key: 'physical',
    label: 'Dimensiones y Peso',
    icon: 'package',
  },
  {
    // html:1420-1432 — sección "Detalles del Servicio", icono `briefcase`.
    key: 'service',
    label: 'Detalles del Servicio',
    icon: 'briefcase',
  },
  {
    key: 'plan',
    label: 'Plan Turístico',
    icon: 'map-pin',
    hint: 'Solo lo usan los servicios con Tipo de Cobro «Paquete».',
  },
  {
    // html:1497-1580 — sub-bloque de consulta médica/estética anidado tras
    // `@if (requires_booking)` → `@if (is_consultation)`. Grupo propio porque
    // es un flujo distinto (plantillas de consulta y preconsulta).
    key: 'consultation',
    label: 'Consulta médica/estética',
    icon: 'stethoscope',
  },
  {
    // html:2190-2208 — sub-bloque "Operaciones", icono `clock` (html:2193).
    key: 'operations',
    label: 'Operaciones',
    icon: 'clock',
  },
  {
    // html:1647 — "Cuenta de ingreso (PUC)" del formulario individual.
    key: 'accounting',
    label: 'Contabilidad',
    icon: 'calculator',
  },
];

const GROUP_BY_KEY: Record<BulkEditGroupKey, BulkEditFieldGroup> =
  BULK_EDIT_FIELD_GROUPS.reduce(
    (acc, group) => {
      acc[group.key] = group;
      return acc;
    },
    {} as Record<BulkEditGroupKey, BulkEditFieldGroup>,
  );

// ─────────────────────────────────────────────────────────────────────────────
// Registro — exactamente los campos de `BulkEditableChangesDto`
// ─────────────────────────────────────────────────────────────────────────────

export const BULK_EDITABLE_FIELDS = [
  // ═══ type ═════════════════════════════════════════════════════════════════
  {
    // html:53-59 — `app-input-buttons` con `productTypeOptions()`.
    // Es el CONDUCTOR del catálogo: siempre visible, con opciones filtradas por
    // industria en `getBulkEditProductTypeOptions()`.
    key: 'product_type',
    label: 'Tipo de Producto',
    group: 'type',
    control: 'input-buttons',
    productTypes: ALL_TYPES,
  },

  // ═══ pricing ══════════════════════════════════════════════════════════════
  {
    // html:198-213. La etiqueta alterna a "Costo por kg" cuando
    // `pricing_type === 'weight'`; el registro fija la variante por unidad.
    key: 'cost_price',
    label: 'Precio de Costo',
    description:
      'Precio al que adquieres el producto. Se usa para calcular la rentabilidad.',
    group: 'pricing',
    control: 'currency',
    productTypes: ALL_TYPES,
    min: 0,
    adjustable: true,
  },
  {
    // html:215-224.
    key: 'profit_margin',
    label: 'Margen (%)',
    description:
      'Porcentaje de ganancia deseado sobre el costo. Ajusta automáticamente el precio base.',
    group: 'pricing',
    control: 'number',
    productTypes: ALL_TYPES,
    suffix: '%',
    min: 0,
    adjustable: true,
  },
  {
    // html:226-243. La etiqueta alterna a "Precio por kg (PVP)" con
    // `pricing_type === 'weight'`.
    key: 'base_price',
    label: 'Precio Base (PVP)',
    description:
      'Precio de venta antes de impuestos. Se calcula automáticamente si defines costo + margen.',
    group: 'pricing',
    control: 'currency',
    productTypes: ALL_TYPES,
    min: 0,
    adjustable: true,
  },
  {
    // html:246-253. El formulario individual NO gatea este campo por tipo, así
    // que el registro tampoco lo hace.
    key: 'pricing_type',
    label: 'Tipo de Venta',
    description:
      'Define si el producto se vende por unidad o por peso (kg). Afecta cómo se interpretan los precios.',
    group: 'pricing',
    control: 'selector',
    productTypes: ALL_TYPES,
    options: PRICING_TYPE_OPTIONS,
  },
  {
    // html:336-343.
    key: 'is_on_sale',
    keywords: ['descuento', 'promoción'],
    label: 'Activar precio de oferta',
    description: 'Se mostrará como precio promocional',
    group: 'pricing',
    control: 'toggle',
    productTypes: ALL_TYPES,
  },
  {
    // html:360-372, anidado tras `@if (is_on_sale)` en el form individual.
    key: 'sale_price',
    keywords: ['descuento', 'promoción'],
    label: 'Precio de Oferta',
    group: 'pricing',
    control: 'currency',
    productTypes: ALL_TYPES,
    min: 0,
    dependsOn: 'is_on_sale',
    adjustable: true,
  },
  {
    key: 'category_action',
    label: 'Categorías',
    description:
      'Añade, quita o reemplaza categorías en los productos seleccionados.',
    group: 'classification',
    control: 'category-action',
    productTypes: ALL_TYPES,
    optionsRef: 'categories',
  },
  {
    key: 'brand_action',
    label: 'Marca',
    description: 'Asigna una marca a los productos seleccionados o quítasela.',
    group: 'classification',
    control: 'brand-action',
    productTypes: ALL_TYPES,
    optionsRef: 'brands',
  },
  {
    key: 'tax_category_action',
    keywords: ['iva', 'inc', 'impoconsumo', 'exento'],
    label: 'Impuestos',
    description:
      'Añade, quita o reemplaza impuestos en lote sobre los productos seleccionados.',
    group: 'pricing',
    control: 'tax-action',
    productTypes: ALL_TYPES,
    optionsRef: 'tax-categories',
  },
  {
    key: 'iva_excluded',
    keywords: ['iva', 'impuestos', 'exento', 'canasta'],
    label: 'Excluido de IVA',
    description:
      'No causa IVA y así sale en la factura. Si es exento, no lo marques: asigna un IVA del 0 %.',
    group: 'pricing',
    control: 'toggle',
    productTypes: ALL_TYPES,
  },
  {
    key: 'fiscal_category_code',
    keywords: ['impuestos', 'iva', 'dian', 'factura'],
    label: 'Categoría fiscal',
    description:
      'Qué vendes según la tabla oficial. No cambia los impuestos: esos se eligen en «Impuestos».',
    group: 'pricing',
    control: 'selector',
    productTypes: ALL_TYPES,
    optionsRef: 'fiscal-categories',
  },

  // ═══ price_tiers ══════════════════════════════════════════════════════════
  {
    // html:391-396.
    key: 'has_multiple_price_tiers',
    label: 'Activar precios multi-tarifa',
    description:
      'Define precios distintos para tarifas como Mayorista, Distribuidor, VIP, etc. La tarifa por defecto usa el precio base.',
    group: 'price_tiers',
    control: 'toggle',
    productTypes: ALL_TYPES,
  },
  {
    key: 'price_tier_action',
    label: 'Tarifas',
    description:
      'Añade, quita o reemplaza tarifas del catálogo en los productos seleccionados. Asignar tarifas aquí ya activa multi-tarifa en esos productos.',
    group: 'price_tiers',
    control: 'price-tier-action',
    productTypes: ALL_TYPES,
    optionsRef: 'price-tiers',
  },

  // ═══ availability ═════════════════════════════════════════════════════════
  {
    // html:822-830 — `app-input-buttons`. El form individual usa ahí
    // `productStateButtonOptions` (ts:3836-3840), cuyas etiquetas están en
    // INGLÉS ("Active"/"Inactive"/"Archived"); el registro usa las españolas de
    // `stateOptions` (ts:826-830), que es el mismo enum bien etiquetado.
    key: 'state',
    label: 'Estado',
    group: 'availability',
    control: 'input-buttons',
    productTypes: ALL_TYPES,
    options: STATE_OPTIONS,
  },
  {
    // html:833-838.
    key: 'available_for_ecommerce',
    keywords: ['tienda en línea', 'online', 'web', 'canal'],
    label: 'Disponible en E-commerce',
    description: 'Visible en tu tienda online',
    group: 'availability',
    control: 'toggle',
    productTypes: ALL_TYPES,
  },
  {
    // html:840-845.
    key: 'is_featured',
    label: 'Producto destacado',
    description:
      'Aparece en la sección de destacados de la tienda online',
    group: 'availability',
    control: 'toggle',
    productTypes: ALL_TYPES,
  },
  {
    key: 'offer_loose_unit',
    label: 'Ofrecer unidad suelta',
    description:
      'Si la tienda en línea ofrece también la unidad suelta, además de sus presentaciones.',
    group: 'availability',
    control: 'toggle',
    productTypes: STOCKABLE_TYPES,
  },
  {
    // html:847-852.
    key: 'allow_pos_price_override',
    keywords: ['caja', 'punto de venta'],
    label: 'Precio editable en POS',
    description:
      'Permite que usuarios autorizados vendan este producto con precio negociado',
    group: 'availability',
    control: 'toggle',
    productTypes: ALL_TYPES,
  },
  {
    // html:1032-1042. La `description` del form alterna según el valor; se toma
    // la rama "activado", que es la que describe el efecto del cambio.
    key: 'track_inventory',
    keywords: ['existencias', 'stock'],
    label: 'Controlar inventario',
    description: 'Se controla el stock de este producto',
    group: 'availability',
    control: 'toggle',
    productTypes: ALL_TYPES,
  },
  {
    // html:1044-1049.
    key: 'requires_serial_numbers',
    label: 'Requerir número de serie',
    description:
      'Cada unidad vendida deberá tener un número de serie único (garantía, postventa, trazabilidad).',
    group: 'availability',
    control: 'toggle',
    productTypes: ALL_TYPES,
  },
  {
    key: 'requires_batch_tracking',
    label: 'Requerir control por lotes',
    description:
      'Cada ingreso de stock debe registrarse por lote (trazabilidad, vencimientos).',
    group: 'availability',
    control: 'toggle',
    productTypes: STOCKABLE_TYPES,
  },

  // ═══ replenishment ════════════════════════════════════════════════════════
  {
    key: 'min_stock_level',
    label: 'Umbral de stock bajo',
    description:
      'Cantidad mínima antes de alertar stock bajo. Si se deja vacío o en 0, usa el valor por defecto de la tienda.',
    group: 'replenishment',
    control: 'number',
    min: 0,
    productTypes: ALL_TYPES,
  },
  {
    key: 'max_stock_level',
    label: 'Stock máximo',
    description:
      'Cantidad máxima deseada en inventario. Se usa para sugerencias de compra.',
    group: 'replenishment',
    control: 'number',
    min: 0,
    productTypes: STOCKABLE_TYPES,
  },
  {
    key: 'reorder_point',
    label: 'Punto de reorden',
    description: 'Nivel de stock en el que conviene volver a pedir el producto.',
    group: 'replenishment',
    control: 'number',
    min: 0,
    productTypes: STOCKABLE_TYPES,
  },
  {
    key: 'reorder_quantity',
    label: 'Cantidad de reorden',
    description: 'Cantidad sugerida a pedir cuando se alcanza el punto de reorden.',
    group: 'replenishment',
    control: 'number',
    min: 0,
    productTypes: STOCKABLE_TYPES,
  },

  // ═══ usage (QUI-1410) ═════════════════════════════════════════════════════
  {
    key: 'usage_nature',
    keywords: ['uso', 'venta', 'insumo', 'uso interno', 'naturaleza'],
    label: '¿Para qué es este producto?',
    description:
      'Venta: se vende a tus clientes. Insumo y Uso interno nunca se venden: salen de la caja y de la tienda en línea.',
    group: 'usage',
    control: 'input-buttons',
    productTypes: STOCKABLE_TYPES,
    options: USAGE_NATURE_OPTIONS,
  },

  // ═══ restaurant (requiere industria `restaurant`) ══════════════════════════
  // El form individual muestra los 4 flags bajo `@if (isRestaurant())` sin
  // gatearlos por tipo. El registro añade UNA restricción por tipo: excluye
  // `service`, porque un servicio no tiene BOM ni stock (`recipes` es 1:1 con
  // productos no-servicio, ver skill `vendix-restaurant-ops` §Domain Model).
  {
    // html:858-863.
    key: 'is_sellable',
    keywords: ['carta', 'venta'],
    label: 'Vendible',
    description: 'Visible y vendible en carta, POS y ecommerce',
    group: 'restaurant',
    control: 'toggle',
    productTypes: STOCKABLE_TYPES,
    requiresIndustry: 'restaurant',
  },
  {
    // html:865-870.
    key: 'is_ingredient',
    keywords: ['insumo', 'receta', 'cocina'],
    label: 'Es insumo',
    description: 'Apto para usarse como componente de recetas (BOM)',
    group: 'restaurant',
    control: 'toggle',
    productTypes: STOCKABLE_TYPES,
    requiresIndustry: 'restaurant',
  },
  {
    // html:873-880. Restringido a `prepared`: un combo ES un
    // `product_type='prepared'` con `is_combo=true` (skill
    // `vendix-restaurant-ops` §Menu/Carta). El form lo anida además tras
    // `@if (!isIngredient())`, que es un gate por estado de flag, no por tipo.
    key: 'is_combo',
    label: 'Es combo / menú fijo',
    description: 'Plato que agrupa varios productos a precio fijo',
    group: 'restaurant',
    control: 'toggle',
    productTypes: PREPARED_ONLY,
    requiresIndustry: 'restaurant',
  },
  {
    // html:882-887.
    key: 'is_batch_produced',
    label: 'Producido en lote',
    description: 'Sub-receta que se produce y mantiene stock propio',
    group: 'restaurant',
    control: 'toggle',
    productTypes: STOCKABLE_TYPES,
    requiresIndustry: 'restaurant',
  },
  {
    // product-create-page (QUI-651): estación KDS del plato. QUI-1278: también
    // aplica a productos físicos con entrega por KDS.
    key: 'kds_id',
    keywords: ['cocina', 'kds', 'entrega', 'barra', 'comanda', 'pantalla'],
    label: 'Estación de preparación',
    description:
      'Estación de cocina (KDS) donde se prepara o entrega este producto. Sin elegir una, va al KDS por defecto de la tienda.',
    group: 'restaurant',
    control: 'selector',
    productTypes: STOCKABLE_TYPES,
    requiresIndustry: 'restaurant',
    optionsRef: 'kds-stations',
  },
  {
    // QUI-1278 — productos que no se preparan (agua, gaseosa) llegan al KDS
    // como «Por entregar». Físicos y preparados (un preparado solo cuando se
    // vende de su inventario, punto 15), igual que el backend.
    key: 'kds_delivery',
    keywords: ['cocina', 'kds', 'entrega', 'por entregar', 'barra', 'bebidas'],
    label: 'Entrega por KDS',
    description:
      'Si este producto llega al KDS como «Por entregar». No cambia la comanda impresa. «Según la tienda» sigue el ajuste de Gestionar cocina. En un preparado solo aplica cuando se vende de su inventario.',
    group: 'restaurant',
    control: 'selector',
    productTypes: STOCKABLE_TYPES,
    requiresIndustry: 'restaurant',
    kitchenOutput: 'screen',
    options: KDS_DELIVERY_OPTIONS,
  },
  {
    // QUI-1518 — lo mismo en la comanda impresa, sin depender de la del KDS.
    key: 'paper_delivery',
    keywords: ['cocina', 'comanda', 'papel', 'impresa', 'entrega', 'para entregar', 'bebidas'],
    label: 'Incluir en la comanda',
    description:
      'Si este producto, que no se prepara, sale al final de la comanda impresa, en «Para entregar». Aplica en cocina Física e Híbrida y no cambia el KDS. «Según la tienda» sigue el ajuste de la tienda. En un preparado solo aplica cuando se vende de su inventario.',
    group: 'restaurant',
    control: 'selector',
    productTypes: STOCKABLE_TYPES,
    requiresIndustry: 'restaurant',
    kitchenOutput: 'paper',
    options: KDS_DELIVERY_OPTIONS,
  },

  // ═══ production (QUI-1410) ════════════════════════════════════════════════
  {
    key: 'production_site',
    keywords: ['cocina', 'planta', 'fábrica', 'producción'],
    label: 'Dónde se produce',
    description:
      'Cocina o Planta: ahí se crean las órdenes de los productos que se producen en lote.',
    group: 'production',
    control: 'selector',
    productTypes: STOCKABLE_TYPES,
    requiresIndustry: 'manufacturing',
    strictIndustry: true,
    optionsRef: 'production-sites',
    dependsOn: 'is_batch_produced',
  },
  {
    key: 'production_plant_id',
    keywords: ['fábrica', 'producción'],
    label: 'Planta',
    description: 'En qué planta se produce. Aplica cuando se produce en Planta.',
    group: 'production',
    control: 'selector',
    productTypes: STOCKABLE_TYPES,
    requiresIndustry: 'manufacturing',
    strictIndustry: true,
    optionsRef: 'production-plants',
    dependsOn: 'production_site',
  },

  // ═══ sale_units (QUI-1410) ════════════════════════════════════════════════
  {
    // Misma sección del formulario individual (`app-sale-unit-section`).
    key: 'sale_uoms',
    keywords: ['kilo', 'gramo', 'litro', 'metro', 'peso', 'conversión', 'medida', 'presentación', 'compra'],
    label: 'Unidad de venta',
    description:
      'En qué unidad se vende, en cuáles más se ofrece, cómo se compra y en cuál se cuenta el inventario.',
    group: 'sale_units',
    control: 'sale-units',
    productTypes: STOCKABLE_TYPES,
  },

  // ═══ uom (requiere la capacidad de insumo) ════════════════════════════════
  {
    // html:943-950.
    key: 'purchase_uom_id',
    label: 'Compra (presentación)',
    description: 'Como la recibes del proveedor.',
    group: 'uom',
    control: 'selector',
    productTypes: STOCKABLE_TYPES,
    requiresCapability: 'ingredients',
    optionsRef: 'uom-purchase',
    dependsOn: 'is_ingredient',
  },
  {
    key: 'purchase_to_stock_factor',
    label: 'Unidades de inventario por unidad de compra',
    description:
      'Solo para envases cuyo contenido no se deriva del catálogo (p. ej. bolsa → gramos). Si las unidades son convertibles, el sistema calcula el factor.',
    group: 'uom',
    control: 'number',
    productTypes: STOCKABLE_TYPES,
    requiresCapability: 'ingredients',
    min: 1,
    dependsOn: 'is_ingredient',
  },
  {
    // html:984-991. El factor compra→stock solo se envía si el envase no es convertible
    // (`purchase_to_stock_factor`); si no, el backend lo deriva de
    // `factor_to_base` del catálogo (`bulk-edit-products.dto.ts:174-176`).
    key: 'stock_uom_id',
    label: 'Stock (unidad mínima)',
    description: 'En la que se descuenta el inventario.',
    group: 'uom',
    control: 'selector',
    productTypes: STOCKABLE_TYPES,
    requiresCapability: 'ingredients',
    optionsRef: 'uom-stock',
    dependsOn: 'is_ingredient',
  },

  // ═══ physical (`@if (!isService)`) ════════════════════════════════════════
  {
    // html:1371-1404 — `formGroupName="dimensions"` con 3 inputs numéricos
    // ("Largo (cm)", "Ancho (cm)", "Alto (cm)").
    key: 'dimensions',
    label: 'Dimensiones (cm)',
    description:
      'Largo, ancho y alto del producto empacado en centímetros. Se usa para cotizar envíos y ocupar espacio en almacén.',
    group: 'physical',
    control: 'dimensions',
    productTypes: STOCKABLE_TYPES,
    min: 0,
  },
  {
    // html:1405-1413.
    key: 'weight',
    label: 'Peso (kg)',
    description:
      'Peso del producto empacado en kilogramos. Afecta el cálculo de envío.',
    group: 'physical',
    control: 'number',
    productTypes: STOCKABLE_TYPES,
    suffix: 'kg',
    min: 0,
  },

  // ═══ service (`@if (isService)`) ══════════════════════════════════════════
  {
    // html:1439-1446. `@Min(1)` en el DTO (`bulk-edit-products.dto.ts:191`).
    // QUI-1122: número entero ≥ 1 + unidad; viaja como minutos + `service_duration_unit`.
    key: 'service_duration_minutes',
    label: 'Duración',
    description:
      'Duración estimada del servicio: número entero y su unidad (minutos, horas o días). Define la franja horaria que bloquea al proveedor.',
    group: 'service',
    control: 'duration',
    productTypes: SERVICE_ONLY,
    suffix: 'min',
    min: 1,
  },
  {
    // html:1448-1456.
    key: 'service_modality',
    label: 'Modalidad',
    description: 'Dónde se presta el servicio: presencial, virtual o híbrido.',
    group: 'service',
    control: 'selector',
    productTypes: SERVICE_ONLY,
    options: SERVICE_MODALITY_OPTIONS,
  },
  {
    // html:1458-1466.
    key: 'service_pricing_type',
    label: 'Tipo de Cobro',
    description: 'Forma de cobrar: por hora, por sesión, paquete o suscripción.',
    group: 'service',
    control: 'selector',
    productTypes: SERVICE_ONLY,
    options: SERVICE_PRICING_TYPE_OPTIONS,
  },
  {
    // html:1468-1473.
    key: 'requires_booking',
    label: 'Requiere reserva previa',
    description: 'Los clientes deben agendar antes de adquirir',
    group: 'service',
    control: 'toggle',
    productTypes: SERVICE_ONLY,
  },
  {
    // html:1475-1480.
    key: 'is_recurring',
    label: 'Servicio recurrente',
    description: 'Se ofrece como suscripción o plan periódico',
    group: 'service',
    control: 'toggle',
    productTypes: SERVICE_ONLY,
  },
  {
    key: 'buffer_minutes',
    label: 'Tiempo de margen entre reservas',
    description:
      'Minutos de descanso que se bloquean después de cada reserva de este servicio.',
    group: 'service',
    control: 'number',
    productTypes: SERVICE_ONLY,
    suffix: 'min',
    min: 0,
    max: 10080,
  },
  {
    key: 'is_eligible_for_home_service',
    label: 'Disponible a domicilio',
    description: 'El servicio puede prestarse en la dirección del cliente.',
    group: 'service',
    control: 'toggle',
    productTypes: SERVICE_ONLY,
  },
  {
    // html:1485-1497, anidado tras `@if (requires_booking)`.
    key: 'booking_mode',
    label: 'Modo de reserva',
    description:
      'Con profesional: la cita bloquea su agenda. Reserva libre: se reserva sin elegir profesional. Híbrido: se puede elegir uno o no.',
    group: 'service',
    control: 'selector',
    productTypes: SERVICE_ONLY,
    options: BOOKING_MODE_OPTIONS,
    dependsOn: 'requires_booking',
  },
  {
    key: 'booking_slot_capacity',
    keywords: ['cupos', 'capacidad', 'agenda', 'citas'],
    label: 'Cupos por horario',
    description:
      'Cuántas citas sin profesional se aceptan a la misma hora. Vacío: sin límite. Cuenta en reserva libre o híbrida.',
    group: 'service',
    control: 'number',
    productTypes: SERVICE_ONLY,
    min: 1,
    max: 1000,
    dependsOn: 'requires_booking',
  },
  {
    key: 'recurrence_interval_days',
    keywords: ['recurrencia', 'repetir', 'frecuencia', 'plan'],
    label: 'Repetir cada cuántos días',
    description: 'Cada cuánto se repite el servicio recurrente (1 a 365 días).',
    group: 'service',
    control: 'number',
    productTypes: SERVICE_ONLY,
    suffix: 'días',
    min: 1,
    max: 365,
    dependsOn: 'is_recurring',
  },
  {
    key: 'service_arrival_time',
    keywords: ['llegada', 'check-in', 'hora'],
    label: 'Hora de llegada',
    description:
      'Se le informa al cliente en servicios de varios días. Vacía: se quita.',
    group: 'service',
    control: 'time',
    productTypes: SERVICE_ONLY,
  },
  {
    key: 'requires_station',
    keywords: ['estación', 'puesto', 'silla', 'mesa', 'cancha'],
    label: 'Requiere estación de servicio',
    description:
      'Solo permite reservar o iniciar este servicio en una estación compatible de la tienda.',
    group: 'service',
    control: 'toggle',
    productTypes: SERVICE_ONLY,
    requiresIndustry: 'service',
  },
  {
    key: 'rental_pricing_mode',
    keywords: ['alquiler', 'renta', 'pase', 'estación'],
    label: 'Precio del alquiler',
    description:
      'Cómo se cobra un servicio que se alquila por estación: precio fijo o la tarifa por tiempo de la estación.',
    group: 'service',
    control: 'selector',
    productTypes: SERVICE_ONLY,
    requiresIndustry: 'service',
    options: RENTAL_PRICING_OPTIONS,
    dependsOn: 'requires_station',
  },
  {
    // html:1583-1589 — `app-textarea`.
    key: 'service_instructions',
    label: 'Instrucciones post-compra',
    description:
      'Instrucciones que recibirá el cliente después de comprar este servicio.',
    group: 'service',
    control: 'textarea',
    productTypes: SERVICE_ONLY,
  },

  // ═══ plan (QUI-1410) ══════════════════════════════════════════════════════
  {
    key: 'plan_duration_days',
    keywords: PLAN_KEYWORDS,
    label: 'Días del plan',
    description: 'Cuántos días dura el plan.',
    group: 'plan',
    control: 'number',
    productTypes: SERVICE_ONLY,
    suffix: 'días',
    min: 1,
    max: 365,
    dependsOn: 'service_pricing_type',
  },
  {
    key: 'plan_duration_nights',
    keywords: PLAN_KEYWORDS,
    label: 'Noches del plan',
    description: 'Cuántas noches incluye el plan.',
    group: 'plan',
    control: 'number',
    productTypes: SERVICE_ONLY,
    suffix: 'noches',
    min: 0,
    max: 365,
    dependsOn: 'service_pricing_type',
  },
  {
    key: 'plan_departure_mode',
    keywords: PLAN_KEYWORDS,
    label: 'Eventos del plan',
    description: 'Fechas fijas con cupo, fecha libre que elige el cliente, o ambos.',
    group: 'plan',
    control: 'selector',
    productTypes: SERVICE_ONLY,
    options: PLAN_DEPARTURE_OPTIONS,
    dependsOn: 'service_pricing_type',
  },
  {
    key: 'plan_price_mode',
    keywords: PLAN_KEYWORDS,
    label: '¿Cómo se cobra el plan?',
    description: 'El precio es por persona o por el paquete completo.',
    group: 'plan',
    control: 'selector',
    productTypes: SERVICE_ONLY,
    options: PLAN_PRICE_OPTIONS,
    dependsOn: 'service_pricing_type',
  },
  {
    key: 'plan_min_pax',
    keywords: PLAN_KEYWORDS,
    label: 'Mínimo de personas',
    description: 'Vacío: sin mínimo.',
    group: 'plan',
    control: 'number',
    productTypes: SERVICE_ONLY,
    min: 1,
    max: 999,
    dependsOn: 'service_pricing_type',
  },
  {
    key: 'plan_max_pax',
    keywords: PLAN_KEYWORDS,
    label: 'Máximo de personas',
    description: 'Vacío: sin máximo.',
    group: 'plan',
    control: 'number',
    productTypes: SERVICE_ONLY,
    min: 1,
    max: 999,
    dependsOn: 'service_pricing_type',
  },
  {
    key: 'plan_includes',
    keywords: PLAN_KEYWORDS,
    label: 'Incluye',
    description: 'Qué incluye el plan. Vacío: se borra.',
    group: 'plan',
    control: 'textarea',
    productTypes: SERVICE_ONLY,
    dependsOn: 'service_pricing_type',
  },
  {
    key: 'plan_excludes',
    keywords: PLAN_KEYWORDS,
    label: 'No incluye',
    description: 'Qué no incluye el plan. Vacío: se borra.',
    group: 'plan',
    control: 'textarea',
    productTypes: SERVICE_ONLY,
    dependsOn: 'service_pricing_type',
  },
  {
    key: 'plan_recommendations',
    keywords: PLAN_KEYWORDS,
    label: 'Recomendaciones',
    description: 'Recomendaciones para el viajero. Vacío: se borra.',
    group: 'plan',
    control: 'textarea',
    productTypes: SERVICE_ONLY,
    dependsOn: 'service_pricing_type',
  },

  // ═══ consultation (sub-bloque de servicio) ════════════════════════════════
  {
    // html:1499-1503.
    key: 'is_consultation',
    label: 'Es consulta médica/estética',
    description:
      'Este servicio requiere una plantilla de consulta y seguimiento del paciente',
    group: 'consultation',
    control: 'toggle',
    productTypes: SERVICE_ONLY,
    dependsOn: 'requires_booking',
  },
  {
    // html:1528-1537.
    key: 'consultation_template_id',
    label: 'Plantilla de Consulta',
    description:
      'Formulario que el profesional llenará durante la consulta',
    group: 'consultation',
    control: 'selector',
    productTypes: SERVICE_ONLY,
    optionsRef: 'document-templates',
    dependsOn: 'is_consultation',
  },
  {
    // html:1549-1553.
    key: 'send_preconsultation',
    label: 'Enviar preconsulta al cliente',
    description:
      'Al confirmar la reserva, se enviará automáticamente un formulario de preconsulta al paciente por email',
    group: 'consultation',
    control: 'toggle',
    productTypes: SERVICE_ONLY,
    dependsOn: 'is_consultation',
  },
  {
    // html:1559-1568.
    key: 'preconsultation_template_id',
    label: 'Plantilla de Preconsulta',
    description: 'Formulario que el paciente llenará antes de la cita',
    group: 'consultation',
    control: 'selector',
    productTypes: SERVICE_ONLY,
    optionsRef: 'document-templates',
    dependsOn: 'send_preconsultation',
  },

  // ═══ operations ═══════════════════════════════════════════════════════════
  {
    // html:2200-2208 (y su rama gemela html:2545-2553). `@Min(0) @Max(10080)`
    // en el DTO (`bulk-edit-products.dto.ts:221-224`).
    key: 'preparation_time_minutes',
    keywords: ['cocina', 'kds', 'demora'],
    label: 'Tiempo de preparación (min)',
    description:
      'Minutos que tarda tu equipo en preparar este producto antes de entregarlo. Afecta la ETA del pedido.',
    group: 'operations',
    control: 'number',
    productTypes: ALL_TYPES,
    suffix: 'min',
    min: 0,
    max: 10080,
  },

  // ═══ accounting ═══════════════════════════════════════════════════════════
  {
    // html:1647-1657.
    key: 'account_code',
    label: 'Cuenta de ingreso (PUC)',
    description:
      'Cuenta del PUC con la que se acredita el ingreso de este producto al facturar. Si la dejas vacía, el ingreso va a la cuenta de ingresos por defecto de la organización.',
    group: 'accounting',
    control: 'account-code',
    productTypes: ALL_TYPES,
  },
] as const satisfies readonly BulkEditableField[];

// ─────────────────────────────────────────────────────────────────────────────
// Resolución: tipo objetivo + industrias → grupos y campos visibles
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Opciones del selector "Tipo de Producto", con el MISMO gating por industria
 * que `productTypeOptions()` del formulario individual
 * (`product-create-page.component.ts:843-859`):
 *
 * - `physical` — siempre.
 * - `service` — con la industria `service` activa, **o** si alguno de los
 *   productos seleccionados YA es `service`.
 * - `prepared` — con la industria `restaurant` activa, **o** si alguno de los
 *   productos seleccionados YA es `prepared`.
 *
 * Ese `|| current === '<tipo>'` es el escape hatch: un producto que ya es
 * `service`/`prepared` sigue siendo editable aunque su industria se haya
 * desactivado, para no perder el valor al guardar.
 */
export function getBulkEditProductTypeOptions(
  ctx: BulkEditFieldContext,
): readonly BulkEditFieldOption[] {
  const industries = ctx.industries;
  const current = ctx.currentTypes ?? [];
  const options: BulkEditFieldOption[] = [
    { value: 'physical', label: BULK_EDIT_PRODUCT_TYPE_LABELS['physical'] },
  ];

  if (industries.includes('service') || current.includes('service')) {
    options.push({
      value: 'service',
      label: BULK_EDIT_PRODUCT_TYPE_LABELS['service'],
    });
  }
  if (industries.includes('restaurant') || current.includes('prepared')) {
    options.push({
      value: 'prepared',
      label: BULK_EDIT_PRODUCT_TYPE_LABELS['prepared'],
    });
  }

  return options;
}

/**
 * `true` si la industria/capacidad requerida por el campo está satisfecha.
 *
 * - `requiresCapability: 'ingredients'` se resuelve con
 *   `industriesSupportIngredients()` (`industry-modules.constant.ts`), el
 *   resolver single-source que ya usa el formulario individual vía
 *   `authFacade.storeSupportsIngredients`. No se compara contra `'restaurant'`
 *   a mano: si mañana otra industria adquiere la capacidad, este gate la hereda.
 * - `requiresIndustry` se cruza con semántica OR: basta que UNA de las
 *   industrias de la tienda coincida (una tienda mixta ve la unión).
 * - El escape hatch se aplica a nivel de campo: si el tipo objetivo es el que
 *   ya tienen los productos seleccionados, el campo sigue disponible aunque la
 *   industria se haya desactivado. Mismo criterio que
 *   `product-create-page.component.ts:850-856`.
 */
export function isBulkEditFieldIndustryAllowed(
  field: BulkEditableField,
  ctx: BulkEditFieldContext,
): boolean {
  const isLegacyType = (ctx.currentTypes ?? []).includes(ctx.targetType);

  if (
    field.requiresCapability === 'ingredients' &&
    !industriesSupportIngredients(ctx.industries as string[]) &&
    !isLegacyType
  ) {
    return false;
  }
  if (
    field.requiresIndustry &&
    !ctx.industries.includes(field.requiresIndustry) &&
    (field.strictIndustry || !isLegacyType)
  ) {
    return false;
  }
  return true;
}

/**
 * QUI-1518 — `true` si el modo de cocina tiene la salida del campo: Física solo
 * papel, Virtual solo pantalla, Híbrida las dos. Igual que en la ficha.
 */
export function isBulkEditFieldKitchenAllowed(
  field: BulkEditableField,
  ctx: BulkEditFieldContext,
): boolean {
  if (field.kitchenOutput === 'screen') return ctx.kitchenMode !== 'physical';
  if (field.kitchenOutput === 'paper') return ctx.kitchenMode !== 'virtual';
  return true;
}

/** `true` si el campo aplica al tipo objetivo elegido. */
export function isBulkEditFieldTypeAllowed(
  field: BulkEditableField,
  ctx: BulkEditFieldContext,
): boolean {
  return (field.productTypes as readonly string[]).includes(ctx.targetType);
}

/**
 * Campos visibles para el tipo objetivo + industrias activas, en orden de
 * declaración. Función pura: envolverla en un `computed()` en la vista.
 */
export function getVisibleBulkEditFields(
  ctx: BulkEditFieldContext,
): readonly BulkEditableField[] {
  return (BULK_EDITABLE_FIELDS as readonly BulkEditableField[]).filter(
    (field) =>
      isBulkEditFieldKitchenAllowed(field, ctx) &&
      isBulkEditFieldTypeAllowed(field, ctx) &&
      isBulkEditFieldIndustryAllowed(field, ctx),
  );
}

/**
 * Grupos visibles con sus campos, en el orden de `BULK_EDIT_FIELD_GROUPS` (que
 * replica el orden vertical del formulario individual). Un grupo que se queda
 * sin campos NO se devuelve — así una tienda `retail` no ve la cabecera "Suite
 * Restaurante" vacía.
 *
 * Efecto esperado:
 * - `retail` → sin tipo `prepared`, sin los 4 flags de restaurante, sin bloque
 *   UoM.
 * - `restaurant` → aparecen los tres.
 */
export function getVisibleBulkEditGroups(
  ctx: BulkEditFieldContext,
): readonly BulkEditVisibleGroup[] {
  const visible = getVisibleBulkEditFields(ctx);
  const byGroup = new Map<BulkEditGroupKey, BulkEditableField[]>();

  for (const field of visible) {
    const bucket = byGroup.get(field.group);
    if (bucket) {
      bucket.push(field);
    } else {
      byGroup.set(field.group, [field]);
    }
  }

  return BULK_EDIT_FIELD_GROUPS.filter((group) => byGroup.has(group.key)).map(
    (group) => ({ ...group, fields: byGroup.get(group.key) ?? [] }),
  );
}

/**
 * Por qué un campo no aplica ahora y cómo habilitarlo, o `null` si aplica
 * (QUI-1410).
 */
export function describeBulkEditUnavailable(
  field: BulkEditableField,
  ctx: BulkEditFieldContext,
): string | null {
  if (!isBulkEditFieldIndustryAllowed(field, ctx)) {
    return missingIndustryReason(describeBulkEditIndustryRequirement(field));
  }
  if (isBulkEditFieldTypeAllowed(field, ctx)) return null;
  const selectable = getBulkEditProductTypeOptions(ctx).map((o) => o.value);
  const reachable = field.productTypes.filter((t) => selectable.includes(t));
  if (reachable.length === 0) {
    const industry = field.productTypes.includes('service')
      ? INDUSTRY_METADATA['service'].label
      : INDUSTRY_METADATA['restaurant'].label;
    return missingIndustryReason(industry);
  }
  const names = field.productTypes
    .map((type) => `«${BULK_EDIT_PRODUCT_TYPE_LABELS[type]}»`)
    .join(' y ');
  const choose = reachable
    .map((type) => `«${BULK_EDIT_PRODUCT_TYPE_LABELS[type]}»`)
    .join(' o ');
  return `Es para ${names}. Para usarla, elige ${choose} arriba, en Tipo de Producto.`;
}

function missingIndustryReason(industry: string | null): string {
  return `Tu tienda no tiene activa la industria ${industry ?? 'necesaria'}. Actívala en Configuración › General para usarla.`;
}

/**
 * Catálogo COMPLETO (QUI-1410): lo que no aplica también se devuelve, con su
 * `lockedReason`, para que se vea deshabilitado en vez de desaparecer. Dentro
 * de cada grupo va primero lo disponible, y los grupos sin nada disponible van
 * al final. Lo que no existe en el modo de cocina de la tienda no se devuelve
 * (QUI-1518).
 */
export function getBulkEditCatalogGroups(
  ctx: BulkEditFieldContext,
): readonly BulkEditVisibleGroup[] {
  const groups = BULK_EDIT_FIELD_GROUPS.map((group) => {
    const fields = (BULK_EDITABLE_FIELDS as readonly BulkEditableField[])
      .filter(
        (field) =>
          field.group === group.key && isBulkEditFieldKitchenAllowed(field, ctx),
      )
      .map((field) => {
        const lockedReason = describeBulkEditUnavailable(field, ctx);
        return lockedReason ? { ...field, lockedReason } : field;
      });
    return {
      ...group,
      fields: [
        ...fields.filter((field) => !field.lockedReason),
        ...fields.filter((field) => field.lockedReason),
      ],
    };
  });
  const usable = (group: BulkEditVisibleGroup) =>
    group.fields.some((field) => !field.lockedReason);
  return [
    ...groups.filter(usable),
    ...groups.filter((group) => !usable(group)),
  ];
}

/** Lo que «Unidad de venta» ya decide: no se cambia dos veces a la vez. */
const OWNED_BY_SALE_UNITS: ReadonlySet<BulkEditableFieldKey> = new Set([
  'pricing_type',
  'stock_uom_id',
  'purchase_uom_id',
  'purchase_to_stock_factor',
]);

export const SALE_UNITS_OWNED_REASON =
  'Ya lo define «Unidad de venta», que está activada. Desactívala para cambiarlo por separado.';

export function isOwnedBySaleUnits(
  key: BulkEditableFieldKey,
  active: ReadonlySet<BulkEditableFieldKey>,
  available: ReadonlySet<BulkEditableFieldKey>,
): boolean {
  return (
    OWNED_BY_SALE_UNITS.has(key) &&
    active.has('sale_uoms') &&
    available.has('sale_uoms')
  );
}

/** Aplica un motivo de bloqueo a los campos que lo tengan. */
export function lockBulkFields(
  groups: readonly BulkEditVisibleGroup[],
  reasonFor: (field: BulkEditableField) => string | null,
): BulkEditVisibleGroup[] {
  return groups.map((group) => ({
    ...group,
    fields: group.fields.map((field) => {
      const lockedReason = field.lockedReason ? null : reasonFor(field);
      return lockedReason ? { ...field, lockedReason } : field;
    }),
  }));
}

/** Busca un campo del registro por su clave de contrato. */
export function findBulkEditableField(
  key: BulkEditableFieldKey,
): BulkEditableField | undefined {
  return (BULK_EDITABLE_FIELDS as readonly BulkEditableField[]).find(
    (field) => field.key === key,
  );
}

/** Cabecera de un grupo por su clave. */
export function getBulkEditFieldGroup(
  key: BulkEditGroupKey,
): BulkEditFieldGroup {
  return GROUP_BY_KEY[key];
}

/**
 * Etiqueta humana de la industria/capacidad que exige un campo, para el badge
 * de motivo ("Requiere: Restaurante"). Reutiliza `INDUSTRY_METADATA`
 * (`industry-modules.constant.ts`) para no duplicar nombres de industria.
 * Devuelve `null` cuando el campo no exige ninguna.
 */
export function describeBulkEditIndustryRequirement(
  field: BulkEditableField,
): string | null {
  if (field.requiresCapability === 'ingredients') {
    return INDUSTRIES_SUPPORTING_INGREDIENTS.map(
      (industry) => INDUSTRY_METADATA[industry].label,
    ).join(' o ');
  }
  if (!field.requiresIndustry) {
    return null;
  }
  return (
    INDUSTRY_METADATA[field.requiresIndustry as StoreIndustry]?.label ??
    field.requiresIndustry
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// QUI-754 — valor de un ajuste relativo
// ─────────────────────────────────────────────────────────────────────────────

/** Texto del aviso cuando un ajuste relativo activo no tiene un valor válido. */
export const BULK_RELATIVE_VALUE_REQUIRED_MESSAGE =
  'Escribe un valor mayor que 0';

/**
 * `true` si el número de un ajuste relativo (% , monto o puntos) es válido para
 * el backend: finito y ≥ 0,01 tras redondear a 2 decimales (el DTO exige
 * `@Min(0.01)`). Vacío, negativo o 0 ⇒ `false`.
 */
export function isValidRelativeAdjustmentValue(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === '') return false;
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value)) return false;
  return Math.round(value * 100) / 100 >= 0.01;
}

/** Aviso bajo «Redondear al múltiplo de» cuando el número no es válido. */
export const BULK_ROUND_TO_INVALID_MESSAGE =
  'El redondeo debe ser mayor que 0 o quedar vacío';

/**
 * `true` si el redondeo opcional de un ajuste relativo es válido: vacío (sin
 * redondeo) o un número ≥ 0,01 tras redondear a 2 decimales (`@Min(0.01)` del
 * DTO). 0, negativo o no numérico ⇒ `false`: la página avisa y bloquea en vez
 * de omitirlo en silencio.
 */
export function isValidOptionalRoundTo(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === '') return true;
  return isValidRelativeAdjustmentValue(raw);
}

// ─────────────────────────────────────────────────────────────────────────────
// QUI-753 — «Asignar marca» sin marca elegida
// ─────────────────────────────────────────────────────────────────────────────

/** Aviso bajo el selector cuando «Asignar» está activo sin marca elegida. */
export const BULK_BRAND_REQUIRED_MESSAGE = 'Elige una marca';

/**
 * `true` si el valor `{ mode, id }` del control de marca pide «Asignar» sin
 * una marca válida. «Quitar» nunca necesita marca. La página avisa y bloquea
 * la aplicación en vez de omitir el campo en silencio.
 */
export function isMissingBulkBrand(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return true;
  const action = raw as { mode?: unknown; id?: unknown };
  if (action.mode === 'clear') return false;
  if (action.id === null || action.id === undefined || action.id === '') {
    return true;
  }
  const id = Number(action.id);
  return !Number.isInteger(id) || id <= 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// QUI-753 — «Categorías» activo sin ninguna categoría elegida
// ─────────────────────────────────────────────────────────────────────────────

/** Aviso bajo el selector cuando «Categorías» está activo sin categorías. */
export const BULK_CATEGORIES_REQUIRED_MESSAGE = 'Elige al menos una categoría';

/**
 * `true` si el valor `{ mode, ids }` del control de categorías no trae ninguna
 * categoría válida. Los tres modos (añadir, quitar, reemplazar) la necesitan:
 * sin ella `coerceBulkPriceTierAction` omitiría el campo y el resto del lote se
 * aplicaría sin avisar. La página avisa y bloquea la aplicación.
 */
export function isMissingBulkCategories(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return true;
  const ids = (raw as { ids?: unknown }).ids;
  if (!Array.isArray(ids)) return true;
  return !ids.some((id) => {
    const n = Number(id);
    return id !== null && id !== '' && Number.isInteger(n) && n > 0;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Guardas de compilación — el registro NO puede desviarse del contrato backend
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Falla la compilación si `T` no es `never`. Se usa abajo para verificar que el
 * registro cubre EXACTAMENTE las claves de `BulkEditableChangesDto`: un
 * campo de menos deja el wizard incompleto, y uno de más provoca un 400 del
 * `ValidationPipe` (`forbidNonWhitelisted: true`).
 */
type AssertNever<T extends never> = T;

/** Claves cubiertas por el registro, derivadas del literal `as const`. */
type CoveredBulkEditFieldKeys = (typeof BULK_EDITABLE_FIELDS)[number]['key'];

/** Debe ser `never`: no falta ninguna clave del contrato. */
export type _NoMissingBulkEditFields = AssertNever<
  Exclude<BulkEditableFieldKey, CoveredBulkEditFieldKeys>
>;

/** Debe ser `never`: no hay ninguna clave fuera del contrato. */
export type _NoExtraBulkEditFields = AssertNever<
  Exclude<CoveredBulkEditFieldKeys, BulkEditableFieldKey>
>;

/** T37.5 — cambiar impuestos en lista es del dueño y del contador. */
export const TAX_FIELD_LOCKED_REASON =
  'Solo el dueño o el contador pueden cambiar impuestos de varios productos.';

/** Lo que cambia los impuestos de un producto: pide el mismo permiso. */
export const BULK_TAX_FIELD_KEYS: ReadonlySet<BulkEditableFieldKey> = new Set([
  'tax_category_action',
  'iva_excluded',
  'fiscal_category_code',
]);

export function lockTaxField(
  groups: readonly BulkEditVisibleGroup[],
  canApproveTaxes: boolean,
): BulkEditVisibleGroup[] {
  if (canApproveTaxes) return [...groups];
  return lockBulkFields(groups, (field) =>
    BULK_TAX_FIELD_KEYS.has(field.key) ? TAX_FIELD_LOCKED_REASON : null,
  );
}
