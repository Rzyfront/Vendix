import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { BankAccountsService } from '../../../accounting/bank-reconciliation/bank-accounts.service';
import { BankTransactionsService } from '../../../accounting/bank-reconciliation/bank-transactions.service';
import type { ImportApplyPageCtx } from '../../apply/import-apply.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportRunItem,
  type ImportStagingRow,
} from '../../contracts/imports-contract';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { bankStatementParserFactory } from '../../extract/tabular/bank-statement.extractor';
import {
  BANK_STATEMENT_ALREADY_IN_VENDIX,
  BANK_STATEMENT_TRACKED_COLUMNS,
  BankStatementImportTarget,
  bankStatementGeneratedId,
  isLegacyDerivedBankId,
  tableFilePosition,
  type ParsedBankRow,
} from './bank-statement.import-target';

/**
 * u3-14 · extractos bancarios como handler (odd/tasks/importador-universal
 * .md §5.3.1 «Extractos», H17, §9.3 fila `bank_statement`; R7, D2, D4, D10,
 * D11 · S2, S7, S12, S13, S19).
 *
 * Como contador de una tienda en Vendix, quiero cargar el extracto de mi
 * banco desde el Importador en la cuenta que elijo, sin duplicar lo que ya
 * cargué (por el Importador o por «Importar extracto» de Bancos), y poder
 * deshacerlo para que el saldo de la cuenta vuelva al de antes.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → soltar el
 * extracto → Revisar (tarjeta «¿A qué cuenta?» si hay varias) → Cargar →
 * Historial → «Deshacer». Lo que se ve: tras cargar, los movimientos nuevos
 * en Bancos y el saldo actualizado; al volver a cargar el mismo archivo,
 * «0 creadas · N ya estaban en Vendix»; al deshacer, se borran los
 * movimientos sin conciliar, el saldo vuelve al de antes y el conciliado
 * queda «bloqueado: ya está conciliado».
 *
 * The Postgres block runs the REAL writer (`insertParsedTransactions` with
 * `{ tx }` → `createManyAndReturn`), the REAL `updateBalance(…, tx)`, the
 * REAL probe of u3-01 and the REAL undo inside the two-store harness
 * transaction (always rolled back):
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…@localhost:5432/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/bank-statements/bank-statement.import-target.spec.ts
 */

const HOUR = 3600 * 1000;

