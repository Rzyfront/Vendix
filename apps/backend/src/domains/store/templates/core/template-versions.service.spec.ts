import { RequestContextService } from '@common/context/request-context.service';
import { TemplateVersionsService, sameTemplateSnapshot } from './template-versions.service';

/**
 * QUI-1199 P5 (D9) · Historial de versiones.
 *
 * Como dueño de una tienda en Configuración → Plantillas, quiero que cada vez
 * que guardo una plantilla quede una versión con mi nombre y la hora, y que la
 * primera vez quede también lo que tenía antes («Original»), para poder volver
 * atrás si algo sale mal.
 *
 * Pasos en pantalla: abrir el ticket POS, cambiar la tipografía, Guardar, abrir
 * Historial: aparecen «Original» (v1) y la nueva (v2) con el autor.
 */
interface Row {
  id: number;
  store_id: number;
  channel: string;
  template_ref: string;
  version: number;
  snapshot: unknown;
  source: string;
  label: string | null;
  created_by: number | null;
  created_at: Date;
  author: { id: number; first_name: string; last_name: string } | null;
}

function fakePrisma(rows: Row[] = []) {
  const matches = (row: Row, where: Partial<Row>) =>
    Object.entries(where).every(([key, value]) => row[key as keyof Row] === value);
  const sorted = (list: Row[], order?: { version: 'asc' | 'desc' }) =>
    [...list].sort((a, b) => (order?.version === 'desc' ? b.version - a.version : a.version - b.version));
  const template_versions = {
    findFirst: jest.fn(async ({ where, orderBy }) => sorted(rows.filter((r) => matches(r, where)), orderBy)[0] ?? null),
    findMany: jest.fn(async ({ where, orderBy }) => sorted(rows.filter((r) => matches(r, where)), orderBy)),
    create: jest.fn(async ({ data }) => {
      if (rows.some((r) => r.channel === data.channel && r.template_ref === data.template_ref && r.version === data.version)) {
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      }
      const row: Row = {
        ...data,
        id: rows.length + 1,
        created_at: new Date('2026-12-08T10:00:00Z'),
        author: data.created_by ? { id: data.created_by, first_name: 'Ana', last_name: 'Ruiz' } : null,
      };
      rows.push(row);
      return row;
    }),
  };
  return { prisma: { template_versions }, rows };
}

const CONTEXT = { store_id: 10, organization_id: 1, user_id: 7 } as never;

