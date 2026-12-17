import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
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
}

/** Datos de la tienda para resolver platos preparados y su estación. */
export interface KitchenContext {
  isRestaurant: boolean;
  stations: { id: number; name: string; is_active: boolean }[];
}

export interface KitchenResolution {
  /** Tipo final; null si el archivo o el producto traen uno sin etiqueta. */
  type: BulkProductType | null;
  /** `undefined` = no tocar. */
  kdsId?: number | null;
  /** Valor por defecto que fija la regla; `undefined` = el de siempre. */
  trackInventory?: boolean;
  /** La fila cambia el tipo del producto existente. */
  typeChange?: { from?: BulkProductType; warning: BulkValidationMessage };
  errors: BulkValidationMessage[];
  warnings: BulkValidationMessage[];
}

const isKnownType = (type: string): type is BulkProductType =>
  Object.prototype.hasOwnProperty.call(PRODUCT_TYPE_CELL_LABELS, type);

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
    (row) => row.type === 'prepared' || row.station !== undefined,
  );
  if (!needed) return { isRestaurant: false, stations: [] };
  const [store, stations] = await Promise.all([
    prisma.stores.findUnique({
      where: { id: storeId },
      select: { industries: true },
    }),
    prisma.kds.findMany({
      where: { store_id: storeId },
      select: { id: true, name: true, is_active: true },
      orderBy: { id: 'asc' },
    }),
  ]);
  return { isRestaurant: storeIsRestaurant(store?.industries), stations };
}

/** `existing` es el producto que la fila actualizaría; null = producto nuevo. */
export function resolveKitchenFields(
  row: KitchenRow,
  existing: { product_type?: string | null; kds_id?: number | null } | null,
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

  const { station } = row;
  if (station === undefined || station === '') return result;
  if (type !== 'prepared') {
    result.warnings.push({
      code: 'KITCHEN_STATION_ONLY_PREPARED',
      message:
        'La estación de cocina solo aplica a platos preparados: se ignora en esta fila.',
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
