import { RequestContextService } from '@common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { DispatchCouriersController } from './dispatch-couriers.controller';
import { DispatchCouriersService } from './dispatch-couriers.service';

interface Row {
  id: number;
  store_id: number;
  name: string;
  normalized_name: string;
  uses_count: number;
  last_used_at: Date | null;
}

/** Base en memoria con el índice único (store_id, normalized_name). */
class FakeDb {
  rows: Row[] = [];
  notes = [{ id: 1, courier_name: 'Juan P.' }];
  private seq = 0;

  private assertUnique(store_id: number, normalized_name: string, id?: number) {
    if (
      this.rows.some(
        (r) => r.store_id === store_id && r.normalized_name === normalized_name && r.id !== id,
      )
    ) {
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    }
  }

  private match(where: any) {
    return this.rows.filter(
      (r) =>
        (where.id === undefined || r.id === where.id) &&
        (where.store_id === undefined || r.store_id === where.store_id),
    );
  }

  dispatch_couriers = {
    findMany: async ({ where }: any) =>
      this.match(where)
        .slice()
        .sort(
          (a, b) =>
            b.uses_count - a.uses_count ||
            (b.last_used_at?.getTime() ?? 0) - (a.last_used_at?.getTime() ?? 0) ||
            a.name.localeCompare(b.name),
        ),
    findFirst: async ({ where }: any) => this.match(where)[0] ?? null,
    create: async ({ data }: any) => {
      this.assertUnique(data.store_id, data.normalized_name);
      const row: Row = { id: ++this.seq, uses_count: 0, last_used_at: null, ...data };
      this.rows.push(row);
      return row;
    },
    updateMany: async ({ where, data }: any) => {
      const found = this.match(where);
      found.forEach((r) => {
        this.assertUnique(r.store_id, data.normalized_name, r.id);
        Object.assign(r, data);
      });
      return { count: found.length };
    },
    update: async ({ where, data }: any) => Object.assign(this.match(where)[0], data),
    deleteMany: async ({ where }: any) => {
      const found = this.match(where);
      this.rows = this.rows.filter((r) => !found.includes(r));
      return { count: found.length };
    },
  };

  $transaction = async (run: any) => run(this);

  $queryRaw = async (sql: any) => {
    const [store_id, ...ids] = sql.values;
    return this.rows
      .filter((r) => r.store_id === store_id && ids.includes(r.id))
      .sort((a, b) => a.id - b.id);
  };

  /** Mismo efecto que el INSERT … ON CONFLICT; el SQL se revisa aparte. */
  $executeRaw = jest.fn(async (sql: any) => {
    const [store_id, name, normalized_name] = sql.values;
    const row = this.rows.find(
      (r) => r.store_id === store_id && r.normalized_name === normalized_name,
    );
    if (row) row.uses_count += 1;
    else {
      this.rows.push({
        id: ++this.seq,
        store_id,
        name,
        normalized_name,
        uses_count: 1,
        last_used_at: new Date(),
      });
    }
    return 1;
  });
}

