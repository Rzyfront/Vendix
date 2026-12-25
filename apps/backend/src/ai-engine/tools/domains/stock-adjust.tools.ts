import {
  APPROVED_STATE_ARG,
  RegisteredTool,
  ToolPreview,
} from '../interfaces/tool.interface';
import { normalizeSearchText } from '@common/utils/search-text.util';
import {
  cleanString,
  describeError,
  toPositiveInt,
  toValidatedDto,
} from './tool-write-helpers';
import { readBack } from './read-back';
import {
  buildDiscrepancySignal,
  DISCREPANCY_ACK_PARAMETERS,
  discrepancyPreviewMessage,
  DiscrepancySignal,
  readDiscrepancyAck,
} from '../discrepancy-signal';
import {
  InventoryAdjustmentsService,
  StockAdjustmentContext,
  StockMatchProduct,
} from '../../../domains/store/inventory/adjustments/inventory-adjustments.service';
import { AdjustmentType } from '../../../domains/store/inventory/adjustments/interfaces/inventory-adjustment.interface';
import { CreateAdjustmentDto } from '../../../domains/store/inventory/adjustments/dto/create-adjustment.dto';
import {
  canEnableStockControl,
  managesInventory,
  STOCK_CONTROL_ON_EFFECT,
  stockControlBlock,
} from '../../../domains/store/inventory/adjustments/stock-control.policy';
import {
  ListMatch,
  matchProductList,
} from '../../../domains/store/inventory/adjustments/product-list-matcher';

/**
 * Existencias con el agente: `find_products` cruza una lista dictada y
 * `adjust_stock` la carga en UNA aprobación, encendiendo el control de
 * inventario donde esté apagado. Las dos hacen un número fijo de lecturas, sin
 * importar cuántos productos vengan.
 *
 * Encender y ajustar van en la misma herramienta a propósito: como dos pasos
 * de `propose_write_batch`, la vista previa del ajuste se rechazaría mientras
 * el control siguiera apagado.
 */

export interface InventoryWriteToolDeps {
  adjustmentsService: InventoryAdjustmentsService;
}

const LABEL = 'Ajuste de inventario';

/** Cuántos productos caben en una aprobación (y en una búsqueda). */
const MAX_ITEMS = 100;

const ADJUSTMENT_TYPES: readonly AdjustmentType[] = [
  'damage',
  'loss',
  'theft',
  'expiration',
  'count_variance',
  'manual_correction',
  'initial_load',
];

/**
 * Tipos de ajuste que son un CONTEO que no cuadra: la persona aún no sabe por
 * qué. Avería, pérdida, robo o vencimiento ya traen el motivo y no se guían.
 */
const COUNT_ADJUSTMENT_TYPES: readonly AdjustmentType[] = [
  'count_variance',
  'manual_correction',
];

const STOCK_SHORTAGE_CAUSES = [
  'Ventas o despachos que no se registraron en el sistema.',
  'Mercancía trasladada a otra bodega sin registrar el traslado.',
  'Devoluciones a proveedor sin registrar.',
  'Producto contado en otra variante, presentación o bodega.',
  'Averías, pérdidas o consumo interno que no se reportaron.',
  'Unidades apartadas para pedidos que no se contaron.',
];

const STOCK_SURPLUS_CAUSES = [
  'Compras o recepciones de mercancía que no se registraron.',
  'Devoluciones de clientes que no se registraron.',
  'Traslados recibidos de otra bodega sin registrar.',
  'Producto de otra variante o bodega contado aquí.',
];

const STOCK_SHORTAGE_QUESTIONS = [
  '¿Sabes a qué se debe la diferencia?',
  '¿Se vendió o despachó algo de este producto que no quedó registrado?',
  '¿Se movió mercancía a otra bodega o se devolvió a un proveedor?',
  '¿Pudo contarse junto con otra variante o presentación?',
];

const STOCK_SURPLUS_QUESTIONS = [
  '¿Sabes a qué se debe la diferencia?',
  '¿Llegó mercancía de una compra que todavía no se registró?',
  '¿Algún cliente devolvió producto o llegó un traslado de otra bodega?',
  '¿Pudo contarse aquí producto de otra variante o bodega?',
];

const STOCK_MISSING_REASON =
  'Falta el motivo de la diferencia: pregúntale a la persona, con sus palabras, a qué se debe (o si decidió continuar sin saberlo) y pásalo en discrepancy_reason. No lo inventes.';

/** Techo de `CreateAdjustmentDto.description` (@MaxLength(500)). */
const ADJUSTMENT_DESCRIPTION_MAX = 500;

type StockVariant = StockMatchProduct['product_variants'][number];

/** Producto (y variante) con su bodega resuelta y lo que hay guardado ahí. */
interface StockTarget {
  product: StockMatchProduct;
  variant: StockVariant | null;
  label: string;
  manages: boolean;
  location: { id: number; name: string } | null;
  /** Bodegas posibles cuando hay que preguntar cuál. */
  locationOptions: Array<{ id: number; name: string; onHand: number | null }>;
  hasRow: boolean;
  before: number;
  reserved: number;
  /** Unidades guardadas en las demás bodegas. */
  elsewhere: number;
  /** Alguna vez tuvo movimientos: ya no es una carga inicial. */
  moved: boolean;
}

interface StockLine extends StockTarget {
  location: { id: number; name: string };
  after: number;
  delta: number;
  type: AdjustmentType;
  unitCost: number | null;
  /** Se le enciende el control de inventario con este ajuste. */
  enable: boolean;
}

/** Línea que no se aplica, con la razón que se le muestra a la persona. */
interface SetAside {
  label: string;
  message: string;
  nextStep?: string;
}

interface StockPlan {
  isList: boolean;
  lines: StockLine[];
  aside: SetAside[];
  /** Ya tenían esa cantidad: no hay nada que cambiar. */
  same: StockLine[];
  allowOversell: boolean;
  discrepancies: StockLine[];
}

type PlanResult = { ok: true; plan: StockPlan } | ({ ok: false } & SetAside);

const key = (productId: number, variantId: number | null) =>
  `${productId}:${variantId ?? 0}`;

/** Una fila de la tarjeta: producto, bodega y si le enciende el control. */
const approvalKey = (line: StockLine) =>
  `${key(line.product.id, line.variant?.id ?? null)}:${line.location.id}${line.enable ? ':on' : ''}`;

/** Existencias que muestra la tarjeta, también las que «ya coincidían». */
function approvedStock(plan: StockPlan): Record<string, number> {
  return Object.fromEntries(
    [...plan.lines, ...plan.same].map((line) => [
      approvalKey(line),
      line.before,
    ]),
  );
}

/**
 * Aparta lo que ya no está como lo mostró la tarjeta, haya o no motivo: aplicar
 * la cantidad contada borraría la venta o la entrada que lo cambió.
 */