describe('TemplateVersionsService (QUI-1199 D9)', () => {
  beforeEach(() => jest.spyOn(RequestContextService, 'getContext').mockReturnValue(CONTEXT));
  afterEach(() => jest.restoreAllMocks());

  it('la primera edición guarda antes lo que había como «Original» y luego la nueva versión', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);

    await service.record({
      channel: 'print',
      ref: 'pos_sale_ticket',
      before: { template_id: null, overrides: null },
      after: { template_id: null, overrides: { styles: { font_size: 11 } } },
    });

    expect(rows.map((r) => [r.version, r.source, r.label, r.store_id, r.created_by])).toEqual([
      [1, 'original', 'Original', 10, 7],
      [2, 'manual', null, 10, 7],
    ]);
    expect(rows[0].snapshot).toEqual({ template_id: null, overrides: null });
  });

  it('las ediciones siguientes solo agregan la versión siguiente', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);
    const record = (n: number) =>
      service.record({ channel: 'email', ref: '5', before: { subject: `s${n - 1}` }, after: { subject: `s${n}` } });

    await record(1);
    await record(2);

    expect(rows.map((r) => [r.version, r.source])).toEqual([
      [1, 'original'],
      [2, 'manual'],
      [3, 'manual'],
    ]);
  });

  it('una plantilla nueva no tiene «Original»: su primera versión es la creada', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);

    await service.record({ channel: 'whatsapp', ref: '9', after: { design: {} }, label: 'Creada' });

    expect(rows.map((r) => [r.version, r.source, r.label])).toEqual([[1, 'manual', 'Creada']]);
  });

  it('activar o desactivar (mismo contenido) no crea versión', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);

    await service.record({
      channel: 'print',
      ref: 'kitchen_ticket',
      before: { overrides: { a: 1, b: [1, 2] }, template_id: 3 },
      after: { template_id: 3, overrides: { b: [1, 2], a: 1 } },
    });

    expect(rows).toHaveLength(0);
  });

  it('guarda el origen pedido (vex, restore, factory) y la etiqueta', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);

    await service.record({ channel: 'email', ref: '5', after: { subject: 'a' } });
    await service.record({
      channel: 'email',
      ref: '5',
      before: { subject: 'a' },
      after: { subject: 'b' },
      source: 'restore',
      label: 'Restaurada la versión 1',
    });

    expect(rows[1]).toMatchObject({ version: 2, source: 'restore', label: 'Restaurada la versión 1' });
  });

  it('dos guardados a la vez no chocan: el segundo toma el número siguiente', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);
    await service.record({ channel: 'email', ref: '5', after: { subject: 'a' } });
    // The other save already took version 2 between the read and the insert.
    prisma.template_versions.findFirst.mockResolvedValueOnce({ version: 1 } as never);
    rows.push({ ...rows[0], id: 99, version: 2 });

    await service.record({ channel: 'email', ref: '5', before: { subject: 'a' }, after: { subject: 'c' } });

    expect(rows.map((r) => r.version)).toEqual([1, 2, 3]);
  });

  it('si la versión no se puede escribir, el guardado no falla (regla de oro)', async () => {
    const { prisma } = fakePrisma();
    prisma.template_versions.create.mockRejectedValue(new Error('db down'));
    const service = new TemplateVersionsService(prisma as never);

    await expect(
      service.record({ channel: 'print', ref: 'quotation', after: { template_id: 1, overrides: null } }),
    ).resolves.toBeUndefined();
  });

  it('sin tienda en el contexto (cola) no escribe nada', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(undefined as never);
    const { prisma } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);

    await service.record({ channel: 'print', ref: 'quotation', after: { template_id: 1, overrides: null } });

    expect(prisma.template_versions.create).not.toHaveBeenCalled();
  });

  it('el historial lista de la más nueva a la más vieja con autor y sin el contenido', async () => {
    const { prisma } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);
    await service.record({ channel: 'email', ref: '5', before: { subject: 'a' }, after: { subject: 'b' } });

    const list = await service.list('email', '5');

    expect(list.map((v) => [v.version, v.source, v.author?.name])).toEqual([
      [2, 'manual', 'Ana Ruiz'],
      [1, 'original', 'Ana Ruiz'],
    ]);
    expect(list[0]).not.toHaveProperty('snapshot');
    expect(prisma.template_versions.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { channel: 'email', template_ref: '5' } }),
    );
  });

  it('una versión que no es de esa plantilla responde 404 TEMPLATE_VERSION_NOT_FOUND_001', async () => {
    const { prisma } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);
    await service.record({ channel: 'email', ref: '5', after: { subject: 'a' } });

    await expect(service.get('email', '6', 1)).rejects.toMatchObject({
      errorCode: 'TEMPLATE_VERSION_NOT_FOUND_001',
    });
    await expect(service.get('email', '5', 1)).resolves.toMatchObject({ version: 1, snapshot: { subject: 'a' } });
  });

  it('`first` devuelve la versión 1 (destino de «Restaurar de fábrica» en correo y WhatsApp)', async () => {
    const { prisma } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);
    await service.record({ channel: 'whatsapp', ref: '9', before: { v: 0 }, after: { v: 1 } });

    expect(await service.first('whatsapp', '9')).toMatchObject({ version: 1, source: 'original', snapshot: { v: 0 } });
    expect(await service.first('whatsapp', '10')).toBeNull();
  });

  it('compara contenidos sin importar el orden de las claves', () => {
    expect(sameTemplateSnapshot({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(sameTemplateSnapshot({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameTemplateSnapshot(null, undefined)).toBe(true);
  });
});
