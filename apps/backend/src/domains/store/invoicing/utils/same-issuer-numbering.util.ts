import { ErrorCodes, VendixHttpException } from '@common/errors';
import { DIAN_HABILITATION_PREFIX } from '../dian-config/habilitation-numbering.util';
import {
  loadIssuerNits,
  lockIssuerNumbering,
  rangesOverlap,
  sharesIssuerNit,
} from './cross-tenant-numbering-guard.util';

/**
 * Regla de Rafael (11-dic-2026): «No importa que diferentes tiendas tengan el
 * mismo prefijo siempre que la numeración sea independiente.»
 *
 * - NUNCA se bloquea por prefijo. Dos tiendas con NIT distinto pueden usar el
 *   mismo prefijo (también en series internas `NCVS`/`NDVS`…) aunque sus rangos
 *   se crucen: cada NIT numera aparte ante la DIAN, y el generador reserva por
 *   emisor (`accounting_entity_id` + prefijo), así que ninguna se salta los
 *   números de la otra.
 * - Lo único que se rechaza es que dos series del MISMO emisor (mismo NIT)
 *   tengan el mismo prefijo y tipo con rangos que se crucen: emitirían el mismo
 *   consecutivo ante la DIAN.
 *
 * «Mismo emisor» dentro de la organización = misma `accounting_entity_id`, o
 * entidad que comparte el NIT emisor normalizado (sin puntos ni DV): el de su
 * configuración DIAN o, si no tiene, `accounting_entities.tax_id` — la misma
 * definición que la guarda 017 (`issuerNitsOf`). Sin NIT legible, solo la
 * propia entidad.
 *
 * Cubre las series internas (sin rango DIAN), que la guarda entre cuentas
 * (`assertNoCrossTenantNumberingOverlap`, D10) excluye a propósito, y cuenta la
 * fila archivada si ya consumió numeración. Una fila sin consumir que no está
 * vigente (archivada, inactiva o vencida) no cuenta: reactivarla vuelve a pasar
 * por aquí.
 *
 * Excepción: el prefijo de habilitación (`SETP`). La DIAN reparte ese mismo
 * rango de pruebas; su cruce por NIT lo sigue vigilando la guarda entre cuentas.
 */
export interface SameIssuerRangeInput {
  organization_id: number;
  /** Entidad contable (emisor) de la fila que se escribe. */
  accounting_entity_id: number;
  prefix: string;
  document_type: string;
  range_from: number;
  range_to: number;
  /** Fila que se edita o archiva: nunca choca consigo misma. */
  exclude_resolution_id?: number;
  now?: Date;
  /**
   * Solo `true` cuando `client` es un `tx` interactivo: antes de leer toma el
   * candado por (NIT, prefijo, tipo) de la guarda 017, para que dos altas del
   * mismo NIT a la vez no pasen la guarda las dos.
   */
  lock_in_transaction?: boolean;
}

interface CandidateRow {
  id: number;
  prefix?: string | null;
  document_type?: string | null;
  store_id?: number | null;
  is_active?: boolean | null;
  archived_at?: Date | null;
  valid_to?: Date | null;
  current_number?: number | null;
  range_from: number;
  range_to: number;
  store?: { id: number; name: string | null } | null;
  establishments?: Array<{
    store_id: number;
    store?: { name: string | null } | null;
  }> | null;
}

const normalizePrefix = (value: string | null | undefined): string =>
  (value ?? '').trim().toUpperCase();

/**
 * Entidades contables de la organización que facturan con el mismo NIT que
 * `accounting_entity_id` (siempre la incluye). Sin NIT legible, solo ella:
 * nunca un alcance más amplio que el NIT.
 */
export async function sameIssuerEntityIds(
  client: any,
  params: { organization_id?: number | null; accounting_entity_id: number },
): Promise<number[]> {
  const ids = new Set<number>([params.accounting_entity_id]);
  const own = await loadIssuerNits(client, params.accounting_entity_id);
  const organization_id = own.organization_id ?? params.organization_id;
  if (own.nits.size === 0 || organization_id == null) return [...ids];
  const siblings: Array<{
    id: number;
    tax_id: string | null;
    dian_configurations?: Array<{ nit: string | null }> | null;
  }> =
    (await client.accounting_entities.findMany({
      where: { organization_id },
      select: {
        id: true,
        tax_id: true,
        dian_configurations: { select: { nit: true } },
      },
    })) ?? [];
  for (const e of siblings) {
    if (sharesIssuerNit(e, own.nits)) ids.add(e.id);
  }
  return [...ids];
}

/**
 * Candado transaccional del emisor para (prefijo, tipo): la llave de la guarda
 * 017 por cada NIT de la entidad. Sin NIT legible, una llave por la propia
 * entidad (mismo alcance que el resto de la regla).
 */
export async function lockSameIssuerNumbering(
  tx: any,
  params: { accounting_entity_id: number; prefix: string; document_type: string },
): Promise<void> {
  await lockSameIssuerNumberingPrefixes(tx, {
    accounting_entity_id: params.accounting_entity_id,
    prefixes: [params.prefix],
    document_type: params.document_type,
  });
}

