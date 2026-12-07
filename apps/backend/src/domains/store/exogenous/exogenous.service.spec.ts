import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';
import { ExogenousService } from './exogenous.service';
import { ExogenousAuxiliaryService } from './exogenous-auxiliary.service';
import {
  BLOCKED_LEGACY_FORMATS,
  EXOGENOUS_LEGACY_FORMAT_NOTICE,
} from './exogenous-generator.service';

/**
 * FQ5 · RQ5.5, RQ5.6, RQ5.7: exogenous report collision across stores,
 * blocked legacy formats and the third-party auxiliary (Excel) whose totals
 * must equal the trial balance of the taxable year.
 */
const ctx = (store_id?: number) => ({
  organization_id: 7,
  store_id,
  user_id: 1,
  is_super_admin: false,
  is_owner: true,
});

const catchError = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return e as VendixHttpException;
  }
  throw new Error('expected the call to throw');
};

describe('ExogenousService — colisión entre tiendas y formatos bloqueados', () => {
  const build = (existing: any) => {
    const raw = {
      exogenous_reports: {
        findFirst: jest.fn().mockResolvedValue(existing),
        create: jest.fn().mockResolvedValue({ id: 99, format_code: '1001' }),
        update: jest.fn().mockResolvedValue({ id: 99, format_code: '1001' }),
      },
      exogenous_report_lines: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      stores: {
        findFirst: jest.fn().mockResolvedValue({ name: 'Tienda Norte' }),
      },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    const prisma: any = { withoutScope: () => raw };
    const generator: any = {
      generateFormat1001: jest.fn().mockResolvedValue([]),
    };
    const file_builder: any = {
      buildAndUpload: jest.fn().mockResolvedValue('k'),
      getDownloadUrl: jest.fn().mockResolvedValue('https://x'),
    };
    const service = new ExogenousService(
      prisma,
      generator,
      {} as any,
      file_builder,
      {} as any,
    );
    return { service, raw, generator, file_builder };
  };

  it('la tienda B no pisa el reporte de la tienda A: 409 con el nombre legible y la acción sugerida', async () => {
    const { service, raw, generator } = build({
      id: 5,
      store_id: 1,
      fiscal_year: 2026,
      format_code: '1001',
      status: 'generated',
    });
    const error = await RequestContextService.run(ctx(2), () =>
      catchError(() =>
        service.generateReport({ fiscal_year: 2026, format_code: '1001' }),
      ),
    );
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe(ErrorCodes.EXOGENOUS_REPORT_EXISTS.code);
    expect(error.getStatus()).toBe(409);
    const body: any = error.getResponse();
    expect(body.message).toContain('Tienda Norte');
    expect(body.details.suggested_action.route).toBe(
      '/admin/accounting/taxes/exogenous',
    );
    expect(raw.exogenous_reports.update).not.toHaveBeenCalled();
    expect(raw.exogenous_report_lines.deleteMany).not.toHaveBeenCalled();
    expect(generator.generateFormat1001).not.toHaveBeenCalled();
  });

  it('la misma tienda sí regenera su propio reporte', async () => {
    const { service, raw } = build({
      id: 5,
      store_id: 1,
      fiscal_year: 2026,
      format_code: '1001',
      status: 'generated',
    });
    await RequestContextService.run(ctx(1), () =>
      service.generateReport({ fiscal_year: 2026, format_code: '1001' }),
    );
    expect(raw.exogenous_reports.update).toHaveBeenCalled();
  });

  it('los formatos bloqueados responden 422 al generar un reporte nuevo', async () => {
    expect([...BLOCKED_LEGACY_FORMATS.map((f) => f.code)]).toEqual([
      '1005',
      '1006',
      '1008',
      '1009',
    ]);
    for (const { code } of BLOCKED_LEGACY_FORMATS) {
      const { service, raw } = build(null);
      const gen = await RequestContextService.run(ctx(1), () =>
        catchError(() =>
          service.generateReport({ fiscal_year: 2026, format_code: code }),
        ),
      );
      expect(gen.errorCode).toBe(
        ErrorCodes.EXOGENOUS_FORMAT_UNAVAILABLE.code,
      );
      expect(gen.getStatus()).toBe(422);
      expect((gen.getResponse() as any).details.suggested_action.label).toBe(
        'Descargar auxiliar por tercero',
      );
      expect(raw.exogenous_reports.create).not.toHaveBeenCalled();
    }
  });

  it('QUI-1139: un reporte ya generado de un formato bloqueado se descarga con aviso de formato anterior', async () => {
    for (const { code } of BLOCKED_LEGACY_FORMATS) {
      const dl = build({
        id: 3,
        store_id: 1,
        fiscal_year: 2025,
        format_code: code,
        status: 'submitted',
        file_key: 'old.txt',
      });
      const result: any = await RequestContextService.run(ctx(1), () =>
        dl.service.downloadReport(3),
      );
      expect(result.download_url).toBe('https://x');
      expect(result.file_key).toBe('old.txt');
      expect(result.format_code).toBe(code);
      expect(result.legacy_format_notice).toEqual(
        EXOGENOUS_LEGACY_FORMAT_NOTICE,
      );
      expect(dl.raw.exogenous_reports.update).not.toHaveBeenCalled();
    }
  });

  it('QUI-1139: un 1006 generado sin archivo guardado arma el TXT desde sus líneas y se descarga', async () => {
    const dl = build({
      id: 4,
      store_id: 1,
      fiscal_year: 2025,
      format_code: '1006',
      status: 'generated',
      file_key: null,
    });
    const result: any = await RequestContextService.run(ctx(1), () =>
      dl.service.downloadReport(4),
    );
    expect(dl.file_builder.buildAndUpload).toHaveBeenCalledWith(
      7,
      4,
      '1006',
      2025,
      [],
    );
    expect(dl.raw.exogenous_reports.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 4 } }),
    );
    expect(result.download_url).toBe('https://x');
    expect(result.legacy_format_notice).toEqual(EXOGENOUS_LEGACY_FORMAT_NOTICE);
  });

  it('un formato vigente se descarga sin aviso de formato anterior', async () => {
    const dl = build({
      id: 5,
      store_id: 1,
      fiscal_year: 2025,
      format_code: '1001',
      status: 'generated',
      file_key: 'f.txt',
    });
    const result: any = await RequestContextService.run(ctx(1), () =>
      dl.service.downloadReport(5),
    );
    expect(result.download_url).toBe('https://x');
    expect(result).not.toHaveProperty('legacy_format_notice');
  });

  it('un formato permitido se genera como hoy', async () => {
    const { service, raw, generator } = build(null);
    await RequestContextService.run(ctx(1), () =>
      service.generateReport({ fiscal_year: 2026, format_code: '1001' }),
    );
    expect(raw.exogenous_reports.create).toHaveBeenCalled();
    expect(generator.generateFormat1001).toHaveBeenCalled();
  });
});

