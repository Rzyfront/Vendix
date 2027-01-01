import slugify from 'slugify';
import { RegisteredTool } from '../interfaces/tool.interface';
import { KdsService } from '../../../domains/store/kds/kds.service';
import { CreateKdsDto, UpdateKdsDto } from '../../../domains/store/kds/dto';
import { ServiceStationsService } from '../../../domains/store/service-stations/service-stations.service';
import {
  CreateServiceStationDto,
  UpdateServiceStationDto,
} from '../../../domains/store/service-stations/dto/station.dto';
import { ManufacturingPlantsService } from '../../../domains/store/manufacturing/plants/manufacturing-plants.service';
import {
  CreateManufacturingPlantDto,
  UpdateManufacturingPlantDto,
} from '../../../domains/store/manufacturing/dto';
import { WorkGroupsService } from '../../../domains/store/workflows/work-groups.service';
import {
  CreateWorkGroupDto,
  UpdateWorkGroupDto,
} from '../../../domains/store/workflows/dto/work-group.dto';
import { ProductOptionsService } from '../../../domains/store/product-options/product-options.service';
import { ProductOptionGroupInputDto } from '../../../domains/store/product-options/dto/product-options.dto';
import { buildStoreListTools, ListRow, ListValues } from './store-list.factory';
import {
  active,
  allPages,
  amount,
  choice,
  description,
  flag,
  integer,
  location,
  marksDefault,
  money,
  nameField,
  personName,
  replacesDefault,
  SAVE_RULES,
  StoreListDeps,
  text,
} from './store-list.fields';
import { pesos, quantityText } from './bulk-write.helpers';

/**
 * Listas del local: cocina, estaciones de servicio, plantas, grupos de trabajo
 * y adiciones. Todas respetan el tipo de negocio, como sus pantallas.
 */

export function createKitchenScreenTools(
  deps: { kdsService: KdsService } & StoreListDeps,
): RegisteredTool[] {
  const { kdsService, lookups, moduleGate } = deps;
  /** Como «Desactivar» en la pantalla: su permiso y su revisión de turno. */
  const retire = {
    permission: 'store:kds:delete',
    run: (id: number) => kdsService.remove(id),
  };
  return buildStoreListTools({
    domain: 'kitchen',
    one: 'pantalla de cocina',
    many: 'pantallas de cocina',
    feminine: true,
    gate: () => moduleGate.blockFor('restaurant_ops_kds'),
    load: async () => {
      const [rows, open] = await Promise.all([
        kdsService.findAll(),
        kdsService.findOpenStationIds(),
      ]);
      return rows.map((row) => ({ ...row, has_open_session: open.has(row.id) }));
    },
    name: (row) => `${row.name} (${row.code})`,
    read: {
      tool: 'list_kitchen_screens',
      description:
        'Lista las estaciones de cocina (parrilla, bar, postres…) a las que llegan las comandas, con su código y cuál recibe por defecto. Úsala para «¿qué pantallas de cocina tengo?». No la uses para ver los platos pendientes (list_kitchen_tickets) ni para estaciones de atención (list_service_stations). Requiere una tienda de restaurante. Devuelve cada pantalla y si está activa.',
      permissions: ['store:kds:read'],
      synonyms: ['pantallas de cocina', 'estaciones de preparación', 'kds'],
      isActive: (row) => row.is_active !== false,
      columns: (row) => ({
        name: row.name,
        code: row.code,
        description: row.description ?? null,
        is_default: row.is_default,
        is_active: row.is_active,
        location_id: row.location_id ?? null,
      }),
    },
    save: {
      tool: 'save_kitchen_screens',
      description: `Crea estaciones de cocina o cambia su nombre, código, bodega de insumos, cuál recibe por defecto y si están activas. Úsala para «crea la pantalla Bar». No la uses para mandar platos a cocina ni para marcarlos listos. Requiere nombre y código al crear; la que recibe por defecto o tiene turno abierto no se desactiva. ${SAVE_RULES}`,
      createPermission: 'store:kds:create',
      updatePermission: 'store:kds:update',
      synonyms: ['crear pantalla de cocina', 'nueva estación de preparación', 'agregar kds'],
      fields: [
        nameField(100),
        text('code', 'Código', 50, { required: true }),
        description(255),
        location('location_id', 'Bodega de insumos', lookups, { nullable: true }),
        flag('is_default', 'Recibe por defecto', {
          noUndo: 'cuál recibe por defecto se cambia eligiendo otra',
        }),
        active(),
      ],
      dto: { create: CreateKdsDto, update: UpdateKdsDto },
      unique: [{ key: 'code', label: 'el código' }],
      checkWith: 'list_kitchen_screens',
      warn: replacesDefault('la que recibe por defecto'),
      check: ({ values, current }, { planned }) => {
        if (values.is_default === true && planned.some(marksDefault))
          return 'otra del mismo pedido ya queda por defecto';
        const isDefault = values.is_default ?? current?.is_default;
        const isActive = values.is_active ?? current?.is_active;
        if (current?.is_default && values.is_default === false)
          return 'es la que recibe por defecto: marca otra en su lugar';
        if (current?.has_open_session && values.is_active === false)
          return 'tiene un turno abierto: ciérralo antes de desactivarla';
        return isDefault && isActive === false
          ? 'la que recibe por defecto no puede quedar inactiva'
          : null;
      },
      create: (dto) => kdsService.create(dto),
      update: (id, dto) => kdsService.update(id, dto),
      retire,
      undoCreated: retire,
    },
  });
}

