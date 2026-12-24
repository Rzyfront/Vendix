import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors';
import {
  BankReconciliationWorld,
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
    it('apagado sin clave, con otro valor, sin tienda o si no se puede leer', async () => {
      const read = (settings: unknown) => {
        world.prisma.store_settings.findFirst = async () => ({ settings });
        return world.access.isEnabled();
      };
      expect(await read(null)).toBe(false);
      expect(await read({})).toBe(false);
      expect(await read({ bank_reconciliation: { enabled: 'true' } })).toBe(
        false,
      );
      expect(await read({ bank_reconciliation: { enabled: true } })).toBe(true);
      world.prisma.store_settings.findFirst = async () => {
        throw new Error('db');
      };
      expect(await world.access.isEnabled()).toBe(false);
      as({ store_id: undefined });
      expect(await world.access.isEnabled()).toBe(false);
    });

    it('con contabilidad compara con libros; sin ella, con ventas y gastos', async () => {
      expect(await world.statement.capabilities()).toEqual({
        enabled: true,
        basis: 'ledger',
      });
      world.accounting = false;
      expect(await world.statement.capabilities()).toEqual({
        enabled: true,
        basis: 'sales',
      });
      world.enabled = false;
      expect(await world.statement.capabilities()).toEqual({
        enabled: false,
        basis: null,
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

    it('cuadra todo pero el saldo no coincide: no completa', async () => {
      world.account();
      world.entry(5, '2026-10-15', 50); // en libros antes, nunca en el banco
      world.reconciliation({ statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100);
      await world.matching.autoMatch(1);
      await expect(world.reconciliations.complete(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_DIFFERENCE_NOT_ZERO),
      );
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
      await world.matching.autoMatch(1);
      await expect(
        world.matching.manualMatch(2, {
          bank_transaction_id: 2,
          accounting_entry_id: 7,
        }),
      ).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE),
      );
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

    it('una venta cruzada en otra conciliación abierta sigue pendiente aquí', async () => {
      world.reconciliation({ statement_balance: 100 });
      world.reconciliation({ id: 2, statement_balance: 100 });
      world.line(1, '2026-11-10', 100);
      const at = '2026-11-10T15:00:00.000Z';
      world.payment(1, at, 100);
      world.payment(2, at, 100);
      const pair = (id: number, payment_id: number) =>
        world.matching.manualMatch(id, { bank_transaction_id: 1, payment_id });
      await pair(1, 1);
      await pair(2, 2);
      expect((await findOne()).supports).toMatchObject([
        { id: 2, selectable: false, blocked_by: 'other_reconciliation' },
      ]);
      await expect(world.reconciliations.complete(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_RECONCILIATION_PENDING_ITEMS),
      );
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

    it('bajo un solo NIT, el asiento de la tienda hermana no se ofrece ni se cruza', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      world.account();
      world.reconciliation();
      world.line(1, '2026-11-10', 100);
      world.entry(7, '2026-11-10', 100, { store_id: SISTER_STORE });
      expect((await findOne()).supports).toEqual([]);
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

    it('la cuenta propia de otra tienda se concilia con los datos de esa tienda, no de la activa', async () => {
      world.fiscal_scope = 'ORGANIZATION';
      world.account({ store_id: SISTER_STORE });
      world.reconciliation();
      world.entry(7, '2026-11-10', 100);
      world.entry(8, '2026-11-11', 200, { store_id: SISTER_STORE });
      expect(await findOne()).toMatchObject({
        supports: [{ id: 8 }],
        books: { balance: 200 },
      });
      world.accounting = false;
      world.expense(1, '2026-11-10', 30);
      world.expense(2, '2026-11-10', 40, { store_id: SISTER_STORE });
      expect((await findOne()).supports).toMatchObject([
        { kind: 'expense', id: 2 },
      ]);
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

  it('una línea ya conciliada en otro periodo no vuelve a aparecer', async () => {
    world.account();
    world.reconciliation();
    world.line(1, '2026-11-10', 100, 'credit', { is_reconciled: true });
    expect((await findOne()).bank_transactions).toEqual([]);
  });
});
