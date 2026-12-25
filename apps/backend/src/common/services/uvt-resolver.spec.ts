import { resolveUvt } from './uvt-resolver';

type Row = {
  organization_id: number;
  accounting_entity_id: number | null;
  year: number;
  value_cop: number;
};

/** Cliente en memoria: aplica los filtros que `resolveUvt` pide de verdad. */
function client(overrides: Row[], officials: Record<number, number>) {
  return {
    uvt_values: {
      findMany: jest.fn(async ({ where }: any) =>
        overrides
          .filter(
            (r) =>
              r.organization_id === where.organization_id &&
              r.year <= where.year.lte,
          )
          .sort((a, b) => b.year - a.year),
      ),
    },
    official_uvt_values: {
      findFirst: jest.fn(async ({ where }: any) => {
        const year = Object.keys(officials)
          .map(Number)
          .filter((y) => y <= where.year.lte)
          .sort((a, b) => b - a)[0];
        return year ? { year, value_cop: officials[year] } : null;
      }),
    },
  };
}

const OFFICIAL = { 2025: 49799, 2026: 52374 };
const override = (
  organization_id: number,
  year: number,
  value_cop: number,
  accounting_entity_id: number | null = null,
): Row => ({ organization_id, year, value_cop, accounting_entity_id });

describe('resolveUvt (QUI-1207)', () => {
  it('una organización sin configurar hereda la oficial, y la nueva al cargarla', async () => {
    await expect(
      resolveUvt(client([], OFFICIAL), { organization_id: 9, year: 2026 }),
    ).resolves.toMatchObject({ value: 52374, source: 'official', is_fallback: false });
    await expect(
      resolveUvt(client([], { ...OFFICIAL, 2027: 55000 }), {
        organization_id: 9,
        year: 2027,
      }),
    ).resolves.toMatchObject({ value: 55000, year_used: 2027, is_fallback: false });
  });

  it('la sobrescritura de una organización no afecta a las demás', async () => {
    const db = client([override(1, 2026, 60000)], OFFICIAL);
    await expect(
      resolveUvt(db, { organization_id: 1, year: 2026 }),
    ).resolves.toMatchObject({ value: 60000, source: 'organization' });
    await expect(
      resolveUvt(db, { organization_id: 2, year: 2026 }),
    ).resolves.toMatchObject({ value: 52374, source: 'official' });
  });

  it('un documento de 2025 usa la UVT 2025 aunque existan las siguientes', async () => {
    const db = client([override(1, 2026, 60000)], { ...OFFICIAL, 2027: 55000 });
    await expect(
      resolveUvt(db, { organization_id: 1, year: 2025 }),
    ).resolves.toMatchObject({ value: 49799, year_used: 2025, is_fallback: false });
  });

  it('sin UVT del año usa la anterior y lo marca', async () => {
    await expect(
      resolveUvt(client([], OFFICIAL), { organization_id: 1, year: 2027 }),
    ).resolves.toEqual({
      value: 52374,
      year: 2027,
      year_used: 2026,
      source: 'official',
      is_fallback: true,
    });
  });

  it('el respaldo es el año más reciente: propia del mismo año gana, propia vieja no', async () => {
    await expect(
      resolveUvt(client([override(1, 2026, 60000)], OFFICIAL), {
        organization_id: 1,
        year: 2027,
      }),
    ).resolves.toMatchObject({ value: 60000, year_used: 2026, is_fallback: true });
    await expect(
      resolveUvt(client([override(1, 2025, 40000)], OFFICIAL), {
        organization_id: 1,
        year: 2027,
      }),
    ).resolves.toMatchObject({ value: 52374, source: 'official' });
  });

  it('con entidad contable: la suya, luego la general; nunca la de otra', async () => {
    const db = client(
      [override(1, 2026, 61000, 5), override(1, 2026, 60000)],
      OFFICIAL,
    );
    const at = (accounting_entity_id: number | null | undefined) =>
      resolveUvt(db, { organization_id: 1, year: 2026, accounting_entity_id });
    await expect(at(5)).resolves.toMatchObject({ value: 61000 });
    await expect(at(6)).resolves.toMatchObject({ value: 60000 });
    await expect(at(undefined)).resolves.toMatchObject({ value: 60000 });
    await expect(
      resolveUvt(client([override(1, 2026, 61000, 5)], OFFICIAL), {
        organization_id: 1,
        year: 2026,
        accounting_entity_id: 6,
      }),
    ).resolves.toMatchObject({ value: 52374, source: 'official' });
  });

  it('ignora un valor en cero y devuelve null si no hay ninguna anterior', async () => {
    await expect(
      resolveUvt(client([override(1, 2026, 0)], OFFICIAL), {
        organization_id: 1,
        year: 2026,
      }),
    ).resolves.toMatchObject({ value: 52374 });
    await expect(
      resolveUvt(client([], OFFICIAL), { organization_id: 1, year: 2020 }),
    ).resolves.toBeNull();
  });
});
