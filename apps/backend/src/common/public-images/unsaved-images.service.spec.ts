import { readFileSync } from 'fs';
import { join } from 'path';
import { IMAGE_REFERENCE_COLUMNS, UnsavedImagesService } from './unsaved-images.service';

const BASE = 'organizations/acme-1/stores/centro-94/products/';
const USED = `${BASE}usada.webp`;
const LOOSE = `${BASE}piña suelta.webp`;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2027-01-20T07:30:00Z');

/** `content`: lo guardado en cada `tabla.columna`. */
function setup(content: Record<string, string> = {}, env: Record<string, string> = {}) {
  const rows = new Map<string, Date>();
  const read: string[] = [];
  const prisma = {
    unsaved_image_uploads: {
      upsert: jest.fn(async ({ where }) => { rows.set(where.source_key, new Date(NOW)); }),
      findMany: jest.fn(async ({ where }) =>
        [...rows].filter(([, date]) => date < where.created_at.lt).map(([source_key]) => ({ source_key }))),
      updateMany: jest.fn(async ({ where, data }) => { where.source_key.in.forEach((key: string) => rows.set(key, data.created_at)); }),
      deleteMany: jest.fn(async ({ where }) => { where.source_key.in.forEach((key: string) => rows.delete(key)); }),
    },
    $queryRaw: jest.fn(async (query: { sql: string; values: string[][] }) => {
      const [, table, column] = /FROM "(\w+)" t\s+WHERE strpos\(t\."(\w+)"/.exec(query.sql)!;
      read.push(`${table}.${column}`);
      const text = content[`${table}.${column}`] ?? '';
      return query.values[0].map((key, i) => ({ key, position: i + 1 })).filter(({ key }) => text.includes(key));
    }),
  };
  const s3 = { deleteFile: jest.fn(async (_key: string) => undefined) };
  const service = new UnsavedImagesService(prisma as any, s3 as any, { get: (k: string) => env[k] } as any);
  return { service, prisma, s3, rows, read };
}

describe('UnsavedImagesService', () => {
  it('anota solo fotos de carpetas permitidas y nunca hace fallar la subida', async () => {
    const { service, prisma, rows } = setup();
    await service.onUnsaved({ key: USED });
    await service.onUnsaved({ key: 'organizations/acme-1/stores/centro-94/receipts/pago.webp' });
    await service.onUnsaved({ key: 'organizations/acme-1/users/3/avatars/yo.webp' });
    expect([...rows.keys()]).toEqual([USED]);
    prisma.unsaved_image_uploads.upsert.mockRejectedValueOnce(new Error('base'));
    await expect(service.onUnsaved({ key: LOOSE })).resolves.toBeUndefined();
  });

  it('a los 7 días borra la que nadie guardó y conserva la usada', async () => {
    const { service, s3, rows } = setup({ 'product_images.image_url': USED });
    rows.set(USED, new Date(NOW - 8 * DAY));
    rows.set(LOOSE, new Date(NOW - 8 * DAY));
    const recent = `${BASE}reciente.webp`;
    rows.set(recent, new Date(NOW - 6 * DAY));
    expect(await service.cleanup(NOW)).toEqual({ kept: 1, removed: 1 });
    expect(s3.deleteFile.mock.calls.map(([key]) => key)).toEqual([`${BASE}thumb_piña suelta.webp`, LOOSE]);
    expect([...rows.keys()]).toEqual([recent]);
  });

  it('una foto citada en cualquier sitio de la lista se conserva, también como enlace firmado', async () => {
    for (const column of IMAGE_REFERENCE_COLUMNS) {
      const { service, s3, rows } = setup({ [column]: `{"foto":"https://b.s3.amazonaws.com/${encodeURI(LOOSE)}?X-Amz=1"}` });
      rows.set(LOOSE, new Date(NOW - 8 * DAY));
      expect(await service.cleanup(NOW)).toEqual({ kept: 1, removed: 0 });
      expect(s3.deleteFile).not.toHaveBeenCalled();
    }
  });

  it('conserva una foto con paréntesis citada en un enlace firmado por AWS', async () => {
    const key = `${BASE}combo (2) pan & queso, l'uva.webp`;
    const link = `https://b.s3.amazonaws.com/${BASE}combo%20%282%29%20pan%20%26%20queso%2C%20l%27uva.webp?X-Amz=1`;
    const { service, s3, rows } = setup({ 'email_templates.body_html': `<img src="${link}">` });
    rows.set(key, new Date(NOW - 8 * DAY));
    expect(await service.cleanup(NOW)).toEqual({ kept: 1, removed: 0 });
    expect(s3.deleteFile).not.toHaveBeenCalled();
  });

  it('deja de buscar cuando ya encontró todas', async () => {
    const { service, rows, read } = setup({ 'product_images.image_url': USED });
    rows.set(USED, new Date(NOW - 8 * DAY));
    await service.cleanup(NOW);
    expect(read).toEqual(['product_images.image_url']);
  });

  it('si falla una consulta no borra nada; si falla S3, lo reintenta', async () => {
    const { service, prisma, s3, rows } = setup();
    rows.set(LOOSE, new Date(NOW - 8 * DAY));
    prisma.$queryRaw.mockRejectedValueOnce(new Error('base'));
    await expect(service.cleanup(NOW)).rejects.toThrow('base');
    expect(s3.deleteFile).not.toHaveBeenCalled();
    s3.deleteFile.mockRejectedValueOnce(new Error('S3'));
    expect(await service.cleanup(NOW)).toEqual({ kept: 0, removed: 0 });
    // Pasa al final de la fila, todavía vencida.
    expect(rows.get(LOOSE)).toEqual(new Date(NOW - 7 * DAY - 1));
    expect(await service.cleanup(NOW)).toEqual({ kept: 0, removed: 1 });
  });

  it('se puede apagar', async () => {
    const { service, prisma } = setup({}, { UNSAVED_IMAGES_CLEANUP: 'off' });
    await service.cleanup(NOW);
    expect(prisma.unsaved_image_uploads.findMany).not.toHaveBeenCalled();
  });

  describe('lista de sitios donde se guarda una foto', () => {
    const columns = new Map<string, string>();
    let table = '';
    for (const line of readFileSync(join(__dirname, '../../../prisma/schema.prisma'), 'utf8').split('\n')) {
      table = /^model (\w+)/.exec(line)?.[1] ?? table;
      const field = /^ +(\w+) +(String|Json)/.exec(line);
      if (field) columns.set(`${table}.${field[1]}`, field[2]);
    }

    it('todas existen en la base', () => {
      expect(IMAGE_REFERENCE_COLUMNS.filter((column) => !columns.has(column))).toEqual([]);
    });

    it('incluye toda columna de imagen; si agregas una, súmala a la lista', () => {
      const images = [...columns].filter(([name, type]) =>
        type === 'String' && /image|logo|photo|favicon|banner|cover|avatar|picture|thumb/.test(name.split('.')[1]));
      expect(images.map(([name]) => name).filter((name) => !(IMAGE_REFERENCE_COLUMNS as readonly string[]).includes(name))).toEqual([]);
    });
  });
});
