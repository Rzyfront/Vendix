import 'reflect-metadata';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Workbook, type Worksheet } from 'exceljs';
import type { Response } from 'express';
import { AccountingReportsController } from './accounting-reports.controller';
import { ResponseService } from '../../../../common/responses/response.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';

/** QUI-1354 — the accounting exports write what the screen method returns. */

type Handler = keyof AccountingReportsController;
type Cell = string | number | null;

const account = (code: string, name: string, debit: number, credit: number, signed: number) => ({
  account_code: code,
  account_name: name,
  total_debit: debit,
  total_credit: credit,
  balance: debit - credit,
  signed_balance: signed,
});
const section = (accounts: ReturnType<typeof account>[]) => ({
  accounts,
  total: accounts.reduce((acc, a) => acc + a.signed_balance, 0),
});
const cash = account('1105', 'Caja', 100, 0, 100);
const sales = account('4135', 'Ventas', 0, 100, 100);

interface Case {
  path: string;
  screen: Handler;
  handler: Handler;
  method: string;
  query: Record<string, unknown>;
  result: unknown;
  empty: unknown;
  base: string;
  sheet: string;
  cells: Cell[][];
}

const DATES = { date_from: '2026-12-01', date_to: '2026-12-12' };

const CASES: Case[] = [
  {
    path: 'trial-balance/export',
    screen: 'getTrialBalance',
    handler: 'exportTrialBalance',
    method: 'getTrialBalance',
    query: { fiscal_period_id: 3, ...DATES },
    result: { accounts: [cash, sales], totals: { total_debit: 100, total_credit: 100 } },
    empty: { accounts: [], totals: { total_debit: 0, total_credit: 0 } },
    base: 'trial_balance',
    sheet: 'Balance de Prueba',
    cells: [
      ['Código', 'Cuenta', 'Débito', 'Crédito', 'Saldo'],
      ['1105', 'Caja', 100, 0, 100],
      ['4135', 'Ventas', 0, 100, 100],
      [null, 'Total', 100, 100, null],
    ],
  },
  {
    path: 'balance-sheet/export',
    screen: 'getBalanceSheet',
    handler: 'exportBalanceSheet',
    method: 'getBalanceSheet',
    query: { fiscal_period_id: 3, ...DATES },
    result: { assets: section([cash]), liabilities: section([]), equity: section([]) },
    empty: { assets: section([]), liabilities: section([]), equity: section([]) },
    base: 'balance_sheet',
    sheet: 'Balance General',
    cells: [
      ['Código', 'Cuenta', 'Monto'],
      ['1105', 'Caja', 100],
      ['', 'Total Activos', 100],
      ['', 'Total Pasivos', 0],
      ['', 'Total Patrimonio', 0],
    ],
  },
  {
    path: 'income-statement/export',
    screen: 'getIncomeStatement',
    handler: 'exportIncomeStatement',
    method: 'getIncomeStatement',
    query: { fiscal_period_id: 3, ...DATES },
    result: {
      revenue: section([sales]), cost_of_sales: section([]), production_costs: section([]),
      gross_profit: 100, operating_expenses: section([]), expenses: section([]), net_income: 100,
    },
    empty: {
      revenue: section([]), cost_of_sales: section([]), production_costs: section([]),
      gross_profit: 0, operating_expenses: section([]), expenses: section([]), net_income: 0,
    },
    base: 'income_statement',
    sheet: 'Estado de Resultados',
    cells: [
      ['Código', 'Cuenta', 'Monto'],
      ['4135', 'Ventas', 100],
      ['', 'Total Ingresos', 100],
      ['', 'Total Costo de ventas', 0],
      ['', 'Total Costos de producción', 0],
      ['', 'Utilidad bruta', 100],
      ['', 'Total Gastos operativos', 0],
      ['', 'Utilidad neta', 100],
    ],
  },
  {
    path: 'general-ledger/export',
    screen: 'getGeneralLedger',
    handler: 'exportGeneralLedger',
    method: 'getGeneralLedger',
    query: { fiscal_period_id: 3, account_id: 9, ...DATES },
    result: {
      opening_balance: 50,
      lines: [{
        entry_date: new Date('2026-12-02T00:00:00.000Z'), entry_number: 'A-1',
        entry_description: 'Venta', debit_amount: 100, credit_amount: 0, running_balance: 150,
      }],
      totals: { total_debit: 100, total_credit: 0, final_balance: 150 },
    },
    empty: { opening_balance: 0, lines: [], totals: { total_debit: 0, total_credit: 0, final_balance: 0 } },
    base: 'general_ledger',
    sheet: 'Libro Mayor',
    cells: [
      ['Fecha', 'No. Asiento', 'Descripción', 'Débito', 'Crédito', 'Saldo'],
      [null, null, 'Saldo inicial', null, null, 50],
      ['2026-12-02', 'A-1', 'Venta', 100, 0, 150],
      [null, null, 'Total', 100, 0, 150],
    ],
  },
  {
    path: 'auxiliary-ledger/export',
    screen: 'getAuxiliaryLedger',
    handler: 'exportAuxiliaryLedger',
    method: 'getAuxiliaryLedger',
    query: { account_code: '1105', ...DATES },
    result: {
      accounts: [{
        account_code: '1105', account_name: 'Caja', opening_balance: 0,
        lines: [{
          entry_date: new Date('2026-12-02T00:00:00.000Z'), entry_number: 'A-1',
          source: { display: 'Factura 1' }, third_party_display: 'Ana', store_name: 'Centro',
          cost_center_name: null, line_description: 'Cobro', debit_amount: 100,
          credit_amount: 0, running_balance: 100,
        }],
      }],
      totals: { total_debit: 100, total_credit: 0 },
      lines_truncated: false,
      line_limit: 5000,
    },
    empty: { accounts: [], totals: { total_debit: 0, total_credit: 0 }, lines_truncated: false },
    base: 'subsidiary_ledger',
    sheet: 'Libro Auxiliar',
    cells: [
      ['Código', 'Cuenta', 'Fecha', 'No. Asiento', 'Documento origen', 'Tercero', 'Tienda', 'Centro de costo', 'Descripción', 'Débito', 'Crédito', 'Saldo'],
      ['1105', 'Caja', null, null, null, null, null, null, 'Saldo inicial', null, null, 0],
      ['1105', 'Caja', '2026-12-02', 'A-1', 'Factura 1', 'Ana', 'Centro', null, 'Cobro', 100, 0, 100],
      [null, null, null, null, null, null, null, null, 'Total', 100, 0, null],
    ],
  },
];

