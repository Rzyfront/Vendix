import {
  detectDocumentType,
  MAX_DOCUMENT_BYTES,
  ReferenceDocumentsService,
} from './reference-documents.service';

const file = (originalname: string, content: string | Buffer) => {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1');
  return { originalname, buffer, size: buffer.length };
};
const dto = { title: 'Tabla de retención', source: 'DIAN', year: 2026 };

describe('biblioteca fiscal (QUI-1208)', () => {
  it('admite PDF, Excel y CSV por contenido, no por el nombre', () => {
    expect(detectDocumentType(file('a.PDF', '%PDF-1.7'))).toBe('pdf');
    expect(detectDocumentType(file('a.xlsx', 'PK\x03\x04..xl/workbook.xml'))).toBe('xlsx');
    expect(detectDocumentType(file('a.xls', '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'))).toBe('xls');
    expect(detectDocumentType(file('a.csv', 'concepto;tarifa'))).toBe('csv');

    expect(detectDocumentType(file('a.pdf', '<script>'))).toBeNull();
    expect(detectDocumentType(file('a.xlsx', 'PK\x03\x04..word/document.xml'))).toBeNull();
    expect(detectDocumentType(file('a.html', '<html>'))).toBeNull();
    expect(detectDocumentType(file('a.csv', ''))).toBeNull();
    expect(detectDocumentType(file('a.csv', 'MZ\x00\x01'))).toBeNull();
  });

  const model = { create: jest.fn(), update: jest.fn(), findFirst: jest.fn() };
  const s3 = {
    uploadFile: jest.fn(),
    deleteFile: jest.fn(),
    getPresignedUrl: jest.fn(),
  };
  const service = new ReferenceDocumentsService(
    { official_reference_documents: model } as any,
    s3 as any,
    { buildFiscalLibraryPath: () => 'global/fiscal-library' } as any,
  );
  beforeEach(() => {
    jest.resetAllMocks();
    s3.deleteFile.mockResolvedValue(undefined);
  });

  it('guarda la clave, no una URL, y conserva las tildes del nombre', async () => {
    const latin1 = Buffer.from('Resolución.pdf', 'utf8').toString('latin1');
    await service.create(dto, file(latin1, '%PDF-1.7'), 3);
    const { data } = model.create.mock.calls[0][0];
    expect(data.file_key).toMatch(/^global\/fiscal-library\/[0-9a-f-]{36}\.pdf$/);
    expect(data).toMatchObject({ file_name: 'Resolución.pdf', mime_type: 'application/pdf', uploaded_by: 3 });
    // Sin `is_published`: la columna nace en false.
    expect(data).not.toHaveProperty('is_published');
  });

  it('rechaza sin archivo, tipo no admitido o más de 20 MB, sin subir nada', async () => {
    const big = { ...file('a.pdf', '%PDF-1.7'), size: MAX_DOCUMENT_BYTES + 1 };
    for (const bad of [undefined, file('a.exe', 'MZ'), big]) {
      await expect(service.create(dto, bad, null)).rejects.toMatchObject({
        errorCode: 'OFFICIAL_DOCUMENT_FILE_INVALID',
      });
    }
    expect(s3.uploadFile).not.toHaveBeenCalled();
  });

  it('si la base falla no deja el archivo suelto', async () => {
    model.create.mockRejectedValue(new Error('db'));
    await expect(service.create(dto, file('a.pdf', '%PDF-1.7'), null)).rejects.toThrow('db');
    expect(s3.deleteFile).toHaveBeenCalledWith(s3.uploadFile.mock.calls[0][1]);
  });

  it('la vigencia no puede terminar antes de empezar, tampoco al editar un solo extremo', async () => {
    model.findFirst.mockResolvedValue({
      id: 1,
      valid_from: new Date('2026-07-01T00:00:00Z'),
      valid_until: null,
    });
    await expect(service.update(1, { valid_until: '2026-01-01' })).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
    await service.update(1, { valid_until: '2026-12-31', is_published: true });
    expect(model.update.mock.calls[0][0].data).toMatchObject({ is_published: true });
  });

  it('archivar conserva el archivo', async () => {
    model.findFirst.mockResolvedValue({ id: 1 });
    await service.archive(1);
    expect(model.update.mock.calls[0][0].data).toMatchObject({ is_published: false });
    expect(s3.deleteFile).not.toHaveBeenCalled();
  });
});
