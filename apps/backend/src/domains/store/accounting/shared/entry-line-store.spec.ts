import { RequestContextService } from '../../../../common/context/request-context.service';
import { AutoEntryService } from '../auto-entries/auto-entry.service';
import { JournalEntryFlowService } from '../journal-entries/journal-entry-flow.service';
import { entryLineStoreId } from './entry-line-store';

/**
 * F9 · M5a (F9-R5): every line of an entry carries its store. New lines copy
 * the header store unless they bring their own; an organization entry (header
 * without a store) leaves its lines without a store. Amounts, accounts and
 * `source_type` / `source_id` are written exactly as before.
 */
describe('entryLineStoreId (F9-R5)', () => {
  it('copies the header store when the line brings none', () => {
    expect(entryLineStoreId(null, 7)).toBe(7);
    expect(entryLineStoreId(undefined, 7)).toBe(7);
  });

  it('keeps the store of the line when it brings one', () => {
    expect(entryLineStoreId(3, 7)).toBe(3);
  });

  it('organization entry: no store on the header → no store on the line', () => {
    expect(entryLineStoreId(null, null)).toBeNull();
    expect(entryLineStoreId(undefined, undefined)).toBeNull();
  });
});

describe('AutoEntryService.postAutoEntry · store of each line (F9-R5)', () => {
  const buildTx = (header_store_id: number | null) => ({
    accounting_entities: {
      findFirst: jest.fn().mockResolvedValue({
        id: 95,
        scope: 'ORGANIZATION',
        store_id: null,
        organization_id: 1,
      }),
    },
    fiscal_periods: {
      findFirst: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ id: 8, status: 'open' }),
    },
    chart_of_accounts: {
      findMany: jest.fn().mockResolvedValue(
        ['1305', '4135', '2408'].map((code, i) => ({
          id: i + 1,
          code,
          accounting_entity_id: 95,
          accepts_entries: true,
        })),
      ),
    },
    accounting_entries: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }: any) => ({
        id: 5001,
        ...data,
        store_id: header_store_id,
      })),
    },
    // Sin cierre anual: el año admite asientos.
    fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    accounting_entry_lines: { createMany: jest.fn() },
    invoices: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    fiscal_transmissions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  });

  const buildPoster = () => {
    const service = new AutoEntryService(
      { withoutScope: jest.fn() } as any,
      { resolveForPosting: jest.fn() } as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    jest
      .spyOn(service as any, 'resolveEntryDate')
      .mockResolvedValue(new Date('2026-11-12T05:00:00.000Z'));
    return service;
  };

  const entry = (extra: Record<string, unknown> = {}) => ({
    source_type: 'invoice.validated',
    source_id: 2137,
    organization_id: 1,
    accounting_entity_id: 95,
    description: 'Invoice validated',
    lines: [
      { account_code: '1305', description: 'AR', debit_amount: 119, credit_amount: 0 },
      { account_code: '4135', description: 'Revenue', debit_amount: 0, credit_amount: 100 },
      { account_code: '2408', description: 'VAT', debit_amount: 0, credit_amount: 19 },
    ],
    ...extra,
  });

  it('store entry: every line carries the store of the header; amounts and source unchanged', async () => {
    const tx = buildTx(2);
    await buildPoster().postAutoEntry(entry({ store_id: 2 }) as any, tx as any);

    expect(tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        store_id: 2,
        source_type: 'invoice.validated',
        source_id: 2137,
      }),
    });
    const lines = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(lines).toHaveLength(3);
    expect(lines.map((l: any) => l.store_id)).toEqual([2, 2, 2]);
    expect(
      lines.map((l: any) => [l.account_id, Number(l.debit_amount), Number(l.credit_amount)]),
    ).toEqual([
      [1, 119, 0],
      [2, 0, 100],
      [3, 0, 19],
    ]);
  });

  it('a line that brings its own store keeps it; the rest copy the header (P2-3)', async () => {
    const tx = buildTx(null);
    const base = entry();
    await buildPoster().postAutoEntry(
      {
        ...base,
        lines: [
          { ...base.lines[0], store_id: 12 },
          { ...base.lines[1], store_id: 11 },
          base.lines[2],
        ],
      } as any,
      tx as any,
    );

    const lines = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(lines.map((l: any) => l.store_id)).toEqual([12, 11, null]);
  });

  it('organization entry (no store on the header): lines without store, never the first store', async () => {
    const tx = buildTx(null);
    await buildPoster().postAutoEntry(entry() as any, tx as any);

    const lines = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(lines.map((l: any) => l.store_id)).toEqual([null, null, null]);
  });
});

