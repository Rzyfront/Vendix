import * as AdmZip from 'adm-zip';
import { DOCX_MIME, DocxExtractor } from './docx.extractor';
import { ImportParseSemaphore } from './parse-semaphore';
import { IMPORT_FREE_TEXT_HEADER } from './tabular-limits';
import { buildHandZip, collect, escapeForXml, rowsOf } from './tabular.fixtures-spec';

const ctx = { store_id: 1, locale: 'es-CO' };
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

const para = (text: string) => `<w:p><w:r><w:t>${escapeForXml(text)}</w:t></w:r></w:p>`;
const table = (rows: string[][]) =>
  `<w:tbl>${rows
    .map((r) => `<w:tr>${r.map((c) => `<w:tc>${para(c)}</w:tc>`).join('')}</w:tr>`)
    .join('')}</w:tbl>`;

function documentXml(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W_NS}"><w:body>${body}</w:body></w:document>`;
}

function docx(body: string): Buffer {
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  zip.addFile('word/document.xml', Buffer.from(documentXml(body)));
  return zip.toBuffer();
}

function input(buffer: Buffer, file_name = 'inventario.docx') {
  return {
    source_id: 1,
    file_name,
    mime: DOCX_MIME,
    format: 'text' as const,
    size_bytes: buffer.length,
    buffer,
  };
}

describe('DocxExtractor (u1-04, §3.1 etapa 2, D10)', () => {
  jest.setTimeout(60_000);
  const semaphore = () => new ImportParseSemaphore(1);

  it('each top-level Word table is one table, its rows in order', async () => {
    const body =
      para('Inventario de diciembre') +
      table([
        ['SKU', 'Nombre', 'Cantidad'],
        ['A1', 'Camisa', '4'],
        ['A2', 'Gorra', '10'],
      ]) +
      para('Proveedores') +
      table([
        ['NIT', 'Razón social'],
        ['900123', 'ACME & Cía'],
      ]);
    const chunks = await collect(
      new DocxExtractor({}, { semaphore: semaphore() }).extract(input(docx(body)), ctx),
    );
    expect(rowsOf(chunks, 't1')).toEqual([
      ['SKU', 'Nombre', 'Cantidad'],
      ['A1', 'Camisa', '4'],
      ['A2', 'Gorra', '10'],
    ]);
    expect(rowsOf(chunks, 't2')).toEqual([
      ['NIT', 'Razón social'],
      ['900123', 'ACME & Cía'],
    ]);
    expect(chunks.find((c) => c.table_key === 't2')?.locator).toBe('Tabla 2');
  });

  it('a Word without tables is free text for L', async () => {
    const chunks = await collect(
      new DocxExtractor({}, { semaphore: semaphore() }).extract(
        input(docx(para('Camisa roja talla M a 30 mil') + para('Gorra azul a 15 mil'))),
        ctx,
      ),
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0].headers).toEqual([IMPORT_FREE_TEXT_HEADER]);
    expect(String(chunks[0].rows[0][0])).toContain('Gorra azul a 15 mil');
  });

  it('above the run cap raises the row limit with the full count', async () => {
    const rows = [['SKU'], ...Array.from({ length: 30 }, (_, i) => [`A${i}`])];
    await expect(
      collect(
        new DocxExtractor({}, { semaphore: semaphore() }).extract(
          input(docx(table(rows))),
          { ...ctx, maxRows: 20 },
        ),
      ),
    ).rejects.toMatchObject({ code: 'IMPORT_RUN_ROW_LIMIT', rows: 30 });
  });

  it('a Word whose document part inflates past its declared size is a bomb', async () => {
    const bomb = buildHandZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      {
        name: 'word/document.xml',
        data: Buffer.from(documentXml(para('x'.repeat(200_000)))),
        declaredSize: 1_000,
      },
    ]);
    await expect(
      collect(new DocxExtractor({}, { semaphore: semaphore() }).extract(input(bomb), ctx)),
    ).rejects.toMatchObject({ reason: 'zip_bomb' });
  });

  it('handles .docx of the text class only', () => {
    const extractor = new DocxExtractor();
    expect(extractor.canHandle(input(Buffer.alloc(1)))).toBe(true);
    expect(
      extractor.canHandle({ ...input(Buffer.alloc(1), 'nota.txt'), mime: 'text/plain' }),
    ).toBe(false);
  });
});
