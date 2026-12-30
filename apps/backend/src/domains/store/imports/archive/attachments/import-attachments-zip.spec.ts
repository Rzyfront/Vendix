import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { buildHandZip } from '../../extract/tabular/tabular.fixtures-spec';
import { attachmentNumberKey, linkAttachment, type AttachmentNumber } from './import-attachment-names';
import { readAttachmentsZip } from './import-attachments-zip';

/**
 * u6-14 · documentos adjuntos (§18.2, §11.6, §18.1).
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero subir en un ZIP los
 * PDF de mis facturas viejas y que cada uno quede en su venta.
 */
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

const known = (...numbers: (string | [string, number])[]): Map<string, AttachmentNumber[]> => {
  const map = new Map<string, AttachmentNumber[]>();
  for (const each of numbers) {
    const [number, parties] = typeof each === 'string' ? [each, 1] : each;
    const key = attachmentNumberKey(number);
    map.set(key, [...(map.get(key) ?? []), { number, key, parties }]);
  }
  return map;
};

describe('A qué venta pertenece un archivo, por su nombre (u6-14)', () => {
  it.each([
    ['FV-10482.pdf', 'FV-10482'],
    ['facturas/2024/fv10482.PDF', 'FV-10482'],
    ['Factura FV 10482 (1).pdf', 'FV-10482'],
    ['FV-10482_firmada.pdf', 'FV-10482'],
    ['Factura 10482.pdf', '10482'],
    ['10482.jpg', '10482'],
  ])('«%s» → %s', (name, number) => {
    expect(linkAttachment(name, known(number, 'FV-99'))).toBe(number);
  });

  it.each([
    ['otro número', 'FV-10483.pdf', known('FV-10482')],
    ['sin número', 'contrato.pdf', known('FV-10482')],
    ['un número suelto entre otras palabras', 'Laura 10482.pdf', known('10482')],
    ['dos ventas posibles', 'FV-1 FV-2.pdf', known('FV-1', 'FV-2')],
    ['el mismo número de varias personas', 'FV-10482.pdf', known(['FV-10482', 2])],
  ])('en la duda no enlaza: %s', (_why, name, numbers) => {
    expect(linkAttachment(name, numbers)).toBeNull();
  });

  it('entre FV-10482 y FV-10482-1 gana el que está escrito igual', () => {
    expect(linkAttachment('FV-10482-1.pdf', known('FV-10482', 'FV-10482-1'))).toBe('FV-10482-1');
  });

  it('«FV-1032.pdf» es de la venta 1032 cuando el prefijo venía aparte, y solo entre ventas', () => {
    expect(linkAttachment('FV-1032.pdf', known('1032', '1033'), true)).toBe('1032');
    expect(linkAttachment('FV-1032.pdf', known('1032', 'FV-1032'), true)).toBe('FV-1032');
    expect(linkAttachment('RC-1032.pdf', known('1032'), true)).toBeNull();
    expect(linkAttachment('FV-1032.pdf', known('1032'))).toBeNull();
  });

  it('entre ventas, un archivo con solo la cifra es de la única que la tiene', () => {
    for (const name of ['10482.pdf', '0010482.pdf', 'Factura 10482.pdf', 'FV_0010482.pdf']) expect(linkAttachment(name, known('FV-10482', 'FV-99'), true)).toBe('FV-10482');
    expect(linkAttachment('10482.pdf', known('FV-10482', '10482'), true)).toBe('10482');
    expect(linkAttachment('10482.pdf', known('FV-10482', 'B-10482'), true)).toBeNull();
    expect(linkAttachment('FV-10482.pdf', known('B-10482'), true)).toBeNull();
    expect(linkAttachment('10482.pdf', known('NC-10482'), true)).toBeNull();
    expect(linkAttachment('Laura 10482.pdf', known('FV-10482'), true)).toBeNull();
    expect(linkAttachment('10482.pdf', known(['FV-10482', 2]), true)).toBeNull();
    expect(linkAttachment('10482.pdf', known('FV-10482'))).toBeNull();
  });
});

describe('Revisión del ZIP de adjuntos (u6-14, §11.6)', () => {
  it('guarda PDF e imágenes por su contenido y dice qué dejó por fuera', async () => {
    const zip = buildHandZip([
      { name: 'facturas/FV-1.pdf', data: PDF },
      { name: 'foto.png', data: PNG },
      { name: 'falso.pdf', data: Buffer.from('MZ esto es un programa') },
      { name: 'vacio.pdf', data: Buffer.alloc(0) },
      { name: '__MACOSX/._FV-1.pdf', data: PDF },
    ]);
    const { files, skipped } = await readAttachmentsZip(zip);
    expect(files.map(({ file_name, mime }) => [file_name, mime])).toEqual([['FV-1.pdf', 'application/pdf'], ['foto.png', 'image/png']]);
    expect(await files[0].read()).toEqual(PDF);
    expect(skipped).toEqual([{ file_name: 'falso.pdf', reason: 'not_pdf_or_image' }, { file_name: 'vacio.pdf', reason: 'empty' }]);
  });

  it.each(['respaldo.bak', 'datos/ventas.SQL', 'clientes.dbf', 'viejo.mdb'])('con «%s» adentro se rechaza completo y dice qué hacer', async (name) => {
    await expect(readAttachmentsZip(buildHandZip([{ name: 'FV-1.pdf', data: PDF }, { name, data: Buffer.from('x') }]))).rejects.toMatchObject({
      reason: 'unsupported',
      message: expect.stringContaining('copia de seguridad'),
    });
  });

  it.each(['../../etc/FV-1.pdf', 'a/../../FV-1.pdf', '/etc/FV-1.pdf', 'C:\\FV-1.pdf', '..\\FV-1.pdf'])('la ruta «%s» rechaza el ZIP', async (name) => {
    await expect(readAttachmentsZip(buildHandZip([{ name, data: PDF }]))).rejects.toMatchObject({ reason: 'unsupported', message: expect.stringContaining('rutas') });
  });

  it('una bomba que infla más de lo que declara se rechaza', async () => {
    const zip = buildHandZip([{ name: 'FV-1.pdf', data: Buffer.alloc(5 * 1024 * 1024, 0x61), declaredSize: 1_024 }]);
    await expect(readAttachmentsZip(zip)).rejects.toMatchObject({ reason: 'zip_bomb' });
  });

  it('una que declara demasiado se rechaza sin abrir nada', async () => {
    const zip = buildHandZip([{ name: 'FV-1.pdf', data: PDF, declaredSize: IMPORT_LIMITS.xlsxMaxUncompressedBytes + 1 }]);
    await expect(readAttachmentsZip(zip)).rejects.toMatchObject({ reason: 'uncompressed_too_large' });
  });

  it('otro ZIP adentro se rechaza, también con el nombre cambiado', async () => {
    const inner = buildHandZip([{ name: 'a.pdf', data: PDF }]);
    for (const name of ['otro.zip', 'FV-1.pdf']) {
      await expect(readAttachmentsZip(buildHandZip([{ name, data: inner }]))).rejects.toMatchObject({ reason: 'nested_archive' });
    }
  });
});
