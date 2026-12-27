import { RequestContextService } from '../../../../common/context/request-context.service';
import { SOURCE_TYPE_CATALOG } from '../source-documents/source-document-registry';
import {
  ImportEntriesOptions,
  JournalEntriesService,
  isEntryNumberConflict,
} from './journal-entries.service';

/**
 * u3-10 · options of the single entry writer (odd/tasks/importador-universal.md
 * §6.1, D4). The behavior without options is pinned by
 * `journal-entries.import-entries.spec.ts`; the real SQL (locks, legacy
 * predicate, renumbering) by `opening-balances.runner.postgres.spec.ts`.
 */
describe('JournalEntriesService.importEntries · opciones del importador (u3-10)', () => {
  const CTX = { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN', user_id: 9 } as any;
  const run = <T>(fn: () => Promise<T>) => RequestContextService.run(CTX, fn);
  const year = new Date().getFullYear();
  const PERIOD = {
    id: 3,
    name: 'Diciembre 2026',
    status: 'open',
    accounting_entity_id: 5,
    start_date: new Date('2026-12-01T00:00:00.000Z'),
    end_date: new Date('2026-12-31T00:00:00.000Z'),
  };
  const ACCOUNTS = [1, 2].map((id) => ({ id, code: `11050${id}`, name: `Cuenta ${id}`, accepts_entries: true, is_active: true }));

  function client(over: { openings?: any[]; flow?: boolean; renumbered?: any[]; latest?: string } = {}) {
    let id = 900;
    return {
      fiscal_periods: { findMany: jest.fn().mockResolvedValue([PERIOD]) },
      chart_of_accounts: { findMany: jest.fn().mockResolvedValue(ACCOUNTS) },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue(over.latest ? { entry_number: over.latest } : null),
        create: jest.fn(async ({ data }: any) => ({ id: id++, ...data })),
      },
      accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      workflow_definitions: { findFirst: jest.fn().mockResolvedValue(over.flow ? { id: 1 } : null) },
      workflow_outbox: { create: jest.fn().mockResolvedValue({}) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue(over.renumbered ?? over.openings ?? []),
    } as any;
  }

  function build(over: Parameters<typeof client>[0] = {}) {
    const tx = client(over);
    const prisma = client(over);
    prisma.$transaction = jest.fn((cb: any) => cb(tx));
    prisma.withoutScope = () => prisma;
    const fiscalScope: any = { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }) };
    return { tx, prisma, fiscalScope, service: new JournalEntriesService(prisma, fiscalScope) };
  }

  const line = (account_id: number, debit: number, credit: number, extra = {}) => ({
    account_id, debit_amount: debit, credit_amount: credit, ...extra,
  });
  const entry = (over: any = {}) => ({
    reference: 'SALDOS', fiscal_period_id: 3, entry_date: '2026-12-31', description: 'Saldos iniciales',
    lines: [line(1, 100, 0), line(2, 0, 100)], ...over,
  });
  const OPENING: ImportEntriesOptions = {
    post: true, entry_type: 'adjustment', source_type: 'import_opening', source_id: 44, enforce_opening_uniqueness: true,
  };
  const live = (over: any = {}) => ({
    id: 451, entry_number: `AE-${year}-000451`, entry_date: '2026-12-31', status: 'posted',
    source_type: 'import_opening', source_id: 12, account_count: 40, ...over,
  });

  it('con tx lee y escribe todo por ella: entidad, periodos, cuentas, año cerrado, número y asiento', async () => {
    const { service, tx, prisma, fiscalScope } = build();
    const [result] = await run(() => service.importEntries([entry()], { ...OPENING, tx }));

    expect(result).toMatchObject({ entry_id: 900, entry_number: `AE-${year}-000001` });
    expect(fiscalScope.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({ organization_id: 1, store_id: 70, tx });
    expect(tx.fiscal_periods.findMany).toHaveBeenCalledWith({ where: { id: { in: [3] }, organization_id: 1 } });
    expect(tx.chart_of_accounts.findMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] }, accounting_entity_id: 5, organization_id: 1 },
    });
    expect(tx.fiscal_close_sessions.findFirst).toHaveBeenCalled();
    expect(tx.accounting_entries.findFirst).toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    for (const table of ['fiscal_periods', 'chart_of_accounts']) expect(prisma[table].findMany).not.toHaveBeenCalled();
    expect(prisma.fiscal_close_sessions.findFirst).not.toHaveBeenCalled();
    expect(prisma.accounting_entries.findFirst).not.toHaveBeenCalled();
  });

  it('post publica como «Contabilizar» y avisa a Flujos en la misma transacción', async () => {
    const { service, tx, prisma } = build({ flow: true });
    await run(() => service.importEntries([entry()], OPENING));

    expect(tx.accounting_entries.create.mock.calls[0][0].data).toMatchObject({
      status: 'posted', posted_by_user_id: 9, posted_at: expect.any(Date), created_by_user_id: 9,
      entry_type: 'adjustment', source_type: 'import_opening', source_id: 44,
    });
    const row = tx.workflow_outbox.create.mock.calls[0][0].data;
    expect(row).toMatchObject({ store_id: 70, payload: { event: 'journal_entry.posted', business_id: '900' } });
    expect(prisma.workflow_outbox.create).not.toHaveBeenCalled();
  });

  it('sin post queda en borrador, sin autor de publicación ni aviso', async () => {
    const { service, tx } = build({ flow: true });
    await run(() => service.importEntries([entry()], { source_type: 'import_journal', source_id: 3 }));
    const data = tx.accounting_entries.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'draft', entry_type: 'manual', source_type: 'import_journal', source_id: 3 });
    expect(data).not.toHaveProperty('posted_at');
    expect(tx.workflow_outbox.create).not.toHaveBeenCalled();
  });

  it('la línea lleva el cliente o proveedor cuando viene, y no escribe esas columnas cuando no', async () => {
    const { service, tx } = build();
    await run(() => service.importEntries(
      [entry({ lines: [line(1, 100, 0, { third_party_id: 8, third_party_type: 'customer', third_party_tax_id: '900' }), line(2, 0, 100)] })], OPENING));
    const [first, second] = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(first).toMatchObject({ third_party_id: 8, third_party_type: 'customer', third_party_tax_id: '900' });
    expect(second).not.toHaveProperty('third_party_id');
  });

  it('las líneas entran en bloques de 1.000', async () => {
    const { service, tx } = build();
    const lines = Array.from({ length: 2_500 }, (_, i) => (i % 2 ? line(2, 0, 1) : line(1, 1, 0)));
    await run(() => service.importEntries([entry({ lines })], OPENING));
    expect(tx.accounting_entry_lines.createMany.mock.calls.map(([a]: any) => a.data.length)).toEqual([1000, 1000, 500]);
  });

  describe('source_id', () => {
    it('una lista da a cada asiento el suyo, en el orden de entrada', async () => {
      const { service, tx } = build();
      const out = await run(() => service.importEntries([entry(), entry({ reference: 'B' })],
        { post: true, source_type: 'import_opening_receivable', source_id: [71, 72] }));
      expect(tx.accounting_entries.create.mock.calls.map(([a]: any) => [a.data.source_id, a.data.status]))
        .toEqual([[71, 'posted'], [72, 'posted']]);
      expect(out.map((r) => r.entry_id)).toEqual([900, 901]);
    });

    it.each([2 ** 31, 0, 1.5])('%s no cabe en la columna: error antes de leer o escribir', async (source_id) => {
      const { service, tx, prisma } = build();
      await expect(run(() => service.importEntries([entry()], { source_type: 'import_journal', source_id })))
        .rejects.toMatchObject({ errorCode: 'IMPORT_TABLE_SOURCE_ID_RANGE' });
      expect(prisma.fiscal_periods.findMany).not.toHaveBeenCalled();
      expect(tx.accounting_entries.create).not.toHaveBeenCalled();
    });

    it('2.147.483.647 sí cabe; una lista de otro tamaño no se adivina', async () => {
      const { service } = build();
      await expect(run(() => service.importEntries([entry()], { source_type: 'import_journal', source_id: 2 ** 31 - 1 }))).resolves.toHaveLength(1);
      await expect(run(() => service.importEntries([entry()], { source_type: 'import_journal', source_id: [1, 2] }))).rejects.toThrow('one source_id per entry');
    });
  });

  describe('un solo saldo inicial por contabilidad', () => {
    it('con otro vigente, de cualquier fecha, no escribe nada', async () => {
      const { service, tx } = build({ openings: [live({ entry_date: '2025-06-30' })] });
      await expect(run(() => service.importEntries([entry()], OPENING))).rejects.toMatchObject({
        errorCode: 'IMPORT_TABLE_OPENING_EXISTS',
        message: `Ya tienes saldos iniciales al 30/06/2025 (AE-${year}-000451).`,
      });
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.$queryRaw.mock.invocationCallOrder[0]);
      expect(tx.accounting_entries.create).not.toHaveBeenCalled();
    });

    it('sin la opción ni toma el candado ni pregunta', async () => {
      const { service, tx } = build({ openings: [live()] });
      await run(() => service.importEntries([entry()], { ...OPENING, enforce_opening_uniqueness: false }));
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.accounting_entries.create).toHaveBeenCalledTimes(1);
    });

    it('un asiento viejo publicado frena salvo que la persona lo haya aceptado; en borrador no frena', async () => {
      const legacy = live({ source_type: null, source_id: null });
      await expect(run(() => build({ openings: [legacy] }).service.importEntries([entry()], OPENING)))
        .rejects.toMatchObject({ errorCode: 'IMPORT_TABLE_OPENING_EXISTS' });
      await expect(run(() => build({ openings: [legacy] }).service.importEntries([entry()], { ...OPENING, accepted_opening_entry_ids: [451] })))
        .resolves.toHaveLength(1);
      await expect(run(() => build({ openings: [{ ...legacy, status: 'draft' }] }).service.importEntries([entry()], OPENING)))
        .resolves.toHaveLength(1);
    });

    it('un saldo inicial del importador nunca se acepta dos veces', async () => {
      await expect(run(() => build({ openings: [live()] }).service.importEntries([entry()], { ...OPENING, accepted_opening_entry_ids: [451] })))
        .rejects.toMatchObject({ errorCode: 'IMPORT_TABLE_OPENING_EXISTS' });
    });
  });

  it('más de 9.999.999.999,99 en un asiento dice el tope antes de escribir', async () => {
    const { service, tx } = build();
    const lines = [line(1, 9_999_999_999.99, 0), line(1, 0.01, 0), line(2, 0, 9_999_999_999.99), line(2, 0, 0.01)];
    await expect(run(() => service.importEntries([entry({ lines })], OPENING)))
      .rejects.toMatchObject({ message: 'El balance supera el máximo de un asiento (9.999.999.999,99)' });
    expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  describe('número provisional', () => {
    const prefix = 'IMP-abc-';

    it('numera sin leer el máximo y deja el aviso a Flujos para el número definitivo', async () => {
      const { service, tx } = build({ flow: true });
      const out = await run(() => service.importEntries([entry(), entry({ reference: 'B' })],
        { post: true, tx, source_type: 'import_journal', source_id: [1, 2], provisional_number_prefix: prefix }));
      expect(out.map((r) => r.entry_number)).toEqual(['IMP-abc-1', 'IMP-abc-2']);
      expect(tx.accounting_entries.findFirst).not.toHaveBeenCalled();
      expect(tx.workflow_outbox.create).not.toHaveBeenCalled();
    });

    it('la renumeración toma el candado antes de leer el máximo y avisa solo de los publicados', async () => {
      const renumbered = [
        { id: 902, entry_number: `AE-${year}-000009`, status: 'draft', entry_type: 'manual', store_id: 70, total_debit: 1 },
        { id: 901, entry_number: `AE-${year}-000008`, status: 'posted', entry_type: 'adjustment', store_id: 70, total_debit: 100 },
      ];
      const { service, tx } = build({ flow: true, renumbered, latest: `AE-${year}-000007` });
      const out = await run(() => service.renumberProvisionalEntries(tx, 5, prefix));
      expect(out).toEqual([
        { entry_id: 901, entry_number: `AE-${year}-000008` },
        { entry_id: 902, entry_number: `AE-${year}-000009` },
      ]);
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.accounting_entries.findFirst.mock.invocationCallOrder[0]);
      expect(tx.workflow_outbox.create).toHaveBeenCalledTimes(1);
      expect(tx.workflow_outbox.create.mock.calls[0][0].data.payload.business_id).toBe('901');
    });

    it('una contabilidad de otra organización no se numera', async () => {
      const { service, tx } = build();
      tx.$executeRaw.mockResolvedValue(0);
      await expect(run(() => service.renumberProvisionalEntries(tx, 99, prefix))).rejects.toMatchObject({ errorCode: 'ACC_FIND_003' });
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
  });

  it('reconoce el choque de número y no lo confunde con el del origen ni con otro error', () => {
    const p2002 = (fields: string[]) => ({ code: 'P2002', meta: { driverAdapterError: { cause: { constraint: { fields } } } } });
    expect(isEntryNumberConflict(p2002(['accounting_entity_id', 'entry_number']))).toBe(true);
    expect(isEntryNumberConflict({ code: 'P2010', message: 'Raw query failed. Code: `23505`. Key (accounting_entity_id, entry_number) already exists' })).toBe(true);
    expect(isEntryNumberConflict(p2002(['organization_id', 'source_type', 'source_id', 'accounting_entity_id']))).toBe(false);
    expect(isEntryNumberConflict({ code: 'P2010', message: 'column entry_number does not exist' })).toBe(false);
    expect(isEntryNumberConflict(new Error('entry_number'))).toBe(false);
  });

  it('los cuatro orígenes del importador tienen nombre en Asientos', () => {
    expect(['import_opening', 'import_opening_receivable', 'import_opening_payable', 'import_journal'].map((t) => SOURCE_TYPE_CATALOG[t]?.label))
      .toEqual(['Saldos iniciales (importación)', 'Cartera de apertura', 'Cartera de apertura', 'Asiento importado']);
  });
});