function cellsOf(sheet: Worksheet, width: number): Cell[][] {
  return Array.from({ length: sheet.rowCount }, (_, r) =>
    Array.from({ length: width }, (_, c) => {
      const value = sheet.getRow(r + 1).getCell(c + 1).value;
      if (value === null || value === undefined) return null;
      if (value instanceof Date) return value.toISOString().slice(0, 10);
      return value as string | number;
    }),
  );
}

describe.each(CASES)('AccountingReportsController $path (QUI-1354)', (c) => {
  let headers: Record<string, string>;
  let body: Buffer | undefined;
  let res: Response;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(undefined);
    headers = {};
    body = undefined;
    res = {
      set: jest.fn((values: Record<string, string>) => { Object.assign(headers, values); }),
      end: jest.fn((buffer: Buffer) => { body = buffer; }),
    } as unknown as Response;
  });

  afterEach(() => jest.restoreAllMocks());

  const build = (result: unknown) => {
    const reader = jest.fn().mockResolvedValue(result);
    const controller = new AccountingReportsController(
      { [c.method]: reader } as never,
      {} as never,
      new ResponseService(),
      {} as never,
      { describe: jest.fn().mockResolvedValue([]) } as never,
    );
    const run = () =>
      (controller[c.handler] as unknown as (q: unknown, r: Response) => Promise<void>).call(
        controller,
        c.query,
        res,
      );
    return { reader, run };
  };

  it('is registered with the same permission as the screen', () => {
    const exportHandler = AccountingReportsController.prototype[c.handler] as object;
    const screenHandler = AccountingReportsController.prototype[c.screen] as object;
    expect(Reflect.getMetadata(PATH_METADATA, exportHandler)).toBe(c.path);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, exportHandler)).toEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, screenHandler),
    );
    expect(Reflect.getMetadata(PERMISSIONS_KEY, exportHandler)).toBeDefined();
  });

  it('writes the figures of the screen method, named with the range', async () => {
    const { reader, run } = build(c.result);
    await run();

    expect(reader).toHaveBeenCalledWith(c.query);
    expect(headers['Content-Disposition']).toContain(`${c.base}_2026-12-01_a_2026-12-12.xlsx`);
    const book = new Workbook();
    await book.xlsx.load(body! as unknown as ArrayBuffer);
    expect(cellsOf(book.getWorksheet(c.sheet)!, c.cells[0].length)).toEqual(c.cells);
    expect(book.worksheets[book.worksheets.length - 1].name).toBe('Filtros aplicados');
  });

  it('refuses an empty download', async () => {
    const { run } = build(c.empty);
    await expect(run()).rejects.toMatchObject({ errorCode: 'REPORT_EXPORT_EMPTY' });
    expect(res.end).not.toHaveBeenCalled();
  });
});
