import {
  ExpenseReceiptService,
  isReceiptKeyOf,
  receiptFileName,
  receiptKindOf,
} from './expense-receipt.service';

/**
 * QUI-1369 — Como administrador quiero abrir el comprobante de un gasto y
 * verlo. `receipt_url` guarda la llave del archivo, no un enlace.
 */
describe('ExpenseReceiptService (QUI-1369)', () => {
  const FOLDER = 'organizations/mi-org-12/stores/mi-tienda-3/receipts';
  const IMAGE = `${FOLDER}/1766500000000-factura_luz.webp`;
  const PDF = `${FOLDER}/1766500000000-factura.pdf`;

  function setup(
    receipt_url: string | null,
    meta: Record<string, unknown> | null = { contentType: 'image/webp', contentLength: 10 },
  ) {
    const prisma = {
      expenses: {
        findFirst: jest.fn().mockResolvedValue({
          id: 7,
          store_id: 3,
          organization_id: 12,
          receipt_url,
        }),
      },
    };
    const s3 = {
      getBucketName: () => 'bucket',
      headObjectMeta: jest.fn().mockResolvedValue(meta),
      downloadFile: jest.fn().mockResolvedValue(Buffer.from('%PDF-')),
      getPresignedUrl: jest.fn(
        async (key: string, _ttl: number, o?: { downloadName?: string }) =>
          `https://signed/${key}${o?.downloadName ? `?download=${o.downloadName}` : ''}`,
      ),
    };
    const pages = {
      renderPdfPages: jest.fn().mockResolvedValue({
        pages: [{ data_uri: 'data:image/jpeg;base64,AA' }],
        page_count: 4,
      }),
    };
    const service = new ExpenseReceiptService(prisma as any, s3 as any, pages as any);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    return { service, prisma, s3, pages };
  }
  const code = (p: Promise<unknown>) => p.then(() => null, (e) => e.errorCode);

  it('convierte la llave guardada en un enlace https privado de 5 minutos', async () => {
    const { service, s3 } = setup(IMAGE);
    await expect(service.getReceipt(7)).resolves.toMatchObject({
      kind: 'image',
      name: 'factura_luz.webp',
      url: `https://signed/${IMAGE}`,
      download_url: `https://signed/${IMAGE}?download=factura_luz.webp`,
      external: false,
    });
    expect(s3.getPresignedUrl.mock.calls.every((c) => c[1] === 300)).toBe(true);
  });

  it('un PDF se identifica por su tipo', async () => {
    const { service } = setup(PDF, { contentType: 'application/pdf', contentLength: 10 });
    await expect(service.getReceipt(7)).resolves.toMatchObject({ kind: 'pdf', name: 'factura.pdf' });
  });

  it('un gasto viejo con un enlace firmado ya vencido se vuelve a firmar', async () => {
    const { service } = setup(
      `https://bucket.s3.us-east-1.amazonaws.com/${IMAGE}?X-Amz-Expires=86400&X-Amz-Signature=x`,
    );
    await expect(service.getReceipt(7)).resolves.toMatchObject({ url: `https://signed/${IMAGE}` });
  });

  it('abre el comprobante que Vexi guardó con la ruta antigua', async () => {
    const key = 'vexi-attachments/stores/3/185f2709-aaaa-bbbb-cccc-000000000000.png';
    const { service } = setup(key, { contentType: 'image/png', contentLength: 10 });
    await expect(service.getReceipt(7)).resolves.toMatchObject({
      kind: 'image',
      name: 'comprobante-gasto-7.png',
      url: `https://signed/${key}`,
    });
  });

  it('un enlace a otro sitio se devuelve tal cual, solo para abrirlo', async () => {
    const { service, s3 } = setup('https://drive.example.com/x.pdf');
    await expect(service.getReceipt(7)).resolves.toMatchObject({
      url: 'https://drive.example.com/x.pdf',
      external: true,
      kind: 'other',
      download_url: null,
    });
    expect(s3.headObjectMeta).not.toHaveBeenCalled();
  });

  it.each([
    ['otra tienda', 'organizations/mi-org-12/stores/otra-4/receipts/a.pdf'],
    ['id que solo termina igual', 'organizations/mi-org-12/stores/otra-33/receipts/a.pdf'],
    ['otra organización', 'organizations/x-13/stores/y-3/receipts/a.pdf'],
    ['otra carpeta de la tienda', 'organizations/mi-org-12/stores/mi-tienda-3/payroll/a.pdf'],
    ['Vexi antiguo de otra tienda', 'vexi-attachments/stores/4/a.png'],
    ['Vexi antiguo con id que solo empieza igual', 'vexi-attachments/stores/33/a.png'],
    ['Vexi antiguo dentro de otra ruta', 'x/vexi-attachments/stores/3/a.png'],
    ['ruta con ..', `${FOLDER}/../payroll/a.pdf`],
    ['no es una llave ni un enlace', 'javascript:alert(1)'],
  ])('no firma un archivo ajeno: %s', async (_name, key) => {
    const { service, s3 } = setup(key);
    expect(await code(service.getReceipt(7))).toBe('EXP_RECEIPT_NOT_FOUND_001');
    expect(await code(service.getPage(7, 1))).toBe('EXP_RECEIPT_NOT_FOUND_001');
    expect(s3.getPresignedUrl).not.toHaveBeenCalled();
    expect(s3.downloadFile).not.toHaveBeenCalled();
  });

  it('acepta la tienda aunque haya cambiado de nombre y los adjuntos de Vexi', () => {
    expect(isReceiptKeyOf('organizations/viejo-12/stores/nombre-viejo-3/receipts/a.pdf', 12, 3)).toBe(true);
    expect(isReceiptKeyOf('organizations/o-12/stores/t-3/ai-attachments/u.pdf', 12, 3)).toBe(true);
  });

  it('distingue sin comprobante, archivo borrado, almacenamiento caído y gasto inexistente', async () => {
    expect(await code(setup(null).service.getReceipt(7))).toBe('EXP_RECEIPT_NOT_FOUND_001');
    expect(await code(setup(IMAGE, null).service.getReceipt(7))).toBe('EXP_RECEIPT_NOT_FOUND_001');
    const down = setup(IMAGE);
    down.s3.headObjectMeta.mockRejectedValue(new Error('timeout'));
    expect(await code(down.service.getReceipt(7))).toBe('EXP_RECEIPT_UNAVAILABLE_001');
    const gone = setup(IMAGE);
    gone.prisma.expenses.findFirst.mockResolvedValue(null);
    expect(await code(gone.service.getReceipt(7))).toBe('EXP_FIND_001');
  });

  it('dibuja una sola página del PDF', async () => {
    const { service, pages } = setup(PDF, { contentType: 'application/pdf', contentLength: 10 });
    await expect(service.getPage(7, 2)).resolves.toEqual({
      page: 2,
      page_count: 4,
      image: 'data:image/jpeg;base64,AA',
    });
    expect(pages.renderPdfPages.mock.calls[0][1]).toEqual({
      pageRange: { from: 2, to: 2 },
      maxPages: 1,
      maxScale: 4,
    });
  });

  it('PDF dañado, enorme o una imagen: dice que no se puede previsualizar', async () => {
    const pdf = { contentType: 'application/pdf', contentLength: 10 };
    const broken = setup(PDF, pdf);
    broken.pages.renderPdfPages.mockRejectedValue(new Error('password'));
    expect(await code(broken.service.getPage(7, 1))).toBe('EXP_RECEIPT_PREVIEW_001');
    const huge = setup(PDF, { ...pdf, contentLength: 26 * 1024 * 1024 });
    expect(await code(huge.service.getPage(7, 1))).toBe('EXP_RECEIPT_PREVIEW_001');
    expect(huge.s3.downloadFile).not.toHaveBeenCalled();
    expect(await code(setup(IMAGE).service.getPage(7, 1))).toBe('EXP_RECEIPT_PREVIEW_001');
  });

  it('nombre y tipo cuando el archivo no los trae', () => {
    expect(receiptFileName('a/ai-attachments/5f0c-uuid.pdf', 7)).toBe('comprobante-gasto-7.pdf');
    const garbled = Buffer.from('factura_José.pdf', 'utf8').toString('latin1');
    expect(receiptFileName(`a/receipts/1766500000000-${garbled}`, 7)).toBe('factura_José.pdf');
    expect(receiptFileName('a/receipts/1766500000000-José.pdf', 7)).toBe('José.pdf');
    expect(receiptKindOf('a/b.pdf', 'application/octet-stream')).toBe('pdf');
    expect(receiptKindOf('a/b.jpg', null)).toBe('image');
    expect(receiptKindOf('a/b.pdf', 'text/html')).toBe('other');
  });
});
