import { InvoicingService } from './invoicing.service';

describe('InvoicingService.remove — borrador de nota crédito (QUI-1370)', () => {
  const setup = (invoice_type: string) => {
    const calls: string[] = [];
    const tx = {
      credit_note_refund_answers: {
        deleteMany: jest.fn(async () => { calls.push('answers'); }),
      },
      invoices: { delete: jest.fn(async () => { calls.push('invoice'); }) },
    };
    const service = Object.create(InvoicingService.prototype);
    Object.assign(service, {
      logger: { log: jest.fn() },
      findOne: jest.fn(async () => ({ id: 20, status: 'draft', invoice_type, organization_id: 1 })),
      assertFiscalPeriodOpen: jest.fn(async () => undefined),
      prisma: { withoutScope: () => ({ $transaction: (run: (t: typeof tx) => unknown) => run(tx) }) },
    });
    return { service, tx, calls };
  };

  it('borra primero lo que se respondió sobre los reembolsos', async () => {
    const { service, tx, calls } = setup('credit_note');
    await service.remove(20);
    expect(tx.credit_note_refund_answers.deleteMany).toHaveBeenCalledWith({ where: { credit_note_id: 20 } });
    expect(calls).toEqual(['answers', 'invoice']);
  });

  it('una factura se borra como siempre', async () => {
    const { service, calls } = setup('sales_invoice');
    await service.remove(20);
    expect(calls).toEqual(['invoice']);
  });
});