const staging = (
  id: number,
  data: Record<string, unknown>,
  extra: Partial<ImportStagingRow> = {},
): ImportStagingRow => ({
  id,
  table_id: 't1',
  row_ref: `r${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  issues: [],
  ...extra,
});

/** A client that fails on ANY use: proves a path never touches it. */
const forbidden = (name: string): never =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'then') return undefined;
        throw new Error(`${name}.${String(prop)} must not be used`);
      },
    },
  ) as never;

// ─── Pure contract and row rules (always run) ────────────────────────────────

describe('BankStatementImportTarget · contract', () => {
  const target = new BankStatementImportTarget({} as never, {} as never, {} as never);

  it('declares the §5.5 permissions (bank_reconciliation:create / :delete) and the registry accepts it', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toEqual({ bank_statement: ['store:accounting:bank_reconciliation:create'] });
    expect(target.requiredPermission).toEqual(IMPORT_TARGET_PERMISSIONS.bank_statement.load);
    expect(target.revertPermission).toEqual(['store:accounting:bank_reconciliation:delete']);
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.require('bank_statement')).toBe(target);
  });

  it('movement bank_statement, exact undo, page atomicity, high impact (D13, K23), no dependencies', () => {
    expect(target.movements).toEqual(['bank_statement']);
    expect(target.undo).toBe('exact');
    expect(target.atomicity).toBe('page');
    expect(target.impact()).toBe('high');
    expect(target.dependsOn).toEqual([]);
    expect(target.matchKeys).toEqual([['external_id']]);
  });
});

describe('BankStatementImportTarget · reglas de la fila', () => {
  const target = new BankStatementImportTarget({} as never, {} as never, {} as never);
  const parse = (data: Record<string, unknown>) => target.parse(data);

  it('fecha y descripción obligatorias; el valor sale de Débito/Crédito, de Valor con Tipo o del signo', () => {
    expect(parse({}).issues.map((i) => [i.field, i.code])).toEqual(
      expect.arrayContaining([
        ['transaction_date', 'required'],
        ['description', 'required'],
        ['amount', 'required'],
      ]),
    );
    expect(parse({ transaction_date: '01/12/2026', description: 'Pago', debit: '150.000,00' }).parsed).toMatchObject({
      date: '2026-12-01',
      amount: 150000,
      type: 'debit',
    });
    expect(parse({ transaction_date: '2026-12-02', description: 'Abono', credit: '2.500.000,50' }).parsed).toMatchObject({
      amount: 2500000.5,
      type: 'credit',
    });
    expect(parse({ transaction_date: '2026-12-02', description: 'Retiro', amount: '-20.000' }).parsed).toMatchObject({
      amount: 20000,
      type: 'debit',
    });
    expect(parse({ transaction_date: '2026-12-02', description: 'Retiro', amount: '20000', type: 'Débito' }).parsed).toMatchObject({
      amount: 20000,
      type: 'debit',
    });
  });

  it('débito y crédito a la vez, valor 0, tipo raro, ID «imp:» propio o texto largo → error con su motivo', () => {
    expect(parse({ transaction_date: '2026-12-01', description: 'x', debit: '1', credit: '2' }).issues).toEqual([
      expect.objectContaining({ field: 'debit', code: 'both_sides' }),
    ]);
    expect(parse({ transaction_date: '2026-12-01', description: 'x', amount: '0' }).issues).toEqual([
      expect.objectContaining({ code: 'required' }),
    ]);
    expect(parse({ transaction_date: '2026-12-01', description: 'x', amount: '5', type: 'quizás' }).issues).toEqual([
      expect.objectContaining({ field: 'type', code: 'invalid' }),
    ]);
    expect(parse({ transaction_date: '2026-12-01', description: 'x', amount: '5', external_id: 'imp:abc' }).issues).toEqual([
      expect.objectContaining({ field: 'external_id', code: 'invalid' }),
    ]);
    expect(parse({ transaction_date: '2026-12-01', description: 'x'.repeat(501), amount: '5' }).issues).toEqual([
      expect.objectContaining({ field: 'description', code: 'too_long' }),
    ]);
  });

  it('una línea que el extractor no pudo leer no se carga con el mensaje como descripción, aunque se complete fecha y valor', () => {
    const data = {
      transaction_date: '2026-12-01',
      amount: '-5.000',
      description: 'No se pudo leer esta línea del extracto: Transaction 2: monto inválido',
    };
    expect(parse(data).parsed).toBeUndefined();
    expect(parse(data).issues).toEqual([expect.objectContaining({ field: 'description', code: 'unreadable_line', severity: 'error' })]);
    expect(parse({ ...data, description: 'Pago proveedor' }).parsed).toMatchObject({ description: 'Pago proveedor', amount: 5000, type: 'debit' });
  });

  it('posición de la tabla en el archivo: hoja, página y tabla de la página (u4-01 y u4-02)', () => {
    expect(tableFilePosition('s2')).toEqual([2, 1]);
    expect(tableFilePosition('p3')).toEqual([3, 1]);
    expect(tableFilePosition('p3t2')).toEqual([3, 2]);
    expect(tableFilePosition('ai-p10')).toEqual([10, 1]);
    expect(tableFilePosition('ai-p10-t3')).toEqual([10, 3]);
    expect(tableFilePosition('s1.suppliers')).toEqual([0, 0]);
  });

  it('id de 16 hex: solo cuenta como de la vía vieja si es el hash que derivan los parsers CSV/MT940 de Bancos', async () => {
    const factory = bankStatementParserFactory();
    const csv = await factory.parse(
      Buffer.from('Fecha;Descripción;Débito;Crédito\n01/12/2026;Pago proveedor;150.000,00;\n02/12/2026;Abono;;80.000,50'),
      'extracto.csv',
      {
        date_column: 'Fecha',
        description_column: 'Descripción',
        debit_column: 'Débito',
        credit_column: 'Crédito',
        date_format: 'DD/MM/YYYY',
        decimal_separator: ',',
      },
    );
    const mt940 = await factory.parse(
      Buffer.from([':20:REF', ':25:123', ':60F:C261130COP0,00', ':61:2612011201D150000,00NTRFREF1', ':86:Pago', ':61:2612021202C2500000,00NTRFREF2', ':86:Abono', ':62F:C261202COP0,00', '-'].join('\n')),
      'mov.sta',
    );
    const stored = (tx: (typeof csv.transactions)[number], date: string) => ({
      date,
      type: tx.type,
      amount: tx.amount.toFixed(2),
      description: tx.description,
      reference: tx.reference ?? null,
    });
    const dates = ['2026-12-01', '2026-12-02'];
    for (const parsed of [csv, mt940]) {
      parsed.transactions.forEach((tx, i) => {
        expect(isLegacyDerivedBankId(String(tx.external_id), stored(tx, dates[i]))).toBe(true);
      });
    }
    // A real bank id that only looks like the legacy one is not compared by content.
    expect(isLegacyDerivedBankId('0123456789abcdef', stored(csv.transactions[0], dates[0]))).toBe(false);
    // The same hash on another movement (other amount) is not the legacy id of this one.
    expect(isLegacyDerivedBankId(String(csv.transactions[0].external_id), { ...stored(csv.transactions[0], dates[0]), amount: '150001.00' })).toBe(false);
  });

  it('el ID derivado es estable y distingue la fila repetida por su ordinal', () => {
    const row: ParsedBankRow = {
      date: '2026-12-01',
      value_date: null,
      description: 'Café',
      amount: 5000,
      type: 'debit',
      reference: null,
      file_external_id: null,
      counterparty: null,
      bank_account: null,
      statement_account: null,
    };
    const first = bankStatementGeneratedId(7, row, 1);
    expect(first).toMatch(/^imp:[0-9a-f]{64}$/);
    expect(bankStatementGeneratedId(7, row, 1)).toBe(first);
    expect(bankStatementGeneratedId(7, row, 2)).not.toBe(first);
    expect(bankStatementGeneratedId(8, row, 1)).not.toBe(first);
    expect(bankStatementGeneratedId(7, { ...row, type: 'credit' }, 1)).not.toBe(first);
  });
});

// ─── Postgres (real writer, probe and undo) ──────────────────────────────────

describeTwoStores('BankStatementImportTarget · carga y deshacer sobre Postgres', () => {
  afterAll(() => closeTwoStoreHarness());

  let seq = 0;

  const withStore = <T>(store: HarnessStore, fn: () => Promise<T>, roles: string[] = ['owner']) =>
    RequestContextService.runIsolated(
      {
        store_id: store.store_id,
        organization_id: store.organization_id,
        user_id: store.user_id,
        roles,
        is_owner: roles.includes('owner'),
        is_super_admin: false,
      } as never,
      fn,
    );

  const account = (h: TwoStoreHarness, store: HarnessStore, values: Record<string, unknown> = {}) =>
    h.insert('bank_accounts', {
      organization_id: store.organization_id,
      store_id: store.store_id,
      name: `Cuenta ${++seq}`,
      account_number: `9${process.pid}${seq}`,
      bank_name: 'Banco Harness',
      opening_balance: '1000000.00',
      current_balance: '1000000.00',
      status: 'active',
      ...values,
    } as never) as Promise<number>;

  /** Services over the harness tx; `scope` is the organization's fiscal scope. */
  const services = (h: TwoStoreHarness, scope: 'STORE' | 'ORGANIZATION' = 'STORE') => {
    const accounts = new BankAccountsService(h.tx as never, { getFiscalScope: async () => scope } as never);
    // develop (QUI-1330): the screen's importStatement asks the per-store
    // switch first; off = the path these cases load through. The statements
    // service only runs with the switch on.
    const transactions = new BankTransactionsService(
      h.tx as never,
      accounts,
      bankStatementParserFactory(),
      { isEnabled: async () => false } as never,
      forbidden('bank statements service'),
    );
    return { accounts, transactions };
  };

  const target = (h: TwoStoreHarness, scope: 'STORE' | 'ORGANIZATION' = 'STORE') => {
    const { accounts } = services(h, scope);
    // In the tx path the writer never uses its scoped client.
    const transactions = new BankTransactionsService(
      forbidden('scoped prisma of the writer'),
      accounts,
      bankStatementParserFactory(),
      forbidden('bank reconciliation access'),
      forbidden('bank statements service'),
    );
    return new BankStatementImportTarget({ withoutScope: () => h.tx } as never, transactions, accounts);
  };

  const applyCtx = (store: HarnessStore, run: HarnessRun, decisions: Record<string, string> = {}): ImportApplyPageCtx => ({
    tx: undefined as never,
    run_public_id: run.public_id,
    source_module: `imports:${run.public_id}`,
    snapshot: {
      run_id: run.id,
      public_id: run.public_id,
      store_id: store.store_id,
      organization_id: store.organization_id,
      user_id: store.user_id,
      roles: ['owner'],
      permissions: [],
      request_id: `import:${run.public_id}`,
    },
    options: { approval: false, movement: 'bank_statement', decisions },
  });

  const balanceOf = async (h: TwoStoreHarness, accountId: number): Promise<string> =>
    (
      await h.tx.$queryRaw<{ b: string }[]>(
        Prisma.sql`SELECT current_balance::text AS b FROM bank_accounts WHERE id = ${accountId}`,
      )
    )[0].b;

  const transactionsOf = async (h: TwoStoreHarness, accountId: number) =>
    h.tx.$queryRaw<{ id: number; external_id: string | null; amount: string; type: string; store_id: number | null }[]>(
      Prisma.sql`SELECT id, external_id, amount::text AS amount, type::text AS type, store_id
        FROM bank_transactions WHERE bank_account_id = ${accountId} ORDER BY id`,
    );

  /**
   * The runner's sequence for one page (u2-05): applyPage in `ctx.tx` →
   * captureAfter of the created ids → one `import_run_items` row per id.
   */
  const load = async (
    h: TwoStoreHarness,
    store: HarnessStore,
    run: HarnessRun,
    rows: ImportStagingRow[],
    decisions: Record<string, string>,
    adapter = target(h),
  ) => {
    const ctx = { ...applyCtx(store, run, decisions), tx: h.tx };
    const results = await withStore(store, () => adapter.applyPage(rows, ctx));
    const created = results.filter((r) => r.status === 'created');
    const after = await adapter.captureAfter(
      created.map((r) => r.entity_id as number),
      [...BANK_STATEMENT_TRACKED_COLUMNS],
      ctx,
    );
    const items: ImportRunItem[] = [];
    for (const r of created) {
      const appliedAt = new Date(Date.now() - HOUR);
      const rowRef = `r${++seq}`;
      const id = (await h.insert('import_run_items', {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        table_id: run.table_id,
        row_ref: rowRef,
        entity: 'bank_statement',
        entity_id: r.entity_id as number,
        action: 'created',
        movement: 'bank_statement',
        undo_mode: 'exact',
        applied_at: appliedAt,
        after: after[r.entity_id as number] as never,
      })) as number;
      items.push({
        id,
        run_id: run.id,
        store_id: run.store_id,
        table_id: String(run.table_id),
        row_ref: rowRef,
        entity: 'bank_statement',
        entity_id: r.entity_id as number,
        action: 'created',
        movement: 'bank_statement',
        group_key: null,
        undo_mode: 'exact',
        normalized_row: null,
        before: null,
        after: after[r.entity_id as number] as Record<string, unknown>,
        after_hash: null,
        receipt: null,
        applied_at: appliedAt.toISOString(),
        revert_status: 'pending',
        revert_reason: null,
        revert_message: null,
        revert_ref: null,
        revert_id: null,
        reverted_at: null,
      });
    }
    return { results, items, after };
  };

  const revertCtx = (h: TwoStoreHarness, run: HarnessRun) => ({
    tx: h.tx,
    revert_public_id: `rv-${run.public_id}`,
    now: new Date(),
  });

  const ROWS = [
    { transaction_date: '01/12/2026', description: 'Pago proveedor', debit: '150.000,00', external_id: 'F001' },
    { transaction_date: '02/12/2026', description: 'Consignación cliente', credit: '2.500.000,00' },
    { transaction_date: '03/12/2026', description: 'Comisión', debit: '12.000,00', external_id: 'F003' },
  ];

  it('3 filas (1 sin ID, 1 ya existente) → 2 ítems created con los ids de createManyAndReturn y 1 skipped «Ya estaba en Vendix»; reimportar → 0 created', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      // F003 was already loaded (any path).
      await h.insert('bank_transactions', {
        bank_account_id: accountId,
        store_id: h.a.store_id,
        transaction_date: new Date('2026-12-03T00:00:00Z'),
        description: 'Comisión',
        amount: '12000.00',
        type: 'debit',
        external_id: 'F003',
      } as never);
      await withStore(h.a, () => services(h).accounts.updateBalance(accountId, h.tx));
      expect(await balanceOf(h, accountId)).toBe('988000.00');

      const run = await h.createRun(h.a);
      const rows = ROWS.map((data, i) => staging(i + 1, data));
      const decisions = { bank_account: String(accountId) };

      // Preview: the same verdicts before the load.
      const preview = await withStore(h.a, () =>
        target(h).validateRows(rows, { table_id: String(run.table_id), run_id: run.id, decisions: decisions as never }),
      );
      expect(preview.map((v) => [v.status, v.action])).toEqual([
        ['valid', 'create'],
        ['valid', 'create'],
        ['valid', 'skip'],
      ]);
      expect(preview[2].issues).toEqual([expect.objectContaining({ code: 'already_in_vendix', message: BANK_STATEMENT_ALREADY_IN_VENDIX })]);

      const first = await load(h, h.a, run, rows, decisions);
      const created = first.results.filter((r) => r.status === 'created');
      expect(created).toHaveLength(2);
      expect(first.results.find((r) => r.row_id === BigInt(3))).toEqual({ row_id: BigInt(3), status: 'skipped' });

      const stored = await transactionsOf(h, accountId);
      expect(stored).toHaveLength(3);
      // The item ids are exactly the ids createManyAndReturn returned.
      const fresh = stored.filter((t) => t.external_id !== 'F003');
      expect(created.map((r) => r.entity_id).sort()).toEqual(fresh.map((t) => Number(t.id)).sort());
      expect(fresh.map((t) => t.external_id)).toEqual(['F001', expect.stringMatching(/^imp:[0-9a-f]{64}$/)]);
      expect(fresh.every((t) => Number(t.store_id) === h.a.store_id)).toBe(true);
      expect(first.after[created[0].entity_id as number]).toMatchObject({ bank_account_id: accountId, external_id: 'F001', type: 'debit', amount: '150000.00' });
      // Balance recalculated inside the tx: 1.000.000 − 150.000 + 2.500.000 − 12.000.
      expect(await balanceOf(h, accountId)).toBe('3338000.00');

      // Reload of the same file: nothing new.
      const run2 = await h.createRun(h.a);
      const again = await load(h, h.a, run2, ROWS.map((data, i) => staging(i + 1, data)), decisions);
      expect(again.results.filter((r) => r.status === 'created')).toHaveLength(0);
      expect(again.results.filter((r) => r.status === 'skipped')).toHaveLength(3);
      expect(await transactionsOf(h, accountId)).toHaveLength(3);
      expect(await balanceOf(h, accountId)).toBe('3338000.00');
    });
  });

  it('tabla de un extracto en PDF (Valor con signo y Saldo, sin ID) → débito y crédito con su monto, saldo recalculado; reimportar → 0 creadas', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      // What R maps from a bank PDF read by u4-01 (or a scan by u4-02):
      // FECHA · DESCRIPCIÓN · REFERENCIA · VALOR (signed) · SALDO.
      const PDF_ROWS = [
        { transaction_date: '05/12/2026', description: 'PAGO PSE PROVEEDOR', reference: '7781', amount: '-150.000,00', balance: '850.000,00' },
        { transaction_date: '06/12/2026', description: 'ABONO NOMINA', amount: '2.000.000,00', balance: '2.850.000,00' },
      ];
      const run = await h.createRun(h.a);
      const first = await load(h, h.a, run, PDF_ROWS.map((data, i) => staging(i + 1, data)), {});
      expect(first.results.map((r) => r.status)).toEqual(['created', 'created']);
      const stored = await transactionsOf(h, accountId);
      expect(stored.map((t) => [t.type, t.amount])).toEqual([
        ['debit', '150000.00'],
        ['credit', '2000000.00'],
      ]);
      expect(stored.every((t) => /^imp:[0-9a-f]{64}$/.test(t.external_id ?? ''))).toBe(true);
      // Vendix recalculates the balance; the PDF's «Saldo» is only read.
      expect(await balanceOf(h, accountId)).toBe('2850000.00');

      const run2 = await h.createRun(h.a);
      const again = await load(h, h.a, run2, PDF_ROWS.map((data, i) => staging(i + 1, data)), {});
      expect(again.results.map((r) => r.status)).toEqual(['skipped', 'skipped']);
      expect(await transactionsOf(h, accountId)).toHaveLength(2);
      expect(await balanceOf(h, accountId)).toBe('2850000.00');
    });
  });

  it('extracto cargado por importStatement (external_id NULL) y luego por el importador → 0 creadas', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      // OFX without FITID through the legacy path: external_id NULL.
      const ofx = [
        'OFXHEADER:100',
        '<OFX><BANKTRANLIST>',
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-150000.00<NAME>Pago proveedor</STMTTRN>',
        '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-150000.00<NAME>Pago proveedor</STMTTRN>',
        '</BANKTRANLIST></OFX>',
      ].join('\n');
      const legacy = await withStore(h.a, () => services(h).transactions.importStatement(accountId, Buffer.from(ofx), 'banco.ofx'));
      expect(legacy).toMatchObject({ imported: 2 });
      const before = await transactionsOf(h, accountId);
      expect(before.map((t) => t.external_id)).toEqual([null, null]);
      const balance = await balanceOf(h, accountId);

      // The same two movements (identical: ordinal 1 and 2) by the importer.
      const run = await h.createRun(h.a);
      const row = { transaction_date: '01/12/2026', description: '[DEBIT] Pago proveedor', debit: '150000.00', counterparty: 'Pago proveedor' };
      const { results } = await load(h, h.a, run, [staging(1, row), staging(2, row)], { bank_account: String(accountId) });
      expect(results.map((r) => r.status)).toEqual(['skipped', 'skipped']);
      expect(await transactionsOf(h, accountId)).toHaveLength(2);
      expect(await balanceOf(h, accountId)).toBe(balance);

      // A third identical movement in a new statement is new (ordinal 3).
      const run2 = await h.createRun(h.a);
      const third = await load(h, h.a, run2, [staging(1, row), staging(2, row), staging(3, row)], { bank_account: String(accountId) });
      expect(third.results.map((r) => r.status)).toEqual(['skipped', 'skipped', 'created']);
    });
  });

  it('CSV cargado por importStatement (el parser deriva su propio ID) y luego por el importador sin ID → 0 creadas', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a, {
        column_mapping: {
          date_column: 'Fecha',
          description_column: 'Descripción',
          debit_column: 'Débito',
          credit_column: 'Crédito',
          date_format: 'DD/MM/YYYY',
          decimal_separator: ',',
        },
      });
      const csv = 'Fecha;Descripción;Débito;Crédito\n01/12/2026;Pago proveedor;150.000,00;\n02/12/2026;Abono;;80.000,00';
      const legacy = await withStore(h.a, () => services(h).transactions.importStatement(accountId, Buffer.from(csv), 'extracto.csv'));
      expect(legacy).toMatchObject({ imported: 2 });
      expect((await transactionsOf(h, accountId)).every((t) => /^[0-9a-f]{16}$/.test(String(t.external_id)))).toBe(true);

      const run = await h.createRun(h.a);
      const { results } = await load(
        h,
        h.a,
        run,
        [
          staging(1, { transaction_date: '01/12/2026', description: 'Pago proveedor', debit: '150.000,00' }),
          staging(2, { transaction_date: '02/12/2026', description: 'Abono', credit: '80.000,00' }),
        ],
        { bank_account: String(accountId) },
      );
      expect(results.map((r) => r.status)).toEqual(['skipped', 'skipped']);
      expect(await transactionsOf(h, accountId)).toHaveLength(2);
    });
  });

  it('movimiento viejo con espacios raros (NBSP, tabulación) en la descripción → igual se reconoce', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      await h.insert('bank_transactions', {
        bank_account_id: accountId,
        store_id: h.a.store_id,
        transaction_date: new Date('2026-12-01T00:00:00Z'),
        description: ' Pago\u00a0 proveedor\t',
        reference: 'CH\u202f1',
        amount: '150000.00',
        type: 'debit',
        external_id: null,
      } as never);
      const run = await h.createRun(h.a);
      const { results } = await load(
        h,
        h.a,
        run,
        [staging(1, { transaction_date: '01/12/2026', description: 'Pago proveedor', debit: '150.000', reference: 'CH 1' })],
        { bank_account: String(accountId) },
      );
      expect(results.map((r) => r.status)).toEqual(['skipped']);
    });
  });

  it('espacio fino (U+202F) en una fila de otra página → cuenta para el ordinal: las dos filas se crean', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      const run = await h.createRun(h.a);
      const insertRow = async (n: number, description: string) => {
        const data = { transaction_date: '05/12/2026', description, debit: '5.000' };
        const id = (await h.insert('import_staging_rows', {
          run_id: run.id,
          store_id: run.store_id,
          organization_id: run.organization_id,
          table_id: run.table_id,
          row_ref: `s1:${n}`,
          row_number: n,
          data,
          action: 'create',
          status: 'valid',
        })) as number;
        return { ...staging(id, data), table_id: String(run.table_id) };
      };
      const r1 = await insertRow(1, 'Pago\u202fPSE');
      const r2 = await insertRow(2, 'Pago PSE');
      const decisions = { bank_account: String(accountId) };
      const p1 = await load(h, h.a, run, [r1], decisions);
      const p2 = await load(h, h.a, run, [r2], decisions);
      expect([...p1.results, ...p2.results].map((r) => r.status)).toEqual(['created', 'created']);
      expect(new Set((await transactionsOf(h, accountId)).map((t) => t.external_id)).size).toBe(2);
    });
  });

  it('una fila sin ID igual a un movimiento con ID real del banco (FITID) es un movimiento propio → se crea', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      await h.insert('bank_transactions', {
        bank_account_id: accountId,
        store_id: h.a.store_id,
        transaction_date: new Date('2026-12-01T00:00:00Z'),
        description: 'Pago proveedor',
        amount: '150000.00',
        type: 'debit',
        external_id: 'FITID-0001',
      } as never);
      const run = await h.createRun(h.a);
      const { results } = await load(
        h,
        h.a,
        run,
        [staging(1, { transaction_date: '01/12/2026', description: 'Pago proveedor', debit: '150.000' })],
        { bank_account: String(accountId) },
      );
      expect(results.map((r) => r.status)).toEqual(['created']);
      expect(await transactionsOf(h, accountId)).toHaveLength(2);
    });
  });

  it('una fila sin ID igual a un movimiento cuyo ID real del banco tiene 16 hex (no es el hash de la vía vieja) → se crea', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      await h.insert('bank_transactions', {
        bank_account_id: accountId,
        store_id: h.a.store_id,
        transaction_date: new Date('2026-12-01T00:00:00Z'),
        description: 'Pago proveedor',
        amount: '150000.00',
        type: 'debit',
        external_id: '0123456789abcdef',
      } as never);
      const run = await h.createRun(h.a);
      const { results } = await load(
        h,
        h.a,
        run,
        [staging(1, { transaction_date: '01/12/2026', description: 'Pago proveedor', debit: '150.000' })],
        { bank_account: String(accountId) },
      );
      expect(results.map((r) => r.status)).toEqual(['created']);
      expect(await transactionsOf(h, accountId)).toHaveLength(2);
    });
  });

  it('dos filas iguales sin ID en páginas distintas → 2 creadas con IDs distintos; reimportar → 0', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      const decisions = { bank_account: String(accountId) };
      const row = { transaction_date: '05/12/2026', description: 'Café', debit: '5.000' };
      const stagingRow = async (run: HarnessRun, n: number) => {
        const id = (await h.insert('import_staging_rows', {
          run_id: run.id,
          store_id: run.store_id,
          organization_id: run.organization_id,
          table_id: run.table_id,
          row_ref: `s1:${n}`,
          row_number: n,
          data: row,
          action: 'create',
          status: 'valid',
        })) as number;
        return { ...staging(id, row), table_id: String(run.table_id) };
      };
      const run = await h.createRun(h.a);
      const r1 = await stagingRow(run, 1);
      const r2 = await stagingRow(run, 2);
      // Page 1 and page 2 of the same table.
      const p1 = await load(h, h.a, run, [r1], decisions);
      const p2 = await load(h, h.a, run, [r2], decisions);
      expect([...p1.results, ...p2.results].map((r) => r.status)).toEqual(['created', 'created']);
      const ids = (await transactionsOf(h, accountId)).map((t) => t.external_id);
      expect(new Set(ids).size).toBe(2);

      const run2 = await h.createRun(h.a);
      const again = await load(h, h.a, run2, [await stagingRow(run2, 1), await stagingRow(run2, 2)], decisions);
      expect(again.results.map((r) => r.status)).toEqual(['skipped', 'skipped']);
    });
  });

  it('PDF de dos páginas: la misma fila sin ID al final de la pág. 1 y al inicio de la pág. 2 → 2 creadas con IDs distintos; reimportar (en otro orden) → 0', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      const decisions = { bank_account: String(accountId) };
      const row = { transaction_date: '05/12/2026', description: 'COSTO TRANSFERENCIA', debit: '7.500' };
      /** u4-01 stages one table per page (`p1`, `p2`) of the same source. */
      const pdfRun = async () => {
        const run = await h.createRun(h.a);
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_tables SET table_key = 'p1', target_key = 'bank_statement'
            WHERE id = ${run.table_id} AND run_id = ${run.id}`,
        );
        const [{ source_id }] = await h.tx.$queryRaw<{ source_id: number }[]>(
          Prisma.sql`SELECT source_id FROM import_tables WHERE id = ${run.table_id} AND run_id = ${run.id}`,
        );
        const page2 = (await h.insert('import_tables', {
          run_id: run.id,
          store_id: run.store_id,
          organization_id: run.organization_id,
          source_id,
          table_key: 'p2',
          target_key: 'bank_statement',
        })) as number;
        return { run, page1: run.table_id, page2 };
      };
      const stagingRow = async (run: HarnessRun, tableId: number, n: number) => {
        const id = (await h.insert('import_staging_rows', {
          run_id: run.id,
          store_id: run.store_id,
          organization_id: run.organization_id,
          table_id: tableId,
          row_ref: `p${n}:${n}`,
          row_number: n,
          data: row,
          action: 'create',
          status: 'valid',
        })) as number;
        return { ...staging(id, row), table_id: String(tableId), row_number: n };
      };

      const first = await pdfRun();
      const r1 = await stagingRow(first.run, first.page1, 9);
      const r2 = await stagingRow(first.run, first.page2, 1);
      const p1 = await load(h, h.a, first.run, [r1], decisions);
      const p2 = await load(h, h.a, first.run, [r2], decisions);
      expect([...p1.results, ...p2.results].map((r) => r.status)).toEqual(['created', 'created']);
      const created = await transactionsOf(h, accountId);
      expect(created).toHaveLength(2);
      expect(new Set(created.map((t) => t.external_id)).size).toBe(2);

      // Same file again; page 2 is staged (and loaded) before page 1.
      const again = await pdfRun();
      const b2 = await stagingRow(again.run, again.page2, 1);
      const b1 = await stagingRow(again.run, again.page1, 9);
      const q2 = await load(h, h.a, again.run, [b2], decisions);
      const q1 = await load(h, h.a, again.run, [b1], decisions);
      expect([...q2.results, ...q1.results].map((r) => r.status)).toEqual(['skipped', 'skipped']);
      expect(await transactionsOf(h, accountId)).toHaveLength(2);
    });
  });

  it('deshacer borra las no conciliadas y deja el saldo de antes; una conciliada → entry_reconciled y su saldo se queda', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      const before = await balanceOf(h, accountId);
      const run = await h.createRun(h.a);
      const rows = [
        staging(1, { transaction_date: '01/12/2026', description: 'Pago', debit: '100.000', external_id: 'A1' }),
        staging(2, { transaction_date: '02/12/2026', description: 'Abono', credit: '300.000', external_id: 'A2' }),
        staging(3, { transaction_date: '03/12/2026', description: 'Otro abono', credit: '50.000', external_id: 'A3' }),
        staging(4, { transaction_date: '04/12/2026', description: 'Marcado', credit: '7.000', external_id: 'A4' }),
      ];
      const { items } = await load(h, h.a, run, rows, { bank_account: String(accountId) });
      expect(items).toHaveLength(4);
      expect(await balanceOf(h, accountId)).toBe('1257000.00');

      // A3 reconciled through a match, A4 flagged as reconciled.
      const reconciliationId = (await h.insert('bank_reconciliations', {
        bank_account_id: accountId,
        period_start: new Date('2026-12-01T00:00:00Z'),
        period_end: new Date('2026-12-31T00:00:00Z'),
        opening_balance: '0',
        statement_balance: '0',
      } as never)) as number;
      const matchId = (await h.insert('bank_reconciliation_matches', {
        reconciliation_id: reconciliationId,
        bank_transaction_id: items[2].entity_id as number,
        match_type: 'manual',
      } as never)) as number;
      await h.tx.$executeRaw(Prisma.sql`UPDATE bank_transactions SET is_reconciled = true WHERE id = ${items[3].entity_id as number}`);

      const adapter = target(h);
      const blocks = await withStore(h.a, () => adapter.laterActivity(items, revertCtx(h, run)));
      expect(blocks).toEqual([
        { item_id: items[2].id, reason: 'entry_reconciled', ref: { ref_table: 'bank_reconciliation_matches', ref_id: matchId } },
        { item_id: items[3].id, reason: 'entry_reconciled', ref: { ref_table: 'bank_transactions', ref_id: items[3].entity_id } },
      ]);

      const outcomes = await withStore(h.a, () => adapter.revert(items, [], revertCtx(h, run)));
      expect(outcomes.map((o) => [o.status, o.reason ?? null])).toEqual([
        ['reverted', null],
        ['reverted', null],
        ['blocked', 'entry_reconciled'],
        ['blocked', 'entry_reconciled'],
      ]);
      const left = await transactionsOf(h, accountId);
      expect(left.map((t) => t.external_id)).toEqual(['A3', 'A4']);
      // Before + the reconciled ones that stay (50.000 + 7.000).
      expect(await balanceOf(h, accountId)).toBe((Number(before) + 57000).toFixed(2));

      // Undo again: the deleted ones are gone (not_applicable), nothing else moves.
      const again = await withStore(h.a, () => adapter.revert(items.slice(0, 2), [], revertCtx(h, run)));
      expect(again.map((o) => o.status)).toEqual(['not_applicable', 'not_applicable']);
    });
  });

  it('deshacer sin conciliadas deja exactamente el saldo de antes (worker sin contexto: usa la tienda del run)', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      const before = await balanceOf(h, accountId);
      const run = await h.createRun(h.a);
      const { items } = await load(h, h.a, run, ROWS.map((d, i) => staging(i + 1, d)), { bank_account: String(accountId) });
      expect(items).toHaveLength(3);
      expect(await balanceOf(h, accountId)).not.toBe(before);
      const outcomes = await target(h).revert(items, [], revertCtx(h, run));
      expect(outcomes.every((o) => o.status === 'reverted')).toBe(true);
      expect(await transactionsOf(h, accountId)).toHaveLength(0);
      expect(await balanceOf(h, accountId)).toBe(before);
    });
  });

  it('deshacer: una transacción que se concilia entre la revisión y el borrado → blocked entry_reconciled (no «no encontrada»)', async () => {
    await withTwoStores(async (h) => {
      const accountId = await account(h, h.a);
      const run = await h.createRun(h.a);
      const { items } = await load(h, h.a, run, ROWS.map((d, i) => staging(i + 1, d)), { bank_account: String(accountId) });
      const adapter = target(h);
      const internals = adapter as unknown as { assess: (...args: unknown[]) => Promise<unknown> };
      const assess = internals.assess.bind(adapter);
      // Someone reconciles the first movement right after the check.
      internals.assess = async (...args: unknown[]) => {
        const out = await assess(...args);
        await h.tx.$executeRaw(Prisma.sql`UPDATE bank_transactions SET is_reconciled = true WHERE id = ${items[0].entity_id as number}`);
        return out;
      };
      const outcomes = await withStore(h.a, () => adapter.revert(items, [], revertCtx(h, run)));
      expect(outcomes[0]).toMatchObject({
        status: 'blocked',
        reason: 'entry_reconciled',
        ref: { ref_table: 'bank_transactions', ref_id: items[0].entity_id },
      });
      expect(outcomes.slice(1).map((o) => o.status)).toEqual(['reverted', 'reverted']);
      expect((await transactionsOf(h, accountId)).map((t) => Number(t.id))).toEqual([items[0].entity_id]);
    });
  });

  it('deshacer desde el worker una carga del dueño en la cuenta de otra sucursal (ámbito ORGANIZATION) → revierte y deja el saldo de antes', async () => {
    await withTwoStores(async (h) => {
      // Account of another store of the organization: the owner sees it and
      // loads into it; the worker (no roles) must still recalculate it.
      const branch = await account(h, h.c);
      const before = await balanceOf(h, branch);
      const run = await h.createRun(h.a);
      const adapter = target(h, 'ORGANIZATION');
      const { items } = await load(h, h.a, run, ROWS.map((d, i) => staging(i + 1, d)), { bank_account: String(branch) }, adapter);
      expect(items).toHaveLength(3);
      expect(await balanceOf(h, branch)).not.toBe(before);
      const outcomes = await adapter.revert(items, [], revertCtx(h, run));
      expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted', 'reverted']);
      expect(await transactionsOf(h, branch)).toHaveLength(0);
      expect(await balanceOf(h, branch)).toBe(before);
    });
  });

  it('cuenta de otra tienda → not_found en cada fila y sin escrituras', async () => {
    await withTwoStores(async (h) => {
      const foreign = await account(h, h.b);
      const own = await account(h, h.a);
      const run = await h.createRun(h.a);
      const rows = ROWS.map((d, i) => staging(i + 1, d));
      const preview = await withStore(h.a, () =>
        target(h).validateRows(rows, { table_id: String(run.table_id), run_id: run.id, decisions: { bank_account: String(foreign) } as never }),
      );
      expect(preview.every((v) => v.status === 'error' && v.issues[0].code === 'not_found')).toBe(true);
      const { results } = await load(h, h.a, run, rows, { bank_account: String(foreign) });
      expect(results.map((r) => [r.status, r.error?.code])).toEqual([
        ['error', 'not_found'],
        ['error', 'not_found'],
        ['error', 'not_found'],
      ]);
      expect(await transactionsOf(h, foreign)).toHaveLength(0);
      expect(await transactionsOf(h, own)).toHaveLength(0);
      expect(await balanceOf(h, foreign)).toBe('1000000.00');
    });
  });

  it('cuenta con can_edit = false (cuenta de organización, admin de tienda) → error de tabla, sin escrituras', async () => {
    await withTwoStores(async (h) => {
      // ORGANIZATION fiscal scope: an account of another store of the
      // organization is visible to its owner, not to a store admin (legacy
      // visibility of findOne): not found, nothing written.
      const orgAccount = await account(h, h.c);
      const run = await h.createRun(h.a);
      const rows = ROWS.map((d, i) => staging(i + 1, d));
      const adapter = target(h, 'ORGANIZATION');
      const ctx = { ...applyCtx(h.a, run, { bank_account: String(orgAccount) }), tx: h.tx };
      const results = await withStore(h.a, () => adapter.applyPage(rows, ctx), ['store_admin']);
      expect(results.map((r) => [r.status, r.error?.code])).toEqual([
        ['error', 'not_found'],
        ['error', 'not_found'],
        ['error', 'not_found'],
      ]);
      expect(await transactionsOf(h, orgAccount)).toHaveLength(0);

      // An organization account (store_id NULL) the store admin cannot edit.
      const shared = await account(h, h.a, { store_id: null, available_in_all_stores: true });
      const shared2 = await withStore(h.a, () => adapter.applyPage(rows, { ...ctx, options: { ...(ctx as any).options, decisions: { bank_account: String(shared) } } } as never), ['store_admin']);
      expect(shared2.map((r) => [r.status, r.error?.code])).toEqual([
        ['error', 'bank_account_org_managed'],
        ['error', 'bank_account_org_managed'],
        ['error', 'bank_account_org_managed'],
      ]);
      expect(await transactionsOf(h, shared)).toHaveLength(0);
    });
  });

  it('sin tarjeta: una sola cuenta → esa; varias → la fila es error (no deja confirmar) y no se carga', async () => {
    await withTwoStores(async (h) => {
      const only = await account(h, h.a);
      const run = await h.createRun(h.a);
      const one = await load(h, h.a, run, [staging(1, ROWS[0])], {});
      expect(one.results.map((r) => r.status)).toEqual(['created']);
      expect(await transactionsOf(h, only)).toHaveLength(1);

      const other = await account(h, h.a, { account_number: '555-000111-2' });
      const preview = await withStore(h.a, () =>
        target(h).validateRows([staging(2, ROWS[1])], { table_id: String(run.table_id), run_id: run.id }),
      );
      expect(preview[0]).toMatchObject({
        status: 'error',
        action: 'error',
        issues: [expect.objectContaining({ field: 'bank_account', code: 'decision_required', severity: 'error' })],
      });
      // With the account in the «Cuenta bancaria» column it loads.
      const byColumn = await withStore(h.a, () =>
        target(h).validateRows([staging(2, { ...ROWS[1], bank_account: '5550001112' })], { table_id: String(run.table_id), run_id: run.id }),
      );
      expect(byColumn[0]).toMatchObject({ status: 'valid', action: 'create' });
      const two = await load(h, h.a, run, [staging(2, ROWS[1])], {});
      expect(two.results.map((r) => [r.status, r.error?.code])).toEqual([['error', 'decision_required']]);
      expect(await transactionsOf(h, other)).toHaveLength(0);
    });
  });

  it('varias cuentas sin tarjeta: el número que trae el extracto (OFX ACCTID / MT940 :25:) elige la cuenta; la tarjeta manda sobre él', async () => {
    await withTwoStores(async (h) => {
      const first = await account(h, h.a, { account_number: '001-234567-89' });
      const second = await account(h, h.a, { account_number: '0009876543' });
      const run = await h.createRun(h.a);
      const row = (n: number, statement_account: string) =>
        staging(n, { ...ROWS[n - 1], statement_account });

      const preview = await withStore(h.a, () =>
        target(h).validateRows([row(1, '00123456789'), row(2, '9876543'), row(3, '555')], { table_id: String(run.table_id), run_id: run.id }),
      );
      expect(preview.map((v) => [v.status, v.issues[0]?.code ?? null])).toEqual([
        ['valid', null],
        ['valid', null],
        ['error', 'decision_required'],
      ]);
      // A masked or partial number (only the last digits) never chooses an account.
      const partial = await withStore(h.a, () =>
        target(h).validateRows([row(3, '****456789'), row(2, '76543')], { table_id: String(run.table_id), run_id: run.id }),
      );
      expect(partial.map((v) => [v.status, v.issues[0]?.code ?? null])).toEqual([
        ['error', 'decision_required'],
        ['error', 'decision_required'],
      ]);
      const { results } = await load(h, h.a, run, [row(1, '00123456789'), row(2, '9876543')], {});
      expect(results.map((r) => r.status)).toEqual(['created', 'created']);
      expect(await transactionsOf(h, first)).toHaveLength(1);
      expect(await transactionsOf(h, second)).toHaveLength(1);

      // The card the person chose wins over the statement's number.
      const run2 = await h.createRun(h.a);
      const chosen = await load(h, h.a, run2, [row(3, '00123456789')], { bank_account: String(second) });
      expect(chosen.results.map((r) => r.status)).toEqual(['created']);
      expect(await transactionsOf(h, second)).toHaveLength(2);
      expect(await transactionsOf(h, first)).toHaveLength(1);
    });
  });

  it('el número del extracto no es el de la cuenta elegida → aviso (no bloquea); un número enmascarado que coincide al final → sin aviso', async () => {
    await withTwoStores(async (h) => {
      await account(h, h.a, { account_number: '001-234567-89' });
      const second = await account(h, h.a, { account_number: '0009876543' });
      const run = await h.createRun(h.a);
      const row = (n: number, statement_account: string) => staging(n, { ...ROWS[n - 1], statement_account });
      const preview = await withStore(h.a, () =>
        target(h).validateRows([row(1, '00123456789'), row(2, '****9876543')], {
          table_id: String(run.table_id),
          run_id: run.id,
          decisions: { bank_account: String(second) } as never,
        }),
      );
      expect(preview.map((v) => [v.status, v.action, v.issues.map((i) => [i.code, i.severity])])).toEqual([
        ['valid', 'create', [['statement_account_mismatch', 'warning']]],
        ['valid', 'create', []],
      ]);
      expect(preview[0].issues[0].message).toContain('00123456789');
    });
  });

  it('tarjeta con una cuenta inactiva de la tienda → error «no está activa» y sin escrituras', async () => {
    await withTwoStores(async (h) => {
      await account(h, h.a);
      const inactive = await account(h, h.a, { status: 'inactive' });
      const run = await h.createRun(h.a);
      const { results } = await load(h, h.a, run, [staging(2, ROWS[1])], { bank_account: String(inactive) });
      expect(results.map((r) => [r.status, r.error?.code])).toEqual([['error', 'inactive']]);
      expect(await transactionsOf(h, inactive)).toHaveLength(0);
    });
  });
});
