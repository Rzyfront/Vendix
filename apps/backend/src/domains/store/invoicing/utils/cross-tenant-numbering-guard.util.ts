import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { computeNitDv } from '@common/utils/nit.util';
import {
  internalSeriesPrefixFor,
  type FiscalDocumentType,
} from '../fiscal-document-requirements';

/**
 * Guarda de numeración entre cuentas.
 *
 * La DIAN numera por (NIT emisor, prefijo, tipo de documento). Dos cuentas
 * distintas pueden declarar el mismo NIT emisor (p. ej. tiendas demo que emiten
 * con el software de la plataforma); si registran el mismo prefijo + tipo con
 * rangos solapados emitirían consecutivos duplicados, y ese rechazo es definitivo.
 *
 * El NIT emisor de una entidad contable es el de su configuración DIAN
 * (`dian_configurations.nit`, el que viaja en el XML);
 * `accounting_entities.tax_id` es solo respaldo (ver `issuerNitsOf`). La
 * consulta es de SOLO LECTURA y cruza tenants a propósito: por eso recibe un
 * cliente sin scope y selecciona lo mínimo (rangos), nunca ids ni nombres ajenos.
 */

export interface CrossTenantNumberingParams {
  accounting_entity_id: number;
  document_type: string;
  prefix: string;
  range_from: number;
  range_to: number;
  exclude_resolution_id?: number;
  /**
   * Solo `true` cuando `prisma` es un `tx` interactivo: toma un advisory lock
   * transaccional por (NIT, prefijo, tipo) antes de leer, para que dos cuentas
   * que registran a la vez no pasen la guarda las dos.
   */
  lock_in_transaction?: boolean;
}