describe('DispatchCouriersService — domiciliarios rápidos (S7, S8)', () => {
  let db: FakeDb;
  let service: DispatchCouriersService;
  let storeId: number;

  beforeEach(() => {
    storeId = 1;
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockImplementation(() => storeId);
    db = new FakeDb();
    service = new DispatchCouriersService(db as any);
  });

  afterEach(() => jest.restoreAllMocks());

  const names = async () => (await service.findAll()).map((c) => c.name);

  it('«juan», «Juan » y «JUAN» son un solo nombre, con tres usos', async () => {
    await service.recordUse(1, 'juan');
    await service.recordUse(1, 'Juan ');
    await service.recordUse(1, 'JUAN');
    await service.recordUse(1, '  José   Díaz ');
    await service.recordUse(1, 'jose diaz');

    expect(await service.findAll()).toEqual([
      expect.objectContaining({ name: 'juan', uses_count: 3 }),
      expect.objectContaining({ name: 'José Díaz', uses_count: 2 }),
    ]);
  });

  it('el guardado es atómico: inserta o suma en la misma sentencia', async () => {
    await service.recordUse(1, 'Juan');
    const text = db.$executeRaw.mock.calls[0][0].strings.join('?');
    expect(text).toMatch(/ON CONFLICT \(store_id, normalized_name\) DO UPDATE/);
    expect(text).toMatch(/uses_count = dispatch_couriers\.uses_count \+ 1/);
  });

  it('un fallo al guardar el nombre no tumba el despacho', async () => {
    db.$executeRaw.mockRejectedValueOnce(new Error('sin conexión'));
    await expect(service.recordUse(1, 'Juan')).resolves.toBeUndefined();
  });

  it('sin nombre no guarda nada', async () => {
    await service.recordUse(1, '   ');
    await service.recordUse(1, undefined);
    await service.recordUse(1, '...');
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it('los más usados van primero', async () => {
    await service.recordUse(1, 'Ana');
    await service.recordUse(1, 'Beto');
    await service.recordUse(1, 'Beto');
    expect(await names()).toEqual(['Beto', 'Ana']);
  });

  it('otra tienda no los ve, no los edita, no los une y no los borra', async () => {
    await service.recordUse(1, 'Juan');
    await service.recordUse(1, 'Pedro');
    const [a, b] = db.rows;
    storeId = 2;

    expect(await service.findAll()).toEqual([]);
    const missing = { errorCode: 'DSP_COURIER_FIND_001' };
    await expect(service.update(a.id, { name: 'X' })).rejects.toMatchObject(missing);
    await expect(service.merge(a.id, b.id)).rejects.toMatchObject(missing);
    await expect(service.remove(a.id)).rejects.toMatchObject(missing);
    expect(db.rows.map((r) => r.name)).toEqual(['Juan', 'Pedro']);
  });

  it('agregar o editar con un nombre que ya existe avisa', async () => {
    const juan = await service.create({ name: 'Juan' });
    const ana = await service.create({ name: 'Ana' });
    const duplicated = { errorCode: 'DSP_COURIER_DUP_001' };
    await expect(service.create({ name: ' JUÁN ' })).rejects.toMatchObject(duplicated);
    await expect(service.update(ana.id, { name: 'juan' })).rejects.toMatchObject(duplicated);
    await expect(service.create({ name: '...' })).rejects.toMatchObject({
      errorCode: 'DSP_COURIER_NAME_001',
    });
    // Corregir la tilde del propio nombre no choca consigo mismo.
    await expect(service.update(juan.id, { name: 'Juán' })).resolves.toMatchObject({
      name: 'Juán',
    });
  });

  it('señala el parecido por palabras completas', async () => {
    const juan = await service.create({ name: 'Juan' });
    await service.create({ name: 'Juan P.' });
    await service.create({ name: 'Juana' });
    const similar = Object.fromEntries(
      (await service.findAll()).map((c) => [c.name, c.similar_to]),
    );
    expect(similar).toEqual({
      Juan: null,
      'Juan P.': { id: juan.id, name: 'Juan' },
      Juana: null,
    });
  });

  it('no propone unir el nombre más usado a uno que casi no se usa', async () => {
    const row = { store_id: 1, last_used_at: null };
    db.rows = [
      { ...row, id: 1, name: 'Juan', normalized_name: 'juan', uses_count: 0 },
      { ...row, id: 2, name: 'Juan Pérez', normalized_name: 'juan perez', uses_count: 86 },
    ];
    const similar = async () =>
      (await service.findAll()).find((c) => c.id === 2)?.similar_to ?? null;
    await expect(similar()).resolves.toBeNull();
    db.rows[0].uses_count = 86;
    await expect(similar()).resolves.toEqual({ id: 1, name: 'Juan' });
  });

  it('el corto que casi no se usa sugiere el largo, si es el único que empieza así', async () => {
    const row = { store_id: 1, last_used_at: null };
    db.rows = [
      { ...row, id: 1, name: 'Juan', normalized_name: 'juan', uses_count: 2 },
      { ...row, id: 2, name: 'Juan Pérez', normalized_name: 'juan perez', uses_count: 86 },
      { ...row, id: 3, name: 'Juana', normalized_name: 'juana', uses_count: 90 },
    ];
    const similar = async () =>
      (await service.findAll()).find((c) => c.id === 1)?.similar_to ?? null;
    await expect(similar()).resolves.toEqual({ id: 2, name: 'Juan Pérez' });
    db.rows.push({ ...row, id: 4, name: 'Juan Gómez', normalized_name: 'juan gomez', uses_count: 5 });
    await expect(similar()).resolves.toBeNull();
  });

  it('unir suma los despachos y conserva el último uso; borrar quita el nombre; las remisiones no cambian', async () => {
    const old = new Date('2026-01-01');
    const recent = new Date('2026-12-30');
    const base = { store_id: 1 };
    db.rows = [
      { ...base, id: 1, name: 'Juan', normalized_name: 'juan', uses_count: 86, last_used_at: old },
      { ...base, id: 2, name: 'Juan P.', normalized_name: 'juan p', uses_count: 2, last_used_at: recent },
      { ...base, id: 3, name: 'Ana', normalized_name: 'ana', uses_count: 1, last_used_at: null },
    ];

    await expect(service.merge(2, 1)).resolves.toMatchObject({
      id: 1,
      name: 'Juan',
      uses_count: 88,
      last_used_at: recent,
    });
    await service.remove(3);

    expect(await names()).toEqual(['Juan']);
    expect(db.notes).toEqual([{ id: 1, courier_name: 'Juan P.' }]);
    await expect(service.merge(1, 1)).rejects.toMatchObject({
      errorCode: 'DSP_COURIER_MERGE_001',
    });
  });

  it('gestionar exige el permiso de ajustes; ver basta con despachar', () => {
    const permissions = (method: keyof DispatchCouriersController) =>
      Reflect.getMetadata(PERMISSIONS_KEY, DispatchCouriersController.prototype[method]);
    for (const method of ['create', 'update', 'merge', 'remove'] as const) {
      expect(permissions(method)).toEqual(['store:settings:update']);
    }
    expect(permissions('findAll')).toContain('store:dispatch_notes:deliver');
  });
});
