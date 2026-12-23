import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-576 — venta POS de contado a un cliente agente retenedor.
 *
 * Decisión del dueño (1-dic-2026): el POS SÍ retiene de contado. Cobra el
 * neto (total − retención) y la retención es un anticipo de impuesto (activo
 * 1355xx). El asiento de `payment.received` (rama sin factura) queda:
 *   DR caja (neto) + DR 1355 (retención) = CR ingreso + CR IVA (bruto).
 *
 * Defecto 2: el `account_code` por concepto (`withholding_concepts`) guarda la
 * cuenta del RETENEDOR (pasivo 2365/2367/2368). Sólo aplica a los roles de
 * pasivo (`practiced`, `self`); la sufrida va siempre por su mapping de activo.
 */
describe('AutoEntryService — retención sufrida en venta POS de contado (QUI-576)', () => {
  const MAPPINGS: Record<string, string> = {
    'payment.received.cash': '110505',
    'payment.received.revenue': '413595',
    'payment.received.vat_payable': '240802',
    'payment.received.sales_discount': '417505',
    'payment.received.shipping_income': '414505',
    'payment.received.tip_payable': '238005',
    'withholding.suffered.retefuente_receivable': '135515',
    'withholding.suffered.reteiva_receivable': '135517',
    'withholding.suffered.reteica_receivable': '135518',
    'withholding.practiced.retefuente_payable': '236525',
    'withholding.self.retefuente_payable': '236575',
  };

  const build = () => {
    const prisma = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      // Toda cuenta consultada "existe" en el PUC: así el test prueba que la
      // sufrida ignora el override por su ROL, no porque la cuenta no exista.
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      withoutScope: jest.fn().mockReturnValue({
        accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    };
    const mapping = {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        MAPPINGS[key] ? { account_code: MAPPINGS[key], source: 'default' } : null,
      ),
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
    return { service, create, prisma };
  };

  // El concepto trae la cuenta de GRUPO del retenedor (dato real del ticket:
  // RETCOMP-025 → 2365, RETEIVA-15 → 2367, RETEICABOG-966 → 2368).
  const suffered = (
    type: 'retefuente' | 'reteiva' | 'reteica',
    concept_code: string,
    account_code: string,
    amount: number,
  ) => ({
    withholding_type: type,
    concept_code,
    rate: 0,
    base: 0,
    amount,
    role: 'suffered' as const,
    account_role: `withholding.suffered.${type}_receivable`,
    account_code,
  });

  const cents = (n: number) => Math.round(n * 100);
  const totals = (lines: any[]) => {
    const real = lines.filter(Boolean);
    return {
      debit: real.reduce((sum, line) => sum + cents(line.debit_amount), 0),
      credit: real.reduce((sum, line) => sum + cents(line.credit_amount), 0),
    };
  };

  it('caso del ticket: DR caja (neto) + DR 1355xx = CR ingreso + CR IVA, descuadre 0', async () => {
    const { service, create } = build();
    // Venta de 2.616.810 (2.199.000 + IVA 417.810) con descuento 0 y
    // retención 138.976,80: el POS cobra 2.477.833,20.
    const breakdown = [
      suffered('retefuente', 'RETCOMP-025', '2365', 54975),
      suffered('reteiva', 'RETEIVA-15', '2367', 62671.5),
      suffered('reteica', 'RETEICABOG-966', '2368', 21330.3),
    ];

    await service.onPaymentReceived({
      payment_id: 532,
      organization_id: 6,
      store_id: 10,
      order_id: undefined,
      order_number: 'POS-2026-0105',
      payment_method: 'Efectivo',
      amount: 2477833.2,
      subtotal_amount: 2199000,
      tax_amount: 417810,
      discount_amount: 0,
      withholding_breakdown: breakdown as any,
    });

    const lines = (create.mock.calls[0][0] as any).lines.filter(Boolean);
    expect(totals(lines)).toEqual({
      debit: cents(2616810),
      credit: cents(2616810),
    });
    // Las tres retenciones van al ACTIVO del mapping, nunca al pasivo del concepto.
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '135515', debit_amount: 54975 }),
        expect.objectContaining({ account_code: '135517', debit_amount: 62671.5 }),
        expect.objectContaining({ account_code: '135518', debit_amount: 21330.3 }),
      ]),
    );
    expect(
      lines.some((line: any) => ['2365', '2367', '2368'].includes(line.account_code)),
    ).toBe(false);
  });

  it('con descuento, flete y propina: DR caja (neto) + DR descuento + DR 1355 = CR ingreso + CR flete + CR IVA + CR propina', async () => {
    const { service, create } = build();
    // Base 100.000 con descuento de base 10.000, IVA post-descuento 17.100,
    // flete 5.000 y propina 2.000 ⇒ total 114.100. Retención 2.500 ⇒ el POS
    // cobra 111.600.
    await service.onPaymentReceived({
      payment_id: 533,
      organization_id: 6,
      store_id: 10,
      order_id: undefined,
      order_number: 'POS-2026-0106',
      payment_method: 'Efectivo',
      amount: 111600,
      subtotal_amount: 100000,
      tax_amount: 17100,
      discount_amount: 10000,
      shipping_amount: 5000,
      tip_amount: 2000,
      withholding_breakdown: [
        suffered('retefuente', 'RETCOMP-025', '2365', 2500),
      ] as any,
    });

    const lines = (create.mock.calls[0][0] as any).lines.filter(Boolean);
    expect(totals(lines)).toEqual({
      debit: cents(124100),
      credit: cents(124100),
    });
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '110505', debit_amount: 111600 }),
        expect.objectContaining({ account_code: '417505', debit_amount: 10000 }),
        expect.objectContaining({ account_code: '135515', debit_amount: 2500 }),
        expect.objectContaining({ account_code: '413595', credit_amount: 100000 }),
        expect.objectContaining({ account_code: '414505', credit_amount: 5000 }),
        expect.objectContaining({ account_code: '240802', credit_amount: 17100 }),
        expect.objectContaining({ account_code: '238005', credit_amount: 2000 }),
      ]),
    );
  });

  describe('resolveWithholdingLines — override de cuenta por rol', () => {
    const line = (role: 'practiced' | 'suffered' | 'self', account_code: string | null) => ({
      withholding_type: 'retefuente' as const,
      concept_code: 'RTE-HON',
      rate: 0.1,
      base: 1000,
      amount: 100,
      role,
      account_role: `withholding.${role}.retefuente_${role === 'suffered' ? 'receivable' : 'payable'}`,
      account_code,
    });

    const resolve = (service: AutoEntryService, item: any, side: 'debit' | 'credit') =>
      (service as any).resolveWithholdingLines({
        organization_id: 1,
        store_id: 2,
        breakdown: [item],
        side,
        self_only: item.role === 'self',
      });

    it('practiced: respeta el override del concepto (236515 honorarios)', async () => {
      const { service } = build();
      const [out] = await resolve(service, line('practiced', '236515'), 'credit');
      expect(out).toMatchObject({ account_code: '236515', credit_amount: 100 });
    });

    it('self (autorretención, pasivo): IGNORA el override del concepto y usa la llave withholding.self (L1)', async () => {
      const { service } = build();
      const [out] = await resolve(service, line('self', '236540'), 'credit');
      expect(out).toMatchObject({ account_code: '236575', credit_amount: 100 });
    });

    it('suffered: IGNORA el override (pasivo del retenedor) y usa el activo del mapping', async () => {
      const { service, prisma } = build();
      const [out] = await resolve(service, line('suffered', '2365'), 'debit');
      expect(out).toMatchObject({ account_code: '135515', debit_amount: 100 });
      // Ni siquiera consulta el PUC por la cuenta del concepto.
      expect(prisma.chart_of_accounts.findFirst).not.toHaveBeenCalled();
    });

    it('practiced sin override: cae al mapping de pasivo', async () => {
      const { service } = build();
      const [out] = await resolve(service, line('practiced', null), 'credit');
      expect(out).toMatchObject({ account_code: '236525', credit_amount: 100 });
    });
  });
});
