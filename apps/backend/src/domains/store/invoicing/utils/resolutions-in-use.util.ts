import {
  FISCAL_DOCUMENT_TYPES,
  internalSeriesPrefixFor,
  type FiscalDocumentType,
} from '../fiscal-document-requirements';
import {
  activeResolutionWhere,
  findActiveResolution,
  findStoreActiveResolution,
  findStoreDormantInternalSeries,
  isSingleActiveDocumentType,
  pickInternalSeriesPrefix,
  resolveStoreNumberingScope,
  storeOwnershipCondition,
  type StoreNumberingScope,
} from './resolution-selection.util';
import {
  buildInternalSeriesDefaults,
  internalSeriesValidTo,
} from './invoice-number-generator';

/** Fila (real o proyectada) con la forma de `invoice_resolutions`. */
export interface ProjectedInternalSeries {
  id: number | null;
  resolution_number: string;
  prefix: string | null;
  range_from: number;
  range_to: number;
  current_number: number;
  valid_from: Date;
  valid_to: Date;
  is_active: boolean;
  technical_key: string | null;
  technical_key_encrypted: string | null;
}

/**
 * La serie INTERNA que `provisionInternalSeries` abriría o reactivaría, tal
 * como quedaría, sin escribirla. Dormida -> reactivada conservando su cursor;
 * sin fila -> los defaults de una serie nueva (`id` null). `null` si el tipo no
 * tiene serie interna. El short-circuit de `requested_resolution_id` lo
 * conserva el llamador.
 */
export async function projectInternalSeries(
  client: any,
  params: {
    accounting_entity_id: number;
    document_type: FiscalDocumentType | string;
    now: Date;
    /** Tienda que emitiría. Sin ella no hay serie que proyectar. */
    scope: StoreNumberingScope | null;
  },
): Promise<ProjectedInternalSeries | null> {
  const { accounting_entity_id, document_type, now, scope } = params;
  const prefix = internalSeriesPrefixFor(document_type as FiscalDocumentType);
  if (!prefix || !scope) return null;

  // MISMA consulta que `provisionInternalSeries`: solo series de la tienda, sin
  // filtro de vigencia ni de `is_active` (busca precisamente la dormida). Una
  // sin tienda que otras tiendas pueden ver: el generador la rechaza, así que
  // no se proyecta nada.
  const dormant_pick = await findStoreDormantInternalSeries(client, {
    accounting_entity_id,
    document_type,
    scope,
  });
  if (dormant_pick.ambiguous) return null;
  const dormant = dormant_pick.row;

  if (dormant) {
    return {
      id: dormant.id,
      resolution_number: dormant.resolution_number,
      prefix: dormant.prefix,
      range_from: dormant.range_from,
      range_to: dormant.range_to,
      // El cursor SE CONSERVA. El generador reactiva la fila sin tocarlo;
      // devolverlo en cero anunciaría un número ya emitido.
      current_number: dormant.current_number,
      valid_from: now,
      valid_to: internalSeriesValidTo(now),
      is_active: true,
      technical_key: dormant.technical_key,
      technical_key_encrypted: dormant.technical_key_encrypted,
    };
  }

  // Prefijo por defecto ocupado por una fila (necesariamente archivada, porque
  // la dormida ya se descartó): `provisionInternalSeries` rechazaría la emisión,
  // así que no se proyecta una serie que no se puede abrir.
  const picked = await pickInternalSeriesPrefix(client, {
    accounting_entity_id,
    document_type,
    default_prefix: prefix,
    scope,
  });
  if (!picked.prefix) return null;
  const defaults = buildInternalSeriesDefaults(picked.prefix, now);

  return {
    id: null,
    ...defaults,
    // Sin ClTec, igual que la serie que se escribiría.
    technical_key_encrypted: null,
  };
}

