import { BadRequestException } from '@nestjs/common';
import { IsBoolean, IsNumber, IsOptional, IsString } from 'class-validator';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  APPROVED_STATE_ARG,
  RegisteredTool,
  ToolExecutionContext,
} from '../interfaces/tool.interface';
import { ErrorCodes } from '../../../common/errors';
import { WriteBatchExecutorService } from '../../../domains/store/vex/services/write-batch-executor.service';
import { writeBatchArgsHash } from '../../../domains/store/vex/services/write-batch.service';
import { throughJsonb } from '../../../testing/through-jsonb';
import { buildStoreListTools, ListRow, sameValue } from './store-list.factory';

class CreateDto {
  @IsString()
  name: string;
  @IsOptional()
  @IsNumber()
  price?: number;
  @IsOptional()
  @IsBoolean()
  is_active?: boolean = true;
}
class UpdateDto {
  @IsOptional()
  @IsString()
  name?: string;
  @IsOptional()
  @IsNumber()
  price?: number | null;
  @IsOptional()
  @IsNumber()
  place_id?: number;
  // Valor inicial heredado: una edición no puede volver a activar la fila.
  @IsOptional()
  @IsBoolean()
  is_active?: boolean = true;
}

const CONTEXT = { store_id: 7, user_id: 1 } as unknown as ToolExecutionContext;

function setup(
  options: {
    permissions?: string[];
    blocked?: string | null;
    replaces?: boolean;
    /** Desactivar tiene su propio permiso y su propia ruta. */
    retire?: boolean;
  } = {},
) {
  const rows: ListRow[] = [
    { id: 1, name: 'Fletes', price: '10.00', place_id: 1, is_active: true },
    { id: 2, name: 'Arriendo', price: 20, place_id: 1, is_active: false },
  ];
  const service = {
    create: jest.fn(async (dto: any) => {
      const row = { id: rows.length + 1, is_active: true, ...dto };
      rows.push(row);
      return row;
    }),
    update: jest.fn(async (id: number, dto: any) => {
      Object.assign(rows.find((row) => row.id === id)!, dto);
    }),
    retire: jest.fn(async (id: number) => {
      rows.find((row) => row.id === id)!.is_active = false;
    }),
  };
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: 7,
    permissions: options.permissions ?? ['x:create', 'x:update'],
  } as never);
  const [list, save] = buildStoreListTools({
    domain: 'expenses',
    one: 'cosa',
    many: 'cosas',
    feminine: true,
    load: async () => rows.map((row) => ({ ...row })),
    name: (row) => row.name,
    gate: async () => options.blocked ?? null,
    read: {
      tool: 'list_things',
      description: 'x',
      permissions: ['x:read'],
      synonyms: [],
      isActive: (row) => row.is_active,
      columns: (row) => ({ name: row.name }),
    },
    save: {
      tool: 'save_things',
      description: 'x',
      createPermission: 'x:create',
      updatePermission: 'x:update',
      synonyms: [],
      fields: [
        {
          key: 'name',
          label: 'Nombre',
          schema: { type: 'string' },
          required: true,
          maxLength: 20,
        },
        {
          key: 'price',
          label: 'Precio',
          schema: { type: 'number' },
          min: 0,
          nullable: true,
        },
        {
          key: 'place_id',
          label: 'Bodega',
          schema: { type: 'number' },
          lookup: {
            load: async (ids) =>
              new Map(
                [[1, 'Centro'] as const, [2, 'Norte'] as const].filter(([id]) =>
                  ids.includes(id),
                ),
              ),
            missing: 'esa bodega no existe en esta tienda',
          },
        },
        { key: 'is_active', label: 'Activa', schema: { type: 'boolean' } },
      ],
      dto: { create: CreateDto, update: UpdateDto },
      unique: [{ key: 'name', label: 'el nombre' }],
      checkWith: 'list_things',
      replaces: options.replaces,
      ...(options.retire && {
        retire: { permission: 'x:delete', run: (id) => service.retire(id) },
      }),
      create: (dto) => service.create(dto),
      update: (id, dto) => service.update(id, dto),
      undoCreated: { permission: 'x:update', run: (id) => service.retire(id) },
    },
  });
  return { rows, service, list, save };
}

/**
 * El circuito real: la tarjeta firma lo que mostró, el lote se guarda en JSONB
 * y el cambio lo recibe con las claves en otro orden.
 */
