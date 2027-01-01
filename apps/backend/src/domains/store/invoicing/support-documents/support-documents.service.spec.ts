import { S3PathHelper } from '../../../../common/helpers/s3-path.helper';
import { SupportDocumentsService } from './support-documents.service';

const supplier = {
  id: 5,
  name: 'Ana Ruiz',
  tax_id: '52123456',
  document_type: '31',
  verification_digit: '1',
  addresses: { address_line1: 'Calle 1', city: 'Cali', municipality_code: '76001', postal_code: '760001' },
};
const document = {
  id: 9,
  supplier_id: 5,
  organization_id: 1,
  accounting_entity_id: 77,
  supplier_attachment_key: 'viejo.pdf' as string | null,
  store: { id: 2, slug: 'centro', organizations: { id: 1, slug: 'ana' } },
};

function setup(over: { supplier?: unknown; document?: unknown } = {}) {
  const drafts = { findMany: jest.fn().mockResolvedValue([{ id: 3 }]) };
  const prisma = {
    suppliers: {
      findFirst: jest.fn().mockResolvedValue('supplier' in over ? over.supplier : supplier),
    },
    invoices: {
      findFirst: jest.fn().mockResolvedValue('document' in over ? over.document : document),
      update: jest.fn().mockResolvedValue({}),
    },
    withoutScope: () => ({
      tax_declaration_drafts: drafts,
      withholding_calculations: { findMany: jest.fn().mockResolvedValue([{ id: 40 }]) },
      accounting_entry_lines: { findMany: jest.fn().mockResolvedValue([{ id: 50 }]) },
    }),
  };
  const s3 = {
    uploadFile: jest.fn(async (_body: Buffer, key: string) => key),
    deleteFile: jest.fn().mockResolvedValue(undefined),
    getPresignedUrl: jest.fn().mockResolvedValue('https://firmada'),
  };
  const invoicing = { update: jest.fn().mockResolvedValue({ id: 9 }) };
  const flow = { assertSupportCorrectable: jest.fn().mockResolvedValue(undefined) };
  const service = new SupportDocumentsService(
    prisma as never,
    s3 as never,
    new S3PathHelper(),
    invoicing as never,
    flow as never,
  );
  return { service, prisma, s3, invoicing, flow, drafts };
}

describe('SupportDocumentsService', () => {
  it('dice qué le falta al proveedor', async () => {
    const { service } = setup({
      supplier: { ...supplier, verification_digit: null, addresses: null },
    });
    const { ready, missing } = await service.supplierReadiness(5);
    expect(ready).toBe(false);
    expect(missing.map((gap) => gap.code)).toEqual([
      'SUPPLIER_VERIFICATION_DIGIT_REQUIRED',
      'SUPPLIER_ADDRESS_REQUIRED',
      'SUPPLIER_MUNICIPALITY_REQUIRED',
      'SUPPLIER_POSTAL_CODE_REQUIRED',
    ]);
  });

  it('pide el código postal solo a un proveedor residente (QUI-1549)', async () => {
    const addresses = { ...supplier.addresses, postal_code: null };
    const codes = async (document_type: string) =>
      (
        await setup({
          supplier: { ...supplier, document_type, addresses },
        }).service.supplierReadiness(5)
      ).missing.map((gap) => gap.code);
    expect(await codes('NIT')).toEqual(['SUPPLIER_POSTAL_CODE_REQUIRED']);
    expect(await codes('PP')).toEqual([]);
  });

  it('avisa que la DIAN no acepta cédula y deja pasar al proveedor completo', async () => {
    const cedula = setup({ supplier: { ...supplier, document_type: 'CC' } });
    await expect(cedula.service.assertSupplierReady(5)).rejects.toMatchObject({
      errorCode: 'INVOICING_SUPPORT_PO_001',
    });
    await expect(setup().service.assertSupplierReady(5)).resolves.toBeUndefined();
  });

  it('un proveedor de otra tienda no existe', async () => {
    await expect(
      setup({ supplier: null }).service.supplierReadiness(5),
    ).rejects.toMatchObject({ errorCode: 'SUPPLIER_FIND_001' });
  });

  it('corrige solo si el documento se puede corregir', async () => {
    const { service, flow, invoicing } = setup();
    await service.correct(9, { notes: 'ok' } as never);
    expect(invoicing.update).toHaveBeenCalledWith(9, { notes: 'ok' }, { correct_support: true });

    flow.assertSupportCorrectable.mockRejectedValue(new Error('aceptado'));
    await expect(service.correct(9, {} as never)).rejects.toThrow('aceptado');
    expect(invoicing.update).toHaveBeenCalledTimes(1);
  });

  it('guarda la clave del soporte y borra el anterior después', async () => {
    const { service, prisma, s3 } = setup();
    await service.uploadAttachment(9, {
      buffer: Buffer.from('x'),
      mimetype: 'application/pdf',
      originalname: '../cuenta de cobro.pdf',
    } as never);
    const key = s3.uploadFile.mock.calls[0][1];
    expect(key).toMatch(/support-documents\/9\/\d+-[\w.-]+\.pdf$/);
    expect(key).not.toContain('..');
    expect(prisma.invoices.update).toHaveBeenCalledWith({
      where: { id: 9 },
      data: { supplier_attachment_key: key },
    });
    expect(s3.deleteFile).toHaveBeenCalledWith('viejo.pdf');
  });

  it('conserva el soporte anterior si la DIAN ya aceptó el documento', async () => {
    const { service, s3 } = setup({ document: { ...document, status: 'accepted' } });
    await service.uploadAttachment(9, {
      buffer: Buffer.from('x'),
      mimetype: 'application/pdf',
      originalname: 'nuevo.pdf',
    } as never);
    expect(s3.uploadFile).toHaveBeenCalled();
    expect(s3.deleteFile).not.toHaveBeenCalled();
  });

  it('rechaza otros archivos y documentos de otra tienda', async () => {
    const file = { buffer: Buffer.from('x'), mimetype: 'text/html', originalname: 'a.html' };
    const { service, s3 } = setup();
    await expect(service.uploadAttachment(9, file as never)).rejects.toMatchObject({
      errorCode: 'VALIDATION_FILE_TYPE',
    });
    expect(s3.uploadFile).not.toHaveBeenCalled();
    await expect(setup({ document: null }).service.getAttachment(9)).rejects.toMatchObject({
      errorCode: 'SYS_NOT_FOUND_001',
    });
  });

  it('busca declaraciones cerradas por documento, retención y asiento de la misma entidad', async () => {
    const { service, drafts } = setup();
    await expect(service.closedDeclarations(9)).resolves.toEqual([{ id: 3 }]);
    const { where } = drafts.findMany.mock.calls[0][0];
    expect(where).toMatchObject({ organization_id: 1, accounting_entity_id: 77 });
    expect(where.lines.some.OR).toEqual([
      { source_type: 'invoice', source_id: 9 },
      { source_type: 'withholding_calculation', source_id: { in: [40] } },
      { source_type: 'accounting_entry_line', source_id: { in: [50] } },
    ]);
  });
});