const STATION_KINDS = {
  general: 'general',
  carro: 'carro',
  moto: 'moto',
  peluqueria: 'peluquería',
  barberia: 'barbería',
  salon_belleza: 'salón de belleza',
  celular: 'celulares',
  cava: 'cava',
  cancha: 'cancha',
  sala: 'sala',
  finca: 'finca',
};
/** Lo que una estación toma de su tipo cuando hereda las reglas. */
const INHERITED = ['rental_block_minutes', 'rental_block_price'];

/** Lo que el impuesto del alquiler le hace al precio, como lo aplica el cobro. */
const rentalTax = (row: ListRow | null) => {
  if (!row?.rental_tax_category_id) return null;
  return row.rental_tax_is_inclusive === false
    ? 'más impuesto (se suma al cobrar)'
    : '(impuesto incluido)';
};

export function createServiceStationTools(
  deps: { serviceStationsService: ServiceStationsService } & StoreListDeps,
): RegisteredTool[] {
  const { serviceStationsService, lookups, moduleGate } = deps;
  /** El bloque y su precio van siempre juntos. */
  const withRentalPair = (values: ListValues, current?: ListRow): ListValues => {
    if (!INHERITED.some((key) => key in values)) return values;
    const minutes =
      'rental_block_minutes' in values
        ? values.rental_block_minutes
        : (current?.rental_block_minutes ?? null);
    const price =
      'rental_block_price' in values
        ? values.rental_block_price
        : amount(current?.rental_block_price);
    return { ...values, rental_block_minutes: minutes, rental_block_price: price };
  };
  return buildStoreListTools({
    domain: 'reservations',
    one: 'estación',
    many: 'estaciones',
    feminine: true,
    gate: () => moduleGate.blockForServiceStations(),
    load: () =>
      allPages(async (page, limit) => {
        const { data, total } = await serviceStationsService.findAll({ page, limit });
        return { rows: data, total };
      }),
    name: (row) => row.name,
    read: {
      tool: 'list_service_stations',
      description:
        'Lista las estaciones de atención (bahías, sillas, canchas, salas) con su tipo, tarifa por tiempo, si están ocupadas y su próxima reserva. Úsala para «¿qué estaciones tengo?» o «¿qué bahía está libre?». No la uses para agendar (manage_bookings) ni para pantallas de cocina (list_kitchen_screens). Requiere una tienda de servicios. Devuelve las estaciones y los formularios de ingreso disponibles.',
      permissions: ['store:reservations:read'],
      synonyms: ['estaciones', 'bahías', 'sillas', 'canchas', 'salas'],
      isActive: (row) => row.status === 'active',
      columns: (row) => ({
        name: row.name,
        station_type: row.station_type,
        status: row.status,
        track_time: row.track_time,
        target_minutes: row.target_minutes ?? null,
        rental_block_minutes: row.rental_block_minutes ?? null,
        rental_block_price: amount(row.rental_block_price),
        rental_tax:
          row.rental_block_price == null ? null : (rentalTax(row) ?? 'sin impuesto'),
        intake_template_id: row.intake_template_id ?? null,
        inherits_type_rules: row.inherits_type_rules,
        in_use_since: row.active_session?.opened_at ?? null,
        next_reservation_at: row.next_reservation?.start_at ?? null,
      }),
      extra: async () => ({
        intake_templates: [...(await lookups.intakeTemplates())].map(
          ([id, name]) => ({ id, name }),
        ),
      }),
    },
    save: {
      tool: 'save_service_stations',
      description: `Crea estaciones de atención o cambia su nombre, tipo, tarifa por bloque de tiempo, minutos esperados, formulario de ingreso y si están activas. Úsala para «crea las bahías 1 a 4» o «sube la hora de la cancha». No la uses para reservar una ni para anticipos y cancelaciones, que se definen en Reservas › Estaciones. Requiere nombre e intake_template_id (los da list_service_stations) al crear. ${SAVE_RULES}`,
      createPermission: 'store:reservations:update',
      updatePermission: 'store:reservations:update',
      synonyms: ['crear estación', 'nueva bahía', 'cambiar precio de la cancha', 'desactivar silla'],
      fields: [
        nameField(120),
        choice('station_type', 'Tipo', STATION_KINDS),
        {
          key: 'intake_template_id',
          label: 'Formulario de ingreso',
          schema: { type: 'number' },
          required: true,
          lookup: {
            load: () => lookups.intakeTemplates(),
            missing: 'ese formulario de ingreso no existe en esta tienda',
          },
        },
        choice('status', 'Estado', { active: 'activa', inactive: 'inactiva' }),
        flag('track_time', 'Cronometra la atención'),
        integer('target_minutes', 'Minutos esperados', 1, 1440, { nullable: true }),
        integer('rental_block_minutes', 'Minutos por bloque', 1, 1440, {
          nullable: true,
        }),
        money('rental_block_price', 'Precio por bloque', {
          nullable: true,
          text: (value, _other, _refs, row) =>
            [pesos(Number(value)), rentalTax(row)].filter(Boolean).join(' '),
        }),
      ],
      dto: { create: CreateServiceStationDto, update: UpdateServiceStationDto },
      unique: [{ key: 'name', label: 'el nombre' }],
      checkWith: 'list_service_stations',
      // El precio nuevo de una estación que aún no tiene impuesto de alquiler.
      warn: ({ values, before, current }) =>
        values.rental_block_price > 0 &&
        before.rental_block_price == null &&
        !current?.rental_tax_category_id
          ? 'el alquiler queda sin impuesto; si cobras IVA, ponlo en Reservas › Estaciones'
          : null,
      check: ({ values, current }) => {
        const { rental_block_minutes: minutes, rental_block_price: price } =
          withRentalPair(values, current ?? undefined);
        if (INHERITED.some((key) => key in values) && (minutes == null) !== (price == null))
          return 'el alquiler necesita los minutos del bloque y su precio';
        if (current && values.status === 'inactive' && current.active_session)
          return 'tiene una atención abierta: ciérrala antes de desactivarla';
        return current?.inherits_type_rules && values.station_type
          ? 'toma las reglas de su tipo: cámbialo en Reservas › Estaciones'
          : null;
      },
      toCreate: (values) => withRentalPair(values),
      toUpdate: withRentalPair,
      create: (dto) => serviceStationsService.create(dto),
      update: (id, dto) => serviceStationsService.update(id, dto),
      undoCreated: {
        permission: 'store:reservations:update',
        run: (id) => serviceStationsService.update(id, { status: 'inactive' }),
      },
    },
  });
}

