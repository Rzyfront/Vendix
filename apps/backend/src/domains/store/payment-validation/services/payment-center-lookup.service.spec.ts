import { mockRequestContext } from 'src/testing/prisma-mock';
import { PaymentCenterLookupService } from './payment-center-lookup.service';

describe('PaymentCenterLookupService.bankAccounts (QUI-1197)', () => {
  afterEach(() => jest.restoreAllMocks());

  function build(rows: any[]) {
    const prisma: any = { bank_accounts: { findMany: jest.fn(async () => rows) } };
    return { service: new PaymentCenterLookupService(prisma), prisma };
  }

  it('lists active accounts visible to the store and exposes only the last 4 digits', async () => {
    mockRequestContext({ store_id: 100, organization_id: 1 });
    const { service, prisma } = build([
      { id: 3, name: 'Principal', bank_name: 'Bancolombia', account_number: '123-456789-01' },
      { id: 4, name: 'Caja menor', bank_name: null, account_number: '' },
    ]);

    const result = await service.bankAccounts();

    expect(result).toEqual([
      { id: 3, name: 'Principal', bank_name: 'Bancolombia', last4: '9-01' },
      { id: 4, name: 'Caja menor', bank_name: null, last4: null },
    ]);
    expect(JSON.stringify(result)).not.toContain('123-456789');
    const where = prisma.bank_accounts.findMany.mock.calls[0][0].where;
    expect(where.status).toBe('active');
    expect(where.OR).toEqual([
      { store_id: 100 },
      { organization_id: 1, store_id: null, available_in_all_stores: true },
      { store_assignments: { some: { store_id: 100 } } },
    ]);
  });

  it('without organization context only own and assigned accounts are listed', async () => {
    mockRequestContext({ store_id: 100, organization_id: undefined });
    const { service, prisma } = build([]);

    await service.bankAccounts();

    expect(prisma.bank_accounts.findMany.mock.calls[0][0].where.OR).toEqual([
      { store_id: 100 },
      { store_assignments: { some: { store_id: 100 } } },
    ]);
  });

  it('fails without store context', async () => {
    mockRequestContext({ store_id: undefined });
    const { service, prisma } = build([]);

    await expect(service.bankAccounts()).rejects.toMatchObject({ errorCode: 'STORE_CONTEXT_001' });
    expect(prisma.bank_accounts.findMany).not.toHaveBeenCalled();
  });
});
