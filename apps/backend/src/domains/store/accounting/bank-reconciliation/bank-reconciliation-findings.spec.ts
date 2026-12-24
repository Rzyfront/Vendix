import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors';
import { PUBLISHED_SYSTEM_DEFAULTS } from '../../../../common/services/data/published-system-defaults.data';
import {
  BankReconciliationWorld,
  ORGANIZATION,
  STORE,
  day,
} from '../../../../testing/bank-reconciliation.fixture';
import { AutoEntryService } from '../auto-entries/auto-entry.service';
import { FiscalPeriodsService } from '../fiscal-periods/fiscal-periods.service';
import { JournalEntryFlowService } from '../journal-entries/journal-entry-flow.service';
import { BankTransactionsService } from './bank-transactions.service';
import { CreateReconciliationDto } from './dto/create-reconciliation.dto';
import { CsvStatementParser } from './parsers/csv-statement.parser';
import { Mt940StatementParser } from './parsers/mt940-statement.parser';
import { OfxStatementParser } from './parsers/ofx-statement.parser';
import { StatementParserFactory } from './parsers/statement-parser.factory';

/**
 * QUI-1330 · T0 — hallazgos H1 a H17 del plan, reproducidos.
 *
 * «Apagado» fija lo que hace hoy la tienda (no debe cambiar); «encendido», lo
 * corregido. H9, H10, H11, H14, H15 y H17 se confirman aquí y los resuelven
 * las entregas siguientes. H16 es de pantalla: su prueba está en el frontend;
 * aquí queda la parte del servidor.
 */