export interface ResolutionInUse {
  document_type: FiscalDocumentType;
  source: 'resolution' | 'internal_series_projected' | 'none';
  resolution_id: number | null;
  prefix: string | null;
  resolution_number: string | null;
  next_number: string | null;
  valid_to: string | null;
  is_internal_series: boolean;
  active_count: number;
  single_active_enforced: boolean;
  /**
   * QUI-1141 · DIAN range used up (`current_number >= range_to`): the row is
   * still selected but the generator refuses to number. Internal series never
   * report it: they are extended on the fly.
   */
  exhausted: boolean;
  /** Tienda dueña de la serie (o la que la abriría). `null` = sin tienda. */
  store_id: number | null;
  store_name: string | null;
  /**
   * R4b · Números que le quedan al rango DIAN (`null` en series internas, que
   * se amplían solas, o sin fila).
   */
  remaining: number | null;
  /** R4b · Porcentaje del rango ya usado (0-100, un decimal). */
  percent_used: number | null;
  /**
   * R4b · La siguiente resolución en la fila: la que el generador usará cuando
   * esta se agote o venza (mismo orden, R3). `null` = no hay siguiente.
   */
  next_resolution: {
    resolution_id: number;
    prefix: string | null;
    resolution_number: string | null;
    valid_to: string | null;
  } | null;
}

export interface ResolutionsInUseResponse {
  accounting_entity_id: number;
  items: ResolutionInUse[];
}

/** R4b · Restante y % usado de un rango DIAN (`null` en series internas). */
const rangeUsageOf = (
  row: { range_from: number; range_to: number; current_number: number },
  is_internal_series: boolean,
): { remaining: number | null; percent_used: number | null } => {
  if (is_internal_series) return { remaining: null, percent_used: null };
  const from = Number(row.range_from);
  const to = Number(row.range_to);
  const total = to - from + 1;
  if (!(total > 0)) return { remaining: null, percent_used: null };
  const cursor = Math.max(Number(row.current_number), from - 1);
  const used = Math.min(total, Math.max(0, cursor - (from - 1)));
  return {
    remaining: total - used,
    percent_used: Math.round((used / total) * 1000) / 10,
  };
};

const nextResolutionOf = (row: any | null | undefined) =>
  row
    ? {
        resolution_id: row.id,
        prefix: row.prefix ?? null,
        resolution_number: row.resolution_number ?? null,
        valid_to: row.valid_to ? new Date(row.valid_to).toISOString() : null,
      }
    : null;

const nextNumberOf = (row: {
  prefix: string | null;
  range_from: number;
  current_number: number;
}): string => {
  const floor = row.range_from - 1;
  const cursor = row.current_number < floor ? floor : row.current_number;
  return `${row.prefix ?? ''}${cursor + 1}`;
};

/**
 * Para CADA tipo fiscal, qué resolución tomaría hoy el generador. Usa la misma
 * regla (`resolution-selection.util`). Nunca expone `technical_key*`.
 *
 * `sales_invoice_resolution_id`: la plataforma no toma "la más reciente" para
 * `sales_invoice` sino la configurada; si se pasa la clave (aunque sea null)
 * el tipo se filtra por ese id y, sin id, queda `none`.
 */
