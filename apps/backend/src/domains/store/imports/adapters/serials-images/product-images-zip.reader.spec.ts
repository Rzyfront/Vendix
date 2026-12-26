import type { TabularExtractWarning } from '../../extract/tabular/tabular-extract.types';
import { TabularExtractorRegistry } from '../../extract/tabular/tabular-extractors';
import { ImportParseSemaphore } from '../../extract/tabular/parse-semaphore';
import { ImportRowLimitError } from '../../extract/tabular/tabular-limits';
import { verifyImportSource } from '../../extract/tabular/tabular-source-verifier';
import { buildXlsx, collect } from '../../extract/tabular/tabular.fixtures-spec';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { PRODUCT_IMAGES_ZIP_HEADERS, imagePathKey, readProductImagesZip } from '../../extract/tabular/product-images-zip.reader';
import { zipOf } from './serials-images.fakes-spec';

/**
 * u3-17 · un ZIP con una carpeta de fotos por SKU se lee como una lista de
 * fotos, sin IA; cualquier otro ZIP se lee como siempre (§3.1 etapa 2, D11).
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

const listOf = (entries: Record<string, Buffer | string>) =>
  readProductImagesZip(zipOf(entries))?.images.map((i) => [i.folder, i.path]) ?? null;

/** A Word document of one paragraph per line; `body`: raw XML instead. */
const docx = (...lines: string[]) =>
  zipOf({
    '[Content_Types].xml': '<Types/>',
    // Styles and theme of a real one: more than the first kilobytes of the entry.
    'word/theme/theme1.xml': Array.from({ length: 4_000 }, (_, i) => (i * 7919).toString(36)).join(' '),
    'word/document.xml': `<w:document><w:body>${lines.map((line) => (line.startsWith('<') ? line : `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`)).join('')}</w:body></w:document>`,
  });