export function createProductionPlantTools(
  deps: { plantsService: ManufacturingPlantsService } & StoreListDeps,
): RegisteredTool[] {
  const { plantsService, lookups, moduleGate } = deps;
  return buildStoreListTools({
    domain: 'inventory',
    one: 'planta',
    many: 'plantas',
    feminine: true,
    // Same two modules as the plants controller: manufacturing or restaurant.
    gate: async () =>
      (await moduleGate.blockFor('manufacturing_settings')) &&
      (await moduleGate.blockFor('restaurant_ops_production')),
    load: () => plantsService.findAll({ include_inactive: true }),
    name: (row) => row.name,
    read: {
      tool: 'list_production_plants',
      description:
        'Lista las plantas de producción: de qué bodega toman insumos, a cuál entregan lo terminado y quién responde. Úsala para «¿qué plantas tengo?» o «¿quién maneja la planta norte?». No la uses para bodegas comunes (get_inventory_locations). Requiere una tienda de manufactura o restaurante. Devuelve cada planta, cuántos productos fabrica y cuál es la principal.',
      permissions: ['store:manufacturing:settings:read'],
      synonyms: ['plantas de producción', 'fábricas', 'plantas de manufactura'],
      isActive: (row) => row.is_active !== false,
      columns: (row) => ({
        name: row.name,
        input_location_id: row.input_location_id,
        input_location: row.input_location?.name ?? null,
        output_location_id: row.output_location_id,
        output_location: row.output_location?.name ?? null,
        manager: personName(row.manager),
        product_count: row.product_count,
        is_default: row.is_default,
        is_active: row.is_active,
      }),
    },
    save: {
      tool: 'save_production_plants',
      description: `Crea plantas de producción o cambia su nombre, bodega de insumos, bodega de terminados y si siguen activas. Úsala para «crea la planta Norte» o «que la planta entregue en la bodega central». No la uses para el responsable ni el acceso de las personas, que se asignan en Producción › Plantas. Requiere las dos bodegas al crear; con órdenes en curso no se desactiva. ${SAVE_RULES}`,
      createPermission: 'store:manufacturing:settings:update',
      updatePermission: 'store:manufacturing:settings:update',
      synonyms: ['crear planta de producción', 'cambiar bodega de la planta', 'desactivar planta'],
      fields: [
        nameField(100),
        location('input_location_id', 'Bodega de insumos', lookups, {
          required: true,
        }),
        location('output_location_id', 'Bodega de terminados', lookups, {
          required: true,
        }),
        active({ editOnly: true }),
      ],
      dto: {
        create: CreateManufacturingPlantDto,
        update: UpdateManufacturingPlantDto,
      },
      unique: [{ key: 'name', label: 'el nombre' }],
      checkWith: 'list_production_plants',
      create: (dto) => plantsService.create(dto),
      update: (id, dto) => plantsService.update(id, dto),
      undoCreated: {
        permission: 'store:manufacturing:settings:update',
        run: (id) => plantsService.update(id, { is_active: false }),
      },
    },
  });
}

