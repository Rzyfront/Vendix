import { createSupportDocumentTool } from './support-document.tool';

const CONTEXT = { store_id: 1, organization_id: 1, user_id: 1 } as any;
const ARGS = {
  supplier_id: 12,
  issue_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
  items: [{ description: 'Aseo', unit_price: 300000, tax_rate: 19 }],
};

function build(readiness = { ready: true, missing: [] as { label: string }[] }) {
  const invoicingService = {
    createIdempotently: jest
      .fn()
      .mockResolvedValue({ invoice: { id: 5, status: 'draft' } }),
    findOne: jest.fn().mockResolvedValue({
      invoice_number: null,
      status: 'draft',
      total_amount: 357000,
    }),
  };
  const supportDocuments = {
    supplierReadiness: jest.fn().mockResolvedValue({
      ...readiness,
      supplier: { name: 'Juana Pérez', tax_id: '1020304050', verification_digit: '1' },
    }),
    formOptions: jest
      .fn()
      .mockResolvedValue({ accounts: [{ code: '513595', name: 'Otros' }] }),
  };
  const tool = createSupportDocumentTool({ invoicingService, supportDocuments } as any);
  const propose = async (args: Record<string, unknown>) => {
    const preview = await tool.preview?.(args, CONTEXT);
    if (!preview) throw new Error('sin vista previa');
    return preview;
  };
  const run = async () => JSON.parse(String(await tool.handler?.(ARGS, CONTEXT)));
  return { propose, run, invoicingService };
}

describe('create_support_document', () => {
  it('pide de una vez todo lo que falta', async () => {
    const { propose, invoicingService } = build();
    const preview = await propose({ payment_form: 'credito' });
    expect(preview.status).toBe('error');
    for (const part of ['proveedor', 'fecha de la compra', 'qué se compró', 'vencimiento']) {
      expect(preview.message).toContain(part);
    }
    expect(invoicingService.createIdempotently).not.toHaveBeenCalled();
  });

  it('la propuesta muestra el total con IVA y que queda en borrador', async () => {
    const preview = await build().propose(ARGS);
    expect(preview.status).toBe('ok');
    expect(preview.changes.find(({ field }) => field === 'total')?.to).toBe(357000);
    expect(preview.message).toContain('borrador');
  });

  it('la propuesta nombra al proveedor con su NIT', async () => {
    const preview = await build().propose(ARGS);
    expect(preview.changes.find(({ field }) => field === 'supplier_id')).toMatchObject({
      label: 'Proveedor',
      to: 'Juana Pérez (1020304050-1)',
    });
  });

  it('un concepto de más de 300 letras no llega a tomar número', async () => {
    const { propose } = build();
    const withText = (length: number) =>
      propose({ ...ARGS, items: [{ description: 'x'.repeat(length), unit_price: 1000 }] });
    expect((await withText(300)).status).toBe('ok');
    const preview = await withText(301);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('máximo 300 letras');
  });

  it('crea el borrador y nunca pide enviarlo a la DIAN', async () => {
    const { run, invoicingService } = build();
    const result = await run();
    const dto = invoicingService.createIdempotently.mock.calls[0][0];
    expect(dto).toMatchObject({ invoice_type: 'support_document', supplier_id: 12, payment_form: '1' });
    expect(dto.emit_immediately).toBeUndefined();
    expect(dto.items[0].taxes).toEqual([
      { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva', is_inclusive: false },
    ]);
    expect(result).toMatchObject({ invoice_id: 5, applied: true });
  });

  it('dice qué le falta a la ficha del proveedor y no crea', async () => {
    const { run, invoicingService } = build({
      ready: false,
      missing: [{ label: 'El proveedor no tiene dirección' }],
    });
    const result = await run();
    expect(result.error).toContain('no tiene dirección');
    expect(invoicingService.createIdempotently).not.toHaveBeenCalled();
  });

  it('rechaza una cuenta que no sirve', async () => {
    const preview = await build().propose({ ...ARGS, expense_account_code: '110505' });
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('110505');
  });
});
