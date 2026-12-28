import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * Every flow that posts withholding lines passes the id of its source
 * document, so a concept account that is not usable leaves a persistent notice
 * (`DETECTED_ENTITY_ACCOUNT_FALLBACK`) instead of falling to the mapping
 * silently.
 */
describe('AutoEntryService · aviso de la cuenta del concepto de retención en todos los flujos', () => {
  const build = () => {
    const findFirst = jest.fn(async ({ where }: any) => ({
      id: 1,
      code: where.code,
      name: where.code,
      is_active: true,
      accepts_entries: true,
    }));
    const chart_of_accounts = { findFirst };
    const recordSkip = jest.fn();
    const service = new AutoEntryService(
      {
        chart_of_accounts,
        withoutScope: () => ({
          chart_of_accounts,
          invoice_items: { findMany: jest.fn().mockResolvedValue([]) },
          invoices: { findFirst: jest.fn().mockResolvedValue(null) },
          accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
          accounts_payable: { findFirst: jest.fn().mockResolvedValue(null) },
          purchase_order_receptions: { findMany: jest.fn().mockResolvedValue([]) },
        }),
      } as any,
      {
        resolveForPosting: jest.fn(async (_o: number, key: string) => {
          const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
          return code ? { account_code: code, source: 'default' } : null;
        }),
      } as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip } as any,
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, create, recordSkip };
  };

  // reteica concept holding a retefuente account: never usable.
  const practiced = [
    {
      withholding_type: 'reteica',
      concept_code: 'RTE_X',
      rate: 0.01,
      base: 1000000,
      amount: 10000,
      role: 'practiced',
      account_role: 'withholding.practiced.reteica_payable',
      account_code: '236525',
    },
  ] as any;
  const suffered = [
    {
      withholding_type: 'retefuente',
      concept_code: 'RTE_Y',
      rate: 0.01,
      base: 1000000,
      amount: 10000,
      role: 'suffered',
      account_role: 'withholding.suffered.retefuente_receivable',
      account_code: null,
    },
  ] as any;

  const base = { organization_id: 1, store_id: 2 };

  const flows: Array<{
    name: string;
    run: (s: any) => Promise<unknown>;
    source_id: number;
  }> = [
    {
      name: 'onSupportDocumentAccepted',
      source_id: 71,
      run: (s) =>
        s.onSupportDocumentAccepted({
          ...base,
          invoice_id: 71,
          subtotal: 1000000,
          tax_amount: 0,
          total: 1000000,
          withholding_breakdown: practiced,
        }),
    },
    {
      name: 'onPurchaseOrderPayment',
      source_id: 72,
      run: (s) =>
        s.onPurchaseOrderPayment({
          ...base,
          purchase_order_id: 72,
          amount: 1000000,
          payment_method: 'cash',
          withholding_breakdown: practiced,
        }),
    },
    {
      name: 'onApPaymentRegistered',
      source_id: 73,
      run: (s) =>
        s.onApPaymentRegistered({
          ...base,
          ap_id: 5,
          ap_payment_id: 73,
          amount: 1000000,
          user_id: 1,
          withholding_breakdown: practiced,
        }),
    },
    {
      name: 'onLateWithholdingAbsorbed',
      source_id: 74,
      run: (s) =>
        s.onLateWithholdingAbsorbed({
          ...base,
          late_withholding_id: 74,
          purchase_order_id: 9,
          amount: 10000,
          withholding_breakdown: practiced,
        }),
    },
  ];

  it.each(flows)(
    'compra · $name deja aviso en la bandeja con el id del documento origen',
    async ({ run, source_id }) => {
      const { service, recordSkip } = build();
      await run(service);
      expect(recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
          source_type: 'withholding.practiced.reteica_payable.fallback',
          source_id,
        }),
      );
    },
  );

  const sale_flows: Array<{
    name: string;
    run: (s: any) => Promise<unknown>;
    source_id: number;
  }> = [
    {
      name: 'onInvoiceValidated',
      source_id: 81,
      run: (s) =>
        s.onInvoiceValidated({
          ...base,
          invoice_id: 81,
          subtotal: 1000000,
          tax_amount: 0,
          total: 1000000,
          withholding_breakdown: suffered,
        }),
    },
    {
      name: 'onPaymentReceived',
      source_id: 82,
      run: (s) =>
        s.onPaymentReceived({
          ...base,
          payment_id: 82,
          amount: 1000000,
          subtotal_amount: 1000000,
          payment_method: 'cash',
          withholding_breakdown: suffered,
        }),
    },
    {
      name: 'onPaymentReceived (recaudo de ruta)',
      source_id: 83,
      run: (s) =>
        s.onPaymentReceived({
          ...base,
          payment_id: 83,
          amount: 1000000,
          subtotal_amount: 1000000,
          payment_method: 'cash',
          route_collection: true,
          withholding_breakdown: suffered,
        }),
    },
    {
      name: 'onCreditSaleCreated',
      source_id: 84,
      run: (s) =>
        s.onCreditSaleCreated({
          ...base,
          order_id: 84,
          subtotal_amount: 1000000,
          tax_amount: 0,
          total_amount: 1000000,
          withholding_breakdown: suffered,
        }),
    },
    {
      name: 'onRefundCompleted',
      source_id: 85,
      run: (s) =>
        s.onRefundCompleted({
          ...base,
          refund_id: 85,
          amount: 1000000,
          effective_channel: 'cash',
          withholding_reversal: suffered,
        }),
    },
    {
      name: 'onInstallmentWithholdingApplied',
      source_id: 86,
      run: (s) =>
        s.onInstallmentWithholdingApplied({
          ...base,
          store_id: 2,
          payment_id: 86,
          order_id: 9,
          credit_number: 'C-1',
          breakdown: { retefuente: 10000 },
        }),
    },
  ];

  it.each(sale_flows)(
    'venta · $name pasa el id del documento origen a la decisión de la cuenta',
    async ({ run, source_id }) => {
      const { service } = build();
      jest
        .spyOn(service as any, 'findPriorSaleRecognition')
        .mockResolvedValue(null);
      const spy = jest
        .spyOn(service as any, 'resolveWithholdingLines')
        .mockResolvedValue([]);
      await run(service);
      expect(spy).toHaveBeenCalled();
      for (const call of spy.mock.calls) {
        expect((call[0] as any).source_id).toBe(source_id);
      }
    },
  );
});
