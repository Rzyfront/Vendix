import { ErrorCodes } from '../../../../common/errors';
import { AiTopupInvoiceQueueService } from './ai-topup-invoice-queue.service';

const EMAIL_MISSING = { code: 'EMAIL_MISSING', problem: 'No tiene correo.' };

function setup(
  opts: { value?: any; live?: boolean; blockers?: any[]; warnings?: any[]; missing?: string[] } = {},
) {
  const prisma: any = {
    platform_settings: {
      findUnique: jest.fn(async () =>
        opts.value === undefined ? { value: { enabled: true, vat: 'excluded' } } : opts.value,
      ),
    },
    stores: { findUnique: jest.fn(async () => ({ organization_id: 10 })) },
    ai_topup_invoices: { findMany: jest.fn() },
    fiscal_transmissions: { findMany: jest.fn() },
  };
  const readiness = { blockers: opts.blockers ?? [], warnings: opts.warnings ?? [] };
  const billing = {
    platformInvoicingLive: jest.fn(async () => opts.live ?? true),
    evaluateEmitReadiness: jest.fn(async () => readiness),
    missingForEmission: jest.fn(async () => opts.missing ?? []),
    ensureCaptured: jest.fn(async () => undefined),
  };
  const service = new AiTopupInvoiceQueueService(prisma, billing as any, { emit: jest.fn() } as any);
  return { service, prisma, billing, readiness };
}

describe('AiTopupInvoiceQueueService (QUI-1502)', () => {
  it('is off until someone turns it on and picks the VAT', async () => {
    await expect(setup({ value: null }).service.isOn()).resolves.toBe(false);
    await expect(setup({ value: { value: { enabled: true } } }).service.isOn()).resolves.toBe(false);
    await expect(setup().service.isOn()).resolves.toBe(true);
  });

  it('an unreadable switch never holds the payment back', async () => {
    const { service, prisma } = setup();
    prisma.platform_settings.findUnique.mockRejectedValue(new Error('db'));
    await expect(service.isOn()).resolves.toBe(false);
  });

  it('asks for missing fiscal data before charging', async () => {
    const { service, billing, readiness } = setup({ warnings: [EMAIL_MISSING] });
    await expect(service.needsBillingData(1)).resolves.toBe(true);
    await expect(service.requireBillingData(1)).rejects.toMatchObject({
      errorCode: ErrorCodes.SUBSCRIPTION_FISCAL_001.code,
    });

    billing.ensureCaptured.mockImplementation(async () => {
      readiness.warnings = [];
    });
    await expect(service.requireBillingData(1, {} as any)).resolves.toBeUndefined();
    expect(billing.ensureCaptured).toHaveBeenCalledWith(10, {}, { required: true });
  });

  it('asks for what the emission will demand, even if the validator is happy', async () => {
    const { service } = setup({ missing: ['legal_name'] });
    await expect(service.needsBillingData(1)).resolves.toBe(true);
    await expect(service.requireBillingData(1)).rejects.toThrow('la razón social');
  });

  it('keeps the VAT of the sale in the row it owes', async () => {
    const { service } = setup({ value: { value: { enabled: true, vat: 'included_19' } } });
    await expect(service.vatOfSale()).resolves.toBe('included_19');
    const tx = { ai_topup_invoices: { createMany: jest.fn() } };
    await service.owe(tx as any, 7, 'included_19', new Date(0));
    expect(tx.ai_topup_invoices.createMany.mock.calls[0][0]).toMatchObject({
      data: [{ topup_id: 7, state: 'pending', vat: 'included_19' }],
      skipDuplicates: true,
    });
  });

  it('asks for nothing when no invoice will come out', async () => {
    const off = setup({ value: null, warnings: [EMAIL_MISSING] });
    await expect(off.service.needsBillingData(1)).resolves.toBe(false);
    const test = setup({ live: false, warnings: [EMAIL_MISSING] });
    await expect(test.service.requireBillingData(1)).resolves.toBeUndefined();
  });

  it('shows a number only for what the DIAN accepted', async () => {
    const { service, prisma } = setup();
    prisma.ai_topup_invoices.findMany.mockResolvedValue([
      { topup_id: 1, transmission_id: 50, credit_note_id: null },
      { topup_id: 2, transmission_id: 51, credit_note_id: 52 },
      { topup_id: 3, transmission_id: 53, credit_note_id: null },
    ]);
    prisma.fiscal_transmissions.findMany.mockResolvedValue([
      { id: 50, document_number: 'FE50' },
      { id: 51, document_number: 'FE51' },
      { id: 52, document_number: 'NC52' },
    ]);
    const views = await service.viewsFor([1, 2, 3]);
    expect(views.get(1)).toEqual({ status: 'issued', number: 'FE50', credit_note_number: null });
    expect(views.get(2)).toEqual({ status: 'credited', number: 'FE51', credit_note_number: 'NC52' });
    expect(views.get(3)?.status).toBe('in_process');
  });
});