function setAsideChanged(
  plan: StockPlan,
  approved: Record<string, number>,
): void {
  const unchanged = (line: StockLine) => {
    const shown = approved[approvalKey(line)];
    if (shown === line.before) return true;
    plan.aside.push({
      label: line.label,
      message:
        shown === undefined
          ? `"${line.label}" cambió después de aprobar: su bodega o su control de inventario ya no son los de la tarjeta.`
          : `"${line.label}" cambió después de aprobar: la tarjeta mostraba ${shown} y ahora hay ${line.before}. Confirma cuántas quedan.`,
    });
    return false;
  };
  plan.lines = plan.lines.filter(unchanged);
  plan.same = plan.same.filter(unchanged);
  plan.discrepancies = plan.discrepancies.filter((line) =>
    plan.lines.includes(line),
  );
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toolError(message: string, nextStep?: string): string {
  return JSON.stringify({
    error: message,
    ...(nextStep && { next_step: nextStep }),
  });
}

function productLabel(
  product: Pick<StockMatchProduct, 'name' | 'sku'>,
  variant: Pick<StockVariant, 'id' | 'name' | 'sku'> | null,
): string {
  const base = product.sku ? `${product.name} (${product.sku})` : product.name;
  return variant
    ? `${base} — ${variant.name ?? variant.sku ?? `variante ${variant.id}`}`
    : base;
}

/** Existencias y bodega de un producto dentro del contexto ya cargado. */
function resolveTarget(
  context: StockAdjustmentContext,
  product: StockMatchProduct,
  variant: StockVariant | null,
  locationId: number | null,
): StockTarget {
  const variantId = variant?.id ?? null;
  const nameOf = new Map(context.locations.map((row) => [row.id, row]));
  const all = context.levels.filter(
    (row) =>
      row.product_id === product.id &&
      (row.product_variant_id ?? null) === variantId,
  );
  const active = context.locations.filter((row) => row.is_active !== false);
  const inUse = all.filter(
    (row) => nameOf.get(row.location_id)?.is_active !== false,
  );
  const rows = inUse.length ? inUse : all;

  let chosen = locationId;
  let locationOptions: StockTarget['locationOptions'] = [];
  if (!chosen) {
    if (rows.length === 1) chosen = rows[0].location_id;
    else if (!rows.length && active.length === 1) chosen = active[0].id;
    else {
      locationOptions = rows.length
        ? rows.map((row) => ({
            id: row.location_id,
            name: nameOf.get(row.location_id)?.name ?? 'bodega',
            onHand: Number(row.quantity_on_hand ?? 0),
          }))
        : active.map((row) => ({ id: row.id, name: row.name, onHand: null }));
    }
  }
  const row = chosen
    ? all.find((level) => level.location_id === chosen)
    : undefined;
  return {
    product,
    variant,
    label: productLabel(product, variant),
    manages: managesInventory(product, variant),
    location: chosen
      ? { id: chosen, name: nameOf.get(chosen)?.name ?? 'bodega' }
      : null,
    locationOptions,
    hasRow: !!row,
    before: Number(row?.quantity_on_hand ?? 0),
    reserved: Number(row?.quantity_reserved ?? 0),
    elsewhere: all
      .filter((level) => level.location_id !== chosen)
      .reduce((sum, level) => sum + Number(level.quantity_on_hand ?? 0), 0),
    moved: context.movements.some(
      (movement) =>
        movement.product_id === product.id &&
        (movement.product_variant_id ?? null) === variantId,
    ),
  };
}

/** Por qué no se le puede encender el control; `null` si se puede. */
function enableProblem(
  context: StockAdjustmentContext,
  product: StockMatchProduct,
  variant: StockVariant | null,
): string | null {
  const block = stockControlBlock(product);
  if (block) return block.message;
  if (!canEnableStockControl()) {
    return 'no maneja inventario y tu rol no permite encender ese control: pídelo a alguien que pueda editar productos';
  }
  const reserved = context.reservations.some(
    (row) =>
      row.product_id === product.id &&
      (!variant || row.product_variant_id === variant.id),
  );
  return reserved
    ? 'no maneja inventario y tiene unidades apartadas en ventas, separados, traslados o remisiones: hay que entregarlas o liberarlas antes de encender el control'
    : null;
}

/** Carga inicial, conteo o el motivo que dio la persona. */
function resolveType(
  requested: AdjustmentType | null,
  target: StockTarget,
  after: number,
): AdjustmentType {
  const entry = target.before === 0 && after > 0;
  if (requested === 'initial_load') {
    return entry ? 'initial_load' : 'count_variance';
  }
  if (!requested || COUNT_ADJUSTMENT_TYPES.includes(requested)) {
    // Sin ficha en la bodega, la única entrada posible es la carga inicial; y
    // desde cero, lo que apenas empieza a controlarse entra con su costo.
    if (entry && (!target.hasRow || !target.moved || !target.manages)) {
      return 'initial_load';
    }
  }
  return requested ?? 'manual_correction';
}

/**
 * Diferencia grande: al menos 5 unidades y el 30 % de lo que había. La carga
 * inicial no cuenta: ahí no había nada con qué comparar.
 */
function isLargeDifference(line: StockLine): boolean {
  const gap = Math.abs(line.delta);
  return (
    line.type !== 'initial_load' &&
    gap >= 5 &&
    gap >= Math.abs(line.before) * 0.3
  );
}

/**
 * Dónde no cuadraría lo contado con el sistema, con la misma regla con la que
 * `adjust_stock` pide el motivo. Sin bodega elegida, mira cada una posible.
 */
function countMismatches(target: StockTarget, quantity: number): string[] {
  if (!target.manages) return [];
  const places = target.location
    ? [{ name: null, before: target.before, hasRow: target.hasRow }]
    : target.locationOptions.map((row) => ({
        name: row.name,
        before: row.onHand ?? 0,
        hasRow: row.onHand !== null,
      }));
  return places
    .filter(
      ({ before, hasRow }) =>
        before !== quantity &&
        resolveType(null, { ...target, before, hasRow }, quantity) !==
          'initial_load',
    )
    .map(
      ({ name, before }) =>
        `${target.label}${name ? ` en ${name}` : ''} (sistema ${before}, contado ${quantity})`,
    );
}

/** Señal de conteo que no cuadra, para el ajuste de un solo producto. */
function stockDiscrepancy(line: StockLine): DiscrepancySignal {
  const shortage = line.delta < 0;
  return buildDiscrepancySignal({
    process: 'inventory_count',
    unit: 'unidades',
    expected: line.before,
    actual: line.after,
    tolerance: 0,
    subject: `${line.label} en ${line.location.name}`,
    causes_to_check: shortage ? STOCK_SHORTAGE_CAUSES : STOCK_SURPLUS_CAUSES,
    reads_to_run: [
      'get_stock_movements',
      'get_stock_levels',
      'list_purchase_orders',
      'list_orders',
    ],
    guide_questions: shortage
      ? STOCK_SHORTAGE_QUESTIONS
      : STOCK_SURPLUS_QUESTIONS,
  });
}

/** En una lista hay un solo motivo para todas las diferencias del conteo. */
function listDiscrepancyMessage(lines: StockLine[]): string {
  const shown = lines
    .slice(0, 20)
    .map(
      (line) => `${line.label}: sistema ${line.before}, contado ${line.after}`,
    )
    .join('; ');
  const more = lines.length > 20 ? ` y ${lines.length - 20} más` : '';
  return `${plural(lines.length, 'cantidad no coincide', 'cantidades no coinciden')} con el sistema: ${shown}${more}. Pregunta UNA sola vez a qué se deben (un motivo general sirve para todo el conteo; también vale continuar sin saberlo) y reintenta la lista completa con discrepancy_reviewed=true y discrepancy_reason. No investigues producto por producto salvo que la persona lo pida.`;
}

function controlEffect(plan: Pick<StockPlan, 'allowOversell'>): string {
  return `${STOCK_CONTROL_ON_EFFECT} ${
    plan.allowOversell
      ? 'La tienda permite sobreventa, así que se podrá seguir vendiendo aunque no queden existencias.'
      : 'Sin existencias dejará de venderse, porque la tienda no permite sobreventa.'
  }`;
}

/** Costo con el que entra una carga inicial (misma cascada del servicio). */
function entryCost(line: StockLine): number {
  if (line.unitCost !== null) return line.unitCost;
  const variantCost = Number(line.variant?.cost_price ?? 0);
  return variantCost > 0 ? variantCost : Number(line.product.cost_price ?? 0);
}

const quantityText = (line: StockTarget, quantity: number) => {
  const unit = line.product.stock_uom?.code;
  return unit ? `${quantity} ${unit}` : String(quantity);
};

export function createInventoryWriteTools(
  deps: InventoryWriteToolDeps,
): RegisteredTool[] {
  const { adjustmentsService } = deps;

  /**
   * Resuelve la lista contra la base. La corre la vista previa para proponer y
   * la vuelve a correr el handler para aplicar: son dos lecturas distintas del
   * mundo, a propósito.
   */
  async function resolvePlan(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<PlanResult> {
    const fail = (
      message: string,
      nextStep?: string,
      label = LABEL,
    ): PlanResult => ({ ok: false, label, message, nextStep });

    if (!storeId) {
      return fail(
        'Sin tienda en contexto: el inventario se ajusta siempre dentro de una tienda.',
      );
    }
    const isList = Array.isArray(args.items) && args.items.length > 0;
    const items: Array<Record<string, any>> = isList ? args.items : [args];
    if (items.length > MAX_ITEMS) {
      return fail(
        `Caben hasta ${MAX_ITEMS} productos por aprobación y llegaron ${items.length}.`,
        `Parte la lista en grupos de ${MAX_ITEMS} y propón el primero.`,
      );
    }
    const productIds = items
      .map((item) => toPositiveInt(item?.product_id))
      .filter((id): id is number => id !== null);
    if (!productIds.length) {
      return fail(
        'product_id inválido.',
        'Usa find_products con los nombres para obtener los product_id antes de ajustar existencias.',
      );
    }

    const context =
      await adjustmentsService.loadStockAdjustmentContextForAgent(productIds);
    const productById = new Map(context.products.map((row) => [row.id, row]));
    const plan: StockPlan = {
      isList,
      lines: [],
      aside: [],
      same: [],
      allowOversell: context.allowOversell,
      discrepancies: [],
    };
    // Bodegas pedidas para cada producto. Dos veces el mismo producto solo vale
    // si cada una dice una bodega distinta.
    const places = new Map<string, Array<number | null>>();
    for (const item of items) {
      const id = key(
        Number(item?.product_id),
        toPositiveInt(item?.product_variant_id),
      );
      places.set(id, [
        ...(places.get(id) ?? []),
        toPositiveInt(item?.location_id ?? args.location_id),
      ]);
    }
    const isRepeated = (line: StockLine) => {
      const asked =
        places.get(key(line.product.id, line.variant?.id ?? null)) ?? [];
      return (
        asked.length > 1 &&
        (asked.includes(null) || new Set(asked).size < asked.length)
      );
    };

    for (const item of items) {
      const outcome = planItem(context, productById, args, item ?? {});
      if ('message' in outcome) {
        plan.aside.push(outcome);
        continue;
      }
      if (isRepeated(outcome)) {
        if (!plan.aside.some((row) => row.label === outcome.label)) {
          plan.aside.push({
            label: outcome.label,
            message: `"${outcome.label}" viene repetido en la lista.`,
            nextStep:
              'Pregunta cuál cantidad vale o si se suman; si son bodegas distintas, manda cada una con su location_id.',
          });
        }
        continue;
      }
      if (outcome.delta === 0 && !outcome.enable) {
        plan.same.push(outcome);
        if (!isList) {
          return fail(
            `"${outcome.label}" ya tiene ${outcome.before} unidades en ${outcome.location.name}: el ajuste no cambiaría nada.`,
            'Confirma con el usuario cuál es la cantidad física real que contó.',
            outcome.label,
          );
        }
        continue;
      }
      plan.lines.push(outcome);
    }

    // El mismo producto en dos bodegas: cada fila dice la suya, y lo que se
    // ajusta en la otra no es algo «guardado en otras bodegas».
    const byProduct = new Map<string, StockLine[]>();
    for (const line of plan.lines) {
      const id = key(line.product.id, line.variant?.id ?? null);
      byProduct.set(id, [...(byProduct.get(id) ?? []), line]);
    }
    for (const same of byProduct.values()) {
      if (same.length < 2) continue;
      const adjusted = same.reduce((sum, line) => sum + line.before, 0);
      for (const line of same) {
        line.elsewhere -= adjusted - line.before;
        line.label = `${line.label} en ${line.location.name}`;
      }
    }

    if (!plan.lines.length) {
      if (plan.aside.length === 1) return { ok: false, ...plan.aside[0] };
      if (!plan.aside.length) {
        return fail(
          'Todas las cantidades ya coinciden: no hay nada que cambiar.',
        );
      }
      return fail(
        `No se puede proponer el ajuste: ${plan.aside
          .slice(0, 20)
          .map((row) => row.message)
          .join(' ')}${
          plan.aside.length > 20 ? ` Y ${plan.aside.length - 20} más.` : ''
        }`,
        'Resuelve TODAS estas dudas con la persona en un solo mensaje y vuelve a llamar una vez con la lista completa.',
      );
    }
    plan.discrepancies = plan.lines.filter(
      (line) =>
        !line.enable &&
        line.delta !== 0 &&
        COUNT_ADJUSTMENT_TYPES.includes(line.type),
    );
    return { ok: true, plan };
  }

  /** Una línea lista para aplicar, o la razón por la que se aparta. */
  function planItem(
    context: StockAdjustmentContext,
    productById: Map<number, StockMatchProduct>,
    common: Record<string, any>,
    item: Record<string, any>,
  ): StockLine | SetAside {
    const productId = toPositiveInt(item.product_id);
    if (!productId) return { label: LABEL, message: 'product_id inválido.' };
    const product = productById.get(productId);
    if (!product) {
      return {
        label: LABEL,
        message: `No existe un producto con id ${productId} en esta tienda.`,
        nextStep:
          'Usa find_products con el nombre, el SKU o el código de barras.',
      };
    }
    const baseLabel = productLabel(product, null);
    if (product.state === 'archived') {
      return {
        label: baseLabel,
        message: `"${product.name}" fue eliminado: no se le puede ajustar el inventario.`,
        nextStep:
          'Un producto eliminado no se reactiva; si se necesita, créalo de nuevo.',
      };
    }

    const variants = product.product_variants ?? [];
    const variantId = toPositiveInt(item.product_variant_id);
    // QUI-486: escribir stock con `variant_id` nulo en un producto CON
    // variantes crea una fila base huérfana que nadie puede vender.
    if (variants.length && !variantId) {
      const options = variants
        .slice(0, 10)
        .map((row) => `${row.name ?? row.sku ?? row.id} (id ${row.id})`)
        .join('; ');
      return {
        label: baseLabel,
        message: `"${product.name}" maneja ${variants.length} variante(s): el ajuste va sobre una variante concreta, no sobre el producto. Opciones: ${options}.`,
        nextStep:
          'Pregunta al usuario cuál variante y repite el ajuste con su product_variant_id.',
      };
    }
    const variant = variantId
      ? (variants.find((row) => row.id === variantId) ?? null)
      : null;
    if (variantId && !variant) {
      return {
        label: baseLabel,
        message: `La variante ${variantId} no pertenece a "${product.name}".`,
        nextStep:
          'Usa find_products o get_product para ver las variantes válidas y sus product_variant_id.',
      };
    }
    const label = productLabel(product, variant);

    const rawType = cleanString(item.adjustment_type ?? common.adjustment_type);
    if (rawType && !ADJUSTMENT_TYPES.includes(rawType as AdjustmentType)) {
      return {
        label,
        message: `adjustment_type "${rawType}" no existe. Valores válidos: ${ADJUSTMENT_TYPES.join(', ')}.`,
      };
    }
    const unitCost = toNumberOrNull(item.unit_cost);
    if (unitCost !== null && unitCost < 0) {
      return {
        label,
        message: `El costo de "${label}" no puede ser negativo.`,
      };
    }

    const manages = managesInventory(product, variant);
    const blocked = manages ? null : enableProblem(context, product, variant);
    if (blocked) return { label, message: `"${label}" ${blocked}.` };

    const requestedLocation = item.location_id ?? common.location_id;
    const locationId = toPositiveInt(requestedLocation);
    if (
      requestedLocation &&
      !context.locations.some((row) => row.id === locationId)
    ) {
      return {
        label,
        message: `La bodega ${requestedLocation} no existe en esta tienda.`,
        nextStep: 'Usa get_inventory_locations para ver las bodegas.',
      };
    }
    const target = resolveTarget(context, product, variant, locationId);
    if (!target.location) {
      if (!target.locationOptions.length) {
        return {
          label,
          message: 'La tienda no tiene ninguna bodega activa.',
          nextStep: 'Hay que crear una bodega antes de cargar existencias.',
        };
      }
      const options = target.locationOptions
        .map(
          (row) =>
            `${row.name} (id ${row.id}${row.onHand === null ? '' : `, ${row.onHand} u.`})`,
        )
        .join('; ');
      return {
        label,
        message:
          target.locationOptions[0].onHand === null
            ? `Falta saber en qué bodega entra "${label}": ${options}.`
            : `"${label}" tiene existencias en ${target.locationOptions.length} bodegas: ${options}.`,
        nextStep:
          'Pregunta UNA sola vez en cuál bodega se hizo el ajuste y repite la llamada con ese location_id para toda la lista.',
      };
    }

    const change = toNumberOrNull(item.quantity_change);
    const after =
      toNumberOrNull(item.quantity_after) ??
      (change === null ? null : target.before + change);
    if (after === null || !Number.isInteger(after) || after < 0) {
      return {
        label,
        message:
          change !== null && after !== null && after < 0
            ? `De "${label}" solo hay ${target.before} en ${target.location.name}: no se pueden sacar ${Math.abs(change)}.`
            : `Falta la cantidad de "${label}": quantity_after es un número entero mayor o igual a cero, el total físico que queda en la bodega.`,
      };
    }
    const type = resolveType(
      (rawType as AdjustmentType) ?? null,
      target,
      after,
    );
    if (!target.hasRow && type !== 'initial_load' && after !== target.before) {
      return {
        label,
        message: `"${label}" no tiene existencias registradas en ${target.location.name}: no hay nada que dar de baja ahí.`,
        nextStep: 'Usa get_stock_levels para ver en qué bodega sí tiene.',
      };
    }
    return {
      ...target,
      location: target.location,
      after,
      delta: after - target.before,
      type,
      unitCost,
      enable: !manages,
    };
  }

  /** Avisos que la persona debe leer antes de aprobar. */
  function planWarnings(plan: StockPlan): string[] {
    const { lines } = plan;
    const names = (rows: StockLine[]) =>
      rows.length > 5
        ? plural(rows.length, 'producto', 'productos')
        : rows.map((row) => row.label).join(', ');
    const warnings: string[] = [];

    const large = lines.filter(isLargeDifference);
    if (large.length) {
      warnings.push(
        `${large.length === 1 ? 'Diferencia grande' : `${large.length} diferencias grandes`}, revisa antes de aprobar: ${large
          .slice(0, 10)
          .map((line) => `${line.label} (${line.before} → ${line.after})`)
          .join(
            ', ',
          )}${large.length > 10 ? ` y ${large.length - 10} más` : ''}.`,
      );
    }

    const enabled = lines.filter((line) => line.enable);
    if (enabled.length) {
      warnings.push(
        `Se enciende el control de inventario en ${names(enabled)}. ${controlEffect(plan)}`,
      );
      const elsewhere = enabled.filter((line) => line.elsewhere !== 0);
      if (elsewhere.length) {
        warnings.push(
          `Vuelven a contar las existencias que ya estaban guardadas en otras bodegas: ${elsewhere
            .slice(0, 10)
            .map((line) => `${line.label} (${line.elsewhere})`)
            .join(', ')}.`,
        );
      }
    }
    const short = lines.filter((line) => line.after < line.reserved);
    if (short.length === 1) {
      warnings.push(
        `Quedarían ${short[0].reserved} unidades reservadas para pedidos con solo ${short[0].after} en físico${plan.isList ? ` de ${short[0].label}` : ''}: algún pedido no se va a poder despachar.`,
      );
    } else if (short.length) {
      warnings.push(
        `Quedan menos unidades que las reservadas para pedidos en ${names(short)}: algún pedido no se va a poder despachar.`,
      );
    }
    const lost = lines.reduce((sum, line) => sum - Math.min(line.delta, 0), 0);
    if (lost > 0) {
      warnings.push(
        `Se dan de baja ${lost} unidades; el costo de esa mercancía se lleva a resultados en el asiento contable.`,
      );
    }
    const free = lines.filter(
      (line) => line.type === 'initial_load' && entryCost(line) === 0,
    );
    if (free.length) {
      warnings.push(
        `Entran con costo 0, porque no tienen costo registrado: ${names(free)}. Si sabes el costo, dilo antes de aprobar.`,
      );
    }
    if (plan.aside.length) {
      warnings.push(
        `No se incluyen (${plan.aside.length}): ${plan.aside
          .slice(0, 20)
          .map((row) => row.message)
          .join(' ')}${
          plan.aside.length > 20 ? ` Y ${plan.aside.length - 20} más.` : ''
        }`,
      );
    }
    return warnings;
  }

  function typeSummary(plan: StockPlan): string {
    if (!plan.isList) {
      const [line] = plan.lines;
      return line.type === 'initial_load'
        ? `Carga inicial en ${line.location.name}: +${line.delta} unidades.`
        : `Ajuste de tipo "${line.type}" en ${line.location.name}: ${line.delta > 0 ? '+' : ''}${line.delta} unidades.`;
    }
    const initial = plan.lines.filter((l) => l.type === 'initial_load').length;
    const places = new Set(plan.lines.map((line) => line.location.name));
    return [
      `${plural(plan.lines.length, 'producto', 'productos')} en ${[...places].join(', ')}`,
      initial ? `${plural(initial, 'carga inicial', 'cargas iniciales')}` : '',
      plan.same.length
        ? `${plural(plan.same.length, 'ya coincidía', 'ya coincidían')} y no ${plan.same.length === 1 ? 'cambia' : 'cambian'}: ${plan.same.map((line) => `${line.label} (${line.before})`).join(', ')}`
        : '',
    ]
      .filter(Boolean)
      .join('; ')
      .concat('.');
  }

  /** Falta el motivo de las diferencias: qué se le dice al modelo. */
  function missingReason(
    plan: StockPlan,
    ack: { reviewed: boolean; reason: string | null },
  ): { message: string; discrepancy?: DiscrepancySignal } | null {
    if (!plan.discrepancies.length) return null;
    if (plan.isList) {
      return ack.reason
        ? null
        : { message: listDiscrepancyMessage(plan.discrepancies) };
    }
    if (ack.reviewed && ack.reason) return null;
    const discrepancy = stockDiscrepancy(plan.discrepancies[0]);
    return {
      message: ack.reviewed
        ? STOCK_MISSING_REASON
        : discrepancyPreviewMessage(discrepancy),
      discrepancy,
    };
  }

  const quantityChangeNote =
    'Alternativa a quantity_after cuando la persona dice cuánto entró o salió («se dañaron 3» = -3) y no cuánto quedó.';

  return [
    {
      name: 'adjust_stock',
      version: '1',
      domain: 'inventory',
      requiresConfirmation: true,
      description:
        'Cambia las existencias en una bodega, de uno o de hasta 100 productos en UNA sola aprobación (items): es la única forma de hacerlo. Úsala para «llegaron a mi bodega 24 gaseosas que no estaban cargadas» o «se dañaron 3», y para carga inicial, conteo físico, avería, pérdida, robo o vencimiento. No la uses para mercancía comprada a un proveedor (approve_receive_purchase_order) ni para moverla entre bodegas (create_stock_transfer). Requiere permiso de ajustar inventario; para dar de baja debe haber existencias registradas en esa bodega, y si la tienda exige aprobación de ajustes queda pendiente hasta aprobarse. Si el producto no maneja inventario, la misma aprobación le enciende el control: no hay que editarlo antes. Para una lista, llama primero a find_products una vez con todos los nombres y luego esta una vez con todos los items, nunca producto por producto. Lo que no puede llevar existencias (servicios, combos, platos preparados) o tiene dudas se aparta con su razón y lo demás se puede aprobar. Si un conteo no cuadra con el sistema, pide el motivo antes de proponer: en una lista basta uno general. Devuelve lo aplicado (antes y después), lo pendiente y lo que no cambió, con auditoría, costo y asiento contable. Ejemplo: {"items": [{"product_id": 1, "quantity_after": 24}], "reason": "Conteo de bebidas"}',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_ITEMS,
            description:
              'Lista de productos a ajustar juntos. Con items no se usan product_id ni quantity_after de afuera; location_id, adjustment_type y reason de afuera valen para toda la lista.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number', description: 'ID del producto.' },
                product_variant_id: {
                  type: 'number',
                  description: 'Obligatorio si el producto tiene variantes.',
                },
                quantity_after: {
                  type: 'number',
                  description: 'Total físico que queda en la bodega.',
                },
                quantity_change: {
                  type: 'number',
                  description: quantityChangeNote,
                },
                unit_cost: {
                  type: 'number',
                  description:
                    'Costo por unidad, solo para carga inicial y si la persona lo dijo.',
                },
                adjustment_type: {
                  type: 'string',
                  enum: ADJUSTMENT_TYPES,
                  description: 'Motivo de esta línea (opcional).',
                },
                location_id: {
                  type: 'number',
                  description: 'Bodega de esta línea, si es distinta.',
                },
              },
              required: ['product_id'],
            },
          },
          product_id: {
            type: 'number',
            description: 'ID del producto, para ajustar uno solo.',
          },
          quantity_after: {
            type: 'number',
            description:
              'Unidades que quedan físicamente en la bodega DESPUÉS del ajuste (el conteo real), no la diferencia. Entero, mayor o igual a cero.',
          },
          quantity_change: { type: 'number', description: quantityChangeNote },
          location_id: {
            type: 'number',
            description:
              'Bodega donde está la mercancía. Se omite si la tienda o el producto solo tiene una; si no, es obligatorio.',
          },
          product_variant_id: {
            type: 'number',
            description:
              'Variante a ajustar. Obligatorio cuando el producto maneja variantes.',
          },
          unit_cost: {
            type: 'number',
            description:
              'Costo por unidad, solo para carga inicial. Si se omite se usa el costo del producto.',
          },
          adjustment_type: {
            type: 'string',
            enum: ADJUSTMENT_TYPES,
            description:
              'initial_load (carga inicial), count_variance (conteo), damage (avería), loss (pérdida), theft (robo), expiration (vencimiento), manual_correction (corrección). Si se omite se decide solo: carga inicial si nunca tuvo existencias, corrección si ya tenía.',
          },
          reason: {
            type: 'string',
            description:
              'Descripción libre para la traza de auditoría. Recomendado: quién contó, cuándo, qué pasó.',
          },
          ...DISCREPANCY_ACK_PARAMETERS,
        },
      },
      discovery: {
        examples: [
          {
            intent: 'Conteo de varias bebidas dictado por el dueño',
            arguments: {
              items: [
                { product_id: 1, quantity_after: 24 },
                { product_id: 2, quantity_after: 12 },
              ],
              reason: 'Conteo de bebidas',
            },
          },
        ],
        dependencies: ['find_products'],
      },
      requiredPermissions: ['store:inventory:adjustments:create'],
      preview: async (args, context): Promise<ToolPreview> => {
        const resolved = await resolvePlan(args, context.store_id);
        if (!resolved.ok) {
          return {
            status: 'error',
            target: resolved.label,
            changes: [],
            message: [resolved.message, resolved.nextStep]
              .filter(Boolean)
              .join(' '),
            domain: 'inventory',
          };
        }
        const { plan } = resolved;
        const target = plan.isList
          ? plural(plan.lines.length, 'producto', 'productos')
          : plan.lines[0].label;
        const ack = readDiscrepancyAck(args);
        const missing = missingReason(plan, ack);
        if (missing) {
          return {
            status: 'error',
            target,
            changes: [],
            domain: 'inventory',
            ...missing,
          };
        }

        const warnings = planWarnings(plan);
        const changes: ToolPreview['changes'] = plan.isList
          ? // Las diferencias grandes van de primeras: en 100 filas se perderían.
            [
              ...plan.lines.filter(isLargeDifference),
              ...plan.lines.filter((line) => !isLargeDifference(line)),
            ].map((line) => ({
              field: `quantity_on_hand:${key(line.product.id, line.variant?.id ?? null)}:${line.location.id}`,
              label: line.label,
              from: quantityText(line, line.before),
              to: [
                quantityText(line, line.after),
                line.enable ? '(enciende el control de inventario)' : '',
                isLargeDifference(line)
                  ? `⚠ diferencia grande: ${line.delta > 0 ? '+' : ''}${line.delta}`
                  : '',
              ]
                .filter(Boolean)
                .join(' '),
            }))
          : [
              {
                field: 'quantity_on_hand',
                label: `Existencias en ${plan.lines[0].location.name}`,
                from: plan.lines[0].before,
                to: plan.lines[0].after,
              },
              ...(plan.lines[0].enable
                ? [
                    {
                      field: 'track_inventory',
                      label: 'Control de inventario',
                      from: 'Apagado',
                      to: 'Encendido',
                    },
                  ]
                : []),
            ];
        if (plan.discrepancies.length && ack.reason) {
          changes.push({
            field: 'discrepancy_reason',
            label: 'Motivo de la diferencia',
            from: null,
            to: ack.reason,
          });
        }
        return {
          status: warnings.length ? 'warning' : 'ok',
          target,
          changes,
          message: [typeSummary(plan), ...warnings].join(' '),
          domain: 'inventory',
          affectedRecords: plan.lines.length,
          approvedState: approvedStock(plan),
        };
      },
      handler: async (args, context) => {
        try {
          if (!context.organization_id || !context.user_id) {
            return toolError(
              'Falta el contexto de organización o de usuario: un ajuste de inventario tiene que quedar firmado por quien lo hace.',
            );
          }
          // Re-verificación completa contra la base: entre la propuesta y esta
          // llamada pudo venderse, entrar mercancía o moverse la bodega.
          const resolved = await resolvePlan(args, context.store_id);
          if (!resolved.ok) {
            return toolError(resolved.message, resolved.nextStep);
          }
          const { plan } = resolved;
          const approved = args[APPROVED_STATE_ARG];
          if (approved) setAsideChanged(plan, approved);
          if (!plan.lines.length) {
            return toolError(
              `No se cambió nada: ${plan.aside.map((row) => row.message).join(' ')}`,
              'Pregunta en un solo mensaje cuántas quedan y propón de nuevo SOLO esos productos.',
            );
          }
          const ack = readDiscrepancyAck(args);
          const missing = missingReason(plan, ack);
          if (missing) {
            return JSON.stringify({
              error: missing.message,
              ...(missing.discrepancy && { discrepancy: missing.discrepancy }),
              next_step:
                'Reintenta con discrepancy_reviewed=true y el motivo en discrepancy_reason.',
            });
          }
          return await applyPlan(plan, args, ack.reason, context.signal);
        } catch (error) {
          const { message } = describeError(error);
          return toolError(
            `No se pudo registrar el ajuste: ${message}`,
            'Verifica con get_stock_levels que la bodega y la variante sean las correctas.',
          );
        }
      },
    },
    findProductsTool(adjustmentsService),
  ];

  /**
   * Aplica línea por línea. NO es atómico: cada ajuste abre su transacción
   * (con el encendido adentro), así que se informa qué quedó y qué no.
   */
  async function applyPlan(
    plan: StockPlan,
    args: Record<string, any>,
    ackReason: string | null,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const baseReason = cleanString(args.reason);
    const applied: Array<{ line: StockLine; data: Record<string, unknown> }> =
      [];
    const pending: SetAside[] = [];
    const failed: SetAside[] = [];

    for (const line of plan.lines) {
      if (signal?.aborted) {
        failed.push({
          label: line.label,
          message: 'no se alcanzó a aplicar: se interrumpió la operación',
        });
        continue;
      }
      try {
        applied.push({ line, data: await applyLine(line) });
      } catch (error) {
        const { code, message } = describeError(error);
        (code === 'WORKFLOW_APPROVAL_PENDING' ? pending : failed).push({
          label: line.label,
          message,
        });
      }
    }

    async function applyLine(
      line: StockLine,
    ): Promise<Record<string, unknown>> {
      const ids = {
        product_id: line.product.id,
        product_variant_id: line.variant?.id ?? null,
      };
      if (line.delta === 0) {
        await adjustmentsService.enableInventoryControl(ids);
        return {
          ...ids,
          location_id: line.location.id,
          location: line.location.name,
          quantity_before: line.before,
          quantity_after: line.after,
          quantity_change: 0,
          manages_inventory: true,
          inventory_control_enabled: true,
        };
      }
      const description =
        plan.discrepancies.includes(line) && ackReason
          ? baseReason
            ? `${baseReason} — Motivo de la diferencia: ${ackReason}`
            : ackReason
          : (baseReason ?? 'Ajuste registrado por el asistente IA');
      // `organization_id` y `created_by_user_id` los resuelve el servicio del
      // contexto de la petición; no se aceptan en el DTO.
      const checked = toValidatedDto(CreateAdjustmentDto, {
        product_id: line.product.id,
        ...(line.variant ? { product_variant_id: line.variant.id } : {}),
        location_id: line.location.id,
        type: line.type,
        quantity_after: line.after,
        ...(line.type === 'initial_load' && line.unitCost !== null
          ? { unit_cost: line.unitCost }
          : {}),
        description: description.slice(0, ADJUSTMENT_DESCRIPTION_MAX),
        ...(line.enable ? { enable_inventory_control: true } : {}),
      });
      if (!checked.ok) throw new Error(checked.message);
      const adjustment = await adjustmentsService.createAdjustment(
        checked.dto,
        { expectedQuantityBefore: line.before },
      );
      return {
        adjustment_id: adjustment.id,
        product_id: adjustment.product_id,
        product_variant_id: adjustment.product_variant_id,
        location_id: adjustment.location_id,
        location: line.location.name,
        type: adjustment.adjustment_type,
        quantity_before: adjustment.quantity_before,
        quantity_after: adjustment.quantity_after,
        quantity_change: adjustment.quantity_change,
        manages_inventory: true,
        inventory_control_enabled: line.enable,
      };
    }

    const list = (rows: SetAside[]) =>
      rows.map((row) => `${row.label}: ${row.message}`);
    if (!applied.length) {
      const rows = [...pending, ...failed];
      return JSON.stringify({
        error: `${pending.length ? 'El ajuste no se aplicó todavía' : 'No se pudo registrar el ajuste'}: ${list(rows).join('; ')}`,
        next_step: pending.length
          ? 'Dile a la persona que quedó esperando aprobación; al aprobarse se aplica solo. No lo repitas.'
          : 'Verifica con get_stock_levels que la bodega y la variante sean las correctas.',
      });
    }

    const enabled = applied.filter((row) => row.line.enable).length;
    // Una sola lectura para todo lo aplicado; cadenas cortas por el recorte.
    const relectura = await readBack(
      () =>
        adjustmentsService.loadStockAdjustmentContextForAgent(
          applied.map(({ line }) => line.product.id),
        ),
      (fresh) => {
        const sinControl: string[] = [];
        const existencias = applied.map(({ line }) => {
          const variantId = line.variant?.id ?? null;
          const id = variantId
            ? `${line.product.id}/${variantId}`
            : `${line.product.id}`;
          const product = fresh.products.find(
            (row) => row.id === line.product.id,
          );
          const variant =
            product?.product_variants?.find((row) => row.id === variantId) ??
            null;
          if (!product || !managesInventory(product, variant)) {
            sinControl.push(id);
          }
          const level = fresh.levels.find(
            (row) =>
              row.product_id === line.product.id &&
              (row.product_variant_id ?? null) === variantId &&
              row.location_id === line.location.id,
          );
          const quantity = level?.quantity_on_hand;
          return `${id}: ${quantity === null || quantity === undefined ? null : Number(quantity)}`;
        });
        return { existencias, sin_control_de_inventario: sinControl };
      },
      'get_stock_levels',
    );
    if (!plan.isList) {
      const [{ line, data }] = applied;
      return JSON.stringify({
        summary: `${line.label}: ${data.quantity_before} → ${data.quantity_after} unidades en ${line.location.name}.${enabled ? ' Se le encendió el control de inventario.' : ''}`,
        ...relectura,
        data,
        note:
          line.delta === 0
            ? 'La cantidad ya era esa: solo se encendió el control de inventario.'
            : 'El ajuste quedó registrado con traza de auditoría y, si la mercancía tiene costo, con su asiento contable.',
      });
    }
    return JSON.stringify({
      summary: [
        `${applied.length} de ${plan.lines.length} productos quedaron con su cantidad y manejando inventario`,
        enabled ? `a ${enabled} se les encendió el control` : '',
        pending.length ? `${pending.length} esperan aprobación` : '',
        failed.length ? `${failed.length} fallaron y NO cambiaron` : '',
        plan.aside.length
          ? `${plan.aside.length} ${plan.aside.length === 1 ? 'se apartó y NO cambió' : 'se apartaron y NO cambiaron'}`
          : '',
      ]
        .filter(Boolean)
        .join('; ')
        .concat('.'),
      ...relectura,
      data: {
        manages_inventory: true,
        inventory_control_enabled: enabled,
        applied: applied.map(
          ({ line, data }) =>
            `${line.label}: ${data.quantity_before} → ${data.quantity_after}`,
        ),
        ...(pending.length && { pending: list(pending) }),
        ...(failed.length && { failed: list(failed) }),
        ...(plan.same.length && {
          unchanged: plan.same.map((line) => line.label),
        }),
        ...(plan.aside.length && {
          set_aside: plan.aside.map((row) => row.message),
        }),
      },
      ...((failed.length || plan.aside.length) && {
        next_step:
          'Cuenta cuáles no cambiaron y por qué. Si la persona lo corrige, llama otra vez SOLO con esos productos.',
      }),
    });
  }
}