export async function buildResolutionsInUse(
  client: any,
  params: {
    accounting_entity_id: number;
    now: Date;
    sales_invoice_resolution_id?: number | null;
    /**
     * F8 · Tienda que emite. Con valor (o `null`), cada tipo con resolución
     * DIAN usa la MISMA selección que el generador (solo las asignadas a esa
     * tienda en modo ORGANIZATION). Omitido = vista de la entidad completa
     * (panel de la organización sin tienda elegida).
     */
    store_id?: number | null;
  },
): Promise<ResolutionsInUseResponse> {
  const { accounting_entity_id, now } = params;
  const by_store = params.store_id !== undefined;
  const restrict_sales = params.sales_invoice_resolution_id !== undefined;
  // POR TIENDA: con tienda, la MISMA selección que el generador (solo series
  // de esa tienda). Sin tienda atribuible (entidad de organización sin tienda
  // elegida desde la tienda), nada que mostrar.
  const scope = by_store
    ? await resolveStoreNumberingScope(client, {
        accounting_entity_id,
        store_id: params.store_id,
      })
    : null;

  const store_names = new Map<number, string | null>();
  const storeNameOf = async (store_id: number | null | undefined) => {
    if (store_id == null) return null;
    if (!store_names.has(store_id)) {
      const store = await client.stores?.findUnique?.({
        where: { id: store_id },
        select: { name: true },
      });
      store_names.set(store_id, store?.name ?? null);
    }
    return store_names.get(store_id) ?? null;
  };

  const items: ResolutionInUse[] = [];
  for (const document_type of FISCAL_DOCUMENT_TYPES) {
    const is_internal_series = internalSeriesPrefixFor(document_type) !== null;
    const single_active_enforced = isSingleActiveDocumentType(document_type);
    const restricted = restrict_sales && document_type === 'sales_invoice';

    const base_where = activeResolutionWhere({
      accounting_entity_id,
      document_type,
      now,
    });
    const active_count: number =
      by_store && !scope
        ? 0
        : await client.invoice_resolutions.count({
            where: scope
              ? { ...base_where, ...storeOwnershipCondition(scope.store_id) }
              : base_where,
          });

    const base = {
      document_type,
      is_internal_series,
      active_count,
      single_active_enforced,
      exhausted: false,
      remaining: null,
      percent_used: null,
      next_resolution: null,
    };
    const none: ResolutionInUse = {
      ...base,
      source: 'none',
      resolution_id: null,
      prefix: null,
      resolution_number: null,
      next_number: null,
      valid_to: null,
      store_id: scope?.store_id ?? null,
      store_name: await storeNameOf(scope?.store_id),
    };

    if (restricted && !params.sales_invoice_resolution_id) {
      items.push(none);
      continue;
    }
    if (by_store && !scope) {
      items.push(none);
      continue;
    }

    const resolution_id = restricted ? params.sales_invoice_resolution_id : null;
    let row: any = null;
    let next_row: any = null;
    if (scope) {
      const pick = await findStoreActiveResolution(client, {
        accounting_entity_id,
        document_type,
        now,
        resolution_id,
        scope,
      });
      if (pick.ambiguous) {
        items.push(none);
        continue;
      }
      row = pick.row;
      next_row = pick.next ?? null;
    } else {
      row = await findActiveResolution(client, {
        accounting_entity_id,
        document_type,
        now,
        resolution_id,
      });
    }

    if (row) {
      const owner = row.store_id ?? scope?.store_id ?? null;
      items.push({
        ...base,
        source: 'resolution',
        resolution_id: row.id,
        prefix: row.prefix ?? null,
        resolution_number: row.resolution_number ?? null,
        next_number: nextNumberOf(row),
        valid_to: row.valid_to ? new Date(row.valid_to).toISOString() : null,
        exhausted:
          !is_internal_series &&
          Number(row.current_number) >= Number(row.range_to),
        store_id: owner,
        store_name: await storeNameOf(owner),
        ...rangeUsageOf(row, is_internal_series),
        next_resolution: nextResolutionOf(next_row),
      });
      continue;
    }

    const projected = await projectInternalSeries(client, {
      accounting_entity_id,
      document_type,
      now,
      scope,
    });
    if (projected) {
      items.push({
        ...base,
        // Serie dormida: es una fila REAL que el generador reactivará, así que
        // se reporta como `resolution` (la tabla la marca "En uso"). Solo la
        // que aún no existe (id null) es una proyección.
        source: projected.id != null ? 'resolution' : 'internal_series_projected',
        resolution_id: projected.id,
        prefix: projected.prefix,
        resolution_number: projected.resolution_number,
        next_number: nextNumberOf(projected),
        valid_to: projected.valid_to.toISOString(),
        store_id: scope?.store_id ?? null,
        store_name: await storeNameOf(scope?.store_id),
      });
      continue;
    }

    items.push(none);
  }

  return { accounting_entity_id, items };
}