async function approve(tool: RegisteredTool, items: unknown[]) {
  const card = await tool.preview!({ items }, CONTEXT);
  return {
    card,
    args: throughJsonb({ items, [APPROVED_STATE_ARG]: card.approvedState }),
  };
}
const run = async (tool: RegisteredTool, args: any) =>
  JSON.parse(await tool.handler!(args, CONTEXT));

afterEach(() => jest.restoreAllMocks());

describe('listas de la tienda · consulta', () => {
  it('busca por nombre, esconde lo inactivo y dice cuántos esconde', async () => {
    const { list } = setup();
    const all = JSON.parse(await list.handler!({}, CONTEXT));
    expect(all.rows).toEqual([{ id: 1, name: 'Fletes' }]);
    expect(all.inactivos).toContain('Hay 1 sin mostrar');
    const found = JSON.parse(
      await list.handler!({ search: 'ARRIENDO', include_inactive: true }, CONTEXT),
    );
    expect(found.rows).toEqual([{ id: 2, name: 'Arriendo' }]);
  });

  it('respeta el bloqueo por tipo de negocio de la pantalla', async () => {
    const { list } = setup({ blocked: 'No disponible' });
    expect(JSON.parse(await list.handler!({}, CONTEXT))).toEqual({
      error: 'No disponible',
    });
  });
});

describe('listas de la tienda · tarjeta', () => {
  it('muestra cada alta y cada cambio con antes, después y nombres', async () => {
    const { save, service } = setup();
    const card = await save.preview!(
      {
        items: [
          { id: 1, price: 15, place_id: 2 },
          { name: 'Nómina', price: 5 },
        ],
      },
      CONTEXT,
    );
    expect(card.status).toBe('ok');
    expect(card.label).toBe('Crear 1 cosa y cambiar 1 cosa');
    expect(card.affectedRecords).toBe(2);
    expect(card.changes).toEqual([
      expect.objectContaining({ label: 'Fletes · Precio', from: '10.00', to: '15' }),
      expect.objectContaining({ label: 'Fletes · Bodega', from: 'Centro', to: 'Norte' }),
      expect.objectContaining({
        label: 'Nueva: Nómina',
        from: 'No existe',
        to: 'Nombre: Nómina · Precio: 5',
      }),
    ]);
    expect(service.create).not.toHaveBeenCalled();
    expect(service.update).not.toHaveBeenCalled();
  });

  it('aparta lo dudoso con su razón y deja pasar lo demás', async () => {
    const { save } = setup();
    const card = await save.preview!(
      {
        items: [
          { name: 'Nómina' },
          { name: 'nomina' },
          { name: ' FLETES ' },
          { price: 3 },
          { name: 'Aseo', price: -1 },
          { name: 'Luz', place_id: 99 },
          { name: 'Agua', otro: 1 },
          { id: 55, name: 'De otra tienda' },
          { id: 1, price: 10 },
          { id: 2, name: '' },
        ],
      },
      CONTEXT,
    );
    expect(card.affectedRecords).toBe(1);
    expect(card.status).toBe('warning');
    for (const reason of [
      'el nombre «nomina» está dos veces en el pedido',
      'ya hay una con el nombre «FLETES» (id 1)',
      'falta nombre',
      'precio no puede ser menor que 0',
      'esa bodega no existe en esta tienda (id 99)',
      'el dato «otro» no se puede cambiar desde aquí',
      'no hay cosa con ese id en esta tienda',
      'Fletes: ya está así',
      'nombre no puede quedar vacío',
    ])
      expect(card.message).toContain(reason);
  });

  it('crear y editar exigen cada uno su permiso', async () => {
    const { save } = setup({ permissions: ['x:update'] });
    expect(save.permissionCheck!(['x:update'])).toBe(true);
    expect(save.permissionCheck!(['x:read'])).toBe(false);
    const card = await save.preview!(
      { items: [{ name: 'Nómina' }, { id: 1, price: 15 }] },
      CONTEXT,
    );
    expect(card.affectedRecords).toBe(1);
    expect(card.message).toContain('Nómina: tu rol no permite crear cosas');
  });

  it('no propone más de 100, ni nada fuera de una tienda o bloqueado', async () => {
    const { save } = setup();
    const items = Array.from({ length: 101 }, (_, i) => ({ name: `N${i}` }));
    expect((await save.preview!({ items }, CONTEXT)).message).toContain('hasta 100');
    expect(
      (await save.preview!({ items: [{ name: 'A' }] }, {} as never)).status,
    ).toBe('error');
    const { save: closed } = setup({ blocked: 'No disponible' });
    expect(
      (await closed.preview!({ items: [{ name: 'A' }] }, CONTEXT)).message,
    ).toBe('No disponible');
  });
});