/** Saca de las filas las columnas que valen lo mismo en todas. */
function compactTable(columns: string[], rows: unknown[][]) {
  const same = columns.map(
    (_, index) =>
      rows.length > 1 && rows.every((row) => row[index] === rows[0][index]),
  );
  return {
    ...(same.includes(true) && {
      same_for_all: Object.fromEntries(
        columns.flatMap((column, index) =>
          same[index] ? [[column, rows[0][index]]] : [],
        ),
      ),
    }),
    columns: columns.filter((_, index) => !same[index]),
    found: rows.map((row) => row.filter((_, index) => !same[index])),
  };
}

function sharesWord(input: string, label: string): boolean {
  const words = new Set(normalizeSearchText(label).split(' '));
  return normalizeSearchText(input)
    .split(' ')
    .some((word) => words.has(word));
}

/** Cruza una lista dictada contra el catálogo y junta todas las dudas. */
function findProductsTool(
  adjustmentsService: InventoryAdjustmentsService,
): RegisteredTool {
  return {
    name: 'find_products',
    version: '1',
    domain: 'inventory',
    readOnly: true,
    description:
      'Encuentra productos del catálogo como los nombraría una persona, por SKU o por código de barras: uno con query, o hasta 100 de una sola vez con items. Úsala para «la coca cola de litro», «carga este conteo de bebidas» y siempre como primer paso antes de cualquier acción que necesite product_id; si hay más de un producto, una sola llamada con items. No la uses para recorrer el catálogo con filtros (list_products), para la ficha completa (get_product) ni para ver existencias por bodega de todo el inventario (get_stock_levels). Requiere query o items. Devuelve, con query, precio con impuestos, existencias y TODAS las variantes con su product_variant_id (hay que elegir una antes de operar); si hay varias coincidencias, pregunta cuál es, no elijas tú. Con items devuelve, por cada uno, si lo encontró, si es dudoso (con opciones) o si no existe, con precio base, existencias, bodega y si maneja inventario, y junta en questions las dudas de bodega, repetidos y diferencias de conteo para hacer UNA sola ronda de preguntas. Ejemplo: {"items": [{"name": "Coca-Cola 400 ml", "quantity": 24}]}',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ITEMS,
          description: 'La lista completa, en una sola llamada.',
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                description:
                  'Nombre tal como lo dijo la persona, con tamaño o presentación; o SKU o código de barras.',
              },
              quantity: {
                type: 'number',
                description: 'Cantidad dictada, si es un conteo o una carga.',
              },
            },
            required: ['name'],
          },
        },
        location_id: {
          type: 'number',
          description: 'Bodega, si la persona ya la dijo.',
        },
        query: {
          type: 'string',
          description:
            'Un solo producto: nombre, marca, SKU o código de barras tal como lo dijo el usuario. Acepta texto parcial y sin tildes.',
        },
        limit: {
          type: 'number',
          description: 'Con query: cuántas coincidencias traer (por defecto 10, máximo 25).',
        },
        include_archived: {
          type: 'boolean',
          description:
            'Con query: incluir productos eliminados. Por defecto false; úsalo solo si el usuario pregunta expresamente por uno eliminado.',
        },
      },
    },
    requiredAlone: ['items'],
    requiredPermissions: ['store:products:read'],
    handler: async (args, context) => {
      if (!context.store_id) {
        return toolError(
          'Sin tienda en contexto: el catálogo se busca siempre dentro de una tienda.',
        );
      }
      const items = (Array.isArray(args.items) ? args.items : [])
        .map((item: any) => ({
          name: cleanString(typeof item === 'string' ? item : item?.name),
          quantity: toNumberOrNull(item?.quantity),
        }))
        .filter(
          (item): item is { name: string; quantity: number | null } =>
            !!item.name,
        );
      if (!items.length) return toolError('Falta la lista de productos.');
      if (items.length > MAX_ITEMS) {
        return toolError(
          `Caben hasta ${MAX_ITEMS} productos por búsqueda y llegaron ${items.length}.`,
          `Parte la lista en grupos de ${MAX_ITEMS}.`,
        );
      }

      const names = items.map((item) => item.name);
      const catalog =
        await adjustmentsService.listCatalogForStockMatchForAgent(names);
      const results = matchProductList(names, catalog.products);
      const found = results.flatMap((result, index) =>
        result.status === 'found'
          ? [{ ...result, quantity: items[index].quantity }]
          : [],
      );
      // Los dudosos con cantidad también se miran: al aclararlos puede faltar la
      // bodega o no cuadrar el conteo, y eso se pregunta en esta misma ronda.
      const unclear = results.flatMap((result, index) => {
        const { quantity } = items[index];
        return result.status === 'doubtful' && quantity !== null
          ? result.options.map((match) => ({ match, quantity }))
          : [];
      });
      const stock = await adjustmentsService.loadStockAdjustmentContextForAgent(
        [...found, ...unclear].map((row) => row.match.product.id),
      );
      const locationId = toPositiveInt(args.location_id);
      const withStock = <T extends { match: ListMatch<StockMatchProduct> }>(
        row: T,
      ) => {
        const { product, variant } = row.match;
        const target = resolveTarget(stock, product, variant, locationId);
        return {
          ...row,
          target,
          problem: target.manages
            ? null
            : enableProblem(stock, product, variant),
        };
      };
      const rows = found.map(withStock);
      const unclearRows = unclear.map(withStock);

      return JSON.stringify(buildAnswer());

      function describe(match: ListMatch<StockMatchProduct>) {
        return [
          match.product.id,
          match.variant?.id ?? null,
          productLabel(match.product, match.variant),
          Number(
            match.variant?.price_override ?? match.product.base_price ?? 0,
          ),
        ];
      }

      function buildAnswer() {
        const doubtful = results.flatMap((result) =>
          result.status === 'doubtful'
            ? [{ name: result.input, options: result.options.map(describe) }]
            : [],
        );
        const notFound = results
          .filter((result) => result.status === 'not_found')
          .map((result) => result.input);
        const usable = rows.filter((row) => !row.problem);
        const off = usable.filter((row) => !row.target.manages);
        const questions = buildQuestions(usable);
        const spread = rows.filter((row) =>
          row.target.locationOptions.some((option) => option.onHand !== null),
        );
        // Lo que es igual en toda la lista se dice una vez, no en cada fila.
        const table = compactTable(
          [
            'product_id',
            'product_variant_id',
            'nombre',
            'precio_base',
            'existencias',
            'location_id',
            'maneja_inventario',
            'cantidad',
          ],
          rows.map((row) => [
            ...describe(row.match),
            // Sin bodega elegida, el total de todas (detalle en stock_by_location).
            row.target.location
              ? row.target.before
              : row.target.locationOptions.reduce(
                  (sum, option) => sum + (option.onHand ?? 0),
                  0,
                ),
            row.target.location?.id ?? null,
            row.problem ? 'no_puede' : row.target.manages,
            row.quantity,
          ]),
        );
        // Solo si el nombre no lo deja claro (por ejemplo, un código de barras).
        const matchedAs = rows
          .filter((row) => !sharesWord(row.input, row.target.label))
          .map((row) => `${row.input} → ${row.target.label}`);
        const open = doubtful.length + notFound.length + questions.length;
        return {
          summary: `${rows.length} de ${items.length} encontrados; ${doubtful.length} dudosos; ${notFound.length} no existen; ${off.length} encontrados no manejan inventario.`,
          ...table,
          ...(matchedAs.length && { matched_as: matchedAs }),
          ...(spread.length && {
            locations: Object.fromEntries(
              spread.flatMap(({ target }) =>
                target.locationOptions.map((row) => [row.id, row.name]),
              ),
            ),
            // product_id (o product_id/variante): existencias por location_id.
            stock_by_location: Object.fromEntries(
              spread.map(({ target }) => [
                [target.product.id, target.variant?.id]
                  .filter(Boolean)
                  .join('/'),
                Object.fromEntries(
                  target.locationOptions.map((row) => [row.id, row.onHand]),
                ),
              ]),
            ),
          }),
          ...(doubtful.length && {
            doubtful_columns: [
              'product_id',
              'product_variant_id',
              'nombre',
              'precio_base',
            ],
            doubtful,
          }),
          ...(notFound.length && { not_found: notFound }),
          ...(rows.some((row) => row.problem) && {
            cannot_hold_stock: rows
              .filter((row) => row.problem)
              .map((row) => `${row.target.label} ${row.problem}`),
          }),
          ...(questions.length && { questions }),
          ...(off.length && {
            inventory_control: `Al ajustar, la misma aprobación enciende el control donde está en false. ${controlEffect(stock)}`,
          }),
          ...(catalog.truncated && {
            note: 'El catálogo es muy grande y pudo quedar algún parecido por fuera: confirma los no encontrados con su SKU.',
          }),
          next_step: open
            ? 'Haz UNA sola ronda: junta en un mensaje los dudosos (con sus opciones y precio), los que no existen y las questions. Con la respuesta, llama una vez a adjust_stock con TODOS los items y, si dio un motivo, con discrepancy_reviewed=true y discrepancy_reason; no vuelvas a buscar los ya encontrados. Si la persona prefiere no resolver alguno, déjalo por fuera y sigue.'
            : 'Sin dudas. Si es un conteo o una carga, llama ya a adjust_stock una sola vez con todos los items: esa es la aprobación. No pidas otra confirmación por escrito.',
        };
      }

      function buildQuestions(usable: typeof rows): string[] {
        const questions: string[] = [];
        const repeated = new Map<string, string[]>();
        for (const row of rows) {
          const id = key(row.match.product.id, row.match.variant?.id ?? null);
          repeated.set(id, [...(repeated.get(id) ?? []), row.input]);
        }
        for (const inputs of repeated.values()) {
          if (inputs.length > 1) {
            questions.push(
              `${inputs.map((input) => `«${input}»`).join(' y ')} parecen el mismo producto: ¿se suman, cuál cantidad vale o son de bodegas distintas?`,
            );
          }
        }
        // Sin cantidad no es un conteo: no hay bodega ni motivo que preguntar.
        const known = usable.filter((row) => row.quantity !== null);
        const unclearUsable = unclearRows.filter((row) => !row.problem);
        const counted = [...known, ...unclearUsable];
        const options = new Map(
          counted
            .filter((row) => !row.target.location)
            .flatMap((row) => row.target.locationOptions)
            .map((row) => [row.id, row.name]),
        );
        if (options.size) {
          questions.push(
            `¿En cuál bodega se hizo el conteo? ${[...options].map(([id, name]) => `${name} (id ${id})`).join('; ')}. Una respuesta sirve para toda la lista.`,
          );
        }
        const mismatches = (
          list: ReadonlyArray<{ target: StockTarget; quantity: number | null }>,
        ) =>
          list.flatMap(({ target, quantity }) =>
            countMismatches(target, Number(quantity)),
          );
        const shown = (list: string[]) =>
          `${list.slice(0, 20).join('; ')}${list.length > 20 ? ` y ${list.length - 20} más` : ''}`;
        const different = mismatches(known.filter((row) => row.target.location));
        // Dependen de cuál producto o cuál bodega responda la persona.
        const possible = mismatches([
          ...known.filter((row) => !row.target.location),
          ...unclearUsable,
        ]);
        if (different.length || possible.length) {
          questions.push(
            [
              different.length
                ? `Si las cantidades son un conteo, no coinciden con el sistema: ${shown(different)}.`
                : '',
              possible.length
                ? `Según lo que se aclare, ${different.length ? 'tampoco' : 'no'} coincidirían: ${shown(possible)}.`
                : '',
              '¿A qué se deben? Un motivo general sirve para todas; también vale decir que no se sabe.',
            ]
              .filter(Boolean)
              .join(' '),
          );
        }
        return questions;
      }
    },
  };
}