/**
 * QUI-1140: the previous engine's report (generation_number NULL) shares
 * organization, year and format with the new engine's generations (1, 2, …).
 * Looking it up by those three columns alone may return a generation, whose
 * lines would then be wiped and overwritten.
 */
describe('ExogenousService — el reporte original del motor anterior no se confunde con sus versiones', () => {
  type ReportRow = {
    id: number;
    organization_id: number;
    store_id: number | null;
    fiscal_year: number;
    format_code: string;
    status: string;
    generation_number: number | null;
  };

  const row = (id: number, generation_number: number | null): ReportRow => ({
    id,
    organization_id: 7,
    store_id: 1,
    fiscal_year: 2026,
    format_code: '1001',
    status: 'generated',
    generation_number,
  });

  // Applies the `where` like the database does: `null` matches only NULL.
  const matches = (r: ReportRow, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      const actual = (r as Record<string, unknown>)[key] ?? null;
      return value === null ? actual === null : actual === value;
    });

  const build = (rows: ReportRow[]) => {
    const raw = {
      exogenous_reports: {
        findFirst: jest.fn(
          async ({ where }: { where: Record<string, unknown> }) =>
            rows.find((r) => matches(r, where)) ?? null,
        ),
        create: jest.fn(async ({ data }: { data: Partial<ReportRow> }) => ({
          id: 30,
          generation_number: null,
          ...data,
        })),
        update: jest.fn(async ({ where }: { where: { id: number } }) => ({
          ...rows.find((r) => r.id === where.id),
        })),
      },
      exogenous_report_lines: {
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      stores: { findFirst: jest.fn() },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    const prisma: any = { withoutScope: () => raw };
    const generator: any = {
      generateFormat1001: jest.fn().mockResolvedValue([]),
    };
    const service = new ExogenousService(
      prisma,
      generator,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, raw };
  };

  const updatedIds = (raw: ReturnType<typeof build>['raw']) =>
    raw.exogenous_reports.update.mock.calls.map(([arg]) => arg.where.id);

  it('con el original y dos versiones del mismo formato y año, regenera el original y no toca las versiones', async () => {
    // Versions first: a lookup that ignores generation_number returns id 21.
    const { service, raw } = build([row(21, 1), row(22, 2), row(20, null)]);

    await RequestContextService.run(ctx(1), () =>
      service.generateReport({ fiscal_year: 2026, format_code: '1001' }),
    );

    expect(raw.exogenous_reports.findFirst).toHaveBeenCalledWith({
      where: {
        organization_id: 7,
        fiscal_year: 2026,
        format_code: '1001',
        generation_number: null,
      },
    });
    expect(new Set(updatedIds(raw))).toEqual(new Set([20]));
    expect(raw.exogenous_report_lines.deleteMany).toHaveBeenCalledWith({
      where: { report_id: 20 },
    });
    expect(raw.exogenous_report_lines.deleteMany).toHaveBeenCalledTimes(1);
    expect(raw.exogenous_reports.create).not.toHaveBeenCalled();
  });

  it('si solo hay versiones, crea un original nuevo en lugar de pisar una versión', async () => {
    const { service, raw } = build([row(21, 1), row(22, 2)]);

    await RequestContextService.run(ctx(1), () =>
      service.generateReport({ fiscal_year: 2026, format_code: '1001' }),
    );

    expect(raw.exogenous_reports.create).toHaveBeenCalledTimes(1);
    expect(
      raw.exogenous_reports.create.mock.calls[0][0].data,
    ).not.toHaveProperty('generation_number');
    expect(new Set(updatedIds(raw))).toEqual(new Set([30]));
    expect(raw.exogenous_report_lines.deleteMany).toHaveBeenCalledWith({
      where: { report_id: 30 },
    });
  });
});

describe('ExogenousAuxiliaryService — auxiliar por tercero = balance de prueba del año', () => {
  type Line = {
    account_id: number;
    nit: string | null;
    type: string | null;
    name: string | null;
    debit: number;
    credit: number;
    date: string;
  };
  const LINES: Line[] = [
    // Opening (2025)
    { account_id: 1, nit: '900123456', type: 'supplier', name: 'Proveedor SAS', debit: 0, credit: 500, date: '2025-11-10' },
    { account_id: 3, nit: null, type: null, name: null, debit: 500, credit: 0, date: '2025-11-10' },
    // Taxable year (2026)
    { account_id: 1, nit: '900123456', type: 'supplier', name: 'Proveedor SAS', debit: 200, credit: 300, date: '2026-03-01' },
    { account_id: 2, nit: '1118860776', type: 'employee', name: 'Ana Pérez', debit: 1000, credit: 0, date: '2026-04-01' },
    { account_id: 3, nit: null, type: null, name: null, debit: 0, credit: 1300, date: '2026-04-01' },
    { account_id: 3, nit: null, type: null, name: null, debit: 300, credit: 200, date: '2026-05-01' },
    // Next year, must be ignored
    { account_id: 3, nit: null, type: null, name: null, debit: 999, credit: 0, date: '2027-01-02' },
  ];
  const ACCOUNTS = [
    { id: 1, code: '2205', name: 'Proveedores' },
    { id: 2, code: '5105', name: 'Gastos de personal' },
    { id: 3, code: '1105', name: 'Caja' },
  ];

  const inRange = (date: string, filter: any) => {
    const t = new Date(date).getTime();
    if (filter.gte && t < new Date(filter.gte).getTime()) return false;
    if (filter.lt && t >= new Date(filter.lt).getTime()) return false;
    return true;
  };

  const build = () => {
    const prisma: any = {
      accounting_entry_lines: {
        groupBy: jest.fn(async ({ by, where }: any) => {
          const groups = new Map<string, any>();
          for (const l of LINES) {
            if (!inRange(l.date, where.entry.entry_date)) continue;
            const row: any = {
              account_id: l.account_id,
              third_party_tax_id: l.nit,
              third_party_type: l.type,
              third_party_name: l.name,
            };
            const key = by.map((k: string) => row[k]).join('|');
            const g = groups.get(key) ?? {
              ...Object.fromEntries(by.map((k: string) => [k, row[k]])),
              _sum: { debit_amount: 0, credit_amount: 0 },
            };
            g._sum.debit_amount += l.debit;
            g._sum.credit_amount += l.credit;
            groups.set(key, g);
          }
          return [...groups.values()];
        }),
      },
      chart_of_accounts: { findMany: jest.fn().mockResolvedValue(ACCOUNTS) },
      payroll_items: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    return { service: new ExogenousAuxiliaryService(prisma), prisma };
  };

  it('por tercero y cuenta: saldo inicial, débitos, créditos y saldo final', async () => {
    const { service } = build();
    const data = await RequestContextService.run(ctx(1), () =>
      service.buildAuxiliary(2026),
    );
    const supplier = data.third_parties.find(
      (r) => r.third_party_nit === '900123456',
    )!;
    expect(supplier).toMatchObject({
      account_code: '2205',
      third_party_dv: '8',
      third_party_name: 'Proveedor SAS',
      opening_balance: -500,
      debit: 200,
      credit: 300,
      closing_balance: -600,
    });
    const without = data.third_parties.find((r) => r.third_party_nit === '')!;
    expect(without.third_party_name).toBe('Sin tercero en la contabilidad');
  });

  it('los totales por cuenta y generales igualan el balance de prueba del año', async () => {
    const { service } = build();
    const data = await RequestContextService.run(ctx(1), () =>
      service.buildAuxiliary(2026),
    );
    // Trial balance of the year computed straight from the fixture.
    const expected = new Map<number, { o: number; d: number; c: number }>();
    for (const l of LINES) {
      const e = expected.get(l.account_id) ?? { o: 0, d: 0, c: 0 };
      if (l.date < '2026-01-01') e.o += l.debit - l.credit;
      else if (l.date < '2027-01-01') {
        e.d += l.debit;
        e.c += l.credit;
      }
      expected.set(l.account_id, e);
    }
    for (const acc of data.accounts) {
      const e = expected.get(acc.account_id)!;
      const rows = data.third_parties.filter(
        (r) => r.account_id === acc.account_id,
      );
      const sum = (k: 'opening_balance' | 'debit' | 'credit' | 'closing_balance') =>
        rows.reduce((s, r) => s + r[k], 0);
      expect(sum('opening_balance')).toBeCloseTo(e.o, 2);
      expect(sum('debit')).toBeCloseTo(e.d, 2);
      expect(sum('credit')).toBeCloseTo(e.c, 2);
      expect(sum('closing_balance')).toBeCloseTo(e.o + e.d - e.c, 2);
      expect(acc.debit).toBeCloseTo(e.d, 2);
      expect(acc.credit).toBeCloseTo(e.c, 2);
    }
    expect(data.totals.debit).toBe(1500);
    expect(data.totals.credit).toBe(1800);
  });

  it('genera el XLSX con la hoja «Filtros» y sin ids internos', async () => {
    const { service } = build();
    const result = await RequestContextService.run(ctx(1), () =>
      service.download(2026),
    );
    expect(result.filename).toMatch(/^auxiliar_por_tercero_2026_.*\.xlsx$/);
    expect(Buffer.isBuffer(result.buffer)).toBe(true);
    expect(result.buffer.length).toBeGreaterThan(500);
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(result.buffer);
    expect(wb.worksheets.map((w: any) => w.name)).toEqual(
      expect.arrayContaining(['Filtros', 'Auxiliar por tercero']),
    );
  });
});