/** `900123456` -> `900.123.456` (separador de miles con puntos). */
function withThousandsDots(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/**
 * NIT de empresa con el DV pegado sin guion (`9001234568` = `900123456-8`), una
 * de las formas que guarda `dian_configurations.nit`. Estricto a propósito: 10
 * dígitos, empieza por 8 o 9 (las cédulas de 10 dígitos empiezan por 1) y el
 * último es el DV (módulo 11) de los 9 primeros.
 */
const hasGluedDv = (digits: string): boolean =>
  /^[89]\d{9}$/.test(digits) &&
  computeNitDv(digits.slice(0, 9)) === digits.slice(9);

/**
 * Solo dígitos y sin DV: se descarta lo que sigue al último guion y, en un NIT
 * de empresa, también el DV pegado sin guion.
 */
export function normalizeIssuerNit(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  let value = String(raw).trim();
  const dash = value.lastIndexOf('-');
  if (dash >= 0) value = value.slice(0, dash);
  const digits = value.replace(/\D/g, '');
  if (digits.length === 0) return null;
  return hasGluedDv(digits) ? digits.slice(0, 9) : digits;
}

/** Solape inclusivo de [aFrom, aTo] con [bFrom, bTo]. */
export function rangesOverlap(
  aFrom: number,
  aTo: number,
  bFrom: number,
  bTo: number,
): boolean {
  return aFrom <= bTo && aTo >= bFrom;
}

const normalizePrefix = (value: string | null | undefined): string =>
  (value ?? '').trim().toLowerCase();

/** Lo que identifica a un emisor: el NIT de sus configs DIAN y su `tax_id` de respaldo. */
export interface IssuerNitSource {
  tax_id?: string | null;
  dian_configurations?: Array<{ nit: string | null }> | null;
}

/**
 * Definición ÚNICA de «mismo emisor»: guardas 017 y 018, números tomados y
 * candado (NIT, prefijo, tipo) al emitir, editar y archivar.
 *
 * - Con configuración DIAN de NIT legible manda ese NIT y `tax_id` NO cuenta:
 *   el `tax_id` de una entidad de tienda puede ser el heredado de la
 *   organización, y contarlo volvía «mismo emisor» a tiendas con NIT propio.
 * - Sin configuración DIAN, o con el NIT vacío, se usa `tax_id`.
 * - Varias configuraciones (una por tipo: facturación, documento soporte,
 *   nómina…) que discrepan: cuentan TODOS sus NIT. La entidad puede emitir con
 *   cualquiera, así que basta compartir uno para ser el mismo emisor: de más se
 *   salta un número, de menos se repite un consecutivo ante la DIAN.
 *
 * NITs normalizados; vacío si no hay ninguno legible.
 */
export function issuerNitsOf(
  entity: IssuerNitSource | null | undefined,
): Set<string> {
  const nits = new Set<string>();
  if (!entity) return nits;
  for (const dc of entity.dian_configurations ?? []) {
    const n = normalizeIssuerNit(dc.nit);
    if (n) nits.add(n);
  }
  if (nits.size > 0) return nits;
  const own_tax = normalizeIssuerNit(entity.tax_id);
  if (own_tax) nits.add(own_tax);
  return nits;
}

/** ¿Comparten al menos un NIT emisor? */
export function sharesIssuerNit(
  entity: IssuerNitSource | null | undefined,
  nits: Set<string>,
): boolean {
  for (const n of issuerNitsOf(entity)) if (nits.has(n)) return true;
  return false;
}

/** NITs emisores de una entidad contable, resueltos con {@link issuerNitsOf}. */
export async function loadIssuerNits(
  client: any,
  accounting_entity_id: number,
): Promise<{ nits: Set<string>; organization_id: number | null }> {
  const entity = await client.accounting_entities?.findFirst?.({
    where: { id: accounting_entity_id },
    select: {
      organization_id: true,
      tax_id: true,
      dian_configurations: { select: { nit: true } },
    },
  });
  return {
    nits: issuerNitsOf(entity),
    organization_id: entity?.organization_id ?? null,
  };
}

/**
 * Candado transaccional por (NIT, prefijo, tipo): la MISMA llave que toma la
 * guarda 017. Un NIT por llave, en orden, para que dos caminos nunca se
 * crucen. Solo dentro de un `tx` interactivo.
 */
export async function lockIssuerNumbering(
  tx: any,
  params: { nits: Iterable<string>; prefix: string; document_type: string },
): Promise<void> {
  const prefix_key = normalizePrefix(params.prefix);
  for (const nit of [...params.nits].sort()) {
    const key = `numbering:${nit}:${prefix_key}:${params.document_type}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  }
}

/** Ids de las entidades de TODA la plataforma que emiten con alguno de `nits`. */
async function entityIdsSharingNits(
  prisma: any,
  nits: Set<string>,
): Promise<number[]> {
  if (nits.size === 0) return [];
  // Candidatos crudos: el valor guardado puede traer DV (`900123456-7`), por eso
  // `startsWith`. La confirmación exacta se hace en memoria tras normalizar.
  const candidates: Array<{ id: number } & IssuerNitSource> =
    (await prisma.accounting_entities.findMany({
      where: {
        OR: [...nits]
          .sort()
          .flatMap((d) => [d, withThousandsDots(d)])
          .flatMap((v) => [
            { tax_id: { startsWith: v } },
            { dian_configurations: { some: { nit: { startsWith: v } } } },
          ]),
      },
      select: {
        id: true,
        tax_id: true,
        dian_configurations: { select: { nit: true } },
      },
    })) ?? [];
  return candidates.filter((c) => sharesIssuerNit(c, nits)).map((c) => c.id);
}

/** Numeración ya registrada con el mismo NIT en OTRA entidad contable. */
export interface NumberingRegisteredElsewhere {
  prefix: string;
  document_type: string;
  range_from: number;
  range_to: number;
}

/**
 * Qué prefijos de la lista ya tiene registrados otra cuenta con el mismo NIT, de
 * cualquier tipo de documento. Solo informa (el rechazo es de la guarda 017).
 * Como la guarda, cruza cuentas y por eso no devuelve ids ni nombres.
 */
export async function findNumberingRegisteredElsewhere(
  prisma: any,
  params: { accounting_entity_id: number; prefixes: string[] },
): Promise<NumberingRegisteredElsewhere[]> {
  if (params.prefixes.length === 0) return [];
  const { nits } = await loadIssuerNits(prisma, params.accounting_entity_id);
  const entity_ids = (await entityIdsSharingNits(prisma, nits)).filter(
    (id) => id !== params.accounting_entity_id,
  );
  if (entity_ids.length === 0) return [];
  return prisma.invoice_resolutions.findMany({
    where: {
      accounting_entity_id: { in: entity_ids },
      prefix: {
        in: params.prefixes.map((prefix) => prefix.trim()),
        mode: 'insensitive',
      },
    },
    select: {
      prefix: true,
      document_type: true,
      range_from: true,
      range_to: true,
    },
  });
}

/**
 * Prefijos (en mayúsculas) que ya tiene registrados cualquier OTRA entidad
 * contable de la plataforma con el mismo NIT emisor, de cualquier tipo y también
 * archivados: su numeración pudo salir ya a nombre de ese NIT (QUI-1431).
 * Cruza cuentas: devuelve solo prefijos, nunca de quién son.
 */
export async function issuerPrefixesElsewhere(
  prisma: any,
  accounting_entity_id: number,
): Promise<Set<string>> {
  const { nits } = await loadIssuerNits(prisma, accounting_entity_id);
  const entity_ids = (await entityIdsSharingNits(prisma, nits)).filter(
    (id) => id !== accounting_entity_id,
  );
  if (entity_ids.length === 0) return new Set();
  const rows: Array<{ prefix: string | null }> =
    await prisma.invoice_resolutions.findMany({
      where: { accounting_entity_id: { in: entity_ids } },
      select: { prefix: true },
    });
  return new Set(rows.map((row) => normalizePrefix(row.prefix).toUpperCase()));
}

export async function assertNoCrossTenantNumberingOverlap(
  prisma: any,
  params: CrossTenantNumberingParams,
): Promise<void> {
  // D10: las series internas de notas/ajustes (NC/ND/NCVS/NDVS/NAS/NAE) no tienen
  // guarda entre cuentas; la numeración no es de la DIAN sino nuestra. Misma
  // definición que `isSingleActiveDocumentType`: `internalSeriesPrefixFor !== null`.
  if (
    internalSeriesPrefixFor(params.document_type as FiscalDocumentType) !== null
  ) {
    return;
  }
  const target = await prisma.accounting_entities.findFirst({
    where: { id: params.accounting_entity_id },
    select: {
      tax_id: true,
      dian_configurations: { select: { nit: true } },
    },
  });
  if (!target) return;

  const nits = issuerNitsOf(target);
  if (nits.size === 0) return;

  const digit_list = [...nits].sort();

  if (params.lock_in_transaction) {
    await lockIssuerNumbering(prisma, {
      nits: digit_list,
      prefix: params.prefix,
      document_type: params.document_type,
    });
  }
  const entity_ids = new Set<number>([
    params.accounting_entity_id,
    ...(await entityIdsSharingNits(prisma, nits)),
  ]);

  const wanted_prefix = normalizePrefix(params.prefix);
  const rows: Array<{
    prefix: string | null;
    range_from: number;
    range_to: number;
  }> = await prisma.invoice_resolutions.findMany({
    where: {
      accounting_entity_id: { in: [...entity_ids] },
      document_type: params.document_type,
      prefix: { equals: params.prefix.trim(), mode: 'insensitive' },
      range_from: { lte: params.range_to },
      range_to: { gte: params.range_from },
      ...(params.exclude_resolution_id !== undefined && {
        id: { not: params.exclude_resolution_id },
      }),
    },
    select: { prefix: true, range_from: true, range_to: true },
  });

  const conflicts = rows.filter(
    (r) =>
      normalizePrefix(r.prefix) === wanted_prefix &&
      rangesOverlap(
        params.range_from,
        params.range_to,
        r.range_from,
        r.range_to,
      ),
  );
  if (conflicts.length === 0) return;

  const occupied_ranges = conflicts.map((r) => ({
    from: r.range_from,
    to: r.range_to,
  }));
  const occupied_text = occupied_ranges
    .map((r) => `${r.from}–${r.to}`)
    .join(', ');
  const example =
    params.prefix.trim().toUpperCase() === 'SETP'
      ? ' Por ejemplo 994000000–994999999.'
      : '';

  throw new VendixHttpException(
    ErrorCodes.INVOICING_RESOLUTION_017,
    `El rango ${params.range_from}–${params.range_to} con prefijo "${params.prefix.trim()}" se cruza con el rango ${occupied_text}, que ya está registrado para este NIT emisor en la plataforma. Elige un sub-rango disjunto.${example}`,
    {
      prefix: params.prefix.trim(),
      document_type: params.document_type,
      requested_range_from: params.range_from,
      requested_range_to: params.range_to,
      occupied_ranges,
    },
  );
}
