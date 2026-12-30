import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { resolveKitchenPaperPolicy } from '../../kitchen-fire/kds-delivery.util';
import type { BulkValidationMessage } from '../dto/bulk-product-analysis.dto';
import {
  PRODUCT_TYPE_CELL_LABELS,
  normalizeCellText,
  type BulkProductType,
} from './product-type-cell.util';

/**
 * QUI-1274 — regla ÚNICA de tipo, estación de cocina y control de inventario de
 * una fila. La usan la vista previa, la carga y la validación del importador
 * asistido, para que las tres decidan lo mismo.
 */

export const INITIAL_QUANTITY_NOT_FOR_PREPARED =
  'La cantidad inicial no aplica a platos preparados y se ignora: su inventario son los ingredientes de la receta.';

/** Celdas de una fila que deciden tipo, estación y control. */
export interface KitchenRow {
  /** `undefined` = celda vacía; `null` = texto que no es un tipo conocido. */
  type: BulkProductType | null | undefined;
  /** `undefined` o '' = celda vacía; `null` = quitar la estación. */
  station?: unknown;
  /** `undefined` = celda vacía o sin la columna. */
  trackInventory?: boolean;
  /**
   * QUI-1278 — «Entrega por KDS»: `undefined` = celda vacía o sin la columna;
   * null = «Según la tienda»; true = Sí; false = No. `'invalid'` = texto que
   * no es ninguna de las opciones.
   */
  kdsDelivery?: boolean | null | 'invalid';
}

/** Datos de la tienda para resolver platos preparados y su estación. */
export interface KitchenContext {
  isRestaurant: boolean;
  stations: { id: number; name: string; is_active: boolean }[];
  /** QUI-1518 — «Según la tienda» también va en la comanda («Todos los físicos»). */
  paperByDefault?: boolean;
}

export interface KitchenResolution {
  /** Tipo final; null si el archivo o el producto traen uno sin etiqueta. */
  type: BulkProductType | null;
  /** `undefined` = no tocar. */
  kdsId?: number | null;
  /** Valor por defecto que fija la regla; `undefined` = el de siempre. */
  trackInventory?: boolean;
  /** QUI-1278 — «Entrega por KDS» a guardar; `undefined` = no tocar. */
  kdsDelivery?: boolean | null;
  /** La fila cambia el tipo del producto existente. */
  typeChange?: { from?: BulkProductType; warning: BulkValidationMessage };
  errors: BulkValidationMessage[];
  warnings: BulkValidationMessage[];
}

const isKnownType = (type: string): type is BulkProductType =>
  Object.prototype.hasOwnProperty.call(PRODUCT_TYPE_CELL_LABELS, type);

/** QUI-1518 — lo que decide `paperByDefaultOf`, en una sola lectura de la tienda. */
export const PAPER_STORE_SELECT = {
  industries: true,
  store_settings: { select: { settings: true } },
} as const;

/** QUI-1518 — ¿la tienda pone en la comanda todo lo que no se prepara? */
export function paperByDefaultOf(
  store: {
    industries: unknown;
    store_settings?: { settings: unknown } | null;
  } | null,
): boolean {
  const policy = resolveKitchenPaperPolicy({
    industries: store?.industries,
    settings: store?.store_settings?.settings,
  });
  return policy.enabled && policy.mode === 'all';
}

/**
 * QUI-1518 — ¿la comanda de papel usa la estación de este producto? Regla única
 * de la edición masiva, la carga y la descarga.
 */
export function paperUsesStation(
  paperDelivery: boolean | null | undefined,
  paperByDefault: boolean | undefined,
): boolean {
  return paperDelivery ?? paperByDefault ?? false;
}

/**
 * Industria y estaciones de la tienda, solo si el archivo trae platos o la
 * columna de estación: el resto de cargas no consulta nada nuevo.
 */
export async function loadKitchenContext(
  prisma: StorePrismaService,
  rows: KitchenRow[],
  storeId: number,
): Promise<KitchenContext> {
  const needed = rows.some(
    (row) =>
      row.type === 'prepared' ||
      row.station !== undefined ||
      row.kdsDelivery !== undefined,
  );
  if (!needed) return { isRestaurant: false, stations: [] };
  const [store, stations] = await Promise.all([
    prisma.stores.findUnique({
      where: { id: storeId },
      select: PAPER_STORE_SELECT,
    }),
    prisma.kds.findMany({
      where: { store_id: storeId },
      select: { id: true, name: true, is_active: true },
      orderBy: { id: 'asc' },
    }),
  ]);
  return {
    isRestaurant: storeIsRestaurant(store?.industries),
    stations,
    paperByDefault: paperByDefaultOf(store),
  };
}