describe('Hallazgos H1–H17 de la conciliación bancaria', () => {
  let world: BankReconciliationWorld;

  beforeEach(() => {
    world = new BankReconciliationWorld();
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: ORGANIZATION,
      store_id: STORE,
      user_id: 3,
      is_owner: true,
      is_super_admin: false,
      roles: ['owner'],
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const code = (error: { code: string }) => ({ errorCode: error.code });

  it('H1 · crear sin el saldo del extracto se rechaza', () => {
    const errors = validateSync(
      plainToInstance(CreateReconciliationDto, {
        bank_account_id: 100,
        period_start: '2026-11-01',
        period_end: '2026-11-30',
      }),
    );
    expect(errors.map((error) => error.property)).toEqual([
      'statement_balance',
    ]);
  });

  describe('carga del extracto', () => {
    const CSV = Buffer.from(
      [
        'Fecha;Concepto;Valor',
        '10/11/2026;Pago QR;20000',
        '10/11/2026;Pago QR;20000',
      ].join('\n'),
    );
    const mapping = {
      date_column: 'Fecha',
      description_column: 'Concepto',
      amount_column: 'Valor',
      date_format: 'DD/MM/YYYY',
    };
    const imports = () => {
      // La unicidad (cuenta, external_id) de la base.
      const table = world.prisma.bank_transactions;
      const createMany = table.createMany;
      table.createMany = async ({ data }: any) => {
        const taken = new Set(
          world.tables.bank_transactions.map((row) => row.external_id),
        );
        const fresh = data.filter((row: any) => {
          const isNew = !taken.has(row.external_id);
          taken.add(row.external_id);
          return isNew;
        });
        return createMany({ data: fresh });
      };
      return new BankTransactionsService(
        world.prisma as any,
        {
          findOne: async () => world.tables.bank_accounts[0],
          updateBalance: async () => undefined,
        } as any,
        new StatementParserFactory(
          new CsvStatementParser(),
          new OfxStatementParser(),
          new Mt940StatementParser(),
        ),
        world.access,
      );
    };

    it('H2 · apagado: las columnas elegidas no llegan y la carga falla', async () => {
      world.enabled = false;
      world.account();
      await expect(
        imports().importStatement(100, CSV, 'e.csv', JSON.stringify(mapping)),
      ).rejects.toMatchObject(code(ErrorCodes.STATEMENT_PARSE_ERROR));
    });

    it('H2 · encendido: se usan y quedan guardadas para el mes siguiente', async () => {
      const account = world.account();
      const service = imports();
      await expect(
        service.importStatement(100, CSV, 'e.csv', JSON.stringify(mapping)),
      ).resolves.toMatchObject({ imported: 2, errors: [] });
      expect(account.column_mapping).toEqual(mapping);
      await expect(
        service.previewImport(100, CSV, 'e.csv'),
      ).resolves.toMatchObject({ total_parsed: 2, new_transactions: 0 });
    });

    it('H2 · elegir columnas conserva lo demás que la cuenta tenía', async () => {
      const options = {
        external_id_column: 'Documento',
        counterparty_column: 'Tercero',
      };
      const account = world.account({
        column_mapping: { ...mapping, ...options, reference_column: 'Ref' },
      });
      const load = () =>
        imports().importStatement(100, CSV, 'e.csv', JSON.stringify(mapping));
      await load();
      expect(account.column_mapping).toEqual({ ...mapping, ...options });

      // Las filas por saltar son del formato viejo: con otras columnas, sobran.
      account.column_mapping = { ...mapping, date_column: 'Dia', skip_rows: 3 };
      await expect(load()).resolves.toMatchObject({ total_parsed: 2 });
      expect(account.column_mapping).toEqual(mapping);
    });

    it('H13 · apagado: de dos QR iguales se pierde uno', async () => {
      world.enabled = false;
      world.account({ column_mapping: mapping });
      await expect(
        imports().importStatement(100, CSV, 'e.csv'),
      ).resolves.toMatchObject({ imported: 1, duplicates_skipped: 1 });
    });

    it('H13 · encendido: entran los dos, y subir el archivo otra vez no duplica', async () => {
      world.account({ column_mapping: mapping });
      const service = imports();
      await expect(
        service.importStatement(100, CSV, 'e.csv'),
      ).resolves.toMatchObject({ imported: 2, duplicates_skipped: 0 });
      await expect(
        service.importStatement(100, CSV, 'e.csv'),
      ).resolves.toMatchObject({ imported: 0, duplicates_skipped: 2 });
      expect(world.tables.bank_transactions).toHaveLength(2);
    });

    it.each([
      [false, 0],
      [true, 1],
    ])(
      'P12 · borrar un movimiento de la cuenta compartida sin ser responsable (encendido: %s) deja %s',
      async (enabled, left) => {
        world.enabled = enabled;
        world.account({ store_id: null });
        world.line(1, '2026-11-10', 100, 'credit', { store_id: 20 });
        jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
          organization_id: ORGANIZATION,
          store_id: STORE,
          is_owner: false,
          is_super_admin: false,
          roles: ['store_admin'],
        });
        await imports()
          .remove(1)
          .catch(() => undefined);
        expect(world.tables.bank_transactions).toHaveLength(left);
      },
    );

    it('borrar un movimiento cruzado en una conciliación abierta se rechaza; uno libre, no', async () => {
      world.account();
      world.reconciliation();
      world.line(1, '2026-11-10', 100);
      world.line(2, '2026-11-10', 50);
      world.entry(7, '2026-11-10', 100);
      await world.matching.autoMatch(1);
      await expect(imports().remove(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_TRANSACTION_ALREADY_RECONCILED),
      );
      await imports().remove(2);
      expect(world.tables.bank_transactions.map((row) => row.id)).toEqual([1]);
    });

    it.each(['extracto.pdf', 'extracto.xlsx'])(
      'H14 · %s no se puede leer (entrega siguiente)',
      async (filename) => {
        world.account({ column_mapping: mapping });
        await expect(
          imports().importStatement(100, CSV, filename),
        ).rejects.toMatchObject(code(ErrorCodes.STATEMENT_PARSE_ERROR));
      },
    );
  });

  it('H3 · la lista del banco: apagado no llega, encendido sí', async () => {
    world.account();
    world.reconciliation();
    world.line(1, '2026-11-10', 100);

    world.enabled = false;
    expect(await world.reconciliations.findOne(1)).not.toHaveProperty(
      'bank_transactions',
    );
    world.enabled = true;
    expect(await world.reconciliations.findOne(1)).toMatchObject({
      bank_transactions: [{ id: 1, amount: 100, is_matched: false }],
    });
  });

  it('H4 · la diferencia: apagado viaja como texto, encendido como número', async () => {
    world.account();
    world.reconciliation();

    world.enabled = false;
    const before: any = await world.reconciliations.findOne(1);
    expect(JSON.parse(JSON.stringify(before.difference))).toBe('0');
    world.enabled = true;
    const after: any = await world.reconciliations.findOne(1);
    expect(after.difference).toBe(0);
  });

  describe('completar', () => {
    /** El banco dice 100 y se cruza por 100; en libros hay además un gasto. */
    const seed = () => {
      world.account();
      world.reconciliation({ statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100);
      world.entry(8, '2026-11-20', -30);
    };

    it('H5 y H6 · apagado: completa aunque los libros digan otra cosa y sobre un asiento', async () => {
      world.enabled = false;
      seed();
      await world.matching.manualMatch(1, {
        bank_transaction_id: 1,
        accounting_entry_id: 7,
      });
      const { summary } = await world.reconciliations.findOne(1) as any;
      expect(summary).toMatchObject({ difference: 0, unmatched_accounting: 1 });
      await expect(world.reconciliations.complete(1)).resolves.toMatchObject({
        status: 'completed',
      });
    });

    it('H5 y H6 · encendido: muestra el saldo en libros y no deja completar', async () => {
      seed();
      await world.matching.manualMatch(1, {
        bank_transaction_id: 1,
        accounting_entry_id: 7,
      });
      expect(await world.reconciliations.findOne(1)).toMatchObject({
        books: { status: 'ok', balance: 70, difference: 30 },
        can_complete: false,
      });
      await expect(world.reconciliations.complete(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_PENDING_ITEMS),
      );
      expect(world.tables.bank_reconciliations[0].status).toBe('draft');
    });

    it('H7 · apagado: acepta una línea sin asiento y uno de otro valor', async () => {
      world.enabled = false;
      seed();
      world.line(2, '2026-11-20', 999);
      await world.matching.manualMatch(1, { bank_transaction_id: 1 });
      await world.matching.manualMatch(1, {
        bank_transaction_id: 2,
        accounting_entry_id: 8,
      });
      expect(world.tables.bank_reconciliation_matches).toHaveLength(2);
    });

    it('H7 · encendido: rechaza los dos', async () => {
      seed();
      world.line(2, '2026-11-20', 999);
      await expect(
        world.matching.manualMatch(1, { bank_transaction_id: 1 }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_REQUIRED),
      );
      await expect(
        world.matching.manualMatch(1, {
          bank_transaction_id: 2,
          accounting_entry_id: 7,
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_AMOUNT_MISMATCH),
      );
      expect(world.tables.bank_reconciliation_matches).toHaveLength(0);
    });
  });

  describe('H8 · anular un asiento conciliado', () => {
    const flow = () => {
      const entry = {
        ...world.entry(7, '2026-11-10', 100),
        fiscal_period: { status: 'open' },
        fiscal_period_id: 1,
      };
      const client = {
        ...world.prisma,
        accounting_entries: {
          findFirst: async ({ where }: any) =>
            where.entry_number ? null : entry,
          update: async () => ({ ...entry, status: 'voided' }),
          create: async () => ({ id: 70, entry_number: 'AE-70' }),
        },
        accounting_entry_lines: { createMany: async () => ({ count: 1 }) },
      };
      return new JournalEntryFlowService(
        {
          ...client,
          $transaction: async (run: any) => run(client),
        } as any,
        { getFiscalScope: async () => 'STORE' } as any,
      );
    };
    const matched = (closing_basis: string | null, status = 'completed') => {
      world.reconciliation({ status, closing_basis });
      world.tables.bank_reconciliation_matches.push({
        id: 1,
        reconciliation_id: 1,
        accounting_entry_id: 7,
      });
    };

    it('conciliación del método nuevo completada: no se puede', async () => {
      matched('ledger');
      await expect(flow().void(7)).rejects.toMatchObject(
        code(ErrorCodes.ACC_ENTRY_RECONCILED),
      );
    });

    it.each([
      ['completada con el método anterior', null, 'completed'],
      ['todavía abierta', null, 'draft'],
    ])('%s: se anula como siempre', async (_, basis, status) => {
      matched(basis, status);
      await expect(flow().void(7)).resolves.toBeDefined();
    });
  });

  it('H9 · una línea admite un solo asiento (entrega siguiente)', async () => {
    world.account();
    world.reconciliation();
    world.line(1, '2026-11-10', 100);
    world.entry(7, '2026-11-10', 100);
    world.entry(8, '2026-11-10', 100);
    await world.matching.manualMatch(1, {
      bank_transaction_id: 1,
      accounting_entry_id: 7,
    });
    await expect(
      world.matching.manualMatch(1, {
        bank_transaction_id: 1,
        accounting_entry_id: 8,
      }),
    ).rejects.toMatchObject(
      code(ErrorCodes.BANK_TRANSACTION_ALREADY_RECONCILED),
    );
  });

  it.each([false, true])(
    'H10 y H11 · toma el primero de dos iguales y no mira fuera del periodo (encendido: %s; entrega siguiente)',
    async (enabled) => {
      world.enabled = enabled;
      world.account();
      world.reconciliation();
      world.line(1, '2026-11-10', 100);
      world.line(2, '2026-11-01', 55);
      world.entry(7, '2026-11-10', 100);
      world.entry(8, '2026-11-10', 100);
      world.entry(9, '2026-10-31', 55, { description: 'Movimiento 2' });
      const result = await world.matching.autoMatch(1);
      expect(result.details).toMatchObject([
        { bank_transaction_id: 1, accounting_entry_id: 7 },
      ]);
    },
  );

  it('H12 · banco sin cuenta contable: apagado «0 cruces», encendido dice qué falta', async () => {
    world.account({ chart_account_id: null });
    world.reconciliation();
    world.line(1, '2026-11-10', 100);

    world.enabled = false;
    await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
      total_matched: 0,
    });
    world.enabled = true;
    await expect(world.matching.autoMatch(1)).rejects.toMatchObject(
      code(ErrorCodes.BANK_RECONCILIATION_LEDGER_ACCOUNT_REQUIRED),
    );
  });

  it.each(['card', 'bank_transfer', 'wompi'])(
    'H15 · %s entra a Bancos (1110), sin cuenta puente (entrega siguiente)',
    (method) => {
      const service: any = Object.create(AutoEntryService.prototype);
      expect(
        new Map(PUBLISHED_SYSTEM_DEFAULTS).get(
          service.resolveCashBankKey(method),
        ),
      ).toBe('1110');
    },
  );

  it('H16 · el cruce automático: apagado guarda un tipo que la base no conoce', async () => {
    world.account();
    world.reconciliation();
    world.line(1, '2026-11-10', 100);
    world.entry(7, '2026-11-10', 100);

    world.enabled = false;
    await world.matching.autoMatch(1);
    expect(world.tables.bank_reconciliation_matches[0].match_type).toBe(
      'automatic',
    );

    world.tables.bank_reconciliation_matches = [];
    world.enabled = true;
    await world.matching.autoMatch(1);
    expect(world.tables.bank_reconciliation_matches[0]).toMatchObject({
      match_type: 'auto',
      confidence_score: 0.75,
      accounting_entry_id: 7,
    });
  });

  it('H17 · conciliaciones abiertas al cerrar el mes: solo advertencia (entrega siguiente)', async () => {
    const service = new FiscalPeriodsService(
      {
        fiscal_periods: {
          findFirst: async () => ({
            id: 2,
            name: 'Noviembre',
            status: 'open',
            start_date: day('2026-11-01'),
            end_date: day('2026-11-30'),
          }),
        },
        accounting_entries: { count: async () => 0 },
        bank_reconciliations: { count: async () => 1 },
        tax_declaration_drafts: { count: async () => 0 },
      } as any,
      { resolveAccountingEntityForFiscal: async () => ({ id: 1 }) } as any,
      { isYearLocked: async () => false, isRangeLocked: async () => false } as any,
    );
    const { checks } = await service.closePreflight(2);
    expect(checks).toMatchObject([
      { code: 'unfinished_reconciliations', severity: 'warning' },
    ]);
  });
});
