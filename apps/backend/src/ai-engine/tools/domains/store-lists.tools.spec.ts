import { ConflictException } from '@nestjs/common';
import { buildPlanCharge } from '../../../domains/store/membership-plans/utils/plan-charge.util';
import { RequestContextService } from '../../../common/context/request-context.service';
import { APPROVED_STATE_ARG, RegisteredTool } from '../interfaces/tool.interface';
import { throughJsonb } from '../../../testing/through-jsonb';
import { createBudgetListTools } from './accounting-lists.tools';
import { createLodgingRateTools, createRoomTypeTools } from './lodging-lists.tools';
import {
  createBrandListTools,
  createCashRegisterListTools,
  createCategoryListTools,
  createCustomFieldTools,
  createMembershipPlanListTools,
  createQuickReplyTools,
} from './store-lists.tools';
import {
  createAvailableShippingTools,
  createPaymentMethodListTools,
  createPriceTierListTools,
  createReturnOrderListTools,
} from './store-lists-read.tools';
import {
  createKitchenScreenTools,
  createProductOptionGroupTools,
  createProductionPlantTools,
  createServiceStationTools,
} from './venue-lists.tools';

/** Lo propio de cada lista; lo común está en `store-list.factory.spec.ts`. */

const CONTEXT = { store_id: 7, user_id: 1 } as never;
const moduleGate = {
  blockFor: async () => null,
  blockForLodging: async () => null,
  blockForServiceStations: async () => null,
} as never;
const names = async () =>
  new Map([
    [1, 'Uno'],
    [2, 'Dos'],
  ]);
const lookups = {
  locations: names,
  products: names,
  variants: async () =>
    new Map([
      [11, { name: 'Pequeña', product_id: 1 }],
      [12, { name: 'Grande', product_id: 1 }],
      [21, { name: 'Ajena', product_id: 2 }],
    ]),
  categories: names,
  roomTypes: names,
  intakeTemplates: names,
  timezone: async () => 'America/Bogota',
  currentUser: async () => ({ id: 1 }),
} as never;

const pick = (tools: RegisteredTool[], name: string) =>
  tools.find((tool) => tool.name === name)!;
const preview = (tool: RegisteredTool, ...items: unknown[]) =>
  tool.preview!({ items }, CONTEXT);
/** Tarjeta, aprobación, cambio y (si se pide) deshacer. */
async function apply(tool: RegisteredTool, ...items: unknown[]) {
  const card = await preview(tool, ...items);
  // El lote guarda el pedido en JSONB: las claves vuelven en otro orden.
  const args = throughJsonb({ items, [APPROVED_STATE_ARG]: card.approvedState });
  const snapshot = await tool.compensate!.capture(args, CONTEXT);
  const handlerOutput = await tool.handler!(args, CONTEXT);
  return {
    card,
    out: JSON.parse(handlerOutput),
    undo: () =>
      tool.compensate!.undo({
        args,
        snapshot: JSON.parse(JSON.stringify(snapshot)),
        handlerOutput,
        context: CONTEXT,
      } as never),
  };
}
const read = async (tool: RegisteredTool, args = {}) =>
  JSON.parse(await tool.handler!(args, CONTEXT));

let permissions: string[];
beforeEach(() => {
  permissions = [
    'store:cash_registers:create',
    'store:cash_registers:update',
    'store:cash_registers:delete',
    'store:categories:create',
    'store:brands:update',
    'store:categories:update',
    'store:crm_inbox:manage',
    'store:settings:write',
    'store:product_options:manage',
    'store:reservations:update',
    'store:accounting:budgets:create',
    'store:accounting:budgets:update',
    'store:kds:update',
    'store:kds:create',
    'store:kds:delete',
    'store:membership_plans:create',
    'store:membership_plans:update',
    'store:lodging:inventory:write',
  ];
  jest.spyOn(RequestContextService, 'getContext').mockImplementation(
    () => ({ store_id: 7, permissions }) as never,
  );
});
afterEach(() => jest.restoreAllMocks());

describe('cajas', () => {
  it('una caja con turno abierto no se desactiva y las inactivas también se ven', async () => {
    const findAll = jest.fn().mockResolvedValue([
      { id: 1, name: 'Caja 1', code: 'C1', is_active: true, sessions: [{ opened_by_user: { first_name: 'Ana' } }] },
      { id: 2, name: 'Caja 2', code: 'C2', is_active: false, sessions: [] },
    ]);
    const tools = createCashRegisterListTools({
      cashRegistersService: { findAll } as never,
      lookups,
      moduleGate,
    });
    const card = await preview(
      pick(tools, 'save_cash_registers'),
      { id: 1, is_active: false },
      { id: 2, is_active: true },
    );
    expect(card.affectedRecords).toBe(1);
    expect(card.message).toContain('tiene un turno abierto');
    expect(findAll).toHaveBeenCalledWith({ include_inactive: true });
    permissions = permissions.filter((key) => key !== 'store:cash_registers:delete');
    const denied = await preview(pick(tools, 'save_cash_registers'), {
      id: 1,
      is_active: false,
    });
    expect(denied.message).toContain('tu rol no permite desactivar cajas');
    const { rows } = await read(pick(tools, 'list_cash_registers'));
    expect(rows).toEqual([expect.objectContaining({ code: 'C1', open_by: 'Ana' })]);
  });
});

