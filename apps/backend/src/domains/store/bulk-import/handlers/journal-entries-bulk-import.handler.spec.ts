import { VendixHttpException, ErrorCodes } from '@common/errors';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import {
  JournalEntriesBulkImportHandler,
  OPENING_BALANCE_REFERENCE,
} from './journal-entries-bulk-import.handler';

const PERIOD = {
  id: 3,
  name: 'Diciembre 2026',
  start_date: new Date('2026-12-01T00:00:00.000Z'),
  end_date: new Date('2026-12-31T00:00:00.000Z'),
};
const ACCOUNTS = [
  { id: 1, code: '1105', name: 'Caja', accepts_entries: true, is_active: true },
  { id: 2, code: '4135', name: 'Ventas', accepts_entries: true, is_active: true },
];

function build(
  opts: { entityId?: number | null; accounts?: any[]; periods?: any[]; importEntries?: any } = {},
) {
  const prisma: any = {
    chart_of_accounts: {
      findMany: jest.fn().mockResolvedValue(opts.accounts ?? ACCOUNTS),
    },
    fiscal_periods: {
      findMany: jest.fn().mockResolvedValue(opts.periods ?? [PERIOD]),
    },
  };
  const fiscalScope: any = {
    findFiscalAccountingEntityId: jest
      .fn()
      .mockResolvedValue(opts.entityId === undefined ? 5 : opts.entityId),
  };
  const journalEntries: any = {
    importEntries: jest.fn(
      opts.importEntries ??
        (async (entries: any[]) =>
          entries.map((e, i) => ({
            reference: e.reference,
            entry_number: `AE-2026-00000${i + 1}`,
          }))),
    ),
  };
  const handler = new JournalEntriesBulkImportHandler(
    prisma,
    fiscalScope,
    journalEntries,
    new BulkColumnMapperService(),
  );
  return { handler, prisma, fiscalScope, journalEntries };
}

function ctx(
  rows: Array<Record<string, string>>,
  extra: { input?: any; missing_required?: string[][] } = {},
): any {
  return {
    store_id: 10,
    organization_id: 1,
    user_id: 7,
    permissions: [],
    raw_rows: rows.map((mapped, i) => ({ row_number: i + 1, raw: mapped, mapped })),
    headers: Object.keys(rows[0] ?? {}),
    mapped_columns: [],
    unmapped_with_data: [],
    missing_required: extra.missing_required ?? [],
    untrusted_warnings: [],
    input: extra.input ?? {},
  };
}

