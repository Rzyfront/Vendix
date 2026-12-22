import { Prisma } from '@prisma/client';

/**
 * QUI-1207 — única regla para saber qué UVT usa una organización en un año.
 *
 * 1. La sobrescritura de la organización (`uvt_values`) para ese año.
 * 2. La oficial del año (`official_uvt_values`, la fija el súper admin).
 * 3. Si el año no tiene ninguna, la del año anterior más reciente, marcada con
 *    `is_fallback` para que la pantalla lo avise.
 *
 * Es una función y no un servicio para poder leer con el cliente del llamador
 * (`tx`, con alcance de tienda o global) sin tomar otra conexión del pool.
 */
export interface UvtDbClient {
  uvt_values: { findMany: (args: any) => any };
  official_uvt_values: { findFirst: (args: any) => any };
}

export interface ResolvedUvt {
  value: number;
  /** Año pedido. */
  year: number;
  /** Año al que pertenece `value`: distinto de `year` solo si es respaldo. */
  year_used: number;
  source: 'organization' | 'official';
  is_fallback: boolean;
}

interface OverrideRow {
  accounting_entity_id: number | null;
  year: number;
  value_cop: Prisma.Decimal | number | string;
}

const positive = (row: { value_cop: Prisma.Decimal | number | string }) =>
  Number(row.value_cop) > 0;

export async function resolveUvt(
  client: UvtDbClient,
  params: {
    organization_id: number;
    year: number;
    /**
     * Entidad contable del documento. Con ella (aunque sea `null`) solo cuentan
     * su propia fila y la general. Sin ella: la general y, si no hay, la
     * primera registrada de ese año.
     */
    accounting_entity_id?: number | null;
  },
): Promise<ResolvedUvt | null> {
  const { organization_id, year, accounting_entity_id } = params;

  const rows: OverrideRow[] = await client.uvt_values.findMany({
    where: { organization_id, year: { lte: year } },
    select: { accounting_entity_id: true, year: true, value_cop: true },
    orderBy: [{ year: 'desc' }, { id: 'asc' }],
  });
  const usable = rows.filter(
    (row) =>
      positive(row) &&
      (accounting_entity_id === undefined ||
        row.accounting_entity_id === null ||
        row.accounting_entity_id === accounting_entity_id),
  );
  const latest = usable.filter((row) => row.year === usable[0].year);
  const general = latest.find((row) => row.accounting_entity_id === null);
  const own =
    accounting_entity_id != null
      ? latest.find((row) => row.accounting_entity_id === accounting_entity_id)
      : undefined;
  const override = own ?? general ?? latest[0];

  const build = (
    row: { year: number; value_cop: Prisma.Decimal | number | string },
    source: ResolvedUvt['source'],
  ): ResolvedUvt => ({
    value: Number(row.value_cop),
    year,
    year_used: row.year,
    source,
    is_fallback: row.year !== year,
  });

  if (override?.year === year) return build(override, 'organization');

  const official = await client.official_uvt_values.findFirst({
    where: { year: { lte: year } },
    select: { year: true, value_cop: true },
    orderBy: { year: 'desc' },
  });

  if (official && (!override || official.year > override.year)) {
    return build(official, 'official');
  }
  return override ? build(override, 'organization') : null;
}