describe('categorías de productos', () => {
  it('aparta la que daría el mismo enlace', async () => {
    const [save] = createCategoryListTools({
      categoriesService: {
        findAll: async () => ({
          data: [{ id: 1, name: 'Té', slug: 'te', state: 'active' }],
          meta: { total: 1 },
        }),
      } as never,
      lookups,
      moduleGate,
    });
    const card = await preview(save, { name: 'Te!' }, { name: 'Postres' });
    expect(card.affectedRecords).toBe(1);
    expect(card.message).toContain('nombre casi igual');
  });
});

describe('marcas', () => {
  it('deshacer un nombre devuelve su enlace, salvo que alguien ya lo cambiara', async () => {
    const row: any = { id: 1, name: 'Colanta', slug: 'colanta-sas', state: 'active' };
    const generateSlug = (name: string) => name.toLowerCase();
    const [save] = createBrandListTools({
      brandsService: {
        findAll: async () => ({ data: [{ ...row }], meta: { total: 1 } }),
        generateSlug,
        update: async (_id: number, dto: any) =>
          Object.assign(row, { ...(dto.name && { slug: generateSlug(dto.name) }) }, dto),
      } as never,
      lookups,
      moduleGate,
    });
    const first = await apply(save, { id: 1, name: 'Alpina' });
    await first.undo();
    expect(row).toMatchObject({ name: 'Colanta', slug: 'colanta-sas' });

    const second = await apply(save, { id: 1, name: 'Alpina' });
    row.slug = 'alpina-oficial';
    await expect(second.undo()).rejects.toThrow('se volvió a cambiar después');
    expect(row).toMatchObject({ name: 'Alpina', slug: 'alpina-oficial' });
  });
});

describe('respuestas rápidas', () => {
  it('guarda el atajo como lo guarda la pantalla y retira lo creado sin borrarlo', async () => {
    const rows: any[] = [];
    const service = {
      list: async () => rows,
      create: jest.fn(async (dto) => {
        rows.push({ id: 1, is_active: true, ...dto });
        return rows[0];
      }),
      update: jest.fn(async (id, dto) => Object.assign(rows[0], dto)),
    };
    const tools = createQuickReplyTools({ quickRepliesService: service as never });
    const { out, undo } = await apply(pick(tools, 'save_quick_replies'), {
      title: 'Horario',
      shortcut: '/Horario',
      body: 'Abrimos a las 8',
    });
    expect(out.verificado).toBe(true);
    expect(rows[0].shortcut).toBe('horario');
    await undo();
    expect(service.update).toHaveBeenCalledWith(1, { is_active: false });
  });
});

describe('campos personalizados', () => {
  it('las opciones solo van en listas, y activar va por su propia ruta', async () => {
    const row = {
      id: 1,
      label: 'Talla',
      field_key: 'talla',
      entity_type: 'customer',
      field_type: 'text',
      is_active: true,
    };
    const service = {
      listFields: async () => [row],
      updateField: jest.fn(),
      toggleField: jest.fn(async (_id, value) => {
        row.is_active = value;
      }),
    };
    const save = pick(
      createCustomFieldTools({ metadataFieldsService: service as never }),
      'save_custom_fields',
    );
    const card = await preview(
      save,
      { label: 'Alergias', entity_type: 'customer', field_type: 'select' },
      { label: 'Talla', entity_type: 'customer', field_type: 'text' },
      { id: 1, options: ['S'] },
      { id: 1, field_type: 'date' },
    );
    expect(card.status).toBe('error');
    for (const reason of [
      'falta decir sus opciones',
      'ya hay un campo con ese nombre ahí',
      'solo aplican al tipo lista',
      'tipo no se cambia después de crear',
    ])
      expect(card.message).toContain(reason);
    await apply(save, { id: 1, is_active: false });
    expect(service.toggleField).toHaveBeenCalledWith(1, false);
    expect(service.updateField).not.toHaveBeenCalled();
  });
});