describe('JournalEntryFlowService.void · store of the reversal lines (F9-R5)', () => {
  it('the reversal keeps the store of each original line, or the header store for old lines', async () => {
    const entry = {
      id: 40,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      entry_number: 'MAN-2026-000001',
      entry_type: 'manual',
      status: 'posted',
      description: 'Ajuste',
      entry_date: new Date('2026-11-20T00:00:00.000Z'),
      fiscal_period_id: 4,
      fiscal_period: { id: 4, name: 'Noviembre 2026', status: 'open' },
      total_debit: 500,
      total_credit: 500,
      accounting_entry_lines: [
        // Line written before M5a: no store of its own.
        { account_id: 1, description: 'Caja', debit_amount: 500, credit_amount: 0, store_id: null },
        { account_id: 2, description: null, debit_amount: 0, credit_amount: 500, store_id: 2 },
      ],
    };
    const tx: any = {
      accounting_entries: {
        update: jest.fn().mockResolvedValue({ ...entry, status: 'voided' }),
        findFirst: jest.fn().mockResolvedValue({ entry_number: 'AE-2026-000041' }),
        create: jest.fn().mockResolvedValue({ id: 41, entry_number: 'AE-2026-000042' }),
      },
      accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
      bank_reconciliation_matches: { findFirst: jest.fn().mockResolvedValue(null) },
      bank_reconciliation_adjustments: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma: any = {
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(entry) },
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    };
    const fiscalScope = { getFiscalScope: jest.fn().mockResolvedValue('STORE') };
    const service = new JournalEntryFlowService(prisma, fiscalScope as never);

    await RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
      () => service.void(40),
    );

    const lines = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(lines.map((l: any) => l.store_id)).toEqual([2, 2]);
    expect(lines.map((l: any) => [l.debit_amount, l.credit_amount])).toEqual([
      [0, 500],
      [500, 0],
    ]);
  });
});

describe('AutoEntryService.onStockTransferCompleted · transfer between stores (F9-R5)', () => {
  const build = () => {
    const service = new AutoEntryService(
      {} as any,
      {} as any,
      {
        isIntercompanyTransfer: jest.fn().mockResolvedValue(false),
        getFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
      } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockImplementation(async (...args: any[]) => ({
        account_code: args[1],
        description: args[2],
        debit_amount: args[3],
        credit_amount: args[4],
      }));
    const createAutoEntry = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, createAutoEntry };
  };
  const transfer = {
    transfer_id: 70,
    transfer_number: 'TR-0070',
    organization_id: 1,
    from_location_id: 1,
    to_location_id: 2,
    total_cost: 300,
  };

  it('Norte → Sur: the header carries no store («Sin establecimiento»), amounts unchanged', async () => {
    const { service, createAutoEntry } = build();
    await service.onStockTransferCompleted({
      ...transfer,
      store_id: 11,
      from_store_id: 11,
      to_store_id: 12,
    });
    const arg = createAutoEntry.mock.calls[0][0];
    expect(arg.store_id).toBeUndefined();
    expect(arg).toMatchObject({ source_type: 'stock_transfer', source_id: 70 });
    expect(arg.lines.map((l: any) => [l.debit_amount, l.credit_amount])).toEqual([
      [300, 0],
      [0, 300],
    ]);
    // P2-3: destination line in Sur, origin line in Norte.
    expect(arg.lines.map((l: any) => l.store_id)).toEqual([12, 11]);
  });

  it('between locations of the same store: keeps the store (previous behavior)', async () => {
    const { service, createAutoEntry } = build();
    await service.onStockTransferCompleted({
      ...transfer,
      store_id: 11,
      from_store_id: 11,
      to_store_id: 11,
    });
    expect(createAutoEntry.mock.calls[0][0].store_id).toBe(11);
    expect(
      createAutoEntry.mock.calls[0][0].lines.map((l: any) => l.store_id),
    ).toEqual([undefined, undefined]);
  });
});