export function createWorkGroupTools(
  deps: { workGroupsService: WorkGroupsService } & Pick<StoreListDeps, 'moduleGate'>,
): RegisteredTool[] {
  const { workGroupsService, moduleGate } = deps;
  /** Clave interna que pide el servicio; la persona solo da el nombre. */
  const keyOf = (name: unknown) => {
    const slug = slugify(String(name ?? ''), { lower: true, strict: true });
    return (/^[a-z]/.test(slug) ? slug : `grupo-${slug}`).slice(0, 80);
  };
  return buildStoreListTools({
    domain: 'workflows',
    one: 'grupo de trabajo',
    many: 'grupos de trabajo',
    gate: () => moduleGate.blockFor('flows'),
    load: () => workGroupsService.list(),
    name: (row) => row.name,
    read: {
      tool: 'list_work_groups',
      description:
        'Lista los grupos de trabajo a los que los flujos reparten tareas, con cuántas personas tienen y cómo se reparten. Úsala para «¿qué equipos tengo en los flujos?». No la uses para ver usuarios o roles de la tienda (list_store_users, list_store_roles). Requiere el módulo de Flujos. Devuelve cada grupo y si está activo.',
      permissions: ['store:workflows:read'],
      synonyms: ['grupos de trabajo', 'equipos de los flujos', 'reparto de tareas'],
      isActive: (row) => row.is_active !== false,
      columns: (row) => ({
        name: row.name,
        description: row.description ?? null,
        assignment_strategy: row.assignment_strategy,
        members: row._count?.members ?? 0,
        is_active: row.is_active,
      }),
    },
    save: {
      tool: 'save_work_groups',
      description: `Crea grupos de trabajo para los flujos o cambia su nombre, descripción, forma de repartir las tareas y si siguen activos. Úsala para «crea el equipo de Despachos». No la uses para agregar o sacar personas del grupo, que se hace en Flujos › Grupos. Requiere el nombre al crear. ${SAVE_RULES}`,
      createPermission: 'store:work_groups:manage',
      updatePermission: 'store:work_groups:manage',
      synonyms: ['crear grupo de trabajo', 'nuevo equipo para flujos', 'editar equipo'],
      fields: [
        nameField(120),
        description(2000),
        choice('assignment_strategy', 'Reparto', {
          any: 'la toma cualquiera',
          round_robin: 'por turnos',
          least_load: 'al que tenga menos tareas',
        }),
        active(),
      ],
      dto: { create: CreateWorkGroupDto, update: UpdateWorkGroupDto },
      unique: [{ key: 'name', label: 'el nombre' }],
      checkWith: 'list_work_groups',
      check: ({ values, current }, { rows, planned }) => {
        if (current) return null;
        const key = keyOf(values.name);
        return rows.some((row) => row.key === key) ||
          planned.some((line) => line.id === null && keyOf(line.values.name) === key)
          ? 'ya hay un grupo con un nombre casi igual'
          : null;
      },
      toCreate: (values) => ({ ...values, key: keyOf(values.name) }),
      create: (dto) => workGroupsService.create(dto),
      update: (id, dto) => workGroupsService.update(id, dto),
      undoCreated: {
        permission: 'store:work_groups:manage',
        run: (id) => workGroupsService.update(id, { is_active: false }),
      },
    },
  });
}