describe('estaciones', () => {
  it('el bloque y su precio van juntos: cambia uno y conserva el otro', async () => {
    const row = {
      id: 1,
      name: 'Cancha 1',
      status: 'active',
      rental_block_minutes: 60,
      rental_block_price: '50000.00',
    };
    const update = jest.fn(async (_id, dto) => Object.assign(row, dto));
    const save = pick(
      createServiceStationTools({
        serviceStationsService: {
          findAll: async () => ({ data: [{ ...row }], total: 1 }),
          update,
        } as never,
        lookups,
        moduleGate,
      }),
      'save_service_stations',
    );
    const { undo } = await apply(save, { id: 1, rental_block_price: 60000 });
    expect({ ...update.mock.calls[0][1] }).toEqual({
      rental_block_minutes: 60,
      rental_block_price: 60000,
    });
    await undo();
    expect(row.rental_block_price).toBe(50000);
    const card = await preview(save, {
      name: 'Cancha 2',
      intake_template_id: 1,
      rental_block_minutes: 60,
    });
    expect(card.message).toContain('necesita los minutos del bloque y su precio');
    const priced = await preview(save, {
      name: 'Cancha 3',
      intake_template_id: 1,
      rental_block_minutes: 60,
      rental_block_price: 50000,
    });
    expect(priced.message).toContain('Cancha 3: el alquiler queda sin impuesto');
  });

  it.each([
    [{ rental_tax_category_id: 4, rental_tax_is_inclusive: false }, ' más impuesto (se suma al cobrar)', 'más impuesto (se suma al cobrar)'],
    [{ rental_tax_category_id: 4, rental_tax_is_inclusive: true }, ' (impuesto incluido)', '(impuesto incluido)'],
    [{ rental_tax_category_id: null, rental_tax_is_inclusive: true }, '', 'sin impuesto'],
  ])('dice si el impuesto del alquiler va aparte: %j', async (tax, suffix, listed) => {
    const row = {
      id: 1,
      name: 'Cancha 1',
      status: 'active',
      rental_block_minutes: 60,
      rental_block_price: '50000.00',
      ...tax,
    };
    const tools = createServiceStationTools({
      serviceStationsService: {
        findAll: async () => ({ data: [{ ...row }], total: 1 }),
        update: async (_id: number, dto: any) => Object.assign(row, dto),
      } as never,
      lookups,
      moduleGate,
    });
    const { card, out } = await apply(pick(tools, 'save_service_stations'), {
      id: 1,
      rental_block_price: 60000,
    });
    expect(card.changes[0]).toMatchObject({
      from: `$50.000${suffix}`,
      to: `$60.000${suffix}`,
    });
    expect(out.quedo[0]['Precio por bloque']).toBe(`$60.000${suffix}`);
    // Lo que se guarda es el precio aprobado; la regla del impuesto no cambia.
    expect(row).toMatchObject({ rental_block_price: 60000, ...tax });
    const { rows } = await read(pick(tools, 'list_service_stations'));
    expect(rows[0].rental_tax).toBe(listed);
  });

  it('si la regla del impuesto cambió después de la tarjeta, no se guarda', async () => {
    const row = {
      id: 1,
      name: 'Cancha 1',
      status: 'active',
      rental_block_minutes: 60,
      rental_block_price: '50000.00',
      rental_tax_category_id: 4,
      rental_tax_is_inclusive: true,
    };
    const update = jest.fn();
    const save = pick(
      createServiceStationTools({
        serviceStationsService: {
          findAll: async () => ({ data: [{ ...row }], total: 1 }),
          update,
        } as never,
        lookups,
        moduleGate,
      }),
      'save_service_stations',
    );
    const items = [{ id: 1, rental_block_price: 60000 }];
    const { approvedState } = await preview(save, ...items);
    row.rental_tax_is_inclusive = false;
    const out = JSON.parse(
      await save.handler!({ items, [APPROVED_STATE_ARG]: approvedState }, CONTEXT),
    );
    expect(out.error).toContain('cambió después de que se mostró la tarjeta');
    expect(update).not.toHaveBeenCalled();
  });
});

describe('pantallas de cocina', () => {
  const kitchen = (open: number[] = []) => {
    const rows = [
      { id: 1, name: 'Parrilla', code: 'P', is_default: true, is_active: true },
      { id: 2, name: 'Bar', code: 'B', is_default: false, is_active: true },
      { id: 3, name: 'Postres', code: 'PO', is_default: false, is_active: true },
    ];
    const kdsService = {
      findAll: async () => rows.map((row) => ({ ...row })),
      findOpenStationIds: async () => new Set(open),
      update: jest.fn(),
      remove: jest.fn(async (id: number) => {
        rows.find((row) => row.id === id)!.is_active = false;
      }),
    };
    const save = pick(
      createKitchenScreenTools({ kdsService: kdsService as never, lookups, moduleGate }),
      'save_kitchen_screens',
    );
    return { save, kdsService };
  };

  it('con turno abierto no se desactiva; las demás, por la ruta de la pantalla', async () => {
    const { save, kdsService } = kitchen([2]);
    const { card, out } = await apply(
      save,
      { id: 2, is_active: false },
      { id: 3, is_active: false },
    );
    expect(card.affectedRecords).toBe(1);
    expect(card.message).toContain('Bar (B): tiene un turno abierto');
    expect(out.updated_ids).toEqual([3]);
    expect(kdsService.remove).toHaveBeenCalledWith(3);
    expect(kdsService.update).not.toHaveBeenCalled();
  });

  it('desactivar exige su propio permiso', async () => {
    permissions = permissions.filter((key) => key !== 'store:kds:delete');
    const card = await preview(kitchen().save, { id: 3, is_active: false });
    expect(card.status).toBe('error');
    expect(card.message).toContain('tu rol no permite desactivar');
  });

  it('dice a cuál reemplaza la que recibe por defecto, y solo una por pedido', async () => {
    const save = pick(
      createKitchenScreenTools({
        kdsService: {
          findAll: async () => [
            { id: 1, name: 'Parrilla', code: 'P', is_default: true, is_active: true },
            { id: 2, name: 'Bar', code: 'B', is_default: false, is_active: true },
          ],
          findOpenStationIds: async () => new Set(),
        } as never,
        lookups,
        moduleGate,
      }),
      'save_kitchen_screens',
    );
    const card = await preview(
      save,
      { id: 2, is_default: true },
      { name: 'Postres', code: 'PO', is_default: true },
    );
    expect(card.affectedRecords).toBe(1);
    expect(card.message).toContain('Bar (B): reemplaza a Parrilla');
    expect(card.message).toContain('otra del mismo pedido ya queda por defecto');
  });
});