/** Prefijo normalizado (mayúsculas, sin espacios) para saber qué llave del emisor ya se tomó. */
export const issuerLockPrefix = (value: string | null | undefined): string =>
  normalizePrefix(value);

/**
 * Candado del emisor para VARIOS prefijos a la vez (el generador, antes de leer
 * números tomados de cualquiera de sus candidatas). Lee los NITs una vez y toma
 * cada llave en el orden total (NIT, prefijo): el mismo que sigue una llamada de
 * un solo prefijo (`lockIssuerNumbering` ordena por NIT), así dos caminos nunca
 * toman dos llaves del emisor en orden opuesto. Devuelve los prefijos
 * (normalizados) que quedaron bajo candado.
 */
export async function lockSameIssuerNumberingPrefixes(
  tx: any,
  params: {
    accounting_entity_id: number;
    prefixes: Iterable<string | null | undefined>;
    document_type: string;
  },
): Promise<Set<string>> {
  const prefixes = new Set<string>();
  for (const p of params.prefixes) prefixes.add(normalizePrefix(p));
  if (prefixes.size === 0) return prefixes;
  const { nits } = await loadIssuerNits(tx, params.accounting_entity_id);
  const nit_keys =
    nits.size > 0 ? [...nits] : [`entity-${params.accounting_entity_id}`];
  const pairs: Array<[string, string]> = [];
  for (const nit of nit_keys) for (const p of prefixes) pairs.push([nit, p]);
  // Mismo orden que la llave real (`lockIssuerNumbering` la arma en minúsculas).
  const keyOf = (p: string) => p.toLowerCase();
  pairs.sort(([na, pa], [nb, pb]) =>
    na < nb
      ? -1
      : na > nb
        ? 1
        : keyOf(pa) < keyOf(pb)
          ? -1
          : keyOf(pa) > keyOf(pb)
            ? 1
            : 0,
  );
  for (const [nit, prefix] of pairs) {
    await lockIssuerNumbering(tx, {
      nits: [nit],
      prefix,
      document_type: params.document_type,
    });
  }
  return prefixes;
}

export async function assertNoSameIssuerRangeOverlap(
  client: any,
  input: SameIssuerRangeInput,
): Promise<void> {
  const wanted_prefix = normalizePrefix(input.prefix);
  if (!wanted_prefix || wanted_prefix === DIAN_HABILITATION_PREFIX) return;

  if (input.lock_in_transaction) {
    await lockSameIssuerNumbering(client, input);
  }

  const now = input.now ?? new Date();
  const entity_ids = await sameIssuerEntityIds(client, input);

  const rows: CandidateRow[] =
    (await client.invoice_resolutions.findMany({
      where: {
        accounting_entity_id: { in: entity_ids },
        document_type: input.document_type,
        prefix: { equals: input.prefix.trim(), mode: 'insensitive' },
        range_from: { lte: input.range_to },
        range_to: { gte: input.range_from },
        ...(input.exclude_resolution_id !== undefined && {
          id: { not: input.exclude_resolution_id },
        }),
      },
      select: {
        id: true,
        prefix: true,
        document_type: true,
        store_id: true,
        is_active: true,
        archived_at: true,
        valid_to: true,
        current_number: true,
        range_from: true,
        range_to: true,
        store: { select: { id: true, name: true } },
        establishments: {
          select: { store_id: true, store: { select: { name: true } } },
          orderBy: { store_id: 'asc' as const },
        },
      },
    })) ?? [];

  for (const row of rows) {
    // Defensa: el filtro ya lo hace la base, pero un cliente parcial no.
    if (normalizePrefix(row.prefix) !== wanted_prefix) continue;
    if (row.document_type !== input.document_type) continue;
    if (row.id === input.exclude_resolution_id) continue;
    if (
      !rangesOverlap(
        input.range_from,
        input.range_to,
        row.range_from,
        row.range_to,
      )
    ) {
      continue;
    }

    const consumed =
      typeof row.current_number === 'number' &&
      row.current_number >= row.range_from;
    const in_force =
      row.archived_at == null &&
      row.is_active === true &&
      (row.valid_to == null || new Date(row.valid_to) >= now);
    if (!consumed && !in_force) continue;

    const names = storeNamesOf(row);
    const owner = names.length > 0 ? `la tienda ${names.join(', ')}` : 'otra serie';
    const prefix = input.prefix.trim();
    throw new VendixHttpException(
      ErrorCodes.INVOICING_RESOLUTION_018,
      `El rango ${input.range_from}–${input.range_to} del prefijo ${prefix} se cruza con el de ${owner}, que factura con el mismo NIT; ajusta el rango o el prefijo.`,
      {
        resolution_id: row.id,
        prefix,
        document_type: input.document_type,
        requested_range_from: input.range_from,
        requested_range_to: input.range_to,
        occupied_range: { from: row.range_from, to: row.range_to },
      },
    );
  }
}

function storeNamesOf(row: CandidateRow): string[] {
  const out = new Map<number, string>();
  if (row.store_id != null) {
    out.set(row.store_id, row.store?.name ?? `#${row.store_id}`);
  }
  for (const e of row.establishments ?? []) {
    if (!out.has(e.store_id)) {
      out.set(e.store_id, e.store?.name ?? `#${e.store_id}`);
    }
  }
  return [...out.values()];
}