const COMPONENT_KINDS = {
  ingredient: 'insumo',
  recipe: 'preparación',
  product: 'producto',
};

interface OptionRefs {
  products: Map<number, string>;
  variants: Map<number, { name: string; product_id: number }>;
}

/** Una opción como la guarda el servicio, sin lo que solo se muestra. */
const optionOf = (row: any): ListValues => ({
  ...(row.id && { id: row.id }),
  name: row.name,
  price_delta: Number(row.price_delta ?? 0),
  component_type: row.component_type ?? 'product',
  component_product_id: row.component_product_id,
  ...(row.component_variant_id && {
    component_variant_id: row.component_variant_id,
  }),
  quantity: Number(row.quantity ?? 1),
  ...(row.uom && { uom: row.uom }),
});

const assignmentsOf = (row: ListRow) =>
  (row.assignments ?? []).map((entry: any) => ({
    ...(entry.product_id && { product_id: entry.product_id }),
    ...(entry.category_id && { category_id: entry.category_id }),
  }));

/** El grupo entero: el servicio reemplaza todo lo que no se le mande. */
const groupBody = (row: ListRow): ListValues => ({
  name: row.name,
  ...(row.description && { description: row.description }),
  min_select: row.min_select,
  max_select: row.max_select,
  is_required: row.is_required,
  scope: row.scope,
  sort_order: row.sort_order,
  is_active: row.is_active,
  options: row.options.map(optionOf),
  assignments: assignmentsOf(row),
});