describe('planes de membresía', () => {
  it('quita el límite de ingresos, y deshacer lo devuelve', async () => {
    const row: any = {
      id: 1,
      name: 'Mensual',
      code: 'M',
      access_limit_per_period: 12,
      class_limit_per_period: null,
    };
    const update = jest.fn(async (_id, dto) => Object.assign(row, dto));
    const save = pick(
      createMembershipPlanListTools({
        membershipPlansService: {
          findAll: async () => ({ data: [{ ...row }], meta: { total: 1 } }),
          update,
        } as never,
        lookups,
        moduleGate,
      }),
      'save_membership_plans',
    );
    const { card, undo } = await apply(save, {
      id: 1,
      access_limit_per_period: null,
      class_limit_per_period: 4,
    });
    expect(card.changes[0]).toMatchObject({ from: '12', to: 'vacío' });
    expect(row).toMatchObject({ access_limit_per_period: null, class_limit_per_period: 4 });
    await undo();
    expect(row).toMatchObject({ access_limit_per_period: 12, class_limit_per_period: null });
  });
});

describe('planes de membresía: el precio es lo que se cobra', () => {
  const NOTICE = 'se cobra este valor, sin sumar impuesto';
  const save = () =>
    pick(
      createMembershipPlanListTools({
        membershipPlansService: {
          findAll: async () => ({
            data: [{ id: 1, name: 'Mensual', code: 'M', price: 90000, is_active: true }],
            meta: { total: 1 },
          }),
        } as never,
        lookups,
        moduleGate,
      }),
      'save_membership_plans',
    );

  it.each([
    ['crear', { name: 'Trimestral', code: 'T', price: 240000 }, 'Trimestral'],
    ['cambiar el precio', { id: 1, price: 100000 }, 'Mensual'],
    ['elegir el servicio', { id: 1, product_id: 1 }, 'Mensual'],
  ])('al %s la tarjeta avisa que no se suma impuesto', async (_name, item, plan) => {
    const card = await preview(save(), item);
    expect(card.status).toBe('warning');
    expect(card.message).toContain(`${plan}: ${NOTICE}`);
  });

  it('si no toca el precio ni el servicio, no avisa', async () => {
    const card = await preview(save(), { id: 1, duration_days: 31 });
    expect(card.message ?? '').not.toContain(NOTICE);
  });
});

describe('planes de membresía con impuesto', () => {
  const setup = (plan: Record<string, unknown> = {}) => {
    const row: any = {
      id: 1,
      name: 'Mensual',
      code: 'M',
      price: 100000,
      is_active: true,
      tax_category_id: null,
      tax_is_inclusive: false,
      ...plan,
    };
    const service = {
      findAll: async () => ({ data: [{ ...row }], meta: { total: 1 } }),
      // Como el servicio: un impuesto nuevo sin modo toma la regla de la tienda.
      update: jest.fn(async (_id: number, dto: any) => {
        const isNew = dto.tax_category_id && dto.tax_category_id !== row.tax_category_id;
        const mode = dto.tax_is_inclusive ?? (isNew ? true : row.tax_is_inclusive);
        return Object.assign(row, dto, { tax_is_inclusive: mode });
      }),
      taxNames: async () =>
        new Map([
          [7, 'IVA 19%'],
          [8, 'INC 8%'],
        ]),
      assertTaxAssignable: jest.fn(async () => undefined),
      defaultInclusive: async () => true,
      productTaxes: async () => [{ id: 9, name: 'IVA 5%' }],
      chargeFor: async (p: any) =>
        buildPlanCharge(Number(p.price), {
          tax_rate_id: 5,
          name: 'IVA 19%',
          rate: 0.19,
          tax_type: 'iva' as never,
          is_inclusive: p.tax_is_inclusive,
        }),
    };
    const save = pick(
      createMembershipPlanListTools({
        membershipPlansService: service as never,
        lookups,
        moduleGate,
      }),
      'save_membership_plans',
    );
    return { row, service, save };
  };

  it('le pone el impuesto con la regla de la tienda, y deshacer lo quita', async () => {
    const { row, save } = setup();
    const { card, undo } = await apply(save, { id: 1, tax_category_id: 7 });
    expect(card.changes).toEqual([
      expect.objectContaining({ from: 'vacío', to: 'IVA 19%' }),
      expect.objectContaining({ from: 'no', to: 'sí' }),
    ]);
    expect(card.message).toContain('se cobra $84.033,62 + IVA 19% $15.966,38 = $100.000');
    expect(card.message).not.toContain('sin sumar impuesto');
    expect(row).toMatchObject({ tax_category_id: 7, tax_is_inclusive: true });
    await undo();
    expect(row).toMatchObject({ tax_category_id: null, tax_is_inclusive: false });
  });

  // La tienda lo tiene «incluido» y el plan «agregado»: deshacer no puede cambiar lo que cobra.
  it.each([
    ['quitar', { tax_category_id: null }],
    ['cambiar', { tax_category_id: 8 }],
    ['cambiar sin tocar el modo', { tax_category_id: 8, tax_is_inclusive: false }],
  ])('%s el impuesto y deshacer devuelve el modo del plan', async (_case, change) => {
    const { row, save } = setup({ tax_category_id: 7, tax_is_inclusive: false });
    const { undo } = await apply(save, { id: 1, ...change });
    expect(row.tax_category_id).toBe(change.tax_category_id);
    await undo();
    expect(row).toMatchObject({ tax_category_id: 7, tax_is_inclusive: false });
  });

  it('no deshace si después alguien cambió el modo', async () => {
    const { row, save } = setup({ tax_category_id: 7, tax_is_inclusive: false });
    const { undo } = await apply(save, { id: 1, tax_category_id: 8, tax_is_inclusive: false });
    row.tax_is_inclusive = true;
    await expect(undo()).rejects.toThrow('se volvió a cambiar después');
    expect(row).toMatchObject({ tax_category_id: 8, tax_is_inclusive: true });
  });

  it('respeta «agregado» aunque la tienda lo tenga incluido', async () => {
    const { row, save } = setup();
    const { card } = await apply(save, { id: 1, tax_category_id: 7, tax_is_inclusive: false });
    expect(card.message).toContain('se cobra $100.000 + IVA 19% $19.000 = $119.000');
    expect(row).toMatchObject({ tax_category_id: 7, tax_is_inclusive: false });
  });

  it('al cambiar el precio de un plan con impuesto dice el total nuevo', async () => {
    const { save } = setup({ tax_category_id: 7 });
    const card = await preview(save, { id: 1, price: 200000 });
    expect(card.message).toContain('se cobra $200.000 + IVA 19% $38.000 = $238.000');
  });

  it('avisa cuando el servicio lleva otro impuesto', async () => {
    const { save } = setup({ product_id: 1 });
    const card = await preview(save, { id: 1, tax_category_id: 7 });
    expect(card.message).toContain('el servicio lleva IVA 5%, pero manda el impuesto del plan');
  });

  it('al quitar el impuesto vuelve el aviso de siempre', async () => {
    const { save } = setup({ tax_category_id: 7 });
    const card = await preview(save, { id: 1, tax_category_id: null });
    expect(card.message).toContain('se cobra este valor, sin sumar impuesto');
  });

  it('un impuesto que la tienda no puede cobrar se aparta con su razón', async () => {
    const { save, service } = setup();
    service.assertTaxAssignable.mockRejectedValue(new ConflictException('No eres responsable de IVA.'));
    const card = await preview(save, { id: 1, tax_category_id: 7 });
    expect(card.status).toBe('error');
    expect(card.message).toContain('No eres responsable de IVA');
  });

  it('no deja marcar «incluido» sin impuesto', async () => {
    const { save } = setup();
    const card = await preview(save, { id: 1, tax_is_inclusive: true });
    expect(card.message).toContain('falta decir qué impuesto lleva');
  });
});

