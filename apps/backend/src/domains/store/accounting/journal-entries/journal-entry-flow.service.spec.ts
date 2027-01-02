import { RequestContextService } from '../../../../common/context/request-context.service';
import { JournalEntryFlowService, resolveVoidPlacement } from './journal-entry-flow.service';
import { ADJUSTMENT_SOURCE, ROUNDING_SOURCE } from '../bank-reconciliation/statement-causes.util';

/**
 * FQ3 r2 · P2-2: `void` now delegates to the shared `voidEntryWithReversal`
 * (also used by «Revertir aprobación» de nómina). Pins that the manual
 * «Anular» keeps its behaviour: original voided, reversal posted with debits
 * and credits swapped and the next AE number of the entity.
 */
describe('JournalEntryFlowService.void', () => {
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
      { account_id: 1, description: 'Caja', debit_amount: 500, credit_amount: 0 },
      { account_id: 2, description: null, debit_amount: 0, credit_amount: 500 },
    ],
  };

  it('voids the entry and posts its reversal with swapped lines', async () => {
    const year = new Date().getFullYear();
    const tx: any = {
      accounting_entries: {
        update: jest.fn().mockResolvedValue({ ...entry, status: 'voided' }),
        findFirst: jest.fn().mockResolvedValue({ entry_number: `AE-${year}-000041` }),
        create: jest.fn().mockResolvedValue({ id: 41, entry_number: `AE-${year}-000042` }),
      },
      accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
      bank_reconciliation_matches: { findFirst: jest.fn().mockResolvedValue(null) },
      bank_reconciliation_adjustments: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma: any = {
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(entry) },
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    };
    // F1 · T1.3: the flow reads fiscal_scope for the store filter.
    const fiscalScope = { getFiscalScope: jest.fn().mockResolvedValue('STORE') };
    const service = new JournalEntryFlowService(prisma, fiscalScope as never);

    await RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
      () => service.void(40),
    );

    expect(tx.accounting_entries.update).toHaveBeenCalledWith({
      where: { id: 40 },
      data: { status: 'voided' },
    });
    expect(tx.accounting_entries.findFirst).toHaveBeenCalledWith({
      where: {
        organization_id: 1,
        accounting_entity_id: 77,
        entry_number: { startsWith: `AE-${year}-` },
      },
      orderBy: { entry_number: 'desc' },
    });
    expect(tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        entry_number: `AE-${year}-000042`,
        entry_type: 'manual',
        status: 'posted',
        fiscal_period_id: 4,
        description: 'Reversal of MAN-2026-000001: Ajuste',
        source_type: 'reversal',
        source_id: 40,
        total_debit: 500,
        total_credit: 500,
        created_by_user_id: 9,
        posted_by_user_id: 9,
      }),
    });
    expect(tx.accounting_entry_lines.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ entry_id: 41, account_id: 1, description: 'Reversal: Caja', debit_amount: 0, credit_amount: 500 }),
        expect.objectContaining({ entry_id: 41, account_id: 2, description: 'Reversal:', debit_amount: 500, credit_amount: 0 }),
      ],
    });
  });
});

/**
 * FQ6 · RQ6.2 (C-02) and RQ6.10 (P-FQ6.2 B · Q39 · DT-77).
 */
