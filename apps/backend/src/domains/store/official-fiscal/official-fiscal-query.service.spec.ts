import { OfficialFiscalQueryService } from './official-fiscal-query.service';

const base = {
  status: 'active',
  effective_from: new Date('2026-01-01T00:00:00Z'),
  source_ref: null,
  source_url: null,
};
const rows: Record<string, any[]> = {
  tax_rate: [
    { ...base, id: 1, code: 'EXENTO', name: 'Exento', data: { tax_type: 'iva', treatment: 'exento', rate: 0 } },
  ],
  product_category: [
    { ...base, id: 2, code: 'HUEVOS', name: 'Huevos', data: { tax_rate_code: 'EXENTO' } },
    { ...base, id: 3, code: 'ARROZ', name: 'Arroz', data: { tax_rate_code: 'EXCLUIDO' } },
  ],
};

describe('OfficialFiscalQueryService (QUI-1208)', () => {
  const documents = { findMany: jest.fn(), findFirst: jest.fn() };
  const s3 = { getPresignedUrl: jest.fn().mockResolvedValue('https://s3/firmada') };
  const service = new OfficialFiscalQueryService(
    {
      official_fiscal_versions: {
        findMany: jest.fn(async ({ where }: any) => rows[where.kind]),
      },
      official_reference_documents: documents,
    } as any,
    s3 as any,
  );

  it('propone el impuesto de la categoría y omite la que no tiene tarifa vigente', async () => {
    const { categories } = await service.getTable('2026-12-23');
    expect(categories.map((c) => [c.category.code, c.tax.code])).toEqual([['HUEVOS', 'EXENTO']]);
    await expect(service.suggestForCategory('HUEVOS')).resolves.toMatchObject({
      tax: { data: { treatment: 'exento', rate: 0 } },
    });
    await expect(service.suggestForCategory('ARROZ')).resolves.toBeNull();
  });

  it('solo lista y descarga lo publicado y no archivado', async () => {
    const visible = { is_published: true, archived_at: null };
    await service.listDocuments();
    expect(documents.findMany.mock.calls[0][0].where).toEqual(visible);
    expect(documents.findMany.mock.calls[0][0].select).not.toHaveProperty('file_key');

    documents.findFirst.mockResolvedValueOnce(null);
    await expect(service.getDocumentDownload(5)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_DOCUMENT_NOT_FOUND',
    });
    documents.findFirst.mockResolvedValueOnce({ file_key: 'k', file_name: 'a.pdf' });
    await expect(service.getDocumentDownload(5)).resolves.toEqual({
      file_name: 'a.pdf',
      url: 'https://s3/firmada',
    });
    expect(documents.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: 5, ...visible } }),
    );
  });
});
