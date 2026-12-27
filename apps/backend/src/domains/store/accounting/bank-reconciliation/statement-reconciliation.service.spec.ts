import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors';
import {
  BankReconciliationWorld,
  day,
  ORGANIZATION,
  SISTER_STORE,
  STORE,
} from '../../../../testing/bank-reconciliation.fixture';

describe('Conciliación bancaria nueva (interruptor encendido)', () => {
  let world: BankReconciliationWorld;

  const as = (context: Record<string, unknown> = {}) => {
    world.store_id = (context.store_id as number) ?? STORE;
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: ORGANIZATION,
      store_id: STORE,
      user_id: 3,
      is_owner: true,
      is_super_admin: false,
      roles: ['owner'],
      ...context,
    } as any);
  };
  const cashier = { is_owner: false, roles: ['store_admin'] };
  const code = (error: { code: string }) => ({ errorCode: error.code });
  const findOne = (id = 1): Promise<any> => world.reconciliations.findOne(id);

  beforeEach(() => {
    world = new BankReconciliationWorld();
    as();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('interruptor y base de comparación', () => {
    const stored = (row: unknown) => {
      world.prisma.store_settings.findFirst = async () => row;
      return world.access.isEnabled();
    };

    it('encendida en la tienda nueva, sin ajustes o sin la clave (QUI-1438)', async () => {
      expect(await stored(null)).toBe(true);
      expect(await stored({ settings: null })).toBe(true);
      expect(await stored({ settings: {} })).toBe(true);
      expect(
        await stored({
          settings: { bank_reconciliation: { allow_reopen: false } },
        }),
      ).toBe(true);
      expect(
        await stored({ settings: { bank_reconciliation: { enabled: true } } }),
      ).toBe(true);
    });

    it('la tienda que la apagó sigue apagada', async () => {
      expect(
        await stored({ settings: { bank_reconciliation: { enabled: false } } }),
      ).toBe(false);
    });

    it('si no se puede leer el ajuste avisa, no elige un flujo', async () => {
      world.prisma.store_settings.findFirst = async () => {
        throw new Error('db');
      };
      const unreadable = code(
        ErrorCodes.BANK_RECONCILIATION_SETTINGS_UNREADABLE,
      );
      await expect(world.access.isEnabled()).rejects.toMatchObject(unreadable);
      await expect(world.statement.capabilities()).rejects.toMatchObject(
        unreadable,
      );
      await expect(world.reconciliations.findAll({})).rejects.toMatchObject(
        unreadable,
      );
    });

    it('sin tienda en la sesión no hay interruptor que leer', async () => {
      as({ store_id: undefined });
      expect(await world.access.isEnabled()).toBe(false);
    });

    it('con contabilidad compara con libros; sin ella, con ventas y gastos', async () => {
      expect(await world.statement.capabilities()).toEqual({
        enabled: true,
        basis: 'ledger',
        allow_reopen: true,
      });
      world.accounting = false;
      expect(await world.statement.capabilities()).toEqual({
        enabled: true,
        basis: 'sales',
        allow_reopen: true,
      });
      world.enabled = false;
      expect(await world.statement.capabilities()).toEqual({
        enabled: false,
        basis: null,
        allow_reopen: false,
      });
    });
  });

  describe('contra los libros', () => {
    it('cruza, cuadra y cierra guardando el saldo en libros', async () => {
      world.account();
      world.entry(5, '2026-10-15', 50); // saldo anterior al periodo
      world.reconciliation({ opening_balance: 50, statement_balance: 130 });
      world.line(1, '2026-11-10', 100);
      world.line(2, '2026-11-30', 20, 'debit');
      world.entry(7, '2026-11-10', 100);
      world.entry(8, '2026-11-30', -20);

      await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
        total_matched: 2,
      });
      expect(await findOne()).toMatchObject({
        basis: 'ledger',
        books: { status: 'ok', balance: 130, difference: 0 },
        difference: 0,
        can_complete: true,
        supports: [],
      });
      await world.reconciliations.complete(1);

      expect(world.tables.bank_reconciliations[0]).toMatchObject({
        status: 'completed',
        closing_basis: 'ledger',
        book_balance: 130,
        reconciled_balance: 130,
        difference: 0,
      });
      expect(
        world.tables.bank_transactions.map((row) => row.is_reconciled),
      ).toEqual([true, true]);
      expect(world.tables.accounting_entries).toHaveLength(3);
    });

    it('lo cerrado conserva su saldo aunque después cambien los libros', async () => {
      world.account();
      world.reconciliation({
        status: 'completed',
        closing_basis: 'ledger',
        statement_balance: 100,
        book_balance: 100,
      });
      world.entry(9, '2026-11-12', 40);
      expect(await findOne()).toMatchObject({
        books: { balance: 100, difference: 0 },
        previous_method: false,
        can_complete: false,
      });
    });

    it('lo cerrado se ve igual si después se activa o apaga la contabilidad', async () => {
      world.account();
      world.reconciliation({ statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100);
      await world.matching.autoMatch(1);
      await world.reconciliations.complete(1);
      world.accounting = false;
      expect(await findOne()).toMatchObject({
        basis: 'ledger',
        books: { balance: 100, difference: 0 },
        summary: { matched: 1, unmatched_bank: 0, unmatched_accounting: 0 },
      });

      world.account({ id: 200, chart_account_id: 1120 });
      world.reconciliation({
        id: 2,
        bank_account_id: 200,
        statement_balance: 40,
      });
      world.line(2, '2026-11-10', 40, 'credit', { bank_account_id: 200 });
      world.payment(1, '2026-11-10T15:00:00.000Z', 40, {
        bank_account_id: 200,
      });
      await world.matching.autoMatch(2);
      await world.reconciliations.complete(2);
      world.accounting = true;
      expect(await findOne(2)).toMatchObject({
        basis: 'sales',
        books: null,
        matches: [{ supported: true }],
        summary: { matched: 1, unmatched_bank: 0, unmatched_accounting: 0 },
      });
    });

    it('si alguien la completa mientras otro la borra, no se borra', async () => {
      world.account();
      const row = world.reconciliation();
      world.prisma.$queryRaw = async () => {
        row.status = 'completed';
        return [];
      };
      await expect(world.reconciliations.remove(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ALREADY_COMPLETED),
      );
      expect(world.tables.bank_reconciliations).toHaveLength(1);
    });

    it('cuadra todo pero el saldo no coincide: no completa', async () => {
      world.account();
      world.entry(5, '2026-10-15', 50); // en libros antes, nunca en el banco
      world.reconciliation({ statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100);
      await world.matching.autoMatch(1);
      await expect(world.reconciliations.complete(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_BALANCE_MISMATCH),
      );
    });

    describe('un asiento registrado después de cerrar su mes', () => {
      const closedNovember = async () => {
        world.account();
        world.reconciliation({ statement_balance: 100 });
        world.line(1, '2026-11-10', 100);
        world.entry(7, '2026-11-10', 100);
        await world.matching.autoMatch(1);
        await world.reconciliations.complete(1);
        world.tables.bank_reconciliations[0].completed_at = new Date(
          '2026-12-02T12:00:00.000Z',
        );
        world.tables.accounting_entries[0].posted_at = new Date(
          '2026-11-10T12:00:00.000Z',
        );
      };
      const december = (statement_balance: number) =>
        world.reconciliation({
          id: 2,
          period_start: day('2026-12-01'),
          period_end: day('2026-12-31'),
          opening_balance: 100,
          statement_balance,
        });
      const late = (overrides = {}) =>
        world.entry(9, '2026-11-20', 25, {
          posted_at: new Date('2026-12-05T12:00:00.000Z'),
          ...overrides,
        });

      it('se muestra en el mes siguiente, que es donde descuadra', async () => {
        await closedNovember();
        december(100);
        late();
        expect(await findOne(2)).toMatchObject({
          books: { balance: 125, difference: -25 },
          supports: [
            { id: 9, closed_period: true, required: false, selectable: true },
          ],
          can_complete: false,
        });
      });

      it('si el banco lo trae después, se cruza a mano y el mes cierra', async () => {
        await closedNovember();
        december(125);
        late();
        world.line(2, '2026-12-01', 25);
        await expect(world.matching.autoMatch(2)).resolves.toMatchObject({
          total_matched: 0,
        });
        await world.matching.manualMatch(2, {
          bank_transaction_id: 2,
          accounting_entry_id: 9,
        });
        await expect(world.reconciliations.complete(2)).resolves.toMatchObject({
          status: 'completed',
        });
      });

      it('anulado y reversado se compensa; lo que ya estaba al cerrar no sale', async () => {
        await closedNovember();
        december(100);
        late({ status: 'voided' });
        world.entry(10, '2026-12-06', -25, {
          source_type: 'reversal',
          source_id: 9,
          posted_at: new Date('2026-12-06T12:00:00.000Z'),
        });
        world.entry(3, '2026-10-05', 40, {
          posted_at: new Date('2026-10-05T12:00:00.000Z'),
        });
        expect((await findOne(2)).supports).toEqual([]);
      });
    });

    it('un movimiento de $0 no impide completar', async () => {
      world.account();
      world.reconciliation();
      world.line(1, '2026-11-10', 0);
      expect(await findOne()).toMatchObject({
        summary: { unmatched_bank: 0 },
        can_complete: true,
      });
      await expect(world.reconciliations.complete(1)).resolves.toMatchObject({
        status: 'completed',
      });
    });

    it('lo que entra después de cerrar no aparece como pendiente en lo cerrado', async () => {
      world.account();
      world.reconciliation({ statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100);
      await world.matching.autoMatch(1);
      await world.reconciliations.complete(1);
      world.line(2, '2026-11-15', 30);
      world.entry(8, '2026-11-15', 30);
      expect(await findOne()).toMatchObject({
        bank_transactions: [{ id: 1, is_matched: true }],
        supports: [],
        summary: { matched: 1, unmatched_bank: 0, unmatched_accounting: 0 },
      });
    });

    it('un asiento anulado con su reversión no queda pendiente ni cambia el saldo', async () => {
      world.account();
      world.reconciliation();
      world.entry(7, '2026-11-10', 100, { status: 'voided' });
      world.entry(8, '2026-11-12', -100, {
        source_type: 'reversal',
        source_id: 7,
      });
      expect(await findOne()).toMatchObject({
        supports: [],
        books: { balance: 0 },
        can_complete: true,
      });
    });

    describe('anular una anulación', () => {
      const chain = (length: number, dates: string[]) => {
        for (let i = 0; i < length; i++) {
          world.entry(7 + i, dates[i], i % 2 === 0 ? 100 : -100, {
            status: i === length - 1 ? 'posted' : 'voided',
            ...(i > 0 && { source_type: 'reversal', source_id: 6 + i }),
          });
        }
      };
      const NOVEMBER = ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'];

      it('el asiento vuelve a valer: se muestra, se cruza y el mes cierra', async () => {
        world.account();
        world.reconciliation({ statement_balance: 100 });
        world.line(1, '2026-11-10', 100);
        chain(3, NOVEMBER);
        expect(await findOne()).toMatchObject({
          books: { balance: 100 },
          supports: [
            {
              id: 9,
              amount: 100,
              type: 'credit',
              description: 'Asiento 7',
              selectable: true,
              required: true,
            },
          ],
        });
        await world.matching.manualMatch(1, {
          bank_transaction_id: 1,
          accounting_entry_id: 9,
        });
        await expect(world.reconciliations.complete(1)).resolves.toMatchObject({
          status: 'completed',
        });
      });

      it('sin cruzarlo, el mes no cierra', async () => {
        world.account();
        world.reconciliation({ statement_balance: 100 });
        chain(3, NOVEMBER);
        expect(await findOne()).toMatchObject({ can_complete: false });
      });

      it('si se vuelve a anular, todo se compensa', async () => {
        world.account();
        world.reconciliation();
        chain(4, NOVEMBER);
        expect(await findOne()).toMatchObject({
          supports: [],
          books: { balance: 0 },
          can_complete: true,
        });
      });

      it('un asiento de otro mes, anulado y restituido en este, no deja pendientes', async () => {
        world.account();
        world.reconciliation({ opening_balance: 100, statement_balance: 100 });
        chain(3, ['2026-10-10', '2026-11-11', '2026-11-12']);
        expect(await findOne()).toMatchObject({
          supports: [],
          books: { balance: 100 },
          can_complete: true,
        });
      });
    });

    it('anulado aquí y reversado el mes siguiente: explica la diferencia y no se puede cruzar', async () => {
      world.account();
      world.reconciliation();
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100, { status: 'voided' });
      world.entry(8, '2026-12-01', -100, {
        source_type: 'reversal',
        source_id: 7,
      });
      expect(await findOne()).toMatchObject({
        supports: [{ id: 7, selectable: false, required: true }],
        books: { balance: 100 },
      });
      await expect(
        world.matching.manualMatch(1, {
          bank_transaction_id: 1,
          accounting_entry_id: 7,
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
      );
    });

    it('si anulan el asiento de un cruce, la línea vuelve a quedar pendiente', async () => {
      world.account();
      world.reconciliation({ statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      const entry = world.entry(7, '2026-11-10', 100);
      await world.matching.autoMatch(1);
      entry.status = 'voided';
      expect(await findOne()).toMatchObject({
        summary: { matched: 0, unmatched_bank: 1 },
        matches: [{ supported: false }],
        can_complete: false,
      });
    });

    it('dos bancos con la misma cuenta contable: lo dice y no cruza', async () => {
      world.account();
      world.account({ id: 101 });
      world.reconciliation();
      expect(await findOne()).toMatchObject({
        books: { status: 'shared_ledger_account', balance: null },
      });
      await expect(world.matching.autoMatch(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_LEDGER_ACCOUNT_SHARED),
      );
    });

    it('un asiento no soporta dos líneas, ni en otra conciliación', async () => {
      world.account();
      world.reconciliation();
      world.reconciliation({ id: 2 });
      world.line(1, '2026-11-10', 100);
      world.line(2, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100);
      await world.matching.manualMatch(1, {
        bank_transaction_id: 1,
        accounting_entry_id: 7,
      });
      await expect(
        world.matching.manualMatch(2, {
          bank_transaction_id: 2,
          accounting_entry_id: 7,
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
      );
    });

    describe('un traslado entre dos bancos propios', () => {
      beforeEach(() => {
        world.account();
        world.account({ id: 200, name: 'Davivienda', chart_account_id: 1120 });
        world.reconciliation({ statement_balance: -100 });
        world.reconciliation({
          id: 2,
          bank_account_id: 200,
          statement_balance: 100,
        });
        world.line(1, '2026-11-10', 100, 'debit');
        world.line(2, '2026-11-10', 100, 'credit', { bank_account_id: 200 });
        const line = (account_id: number, debit: number, credit: number) => ({
          account_id,
          debit_amount: debit,
          credit_amount: credit,
        });
        world.entry(7, '2026-11-10', 0, {
          accounting_entry_lines: [line(1120, 100, 0), line(1110, 0, 100)],
        });
      });

      it.each([
        ['abierto', false],
        ['completado', true],
      ])('un solo asiento soporta la línea de cada uno: el primero %s', async (_, close) => {
        await world.matching.autoMatch(1);
        if (close) await world.reconciliations.complete(1);

        expect(await findOne(2)).toMatchObject({
          supports: [{ id: 7, amount: 100, type: 'credit', selectable: true }],
        });
        await expect(world.matching.autoMatch(2)).resolves.toMatchObject({
          total_matched: 1,
        });
        await expect(world.reconciliations.complete(2)).resolves.toMatchObject({
          status: 'completed',
          book_balance: 100,
          difference: 0,
        });
      });

      it('se puede cruzar a mano en el segundo banco', async () => {
        await world.matching.autoMatch(1);
        await expect(
          world.matching.manualMatch(2, {
            bank_transaction_id: 2,
            accounting_entry_id: 7,
          }),
        ).resolves.toMatchObject({ accounting_entry_id: 7 });
      });

      it('en el mismo banco sigue sirviendo una sola vez', async () => {
        world.reconciliation({ id: 3, bank_account_id: 200 });
        world.line(3, '2026-11-10', 100, 'credit', { bank_account_id: 200 });
        await world.matching.manualMatch(2, {
          bank_transaction_id: 2,
          accounting_entry_id: 7,
        });
        await expect(
          world.matching.manualMatch(3, {
            bank_transaction_id: 3,
            accounting_entry_id: 7,
          }),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
        );
      });
    });

    it('lo que explicó un banco ya cerrado no se reutiliza en el que heredó su cuenta contable', async () => {
      world.account({ id: 200, status: 'closed' });
      world.account();
      world.reconciliation({ id: 2, bank_account_id: 200, status: 'completed' });
      world.reconciliation();
      world.entry(7, '2026-11-10', 100);
      world.tables.bank_reconciliation_matches.push({
        id: 1,
        reconciliation_id: 2,
        bank_transaction_id: 9,
        accounting_entry_id: 7,
      });
      expect((await findOne()).supports).toEqual([]);
    });

    it('las cifras del extracto no cuadran entre sí: avisa y no guarda una diferencia falsa', async () => {
      world.account();
      world.entry(5, '2026-10-15', 50);
      world.reconciliation({ statement_balance: 150 }); // saldo inicial en 0
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100);
      await world.matching.autoMatch(1);
      expect(await findOne()).toMatchObject({
        statement_gap: 50,
        books: { difference: 0 },
        can_complete: true,
      });
      await expect(world.reconciliations.complete(1)).resolves.toMatchObject({
        difference: 0,
        reconciled_balance: 150,
        book_balance: 150,
      });
      expect(await findOne()).toMatchObject({
        statement_gap: null,
        summary: { difference: 0 },
      });
    });

    it('la reversión de un asiento de otro mes se muestra y no se puede cruzar', async () => {
      world.account();
      world.reconciliation({ opening_balance: 100, statement_balance: 100 });
      world.line(1, '2026-11-12', 100, 'debit');
      world.entry(7, '2026-10-10', 100, { status: 'voided' });
      world.entry(8, '2026-11-12', -100, {
        source_type: 'reversal',
        source_id: 7,
      });
      expect(await findOne()).toMatchObject({
        books: { balance: 0, difference: 100 },
        supports: [
          {
            id: 8,
            type: 'debit',
            selectable: false,
            required: false,
            blocked_by: 'other_period_reversal',
          },
        ],
      });
      await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
        total_matched: 0,
      });
      await expect(
        world.matching.manualMatch(1, {
          bank_transaction_id: 1,
          accounting_entry_id: 8,
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
      );
    });

    it('anular algo que nunca pasó por el banco no impide completar', async () => {
      world.account();
      world.reconciliation();
      world.entry(7, '2026-10-10', 100, { status: 'voided' });
      world.entry(8, '2026-11-12', -100, {
        source_type: 'reversal',
        source_id: 7,
      });
      expect(await findOne()).toMatchObject({
        books: { difference: 0 },
        can_complete: true,
      });
    });

    it('deshacer un cruce lo deja pendiente y recalcula', async () => {
      world.account();
      world.reconciliation({ statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100);
      await world.matching.autoMatch(1);
      expect(world.tables.bank_reconciliations[0].difference).toBe(0);
      await world.matching.unmatch(1, 1);
      expect(world.tables.bank_reconciliations[0].difference).toBe(100);
    });

    it.each([
      ['cruzar solo', () => world.matching.autoMatch(1)],
      ['deshacer', () => world.matching.unmatch(1, 1)],
      ['completar', () => world.reconciliations.complete(1)],
    ])('una conciliación completada no se toca: %s', async (_, action) => {
      world.account();
      world.reconciliation({ status: 'completed' });
      await expect(action()).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ALREADY_COMPLETED),
      );
    });

    it('las completadas de antes se marcan «método anterior» sin reabrirse', async () => {
      world.account();
      world.reconciliation({ status: 'completed' });
      expect(await world.reconciliations.findAll({})).toMatchObject([
        { previous_method: true, status: 'completed' },
      ]);
    });
  });

  describe('crear', () => {
    const dto = {
      bank_account_id: 100,
      period_start: '2026-12-01',
      period_end: '2026-12-31',
      statement_balance: 900,
    };

    it('arranca en el saldo del último mes conciliado', async () => {
      world.account({ opening_balance: 10 });
      await expect(world.reconciliations.create(dto)).resolves.toMatchObject({
        opening_balance: 10,
      });
      world.tables.bank_reconciliations = [];
      world.reconciliation({ status: 'completed', statement_balance: 700 });
      await expect(world.reconciliations.create(dto)).resolves.toMatchObject({
        opening_balance: 700,
        difference: 200,
      });
    });

    it('no abre dos conciliaciones de la cuenta sobre los mismos días', async () => {
      world.account();
      world.account({ id: 200 });
      await world.reconciliations.create(dto);
      await expect(
        world.reconciliations.create({ ...dto, period_start: '2026-12-31' }),
      ).rejects.toMatchObject(code(ErrorCodes.BANK_RECONCILIATION_PERIOD_OPEN));
      // Otro mes, otro banco o un mes ya cerrado: sí.
      await world.reconciliations.create({
        ...dto,
        period_start: '2026-11-01',
        period_end: '2026-11-30',
      });
      await world.reconciliations.create({ ...dto, bank_account_id: 200 });
      world.tables.bank_reconciliations[0].status = 'completed';
      await world.reconciliations.create(dto);
      expect(world.tables.bank_reconciliations).toHaveLength(4);
    });

    it.each([
      ['el mismo mes', '2026-11-01', '2026-11-30'],
      ['un día de ese mes', '2026-11-30', '2026-12-31'],
    ])(
      'un mes cerrado con el método nuevo no se repite: %s',
      async (_, period_start, period_end) => {
        world.account();
        world.reconciliation({ status: 'completed', closing_basis: 'ledger' });
        await expect(
          world.reconciliations.create({ ...dto, period_start, period_end }),
        ).rejects.toMatchObject({
          ...code(ErrorCodes.BANK_RECONCILIATION_PERIOD_CLOSED),
          message: expect.stringContaining('01/11/2026 al 30/11/2026'),
        });
        expect(world.tables.bank_reconciliations).toHaveLength(1);
        await expect(world.reconciliations.create(dto)).resolves.toBeDefined();
      },
    );

    it('rechaza un periodo al revés', async () => {
      world.account();
      await expect(
        world.reconciliations.create({ ...dto, period_end: '2026-11-01' }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_INVALID_PERIOD),
      );
    });
  });

  describe('sin contabilidad (P1): ventas y gastos', () => {
    beforeEach(() => {
      world.accounting = false;
      world.account({ chart_account_id: null });
    });

    it('cruza venta y gasto, y completa sin tocar libros', async () => {
      world.reconciliation({ statement_balance: 70 });
      world.line(1, '2026-11-10', 100);
      world.line(2, '2026-11-12', 30, 'debit');
      // 9:00 p. m. del 10 en Colombia: ya es día 11 en UTC.
      world.payment(1, '2026-11-11T02:00:00.000Z', 100);
      world.expense(1, '2026-11-12', 30);

      await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
        total_matched: 2,
        details: [{ payment_id: 1 }, { expense_id: 1 }],
      });
      expect(await findOne()).toMatchObject({ basis: 'sales', books: null });
      await expect(world.reconciliations.complete(1)).resolves.toMatchObject({
        closing_basis: 'sales',
        book_balance: null,
      });
    });

    it('un saldo inicial equivocado se corrige sin perder los cruces', async () => {
      world.reconciliation({ statement_balance: 600 });
      world.line(1, '2026-11-10', 100);
      world.payment(1, '2026-11-10T15:00:00.000Z', 100);
      await world.matching.autoMatch(1);
      await expect(world.reconciliations.complete(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_BALANCE_MISMATCH),
      );
      const balances = { opening_balance: 500, statement_balance: 600 };
      await world.reconciliations.updateBalances(1, balances);
      expect(await findOne()).toMatchObject({
        ...balances,
        difference: 0,
        statement_gap: 0,
        matches: [{ supported: true }],
        can_complete: true,
      });
      await world.reconciliations.complete(1);
      await expect(
        world.reconciliations.updateBalances(1, balances),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_ALREADY_COMPLETED),
      );
    });

    it('corregir saldos no existe con el interruptor apagado ni para quien no concilia la cuenta', async () => {
      const balances = { opening_balance: 1, statement_balance: 1 };
      world.reconciliation();
      world.enabled = false;
      await expect(
        world.reconciliations.updateBalances(1, balances),
      ).rejects.toMatchObject(code(ErrorCodes.BANK_RECONCILIATION_NOT_FOUND));
      world.enabled = true;
      world.tables.bank_accounts[0].store_id = null;
      as(cashier);
      await expect(
        world.reconciliations.updateBalances(1, balances),
      ).rejects.toMatchObject(code(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED));
    });

    it('una venta de $0 no impide completar', async () => {
      world.reconciliation();
      world.payment(1, '2026-11-10T15:00:00.000Z', 0);
      expect(await findOne()).toMatchObject({
        supports: [],
        can_complete: true,
      });
    });

    it('una venta de esta cuenta sin abono impide completar; un gasto o una venta sin cuenta, no', async () => {
      world.reconciliation();
      world.expense(1, '2026-11-12', 30);
      world.payment(2, '2026-11-10T15:00:00.000Z', 50, {
        bank_account_id: null,
      });
      expect(await findOne()).toMatchObject({ can_complete: true });
      world.payment(1, '2026-11-10T15:00:00.000Z', 100);
      await expect(world.reconciliations.complete(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_PENDING_ITEMS),
      );
    });

    it('un gasto que dice este banco cruza con seguridad y, sin su movimiento, queda pendiente', async () => {
      world.reconciliation({ statement_balance: -30 });
      world.expense(1, '2026-11-12', 30, {
        payment_source: 'bank',
        bank_account_id: 100,
      });
      expect(await findOne()).toMatchObject({
        can_complete: false,
        supports: [{ id: 1, required: true, unassigned: false }],
      });
      world.line(1, '2026-11-12', 30, 'debit');
      const { details } = await world.matching.autoMatch(1);
      expect(details).toMatchObject([{ expense_id: 1 }]);
      expect(JSON.stringify(details)).not.toContain('no dice de qué banco');
      expect(await findOne()).toMatchObject({ can_complete: true });
    });

    it('una venta cruzada en otra conciliación abierta sigue pendiente aquí', async () => {
      world.reconciliation({ statement_balance: 100 });
      world.reconciliation({ id: 2, statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      const at = '2026-11-10T15:00:00.000Z';
      world.line(2, '2026-11-10', 100);
      world.payment(1, at, 100);
      world.payment(2, at, 100);
      const pair = (id: number, payment_id: number) =>
        world.matching.manualMatch(id, { bank_transaction_id: id, payment_id });
      await pair(1, 1);
      await pair(2, 2);
      expect((await findOne()).supports).toMatchObject([
        { id: 2, selectable: false, blocked_by: 'other_reconciliation' },
      ]);
      await expect(world.reconciliations.complete(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_PENDING_ITEMS),
      );
    });

    describe('un solo depósito y dos ventas iguales en dos conciliaciones del mismo mes', () => {
      const at = '2026-11-10T15:00:00.000Z';
      const pair = (id: number) =>
        world.matching.manualMatch(id, { bank_transaction_id: 1, payment_id: 1 });
      beforeEach(() => {
        world.reconciliation({ statement_balance: 100 });
        world.reconciliation({ id: 2, statement_balance: 100 });
        world.line(1, '2026-11-10', 100);
        world.payment(1, at, 100, { bank_account_id: null });
        world.payment(2, at, 100, { bank_account_id: null });
      });

      it('la línea del banco se usa una sola vez', async () => {
        await pair(1);
        expect((await findOne(2)).bank_transactions).toMatchObject([
          { id: 1, is_matched: false, blocked_by: 'other_reconciliation' },
        ]);
        await expect(world.matching.autoMatch(2)).resolves.toMatchObject({
          total_matched: 0,
        });
        await expect(
          world.matching.manualMatch(2, {
            bank_transaction_id: 1,
            payment_id: 2,
          }),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_TRANSACTION_ALREADY_RECONCILED),
        );
        await expect(world.reconciliations.complete(2)).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_PENDING_ITEMS),
        );
        await expect(world.reconciliations.complete(1)).resolves.toMatchObject({
          status: 'completed',
        });
        expect(world.tables.bank_reconciliation_matches).toHaveLength(1);
      });

      it('al borrar la otra, la línea queda libre', async () => {
        await pair(1);
        await world.reconciliations.remove(1);
        world.tables.bank_reconciliation_matches = []; // cascada de la base
        await expect(pair(2)).resolves.toMatchObject({ payment_id: 1 });
      });

      it('si ya estaba cruzada en las dos, solo una se puede completar', async () => {
        const match = { match_type: 'manual', bank_transaction_id: 1 };
        world.tables.bank_reconciliation_matches.push(
          { ...match, id: 1, reconciliation_id: 1, payment_id: 1 },
          { ...match, id: 2, reconciliation_id: 2, payment_id: 2 },
        );
        await world.reconciliations.complete(1);
        expect(await findOne(2)).toMatchObject({
          matches: [{ supported: false }],
          summary: { matched: 0, unmatched_bank: 1 },
        });
        await expect(world.reconciliations.complete(2)).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_PENDING_ITEMS),
        );
        expect((await findOne(1)).summary.matched).toBe(1);
      });
    });

    it('un gasto pagado y devuelto después se puede cruzar y no impide completar', async () => {
      world.reconciliation({ statement_balance: -30 });
      world.line(1, '2026-11-12', 30, 'debit');
      const expense = world.expense(1, '2026-11-12', 30, { state: 'refunded' });
      await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
        total_matched: 1,
      });
      expect(await findOne()).toMatchObject({ can_complete: true });
      expense.state = 'cancelled';
      expect(await findOne()).toMatchObject({ can_complete: false });
    });

    describe('dos personas usan a la vez el mismo registro en bancos distintos', () => {
      beforeEach(() => {
        world.account({ id: 200, chart_account_id: null });
        world.reconciliation({ statement_balance: -30 });
        world.reconciliation({ id: 2, bank_account_id: 200 });
        world.line(1, '2026-11-12', 30, 'debit');
        world.expense(1, '2026-11-12', 30);
        // La otra persona termina justo mientras se espera la fila del gasto.
        world.prisma.$queryRaw = async (sql: TemplateStringsArray) => {
          if (sql.join('').includes('FROM expenses')) {
            world.tables.bank_reconciliation_matches.push({
              id: 50,
              reconciliation_id: 2,
              bank_transaction_id: 9,
              expense_id: 1,
            });
          }
          return [];
        };
      });
      const mine = () =>
        world.tables.bank_reconciliation_matches.filter(
          (row) => row.reconciliation_id === 1,
        );

      it('a mano: lo rechaza', async () => {
        await expect(
          world.matching.manualMatch(1, {
            bank_transaction_id: 1,
            expense_id: 1,
          }),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
        );
        expect(mine()).toEqual([]);
      });

      it('automático: no lo cruza', async () => {
        await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
          total_matched: 0,
        });
        expect(mine()).toEqual([]);
      });
    });

    it('no ofrece efectivo, ventas de otro banco, ni lo de la tienda hermana', async () => {
      world.reconciliation();
      const at = '2026-11-10T15:00:00.000Z';
      world.payment(1, at, 1, { bank_account_id: 555 });
      world.payment(2, at, 2, {
        bank_account_id: null,
        store_payment_method: { system_payment_method: { type: 'cash' } },
      });
      world.payment(3, at, 3, {
        orders: {
          order_number: 'V-3',
          store_id: SISTER_STORE,
          stores: { organization_id: ORGANIZATION },
        },
      });
      world.expense(4, '2026-11-10', 4, { store_id: SISTER_STORE });
      expect((await findOne()).supports).toEqual([]);
    });
  });

  describe('aislamiento y cuentas compartidas (P12)', () => {
    it('la cuenta de otra tienda no existe para esta', async () => {
      world.account({ store_id: SISTER_STORE });
      world.reconciliation();
      await expect(findOne()).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_NOT_FOUND),
      );
      expect(await world.reconciliations.findAll({})).toEqual([]);
      await expect(world.matching.autoMatch(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_NOT_FOUND),
      );
      await expect(world.reconciliations.remove(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_NOT_FOUND),
      );
    });

    it('bajo un solo NIT, a la tienda no se le ofrece el asiento de la hermana y se le avisa', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      as(cashier);
      world.account();
      world.reconciliation();
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100, { store_id: SISTER_STORE });
      expect(await findOne()).toMatchObject({
        supports: [],
        books: { balance: 0, partial: true },
      });
      await expect(
        world.matching.manualMatch(1, {
          bank_transaction_id: 1,
          accounting_entry_id: 7,
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
      );
    });

    it('quien no es responsable ve solo sus líneas, sin saldos, y no opera', async () => {
      world.account({ store_id: null });
      world.reconciliation({ statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      world.line(2, '2026-11-11', 200, 'credit', { store_id: SISTER_STORE });
      world.line(3, '2026-11-12', 300, 'credit', { store_id: null });
      as(cashier);

      const seen = await findOne();
      expect(seen.bank_transactions.map((row: any) => row.id)).toEqual([1]);
      expect(seen).toMatchObject({
        can_operate: false,
        can_complete: false,
        statement_balance: null,
        opening_balance: null,
        books: null,
        summary: { difference: null },
      });
      expect(await world.reconciliations.findAll({})).toMatchObject([
        { statement_balance: null, difference_to_explain: null },
      ]);
      for (const action of [
        () => world.matching.autoMatch(1),
        () => world.reconciliations.complete(1),
        () => world.reconciliations.remove(1),
      ]) {
        await expect(action()).rejects.toMatchObject(
          code(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED),
        );
      }
    });

    it('el dueño concilia la cuenta compartida con las ventas de todas sus tiendas', async () => {
      world.accounting = false;
      world.account({ store_id: null });
      world.reconciliation();
      const order = (store_id: number, organization_id: number) => ({
        order_number: 'V',
        store_id,
        stores: { organization_id },
      });
      const at = '2026-11-10T15:00:00.000Z';
      world.payment(1, at, 1, { orders: order(SISTER_STORE, ORGANIZATION) });
      world.payment(2, at, 2, { orders: order(99, 2) });
      expect(
        (await findOne()).supports.map((support: any) => support.id),
      ).toEqual([1]);
    });

    it('un solo NIT: el dueño ve en libros los depósitos de todas las tiendas en la cuenta compartida', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      world.account({ store_id: null });
      world.reconciliation({ statement_balance: 350 });
      world.line(1, '2026-11-10', 100);
      world.line(2, '2026-11-11', 200, 'credit', { store_id: null });
      world.line(3, '2026-11-12', 50, 'credit', { store_id: null });
      world.entry(7, '2026-11-10', 100);
      world.entry(8, '2026-11-11', 200, { store_id: SISTER_STORE });
      world.entry(9, '2026-11-12', 50, { store_id: null });
      await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
        total_matched: 3,
      });
      expect(await findOne()).toMatchObject({
        books: { balance: 350, difference: 0 },
        can_complete: true,
      });
    });

    it('la cuenta propia de otra tienda: en libros, todo lo de su cuenta contable; en ventas y gastos, lo de esa tienda', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      world.account({ store_id: SISTER_STORE });
      world.reconciliation();
      world.entry(7, '2026-11-10', 100);
      world.entry(8, '2026-11-11', 200, { store_id: SISTER_STORE });
      expect(await findOne()).toMatchObject({
        supports: [{ id: 7 }, { id: 8 }],
        books: { balance: 300 },
      });
      world.accounting = false;
      world.expense(1, '2026-11-10', 30);
      world.expense(2, '2026-11-10', 40, { store_id: SISTER_STORE });
      expect((await findOne()).supports).toMatchObject([
        { kind: 'expense', id: 2 },
      ]);
    });

    describe('un solo NIT: asiento de la organización en la cuenta de una tienda', () => {
      beforeEach(() => {
        world.fiscal_scope = 'ORGANIZATION';
        world.account();
        world.reconciliation({ statement_balance: 100 });
        world.line(1, '2026-11-10', 100);
        world.entry(7, '2026-11-10', 100, { store_id: null });
      });

      it('el responsable lo suma, lo cruza y completa', async () => {
        await world.matching.autoMatch(1);
        const seen = await findOne();
        expect(seen).toMatchObject({
          books: { balance: 100, difference: 0 },
          can_complete: true,
        });
        expect(seen.books).not.toHaveProperty('partial');
      });

      it('la tienda no lo ve, pero sabe que existe', async () => {
        as(cashier);
        expect(await findOne()).toMatchObject({
          supports: [],
          books: { balance: 0, difference: 100, partial: true },
        });
      });
    });

    it('un solo NIT: la tienda suma por la tienda de cada línea, como los reportes', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      world.account();
      world.reconciliation({ statement_balance: 60 });
      const line = (store_id: number, debit_amount: number) => ({
        account_id: 1110,
        store_id,
        debit_amount,
        credit_amount: 0,
      });
      world.entry(7, '2026-11-10', 0, {
        store_id: null,
        accounting_entry_lines: [line(STORE, 60), line(SISTER_STORE, 40)],
      });
      as(cashier);
      expect(await findOne()).toMatchObject({
        supports: [{ id: 7, amount: 60 }],
        books: { balance: 60, difference: 0, partial: true },
      });

      // Al cerrarla queda guardado que no era toda la cuenta.
      world.line(1, '2026-11-10', 60);
      await world.matching.autoMatch(1);
      await world.reconciliations.complete(1);
      as();
      expect(await findOne()).toMatchObject({
        basis: 'ledger',
        previous_method: false,
        books: { balance: 60, difference: 0, partial: true },
        matches: [{ supported: true }],
      });
    });

    it('una cuenta de organización que solo usa esta tienda la opera su equipo', async () => {
      world.account({
        store_id: null,
        available_in_all_stores: false,
        store_assignments: [{ store_id: STORE }],
      });
      world.reconciliation();
      as(cashier);
      expect(await findOne()).toMatchObject({ can_operate: true });
    });
  });

  describe('E2 · grupos, días vecinos y motivos', () => {
    const at = (date: string) => `${date}T15:00:00.000Z`;
    const payments = (...list: number[]) =>
      list.map((id) => ({ kind: 'payment' as const, id }));
    const matches = () => world.tables.bank_reconciliation_matches;
    beforeEach(() => {
      world.accounting = false;
      world.account();
    });

    describe('un abono que junta ventas', () => {
      beforeEach(() => {
        world.reconciliation({ statement_balance: 150 });
        world.line(1, '2026-11-11', 150);
        world.payment(1, at('2026-11-10'), 100);
        world.payment(2, at('2026-11-10'), 50);
      });

      it('se cruza como probable con su motivo, y el mes cierra', async () => {
        await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
          total_matched: 1,
          probable_matches: 1,
        });
        const state = await findOne();
        expect(state).toMatchObject({
          supports: [],
          can_complete: true,
          matches: [
            {
              supported: true,
              probable: true,
              match_reason: 'Suma exacta de 2 registros del 10/11',
              supports: [
                { kind: 'payment', id: 1, amount: 100 },
                { kind: 'payment', id: 2, amount: 50 },
              ],
            },
          ],
        });
        await expect(world.reconciliations.complete(1)).resolves.toMatchObject({
          status: 'completed',
        });
        // Cruzar y completar no contabilizan nada.
        expect(world.tables.accounting_entries).toEqual([]);
      });

      it('sus ventas no se usan otra vez, ni en otra conciliación', async () => {
        await world.matching.autoMatch(1);
        world.reconciliation({ id: 2 });
        world.line(2, '2026-11-10', 50);
        await expect(
          world.matching.manualMatch(2, {
            bank_transaction_id: 2,
            payment_id: 2,
          }),
        ).rejects.toMatchObject(
          code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
        );
      });

      it('si una de las ventas cambia de valor o se cancela, el cruce deja de valer', async () => {
        await world.matching.autoMatch(1);
        const [sale] = world.tables.payments;
        sale.amount = 90;
        expect((await findOne()).matches[0].supported).toBe(false);
        sale.amount = 100;
        sale.state = 'cancelled';
        expect(await findOne()).toMatchObject({
          matches: [{ supported: false }],
          can_complete: false,
        });
      });

      it('deshacerlo libera todas las ventas y el automático no lo repite', async () => {
        await world.matching.autoMatch(1);
        await world.matching.unmatch(1, matches()[0].id);
        const state = await findOne();
        expect(state.supports.map((item: any) => item.id)).toEqual([1, 2]);
        // Sigue como sugerencia para quien quiera volver a cruzarlo.
        expect(state.bank_transactions[0].suggestions).toMatchObject([
          { line_ids: [1], supports: payments(1, 2) },
        ]);
        await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
          total_matched: 0,
        });
        await world.matching.groupMatch(1, {
          bank_transaction_ids: [1],
          supports: payments(1, 2),
        });
        expect((await findOne()).can_complete).toBe(true);
      });
    });

    it('a mano: ventas menos un gasto dan exactamente el abono', async () => {
      world.reconciliation({ statement_balance: 144.44 });
      world.line(1, '2026-11-11', 144.44);
      world.payment(1, at('2026-11-10'), 150);
      world.expense(1, '2026-11-10', 5.56);
      const supports = [
        ...payments(1),
        { kind: 'expense' as const, id: 1 },
      ];
      await expect(
        world.matching.groupMatch(1, {
          bank_transaction_ids: [1],
          supports: payments(1),
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_AMOUNT_MISMATCH),
      );
      await world.matching.groupMatch(1, { bank_transaction_ids: [1], supports });
      expect(await findOne()).toMatchObject({
        can_complete: true,
        matches: [{ probable: false, match_type: 'manual' }],
      });
    });

    describe('una venta pagada en dos partes', () => {
      beforeEach(async () => {
        world.reconciliation({ statement_balance: 100 });
        world.line(1, '2026-11-10', 70);
        world.line(2, '2026-11-11', 30);
        world.payment(1, at('2026-11-10'), 100);
        await world.matching.groupMatch(1, {
          bank_transaction_ids: [1, 2],
          supports: payments(1),
        });
      });

      it('los dos movimientos comparten la venta y el mes cierra', async () => {
        const state = await findOne();
        expect(state).toMatchObject({
          summary: { matched: 2, unmatched_bank: 0, unmatched_accounting: 0 },
          can_complete: true,
        });
        expect(state.matches.map((match: any) => match.group_key)).toEqual([
          'payment:1',
          'payment:1',
        ]);
      });

      it('deshacer uno deshace los dos', async () => {
        await world.matching.unmatch(1, matches()[0].id);
        expect(matches()).toEqual([]);
        expect((await findOne()).summary.unmatched_bank).toBe(2);
      });

      it('si queda suelta una parte, deja de valer', async () => {
        world.tables.bank_reconciliation_matches = matches().slice(0, 1);
        expect((await findOne()).matches[0].supported).toBe(false);
      });
    });

    it('varios con varios, sin nada o con uno ajeno se rechaza', async () => {
      world.reconciliation();
      world.line(1, '2026-11-10', 10);
      world.line(2, '2026-11-10', 10);
      world.payment(1, at('2026-11-10'), 10);
      world.payment(2, at('2026-11-10'), 10);
      const group = (bank_transaction_ids: number[], ...list: number[]) =>
        world.matching.groupMatch(1, {
          bank_transaction_ids,
          supports: payments(...list),
        });
      const invalid = code(ErrorCodes.BANK_RECONCILIATION_GROUP_INVALID);
      await expect(group([1, 2], 1, 2)).rejects.toMatchObject(invalid);
      await expect(group([], 1)).rejects.toMatchObject(invalid);
      await expect(group([1])).rejects.toMatchObject(invalid);
      await expect(group([1], 99)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
      );
      await expect(group([99], 1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_TRANSACTION_NOT_FOUND),
      );
      expect(matches()).toEqual([]);
    });

    it('un registro usado dos veces sin ser un grupo no vale', async () => {
      world.reconciliation({ statement_balance: 200 });
      world.line(1, '2026-11-10', 100);
      world.line(2, '2026-11-10', 100);
      world.payment(1, at('2026-11-10'), 100);
      for (const id of [1, 2]) {
        matches().push({
          id,
          reconciliation_id: 1,
          bank_transaction_id: id,
          match_type: 'manual',
          payment_id: 1,
        });
      }
      expect(await findOne()).toMatchObject({
        summary: { matched: 0 },
        can_complete: false,
      });
    });

    describe('días vecinos', () => {
      const november = () => world.reconciliation({ statement_balance: 55 });

      it('la venta del 31 que el banco abona el 1 se cruza como probable', async () => {
        november();
        world.line(1, '2026-11-01', 55);
        world.payment(1, at('2026-10-31'), 55);
        expect((await findOne()).supports).toMatchObject([
          { id: 1, neighbor: true, required: false },
        ]);
        await world.matching.autoMatch(1);
        expect(await findOne()).toMatchObject({
          can_complete: true,
          matches: [
            { probable: true, match_reason: 'Mismo valor, 1 día de diferencia' },
          ],
        });
      });

      it('con libros también, y el saldo sigue cuadrando', async () => {
        world.accounting = true;
        november();
        world.line(1, '2026-11-01', 55);
        world.entry(1, '2026-10-31', 55);
        await world.matching.autoMatch(1);
        expect(await findOne()).toMatchObject({
          books: { balance: 55, difference: 0 },
          can_complete: true,
        });
      });

      it('no le quita la venta al movimiento de su propio mes', async () => {
        november();
        world.line(1, '2026-11-01', 55);
        world.line(2, '2026-10-31', 55);
        world.payment(1, at('2026-10-31'), 55);
        await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
          total_matched: 0,
        });
        const { bank_transactions } = await findOne();
        expect(bank_transactions).toMatchObject([
          { id: 1, suggestions: [{ supports: payments(1) }] },
        ]);
      });

      it('no impide completar, y a seis días ya no se ofrece', async () => {
        world.reconciliation();
        world.payment(1, at('2026-10-29'), 9);
        world.payment(2, at('2026-10-25'), 8);
        world.payment(3, at('2026-12-02'), 7);
        world.payment(4, at('2026-12-06'), 6);
        const state = await findOne();
        expect(state.supports.map((item: any) => item.id)).toEqual([1, 3]);
        expect(state.can_complete).toBe(true);
      });

      it('la venta sin cruzar de un mes ya cerrado la decide una persona', async () => {
        november();
        world.reconciliation({
          id: 2,
          period_start: day('2026-10-01'),
          period_end: day('2026-10-31'),
          status: 'completed',
          closing_basis: 'sales',
        });
        world.line(1, '2026-11-01', 55);
        world.payment(1, at('2026-10-31'), 55, { bank_account_id: null });
        await expect(world.matching.autoMatch(1)).resolves.toMatchObject({
          total_matched: 0,
        });
        expect((await findOne()).bank_transactions[0].suggestions).toHaveLength(
          1,
        );
      });
    });

    describe('aislamiento', () => {
      const sister = {
        orders: {
          order_number: 'V-9',
          store_id: SISTER_STORE,
          stores: { organization_id: ORGANIZATION },
        },
      };
      beforeEach(() => {
        world.tables.bank_accounts[0].store_id = null;
        world.reconciliation({ statement_balance: 150 });
        world.line(1, '2026-11-11', 150, 'credit', { store_id: null });
        world.payment(1, at('2026-11-10'), 100);
        world.payment(2, at('2026-11-10'), 50, sister);
        as({ roles: ['owner'] });
      });

      it('un abono de varias tiendas no se le muestra a una sola', async () => {
        await world.matching.groupMatch(1, {
          bank_transaction_ids: [1],
          supports: payments(1, 2),
        });
        as(cashier);
        const seen = await findOne();
        expect(seen).toMatchObject({ bank_transactions: [], matches: [] });
        expect(JSON.stringify(seen)).not.toContain('V-9');
      });

      it('quien no concilia la cuenta no puede cruzar grupos', async () => {
        as(cashier);
        await expect(
          world.matching.groupMatch(1, {
            bank_transaction_ids: [1],
            supports: payments(1),
          }),
        ).rejects.toMatchObject(code(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED));
      });

      it('en la cuenta propia no se ofrece la venta de la tienda hermana', async () => {
        world.tables.bank_accounts[0].store_id = STORE;
        const { supports } = await findOne();
        expect(supports.map((item: any) => item.id)).toEqual([1]);
      });
    });
  });

  it('una línea ya conciliada en otro periodo no vuelve a aparecer', async () => {
    world.account();
    world.reconciliation();
    world.line(1, '2026-11-10', 100, 'credit', { is_reconciled: true });
    expect((await findOne()).bank_transactions).toEqual([]);
  });
});