describe('tipos de habitación', () => {
  it('al crear avisa que queda sin impuesto y rotula el precio', async () => {
    const save = pick(
      createRoomTypeTools({
        unitTypesService: { findAll: async () => [] } as never,
        moduleGate,
      }),
      'save_room_types',
    );
    const card = await preview(save, { name: 'Cabaña', max_adults: 4, base_price: 280000 });
    expect(card.changes[0].to).toContain('(antes de impuestos): $280.000');
    expect(card.status).toBe('warning');
    expect(card.message).toContain('Cabaña: se crea sin impuesto');
  });

  it('al cambiar el precio base avisa que los planes tarifarios cobran el suyo', async () => {
    const save = pick(
      createRoomTypeTools({
        unitTypesService: {
          findAll: async () => [
            { id: 1, name: 'Doble', is_active: true, product: { base_price: '200000.00' } },
          ],
        } as never,
        moduleGate,
      }),
      'save_room_types',
    );
    const priced = await preview(save, { id: 1, base_price: 250000 });
    expect(priced.changes[0]).toMatchObject({ from: '$200.000', to: '$250.000' });
    expect(priced.status).toBe('warning');
    expect(priced.message).toContain(
      'Doble: las reservas con plan tarifario cobran el precio del plan',
    );
    expect((await preview(save, { id: 1, name: 'Doble plus' })).status).toBe('ok');
  });
});

describe('tipos de habitación · deshacer la capacidad', () => {
  const setup = () => {
    const row: any = {
      id: 1,
      name: 'Doble',
      base_occupancy: 2,
      max_adults: 2,
      max_children: 0,
      max_occupancy: 3,
      is_active: true,
    };
    const update = jest.fn(async (_id, dto) => {
      const recount = dto.max_adults !== undefined || dto.max_children !== undefined;
      Object.assign(row, dto);
      if (recount && dto.max_occupancy === undefined)
        row.max_occupancy = row.max_adults + row.max_children;
    });
    const save = pick(
      createRoomTypeTools({
        unitTypesService: { findAll: async () => [{ ...row }], update } as never,
        moduleGate,
      }),
      'save_room_types',
    );
    return { row, save };
  };

  it('devuelve el total que se recalculó y respeta lo que cambió otra persona', async () => {
    const { row, save } = setup();
    const { undo } = await apply(save, { id: 1, max_adults: 4 });
    expect(row.max_occupancy).toBe(4);
    row.base_occupancy = 1;
    await undo();
    expect(row).toMatchObject({ max_adults: 2, max_occupancy: 3, base_occupancy: 1 });
  });

  it('si alguien cambió después el total, no se deshace', async () => {
    const { row, save } = setup();
    const { undo } = await apply(save, { id: 1, max_adults: 4 });
    row.max_occupancy = 6;
    await expect(undo()).rejects.toThrow('se volvió a cambiar después');
    expect(row).toMatchObject({ max_adults: 4, max_occupancy: 6 });
  });
});

