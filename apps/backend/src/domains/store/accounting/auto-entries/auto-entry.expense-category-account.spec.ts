import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * C4 — an expense category can carry its own PUC account. The automatic
 * entries of its expenses (approved, refunded, cancelled) post the expense
 * line to that account; without it (or if it stopped being a usable
 * auxiliary) they fall back to the editable mapping. Entries always balance.
 */
describe('AutoEntryService · cuenta propia de la categoría de gasto (C4)', () => {
  type Account = { code: string; name: string; is_active: boolean; accepts_entries: boolean };
  const PUC: Account[] = [
    { code: '513530', name: 'Energía Eléctrica', is_active: true, accepts_entries: true },
    { code: '5135', name: 'Servicios', is_active: true, accepts_entries: false },
    { code: '413505', name: 'Venta de Mercancías', is_active: true, accepts_entries: true },
  ];

  const build = (category_account_code: string | null) => {
    const db = {
      expenses: {
        findFirst: jest.fn().mockResolvedValue({
          expense_categories:
            category_account_code === undefined
              ? null
              : { account_code: category_account_code },
        }),
      },
      chart_of_accounts: {
        findFirst: jest.fn(async ({ where }: any) =>
          PUC.find((a) => a.code === where.code) ?? null,
        ),
      },
    };
    const prisma = { withoutScope: () => db };
    const mapping = {
      getMapping: jest.fn(async (_o: number, key: string) => {
        const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
        return code ? { account_code: code, source: 'default' } : null;
      }),
    };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, create, db };
  };

  const base = { expense_id: 7, organization_id: 1, store_id: 3, amount: 120000 };
  const balanced = (lines: any[]) =>
    lines.reduce((s, l) => s + l.debit_amount, 0) ===
    lines.reduce((s, l) => s + l.credit_amount, 0);

  it('gasto aprobado: débito a la cuenta de la categoría, crédito a proveedores', async () => {
    const { service, create, db } = build('513530');
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(db.expenses.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7 } }),
    );
    expect(lines[0]).toMatchObject({ account_code: '513530', debit_amount: 120000 });
    expect(lines[1]).toMatchObject({ account_code: '220505', credit_amount: 120000 });
    expect(balanced(lines)).toBe(true);
  });

  it('sin cuenta en la categoría usa el mapeo por defecto (auxiliar 519595)', async () => {
    const { service, create } = build(null);
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0]).toMatchObject({ account_code: '519595', debit_amount: 120000 });
  });

  it.each([
    ['de agrupación', '5135'],
    ['de otra clase (ingreso)', '413505'],
    ['que ya no existe en el PUC', '519999'],
  ])('cuenta de categoría %s: el asiento cae al mapeo y no se pierde', async (_c, code) => {
    const { service, create } = build(code);
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0].account_code).toBe('519595');
    expect(balanced(lines)).toBe(true);
  });

  it('cancelación y reembolso reversan contra la misma cuenta de la categoría', async () => {
    const cancelled = build('513530');
    await cancelled.service.onExpenseCancelled(base);
    const c = (cancelled.create.mock.calls[0][0] as any).lines;
    expect(c[1]).toMatchObject({ account_code: '513530', credit_amount: 120000 });
    expect(balanced(c)).toBe(true);

    const refunded = build('513530');
    await refunded.service.onExpenseRefunded(base);
    const approvalReversal = (refunded.create.mock.calls[1][0] as any).lines;
    expect(approvalReversal[1]).toMatchObject({ account_code: '513530', debit_amount: 120000 });
    expect(balanced(approvalReversal)).toBe(true);
  });
});