describe('readProductImagesZip', () => {
  it('una fila por foto, con su carpeta; el orden es el de la carpeta y el nombre', () => {
    expect(listOf({ 'B-2/1.jpg': PNG, 'A-1/02.png': PNG, 'A-1/01.PNG': PNG })).toEqual([
      ['A-1', 'A-1/01.PNG'],
      ['A-1', 'A-1/02.png'],
      ['B-2', 'B-2/1.jpg'],
    ]);
  });

  it('una carpeta que envuelve a las demás no es un SKU, como en la carga de hoy', () => {
    expect(listOf({ 'Fotos/A-1/1.jpg': PNG, 'Fotos/B-2/1.jpg': PNG })?.map(([sku]) => sku)).toEqual(['A-1', 'B-2']);
    expect(listOf({ 'A-1/frente/1.jpg': PNG, 'B-2/1.jpg': PNG })?.map(([sku]) => sku)).toEqual(['A-1', 'B-2']);
  });

  it('el ruido del sistema y el README de la plantilla no cuentan; lo demás se dice', () => {
    const zip = readProductImagesZip(
      zipOf({ 'README.txt': 'ayuda', '__MACOSX/A-1/._1.jpg': 'x', 'A-1/.DS_Store': 'x', 'A-1/1.jpg': PNG, 'A-1/ficha.pdf': 'x', 'suelta.jpg': PNG }),
    );
    expect(zip?.images.map((i) => i.path)).toEqual(['A-1/1.jpg']);
    expect(zip?.skipped.sort()).toEqual(['A-1/ficha.pdf', 'suelta.jpg']);
  });

  it('una nota (.txt, .docx) al lado de las fotos no cambia el tipo de ZIP: se dice que no se carga', () => {
    const zip = readProductImagesZip(zipOf({ 'A-1/1.jpg': PNG, 'A-1/descripcion.txt': 'Azul', 'B-2/frente/1.jpg': PNG, 'B-2/ficha.docx': docx('Camisa azul de algodón', 'Se lava en frío') }));
    expect(zip?.images.map((i) => i.folder)).toEqual(['A-1', 'B-2']);
    expect(zip?.skipped.sort()).toEqual(['A-1/descripcion.txt', 'B-2/ficha.docx']);
    // Data stays data: loose, in a folder without photos, or an XML or a table anywhere.
    for (const name of ['clientes.txt', 'datos/clientes.txt', 'A-1/factura.xml', 'A-1/precios.xlsx']) {
      expect(listOf({ 'A-1/1.jpg': PNG, [name]: 'x' })).toBeNull();
    }
  });

  it.each([
    ['A-1/clientes.docx', docx('Lista de la temporada')],
    ['A-1/Lista de precios.docx', docx('Lista')],
    ['A-1/hoja.docx', docx('<w:tbl><w:tr/></w:tbl>')],
    ['A-1/varios.docx', docx('Ana Ruiz 1020304050', 'Luis Paz 3001234567')],
    ['A-1/varios.txt', 'Ana Ruiz 1020304050\nLuis Paz 3001234567'],
    ['A-1/dañado.docx', Buffer.from('x')],
  ])('entre carpetas de fotos, «%s» puede traer datos: no se omite como nota', (name, body) => {
    expect(listOf({ 'A-1/1.jpg': PNG, 'B-2/1.jpg': PNG, [name]: body })).toBeNull();
  });

  it('un respaldo en .txt o .docx con fotos alrededor se lee como datos, también dentro de una carpeta que lo envuelve todo', () => {
    const rows = 'nombre\tnit\nAna\t1\nLuis\t2';
    for (const [name, photos] of [
      ['export/productos.txt', ['export/fotos/a.jpg']],
      ['export/clientes.docx', ['export/logo/logo.png']],
      ['export/clientes.txt', ['export/fotos/A-1/1.jpg', 'export/fotos/B-2/1.jpg']],
      // The only folder with photos holds the data too: nothing says it is a SKU.
      ['respaldo/clientes.txt', ['respaldo/logo.jpg']],
      ['respaldo/clientes.docx', ['respaldo/logo.jpg']],
      ['respaldo/datos/clientes.txt', ['respaldo/datos/logo.jpg']],
      // Among several folders with photos, a .txt with columns is still a table.
      ['clientes/clientes.txt', ['clientes/logo.jpg', 'productos/1.jpg']],
    ] as const) {
      const entries = { [name]: rows, ...Object.fromEntries(photos.map((photo) => [photo, PNG])) };
      expect([name, listOf(entries)]).toEqual([name, null]);
    }
  });

  it('las fotos por SKU con una carpeta que las envuelve aceptan notas: prosa con comas no es una tabla', () => {
    const zip = readProductImagesZip(
      zipOf({ 'Fotos/A-1/1.jpg': PNG, 'Fotos/A-1/nota.txt': 'Camisa azul, talla M\nAlgodón, se lava en frío', 'Fotos/B-2/1.jpg': PNG }),
    );
    expect(zip?.images.map((i) => i.folder)).toEqual(['A-1', 'B-2']);
    expect(zip?.skipped).toEqual(['Fotos/A-1/nota.txt']);
  });

  it('una nota que se infla sin medida no se abre entera: el ZIP lo decide la lectura de datos, con sus topes', () => {
    expect(listOf({ 'A-1/1.jpg': PNG, 'A-1/nota.txt': Buffer.alloc(5_000_000, 'a'), 'B-2/1.jpg': PNG })).toBeNull();
    // A long note is still a note, even if only its start is read.
    const words = Array.from({ length: 20_000 }, (_, i) => `palabra${(i * 7919) % 10_007}${i % 12 === 0 ? '\n' : ''}`).join(' ');
    expect(listOf({ 'A-1/1.jpg': PNG, 'A-1/nota.txt': words, 'B-2/1.jpg': PNG })).toHaveLength(2);
  });

  it('con una tabla adentro, o sin fotos en carpetas, es otro tipo de ZIP', () => {
    expect(listOf({ 'A-1/1.jpg': PNG, 'productos.csv': 'sku\nA1' })).toBeNull();
    expect(listOf({ 'A-1/1.jpg': PNG, 'otro.zip': 'x' })).toBeNull();
    expect(listOf({ 'logo.png': PNG })).toBeNull();
  });
});