/** `existing` es el producto que la fila actualizaría; null = producto nuevo. */
export function resolveKitchenFields(
  row: KitchenRow,
  existing: {
    product_type?: string | null;
    kds_id?: number | null;
    kds_delivery?: boolean | null;
    paper_delivery?: boolean | null;
  } | null,
  context: KitchenContext,
): KitchenResolution {
  const result: KitchenResolution = { type: null, errors: [], warnings: [] };
  // Tipo desconocido: la fila ya lleva su propio error.
  if (row.type === null) return result;

  const currentType = existing ? (existing.product_type ?? 'physical') : null;
  const type = row.type ?? currentType ?? 'physical';
  result.type = isKnownType(type) ? type : null;

  if (row.type && currentType && currentType !== row.type) {
    const from = isKnownType(currentType) ? currentType : undefined;
    result.typeChange = {
      from,
      warning: {
        code: 'PRODUCT_TYPE_CHANGE',
        message: `Esta carga cambia el tipo del producto: de «${from ? PRODUCT_TYPE_CELL_LABELS[from] : currentType}» a «${PRODUCT_TYPE_CELL_LABELS[row.type]}».`,
        field: 'product_type',
      },
    };
  }

  // Misma regla del formulario: «Plato preparado» solo se elige en tiendas
  // de restaurante; un producto que ya lo es, lo conserva.
  if (
    type === 'prepared' &&
    currentType !== 'prepared' &&
    !context.isRestaurant
  ) {
    result.errors.push({
      code: 'PREPARED_REQUIRES_RESTAURANT',
      message:
        'El tipo «preparado» es solo para tiendas de restaurante. Usa físico o servicio.',
      field: 'product_type',
    });
    return result;
  }

  // Un plato nuevo no tiene existencias: con control de inventario saldría
  // «Agotado» en el punto de venta. Un existente nunca se toca.
  if (type === 'prepared' && !existing) {
    if (row.trackInventory === undefined) {
      result.trackInventory = false;
    } else if (row.trackInventory) {
      result.warnings.push({
        code: 'PREPARED_TRACKS_INVENTORY',
        message:
          'El plato controla inventario y se crea sin existencias: puede salir «Agotado» en el punto de venta. Escribe «no» en «Controla Inventario» para venderlo sin existencias.',
        field: 'track_inventory',
      });
    }
  }

  // QUI-1278 — «Entrega por KDS»: solo productos que no son servicio en
  // tiendas de restaurante (los preparados vendidos de su inventario también).
  if (row.kdsDelivery === 'invalid') {
    result.warnings.push({
      code: 'KDS_DELIVERY_UNKNOWN',
      message:
        '«Entrega por KDS» no se reconoce: escribe «Según la tienda», «Sí» o «No». Se conserva el valor actual.',
      field: 'kds_delivery',
    });
  } else if (row.kdsDelivery !== undefined) {
    if (type === 'service' || !context.isRestaurant) {
      result.warnings.push({
        code: 'KDS_DELIVERY_NOT_APPLICABLE',
        message:
          '«Entrega por KDS» solo aplica a productos de tiendas de restaurante que no son servicios: se ignora en esta fila.',
        field: 'kds_delivery',
      });
    } else {
      result.kdsDelivery = row.kdsDelivery;
    }
  }
  const effectiveKdsDelivery =
    result.kdsDelivery !== undefined
      ? result.kdsDelivery
      : (existing?.kds_delivery ?? null);

  const { station } = row;
  if (station === undefined || station === '') return result;
  // La estación aplica a platos y, desde QUI-1278, a productos con entrega
  // por KDS (no marcados «No»). QUI-1518 — también a los elegidos para la
  // comanda de papel, igual que en la edición masiva.
  if (
    type !== 'prepared' &&
    (type === 'service' ||
      (effectiveKdsDelivery === false &&
        !paperUsesStation(existing?.paper_delivery, context.paperByDefault)))
  ) {
    result.warnings.push({
      code: 'KITCHEN_STATION_ONLY_PREPARED',
      message:
        'La estación de cocina solo aplica a platos preparados y a productos con entrega por KDS o incluidos en la comanda: se ignora en esta fila.',
      field: 'kitchen_station',
    });
    return result;
  }
  if (station === null) {
    result.kdsId = null;
    return result;
  }

  const wanted = normalizeCellText(station);
  const matches = context.stations.filter(
    (s) => normalizeCellText(s.name) === wanted,
  );
  // Es la que ya tiene: no hay cambio, aunque esté inactiva o repetida.
  if (
    existing?.kds_id != null &&
    matches.some((s) => s.id === existing.kds_id)
  ) {
    return result;
  }
  const active = matches.filter((s) => s.is_active);
  if (active.length === 1) {
    result.kdsId = active[0].id;
  } else if (active.length > 1) {
    result.errors.push({
      code: 'KITCHEN_STATION_AMBIGUOUS',
      message: `Hay ${active.length} estaciones de cocina llamadas «${String(station).trim()}» en esta tienda. Cambia el nombre de una para poder distinguirlas.`,
      field: 'kitchen_station',
    });
  } else {
    const names = context.stations
      .filter((s) => s.is_active)
      .map((s) => s.name);
    result.errors.push({
      code: 'KITCHEN_STATION_NOT_FOUND',
      message:
        `La estación de cocina «${String(station).trim()}» no existe en esta tienda. ` +
        (names.length > 0
          ? `Estaciones disponibles: ${names.join(', ')}.`
          : 'La tienda no tiene estaciones activas: créala primero en Cocina.'),
      field: 'kitchen_station',
    });
  }
  return result;
}

/**
 * QUI-1278 — celda «Entrega por KDS» de la plantilla. Vacía → `undefined`
 * (no tocar); «Según la tienda» → null; «Sí» → true; «No» → false; otro texto
 * → 'invalid'. `nullMarker` es el marcador de «borrar» de la carga (vale como
 * «Según la tienda»).
 */
export function parseKdsDeliveryCell(
  raw: unknown,
  nullMarker?: unknown,
): boolean | null | 'invalid' | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (nullMarker !== undefined && raw === nullMarker) return null;
  if (typeof raw === 'boolean') return raw;
  const text = normalizeCellText(raw);
  if (text === '') return undefined;
  if (['segun la tienda', 'segun tienda', 'tienda', 'por defecto'].includes(text)) {
    return null;
  }
  if (['si', 'yes', 'true', 'verdadero', 'x', '1'].includes(text)) return true;
  if (['no', 'false', 'falso', '0'].includes(text)) return false;
  return 'invalid';
}

/** QUI-1278 — valor exportado de «Entrega por KDS» (vacío = según la tienda, se conserva al recargar). */
export function kdsDeliveryCellOf(value: boolean | null | undefined): string {
  if (value === true) return 'Sí';
  if (value === false) return 'No';
  return '';
}