describe('listas de la tienda · guardar', () => {
  it('sin tarjeta aprobada no guarda nada', async () => {
    const { save, service } = setup();
    expect(await run(save, { items: [{ name: 'Nómina' }] })).toMatchObject({
      error_code: 'NOT_APPLIED',
    });
    expect(service.create).not.toHaveBeenCalled();
  });

  it('guarda por el servicio, vuelve a leer y no toca lo que no se pidió', async () => {
    const { save, service } = setup();
    const { args } = await approve(save, [
      { id: 2, price: null },
      { name: 'Nómina', price: 5 },
    ]);
    const out = await run(save, args);
    expect({ ...service.update.mock.calls[0][1] }).toEqual({ price: null });
    expect(out).toMatchObject({
      created_ids: [3],
      updated_ids: [2],
      summary: 'Se creó 1 cosa. Se cambió 1 cosa.',
      verificado: true,
    });
    expect(out.revisar).toBeUndefined();
  });

  it('guarda lo aprobado aunque el lote devuelva las claves en otro orden', async () => {
    const { save, service } = setup();
    const items = [
      { price: 5, name: 'Nómina' },
      { id: 1, place_id: 2, name: 'Fletes y acarreos', price: 15 },
    ];
    const { card, args } = await approve(save, items);
    expect(card.affectedRecords).toBe(2);
    expect(Object.keys(args.items[0] as object)).not.toEqual(Object.keys(items[0]));
    // Pasados 30 minutos el lote compara la tarjeta entera.
    expect(await save.preview!({ items: args.items }, CONTEXT)).toEqual(card);
    const out = await run(save, args);
    expect(out).toMatchObject({ created_ids: [3], updated_ids: [1] });
    expect(out.no_incluidos).toBeUndefined();
    expect(service.create).toHaveBeenCalledTimes(1);
  });

  it('si reemplaza el registro entero, no pisa un cambio hecho mientras guardaba', async () => {
    const { save, service, rows } = setup({ replaces: true });
    const { args } = await approve(save, [
      { id: 1, price: 15 },
      { id: 2, price: 30 },
    ]);
    service.update.mockImplementationOnce(async (id, dto) => {
      Object.assign(rows.find((row) => row.id === id)!, dto);
      rows[1].name = 'Arriendo local';
    });
    const out = await run(save, args);
    expect(out.updated_ids).toEqual([1]);
    expect(out.no_incluidos).toContain('Arriendo: alguien lo cambió');
    expect(rows[1].price).toBe(20);
  });

  it('lo que cambió después de la tarjeta queda igual', async () => {
    const { save, service, rows } = setup();
    const { args } = await approve(save, [
      { id: 1, price: 15 },
      { id: 2, price: 30 },
    ]);
    rows[0].price = 12;
    const out = await run(save, args);
    expect(service.update).toHaveBeenCalledTimes(1);
    expect(out.updated_ids).toEqual([2]);
    expect(out.no_incluidos).toContain('Fletes: cambió después');
  });

  it('una tarjeta vieja no vence entera porque cambió un elemento: solo ese se aparta', async () => {
    const { save, service, rows } = setup();
    // Así lo lee el lote cuando la tarjeta esperó más de 30 minutos.
    expect(save.revalidatesRows).toBe(true);
    const { card, args } = await approve(save, [
      { id: 1, price: 15 },
      { id: 2, price: 30 },
      { name: 'Nómina', price: 5 },
    ]);
    rows[0].price = 12;
    // Comparar la tarjeta entera la habría vencido sin guardar nada.
    expect(await save.preview!({ items: args.items }, CONTEXT)).not.toEqual(card);
    const out = await run(save, args);
    expect(out).toMatchObject({ created_ids: [3], updated_ids: [2] });
    expect(out.no_incluidos).toContain('Fletes: cambió después');
    expect(rows[0].price).toBe(12);
    expect(service.update).toHaveBeenCalledTimes(1);
  });

  it('un elemento agregado al pedido después de aprobar no se guarda', async () => {
    const { save, service } = setup();
    const { args } = await approve(save, [{ name: 'Nómina' }]);
    const out = await run(save, {
      ...args,
      items: [...args.items, { name: 'Colada' }],
    });
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(out.no_incluidos).toContain('Colada: no estaba en la tarjeta aprobada');
  });

  it('un rechazo del servicio no frena a los demás', async () => {
    const { save, service } = setup();
    const { args } = await approve(save, [{ name: 'A' }, { name: 'B' }]);
    service.create.mockRejectedValueOnce(new BadRequestException('Cupo lleno'));
    const out = await run(save, args);
    expect(out.created_ids).toHaveLength(1);
    expect(out.no_incluidos).toMatch(/^A: .*Cupo lleno$/);
  });

  it('una caída a mitad de camino detiene el resto y no se cuenta como «no se guardó»', async () => {
    const { save, service } = setup();
    const { args } = await approve(save, [{ name: 'A' }, { name: 'B' }]);
    service.create.mockRejectedValueOnce(new Error('timeout'));
    const out = await run(save, args);
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(out.error).toContain('No pude confirmar si quedó A');
    expect(out.error_code).toBeUndefined();
  });
});

