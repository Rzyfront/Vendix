import { RequestContextService } from '@common/context/request-context.service';
import {
  TEMPLATE_VERSIONS_BYTES_BUDGET,
  TEMPLATE_VERSIONS_KEPT,
  TEMPLATE_VERSIONS_MIN_KEPT,
  TemplateVersionsService,
  sameTemplateSnapshot,
  templateVersionsKept,
} from './template-versions.service';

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
  // Plain equality plus the operators the service uses: { not }, { lte }.
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      const actual = row[key as keyof Row];
      if (value && typeof value === 'object' && 'not' in value) return actual !== (value as { not: unknown }).not;
      if (value && typeof value === 'object' && 'lte' in value) return (actual as number) <= (value as { lte: number }).lte;
      return actual === value;
    });
  const sorted = (list: Row[], order?: { version: 'asc' | 'desc' }) =>
    [...list].sort((a, b) => (order?.version === 'desc' ? b.version - a.version : a.version - b.version));
  const template_versions = {
    findFirst: jest.fn(async ({ where, orderBy, skip = 0 }) =>
      sorted(rows.filter((r) => matches(r, where)), orderBy)[skip] ?? null,
    ),
    findMany: jest.fn(async ({ where, orderBy, skip = 0, take }) =>
      sorted(rows.filter((r) => matches(r, where)), orderBy).slice(skip, take === undefined ? undefined : skip + take),
    ),
    count: jest.fn(async ({ where }) => rows.filter((r) => matches(r, where)).length),
    deleteMany: jest.fn(async ({ where }) => {
      const doomed = rows.filter((r) => matches(r, where));
      for (const row of doomed) rows.splice(rows.indexOf(row), 1);
      return { count: doomed.length };
    }),
    create: jest.fn(async ({ data }) => {
      if (rows.some((r) => r.channel === data.channel && r.template_ref === data.template_ref && r.version === data.version)) {
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      }
      const row: Row = {
        ...data,
        id: Math.max(0, ...rows.map((r) => r.id)) + 1,
        created_at: new Date('2026-12-08T10:00:00Z'),
        author: data.created_by ? { id: data.created_by, first_name: 'Ana', last_name: 'Ruiz' } : null,
      };
      rows.push(row);
      return row;
    }),
  };
  // `prune` reads sizes only: (store, channel, ref, limit) → newest first, size = stored JSON length.
  const $queryRaw = jest.fn(async (query: { values: unknown[] }) => {
    const [storeId, channel, ref, limit] = query.values as [number, string, string, number];
    return sorted(
      rows.filter((r) => r.store_id === storeId && r.channel === channel && r.template_ref === ref),
      { version: 'desc' },
    )
      .slice(0, limit)
      .map((r) => ({ version: r.version, size: JSON.stringify(r.snapshot ?? null).length }));
  });
  return { prisma: { template_versions, $queryRaw, withoutScope: () => ({ template_versions }) }, rows };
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

    const { items: list, total, page, limit } = await service.list('email', '5');

    expect(list.map((v) => [v.version, v.source, v.author?.name])).toEqual([
      [2, 'manual', 'Ana Ruiz'],
      [1, 'original', 'Ana Ruiz'],
    ]);
    expect({ total, page, limit }).toEqual({ total: 2, page: 1, limit: 100 });
    expect(list[0]).not.toHaveProperty('snapshot');
    expect(prisma.template_versions.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { channel: 'email', template_ref: '5' } }),
    );
  });

  describe('D97 · historial acotado y paginado', () => {
    const seed = async (service: TemplateVersionsService, count: number) => {
      for (let n = 1; n <= count; n++) {
        await service.record({ channel: 'email', ref: '5', before: { n: n - 1 }, after: { n } });
      }
    };

    it('conserva las últimas 50 versiones más la «Original» y poda el resto', async () => {
      const { prisma, rows } = fakePrisma();
      const service = new TemplateVersionsService(prisma as never);

      await seed(service, 60); // original + 60 saves = 61 rows written

      const kept = rows.map((r) => r.version);
      expect(kept).toHaveLength(51);
      expect(kept[0]).toBe(1); // the original is never pruned
      expect(rows[0].source).toBe('original');
      expect(Math.min(...kept.slice(1))).toBe(12); // newest is 61: 12..61 are the last 50
      expect(Math.max(...kept)).toBe(61);
      expect(await service.first('email', '5')).toMatchObject({ version: 1, source: 'original' });
    });

    it('una plantilla creada en el editor conserva su primera versión («Creada») para restaurar de fábrica', async () => {
      const { prisma, rows } = fakePrisma();
      const service = new TemplateVersionsService(prisma as never);
      await service.record({ channel: 'whatsapp', ref: '9', after: { n: 0 }, label: 'Creada' });
      for (let n = 1; n <= 55; n++) {
        await service.record({ channel: 'whatsapp', ref: '9', before: { n: n - 1 }, after: { n } });
      }

      expect(rows[0]).toMatchObject({ version: 1, label: 'Creada' });
      expect(rows).toHaveLength(51);
    });

    it('r7 H12 · una plantilla pesada conserva menos versiones (por tamaño, mínimo 10); una liviana, 50', async () => {
      expect(templateVersionsKept(Array(60).fill(2_000))).toBe(TEMPLATE_VERSIONS_KEPT);
      expect(templateVersionsKept(Array(60).fill(TEMPLATE_VERSIONS_BYTES_BUDGET / 20))).toBe(20);
      expect(templateVersionsKept(Array(60).fill(1_500_000))).toBe(TEMPLATE_VERSIONS_MIN_KEPT);

      const { prisma, rows } = fakePrisma();
      const service = new TemplateVersionsService(prisma as never);
      const heavy = 'x'.repeat(1_500_000);
      for (let n = 1; n <= 15; n++) {
        await service.record({ channel: 'email', ref: '7', before: { n: n - 1, heavy }, after: { n, heavy } });
      }
      // original + 15 saves = 16 written; the original and the last 10 stay.
      expect(rows.map((r) => r.version)).toEqual([1, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    });

    it('no toca las versiones de otras plantillas', async () => {
      const { prisma, rows } = fakePrisma();
      const service = new TemplateVersionsService(prisma as never);
      await service.record({ channel: 'email', ref: '6', after: { n: 0 } });

      await seed(service, 60);

      expect(rows.filter((r) => r.template_ref === '6')).toHaveLength(1);
    });

    it('pagina: página y tamaño opcionales, con el total', async () => {
      const { prisma } = fakePrisma();
      const service = new TemplateVersionsService(prisma as never);
      await seed(service, 9); // original + 9 = 10 rows

      const second = await service.list('email', '5', { page: 2, limit: 4 });

      expect(second.items.map((v) => v.version)).toEqual([6, 5, 4, 3]);
      expect(second).toMatchObject({ total: 10, page: 2, limit: 4 });
      const all = await service.list('email', '5');
      expect(all.items).toHaveLength(10);
    });

    it('si podar falla, la versión nueva queda escrita', async () => {
      const { prisma, rows } = fakePrisma();
      prisma.template_versions.deleteMany.mockRejectedValue(new Error('db down'));
      const service = new TemplateVersionsService(prisma as never);

      await seed(service, 55);

      expect(rows.some((r) => r.version === 56)).toBe(true);
    });
  });

  describe('H18 · la «Original» se captura antes del primer guardado', () => {
    it('r8 H35 · existing content is «Original»; the content of a new template is «Creada»', async () => {
      const { prisma, rows } = fakePrisma();
      const service = new TemplateVersionsService(prisma as never);

      await service.captureOriginal('email', '5', { subject: 'antes' });
      await service.captureOriginal('whatsapp', '9', { design: {} }, 'Creada');

      expect(rows.map((r) => [r.channel, r.version, r.source, r.label])).toEqual([
        ['email', 1, 'original', 'Original'],
        ['whatsapp', 1, 'original', 'Creada'],
      ]);
    });

    it('guarda lo que había como versión 1 y es idempotente', async () => {
      const { prisma, rows } = fakePrisma();
      const service = new TemplateVersionsService(prisma as never);

      await service.captureOriginal('email', '5', { subject: 'antes' });
      await service.captureOriginal('email', '5', { subject: 'ya editado' });

      expect(rows.map((r) => [r.version, r.source, r.snapshot])).toEqual([[1, 'original', { subject: 'antes' }]]);
      // The save that follows only adds its own version, never a second original.
      await service.record({ channel: 'email', ref: '5', before: { subject: 'antes' }, after: { subject: 'despues' } });
      expect(rows.map((r) => [r.version, r.source])).toEqual([
        [1, 'original'],
        [2, 'manual'],
      ]);
    });

    it('si no se puede guardar el error sube: el guardado no pisa el contenido sin copia', async () => {
      const { prisma } = fakePrisma();
      prisma.template_versions.create.mockRejectedValue(new Error('db down'));
      const service = new TemplateVersionsService(prisma as never);

      await expect(service.captureOriginal('email', '5', { subject: 'antes' })).rejects.toMatchObject({ errorCode: 'TEMPLATE_VERSION_CAPTURE_001' });
    });

    it('una captura simultánea (P2002) no es un error', async () => {
      const { prisma } = fakePrisma();
      prisma.template_versions.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
      const service = new TemplateVersionsService(prisma as never);

      await expect(service.captureOriginal('email', '5', { subject: 'antes' })).resolves.toBeUndefined();
    });

    it('una plantilla nueva (sin contenido previo) no captura nada', async () => {
      const { prisma, rows } = fakePrisma();
      const service = new TemplateVersionsService(prisma as never);

      await service.captureOriginal('email', '5', undefined);
      await service.captureOriginal('email', '5', null);

      expect(rows).toHaveLength(0);
    });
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

  it('r9 H22 · el presupuesto suma el tamaño real de las versiones, no el de la más nueva por 50', async () => {
    // A light newest version over heavy older ones: sized by the newest, all 50
    // would stay (~49 MB). Ten are always kept (9 MB), then six more fit in 16 MB.
    const sizes = [1_000, ...Array(59).fill(1_000_000)];
    expect(templateVersionsKept(sizes)).toBe(16);
  });

  it('r9 H22 · forget solo acepta la referencia de una plantilla (id o lib:<id>)', async () => {
    const { prisma } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);
    for (const ref of ['', 'pos_sale_ticket', '1 OR 1=1', 'lib:', 'lib:0', '-3']) {
      await service.forget('print', ref);
    }
    expect(prisma.template_versions.deleteMany).not.toHaveBeenCalled();
    await service.forget('print', 'lib:4');
    await service.forget('email', '12');
    expect(prisma.template_versions.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('r4 H17 · forget borra el historial de esa plantilla en todas las tiendas y nada más', async () => {
    const { prisma, rows } = fakePrisma();
    const service = new TemplateVersionsService(prisma as never);
    await service.record({ channel: 'email', ref: '7', before: { a: 1 }, after: { a: 2 } });
    await service.record({ channel: 'email', ref: '8', before: { a: 1 }, after: { a: 2 } });
    rows.push({ ...rows[0], id: 99, store_id: 11 });

    await service.forget('email', '7');

    expect(rows.map((r) => r.template_ref)).toEqual(['8', '8']);
    prisma.template_versions.deleteMany.mockRejectedValueOnce(new Error('db down'));
    await expect(service.forget('email', '8')).resolves.toBeUndefined();
  });

  it('compara contenidos sin importar el orden de las claves', () => {
    expect(sameTemplateSnapshot({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(sameTemplateSnapshot({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameTemplateSnapshot(null, undefined)).toBe(true);
  });
});
