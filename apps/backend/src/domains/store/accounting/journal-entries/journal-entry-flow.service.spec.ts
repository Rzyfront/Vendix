import { RequestContextService } from '../../../../common/context/request-context.service';
import { JournalEntryFlowService } from './journal-entry-flow.service';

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
    fiscal_period_id: 4,
    total_debit: 500,
    total_credit: 500,
    accounting_entry_lines: [
      { account_id: 1, description: 'Caja', debit_amount: 500, credit_amount: 0 },
      { account_id: 2, description: null, debit_amount: 0, credit_amount: 500 },
    ],
  };

  it('voids the entry and posts its reversal with swapped lines', async () => {
    const tx: any = {
      accounting_entries: {
        update: jest.fn().mockResolvedValue({ ...entry, status: 'voided' }),
        findFirst: jest.fn().mockResolvedValue({ entry_number: 'AE-2026-000041' }),
        create: jest.fn().mockResolvedValue({ id: 41, entry_number: 'AE-2026-000042' }),
      },
      accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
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

    const year = new Date().getFullYear();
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
        { entry_id: 41, account_id: 1, description: 'Reversal: Caja', debit_amount: 0, credit_amount: 500 },
        { entry_id: 41, account_id: 2, description: 'Reversal:', debit_amount: 500, credit_amount: 0 },
      ],
    });
  });
});