export function createProductOptionGroupTools(
  deps: { productOptionsService: ProductOptionsService } & StoreListDeps,
): RegisteredTool[] {
  const { productOptionsService, lookups, moduleGate } = deps;
  const idsOf = (values: any[], key: string): number[] => [
    ...new Set(
      values
        .flat()
        .map((entry) => Number(entry?.[key]))
        .filter((id) => id > 0),
    ),
  ];
  const optionRefs = async (values: any[]): Promise<OptionRefs> => {
    const variants = idsOf(values, 'component_variant_id');
    return {
      products: await lookups.products(idsOf(values, 'component_product_id')),
      variants: variants.length ? await lookups.variants(variants) : new Map(),
    };
  };
  /** «insumo Queso, variante Grande»: lo que se descuenta al venderla. */
  const componentText = (option: any, refs?: OptionRefs): string => {
    const { component_product_id: product, component_variant_id: variant } = option;
    const kind =
      COMPONENT_KINDS[option.component_type as keyof typeof COMPONENT_KINDS];
    return [
      `${kind ?? 'producto'} ${refs?.products.get(product) ?? `id ${product}`}`,
      variant && `variante ${refs?.variants.get(variant)?.name ?? `id ${variant}`}`,
    ]
      .filter(Boolean)
      .join(', ');
  };
  const targets = (key: 'product_ids' | 'category_ids') => (row: ListRow) =>
    assignmentsOf(row)
      .map((entry: any) => entry[key === 'product_ids' ? 'product_id' : 'category_id'])
      .filter(Boolean)
      .sort((a: number, b: number) => a - b);
  const sorted = (ids: unknown) =>
    [...new Set((ids as unknown[]).map(Number))].sort((a, b) => a - b);

  const toGroup = (values: ListValues, base: ListValues): ListValues => {
    const { product_ids, category_ids, ...rest } = values;
    const keep = (key: string) =>
      (base.assignments ?? []).filter((entry: any) => entry[key]);
    return {
      ...base,
      ...rest,
      ...(rest.description === null && { description: undefined }),
      assignments: [
        ...(product_ids
          ? product_ids.map((product_id: number) => ({ product_id }))
          : keep('product_id')),
        ...(category_ids
          ? category_ids.map((category_id: number) => ({ category_id }))
          : keep('category_id')),
      ],
    };
  };

  return buildStoreListTools({
    domain: 'menus',
    one: 'grupo de adiciones',
    many: 'grupos de adiciones',
    gate: () => moduleGate.blockFor('products_option_groups'),
    load: () => productOptionsService.list(),
    name: (row) => row.name,
    read: {
      tool: 'list_product_option_groups',
      description:
        'Lista los grupos de adiciones de los platos (salsas, término de la carne, toppings) con sus opciones, precio extra y en qué productos salen. Úsala para «¿qué adiciones tiene la hamburguesa?». No la uses para tallas o colores de un producto (get_product) ni para combos. Requiere una tienda de restaurante. Devuelve cada grupo con todas sus opciones.',
      permissions: ['store:product_options:read'],
      synonyms: ['adiciones', 'toppings', 'extras del plato', 'modificadores'],
      isActive: (row) => row.is_active !== false,
      searchIn: (row) =>
        [row.name, ...row.options.map((option: any) => option.name)].join(' '),
      columns: (row) => ({
        name: row.name,
        description: row.description ?? null,
        min_select: row.min_select,
        max_select: row.max_select,
        is_required: row.is_required,
        scope: row.scope,
        is_active: row.is_active,
        options: row.options.map((option: any) => ({
          ...optionOf(option),
          component: option.component_product?.name ?? null,
        })),
        product_ids: targets('product_ids')(row),
        category_ids: targets('category_ids')(row),
      }),
    },
    save: {
      tool: 'save_product_option_groups',
      description: `Crea grupos de adiciones o cambia sus opciones, precio extra, cuántas se pueden elegir y en qué productos o categorías salen. Úsala para «agrega la salsa BBQ a 2.000» o «quita la opción tocineta». No la uses para el precio del plato (update_product_price) ni para su receta. Requiere list_product_option_groups para cambiar uno: options, product_ids y category_ids se mandan completas, y lo que no venga sale del grupo. ${SAVE_RULES}`,
      createPermission: 'store:product_options:manage',
      updatePermission: 'store:product_options:manage',
      synonyms: ['crear adiciones', 'agregar topping', 'cambiar precio de un extra', 'editar modificadores'],
      fields: [
        nameField(120),
        description(500),
        integer('min_select', 'Mínimo a elegir', 0, 50),
        integer('max_select', 'Máximo a elegir', 1, 50),
        flag('is_required', 'Obligatorio elegir'),
        choice('scope', 'Se elige', {
          per_unit: 'por cada unidad',
          per_line: 'una vez por línea',
        }),
        {
          key: 'options',
          label: 'Opciones',
          required: true,
          schema: {
            type: 'array',
            description: 'La lista completa de opciones',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                price_delta: { type: 'number', description: 'Precio extra' },
                component_type: { type: 'string', enum: Object.keys(COMPONENT_KINDS) },
                component_product_id: {
                  type: 'number',
                  description: 'Producto o insumo que se descuenta',
                },
                component_variant_id: { type: 'number' },
                quantity: { type: 'number', description: 'Cuánto se descuenta' },
                uom: { type: 'string', description: 'Unidad: g, ml, unidad' },
              },
              required: ['name', 'component_product_id'],
            },
          },
          from: (row) => row.options.map(optionOf),
          compare: (value: any[]) => value.map(({ id: _id, ...option }) => option),
          itemName: (option) => option.name,
          refs: optionRefs,
          // La opción se reconoce por su nombre: así conserva su historia y no
          // se apaga y se vuelve a crear en cada cambio.
          merge: (value, current) =>
            (value as any[]).map((entry) => {
              const wanted = String(entry.name ?? '').trim();
              const same = current?.options.find(
                (option: any) =>
                  option.name.toLowerCase() === wanted.toLowerCase(),
              );
              return optionOf({
                ...(same && optionOf(same)),
                ...entry,
                id: same?.id,
                name: wanted,
              });
            }),
          problem: (value: any[], refs?: OptionRefs) => {
            if (!value.length) return 'necesita al menos una opción';
            if (value.length > 50) return 'caben hasta 50 opciones';
            const seen = new Set<string>();
            for (const option of value) {
              if (!option.name) return 'hay una opción sin nombre';
              const key = option.name.toLowerCase();
              if (seen.has(key)) return `la opción «${option.name}» está repetida`;
              seen.add(key);
              if (!(option.price_delta >= 0))
                return `el precio de «${option.name}» no puede ser negativo`;
              if (!(option.quantity > 0))
                return `la cantidad de «${option.name}» debe ser mayor que cero`;
              const product = Number(option.component_product_id);
              if (!refs?.products.has(product))
                return `el producto de «${option.name}» no existe en esta tienda`;
              const variant = option.component_variant_id;
              if (
                variant &&
                refs.variants.get(Number(variant))?.product_id !== product
              )
                return `la variante de «${option.name}» no es de ese producto`;
            }
            return null;
          },
          text: (value: any[], _other, refs?: OptionRefs) =>
            value
              .map(
                (option) =>
                  `${option.name} +${pesos(option.price_delta)} (${quantityText(option.quantity)}${option.uom ? ` ${option.uom}` : ''} de ${componentText(option, refs)})`,
              )
              .join('; ') || 'ninguna',
        },
        {
          key: 'product_ids',
          label: 'Sale en los productos',
          schema: { type: 'array', items: { type: 'number' } },
          from: targets('product_ids'),
          clean: sorted,
          lookup: {
            load: (ids) => lookups.products(ids),
            missing: 'uno de los productos no existe en esta tienda',
          },
        },
        {
          key: 'category_ids',
          label: 'Sale en las categorías',
          schema: { type: 'array', items: { type: 'number' } },
          from: targets('category_ids'),
          clean: sorted,
          lookup: {
            load: (ids) => lookups.categories(ids),
            missing: 'una de las categorías no existe en esta tienda',
          },
        },
        active(),
      ],
      dto: {
        create: ProductOptionGroupInputDto,
        update: ProductOptionGroupInputDto,
      },
      unique: [{ key: 'name', label: 'el nombre' }],
      checkWith: 'list_product_option_groups',
      replaces: true,
      check: ({ values, current }) => {
        const min = values.min_select ?? current?.min_select ?? 0;
        const max = values.max_select ?? current?.max_select ?? 1;
        const required = values.is_required ?? current?.is_required ?? false;
        if (Math.max(min, required ? 1 : 0) > max)
          return 'el mínimo a elegir no puede pasar del máximo';
        // El servicio sube el mínimo a 1 cuando es obligatorio: se dice antes.
        return required && min < 1 && 'min_select' in values
          ? 'si es obligatorio, el mínimo a elegir es 1'
          : null;
      },
      toCreate: (values) =>
        toGroup(values, {
          min_select: values.is_required ? 1 : 0,
          max_select: 1,
          is_required: false,
          scope: 'per_unit',
        }),
      toUpdate: (values, current) => toGroup(values, groupBody(current)),
      // Volverlo obligatorio sube el mínimo a 1: al deshacer vuelve el suyo.
      undoExtra: (row, values) =>
        values.is_required && !('min_select' in values) && row.min_select < 1
          ? { left: { min_select: 1 }, back: { min_select: row.min_select } }
          : undefined,
      create: (dto) => productOptionsService.create(dto),
      update: (id, dto) => productOptionsService.replace(id, dto),
      undoCreated: {
        permission: 'store:product_options:manage',
        run: (id) => productOptionsService.deactivate(id),
      },
    },
  });
}
