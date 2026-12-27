import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Workbook } from 'exceljs';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { buildReportBuffer } from '../../../../common/reports/report-builder';
import { ErrorCodes } from '../../../../common/errors';
import {
  BANK_LEDGER_ACCOUNT,
  BankReconciliationWorld,
  day,
  ORGANIZATION,
  SISTER_STORE,
  STORE,
} from '../../../../testing/bank-reconciliation.fixture';
import { getColombiaPucAccounts } from '../../../../common/services/data/colombia-puc.data';
import {
  JournalEntryFlowService,
  voidEntryWithReversal,
} from '../journal-entries/journal-entry-flow.service';
import { suggestAccount } from './adjustment-accounts.util';
import { ApproveAdjustmentDto } from './dto/adjustments.dto';
import { closingWorkbook } from './reconciliation-report.util';

const FEES = 530515;
const GMF = 530530;

/** QUI-1330 E3 y E4: ajustes con aprobación, cierre con nota e informe. */
describe('Conciliación bancaria · ajustes, cierre e informe', () => {
  let world: BankReconciliationWorld;

  const as = (context: Record<string, unknown> = {}) => {
    world.store_id = (context.store_id as number) ?? STORE;
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: ORGANIZATION,
      store_id: STORE,
      user_id: 5,
      is_owner: true,
      is_super_admin: false,
      roles: ['owner'],
      ...context,
    } as any);
  };
  const code = (error: { code: string }) => ({ errorCode: error.code });
  const findOne = (id = 1): Promise<any> => world.reconciliations.findOne(id);
  const overview = (id = 1) => world.adjustments.overview(id);
  const entries = () => world.tables.accounting_entries;
  /** Aprueba tal como lo muestra la pantalla. */
  const choose = async (key: string, id = 1) => {
    const { proposals } = await overview(id);
    const found = proposals.find((item) => item.key === key)!;
    return {
      key,
      bank_transaction_ids: found.bank_transaction_ids,
      account_id: found.account!.id,
      amount: found.amount,
    };
  };
  /** «Anular» de Contabilidad, con el mes del asiento abierto. */
  const voidEntry = (id: number) => {
    const entry = entries().find((row) => row.id === id)!;
    entry.fiscal_period = { id: 1, name: 'Noviembre', status: 'open' };
    return new JournalEntryFlowService(
      world.prisma as any,
      { getFiscalScope: async () => 'STORE' } as any,
    ).void(id);
  };
  const december = {
    id: 2,
    period_start: day('2026-12-01'),
    period_end: day('2026-12-31'),
  };

  beforeEach(() => {
    world = new BankReconciliationWorld();
    as();
    world.account();
    world.chartAccount(BANK_LEDGER_ACCOUNT, '111005', 'Bancos');
    world.chartAccount(FEES, '530515', 'Comisiones');
    world.chartAccount(GMF, '530530', '4x1000');
    world.chartAccount(530595, '530595', 'Otros financieros');
    world.chartAccount(429505, '429505', 'Aprovechamientos');
  });
  afterEach(() => jest.restoreAllMocks());

  describe('ajustes con aprobación (P5, P6)', () => {
    beforeEach(() => {
      world.reconciliation({ statement_balance: 99_600 });
      world.line(1, '2026-11-05', 100_000);
      world.line(2, '2026-11-10', 300, 'debit', { description: '4X1000' });
      world.line(3, '2026-11-20', 100, 'debit', { description: 'GMF' });
      world.entry(1, '2026-11-05', 100_000);
    });

    it('propone sin contabilizar: ver la lista no crea asientos', async () => {
      await world.matching.autoMatch(1);
      const { proposals, can_adjust, causes } = await overview();
      expect(can_adjust).toBe(true);
      expect(proposals).toMatchObject([
        {
          key: 'gmf:debit:2026-11',
          label: '4×1000',
          amount: -400,
          bank_transaction_ids: [2, 3],
          account: { id: GMF },
          source: 'rules',
        },
      ]);
      expect(causes.map((cause) => cause.kind)).toEqual(['gmf', 'gmf']);
      expect(entries()).toHaveLength(1);
      expect(world.tables.bank_reconciliation_adjustments).toEqual([]);
    });

    it('al aprobar queda un solo asiento cuadrado, cruzado con sus movimientos y con su rastro', async () => {
      await world.matching.autoMatch(1);
      await world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]);

      expect(entries()).toHaveLength(2);
      const entry = entries()[1];
      expect(entry).toMatchObject({
        status: 'posted',
        entry_type: 'adjustment',
        source_type: 'bank_reconciliation',
        store_id: STORE,
        posted_by_user_id: 5,
        entry_date: day('2026-11-20'),
        accounting_entry_lines: [
          { account_id: GMF, debit_amount: 400, credit_amount: 0 },
          {
            account_id: BANK_LEDGER_ACCOUNT,
            debit_amount: 0,
            credit_amount: 400,
          },
        ],
      });
      expect(world.tables.bank_reconciliation_adjustments).toMatchObject([
        {
          status: 'approved',
          accounting_entry_id: entry.id,
          decided_by_user_id: 5,
          bank_transaction_ids: [2, 3],
          suggestion: { source: 'rules', account_code: '530530', amount: -400 },
        },
      ]);
      expect((await overview()).applied).toMatchObject([
        {
          label: '4×1000',
          amount: -400,
          approved_by: 'Ana Pérez',
          voided: false,
        },
      ]);
      const detail = await findOne();
      expect(detail).toMatchObject({
        books: { difference: 0 },
        can_complete: true,
        summary: { matched: 3, unmatched_bank: 0 },
      });
      await world.reconciliations.complete(1);
      expect(world.tables.bank_reconciliations[0].status).toBe('completed');
    });

    it('doble clic: dos aprobaciones a la vez dejan un solo asiento', async () => {
      const item = await choose('gmf:debit:2026-11');
      // La base atiende de a una por cuenta (bloqueo de la cuenta).
      const run = world.prisma.$transaction;
      let queue: Promise<unknown> = Promise.resolve();
      world.prisma.$transaction = (action: any) => {
        const next = queue.then(() => run(action));
        queue = next.catch(() => undefined);
        return next;
      };
      const results = await Promise.allSettled([
        world.adjustments.approve(1, [item]),
        world.adjustments.approve(1, [item]),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      expect(entries()).toHaveLength(2);
      expect(world.tables.bank_reconciliation_adjustments).toHaveLength(1);
    });

    it('en bloque es todo o nada', async () => {
      world.line(4, '2026-11-21', 900, 'debit', {
        description: 'COMISION TRANSFERENCIA',
      });
      const gmf = await choose('gmf:debit:2026-11');
      const fee = await choose('bank_fee:debit:2026-11');
      await expect(
        world.adjustments.approve(1, [gmf, { ...fee, amount: -901 }]),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
      );
      expect(entries()).toHaveLength(1);

      await world.adjustments.approve(1, [gmf, fee]);
      expect(entries()).toHaveLength(3);
      expect(new Set(entries().map((entry) => entry.entry_number)).size).toBe(
        3,
      );
    });

    it('la persona puede dejar un movimiento por fuera', async () => {
      const item = await choose('gmf:debit:2026-11');
      await world.adjustments.approve(1, [
        { ...item, bank_transaction_ids: [2], amount: -300 },
      ]);
      expect((await overview()).proposals).toMatchObject([
        { amount: -100, bank_transaction_ids: [3] },
      ]);
    });

    it('rechaza la cuenta del banco, una de agrupación o una inactiva', async () => {
      world.chartAccount(53, '53', 'Gastos', { accepts_entries: false });
      world.chartAccount(54, '54', 'Vieja', { is_active: false });
      const item = await choose('gmf:debit:2026-11');
      for (const account_id of [BANK_LEDGER_ACCOUNT, 53, 54, 9999]) {
        await expect(
          world.adjustments.approve(1, [{ ...item, account_id }]),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_ACCOUNT),
        );
      }
      expect(entries()).toHaveLength(1);
      expect(world.tables.bank_reconciliation_adjustments).toEqual([]);
    });

    it('con el mes cerrado en Contabilidad no contabiliza nada', async () => {
      world.tables.fiscal_periods.push({
        id: 1,
        accounting_entity_id: 7,
        start_date: day('2026-11-01'),
        end_date: day('2026-11-30'),
        status: 'closed',
      });
      await expect(
        world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]),
      ).rejects.toMatchObject(code(ErrorCodes.FISCAL_PERIOD_NOT_OPEN));
      expect(entries()).toHaveLength(1);
    });

    it('descartar lo guarda y no lo vuelve a proponer; sin asiento', async () => {
      const { key, bank_transaction_ids } = await choose('gmf:debit:2026-11');
      await world.adjustments.discard(1, { key, bank_transaction_ids });
      expect((await overview()).proposals).toEqual([]);
      expect(world.tables.bank_reconciliation_adjustments).toMatchObject([
        { status: 'discarded', concept: 'gmf', decided_by_user_id: 5 },
      ]);
      expect(entries()).toHaveLength(1);
    });

    it('un ajuste que arma la persona sirve para lo que nadie reconoce', async () => {
      world.line(9, '2026-11-12', 5_000, 'debit', { description: 'XYZ' });
      expect((await overview()).causes).toContainEqual(
        expect.objectContaining({ bank_transaction_id: 9, kind: 'unknown' }),
      );
      await world.adjustments.createManual(1, {
        bank_transaction_ids: [9],
        account_id: FEES,
        description: 'Chequera',
      });
      expect(entries()[1].description).toContain('Chequera');
      expect(world.tables.bank_reconciliation_adjustments[0]).toMatchObject({
        concept: 'other',
        amount: -5_000,
      });
      await expect(
        world.adjustments.createManual(1, {
          bank_transaction_ids: [9],
          account_id: FEES,
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
      );
    });

    it('no se deshace el cruce mientras su asiento siga contabilizado', async () => {
      await world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]);
      const match = (await findOne()).matches[0];
      await expect(world.matching.unmatch(1, match.id)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_POSTED),
      );
      entries()[1].status = 'voided';
      await world.matching.unmatch(1, match.id);
      expect((await findOne()).matches).toEqual([]);
    });

    it('con un ajuste aprobado no se puede eliminar la conciliación', async () => {
      await world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]);
      await expect(world.reconciliations.remove(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_HAS_HISTORY),
      );
    });

    it.each([true, false])(
      'con sus ajustes anulados sí se elimina y queda en la auditoría (interruptor: %s)',
      async (enabled) => {
        await world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]);
        await voidEntry(entries()[1].id);
        world.enabled = enabled;
        await world.reconciliations.remove(1);
        expect(world.tables.bank_reconciliations).toEqual([]);
        expect(world.tables.audit_logs).toMatchObject([
          {
            user_id: 5,
            organization_id: ORGANIZATION,
            store_id: STORE,
            action: 'DELETE',
            resource: 'bank_reconciliations',
            resource_id: 1,
            old_values: {
              voided_adjustments: [
                {
                  concept: 'gmf',
                  amount: -400,
                  bank_transaction_ids: [2, 3],
                  entry_number: entries()[1].entry_number,
                  approved_by_user_id: 5,
                },
              ],
            },
          },
        ]);
      },
    );

    it('si ya se cerró una vez no se elimina, aunque el ajuste esté anulado', async () => {
      await world.matching.autoMatch(1);
      await world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]);
      await world.reconciliations.complete(1);
      await world.statement.reopen(1, 'Corregir');
      await voidEntry(entries()[1].id);
      await expect(world.reconciliations.remove(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_HAS_HISTORY),
      );
      expect(world.tables.audit_logs).toEqual([]);
    });

    it('corregir una cuenta mal elegida deja el mes con el gasto una sola vez', async () => {
      await world.matching.autoMatch(1);
      const item = await choose('gmf:debit:2026-11');
      await world.adjustments.approve(1, [{ ...item, account_id: FEES }]);
      await voidEntry(entries()[1].id);
      expect(entries()[2]).toMatchObject({
        source_type: 'reversal',
        entry_date: day('2026-11-20'),
      });
      const wrong = (await findOne()).matches.find(
        (match: any) => match.bank_transaction_id === 2,
      );
      await world.matching.unmatch(1, wrong.id);
      await world.adjustments.approve(1, [item]);
      expect(await findOne()).toMatchObject({
        books: { balance: 99_600, difference: 0 },
        supports: [],
        can_complete: true,
      });
    });

    it('tampoco con el interruptor apagado: lo dice claro', async () => {
      await world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]);
      world.enabled = false;
      await expect(world.reconciliations.remove(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_HAS_HISTORY),
      );
      expect(world.tables.bank_reconciliations).toHaveLength(1);
    });

    it('sin contabilidad dice la causa, pero no propone ni registra ajustes (P1)', async () => {
      world.accounting = false;
      const result = await overview();
      expect(result).toMatchObject({ can_adjust: false, proposals: [] });
      expect(result.causes.map((cause) => cause.kind)).toContain('gmf');
      await expect(
        world.adjustments.createManual(1, {
          bank_transaction_ids: [2],
          account_id: GMF,
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_NOT_ALLOWED),
      );
    });

    it('lo de otra tienda no existe para esta', async () => {
      world.account({ id: 101, store_id: SISTER_STORE });
      world.reconciliation({ id: 7, bank_account_id: 101 });
      as({ is_owner: false, roles: ['store_admin'] });
      for (const action of [
        () => world.adjustments.overview(7),
        () => world.adjustments.explain(7),
        () => world.statement.closing(7),
        () => world.statement.reopen(7, 'motivo'),
        () =>
          world.adjustments.approve(7, [
            {
              key: 'gmf:debit:2026-11',
              bank_transaction_ids: [],
              account_id: 1,
              amount: 1,
            },
          ]),
      ]) {
        await expect(action()).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_NOT_FOUND),
        );
      }
    });
  });

  describe('lo que ya está en los libros no se vuelve a proponer', () => {
    const fee = (id: number, date: string, amount: number) =>
      world.line(id, date, amount, 'debit', { description: 'CUOTA DE MANEJO' });
    const suggestions = async () =>
      (await findOne()).bank_transactions.map((line: any) =>
        line.suggestions.map((item: any) => ({
          line_ids: item.line_ids,
          supports: item.supports.map((support: any) => support.id),
        })),
      );

    it('una cuota del 5 registrada el 30: se cruza, no se ajusta', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      const item = await choose('bank_fee:debit:2026-11');
      world.entry(1, '2026-11-30', -15_000);

      expect((await findOne()).books.difference).toBe(0);
      expect((await overview()).proposals).toEqual([]);
      expect(await suggestions()).toEqual([[{ line_ids: [1], supports: [1] }]]);
      // Lo que quedó en una pantalla vieja tampoco se contabiliza.
      await expect(world.adjustments.approve(1, [item])).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
      );
      expect(entries()).toHaveLength(1);

      await world.statement.matchGroup(1, {
        bank_transaction_ids: [1],
        supports: [{ kind: 'entry', id: 1 }],
      });
      expect((await findOne()).can_complete).toBe(true);
    });

    it('tres comisiones registradas el 30 en un solo asiento', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 4_000);
      fee(2, '2026-11-12', 5_000);
      fee(3, '2026-11-19', 6_000);
      world.entry(1, '2026-11-30', -15_000);
      expect((await overview()).proposals).toEqual([]);
      const together = [{ line_ids: [1, 2, 3], supports: [1] }];
      expect(await suggestions()).toEqual([together, together, together]);
    });

    it('la comisión, su IVA y el 4×1000 en un solo asiento; lo nuevo sí se propone', async () => {
      world.reconciliation({ statement_balance: -20_000 });
      fee(1, '2026-11-05', 10_000);
      world.line(2, '2026-11-05', 1_900, 'debit', {
        description: 'IVA COMISION',
      });
      world.line(3, '2026-11-12', 300, 'debit', { description: 'GMF' });
      world.entry(1, '2026-11-28', -12_200);
      expect((await overview()).proposals).toEqual([]);
      fee(4, '2026-11-29', 7_800);
      expect((await overview()).proposals).toMatchObject([
        { bank_transaction_ids: [4], amount: -7_800 },
      ]);
    });

    it('un cobro del banco registrado por partes', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-30', 15_000);
      world.entry(1, '2026-11-05', -7_000, { description: 'Comisión banco' });
      world.entry(2, '2026-11-12', -8_000, { description: 'Comisión banco' });
      expect((await overview()).proposals).toEqual([]);
    });

    it('registrada a 3 días se cruza sola', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      world.entry(1, '2026-11-08', -15_000);
      await world.matching.autoMatch(1);
      expect((await findOne()).can_complete).toBe(true);
      expect((await overview()).proposals).toEqual([]);
    });

    it('un registro de otro valor o en el otro sentido no la frena', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      world.entry(1, '2026-11-30', -15_001);
      world.entry(2, '2026-11-30', 15_000);
      expect((await overview()).proposals).toHaveLength(1);
    });

    it.each([
      ['el pago propio', BANK_LEDGER_ACCOUNT, 'credit_amount'],
      ['el abono del otro banco', 1120, 'debit_amount'],
    ])(
      'no es traslado si %s se registró 10 días después',
      async (_, account_id, side) => {
        world.account({ id: 101, chart_account_id: 1120, name: 'Davivienda' });
        world.chartAccount(1120, '111010', 'Davivienda');
        world.reconciliation({ statement_balance: -50_000 });
        world.line(1, '2026-11-10', 50_000, 'debit', {
          description: 'TRANSFERENCIA',
        });
        world.line(2, '2026-11-10', 50_000, 'credit', { bank_account_id: 101 });
        expect((await overview()).proposals).toHaveLength(1);
        const entry = world.entry(1, '2026-11-20', 50_000);
        entry.accounting_entry_lines = [
          { account_id, debit_amount: 0, credit_amount: 0, [side]: 50_000 },
        ];
        expect((await overview()).proposals).toEqual([]);
      },
    );

    it('la comisión del datáfono, de un abono o de varios', async () => {
      world.reconciliation({ statement_balance: 97_000 });
      world.line(1, '2026-11-06', 97_000, 'credit', {
        description: 'ABONO REDEBAN',
      });
      world.entry(1, '2026-11-05', 100_000);
      expect((await overview()).proposals).toHaveLength(1);
      world.entry(2, '2026-11-30', -3_000);
      expect((await overview()).proposals).toEqual([]);
      expect(await suggestions()).toEqual([
        [{ line_ids: [1], supports: [1, 2] }],
      ]);

      world.line(2, '2026-11-20', 196_000, 'credit', {
        description: 'ABONO REDEBAN',
      });
      world.entry(3, '2026-11-19', 200_000);
      entries()[1].accounting_entry_lines.forEach((line: any) => {
        if (Number(line.credit_amount) > 0) line.credit_amount = 7_000;
      });
      const result = await overview();
      expect(result.proposals).toEqual([]);
      expect(result.causes.map((cause) => cause.label)).toEqual([
        'Comisión posiblemente registrada',
        'Comisión posiblemente registrada',
      ]);
    });
  });

  describe('un costo ya registrado que no se puede cruzar aquí', () => {
    const CASH = 110505;
    const PAYABLE = 233595;
    const fee = (
      id: number,
      date: string,
      amount: number,
      description = 'CUOTA DE MANEJO',
    ) => world.line(id, date, amount, 'debit', { description });
    const lines = (...rows: Array<[number, number]>) =>
      rows.map(([account_id, amount]) => ({
        account_id,
        debit_amount: Math.max(amount, 0),
        credit_amount: Math.max(-amount, 0),
      }));
    /** Un gasto con sus dos asientos de fábrica: causación y pago desde Caja. */
    const expense = (
      id: number,
      date: string,
      amount: number,
      {
        description = 'Cuota de manejo',
        paid = true,
        from = CASH,
        category = null as Row | null,
      } = {},
    ) => {
      world.expense(id, date, amount, {
        description,
        expense_categories: category,
      });
      const entry = (step: number, source: string, rows: Row[]) =>
        world.entry(id * 100 + step, date, 0, {
          source_type: source,
          source_id: id,
          accounting_entry_lines: rows,
        });
      entry(1, 'expense.approved', lines([FEES, amount], [PAYABLE, -amount]));
      if (paid) {
        entry(2, 'expense.paid', lines([PAYABLE, amount], [from, -amount]));
      }
    };
    type Row = Record<string, any>;
    const balance = (account_id: number) =>
      entries()
        .filter((entry) => entry.status === 'posted')
        .flatMap((entry) => entry.accounting_entry_lines)
        .filter((line: Row) => line.account_id === account_id)
        .reduce(
          (total: number, line: Row) =>
            total + Number(line.debit_amount) - Number(line.credit_amount),
          0,
        );

    beforeEach(() => {
      world.chartAccount(CASH, '110505', 'Caja general');
      world.chartAccount(PAYABLE, '233595', 'Otros');
    });

    it('un gasto pagado desde Caja: se pasa al banco y el gasto queda una sola vez', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      const old = await choose('bank_fee:debit:2026-11');
      expense(12, '2026-11-06', 15_000);

      const { proposals } = await overview();
      expect(proposals).toMatchObject([
        {
          key: 'expense:1202',
          concept: 'recorded_expense',
          amount: -15_000,
          account: { id: CASH },
          account_fixed: true,
          reason: expect.stringContaining('Gasto #12 · Cuota de manejo'),
        },
      ]);
      // Lo que quedó en una pantalla vieja no repite el gasto.
      await expect(world.adjustments.approve(1, [old])).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
      );

      await world.adjustments.approve(1, [await choose('expense:1202')]);
      expect(balance(FEES)).toBe(15_000);
      expect(balance(CASH)).toBe(0);
      expect(balance(BANK_LEDGER_ACCOUNT)).toBe(-15_000);
      expect((await findOne()).can_complete).toBe(true);
    });

    it.each([
      ['la caja', { payment_source: 'cash' }, 'dice que no salió del banco'],
      ['otro medio', { payment_source: 'other' }, 'dice que no salió del banco'],
      ['otro banco', { payment_source: 'bank', bank_account_id: 101 }, 'otro banco'],
    ])('un gasto que dice que salió de %s: se avisa, no se pasa a este banco', async (_, paid_from, reason) => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-06', 15_000);
      Object.assign(world.tables.expenses[0], paid_from);
      expect(await overview()).toMatchObject({
        proposals: [],
        causes: [
          { kind: 'already_recorded', reason: expect.stringContaining(reason) },
        ],
      });
    });

    it('un gasto sirve para un solo movimiento; el otro cobro igual sí se propone', async () => {
      world.reconciliation({ statement_balance: -30_000 });
      fee(1, '2026-11-05', 15_000);
      fee(2, '2026-11-20', 15_000);
      expense(12, '2026-11-20', 15_000);
      const found = async () =>
        (await overview()).proposals.map((item) => [
          item.concept,
          item.bank_transaction_ids,
        ]);
      expect(await found()).toEqual([
        ['bank_fee', [1]],
        ['recorded_expense', [2]],
      ]);
      await world.adjustments.approve(1, [await choose('expense:1202')]);
      expect(await found()).toEqual([['bank_fee', [1]]]);
    });

    it('un total en Gastos, y lo que se deja por fuera sigue contado', async () => {
      world.reconciliation({ statement_balance: -17_850 });
      fee(1, '2026-11-05', 15_000, 'COMISION TRANSFERENCIA');
      fee(2, '2026-11-05', 2_850, 'IVA COMISION TRANSFERENCIA');
      expense(12, '2026-11-30', 17_850);
      const item = await choose('expense:1202');
      expect(item.bank_transaction_ids).toEqual([1, 2]);
      await world.adjustments.approve(1, [
        { ...item, bank_transaction_ids: [1], amount: -15_000 },
      ]);
      expect((await overview()).proposals).toMatchObject([
        { key: 'expense:1202', bank_transaction_ids: [2], amount: -2_850 },
      ]);
      await world.adjustments.approve(1, [await choose('expense:1202')]);
      expect(balance(FEES)).toBe(17_850);
      expect(balance(CASH)).toBe(0);
    });

    describe('la comisión y su IVA juntos, con 4×1000 el mismo día', () => {
      const charge = (first: number, date: string, amount: number) => {
        fee(first, date, amount);
        fee(first + 1, date, amount * 0.19, 'IVA CUOTA DE MANEJO');
      };
      const found = async () =>
        (await overview()).proposals.map((item) => [
          item.concept,
          item.bank_transaction_ids,
        ]);
      const inBank = async () =>
        (await findOne()).bank_transactions.map((line: Row) =>
          line.suggestions.flatMap((item: Row) =>
            item.supports.map((support: Row) => support.id),
          ),
        );

      it.each(['Cuota de manejo', 'Cuota de manejo + IVA'])(
        'un gasto «%s»: el gasto y la Caja quedan una sola vez',
        async (description) => {
          world.reconciliation({ statement_balance: -17_921.4 });
          charge(1, '2026-11-05', 15_000);
          fee(3, '2026-11-05', 71.4, '4X1000');
          expense(12, '2026-11-05', 17_850, { description });
          const { proposals } = await overview();
          expect(proposals).toMatchObject([
            {
              key: 'expense:1202',
              bank_transaction_ids: [1, 2],
              amount: -17_850,
            },
            { key: 'gmf:debit:2026-11', bank_transaction_ids: [3] },
          ]);
          expect(proposals[1].notice).toBeUndefined();
          await world.adjustments.approve(1, [
            await choose('expense:1202'),
            await choose('gmf:debit:2026-11'),
          ]);
          expect(balance(FEES)).toBe(17_850);
          expect(balance(GMF)).toBe(71.4);
          expect(balance(CASH)).toBe(0);
          expect((await findOne()).can_complete).toBe(true);
        },
      );

      it.each(['Gastos', 'el banco'])(
        'el total del mes registrado en %s',
        async (where) => {
          world.reconciliation({ statement_balance: -22_700 });
          charge(1, '2026-11-05', 15_000);
          charge(3, '2026-11-19', 4_000);
          fee(5, '2026-11-12', 90, '4X1000');
          if (where === 'Gastos') {
            expense(12, '2026-11-30', 22_610);
            expect(await found()).toEqual([
              ['recorded_expense', [1, 2, 3, 4]],
              ['gmf', [5]],
            ]);
          } else {
            world.entry(1, '2026-11-30', -22_610);
            expect(await found()).toEqual([['gmf', [5]]]);
            expect(await inBank()).toEqual([[1], [1], [1], [1], []]);
          }
        },
      );

      it('un cobro registrado en el banco el día 30', async () => {
        world.reconciliation({ statement_balance: -17_921.4 });
        charge(1, '2026-11-05', 15_000);
        fee(3, '2026-11-05', 71.4, '4X1000');
        world.entry(1, '2026-11-30', -17_850);
        expect(await found()).toEqual([['gmf', [3]]]);
        expect(await inBank()).toEqual([[1], [1], []]);
      });

      it.each(['Gastos', 'el banco'])(
        'dos comisiones el mismo día y solo una registrada en %s',
        async (where) => {
          world.reconciliation({ statement_balance: -23_800 });
          charge(1, '2026-11-05', 15_000);
          charge(3, '2026-11-05', 5_000);
          const rest = [
            ['bank_fee', [3]],
            ['bank_fee_vat', [4]],
          ];
          if (where === 'Gastos') {
            expense(12, '2026-11-05', 17_850);
            expect(await found()).toEqual([
              ['recorded_expense', [1, 2]],
              ...rest,
            ]);
          } else {
            world.entry(1, '2026-11-30', -17_850);
            expect(await found()).toEqual(rest);
          }
        },
      );

      it('cobros iguales: cada gasto toma uno distinto', async () => {
        world.reconciliation({ statement_balance: -89_250 });
        for (let item = 0; item < 5; item++) {
          charge(item * 2 + 1, '2026-11-05', 15_000);
          if (item > 0) expense(10 + item, '2026-11-05', 17_850);
        }
        const kinds = (await found()).map(([concept]) => concept);
        expect(
          kinds.filter((kind) => kind === 'recorded_expense'),
        ).toHaveLength(4);
        expect(kinds.filter((kind) => kind !== 'recorded_expense')).toEqual([
          'bank_fee',
          'bank_fee_vat',
        ]);
      });

      it('la cuota de octubre pendiente no le quita el gasto a la de noviembre', async () => {
        world.reconciliation({
          period_start: day('2026-10-01'),
          statement_balance: -35_700,
        });
        charge(1, '2026-10-05', 15_000);
        charge(3, '2026-11-05', 15_000);
        expense(12, '2026-11-06', 17_850);
        expect(await found()).toEqual([
          ['bank_fee', [1]],
          ['bank_fee_vat', [2]],
          ['recorded_expense', [3, 4]],
        ]);
      });
    });

    it('un gasto del banco que no coincide con nada se avisa en la tarjeta', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-20', 16_000);
      expense(13, '2026-11-20', 9_000, { description: 'Taxi' });
      expense(14, '2026-12-20', 9_000);
      const { proposals } = await overview();
      expect(proposals).toMatchObject([
        { key: 'bank_fee:debit:2026-11', amount: -15_000 },
      ]);
      expect(proposals[0].notice).toBe(
        'Gasto #12 · Cuota de manejo (20/11/2026) no coincide con ningún movimiento. Revisa que no incluya este cobro',
      );
    });

    it.each([
      ['COMISION TRANSFERENCIA', 'bank_fee', '2026-11-06', true],
      ['COMISION TRANSFERENCIA', 'bank_fee', '2027-09-06', false],
      ['4X1000', 'gmf', '2026-11-06', true],
    ])(
      'un taxi del mismo valor no reemplaza «%s» (%s, gasto del %s)',
      async (description, concept, date, noticed) => {
        world.reconciliation({ statement_balance: -15_000 });
        fee(1, '2026-11-05', 15_000, description);
        expense(12, date, 15_000, { description: 'Taxi mensajería' });
        const key = `${concept}:debit:2026-11`;
        const { proposals } = await overview();
        expect(proposals).toMatchObject([{ key, amount: -15_000 }]);
        expect(proposals[0].notice).toEqual(
          noticed
            ? expect.stringContaining(
                'Gasto #12 · Taxi mensajería (06/11/2026)',
              )
            : undefined,
        );
        await world.adjustments.approve(1, [await choose(key)]);
        // El taxi y la comisión: los dos gastos, y Caja sigue descontada.
        expect(balance(FEES) + balance(GMF)).toBe(30_000);
        expect(balance(CASH)).toBe(-15_000);
        expect(balance(BANK_LEDGER_ACCOUNT)).toBe(-15_000);
      },
    );

    it('un gasto cualquiera que suma varios cobros, o sin pagar, tampoco', async () => {
      world.reconciliation({ statement_balance: -17_850 });
      fee(1, '2026-11-05', 15_000, 'COMISION TRANSFERENCIA');
      fee(2, '2026-11-05', 2_850, 'IVA COMISION TRANSFERENCIA');
      expense(12, '2026-11-30', 17_850, { description: 'Papelería' });
      expense(13, '2026-11-06', 15_000, { description: 'Taxi', paid: false });
      expect(
        (await overview()).proposals.map((item) => [item.concept, item.amount]),
      ).toEqual([
        ['bank_fee', -15_000],
        ['bank_fee_vat', -2_850],
      ]);
    });

    it.each([
      { name: 'Gastos bancarios', account_code: null },
      { name: 'Varios', account_code: '530505' },
    ])('la categoría también dice que es del banco: %j', async (category) => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-06', 15_000, { description: 'Noviembre', category });
      expect((await overview()).proposals).toMatchObject([
        {
          key: 'expense:1202',
          recorded: [{ label: 'Gasto #12', date: '2026-11-06' }],
        },
      ]);
    });

    it('una cuota de manejo de otro mes avisa y no propone', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-12-15', 15_000);
      expect(await overview()).toMatchObject({
        proposals: [],
        causes: [
          {
            kind: 'already_recorded',
            reason: expect.stringContaining('otra fecha'),
          },
        ],
      });
    });

    it('con un solo NIT el dinero vuelve a la Caja de la tienda que pagó', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      world.tables.bank_accounts[0].store_id = null;
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-06', 15_000);
      for (const entry of entries()) entry.store_id = SISTER_STORE;
      await world.adjustments.approve(1, [await choose('expense:1202')]);
      expect(entries().at(-1)).toMatchObject({
        store_id: null,
        accounting_entry_lines: [
          { account_id: CASH, debit_amount: 15_000, store_id: SISTER_STORE },
          { account_id: BANK_LEDGER_ACCOUNT, store_id: null },
        ],
      });
    });

    it('con NIT por tienda, lo que registró la organización dice quién lo corrige', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-06', 15_000);
      for (const entry of entries()) entry.store_id = null;
      expect(await overview()).toMatchObject({
        proposals: [],
        causes: [{ reason: expect.stringContaining('Pide a quien lleva su') }],
      });
    });

    it('si no era ese gasto, al descartarlo vuelve la comisión', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-06', 15_000);
      const { key, bank_transaction_ids } = await choose('expense:1202');
      await world.adjustments.discard(1, { key, bank_transaction_ids });
      expect((await overview()).proposals).toMatchObject([
        { key: 'bank_fee:debit:2026-11', amount: -15_000 },
      ]);
    });

    it('anular el ajuste deja otra vez libre el gasto', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-06', 15_000);
      await world.adjustments.approve(1, [await choose('expense:1202')]);
      await voidEntry(entries().at(-1)!.id);
      await world.matching.unmatch(1, (await findOne()).matches[0].id);
      expect((await overview()).proposals).toMatchObject([
        { key: 'expense:1202' },
      ]);
    });

    it('sin pagar, o pagado desde otro banco: avisa y no propone', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-06', 15_000, { paid: false });
      expect(await overview()).toMatchObject({
        proposals: [],
        causes: [
          {
            kind: 'already_recorded',
            reason: expect.stringContaining('sin pagar'),
          },
        ],
      });

      world.tables.accounting_entries = [];
      world.tables.expenses = [];
      world.account({ id: 101, name: 'Davivienda', chart_account_id: 1120 });
      expense(13, '2026-11-06', 15_000, { from: 1120 });
      expect(await overview()).toMatchObject({
        proposals: [],
        causes: [{ reason: expect.stringContaining('otro banco') }],
      });
    });

    describe('un gasto por aprobar, que todavía no tiene asiento', () => {
      const pending = (over: Row = {}, amount = 15_000) =>
        world.expense(12, '2026-11-06', amount, {
          state: 'pending',
          description: 'Cuota de manejo',
          expense_categories: null,
          ...over,
        });
      const notice = async () => {
        const { proposals } = await overview();
        expect(proposals).toMatchObject([
          { key: 'bank_fee:debit:2026-11', amount: -15_000 },
        ]);
        return proposals[0].notice;
      };
      beforeEach(() => {
        world.reconciliation({ statement_balance: -15_000 });
        fee(1, '2026-11-05', 15_000);
      });

      it('se avisa junto a la comisión, para no dejarla dos veces', async () => {
        pending();
        expect(await notice()).toContain(
          'Mismo valor que Gasto #12 · Cuota de manejo (06/11/2026, por aprobar)',
        );
      });

      it('se avisa aunque haya otro gasto cualquiera más cercano', async () => {
        pending();
        expense(13, '2026-11-05', 15_000, { description: 'Taxi' });
        expect(await notice()).toContain('Gasto #12');
      });

      it('con otro valor, avisa si se llama como un costo del banco', async () => {
        pending({}, 17_850);
        expect(await notice()).toContain(
          'por aprobar) no coincide con ningún movimiento',
        );
        world.tables.expenses[0].description = 'Taxi';
        expect(await notice()).toBeUndefined();
      });

      it.each([
        ['rechazado', { state: 'rejected' }],
        ['de otra tienda', { store_id: SISTER_STORE }],
        ['de otra fecha', { expense_date: new Date('2027-02-06') }],
      ])('%s: no avisa', async (_, over) => {
        pending(over);
        expect(await notice()).toBeUndefined();
      });
    });

    describe('un pago normal que ya está en Gastos', () => {
      const RENT = 'PAGO ARRIENDO LOCAL';
      const cause = async () => (await overview()).causes[0];
      beforeEach(() => {
        world.reconciliation({ statement_balance: -1_000_000 });
        fee(1, '2026-11-05', 1_000_000, RENT);
      });

      it('sigue sin causa, pero muestra el gasto y cómo no repetirlo', async () => {
        expect((await cause()).notice).toBeUndefined();
        expense(12, '2026-11-06', 1_000_000, { description: 'Arriendo local' });
        expect((await overview()).proposals).toEqual([]);
        expect(await cause()).toMatchObject({
          kind: 'unknown',
          notice:
            'Mismo valor que Gasto #12 · Arriendo local (06/11/2026). Si es este pago, registra el ajuste contra la cuenta de donde salió, como Caja, y no contra la del gasto',
        });

        // Como dice el aviso, el gasto queda una sola vez.
        await world.adjustments.createManual(1, {
          bank_transaction_ids: [1],
          account_id: CASH,
        });
        expect(balance(FEES)).toBe(1_000_000);
        expect(balance(CASH)).toBe(0);
        expect(balance(BANK_LEDGER_ACCOUNT)).toBe(-1_000_000);
      });

      it('sin pagar o por aprobar: primero se paga en Gastos', async () => {
        expense(12, '2026-11-06', 1_000_000, {
          description: 'Arriendo local',
          paid: false,
        });
        expect((await cause()).notice).toContain('márcalo como pagado');

        world.tables.accounting_entries = [];
        world.tables.expenses[0].state = 'pending';
        expect((await cause()).notice).toContain('apruébalo');
      });

      it('de otro valor o de otra fecha no se menciona', async () => {
        expense(12, '2026-11-06', 900_000, { description: 'Arriendo local' });
        expense(13, '2027-02-06', 1_000_000, { description: 'Arriendo local' });
        expect((await cause()).notice).toBeUndefined();
      });
    });

    it('cancelado, de otro valor o de otra tienda no frena la comisión', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      expense(12, '2026-11-06', 15_000, { paid: false });
      world.entry(1203, '2026-11-07', 0, {
        source_type: 'expense.cancelled',
        source_id: 12,
        accounting_entry_lines: lines([PAYABLE, 15_000], [FEES, -15_000]),
      });
      expense(13, '2026-11-06', 14_000);
      expense(14, '2026-11-06', 15_000);
      for (const entry of entries().filter((row) => row.source_id === 14)) {
        entry.store_id = SISTER_STORE;
      }
      expect((await overview()).proposals).toMatchObject([
        { key: 'bank_fee:debit:2026-11' },
      ]);
    });

    it('la comisión del datáfono registrada en Gastos', async () => {
      world.reconciliation({ statement_balance: 970_000 });
      world.line(1, '2026-11-10', 970_000, 'credit', {
        description: 'ABONO REDEBAN',
      });
      world.entry(1, '2026-11-10', 1_000_000);
      expense(12, '2026-11-30', 30_000, { description: 'Comisión datáfono' });
      const [{ key }] = (await overview()).proposals;
      expect(key).toBe('expense:1202:1');
      await world.adjustments.approve(1, [await choose(key)]);
      expect(balance(FEES)).toBe(30_000);
      expect(balance(CASH)).toBe(0);
      expect((await findOne()).can_complete).toBe(true);
    });

    it('una comisión escrita en Contabilidad contra Caja', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      world.entry(7, '2026-11-08', 0, {
        accounting_entry_lines: lines([FEES, 15_000], [CASH, -15_000]),
      });
      expect((await overview()).proposals).toMatchObject([
        { key: 'expense:7', account: { id: CASH } },
      ]);
    });

    it('lo que registró la organización y la tienda no ve', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      as({ is_owner: false, roles: ['accountant'] });
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      world.entry(1, '2026-11-05', -15_000, { store_id: null });
      expect(await overview()).toMatchObject({
        proposals: [],
        causes: [
          {
            kind: 'already_recorded',
            reason: expect.stringContaining('organización'),
          },
        ],
      });
    });

    it('lo registrado en el banco semanas después, si no es de otro cobro', async () => {
      world.reconciliation({ statement_balance: -15_000 });
      fee(1, '2026-11-05', 15_000);
      world.entry(1, '2026-12-10', -15_000);
      expect(await overview()).toMatchObject({
        proposals: [],
        causes: [{ reason: expect.stringContaining('AE-1') }],
      });
      // El cobro de diciembre ya cargado es el dueño de ese asiento.
      fee(2, '2026-12-09', 15_000);
      expect((await overview()).proposals).toMatchObject([
        { key: 'bank_fee:debit:2026-11', bank_transaction_ids: [1] },
      ]);
    });
  });

  describe('un ajuste por concepto y mes (P6)', () => {
    it('en un periodo de dos meses cada mes queda con su gasto', async () => {
      world.reconciliation({
        period_end: day('2026-12-31'),
        statement_balance: -15_000,
      });
      const description = 'CUOTA DE MANEJO';
      world.line(1, '2026-11-05', 7_000, 'debit', { description });
      world.line(2, '2026-12-05', 8_000, 'debit', { description });
      expect((await overview()).proposals).toMatchObject([
        { label: 'Comisión del banco · noviembre de 2026', amount: -7_000 },
        { label: 'Comisión del banco · diciembre de 2026', amount: -8_000 },
      ]);
      await world.adjustments.approve(1, [
        await choose('bank_fee:debit:2026-11'),
        await choose('bank_fee:debit:2026-12'),
      ]);
      expect(entries()).toMatchObject([
        { entry_date: day('2026-11-05'), total_debit: 7_000 },
        { entry_date: day('2026-12-05'), total_debit: 8_000 },
      ]);
    });
  });

  describe('la cuenta se sugiere por lo que significa, no por el número', () => {
    /** Nombres del Decreto 2650: los mismos números dicen otra cosa. */
    const plan2650 = () => {
      world.tables.chart_of_accounts = [];
      const accounts: Array<[number, string, string, string, string]> = [
        [1, '1355', 'Anticipo de impuestos', 'asset', 'debit'],
        [
          2,
          '135510',
          'Anticipo de impuestos de industria y comercio',
          'asset',
          'debit',
        ],
        [3, '135515', 'Retención en la fuente', 'asset', 'debit'],
        [4, '135517', 'Impuesto a las ventas retenido', 'asset', 'debit'],
        [
          5,
          '135518',
          'Impuesto de industria y comercio retenido',
          'asset',
          'debit',
        ],
        [6, '5305', 'Financieros', 'expense', 'debit'],
        [7, '530505', 'Gastos bancarios', 'expense', 'debit'],
        [8, '530515', 'Comisiones', 'expense', 'debit'],
        [
          9,
          '530530',
          'Gastos en negociación certificados de cambio',
          'expense',
          'debit',
        ],
        [10, '530595', 'Otros', 'expense', 'debit'],
      ];
      for (const [id, code, name, account_type, nature] of accounts) {
        world.chartAccount(id, code, name, {
          account_type,
          nature,
          accepts_entries: code.length > 4,
          parent_id: code.length === 4 ? null : code.startsWith('13') ? 1 : 6,
        });
      }
    };
    const accountOf = async (key: string) =>
      (await overview()).proposals.find((item) => item.key === key)?.account;
    const bankLines = () => {
      world.reconciliation({ statement_balance: -5_000 });
      [
        'RETEFUENTE',
        'RETEIVA',
        'RETEICA',
        '4X1000',
        'COMISION TRANSFERENCIA',
        'IVA COMISION TRANSFERENCIA',
      ].forEach((description, index) =>
        world.line(index + 1, '2026-11-05', 1_000 + index, 'debit', {
          description,
        }),
      );
    };

    it('en un plan 2650 cada retención va a la suya y lo dudoso queda sin cuenta', async () => {
      plan2650();
      bankLines();
      expect(await accountOf('withholding_source:debit:2026-11')).toMatchObject(
        {
          code: '135515',
        },
      );
      expect(await accountOf('withholding_vat:debit:2026-11')).toMatchObject({
        code: '135517',
      });
      expect(await accountOf('withholding_ica:debit:2026-11')).toMatchObject({
        code: '135518',
      });
      expect(await accountOf('bank_fee:debit:2026-11')).toMatchObject({
        code: '530515',
      });
      // 530530 es otra cosa en ese plan: elige la persona.
      expect(await accountOf('gmf:debit:2026-11')).toBeNull();
      // Descontable o gasto: lo decide la persona.
      expect(await accountOf('bank_fee_vat:debit:2026-11')).toBeNull();
    });

    it('en el plan de Vendix sale la cuenta de siempre', async () => {
      world.tables.chart_of_accounts = [];
      getColombiaPucAccounts().forEach((account, index) =>
        world.chartAccount(5_000 + index, account.code, account.name, {
          account_type: account.account_type,
          nature: account.nature,
          accepts_entries: account.code.length > 4,
        }),
      );
      bankLines();
      for (const [concept, code_expected] of [
        ['withholding_source', '135510'],
        ['withholding_vat', '135515'],
        ['withholding_ica', '135517'],
        ['gmf', '530530'],
        ['bank_fee', '530515'],
      ]) {
        expect(await accountOf(`${concept}:debit:2026-11`)).toMatchObject({
          code: code_expected,
        });
      }
      for (const [concept, cents, expected] of [
        ['interest_income', 100, '421005'],
        ['interest_expense', -100, '530520'],
        ['rounding', 100, '429505'],
        ['rounding', -100, '530595'],
      ] as const) {
        expect(
          suggestAccount(
            concept,
            cents,
            world.tables.chart_of_accounts as any[],
          )?.code,
        ).toBe(expected);
      }
    });

    it('«Retención en la fuente por ICA» no es la retención en la fuente', () => {
      const account = {
        code: '135510',
        name: 'Retención en la fuente por ICA',
        account_type: 'asset',
        nature: 'debit',
      };
      expect(suggestAccount('withholding_source', -1, [account])).toBeNull();
    });
  });

  describe('comisión, redondeo y traslado', () => {
    const cardFee = { key: 'card_fee:1', bank_transaction_ids: [1] };

    it('la comisión del datáfono se registra junto con las ventas (P7)', async () => {
      world.reconciliation({ statement_balance: 97_000 });
      world.line(1, '2026-11-10', 97_000, 'credit', {
        description: 'ABONO REDEBAN',
      });
      world.entry(1, '2026-11-09', 60_000);
      world.entry(2, '2026-11-09', 40_000);
      await world.adjustments.approve(1, [
        {
          ...cardFee,
          amount: -3_000,
          parts: [{ concept: 'card_fee', account_id: FEES, amount: 3_000 }],
        },
      ]);
      expect(entries()[2].total_debit).toBe(3_000);
      expect(await findOne()).toMatchObject({
        can_complete: true,
        matches: [{ supports: [{}, {}, { amount: 3_000, type: 'debit' }] }],
      });
    });

    it('las retenciones del datáfono quedan a favor, no como gasto', async () => {
      const [SOURCE, ICA, VAT] = [135510, 135517, 240804];
      world.chartAccount(SOURCE, '135510', 'Retención en la Fuente a Favor');
      world.chartAccount(ICA, '135517', 'ICA Retenido');
      world.chartAccount(VAT, '240804', 'IVA Descontable en Compras');
      world.reconciliation({ statement_balance: 951_110 });
      world.line(1, '2026-11-10', 951_110, 'credit', {
        description: 'ABONO REDEBAN',
      });
      world.entry(1, '2026-11-09', 1_000_000);
      const [proposal] = (await overview()).proposals;
      expect(proposal).toMatchObject({
        amount: -48_890,
        account: null,
        parts: [
          { concept: 'card_fee', label: 'Comisión', account: { id: FEES } },
          { concept: 'bank_fee_vat', account: null },
          { concept: 'withholding_source', account: { id: SOURCE } },
          { concept: 'withholding_vat', account: null },
          { concept: 'withholding_ica', account: { id: ICA } },
        ],
      });

      const parts = [
        { concept: 'card_fee', account_id: FEES, amount: 25_000 },
        { concept: 'bank_fee_vat', account_id: VAT, amount: 4_750 },
        { concept: 'withholding_source', account_id: SOURCE, amount: 15_000 },
        { concept: 'withholding_ica', account_id: ICA, amount: 4_140 },
      ] as const;
      const withheld_by = { tax_id: '890.903.938-8', name: ' Bancolombia ' };
      const item = { ...cardFee, amount: -48_890, withheld_by };
      // Una retención sin decir quién la practicó no se contabiliza.
      for (const wrong of [
        undefined,
        { ...withheld_by, name: ' ' },
        { ...withheld_by, tax_id: '890.903.938-1' },
        { ...withheld_by, tax_id: '8909039388' },
        { ...withheld_by, tax_id: '' },
      ]) {
        await expect(
          world.adjustments.approve(1, [
            { ...item, parts: [...parts], withheld_by: wrong },
          ]),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_PARTS),
        );
      }
      // Sin repartir, o si la suma no da, no se contabiliza.
      for (const wrong of [
        { ...item, account_id: FEES },
        { ...item, parts: parts.slice(0, 2) },
      ]) {
        await expect(
          world.adjustments.approve(1, [wrong]),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_PARTS),
        );
      }
      // Una sola cuenta que no sirve lo frena todo.
      await expect(
        world.adjustments.approve(1, [
          {
            ...item,
            parts: [
              ...parts.slice(0, 3),
              { ...parts[3], account_id: BANK_LEDGER_ACCOUNT },
            ],
          },
        ]),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_ACCOUNT),
      );
      expect(entries()).toHaveLength(1);

      await world.adjustments.approve(1, [{ ...item, parts: [...parts] }]);
      const entry = entries()[1];
      expect(entry).toMatchObject({
        total_debit: 48_890,
        total_credit: 48_890,
      });
      expect(
        entry.accounting_entry_lines.map((line: any) => [
          line.account_id,
          line.debit_amount,
          line.credit_amount,
        ]),
      ).toEqual([
        [FEES, 25_000, 0],
        [VAT, 4_750, 0],
        [SOURCE, 15_000, 0],
        [ICA, 4_140, 0],
        [BANK_LEDGER_ACCOUNT, 0, 48_890],
      ]);
      // Solo las retenciones tienen tercero.
      const holder = {
        third_party_document_type: 'NIT',
        third_party_tax_id: '890903938',
        third_party_dv: '8',
        third_party_name: 'Bancolombia',
      };
      const [fee, vat, source, ica, bank] = entry.accounting_entry_lines;
      expect(source).toMatchObject(holder);
      expect(ica).toMatchObject(holder);
      for (const line of [fee, vat, bank]) {
        expect(line).not.toHaveProperty('third_party_tax_id');
      }
      expect((await overview()).applied[0].parts).toMatchObject([
        { label: 'Comisión', amount: -25_000, account: { id: FEES } },
        { label: 'IVA de la comisión', amount: -4_750 },
        { label: 'Retención en la fuente', amount: -15_000 },
        { label: 'Retención de ICA', amount: -4_140 },
      ]);
      expect((await findOne()).can_complete).toBe(true);
      await world.reconciliations.complete(1);
      const { closing } = await world.statement.closing(1);
      expect(closing.report.adjustments).toMatchObject([
        { amount: -25_000, account: '530515 Comisiones' },
        { amount: -4_750, account: '240804 IVA Descontable en Compras' },
        { amount: -15_000, suggested: 'Regla · 135510' },
        { amount: -4_140, suggested: 'Regla · 135517' },
      ]);
    });

    it('la petición trae una cuenta o el reparto, sin partes repetidas ni en cero', async () => {
      const errors = async (over: object) =>
        (
          await validate(
            plainToInstance(ApproveAdjustmentDto, {
              ...cardFee,
              amount: -30,
              ...over,
            }),
          )
        ).map((error) => error.property);
      const part = { concept: 'card_fee', account_id: 1, amount: 30 };
      expect(await errors({ account_id: 1 })).toEqual([]);
      expect(await errors({ parts: [part] })).toEqual([]);
      expect(await errors({})).toEqual(['account_id']);
      for (const parts of [
        [],
        [part, part],
        [{ ...part, amount: 0 }],
        [{ ...part, concept: 'gmf' }],
      ]) {
        expect(await errors({ parts })).toEqual(['parts']);
      }
    });

    it('acepta miles de movimientos en un ajuste', async () => {
      const ids = Array.from({ length: 1_200 }, (_, index) => index + 1);
      const dto = plainToInstance(ApproveAdjustmentDto, {
        key: 'gmf:debit:2026-11',
        bank_transaction_ids: ids,
        account_id: GMF,
        amount: -1_200,
      });
      expect(await validate(dto)).toEqual([]);
    });

    it('los demás ajustes van a una sola cuenta', async () => {
      world.reconciliation({ statement_balance: -400 });
      world.line(1, '2026-11-10', 400, 'debit', { description: '4X1000' });
      await expect(
        world.adjustments.approve(1, [
          {
            ...(await choose('gmf:debit:2026-11')),
            parts: [{ concept: 'card_fee', account_id: FEES, amount: 400 }],
          },
        ]),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_ACCOUNT),
      );
    });

    it('una comisión que se parece a otro registro también se puede ajustar', async () => {
      world.reconciliation({ statement_balance: -5_000 });
      world.line(1, '2026-11-10', 5_000, 'debit', {
        description: 'COMISION TRANSFERENCIA',
      });
      world.entry(1, '2026-11-07', -5_000);
      expect((await findOne()).bank_transactions[0].suggestions).toHaveLength(
        1,
      );
      await world.adjustments.createManual(1, {
        bank_transaction_ids: [1],
        account_id: FEES,
      });
      expect(entries()).toHaveLength(2);
    });

    it('un redondeo de $49 cruza el registro y su diferencia (P9)', async () => {
      world.reconciliation({ statement_balance: 99_951 });
      world.line(1, '2026-11-10', 99_951);
      world.entry(1, '2026-11-10', 100_000);
      await world.adjustments.approve(1, [await choose('rounding:1')]);
      expect(await findOne()).toMatchObject({
        can_complete: true,
        books: { difference: 0 },
      });
    });

    it('los centavos del periodo se registran una sola vez y no quedan como pendiente', async () => {
      world.reconciliation({
        opening_balance: 20,
        statement_balance: 100_020,
      });
      world.line(1, '2026-11-10', 100_000);
      world.entry(1, '2026-11-10', 100_000);
      await world.matching.autoMatch(1);
      const item = await choose('rounding');
      expect(item).toMatchObject({ amount: 20, account_id: 429505 });
      await world.adjustments.approve(1, [item]);
      await expect(world.adjustments.approve(1, [item])).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
      );
      expect(await findOne()).toMatchObject({
        can_complete: true,
        unidentified: 0,
        supports: [],
      });

      // Cerrada, ese asiento tampoco se anula: cambiaría los libros del mes.
      const rounding = entries()[1] as any;
      await world.reconciliations.complete(1);
      const run = () =>
        world.prisma.$transaction((tx: any) =>
          voidEntryWithReversal(tx, rounding, {
            organization_id: ORGANIZATION,
          }),
        );
      await expect(run()).rejects.toMatchObject(
        code(ErrorCodes.ACC_ENTRY_RECONCILED),
      );
      expect(entries()[1].status).toBe('posted');
      await world.statement.reopen(1, 'Corregir');
      await run();
      expect(entries()[1].status).toBe('voided');
    });

    describe('un mes anterior sin resolver frena el redondeo del periodo', () => {
      const rounding = async () =>
        (await overview(2)).proposals.filter(
          (item) => item.concept === 'rounding',
        );
      beforeEach(() => {
        world.reconciliation({
          ...december,
          opening_balance: -40,
          statement_balance: -40,
        });
      });

      it('noviembre abierto con un 4×1000 sin aprobar: el gasto queda una sola vez', async () => {
        world.reconciliation({ statement_balance: -40 });
        world.line(1, '2026-11-10', 40, 'debit', { description: '4X1000' });
        expect(await findOne(2)).toMatchObject({ unidentified: -40 });
        expect(await rounding()).toEqual([]);
        await expect(
          world.adjustments.approve(2, [
            {
              key: 'rounding',
              bank_transaction_ids: [],
              account_id: 530595,
              amount: -40,
            },
          ]),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
        );

        await world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]);
        expect(await findOne(2)).toMatchObject({ unidentified: 0 });
        expect(await rounding()).toEqual([]);
        expect(entries()).toHaveLength(1);
      });

      it('noviembre abierto, aunque no tenga movimientos cargados', async () => {
        world.reconciliation();
        expect(await rounding()).toEqual([]);
      });

      it('movimientos de noviembre cargados sin conciliación', async () => {
        world.line(1, '2026-11-10', 40, 'debit', { description: '4X1000' });
        expect(await rounding()).toEqual([]);
      });

      it('sin nada pendiente antes, se sigue proponiendo', async () => {
        expect(await rounding()).toMatchObject([{ amount: -40 }]);
      });

      it('lo que dejó un cierre con nota ya se ve aquí y no lo frena', async () => {
        world.reconciliation({ statement_balance: -30 });
        world.line(1, '2026-11-10', 30, 'debit', { description: 'XYZ' });
        await world.reconciliations.complete(1, { note: 'Falta el soporte' });
        expect(await rounding()).toMatchObject([{ amount: -10 }]);
      });
    });

    describe('la comisión que Vendix ya registró al cobrar no se repite', () => {
      const PAYABLE = 233520;
      type Row = Record<string, any>;
      const balance = (account_id: number) =>
        entries()
          .filter((entry) => entry.status === 'posted')
          .flatMap((entry) => entry.accounting_entry_lines)
          .filter((line: Row) => line.account_id === account_id)
          .reduce(
            (total: number, line: Row) =>
              total + Number(line.debit_amount) - Number(line.credit_amount),
            0,
          );
      /** Venta con tarjeta: el cobro entero al banco y su comisión aparte. */
      const sale = (
        payment_id: number,
        date: string,
        amount: number,
        commission: number,
        method = 'card',
        rule_type = 'payment_method',
      ) => {
        world.tables.commission_calculations.push({
          id: payment_id,
          store_id: STORE,
          source_type: 'payment',
          source_id: payment_id,
          calculation_detail: { rule_type },
          commission_rule: { rule_type },
        });
        world.payment(payment_id, `${date}T15:00:00.000Z`, amount, {
          store_payment_method: {
            display_name: 'Pago',
            system_payment_method: { type: method },
          },
        });
        world.entry(payment_id * 10, date, amount, {
          source_type: 'payment.received',
          source_id: payment_id,
        });
        world.entry(payment_id * 10 + 1, date, 0, {
          source_type: 'commission',
          source_id: payment_id,
          accounting_entry_lines: [
            { account_id: FEES, debit_amount: commission, credit_amount: 0 },
            { account_id: PAYABLE, debit_amount: 0, credit_amount: commission },
          ],
        });
      };
      const deposit = (amount: number) =>
        world.line(1, '2026-11-10', amount, 'credit', {
          description: 'ABONO REDEBAN',
        });
      const cause = async () =>
        (await overview()).causes.find(
          (item) => item.bank_transaction_id === 1,
        );

      beforeEach(() => {
        world.chartAccount(PAYABLE, '233520', 'Comisiones por Pagar');
      });

      it('si es lo que descontó el banco, se paga la cuenta por pagar', async () => {
        world.reconciliation({ statement_balance: 97_000 });
        deposit(97_000);
        sale(1, '2026-11-09', 60_000, 1_800);
        sale(2, '2026-11-09', 40_000, 1_200);
        const { proposals } = await overview();
        expect(proposals).toMatchObject([
          {
            concept: 'recorded_expense',
            amount: -3_000,
            account: { id: PAYABLE },
            account_fixed: true,
            recorded: [{ amount: 1_800 }, { amount: 1_200 }],
          },
        ]);
        await world.adjustments.approve(1, [await choose(proposals[0].key)]);
        expect(balance(FEES)).toBe(3_000);
        expect(balance(PAYABLE)).toBe(0);
        expect(balance(BANK_LEDGER_ACCOUNT)).toBe(97_000);
        expect((await findOne()).can_complete).toBe(true);
      });

      it('si el banco descontó otro valor, avisa y no propone', async () => {
        world.reconciliation({ statement_balance: 96_430 });
        deposit(96_430);
        sale(1, '2026-11-09', 100_000, 3_000);
        expect((await overview()).proposals).toEqual([]);
        expect(await cause()).toMatchObject({
          kind: 'already_recorded',
          reason: expect.stringContaining(
            'ya registró $3.000 de comisión por estas ventas y el banco cobró $3.570',
          ),
        });
        // Lo que quedó en una pantalla vieja tampoco repite el gasto.
        await expect(
          world.adjustments.approve(1, [
            {
              ...cardFee,
              amount: -3_570,
              parts: [{ concept: 'card_fee', account_id: FEES, amount: 3_570 }],
            },
          ]),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
        );

        // Como dice el aviso: el asiento en Contabilidad y se cruza aquí.
        world.entry(90, '2026-11-10', -3_570, {
          accounting_entry_lines: [
            { account_id: PAYABLE, debit_amount: 3_000, credit_amount: 0 },
            { account_id: 240804, debit_amount: 570, credit_amount: 0 },
            {
              account_id: BANK_LEDGER_ACCOUNT,
              debit_amount: 0,
              credit_amount: 3_570,
            },
          ],
        });
        await world.statement.matchGroup(1, {
          bank_transaction_ids: [1],
          supports: [
            { kind: 'entry', id: 10 },
            { kind: 'entry', id: 90 },
          ],
        });
        expect((await findOne()).can_complete).toBe(true);
        expect(balance(FEES)).toBe(3_000);
        expect(balance(PAYABLE)).toBe(0);
      });

      it('la comisión de un vendedor no explica lo que descontó el banco', async () => {
        world.reconciliation({ statement_balance: 97_000 });
        deposit(97_000);
        sale(1, '2026-11-09', 100_000, 3_000, 'card', 'custom');
        expect((await overview()).proposals).toMatchObject([
          { concept: 'card_fee', amount: -3_000 },
        ]);
      });

      it('anulada, la comisión se vuelve a proponer', async () => {
        world.reconciliation({ statement_balance: 97_000 });
        deposit(97_000);
        sale(1, '2026-11-09', 100_000, 3_000);
        entries()[1].status = 'voided';
        expect((await overview()).proposals).toMatchObject([
          { concept: 'card_fee', amount: -3_000 },
        ]);
      });

      it('«No es eso» vuelve a la comisión, con aviso', async () => {
        world.reconciliation({ statement_balance: 97_000 });
        deposit(97_000);
        sale(1, '2026-11-09', 100_000, 3_000);
        const [{ key, bank_transaction_ids }] = (await overview()).proposals;
        await world.adjustments.discard(1, { key, bank_transaction_ids });
        expect((await overview()).proposals).toMatchObject([
          {
            concept: 'card_fee',
            notice: expect.stringContaining('AE-11'),
          },
        ]);
      });

      describe('cobrada aparte del abono', () => {
        beforeEach(() => {
          world.reconciliation({ statement_balance: 97_000 });
          world.line(1, '2026-11-20', 3_000, 'debit', {
            description: 'COMISION DATAFONO REDEBAN',
          });
        });

        it('el total del mes se paga contra la cuenta por pagar', async () => {
          sale(1, '2026-11-09', 60_000, 1_800);
          sale(2, '2026-11-12', 40_000, 1_200);
          const { proposals } = await overview();
          expect(proposals).toMatchObject([
            { concept: 'recorded_expense', account: { id: PAYABLE } },
          ]);
          await world.adjustments.approve(1, [await choose(proposals[0].key)]);
          expect(balance(FEES)).toBe(3_000);
          expect(balance(PAYABLE)).toBe(0);
        });

        it('dos cobros iguales: lo registrado paga uno solo', async () => {
          sale(1, '2026-11-09', 100_000, 3_000);
          world.line(2, '2026-11-25', 3_000, 'debit', {
            description: 'COMISION DATAFONO REDEBAN',
          });
          expect((await overview()).proposals).toMatchObject([
            { concept: 'recorded_expense', bank_transaction_ids: [1] },
            { concept: 'bank_fee', bank_transaction_ids: [2] },
          ]);
        });

        it('otro valor: avisa y no propone', async () => {
          sale(1, '2026-11-09', 60_000, 1_800);
          expect((await overview()).proposals).toEqual([]);
          expect(await cause()).toMatchObject({ kind: 'already_recorded' });
        });

        it('la comisión de una venta en efectivo no es del datáfono', async () => {
          sale(1, '2026-11-09', 60_000, 1_800, 'cash');
          expect((await overview()).proposals).toMatchObject([
            { concept: 'bank_fee', amount: -3_000 },
          ]);
        });

        it('la comisión de un vendedor no es del datáfono', async () => {
          sale(1, '2026-11-09', 60_000, 2_000, 'card', 'custom');
          expect((await overview()).proposals).toMatchObject([
            { concept: 'bank_fee', amount: -3_000 },
          ]);
          // Con el mismo valor tampoco se le paga al banco lo del vendedor.
          sale(2, '2026-11-09', 60_000, 1_000, 'card', 'volume');
          expect((await overview()).proposals).toMatchObject([
            { concept: 'bank_fee', amount: -3_000 },
          ]);
        });

        it('vale la regla con la que se calculó, aunque se edite después', async () => {
          sale(1, '2026-11-09', 100_000, 3_000);
          world.tables.commission_calculations[0].commission_rule = {
            rule_type: 'custom',
          };
          expect((await overview()).proposals).toMatchObject([
            { concept: 'recorded_expense', account: { id: PAYABLE } },
          ]);
        });

        describe('registrada el mes anterior', () => {
          it('del mismo valor: avisa y no propone', async () => {
            sale(1, '2026-10-10', 60_000, 1_800);
            sale(2, '2026-10-15', 40_000, 1_200);
            expect((await overview()).proposals).toEqual([]);
            expect(await cause()).toMatchObject({
              kind: 'already_recorded',
              reason: expect.stringContaining(
                'ya registró $3.000 de comisión por las ventas con tarjeta del mes anterior',
              ),
            });
            await expect(
              world.adjustments.approve(1, [
                {
                  key: 'bank_fee:debit:2026-11',
                  bank_transaction_ids: [1],
                  account_id: FEES,
                  amount: -3_000,
                },
              ]),
            ).rejects.toMatchObject(
              code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
            );
          });

          it('como dice el aviso, el gasto queda una sola vez', async () => {
            sale(1, '2026-10-15', 100_000, 3_000);
            await world.adjustments.createManual(1, {
              bank_transaction_ids: [1],
              account_id: PAYABLE,
            });
            expect(balance(FEES)).toBe(3_000);
            expect(balance(PAYABLE)).toBe(0);
          });

          it('de otro valor: propone con aviso', async () => {
            sale(1, '2026-10-15', 80_000, 2_500);
            expect((await overview()).proposals).toMatchObject([
              {
                concept: 'bank_fee',
                amount: -3_000,
                notice: expect.stringContaining('AE-11'),
              },
            ]);
          });

          it('ya pagada, o de un vendedor, no avisa', async () => {
            sale(1, '2026-10-15', 100_000, 3_000, 'card', 'custom');
            sale(2, '2026-10-15', 100_000, 3_000);
            world.tables.bank_reconciliation_adjustments.push({
              id: 90,
              reconciliation_id: 9,
              concept: 'recorded_expense',
              status: 'approved',
              accounting_entry_id: 20,
              bank_transaction_ids: [],
              suggestion: { recorded: [{ entry_id: 21, cents: 300_000 }] },
            });
            const { proposals } = await overview();
            expect(proposals).toMatchObject([
              { concept: 'bank_fee', amount: -3_000 },
            ]);
            expect(proposals[0].notice).toBeUndefined();
          });

          it('la de este mes va primero', async () => {
            sale(1, '2026-10-15', 100_000, 3_000);
            sale(2, '2026-11-09', 100_000, 3_000);
            expect((await overview()).proposals).toMatchObject([
              { concept: 'recorded_expense', recorded: [{ id: 21 }] },
            ]);
          });
        });

        it('una comisión que no es de tarjetas se propone como siempre', async () => {
          sale(1, '2026-11-09', 60_000, 1_800);
          world.tables.bank_transactions[0].description =
            'COMISION TRANSFERENCIA';
          expect((await overview()).proposals).toMatchObject([
            { concept: 'bank_fee', amount: -3_000 },
          ]);
        });
      });
    });

    const twoBanks = () => {
      world.account({ id: 101, name: 'Davivienda', chart_account_id: 1120 });
      world.chartAccount(1120, '111006', 'Davivienda');
      world.reconciliation({ statement_balance: -50_000 });
      world.reconciliation({
        id: 2,
        bank_account_id: 101,
        statement_balance: 50_000,
      });
    };
    /** Un cobro ya contabilizado en Davivienda. */
    const daviviendaEntry = (id: number, date: string, amount: number) =>
      world.entry(id, date, amount, {
        accounting_entry_lines: [
          { account_id: 1120, debit_amount: amount, credit_amount: 0 },
        ],
      });

    it('un pago a un tercero no es traslado si lo del otro banco ya está registrado', async () => {
      twoBanks();
      world.line(1, '2026-11-10', 50_000, 'debit', {
        description: 'TRANSFERENCIA A PROVEEDOR',
      });
      world.line(2, '2026-11-11', 50_000, 'credit', {
        bank_account_id: 101,
        description: 'TRANSFERENCIA DE CLIENTE',
      });
      const sale = daviviendaEntry(1, '2026-11-11', 50_000);
      const result = await overview();
      expect(result.proposals).toEqual([]);
      expect(result.causes).toMatchObject([{ kind: 'unknown' }]);

      // Lo mismo si el abono junta varias ventas.
      sale.accounting_entry_lines[0].debit_amount = 20_000;
      daviviendaEntry(2, '2026-11-11', 30_000);
      expect((await overview()).proposals).toEqual([]);

      // Lejos en el tiempo ya no lo explica: se propone, con los dos a la vista.
      entries().forEach((entry) => (entry.entry_date = day('2026-11-01')));
      expect((await overview()).proposals).toMatchObject([
        {
          key: 'transfer:1:2',
          counterpart: {
            bank_account_name: 'Davivienda',
            date: '2026-11-11',
            description: 'TRANSFERENCIA DE CLIENTE',
          },
        },
      ]);
    });

    it('un registro que ya explica otro movimiento de ese banco no quita el traslado', async () => {
      twoBanks();
      world.line(1, '2026-11-10', 50_000, 'debit', {
        description: 'TRANSFERENCIA',
      });
      world.line(2, '2026-11-10', 50_000, 'credit', { bank_account_id: 101 });
      world.line(3, '2026-11-10', 50_000, 'credit', { bank_account_id: 101 });
      daviviendaEntry(1, '2026-11-10', 50_000);
      expect((await overview()).proposals).toEqual([]);
      await world.matching.manualMatch(2, {
        bank_transaction_id: 3,
        accounting_entry_id: 1,
      } as any);
      expect((await overview()).proposals).toMatchObject([
        { key: 'transfer:1:2' },
      ]);
    });

    it('si el otro lado cambió, no se aprueba contra otro banco', async () => {
      twoBanks();
      world.line(1, '2026-11-10', 50_000, 'debit', {
        description: 'TRANSFERENCIA',
      });
      world.line(2, '2026-11-10', 50_000, 'credit', { bank_account_id: 101 });
      const item = await choose('transfer:1:2');
      world.tables.bank_transactions[1].id = 9;
      await expect(world.adjustments.approve(1, [item])).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED),
      );
      expect(entries()).toEqual([]);
    });

    it('en el otro banco un traslado mal cruzado se deshace; en el suyo no', async () => {
      twoBanks();
      world.line(1, '2026-11-10', 50_000, 'debit', {
        description: 'TRANSFERENCIA',
      });
      world.line(2, '2026-11-10', 50_000, 'credit', { bank_account_id: 101 });
      await world.adjustments.approve(1, [await choose('transfer:1:2')]);
      await world.matching.autoMatch(2);
      const [there] = (await findOne(2)).matches;
      await world.matching.unmatch(2, there.id);
      expect((await findOne(2)).matches).toEqual([]);
      const [here] = (await findOne()).matches;
      await expect(world.matching.unmatch(1, here.id)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_POSTED),
      );
    });

    it('un traslado usa la cuenta del otro banco y allá solo falta cruzarlo', async () => {
      twoBanks();
      world.line(1, '2026-11-10', 50_000, 'debit', {
        description: 'TRANSFERENCIA',
      });
      world.line(2, '2026-11-10', 50_000, 'credit', { bank_account_id: 101 });
      const item = await choose('transfer:1:2');
      await world.adjustments.approve(1, [{ ...item, account_id: FEES }]);
      expect(entries()).toHaveLength(1);
      expect(entries()[0].accounting_entry_lines).toMatchObject([
        { account_id: 1120, debit_amount: 50_000 },
        { account_id: BANK_LEDGER_ACCOUNT, credit_amount: 50_000 },
      ]);
      expect((await overview(2)).proposals).toEqual([]);
      await world.matching.autoMatch(2);
      expect((await findOne(2)).can_complete).toBe(true);
    });

    it('un abono sin registrar muestra la venta y la cartera del mismo valor (P8)', async () => {
      world.reconciliation({ statement_balance: 80_000 });
      world.line(1, '2026-11-10', 80_000);
      world.tables.orders.push({
        id: 4,
        order_number: 'V-4',
        grand_total: 80_000,
        state: 'pending_payment',
      });
      world.tables.accounts_receivable.push({
        id: 6,
        balance: 80_000,
        status: 'open',
        document_number: 'F-1',
        customer: { first_name: 'Luz', last_name: null },
      });
      const { causes, proposals } = await overview();
      expect(proposals).toEqual([]);
      expect(causes).toMatchObject([
        {
          kind: 'unrecorded_payment',
          candidates: [
            { kind: 'receivable', label: 'Cartera · Luz · F-1' },
            { kind: 'order', label: 'Venta V-4 por cobrar' },
          ],
        },
      ]);
    });
  });

  describe('ayuda de la IA (T12)', () => {
    beforeEach(() => {
      world.reconciliation({ statement_balance: -3_000 });
      world.line(1, '2026-11-05', 1_000, 'debit', {
        description: 'CGO SERV 900123456',
      });
      world.line(2, '2026-11-06', 1_500, 'debit', {
        description: 'COBRO JUAN PEREZ',
      });
      world.line(3, '2026-11-06', 500, 'debit', {
        description: 'PAGO A PEDRO',
      });
      world.ai_answer = {
        causes: [
          { id: 1, cause: 'bank_fee', confidence: 0.9 },
          { id: 2, cause: 'gmf', confidence: 0.4 },
        ],
      };
    });

    it('solo la usa si la piden, sin valores, números ni pagos a personas', async () => {
      expect(await overview()).toMatchObject({
        ai: 'available',
        can_ask_ai: 2,
      });
      expect(world.ai_calls).toEqual([]);
      expect(await world.adjustments.explain(1)).toEqual({
        asked: 2,
        recognized: 1,
      });
      const sent = JSON.stringify(world.ai_calls[0].messages);
      expect(sent).toContain('cobro [oculto] [oculto]');
      for (const hidden of [
        '900123456',
        'pedro',
        'juan',
        'perez',
        '1000',
        '1500',
      ]) {
        expect(sent.toLowerCase()).not.toContain(hidden);
      }
    });

    it('una cédula, un NIT o un valor con puntos no salen de Vendix', async () => {
      world.tables.bank_transactions[0].description = 'DEBITO CC 1.032.456.789';
      world.tables.bank_transactions[1].description = 'CARGO NIT 900.123.456-7';
      world.tables.bank_transactions[2].description = 'CARGO VALOR 1.250.000';
      await world.adjustments.explain(1);
      const [{ content }] = world.ai_calls[0].messages;
      const { movements } = JSON.parse(content);
      expect(movements).toHaveLength(3);
      for (const { description } of movements) {
        expect(description).not.toMatch(/\d/);
      }
    });

    it('lo dudoso queda como «No sé», no se cobra otra vez y nada se contabiliza', async () => {
      await world.adjustments.explain(1);
      await world.adjustments.explain(1);
      expect(world.ai_calls).toHaveLength(1);
      const { proposals, causes } = await overview();
      expect(proposals).toMatchObject([
        {
          key: 'bank_fee:debit:2026-11:ai',
          source: 'ai',
          bank_transaction_ids: [1],
        },
      ]);
      expect(
        causes.find((cause) => cause.bank_transaction_id === 2)?.kind,
      ).toBe('unknown');
      expect(entries()).toEqual([]);
    });

    it('apagada o sin saldo, no se llama', async () => {
      world.ai_quota = false;
      expect((await overview()).ai).toBe('no_quota');
      world.ai_active = false;
      expect((await overview()).ai).toBe('off');
      await expect(world.adjustments.explain(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_AI_UNAVAILABLE),
      );
      expect(world.ai_calls).toEqual([]);
    });
  });

  describe('cierre con nota (P10)', () => {
    beforeEach(() => {
      world.reconciliation({ statement_balance: 107_000 });
      world.line(1, '2026-11-05', 100_000);
      world.line(2, '2026-11-20', 7_000, 'credit', { description: 'ABC' });
      world.entry(1, '2026-11-05', 100_000);
      world.entry(2, '2026-11-30', 30_000, { description: 'Venta del 30' });
    });
    const close = () =>
      world.reconciliations.complete(1, { note: 'Falta el soporte' });

    it('sin nota, o con una en blanco, sigue sin cerrar', async () => {
      await world.matching.autoMatch(1);
      for (const note of [undefined, '   ']) {
        await expect(
          world.reconciliations.complete(1, { note }),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_PENDING_ITEMS),
        );
      }
      expect(world.tables.bank_reconciliation_closings).toEqual([]);
    });

    it('con nota guarda quién, cuándo, la diferencia real y qué faltó', async () => {
      await world.matching.autoMatch(1);
      await close();
      const detail = await findOne();
      expect(detail).toMatchObject({
        status: 'completed',
        difference: -23_000,
        unidentified: 0,
        closings: [
          {
            closed_by: 'Ana Pérez',
            note: 'Falta el soporte',
            reopened_at: null,
          },
        ],
        closing_pending: {
          bank: [{ description: 'ABC', amount: 7_000 }],
          records: [{ label: 'AE-2', amount: 30_000 }],
        },
      });
      expect(detail).not.toHaveProperty('pending_items');
      expect(detail).not.toHaveProperty('undone_matches');
      expect(detail.closings[0]).not.toHaveProperty('report');
      // Solo lo cruzado queda conciliado.
      expect(
        world.tables.bank_transactions.map((line) => line.is_reconciled),
      ).toEqual([true, false]);
    });

    it('un cruce que dejó de valer se deshace antes, aunque haya nota', async () => {
      await world.matching.autoMatch(1);
      entries()[0].status = 'voided';
      await expect(close()).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_INVALID_MATCHES),
      );
    });

    it('NIT 1: el asiento del 30 que el banco registra en diciembre se cruza allá solo', async () => {
      await world.matching.autoMatch(1);
      await close();
      world.reconciliation({
        ...december,
        opening_balance: 107_000,
        statement_balance: 137_000,
      });
      world.line(3, '2026-12-02', 30_000);
      const before = await findOne(2);
      expect(before.supports).toMatchObject([
        { id: 2, carried: true, required: true, selectable: true },
      ]);
      expect(before.bank_transactions).toMatchObject([
        { id: 2, carried: true },
        { id: 3 },
      ]);
      expect(before).toMatchObject({ statement_gap: 0, unidentified: 0 });

      await world.matching.autoMatch(2);
      // El movimiento de noviembre también se resuelve en diciembre.
      await world.adjustments.createManual(2, {
        bank_transaction_ids: [2],
        account_id: FEES,
      });
      expect(entries()[2].entry_date).toEqual(day('2026-12-01'));
      expect(await findOne(2)).toMatchObject({
        can_complete: true,
        books: { difference: 0 },
        reconciled_balance: 137_000,
      });
      await world.reconciliations.complete(2);
      expect(
        world.tables.bank_transactions.every((line) => line.is_reconciled),
      ).toBe(true);
    });

    it('lo que sigue sin resolverse pasa otra vez al mes siguiente', async () => {
      await world.matching.autoMatch(1);
      await close();
      world.reconciliation({
        ...december,
        opening_balance: 107_000,
        statement_balance: 107_000,
      });
      await world.reconciliations.complete(2, { note: 'Sigue' });
      world.reconciliation({
        id: 3,
        period_start: day('2027-01-01'),
        period_end: day('2027-01-31'),
        opening_balance: 107_000,
        statement_balance: 107_000,
      });
      expect(await findOne(3)).toMatchObject({
        supports: [{ id: 2, carried: true }],
        bank_transactions: [{ id: 2, carried: true }],
      });
    });

    it('si el pendiente se anula, él y su reversión se compensan', async () => {
      await world.matching.autoMatch(1);
      await close();
      world.reconciliation({
        ...december,
        opening_balance: 107_000,
        statement_balance: 107_000,
      });
      entries()[1].status = 'voided';
      world.entry(8, '2026-12-05', -30_000, {
        source_type: 'reversal',
        source_id: 2,
      });
      expect((await findOne(2)).supports).toEqual([]);
    });

    it('sin contabilidad, la venta pendiente de este banco también pasa', async () => {
      world.accounting = false;
      world.payment(5, '2026-11-10T15:00:00.000Z', 4_000);
      await close();
      world.reconciliation({
        ...december,
        opening_balance: 107_000,
        statement_balance: 107_000,
      });
      expect((await findOne(2)).supports).toMatchObject([
        { kind: 'payment', id: 5, carried: true, required: true },
      ]);
    });
  });

  describe('MINOR 1 · asiento de saldos iniciales', () => {
    const setup = (description: string, amount = 500_000) => {
      world.reconciliation({
        opening_balance: 500_000,
        statement_balance: 600_000,
      });
      world.line(1, '2026-11-10', 100_000);
      world.entry(1, '2026-11-01', amount, {
        description,
        source_type: null,
      });
      world.entry(2, '2026-11-10', 100_000);
    };

    it('cargado dentro del periodo no impide cerrar el primer mes', async () => {
      setup('Carga', 500_000);
      await world.matching.autoMatch(1);
      expect(await findOne()).toMatchObject({
        can_complete: true,
        unidentified: 0,
        supports: [{ id: 1, opening: true, required: false }],
      });
      await world.reconciliations.complete(1);
      expect(world.tables.bank_reconciliations[0]).not.toHaveProperty(
        'pending_items',
      );
    });

    it('lo reconoce por la descripción aunque el valor no sea igual', async () => {
      setup('Saldos iniciales', 499_000);
      expect((await findOne()).supports[0]).toMatchObject({ opening: true });
    });

    it('si la cuenta ya tenía movimientos, es un asiento como cualquier otro', async () => {
      setup('Saldos iniciales');
      world.entry(9, '2026-10-01', 1_000);
      expect(
        (await findOne()).supports.find((item: any) => item.id === 1),
      ).toMatchObject({ required: true });
    });
  });

  describe('reapertura (P11)', () => {
    beforeEach(async () => {
      world.reconciliation({ statement_balance: 100_000 });
      world.line(1, '2026-11-05', 100_000);
      world.entry(1, '2026-11-05', 100_000);
      await world.matching.autoMatch(1);
      await world.reconciliations.complete(1);
    });

    it('vuelve a quedar editable y conserva el cierre anterior', async () => {
      expect((await findOne()).can_reopen).toBe(true);
      await world.statement.reopen(1, 'Faltaba un movimiento');
      expect(await findOne()).toMatchObject({
        status: 'in_progress',
        can_complete: true,
        matches: [{ supported: true }],
        closings: [
          { reopen_reason: 'Faltaba un movimiento', reopened_by: 'Ana Pérez' },
        ],
      });
      expect(world.tables.bank_transactions[0].is_reconciled).toBe(false);
      await world.reconciliations.complete(1);
      expect((await findOne()).closings).toHaveLength(2);
    });

    it('la tienda puede decidir que nadie reabre', async () => {
      world.allow_reopen = false;
      expect((await findOne()).can_reopen).toBe(false);
      await expect(world.statement.reopen(1, 'motivo')).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_REOPEN_NOT_ALLOWED),
      );
    });

    it('manda la tienda dueña de la cuenta, aunque la persona esté en otra', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      world.locked_stores.add(STORE);
      as({ store_id: SISTER_STORE });
      expect((await findOne()).can_reopen).toBe(false);
      await expect(world.statement.reopen(1, 'motivo')).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_REOPEN_NOT_ALLOWED),
      );
      world.locked_stores.clear();
      world.locked_stores.add(SISTER_STORE);
      expect((await findOne()).can_reopen).toBe(true);
    });

    it('solo la última: con un mes posterior conciliado se reabre primero ese', async () => {
      world.reconciliation({
        ...december,
        status: 'completed',
        closing_basis: 'ledger',
      });
      await expect(world.statement.reopen(1, 'motivo')).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_REOPEN_NOT_ALLOWED),
      );
    });

    it('no reabre una abierta ni una del método anterior', async () => {
      world.tables.bank_reconciliations[0].closing_basis = null;
      await expect(world.statement.reopen(1, 'motivo')).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_REOPEN_NOT_ALLOWED),
      );
      world.tables.bank_reconciliations[0].status = 'in_progress';
      await expect(world.statement.reopen(1, 'motivo')).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_REOPEN_NOT_ALLOWED),
      );
    });

    it('cerrada no se elimina, no se cruza y no recibe ajustes', async () => {
      const closed = code(ErrorCodes.BANK_RECONCILIATION_ALREADY_COMPLETED);
      await expect(world.reconciliations.remove(1)).rejects.toMatchObject(
        closed,
      );
      await expect(world.matching.autoMatch(1)).rejects.toMatchObject(closed);
      await expect(
        world.adjustments.createManual(1, {
          bank_transaction_ids: [1],
          account_id: FEES,
        }),
      ).rejects.toMatchObject(closed);
    });
  });

  describe('informe en Excel (P13)', () => {
    it('trae lo cruzado, lo pendiente y los ajustes con los totales de la pantalla', async () => {
      world.reconciliation({ statement_balance: 106_600 });
      world.line(1, '2026-11-05', 100_000);
      world.line(2, '2026-11-06', 400, 'debit', { description: '4X1000' });
      world.line(3, '2026-11-07', 7_000, 'credit', { description: 'ABC' });
      world.entry(1, '2026-11-05', 100_000);
      await world.matching.autoMatch(1);
      await world.adjustments.approve(1, [await choose('gmf:debit:2026-11')]);
      await world.reconciliations.complete(1, { note: 'Falta soporte' });
      const detail = await findOne();
      // El informe es la foto del cierre: un cambio posterior no lo toca.
      world.tables.bank_accounts[0].name = 'Otro nombre';

      const { closing, timezone } = await world.statement.closing(1);
      const book = new Workbook();
      await book.xlsx.load(
        (await buildReportBuffer(
          closingWorkbook(closing.report, closing, timezone),
        )) as any,
      );
      expect(book.worksheets.map((sheet) => sheet.name)).toEqual([
        'Resumen',
        'Cruzados',
        'Pendientes',
        'Ajustes',
      ]);
      const rows = (name: string) =>
        book
          .getWorksheet(name)!
          .getSheetValues()
          .slice(1)
          .map((row) => (row as unknown[]).slice(1));
      const summary = new Map(
        rows('Resumen').map((row) => [row[0], row[1] ?? row[4]]),
      );
      expect(summary.get('Cuenta')).toContain('Bancolombia');
      expect(summary.get('Diferencia')).toBe(detail.difference);
      expect(summary.get('Nota')).toBe('Falta soporte');
      expect(summary.get('Cerró')).toBe('Ana Pérez');
      expect(rows('Cruzados').at(-1)?.[2]).toBe(99_600);
      expect(rows('Pendientes').at(-1)?.[4]).toBe(
        detail.closing_pending.bank[0].amount,
      );
      expect(rows('Ajustes')[1]).toEqual(
        expect.arrayContaining(['4×1000', -400, 'Ana Pérez']),
      );
    });

    it('explica lo cruzado con un registro posterior al periodo', async () => {
      world.reconciliation({ statement_balance: 100_000 });
      world.line(1, '2026-11-30', 100_000);
      world.entry(1, '2026-12-01', 100_000);
      await world.statement.matchGroup(1, {
        bank_transaction_ids: [1],
        supports: [{ kind: 'entry', id: 1 }],
      });
      const expected = { later_matched: 100_000, unidentified: 0 };
      expect(await findOne()).toMatchObject({
        ...expected,
        books: { difference: 100_000 },
      });
      await world.reconciliations.complete(1, { note: 'Entró en diciembre' });
      expect(await findOne()).toMatchObject(expected);
      const { closing, timezone } = await world.statement.closing(1);
      expect(
        closingWorkbook(closing.report, closing, timezone).sheets[0].rows,
      ).toContainEqual({
        label: 'Cruzado con registros posteriores al periodo',
        amount: 100_000,
      });
    });

    it('sin contabilidad no habla de libros ni de ajustes', async () => {
      world.accounting = false;
      world.reconciliation({ statement_balance: 5_000 });
      world.line(1, '2026-11-05', 5_000);
      await world.reconciliations.complete(1, { note: 'Sin venta' });
      const { closing, timezone } = await world.statement.closing(1);
      const book = closingWorkbook(closing.report, closing, timezone);
      expect(book.sheets.map((sheet) => sheet.name)).not.toContain('Ajustes');
      expect(JSON.stringify(book).toLowerCase()).not.toMatch(/libros|asiento/);
    });

    it('una abierta sin cierres no tiene informe, y quien no concilia la cuenta no lo recibe', async () => {
      world.reconciliation();
      await expect(world.statement.closing(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_REPORT_NOT_FOUND),
      );
      world.account({ id: 102, store_id: null });
      world.reconciliation({ id: 5, bank_account_id: 102 });
      as({ is_owner: false, roles: ['store_admin'] });
      await expect(world.statement.closing(5)).rejects.toMatchObject(
        code(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED),
      );
    });
  });

  describe('puntos abiertos del cruce automático', () => {
    it('la venta posterior al cierre se sugiere, pero no se cruza sola', async () => {
      world.reconciliation({ statement_balance: 100_000 });
      world.line(1, '2026-11-30', 100_000);
      world.entry(1, '2026-12-01', 100_000);
      expect(await world.matching.autoMatch(1)).toMatchObject({
        total_matched: 0,
      });
      expect((await findOne()).bank_transactions[0].suggestions).toMatchObject([
        { supports: [{ kind: 'entry', id: 1 }] },
      ]);
    });

    it('la misma descripción sin banco asignado queda como probable', async () => {
      world.accounting = false;
      world.reconciliation({ statement_balance: 9_000 });
      world.line(1, '2026-11-10', 9_000, 'credit', {
        description: 'Transferencia',
      });
      world.payment(1, '2026-11-10T15:00:00.000Z', 9_000, {
        bank_account_id: null,
      });
      await world.matching.autoMatch(1);
      expect((await findOne()).matches).toMatchObject([
        { probable: true, confidence_score: 0.75 },
      ]);
    });

    it('un asiento que sale por dos caminos aparece una sola vez', async () => {
      world.reconciliation({
        id: 9,
        period_start: day('2026-10-30'),
        period_end: day('2026-10-31'),
        status: 'completed',
        closing_basis: 'ledger',
        completed_at: new Date('2026-11-01T00:00:00.000Z'),
      });
      world.reconciliation();
      world.entry(1, '2026-10-28', 5_000, {
        posted_at: new Date('2026-11-05T00:00:00.000Z'),
      });
      expect((await findOne()).supports).toHaveLength(1);
    });

    it('en la cuenta compartida, la línea propia no muestra el registro de otra tienda', async () => {
      world.accounting = false;
      world.account({ id: 102, store_id: null });
      world.reconciliation({ id: 5, bank_account_id: 102 });
      world.line(1, '2026-11-10', 9_000, 'credit', { bank_account_id: 102 });
      world.payment(77, '2026-11-10T15:00:00.000Z', 9_000, {
        bank_account_id: 102,
        orders: {
          order_number: 'SECRETA',
          store_id: SISTER_STORE,
          stores: { organization_id: ORGANIZATION },
        },
      });
      await world.matching.autoMatch(5);
      expect((await findOne(5)).matches[0].support.label).toContain('SECRETA');

      as({ is_owner: false, roles: ['store_admin'] });
      const [match] = (await findOne(5)).matches;
      expect(match).toMatchObject({ support: null, supports: [], items: [] });
      expect(JSON.stringify(match)).not.toMatch(/SECRETA|77/);
    });

    it('en la cuenta compartida, un abono con ventas de dos tiendas muestra solo la propia', async () => {
      world.accounting = false;
      world.account({ id: 102, store_id: null });
      world.reconciliation({ id: 5, bank_account_id: 102 });
      world.line(1, '2026-11-10', 15_000, 'credit', { bank_account_id: 102 });
      const sale = (
        id: number,
        amount: number,
        order_number: string,
        store_id: number,
      ) =>
        world.payment(id, '2026-11-10T15:00:00.000Z', amount, {
          bank_account_id: 102,
          orders: {
            order_number,
            store_id,
            stores: { organization_id: ORGANIZATION },
          },
        });
      sale(77, 9_000, 'SECRETA', SISTER_STORE);
      sale(78, 6_000, 'PROPIA', STORE);
      await world.matching.autoMatch(5);

      as({ is_owner: false, roles: ['store_admin'] });
      const [match] = (await findOne(5)).matches;
      expect(match.support.label).toBe('Venta PROPIA');
      expect(match.supports).toHaveLength(1);
      expect(JSON.stringify([match, match.items])).not.toMatch(/SECRETA|77/);
    });

    it('en la cuenta compartida, la lista de movimientos tampoco muestra el asiento de otra tienda', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      // Una sola cuenta bancaria por cuenta contable.
      world.tables.bank_accounts[0].chart_account_id = null;
      world.account({ id: 102, store_id: null });
      world.reconciliation({ id: 5, bank_account_id: 102 });
      world.line(1, '2026-11-10', 9_000, 'credit', { bank_account_id: 102 });
      world.line(2, '2026-11-12', 7_000, 'credit', { bank_account_id: 102 });
      world.entry(77, '2026-11-10', 9_000, {
        store_id: SISTER_STORE,
        description: 'Venta SECRETA',
      });
      world.entry(78, '2026-11-12', 7_000, { description: 'Venta PROPIA' });
      await world.matching.autoMatch(5);
      const list = async () =>
        (await world.uploads.findAll({ bank_account_id: 102 })).data.flatMap(
          (row) =>
            row.bank_reconciliation_matches.map(
              (match) => match.accounting_entry,
            ),
        );
      expect(JSON.stringify(await list())).toContain('SECRETA');

      as({ is_owner: false, roles: ['store_admin'] });
      const matches = await list();
      expect(matches).toHaveLength(2);
      expect(JSON.stringify(matches)).toContain('PROPIA');
      expect(JSON.stringify(matches)).not.toMatch(/SECRETA|77/);
    });
  });
});