describe('JournalEntryFlowService.void · FQ6', () => {
  const ctx = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_owner: false,
    is_super_admin: false,
  };

  const baseEntry = (overrides: Record<string, unknown> = {}) => ({
    id: 70,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    entry_number: 'MAN-2027-000010',
    entry_type: 'manual',
    status: 'posted',
    description: 'Anticipo',
    entry_date: new Date('2027-01-15T00:00:00.000Z'),
    fiscal_period_id: 1,
    fiscal_period: { id: 1, name: 'Enero 2027', status: 'open' },
    total_debit: 100,
    total_credit: 100,
    accounting_entry_lines: [
      {
        account_id: 1,
        description: 'Caja',
        debit_amount: 100,
        credit_amount: 0,
        third_party_id: 5,
        third_party_type: 'customer',
        third_party_name: 'Ana Pérez',
        third_party_tax_id: '52123456',
      },
      { account_id: 2, description: null, debit_amount: 0, credit_amount: 100 },
    ],
    ...overrides,
  });

  const build = (entry: any, opts: { declaration?: any; open_period?: any } = {}) => {
    const tx: any = {
      accounting_entries: {
        update: jest.fn().mockResolvedValue({ ...entry, status: 'voided' }),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 71, entry_number: 'AE-2027-000001' }),
      },
      accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
      bank_reconciliation_matches: { findFirst: jest.fn().mockResolvedValue(null) },
      bank_reconciliation_adjustments: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma: any = {
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(entry) },
      tax_declaration_drafts: { findFirst: jest.fn().mockResolvedValue(opts.declaration ?? null) },
      fiscal_periods: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            opts.open_period === undefined ? { id: 3, name: 'Marzo 2027' } : opts.open_period,
          ),
      },
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    };
    const fiscalScope = { getFiscalScope: jest.fn().mockResolvedValue('STORE') };
    return {
      tx,
      prisma,
      service: new JournalEntryFlowService(prisma, fiscalScope as never),
    };
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(new Date('2027-03-10T15:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('the reversal copies the third party of every line and nets the $100 entry to $0', async () => {
    const { tx, service } = build(baseEntry());

    await RequestContextService.run(ctx, () => service.void(70));

    const reversal_lines = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(reversal_lines[0]).toEqual(
      expect.objectContaining({
        account_id: 1,
        debit_amount: 0,
        credit_amount: 100,
        third_party_id: 5,
        third_party_type: 'customer',
        third_party_name: 'Ana Pérez',
        third_party_tax_id: '52123456',
      }),
    );
    expect(reversal_lines[1]).toEqual(
      expect.objectContaining({ account_id: 2, debit_amount: 100, credit_amount: 0, third_party_id: null }),
    );
    // Open month: the reversal stays in the same period.
    expect(tx.accounting_entries.create.mock.calls[0][0].data.fiscal_period_id).toBe(1);
  });

  it('FV2 · TV2: the void reason given in Vex stays in the reversal description', async () => {
    const { tx, service } = build(baseEntry());

    await RequestContextService.run(ctx, () =>
      service.void(70, { reason: 'Venta registrada dos veces' }),
    );

    expect(tx.accounting_entries.create.mock.calls[0][0].data.description).toBe(
      'Reversal of MAN-2027-000010: Anticipo Motivo: Venta registrada dos veces',
    );
  });

  it('without a reason the reversal description stays as before', async () => {
    const { tx, service } = build(baseEntry());

    await RequestContextService.run(ctx, () => service.void(70));

    expect(tx.accounting_entries.create.mock.calls[0][0].data.description).toBe(
      'Reversal of MAN-2027-000010: Anticipo',
    );
  });

  it('closed month of the same year, declaration not presented: reversal booked in the open period', async () => {
    const { tx, prisma, service } = build(
      baseEntry({ fiscal_period: { id: 1, name: 'Enero 2027', status: 'closed' } }),
    );

    await RequestContextService.run(ctx, () => service.void(70));

    expect(prisma.tax_declaration_drafts.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          accounting_entity_id: 77,
          status: { in: ['submitted', 'accepted', 'paid'] },
        }),
      }),
    );
    const data = tx.accounting_entries.create.mock.calls[0][0].data;
    expect(data.fiscal_period_id).toBe(3);
    expect(data.entry_date).toEqual(new Date('2027-03-10T15:00:00.000Z'));
    expect(data.description).toBe(
      'Reversal of MAN-2027-000010: Anticipo (registrada en Marzo 2027: Enero 2027 está cerrado)',
    );
    expect(tx.accounting_entries.update).toHaveBeenCalledWith({
      where: { id: 70 },
      data: { status: 'voided' },
    });
  });

  it('closed month whose declaration was presented: «Requiere decisión del contador», nothing written', async () => {
    const { tx, service } = build(
      baseEntry({ fiscal_period: { id: 1, name: 'Enero 2027', status: 'closed' } }),
      {
        declaration: {
          declaration_type: 'vat',
          period_start: new Date('2027-01-01T00:00:00.000Z'),
          period_end: new Date('2027-02-28T00:00:00.000Z'),
        },
      },
    );

    await expect(RequestContextService.run(ctx, () => service.void(70))).rejects.toMatchObject({
      message: expect.stringContaining(
        'Requiere decisión del contador: el asiento MAN-2027-000010 es de Enero 2027, un mes cerrado, y la declaración de IVA del 01/01/2027 al 28/02/2027 ya se presentó.',
      ),
    });
    expect(tx.accounting_entries.update).not.toHaveBeenCalled();
    expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  it('closed month of another year: «Requiere decisión del contador», nothing written', async () => {
    const { tx, prisma, service } = build(
      baseEntry({
        entry_date: new Date('2026-12-15T00:00:00.000Z'),
        fiscal_period: { id: 12, name: 'Diciembre 2026', status: 'closed' },
      }),
    );

    await expect(RequestContextService.run(ctx, () => service.void(70))).rejects.toMatchObject({
      message: expect.stringContaining(
        'Requiere decisión del contador: el asiento MAN-2027-000010 es de Diciembre 2026, un mes cerrado de 2026.',
      ),
    });
    expect(prisma.tax_declaration_drafts.findFirst).not.toHaveBeenCalled();
    expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  it('closed month without an open period today: blocks with the way out', async () => {
    const { tx, service } = build(
      baseEntry({ fiscal_period: { id: 1, name: 'Enero 2027', status: 'closed' } }),
      { open_period: null },
    );

    await expect(RequestContextService.run(ctx, () => service.void(70))).rejects.toMatchObject({
      message: expect.stringContaining('Crea o abre el periodo del mes actual'),
    });
    expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  });
});

describe('resolveVoidPlacement · mes abierto', () => {
  const entry = {
    id: 90,
    entry_number: 'AE-2027-000090',
    entry_date: new Date('2027-01-15T00:00:00.000Z'),
    accounting_entity_id: 77,
    fiscal_period_id: 1,
    fiscal_period: { id: 1, name: 'Enero 2027', status: 'open' },
    total_debit: 100,
  };
  const db = { tax_declaration_drafts: { findFirst: jest.fn() }, fiscal_periods: { findFirst: jest.fn() } };
  const placed = (source_type: string | null) =>
    resolveVoidPlacement({ ...entry, source_type } as never, db as never, new Date('2027-03-10T15:00:00.000Z'));

  it.each([ADJUSTMENT_SOURCE, ROUNDING_SOURCE])('un asiento de conciliación (%s) se revierte en su mismo periodo y fecha', async (source) => {
    expect(await placed(source)).toEqual({ fiscal_period_id: 1, entry_date: entry.entry_date });
  });

  it.each([null, 'inventory.adjusted'])('los demás (%s) siguen como «Anular»: sin otro lugar', async (source) => {
    expect(await placed(source)).toBeNull();
  });
});

describe('JournalEntryFlowService.post · rechazos en español', () => {
  const draft = {
    id: 40,
    status: 'draft',
    total_debit: 500,
    total_credit: 500,
    fiscal_period: { id: 4, name: 'Noviembre 2026', status: 'open' },
  };
  const post = (over: Record<string, unknown>) => {
    const prisma: any = {
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue({ ...draft, ...over }),
      },
      $transaction: jest.fn(),
    };
    const fiscalScope = { getFiscalScope: jest.fn().mockResolvedValue('STORE') };
    const service = new JournalEntryFlowService(prisma, fiscalScope as never);
    const result = RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
      () => service.post(40),
    );
    return { result, prisma };
  };

  it('periodo cerrado: 409 con código propio y el nombre del periodo', async () => {
    const { result, prisma } = post({
      fiscal_period: { id: 4, name: 'Noviembre 2026', status: 'closed' },
    });
    const error: any = await result.catch((e: unknown) => e);
    expect(error.errorCode).toBe('FISCAL_PERIOD_NOT_OPEN');
    expect(error.getStatus()).toBe(409);
    expect(error.message).toContain('Noviembre 2026');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('ya contabilizado y descuadrado también se explican en español', async () => {
    await expect(post({ status: 'posted' }).result).rejects.toThrow(
      'Solo se contabilizan asientos en borrador y este está contabilizado.',
    );
    await expect(post({ total_credit: 400 }).result).rejects.toThrow(
      'El asiento no cuadra',
    );
  });
});
