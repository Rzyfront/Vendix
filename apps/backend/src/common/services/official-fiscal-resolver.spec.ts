import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  applyOfficialWithholding,
  civilDateForYear,
  colombiaToday,
  OfficialFiscalKind,
  parseOfficialFiscalData,
  resolveOfficialFiscalTable,
} from './official-fiscal-resolver';

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const withholding = (rate: number) => ({
  rate,
  min_uvt_threshold: 10,
  applies_to: 'purchase',
  supplier_type_filter: 'any',
  withholding_type: 'retefuente',
});

/** Imita el `where` y el `orderBy` de la consulta sobre filas en memoria. */
function client(rows: any[]) {
  const findMany = jest.fn(async ({ where }: any) =>
    rows
      .filter(
        (row) =>
          row.kind === where.kind &&
          row.status === where.status &&
          row.effective_from <= where.effective_from.lte &&
          (!where.code || where.code.in.includes(row.code)),
      )
      .sort(
        (a, b) =>
          a.code.localeCompare(b.code) || b.effective_from - a.effective_from,
      ),
  );
  return { official_fiscal_versions: { findMany } };
}
const version = (over: object) => ({
  id: 1,
  kind: 'withholding',
  code: 'RF_COMPRAS',
  name: 'Compras',
  status: 'active',
  data: withholding(0.025),
  effective_from: day('2026-07-01'),
  source_ref: null,
  source_url: null,
  ...over,
});