describe('el ZIP de fotos en la lectura del Importador', () => {
  const input = (buffer: Buffer) => ({ source_id: 7, file_name: 'fotos.zip', mime: 'application/zip', format: 'zip' as const, size_bytes: buffer.length, buffer });
  const read = (buffer: Buffer, extra: { maxRows?: number; onWarning?: (w: TabularExtractWarning) => void } = {}) => {
    const registry = new TabularExtractorRegistry({}, { semaphore: new ImportParseSemaphore(1) });
    return collect(registry.pick(input(buffer))!.extract(input(buffer), { store_id: 1, locale: 'es-CO', ...extra }));
  };

  it('la revisión del archivo cuenta las fotos y la extracción las da en una tabla', async () => {
    const buffer = zipOf({ 'A-1/1.jpg': PNG, 'A-1/2.jpg': PNG, 'B-2/1.jpg': PNG, 'suelta.jpg': PNG });
    const verified = await verifyImportSource({ buffer, file_name: 'fotos.zip' });
    expect(verified).toMatchObject({ format: 'zip', row_count_estimate: 3, tables: [{ table_key: 'images', rows: 3 }] });
    expect(verified.error).toBeUndefined();

    const warnings: TabularExtractWarning[] = [];
    const chunks = await read(buffer, { onWarning: (w) => warnings.push(w) });
    expect(chunks).toEqual([
      expect.objectContaining({
        table_key: 'images',
        headers: [...PRODUCT_IMAGES_ZIP_HEADERS],
        rows: [['A-1', 'A-1/1.jpg'], ['A-1', 'A-1/2.jpg'], ['B-2', 'B-2/1.jpg']],
        done: true,
      }),
    ]);
    expect(warnings).toEqual([expect.objectContaining({ code: 'zip_entry_skipped', locator: 'suelta.jpg' })]);
  });

  it('un respaldo .txt con una carpeta de fotos: sus filas llegan a Revisar y la foto se dice aparte', async () => {
    const buffer = zipOf({ 'export/productos.txt': 'sku\tnombre\nA1\tCamisa\nA2\tGorra', 'export/fotos/a.jpg': PNG });
    const warnings: TabularExtractWarning[] = [];
    const chunks = await read(buffer, { onWarning: (w) => warnings.push(w) });
    expect(chunks.flatMap((c) => c.rows)).toEqual([['sku', 'nombre'], ['A1', 'Camisa'], ['A2', 'Gorra']]);
    expect(warnings.map((w) => w.locator)).toEqual(['export/fotos/a.jpg']);
    expect((await verifyImportSource({ buffer, file_name: 'export.zip' })).row_count_estimate).toBe(2);
  });

  it('un ZIP con demasiados archivos dice qué hacer también cuando son fotos: dividirlo', async () => {
    const entries = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`SKU-${i}/1.jpg`, PNG]));
    const { error } = await verifyImportSource({ buffer: zipOf(entries), file_name: 'fotos.zip' });
    expect(error?.message).toContain('contando las carpetas');
    expect(error?.message).toContain('Divídelo en varios ZIP');
  });

  it('respeta el tope de filas de la importación', async () => {
    await expect(read(zipOf({ 'A/1.jpg': PNG, 'A/2.jpg': PNG }), { maxRows: 1 })).rejects.toBeInstanceOf(ImportRowLimitError);
  });

  it('un ZIP de tablas con una foto en una carpeta se lee como antes', async () => {
    const buffer = zipOf({ 'datos/productos.xlsx': buildXlsx({ Hoja1: [['sku', 'nombre'], ['A1', 'Camisa']] }), 'fotos/logo.png': PNG });
    expect((await read(buffer)).map((c) => c.table_key)).toEqual(['z1-s1']);
    expect((await verifyImportSource({ buffer, file_name: 'x.zip' })).tables).toHaveLength(1);
  });

  it('el normalizador no cambia los SKU: ceros a la izquierda, «TOTAL», espacios y tildes', async () => {
    const buffer = zipOf({ '000123/1.jpg': PNG, 'TOTAL/1.jpg': PNG, 'Cam  isa/foto  1.jpg': PNG, 'ÑANDÚ/1.jpg': PNG, '1.500/1.jpg': PNG });
    const [chunk] = await read(buffer);
    const tables = new TableNormalizer({ today: '2026-12-24' }).normalize({
      table_key: 'images',
      locator: chunk.locator,
      rows: [[...PRODUCT_IMAGES_ZIP_HEADERS], ...chunk.rows],
    });
    expect(tables).toHaveLength(1);
    const cells = JSON.stringify(tables[0]);
    for (const [folder, path] of chunk.rows as string[][]) {
      expect(cells).toContain(JSON.stringify(folder));
      expect(cells).toContain(JSON.stringify(path));
      // The load looks each photo up by the path of its row.
      expect(readProductImagesZip(buffer)?.images.some((i) => i.path === imagePathKey(path))).toBe(true);
    }
  });
});