describe('listas de la tienda · lo que ve la persona al aplicar', () => {
  /** El mismo paso, por el ejecutor del lote. */
  async function throughExecutor(tool: RegisteredTool, args: any) {
    const step: any = {
      step_id: 's1',
      order: 1,
      tool: tool.name,
      arguments: args,
      args_hash: writeBatchArgsHash(tool.name, args),
      label: 'Cambiar cosas',
      status: 'pending',
    };
    const executor: any = new WriteBatchExecutorService(
      {} as never,
      {} as never,
      {
        canonicalName: (name: string) => name,
        get: () => tool,
        executeTool: () => tool.handler!(args, CONTEXT),
      } as never,
      { issue: async () => 'tok' } as never,
      {
        applyDurableEffect: async (_input: any, dispatch: () => Promise<string>) => ({
          output: await dispatch(),
          result: { status: 'ok', effect_status: 'applied' },
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return executor.runStep({ id: 'b1', conversation_id: 1 }, step, 1, {
      dispatching: false,
    });
  }

  it('cuenta lo que no se guardó, con su nombre y su razón', async () => {
    const { save, service } = setup();
    const { args } = await approve(save, [
      { id: 1, price: 15 },
      { id: 2, price: 30 },
    ]);
    service.update.mockRejectedValueOnce(new BadRequestException('Cupo lleno'));
    const { outcome, summary } = await throughExecutor(save, args);
    expect(outcome).toBe('applied');
    expect(summary).toMatch(
      /^Se cambió 1 cosa\. 1 no se guardó: Fletes: .*Cupo lleno\.$/,
    );
  });

  it('con cien nombres largos la cuenta sigue llegando', async () => {
    const { save, service } = setup();
    const items = Array.from({ length: 100 }, (_, i) => ({
      name: `Cosa con nombre ${i}`,
    }));
    const { args } = await approve(save, items);
    let turn = 0;
    const create = service.create.getMockImplementation()!;
    service.create.mockImplementation(async (dto) => {
      if (turn++ % 2) throw new BadRequestException(`Cupo lleno ${dto.name}`);
      return create(dto);
    });
    const { summary, output } = await throughExecutor(save, args);
    expect(summary).toContain('Se crearon 50 cosas. 50 no se guardaron: Cosa');
    expect(summary).toMatch(/ y \d+ más\.$/);
    expect(summary.length).toBeLessThanOrEqual(200);
    // El recibo guardado se corta a 1.000 caracteres.
    expect(output.slice(0, 1000)).toContain('50 no se guardaron');
  });

  it('dice lo que quedó sin confirmar aunque otros sí se guardaran', async () => {
    const { save, service } = setup();
    const { args } = await approve(save, [
      { id: 1, price: 15 },
      { id: 2, price: 30 },
      { name: 'Aseo' },
    ]);
    const update = service.update.getMockImplementation()!;
    service.update
      .mockImplementationOnce(update)
      .mockRejectedValueOnce(new Error('timeout'));
    const { summary } = await throughExecutor(save, args);
    expect(summary).toContain('Se cambió 1 cosa. 1 sin confirmar: Arriendo.');
    expect(summary).toContain('1 no se guardó: Aseo');
  });
});

describe('listas de la tienda · desactivar por la ruta de la pantalla', () => {
  const ALL = ['x:create', 'x:update', 'x:delete'];

  it('exige el permiso de desactivar, sin frenar los demás cambios', async () => {
    const { save } = setup({ retire: true });
    const card = await save.preview!(
      { items: [{ id: 1, is_active: false }, { id: 2, is_active: true }] },
      CONTEXT,
    );
    expect(card.affectedRecords).toBe(1);
    expect(card.message).toContain('Fletes: tu rol no permite desactivar cosas');
  });

  it('desactiva por su ruta y lo demás por la de editar', async () => {
    const { save, service, rows } = setup({ retire: true, permissions: ALL });
    const { args } = await approve(save, [{ id: 1, is_active: false, price: 15 }]);
    const out = await run(save, args);
    expect(service.retire).toHaveBeenCalledWith(1);
    expect({ ...service.update.mock.calls[0][1] }).toEqual({ price: 15 });
    expect(out.verificado).toBe(true);
    expect(rows[0]).toMatchObject({ is_active: false, price: 15 });
  });

  it('si no se puede desactivar, tampoco cambia lo demás', async () => {
    const { save, service } = setup({ retire: true, permissions: ALL });
    const { args } = await approve(save, [{ id: 1, is_active: false, price: 15 }]);
    service.retire.mockRejectedValueOnce(new BadRequestException('Turno abierto'));
    expect(await run(save, args)).toMatchObject({ error_code: 'NOT_APPLIED' });
    expect(service.update).not.toHaveBeenCalled();
  });

  it('deshacer una activación también pasa por ahí', async () => {
    const { save, service } = setup({ retire: true, permissions: ALL });
    const { args } = await approve(save, [{ id: 2, is_active: true }]);
    const snapshot = await save.compensate!.capture(args, CONTEXT);
    const handlerOutput = await save.handler!(args, CONTEXT);
    await save.compensate!.undo({ args, snapshot, handlerOutput, context: CONTEXT } as never);
    expect(service.retire).toHaveBeenCalledWith(2);
    expect(service.update).toHaveBeenCalledTimes(1);
  });
});

describe('listas de la tienda · deshacer', () => {
  const undoable = async (items: unknown[]) => {
    const kit = setup();
    const { args } = await approve(kit.save, items);
    const snapshot = await kit.save.compensate!.capture(args, CONTEXT);
    const handlerOutput = await kit.save.handler!(args, CONTEXT);
    const undo = () =>
      kit.save.compensate!.undo({
        args,
        snapshot,
        handlerOutput,
        context: CONTEXT,
      } as never);
    return { ...kit, undo };
  };

  it('devuelve el valor anterior y retira lo creado sin borrarlo', async () => {
    const { undo, rows, service } = await undoable([
      { id: 1, price: 15 },
      { name: 'Nómina' },
    ]);
    const text = await undo();
    expect(text).toContain('Volvió a como estaba: Fletes, Nómina');
    // La base entrega «10.00»; el servicio recibe un número.
    expect(rows[0].price).toBe(10);
    expect(service.retire).toHaveBeenCalledWith(3);
    expect(rows).toHaveLength(3);
  });

  it('no pisa un cambio posterior', async () => {
    const { undo, rows } = await undoable([{ id: 1, price: 15 }]);
    rows[0].price = 99;
    // Con este tipo de error la persona ve la razón y no un mensaje genérico.
    await expect(undo()).rejects.toMatchObject({
      errorCode: ErrorCodes.SYS_CONFLICT_001.code,
      message: expect.stringContaining('se volvió a cambiar después'),
    });
    expect(rows[0].price).toBe(99);
  });
});

it('compara el mismo dato aunque llegue escrito distinto', () => {
  expect(sameValue('10.00', 10)).toBe(true);
  expect(sameValue(new Date('2026-12-24T00:00:00Z'), '2026-12-24')).toBe(true);
  expect(sameValue(null, '')).toBe(true);
  expect(sameValue('007', 7)).toBe(false);
});