const row = (reference: string, account: string, debit: string, credit: string, extra = {}) => ({
  entry_reference: reference,
  entry_date: '2026-12-10',
  entry_description: 'Venta',
  account_code: account,
  debit,
  credit,
  ...extra,
});

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('JournalEntriesBulkImportHandler (u0-06 characterization)', () => {
  describe('happy path', () => {
    it('dryRun: a balanced entry becomes create rows with resolved account and period', async () => {
      const { handler, prisma, fiscalScope } = build();
      const out = await handler.dryRun(
        ctx([row('A-001', '1105', '1.000,50', ''), row('A-001', '4135', '', '1.000,50')]),
      );

      expect(fiscalScope.findFiscalAccountingEntityId).toHaveBeenCalledWith({
        organization_id: 1,
        store_id: 10,
      });
      expect(prisma.chart_of_accounts.findMany).toHaveBeenCalledWith({
        where: { accounting_entity_id: 5, code: { in: ['1105', '4135'] } },
        select: { id: true, code: true, name: true, accepts_entries: true, is_active: true },
      });
      expect(prisma.fiscal_periods.findMany).toHaveBeenCalledWith({
        where: { accounting_entity_id: 5, status: 'open' },
        select: { id: true, name: true, start_date: true, end_date: true },
      });
      expect(out.issues).toEqual([]);
      expect(out.duplicates).toEqual([]);
      expect(out.pending_decisions).toEqual([]);
      expect(out.rows.map((r) => [r.row_number, r.action, r.issues])).toEqual([
        [1, 'create', []],
        [2, 'create', []],
      ]);
      expect(out.rows[0].data).toEqual(
        expect.objectContaining({
          reference: 'A-001',
          entry_date: '2026-12-10',
          entry_description: 'Venta',
          account_id: 1,
          account_code: '1105',
          account_name: 'Caja',
          debit: 1000.5,
          credit: 0,
          fiscal_period_id: 3,
          period_name: 'Diciembre 2026',
        }),
      );
      expect(out.rows[1].data).toEqual(
        expect.objectContaining({ account_id: 2, debit: 0, credit: 1000.5 }),
      );
      expect(out.handler_meta).toEqual({
        kind: 'journal_entries',
        opening_balance_date: null,
        entries: [
          {
            reference: 'A-001',
            date: '2026-12-10',
            period: 'Diciembre 2026',
            lines: 2,
            total_debit: 1000.5,
            total_credit: 1000.5,
            difference: 0,
            balanced: true,
            valid: true,
          },
        ],
        totals: {
          entries: 1,
          lines: 2,
          total_debit: 1000.5,
          total_credit: 1000.5,
          difference: 0,
          balanced: true,
        },
      });
    });

    it('dryRun: opening balances use one reference and the cut-off date', async () => {
      const { handler } = build();
      const out = await handler.dryRun(
        ctx(
          [
            { account_code: '1105', debit: '500', credit: '' },
            { account_code: '4135', debit: '', credit: '500' },
          ],
          { input: { opening_balance_date: '2026-12-31' } },
        ),
      );
      expect(out.rows.map((r) => r.action)).toEqual(['create', 'create']);
      expect(out.rows[0].data.reference).toBe(OPENING_BALANCE_REFERENCE);
      expect(out.handler_meta).toMatchObject({
        kind: 'opening_balances',
        opening_balance_date: '2026-12-31',
        entries: [{ reference: 'SALDOS-INICIALES', date: '2026-12-31', valid: true, lines: 2 }],
      });
    });

    it('applyPage: groups rows by reference, calls importEntries once and labels rows with the entry number', async () => {
      const { handler, journalEntries } = build();
      const dry = await handler.dryRun(
        ctx([
          row('A-001', '1105', '100', '', { third_party_tax_id: '900.123.456', third_party_dv: '7' }),
          row('A-001', '4135', '', '100'),
          row('A-002', '1105', '50', ''),
          row('A-002', '4135', '', '50'),
        ]),
      );
      const result = await handler.applyPage({} as any, dry.rows, {} as any);

      expect(journalEntries.importEntries).toHaveBeenCalledTimes(1);
      const sent = journalEntries.importEntries.mock.calls[0][0];
      expect(sent).toHaveLength(2);
      expect(sent[0]).toEqual({
        reference: 'A-001',
        fiscal_period_id: 3,
        entry_date: '2026-12-10',
        description: 'Venta',
        lines: [
          {
            account_id: 1,
            description: null,
            debit_amount: 100,
            credit_amount: 0,
            third_party_document_type: null,
            third_party_tax_id: '900123456',
            third_party_dv: '7',
            third_party_name: null,
          },
          {
            account_id: 2,
            description: null,
            debit_amount: 0,
            credit_amount: 100,
            third_party_document_type: null,
            third_party_tax_id: null,
            third_party_dv: null,
            third_party_name: null,
          },
        ],
      });
      expect(sent[1].reference).toBe('A-002');
      expect(result).toEqual([
        { row: 1, status: 'created', label: 'AE-2026-000001' },
        { row: 2, status: 'created', label: 'AE-2026-000001' },
        { row: 3, status: 'created', label: 'AE-2026-000002' },
        { row: 4, status: 'created', label: 'AE-2026-000002' },
      ]);
    });
  });

  describe('invalid rows and entries', () => {
    it('unbalanced entry: every row gets ENTRY_INVALID with the exact message and the entry is not valid', async () => {
      const { handler } = build();
      const out = await handler.dryRun(
        ctx([row('A-001', '1105', '100', ''), row('A-001', '4135', '', '90')]),
      );
      const message =
        'El asiento A-001 no cuadra: débitos 100, créditos 90, diferencia 10.';
      expect(out.rows.map((r) => r.action)).toEqual(['error', 'error']);
      expect(out.rows[0].issues).toEqual([
        { row: 1, code: 'ENTRY_INVALID', message, severity: 'error' },
      ]);
      expect(out.rows[1].issues).toEqual([
        { row: 2, code: 'ENTRY_INVALID', message, severity: 'error' },
      ]);
      expect(out.handler_meta).toMatchObject({
        entries: [{ reference: 'A-001', balanced: false, difference: 10, valid: false }],
        totals: { balanced: false, difference: 10 },
      });
    });

    it('unknown account: ACCOUNT_NOT_FOUND on its row and ENTRY_HAS_INVALID_ROWS on the others', async () => {
      const { handler } = build();
      const out = await handler.dryRun(
        ctx([row('A-001', '1105', '100', ''), row('A-001', '9999', '', '100')]),
      );
      expect(out.rows[1].issues).toEqual([
        {
          row: 2,
          field: 'account_code',
          code: 'ACCOUNT_NOT_FOUND',
          message: 'La cuenta 9999 no existe en el plan de cuentas de esta tienda.',
          severity: 'error',
        },
      ]);
      expect(out.rows[0].issues).toEqual([
        {
          row: 1,
          code: 'ENTRY_HAS_INVALID_ROWS',
          message:
            'El asiento A-001 no se importa completo porque tiene filas con error (fila 2).',
          severity: 'error',
        },
      ]);
      expect(out.rows.map((r) => r.action)).toEqual(['error', 'error']);
    });

    it('account that does not accept entries: ACCOUNT_NOT_POSTABLE', async () => {
      const { handler } = build({
        accounts: [ACCOUNTS[0], { ...ACCOUNTS[1], accepts_entries: false }],
      });
      const out = await handler.dryRun(
        ctx([row('A-001', '1105', '100', ''), row('A-001', '4135', '', '100')]),
      );
      expect(out.rows[1].issues[0]).toEqual({
        row: 2,
        field: 'account_code',
        code: 'ACCOUNT_NOT_POSTABLE',
        message:
          'La cuenta 4135 Ventas no acepta movimientos: usa una subcuenta auxiliar.',
        severity: 'error',
      });
    });

    it('no open period for the date: ENTRY_INVALID on every line', async () => {
      const { handler } = build({ periods: [] });
      const out = await handler.dryRun(
        ctx([row('A-001', '1105', '100', ''), row('A-001', '4135', '', '100')]),
      );
      expect(out.rows[0].issues).toEqual([
        {
          row: 1,
          code: 'ENTRY_INVALID',
          message:
            'El asiento A-001 cae el 2026-12-10 y no hay un período contable abierto que contenga esa fecha.',
          severity: 'error',
        },
      ]);
      expect(out.rows[0].data.fiscal_period_id).toBeNull();
    });

    it('single line, different dates and no reference', async () => {
      const { handler } = build();
      const single = await handler.dryRun(ctx([row('A-001', '1105', '100', '')]));
      expect(single.rows[0].issues.map((i) => i.message)).toEqual([
        'El asiento A-001 tiene una sola línea: necesita al menos dos.',
        'El asiento A-001 no cuadra: débitos 100, créditos 0, diferencia 100.',
      ]);

      const dates = await handler.dryRun(
        ctx([
          row('A-001', '1105', '100', ''),
          row('A-001', '4135', '', '100', { entry_date: '2026-12-11' }),
        ]),
      );
      expect(dates.rows[0].issues[0].message).toBe(
        'El asiento A-001 tiene fechas distintas (2026-12-10, 2026-12-11): todas sus líneas van con la misma fecha.',
      );

      const none = await handler.dryRun(ctx([row('', '1105', '100', '')]));
      expect(none.rows[0].issues).toEqual([
        {
          row: 1,
          field: 'entry_reference',
          code: 'ENTRY_REFERENCE_REQUIRED',
          message: 'Falta el número de asiento.',
          severity: 'error',
        },
      ]);
      expect(none.handler_meta).toMatchObject({ entries: [], totals: { entries: 0, lines: 1 } });
    });

    it('row-level parsing errors with their exact messages', async () => {
      const { handler } = build();
      const out = await handler.dryRun(
        ctx([
          { entry_reference: 'A-001', entry_date: '', account_code: '', debit: 'abc', credit: '' },
          { entry_reference: 'A-001', entry_date: '2026-13-45', account_code: '1105', debit: '5', credit: '5' },
          { entry_reference: 'A-001', entry_date: '2026-12-10', account_code: '1105', debit: '', credit: '' },
          { entry_reference: 'A-001', entry_date: '2026-12-10', account_code: '1105', debit: '-5', credit: '' },
        ]),
      );
      const byRow = (n: number) =>
        out.rows[n - 1].issues
          .filter((i) => i.code !== 'ENTRY_INVALID' && i.code !== 'ENTRY_HAS_INVALID_ROWS')
          .map((i) => [i.code, i.message]);
      expect(byRow(1)).toEqual([
        ['ENTRY_DATE_REQUIRED', 'Falta la fecha del asiento.'],
        ['ACCOUNT_REQUIRED', 'Falta el código de la cuenta.'],
        ['AMOUNT_INVALID', 'El débito «abc» no es un valor válido.'],
      ]);
      expect(byRow(2)).toEqual([
        ['ENTRY_DATE_INVALID', 'La fecha «2026-13-45» no es válida: usa AAAA-MM-DD.'],
        [
          'LINE_BOTH_SIDES',
          'La línea trae débito y crédito: cada línea va por un solo lado.',
        ],
      ]);
      expect(byRow(3)).toEqual([
        ['LINE_EMPTY', 'La línea no trae valor en débito ni en crédito.'],
      ]);
      expect(byRow(4)).toEqual([['AMOUNT_NEGATIVE', 'El débito va en positivo.']]);
      expect(out.rows.every((r) => r.action === 'error')).toBe(true);
    });

    it('file-level errors poison every row: invalid opening date and missing columns', async () => {
      const { handler } = build();
      const opening = await handler.dryRun(
        ctx([{ account_code: '1105', debit: '5', credit: '' }], {
          input: { opening_balance_date: 'mañana' },
        }),
      );
      expect(opening.issues).toEqual([
        {
          row: 1,
          code: 'OPENING_DATE_INVALID',
          severity: 'error',
          message: 'La fecha de corte de los saldos iniciales debe ser AAAA-MM-DD.',
        },
      ]);
      expect(opening.rows[0].action).toBe('error');

      const missing = await handler.dryRun(
        ctx([row('A-001', '1105', '100', '')], {
          missing_required: [['entry_reference', 'entry_date'], ['debit']],
        }),
      );
      expect(missing.issues).toEqual([
        {
          row: 1,
          code: 'MISSING_REQUIRED_COLUMNS',
          severity: 'error',
          message:
            'Faltan columnas obligatorias: Número de asiento o Fecha, Débito.',
        },
      ]);
      expect(missing.rows[0].action).toBe('error');
    });

    it('without an accounting entity it reads no accounts nor periods and flags the account', async () => {
      const { handler, prisma } = build({ entityId: null });
      const out = await handler.dryRun(
        ctx([row('A-001', '1105', '100', ''), row('A-001', '4135', '', '100')]),
      );
      expect(prisma.chart_of_accounts.findMany).not.toHaveBeenCalled();
      expect(prisma.fiscal_periods.findMany).not.toHaveBeenCalled();
      expect(out.rows[0].issues.map((i) => i.code)).toContain('ACCOUNT_NOT_FOUND');
    });

    it('applyPage: a rule failure (VendixHttpException) is rethrown as is', async () => {
      const failure = new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'Asiento A-001: no cuadra (débitos 1.00, créditos 0.00).',
      );
      const { handler } = build({
        importEntries: async () => {
          throw failure;
        },
      });
      const dry = await handler.dryRun(
        ctx([row('A-001', '1105', '100', ''), row('A-001', '4135', '', '100')]),
      );
      await expect(handler.applyPage({} as any, dry.rows, {} as any)).rejects.toBe(failure);
    });

    it('applyPage: any other failure is masked with a fixed Spanish message', async () => {
      const { handler } = build({
        importEntries: async () => {
          throw new Error('P2002 unique constraint secret detail');
        },
      });
      const dry = await handler.dryRun(
        ctx([row('A-001', '1105', '100', ''), row('A-001', '4135', '', '100')]),
      );
      await expect(handler.applyPage({} as any, dry.rows, {} as any)).rejects.toThrow(
        'la base de datos no aceptó la escritura y no se guardó ningún asiento',
      );
    });
  });

  describe('duplicates', () => {
    it('never reports duplicates: rows with the same reference simply form one entry, even non contiguous', async () => {
      const { handler } = build();
      const out = await handler.dryRun(
        ctx([
          row('A-001', '1105', '100', ''),
          row('A-002', '1105', '7', ''),
          row('A-001', '4135', '', '100'),
          row('A-002', '4135', '', '7'),
        ]),
      );
      expect(out.duplicates).toEqual([]);
      expect(out.handler_meta).toMatchObject({
        entries: [
          { reference: 'A-001', lines: 2, balanced: true, valid: true },
          { reference: 'A-002', lines: 2, balanced: true, valid: true },
        ],
        totals: { entries: 2, lines: 4 },
      });
    });

    it('does not check existing entries: a reference already imported is accepted and sent again', async () => {
      const { handler, prisma, journalEntries } = build();
      const dry = await handler.dryRun(
        ctx([row('A-001', '1105', '100', ''), row('A-001', '4135', '', '100')]),
      );
      expect((prisma as any).accounting_entries).toBeUndefined();
      await handler.applyPage({} as any, dry.rows, {} as any);
      await handler.applyPage({} as any, dry.rows, {} as any);
      expect(journalEntries.importEntries).toHaveBeenCalledTimes(2);
    });
  });
});