describe('grupos de adiciones', () => {
  const group = {
    id: 9,
    name: 'Salsas',
    min_select: 0,
    max_select: 2,
    is_required: false,
    scope: 'per_unit',
    sort_order: 3,
    is_active: true,
    options: [
      { id: 71, name: 'BBQ', price_delta: '2000.00', component_type: 'product', component_product_id: 1, quantity: '1' },
    ],
    assignments: [{ product_id: 1 }, { category_id: 2 }],
  };
  it('conserva la opción de siempre y dónde sale el grupo', async () => {
    const replace = jest.fn();
    const save = pick(
      createProductOptionGroupTools({
        productOptionsService: { list: async () => [group], replace } as never,
        lookups,
        moduleGate,
      }),
      'save_product_option_groups',
    );
    const { card } = await apply(save, {
      id: 9,
      options: [
        { name: 'bbq', component_product_id: 1, price_delta: 2500 },
        { name: 'Ajo', component_product_id: 2 },
      ],
    });
    expect(card.changes[0].to).toContain('$2.500');
    const body = replace.mock.calls[0][1];
    expect(body.options.map(({ id, name }: any) => [id, name])).toEqual([
      [71, 'bbq'],
      [undefined, 'Ajo'],
    ]);
    expect(body).toMatchObject({ sort_order: 3, max_select: 2, is_active: true });
    expect(body.assignments).toHaveLength(2);
  });

  it('la tarjeta dice qué opciones, productos y categorías se quitan', async () => {
    const option = (id: number, name: string) => ({ ...group.options[0], id, name });
    const save = pick(
      createProductOptionGroupTools({
        productOptionsService: {
          list: async () => [
            { ...group, options: [option(1, 'Rosada'), option(2, 'Ajo'), option(3, 'BBQ')] },
          ],
        } as never,
        lookups,
        moduleGate,
      }),
      'save_product_option_groups',
    );
    const card = await preview(save, {
      id: 9,
      options: [{ name: 'bbq', component_product_id: 1 }],
      product_ids: [2],
      category_ids: [],
    });
    expect(card.status).toBe('warning');
    expect(card.message).toContain('Salsas: en «Opciones» se quitan Rosada, Ajo');
    expect(card.message).toContain('en «Sale en los productos» se quita Uno');
    expect(card.message).toContain('en «Sale en las categorías» se quita Dos');

    const adds = await preview(save, {
      id: 9,
      options: ['Rosada', 'Ajo', 'BBQ', 'Tártara'].map((name) => ({
        name,
        component_product_id: 1,
      })),
    });
    expect(adds.status).toBe('ok');
  });

  it('la tarjeta nombra la variante y aparta la de otro producto', async () => {
    const small = {
      ...group,
      options: [{ ...group.options[0], component_variant_id: 11 }],
    };
    const save = pick(
      createProductOptionGroupTools({
        productOptionsService: { list: async () => [small] } as never,
        lookups,
        moduleGate,
      }),
      'save_product_option_groups',
    );
    const swap = (component_variant_id: number) =>
      preview(save, {
        id: 9,
        options: [{ name: 'BBQ', component_product_id: 1, component_variant_id }],
      });
    const [change] = (await swap(12)).changes;
    expect(change.from).toContain('producto Uno, variante Pequeña');
    expect(change.to).toContain('producto Uno, variante Grande');
    expect((await swap(21)).message).toContain('la variante de «BBQ» no es de ese producto');
  });

  it('deshacer respeta el mínimo que otra persona cambió después', async () => {
    const row: any = { ...group };
    const replace = jest.fn(async (_id, dto) => {
      const { assignments: _a, options: _o, ...rest } = dto;
      Object.assign(row, rest);
      if (row.is_required) row.min_select = Math.max(1, row.min_select);
    });
    const save = pick(
      createProductOptionGroupTools({
        productOptionsService: { list: async () => [{ ...row }], replace } as never,
        lookups,
        moduleGate,
      }),
      'save_product_option_groups',
    );
    const renamed = await apply(save, { id: 9, name: 'Salsas de la casa' });
    row.min_select = 2;
    await renamed.undo();
    expect(row).toMatchObject({ name: 'Salsas', min_select: 2 });

    row.min_select = 0;
    const required = await apply(save, { id: 9, is_required: true });
    expect(row.min_select).toBe(1);
    await required.undo();
    expect(row).toMatchObject({ is_required: false, min_select: 0 });
  });

  it('aparta la opción con un producto de otra tienda', async () => {
    const save = pick(
      createProductOptionGroupTools({
        productOptionsService: { list: async () => [group] } as never,
        lookups,
        moduleGate,
      }),
      'save_product_option_groups',
    );
    const card = await preview(save, {
      name: 'Toppings',
      options: [{ name: 'Queso', component_product_id: 99 }],
    });
    expect(card.message).toContain('el producto de «Queso» no existe en esta tienda');
  });
});