describe('tabla oficial fiscal (QUI-1208)', () => {
  it('el año cambia a la medianoche de Colombia, no a la de UTC', () => {
    expect(colombiaToday(new Date('2027-01-01T04:59:59Z'))).toBe('2026-12-31');
    expect(colombiaToday(new Date('2027-01-01T05:00:00Z'))).toBe('2027-01-01');
  });

  it('un documento que solo conoce su año usa hoy, su último día o su primero', () => {
    const now = new Date('2026-12-23T12:00:00Z');
    expect(civilDateForYear(2026, now)).toBe('2026-12-23');
    expect(civilDateForYear(2025, now)).toBe('2025-12-31');
    expect(civilDateForYear(2027, now)).toBe('2027-01-01');
  });

  describe('versión vigente por fecha', () => {
    const db = client([
      version({}),
      version({ id: 2, data: withholding(0.03), effective_from: day('2027-01-01') }),
      version({ id: 3, code: 'BORRADOR', status: 'draft' }),
    ]);
    const rate = async (on_date: string) =>
      (await resolveOfficialFiscalTable(db, { kind: 'withholding', on_date })).get(
        'RF_COMPRAS',
      )?.data.rate;

    it('el 31-dic rige la anterior y el 1-ene la nueva', async () => {
      await expect(rate('2026-12-31')).resolves.toBe(0.025);
      await expect(rate('2027-01-01')).resolves.toBe(0.03);
    });

    it('antes de la primera versión no hay valor, y un borrador nunca aparece', async () => {
      await expect(rate('2026-06-30')).resolves.toBeUndefined();
      const table = await resolveOfficialFiscalTable(db, {
        kind: 'withholding',
        on_date: '2027-06-01',
      });
      expect([...table.keys()]).toEqual(['RF_COMPRAS']);
    });
  });

  describe('conceptos de la organización', () => {
    const own = { rate: '0.02500', min_uvt_threshold: '27.00' };

    it('sin vínculo usa lo propio y no consulta la tabla', async () => {
      const db = client([version({ data: withholding(0.9) })]);
      const [result] = await applyOfficialWithholding(db, [own], '2026-12-23');
      expect(result).toMatchObject({ rate: 0.025, min_uvt_threshold: 27, official: null });
      expect(db.official_fiscal_versions.findMany).not.toHaveBeenCalled();
    });

    it('con vínculo: lo propio hasta el día anterior y lo oficial desde que lo aceptó', async () => {
      const db = client([
        version({ data: withholding(0.035) }),
        version({ data: withholding(0.04), effective_from: day('2027-01-01') }),
      ]);
      const linked = {
        ...own,
        official_code: 'RF_COMPRAS',
        official_since: day('2026-12-23'),
      };
      const on = async (date: string) => {
        const [r] = await applyOfficialWithholding(db, [linked], date);
        return [r.rate, r.min_uvt_threshold];
      };
      await expect(on('2026-12-22')).resolves.toEqual([0.025, 27]);
      await expect(on('2026-12-23')).resolves.toEqual([0.035, 10]);
      await expect(on('2026-12-31')).resolves.toEqual([0.035, 10]);
      await expect(on('2027-01-01')).resolves.toEqual([0.04, 10]);
    });

    it('si lo oficial dejó de existir vuelve a lo propio, nunca a cero', async () => {
      const [r] = await applyOfficialWithholding(
        client([]),
        [{ ...own, official_code: 'X', official_since: day('2026-01-01') }],
        '2026-12-23',
      );
      expect(r).toMatchObject({ rate: 0.025, official: null });
    });
  });

  describe('exento y excluido son figuras distintas', () => {
    const tax = (data: object) => parseOfficialFiscalData('tax_rate', data);

    it('exento es IVA 0 %; excluido no lleva tarifa', () => {
      expect(tax({ tax_type: 'iva', treatment: 'exento', rate: 0 }).data?.rate).toBe(0);
      expect(tax({ tax_type: 'iva', treatment: 'excluido', rate: null }).data?.rate).toBeNull();
      expect(tax({ tax_type: 'iva', treatment: 'exento', rate: null }).error).toBeDefined();
      expect(tax({ tax_type: 'iva', treatment: 'excluido', rate: 0 }).error).toBeDefined();
      expect(tax({ tax_type: 'inc', treatment: 'exento', rate: 0 }).error).toBeDefined();
    });

    it('un gravado sin porcentaje solo vale fuera del IVA y con explicación', () => {
      const bag = { tax_type: 'inc', treatment: 'gravado', rate: null };
      expect(tax({ ...bag, detail: '70 pesos por bolsa' }).data?.rate).toBeNull();
      expect(tax(bag).error).toBeDefined();
      expect(tax({ ...bag, tax_type: 'iva', detail: 'x' }).error).toBeDefined();
      expect(tax({ tax_type: 'iva', treatment: 'gravado', rate: 0 }).error).toBeDefined();
    });
  });

  it('la tabla de salarios no admite huecos entre rangos', () => {
    const row = (from_uvt: number, to_uvt: number | null) => ({
      from_uvt,
      to_uvt,
      marginal_rate: 0,
      add_uvt: 0,
    });
    const parse = (...brackets: object[]) =>
      parseOfficialFiscalData('salary_table', { brackets });
    expect(parse(row(0, 95), row(95, null)).data).toBeDefined();
    expect(parse(row(0, 95), row(96, null)).error).toContain('95 UVT');
    expect(parse(row(0, 95)).error).toBeDefined();
  });

  it('las migraciones no activan ningún valor de ley', () => {
    const root = join(__dirname, '../../../prisma/migrations');
    const files = readdirSync(root).filter((name) =>
      /^202704261208[123]0_official/.test(name),
    );
    expect(files).toHaveLength(3);
    for (const name of files) {
      const sql = readFileSync(join(root, name, 'migration.sql'), 'utf8');
      expect(sql).not.toMatch(/'active'\s*,|SET\s+"?status/i);
    }
  });

  it('la siembra es válida: 97 valores con norma, enlace y tarifa existente', () => {
    const root = join(__dirname, '../../../prisma/migrations');
    const sql = readdirSync(root)
      .filter((name) => /^202704261208[123]0_official/.test(name))
      .map((name) => readFileSync(join(root, name, 'migration.sql'), 'utf8'))
      .join('\n');
    const text = "'((?:[^']|'')*)'";
    const rows = [
      ...sql.matchAll(
        new RegExp(
          `\\(${text}, ${text}, ${text},\\s*${text}::jsonb,\\s*DATE ${text}, 'draft', (?:true|false), ${text},\\s*${text},`,
          'g',
        ),
      ),
    ].map(([, kind, code, , data, , source_ref, source_url]) => ({
      kind: kind as OfficialFiscalKind,
      code,
      data: JSON.parse(data.replace(/''/g, "'")),
      source_ref,
      source_url,
    }));
    const count = (kind: string) => rows.filter((row) => row.kind === kind).length;
    expect(
      ['withholding', 'salary_table', 'tax_rate', 'product_category'].map(count),
    ).toEqual([23, 1, 10, 63]);

    const rates = new Set(rows.filter((r) => r.kind === 'tax_rate').map((r) => r.code));
    const bad = rows.filter(
      (row) =>
        parseOfficialFiscalData(row.kind, row.data).error !== undefined ||
        !row.source_ref ||
        !/^https?:\/\/(normograma\.dian|www\.(dian|secretariasenado|corteconstitucional))\.gov\.co\//.test(row.source_url) ||
        (row.kind === 'product_category' && !rates.has(row.data.tax_rate_code)),
    );
    expect(bad.map((row) => `${row.code} ${row.source_url}`)).toEqual([]);
  });
});