describe('hospedaje', () => {
  const [RATES] = ['save_lodging_rate_plans'];
  const setup = (plans: any[], seasons: any[] = []) => {
    const update = jest.fn(async (id: number, dto: any) => {
      Object.assign(plans.find((row) => row.id === id)!, dto);
    });
    const tools = createLodgingRateTools({
      ratePlansService: { findAll: async () => plans.map((row) => ({ ...row })), update } as never,
      seasonsService: { findAll: async () => seasons } as never,
      policiesService: { findAll: async () => [] } as never,
      lookups,
    });
    permissions = [...permissions, ...pick(tools, RATES).requiredPermissions!];
    return { tools, update };
  };
  const plan = () => ({
    id: 1,
    name: 'Solo alojamiento',
    is_default: true,
    is_active: true,
    prices: [
      { unit_type_id: 1, season_id: null, day_of_week: null, price: '100000.00' },
      { unit_type_id: 2, season_id: null, day_of_week: null, price: '200000.00' },
    ],
  });

  it('cambiar un precio conserva los demás, y deshacer los devuelve', async () => {
    const plans = [plan()];
    const { tools, update } = setup(plans);
    const { card, undo } = await apply(pick(tools, RATES), {
      id: 1,
      prices: [{ unit_type_id: 2, day_of_week: 5, price: 250000 }],
    });
    // Solo se escribe lo que cambia.
    expect(card.changes[0].to).toBe('Dos vie $250.000');
    expect(update.mock.calls[0][1].prices).toHaveLength(3);
    await undo();
    expect(plans[0].prices).toHaveLength(2);
    expect(plans[0].prices[1].price).toBe(200000);
  });

  it('exige precio base y no apaga el plan por defecto', async () => {
    const { tools } = setup([plan()]);
    const card = await preview(
      pick(tools, RATES),
      { name: 'Con desayuno', prices: [{ unit_type_id: 1, day_of_week: 5, price: 1 }] },
      { id: 1, is_active: false },
    );
    expect(card.message).toContain('necesita su precio base');
    expect(card.message).toContain('es el plan por defecto');
  });

  it('una política con reglas anidadas se guarda tal como se aprobó', async () => {
    const rows: any[] = [];
    const tools = createLodgingRateTools({
      ratePlansService: {} as never,
      seasonsService: {} as never,
      policiesService: {
        findAll: async () => rows,
        create: async (dto: any) => {
          rows.push({ id: 1, is_active: true, ...dto });
          return rows[0];
        },
      } as never,
      lookups,
    });
    const save = pick(tools, 'save_cancellation_policies');
    permissions = [...permissions, ...save.requiredPermissions!];
    const { out } = await apply(save, {
      rules: [{ penalty_value: 1, penalty_type: 'nights', hours_before: 48 }],
      no_show_penalty: { penalty_value: 100, penalty_type: 'percent' },
      name: 'Flexible',
    });
    expect(out).toMatchObject({ created_ids: [1], verificado: true });
  });

  it('dos temporadas cruzadas con igual prioridad no entran', async () => {
    const { tools } = setup(
      [],
      [{ id: 1, name: 'Alta', from_date: new Date('2026-12-15'), to_date: new Date('2027-01-15'), priority: 0, is_active: true }],
    );
    const card = await preview(
      pick(tools, 'save_lodging_seasons'),
      { name: 'Navidad', from_date: '2026-12-20', to_date: '2026-12-26' },
      { name: 'Fin de año', from_date: '2026-12-28', to_date: '2027-01-02', priority: 5 },
      { name: 'Al revés', from_date: '2027-03-10', to_date: '2027-03-01' },
    );
    expect(card.affectedRecords).toBe(1);
    expect(card.message).toContain('se cruza con Alta');
    expect(card.message).toContain('la última noche es antes de la primera');
  });
});

describe('presupuestos', () => {
  const months = (value: number) =>
    Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`month_${String(i + 1).padStart(2, '0')}`, value]),
    );
  const setup = () => {
    const budgets: any[] = [
      { id: 1, name: '2027', status: 'draft', budget_lines: [{ account_id: 1, ...months(100) }] },
      { id: 2, name: '2026', status: 'approved' },
      { id: 3, name: 'Grupo', status: 'draft', owner_scope: 'organization' },
    ];
    const service = {
      findAll: async () => ({ data: budgets, meta: { total: budgets.length } }),
      findOne: async (id: number) => budgets.find((row) => row.id === id),
      create: jest.fn(async (dto) => {
        budgets.push({ id: 4, status: 'draft', ...dto });
        return budgets[3];
      }),
      update: jest.fn(),
      updateLines: jest.fn(async (id, { lines }) => {
        budgets.find((row) => row.id === id).budget_lines = lines;
      }),
    };
    const tools = createBudgetListTools({
      budgetsService: service as never,
      fiscalPeriodsService: { findAll: async () => [{ id: 1, name: 'Año 2027' }] } as never,
      chartOfAccountsService: {
        findAll: async () => [
          { id: 1, code: '5120', name: 'Arriendos', accepts_entries: true, is_active: true },
          { id: 2, code: '5135', name: 'Servicios', accepts_entries: true, is_active: true },
          { id: 3, code: '51', name: 'Operacionales', accepts_entries: false, is_active: true },
          { id: 4, code: '5195', name: 'Diversos', accepts_entries: true, is_active: false },
        ],
      } as never,
    });
    return { service, budgets, save: pick(tools, 'save_budgets') };
  };

  it('solo cambia borradores de la tienda', async () => {
    const { save } = setup();
    const card = await preview(save, { id: 2, name: 'x' }, { id: 3, name: 'y' });
    expect(card.status).toBe('error');
    expect(card.message).toContain('está aprobado');
    expect(card.message).toContain('es de la organización');
  });

  it('aparta el nombre repetido en el mismo periodo, no en otro', async () => {
    const { save, budgets } = setup();
    budgets[0].fiscal_period_id = 1;
    budgets[1].fiscal_period_id = 2;
    budgets[2].fiscal_period_id = 1;
    const card = await preview(
      save,
      { name: '2027', fiscal_period_id: 1 },
      { name: '2026', fiscal_period_id: 1 },
      { name: '2026', fiscal_period_id: 1 },
      { name: 'Grupo', fiscal_period_id: 1 },
    );
    expect(card.affectedRecords).toBe(2);
    expect(card.message).toContain('ya hay un presupuesto «2027» en ese periodo');
    expect(card.message).toContain('ya hay un presupuesto «2026» en ese periodo');
  });

  it('aparta cuentas agrupadoras o inactivas, sin frenar las que ya tenía', async () => {
    const { save, budgets } = setup();
    const line = (account_id: number, value: number) => ({
      account_id,
      months: Array(12).fill(value),
    });
    const card = await preview(
      save,
      { id: 1, lines: [line(3, 50)] },
      { name: 'Otro', fiscal_period_id: 1, lines: [line(4, 50)] },
    );
    expect(card.status).toBe('error');
    expect(card.message).toContain('51 Operacionales está inactiva o solo agrupa');
    expect(card.message).toContain('5195 Diversos está inactiva o solo agrupa');
    budgets[0].budget_lines.push({ account_id: 4, ...months(10) });
    expect((await preview(save, { id: 1, lines: [line(2, 50)] })).status).toBe('ok');
    expect((await preview(save, { id: 1, lines: [line(4, 0)] })).status).toBe('ok');
  });

  it('agrega una cuenta sin tocar las otras, y deshacer la deja en cero', async () => {
    const { save, service, budgets } = setup();
    const { card, undo } = await apply(save, {
      id: 1,
      lines: [{ account_id: 2, months: Array(12).fill(50) }],
    });
    expect(card.changes[0].to).toBe('5135 Servicios: $50 cada mes');
    expect(service.updateLines.mock.calls[0][1].lines).toHaveLength(2);
    expect(service.update).not.toHaveBeenCalled();
    await undo();
    const [first, second] = budgets[0].budget_lines;
    expect([first.month_01, second.month_01]).toEqual([100, 0]);
  });

  it('si el presupuesto quedó creado sin cuentas, no dice que no se guardó', async () => {
    const { save, service } = setup();
    service.updateLines.mockRejectedValueOnce(new Error('caída'));
    const { out } = await apply(save, {
      name: 'Nuevo',
      fiscal_period_id: 1,
      lines: [{ account_id: 1, months: Array(12).fill(1) }],
    });
    expect(out.error).toContain('No pude confirmar');
    expect(out.error_code).toBeUndefined();
  });
});

describe('listas de solo consulta', () => {
  it('tarifas y métodos de envío salen con su nombre e id', async () => {
    const [tiers] = createPriceTierListTools({
      priceTiersService: {
        findAll: async () => ({
          data: [{ id: 3, name: 'Mayorista', discount_percentage: '10.00', is_active: true }],
          meta: { total: 1 },
        }),
      } as never,
    });
    expect((await read(tiers)).rows).toEqual([
      expect.objectContaining({ id: 3, name: 'Mayorista', discount_percentage: 10 }),
    ]);
    const [shipping] = createAvailableShippingTools({
      storeShippingMethodsService: {
        getAvailableForStore: async () => [{ id: 5, name: 'Moto' }],
      } as never,
    });
    expect((await read(shipping)).rows[0]).toMatchObject({ id: 5, name: 'Moto' });
  });

  it('los medios de pago nunca muestran sus credenciales', async () => {
    const [tool] = createPaymentMethodListTools({
      storePaymentMethodsService: {
        getEnabledForStore: async () => [
          { id: 1, display_name: 'Wompi', state: 'enabled', custom_config: { private_key: '****1234' } },
        ],
      } as never,
    });
    const out = JSON.stringify(await read(tool));
    expect(out).toContain('Wompi');
    expect(out).not.toMatch(/custom_config|private_key|1234/);
  });

  it('las devoluciones filtran por estado con el servicio de la pantalla', async () => {
    const findAll = jest.fn().mockResolvedValue([]);
    const [tool] = createReturnOrderListTools({
      returnOrdersService: { findAll } as never,
      lookups,
    });
    await read(tool, { status: 'draft' });
    expect(findAll).toHaveBeenCalledWith(expect.objectContaining({ status: 'draft' }));
  });

  it('la devolución de la noche sale con el día de la tienda', async () => {
    const [tool] = createReturnOrderListTools({
      returnOrdersService: {
        findAll: async () => [
          // 23 de diciembre, 8:30 p. m. en Bogotá.
          { id: 1, type: 'sales_return', created_at: new Date('2026-12-24T01:30:00Z') },
          { id: 2, type: 'sales_return', created_at: new Date('2026-12-24T15:00:00Z') },
        ],
      } as never,
      lookups,
    });
    const { rows } = await read(tool);
    expect(rows.map((row: any) => row.created_at)).toEqual(['2026-12-23', '2026-12-24']);
  });
});

describe('plantas de producción (QUI-1532)', () => {
  const list = async (allowed: string[]) => {
    const findAll = jest.fn().mockResolvedValue([]);
    const tool = pick(
      createProductionPlantTools({
        plantsService: { findAll },
        lookups,
        moduleGate: {
          blockFor: async (key: string) => (allowed.includes(key) ? null : 'no está disponible'),
        },
      } as never),
      'list_production_plants',
    );
    await tool.handler!({}, CONTEXT);
    return findAll;
  };

  it('las leen las tiendas de manufactura y las de restaurante, como la pantalla', async () => {
    expect(await list(['manufacturing_settings'])).toHaveBeenCalled();
    expect(await list(['restaurant_ops_production'])).toHaveBeenCalled();
    expect(await list([])).not.toHaveBeenCalled();
  });
});
