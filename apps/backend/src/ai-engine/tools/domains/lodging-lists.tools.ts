import { RegisteredTool } from '../interfaces/tool.interface';
import {
  assertValidPrices,
  LodgingRatePlansService,
} from '../../../domains/store/hospitality/rates/rate-plans.service';
import { LodgingSeasonsService } from '../../../domains/store/hospitality/rates/seasons.service';
import {
  LodgingCancellationPoliciesService,
  normalizeRules,
} from '../../../domains/store/hospitality/rates/cancellation-policies.service';
import {
  CreateCancellationPolicyDto,
  CreateRatePlanDto,
  CreateSeasonDto,
  UpdateCancellationPolicyDto,
  UpdateRatePlanDto,
  UpdateSeasonDto,
} from '../../../domains/store/hospitality/rates/dto';
import {
  resolveCapacity,
  UnitTypesService,
} from '../../../domains/store/hospitality/unit-types/unit-types.service';
import {
  CreateUnitTypeDto,
  UpdateUnitTypeDto,
} from '../../../domains/store/hospitality/unit-types/dto';
import { LODGING_AMENITY_CODES } from '../../../domains/store/hospitality/unit-types/lodging-media';
import { UnitsService } from '../../../domains/store/hospitality/units/units.service';
import {
  CreateUnitDto,
  UpdateUnitDto,
} from '../../../domains/store/hospitality/units/dto';
import {
  buildStoreListTools,
  ListField,
  ListRow,
  ListValues,
} from './store-list.factory';
import {
  active,
  amount,
  choice,
  color,
  day,
  flag,
  integer,
  money,
  marksDefault,
  nameField,
  replacesDefault,
  ruleProblem,
  SAVE_RULES,
  StoreListDeps,
  text,
} from './store-list.fields';
import { pesos, quantityText } from './bulk-write.helpers';
import { describeError } from './tool-write-helpers';

/** Listas de hospedaje: tarifas, temporadas, políticas, tipos y habitaciones. */

const DOMAIN = 'lodging';
const RATES_READ = 'store:lodging:rates:read';
const RATES_WRITE = 'store:lodging:rates:write';
const INVENTORY_READ = 'store:lodging:inventory:read';
const INVENTORY_WRITE = 'store:lodging:inventory:write';

const MEALS = {
  room_only: 'solo alojamiento',
  breakfast: 'con desayuno',
  half_board: 'media pensión',
  full_board: 'pensión completa',
  all_inclusive: 'todo incluido',
};
const DAYS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

interface RatePrice {
  unit_type_id: number;
  season_id?: number;
  day_of_week?: number;
  price: number;
}
interface RateRefs {
  types: Map<number, string>;
  seasons: Map<number, string>;
}

const priceKey = (row: RatePrice) =>
  `${row.unit_type_id}:${row.season_id ?? 0}:${row.day_of_week ?? 'base'}`;

/** Un precio con solo lo que tiene, y siempre en el mismo orden. */
const priceRows = (rows: any[]): RatePrice[] =>
  rows
    .map((row) => ({
      unit_type_id: Number(row.unit_type_id),
      ...(row.season_id != null && { season_id: Number(row.season_id) }),
      ...(row.day_of_week != null && { day_of_week: Number(row.day_of_week) }),
      price: Number(row.price),
    }))
    .sort((a, b) => priceKey(a).localeCompare(priceKey(b)));

const nameMap = (rows: ListRow[]) =>
  new Map(rows.map((row) => [row.id, String(row.name)]));

export function createLodgingRateTools(deps: {
  ratePlansService: LodgingRatePlansService;
  seasonsService: LodgingSeasonsService;
  policiesService: LodgingCancellationPoliciesService;
} & Pick<StoreListDeps, 'lookups'>): RegisteredTool[] {
  const { ratePlansService, seasonsService, policiesService, lookups } = deps;

  const prices: ListField = {
    key: 'prices',
    label: 'Precios por noche (antes de impuestos)',
    schema: {
      type: 'array',
      description:
        'Precios antes de impuestos que se agregan o cambian; los demás quedan igual. Sin day_of_week es el precio base; sin season_id, fuera de temporada',
      items: {
        type: 'object',
        properties: {
          unit_type_id: { type: 'number', description: 'Id de list_room_types' },
          season_id: { type: 'number', description: 'Id de list_lodging_seasons' },
          day_of_week: { type: 'integer', description: '0 domingo a 6 sábado' },
          price: { type: 'number' },
          remove: { type: 'boolean', description: 'true quita ese precio' },
        },
        required: ['unit_type_id'],
      },
    },
    from: (row) => priceRows(row.prices ?? []),
    refs: async (): Promise<RateRefs> => ({
      types: await lookups.roomTypes(),
      seasons: nameMap(await seasonsService.findAll()),
    }),
    merge: (value: any[], current) => {
      const all = new Map(
        priceRows(current?.prices ?? []).map((row) => [priceKey(row), row]),
      );
      for (const entry of value) {
        const [row] = priceRows([entry]);
        if (entry.remove === true) all.delete(priceKey(row));
        else all.set(priceKey(row), row);
      }
      return priceRows([...all.values()]);
    },
    problem: (value: RatePrice[], refs: RateRefs) => {
      if (value.length > 800) return 'pasa de 800 precios en un mismo plan';
      for (const row of value) {
        if (!(row.price >= 0)) return 'hay un precio sin valor o negativo';
        if (!refs.types.has(row.unit_type_id))
          return `no hay un tipo de habitación con id ${row.unit_type_id} en esta tienda`;
        if (row.season_id && !refs.seasons.has(row.season_id))
          return `no hay una temporada con id ${row.season_id} en esta tienda`;
        if (row.day_of_week !== undefined && !DAYS[row.day_of_week])
          return 'el día de la semana va de 0 (domingo) a 6 (sábado)';
      }
      return ruleProblem(() => assertValidPrices(value), () => ({
        message:
          'cada tipo de habitación necesita su precio base (sin día), también dentro de cada temporada',
      }));
    },
    // En un plan con cientos de precios solo se escriben los que cambian.
    text: (value: RatePrice[], other: RatePrice[] | null, refs?: RateRefs) => {
      const rest = new Map((other ?? []).map((row) => [priceKey(row), row.price]));
      const shown = value.filter((row) => rest.get(priceKey(row)) !== row.price);
      return (
        shown
          .map((row) =>
            [
              refs?.types.get(row.unit_type_id) ?? `tipo ${row.unit_type_id}`,
              row.season_id &&
                `en ${refs?.seasons.get(row.season_id) ?? `temporada ${row.season_id}`}`,
              row.day_of_week !== undefined && DAYS[row.day_of_week],
              pesos(row.price),
            ]
              .filter(Boolean)
              .join(' '),
          )
          .join('; ') || 'sin precio'
      );
    },
  };

  return [
    ...buildStoreListTools({
      domain: DOMAIN,
      one: 'plan tarifario',
      many: 'planes tarifarios',
      load: () => ratePlansService.findAll(),
      name: (row) => row.name,
      read: {
        tool: 'list_lodging_rate_plans',
        description:
          'Lista los planes tarifarios del hotel (solo alojamiento, con desayuno…) con su precio por noche según tipo de habitación, día y temporada, depósito y política de cancelación. Úsala para «¿cuánto vale la doble con desayuno?». No la uses para saber si hay cupo (quote_lodging_availability). Requiere una tienda con hospedaje. Devuelve cada plan con todos sus precios.',
        permissions: [RATES_READ],
        synonyms: ['tarifas del hotel', 'planes tarifarios', 'precio por noche'],
        isActive: (row) => row.is_active !== false,
        columns: (row) => ({
          name: row.name,
          code: row.code ?? null,
          meal_plan: row.meal_plan,
          is_default: row.is_default,
          is_active: row.is_active,
          deposit_percent: amount(row.deposit_percent),
          cancellation_policy: row.cancellation_policy?.name ?? null,
          prices: priceRows(row.prices ?? []),
        }),
      },
      save: {
        tool: 'save_lodging_rate_plans',
        description: `Crea planes tarifarios del hotel o cambia sus precios por noche, régimen de comidas, depósito y política de cancelación. Úsala para «sube la suite a 320.000 los viernes» o «crea el plan con desayuno». No la uses para el precio de una reserva ya hecha: las noches vendidas no cambian. Requiere un precio base por cada tipo de habitación que se venda; los tipos salen de list_room_types. ${SAVE_RULES}`,
        createPermission: RATES_WRITE,
        updatePermission: RATES_WRITE,
        synonyms: ['cambiar tarifa del hotel', 'crear plan con desayuno', 'subir precio por noche'],
        fields: [
          nameField(120),
          text('code', 'Código', 30, { nullable: true }),
          choice('meal_plan', 'Comidas', MEALS),
          { ...prices, required: true },
          {
            key: 'deposit_percent',
            label: 'Depósito al reservar (%)',
            schema: { type: 'number' },
            min: 0,
            max: 100,
          },
          {
            key: 'cancellation_policy_id',
            label: 'Política de cancelación',
            schema: {
              type: 'number',
              description: 'Id de list_cancellation_policies',
            },
            nullable: true,
            lookup: {
              load: async () =>
                nameMap(
                  (await policiesService.findAll()).filter((row) => row.is_active),
                ),
              missing: 'esa política no existe en esta tienda o está inactiva',
            },
          },
          flag('is_default', 'Se elige por defecto', {
            noUndo: 'cuál se elige por defecto se cambia marcando otro',
          }),
          active(),
          integer('sort_order', 'Orden', 0, 100_000),
        ],
        dto: { create: CreateRatePlanDto, update: UpdateRatePlanDto },
        unique: [{ key: 'name', label: 'el nombre' }],
        checkWith: 'list_lodging_rate_plans',
        replaces: true,
        warn: replacesDefault('el plan por defecto'),
        check: ({ values, current }, { planned }) => {
          if (values.is_default === true && planned.some(marksDefault))
            return 'otro del mismo pedido ya queda por defecto';
          const isActive = values.is_active ?? current?.is_active ?? true;
          if (values.is_default === true && !isActive)
            return 'uno inactivo no puede quedar por defecto';
          return current?.is_default &&
            (values.is_active === false || values.is_default === false)
            ? 'es el plan por defecto: marca otro en su lugar'
            : null;
        },
        create: (dto) => ratePlansService.create(dto),
        update: (id, dto) => ratePlansService.update(id, dto),
        undoCreated: {
          permission: RATES_WRITE,
          run: (id) => ratePlansService.update(id, { is_active: false }),
        },
      },
    }),
    ...buildStoreListTools({
      domain: DOMAIN,
      one: 'temporada',
      many: 'temporadas',
      feminine: true,
      load: () => seasonsService.findAll(),
      name: (row) => row.name,
      read: {
        tool: 'list_lodging_seasons',
        description:
          'Lista las temporadas del hotel (alta, puentes, Semana Santa) con sus fechas y prioridad. Úsala para «¿cuándo empieza la temporada alta?» o para saber el season_id de un precio. No la uses para los precios mismos (list_lodging_rate_plans). Requiere una tienda con hospedaje. Devuelve primera y última noche de cada una.',
        permissions: [RATES_READ],
        synonyms: ['temporadas', 'temporada alta', 'fechas especiales del hotel'],
        isActive: (row) => row.is_active !== false,
        columns: (row) => ({
          name: row.name,
          from_date: day(row.from_date),
          to_date: day(row.to_date),
          priority: row.priority,
          is_active: row.is_active,
        }),
      },
      save: {
        tool: 'save_lodging_seasons',
        description: `Crea temporadas del hotel o cambia sus fechas, prioridad, color y si aplican. Úsala para «crea Semana Santa del 28 de marzo al 4 de abril». No la uses para poner el precio de esas noches (save_lodging_rate_plans). Requiere nombre, primera y última noche; si dos se cruzan gana la de mayor prioridad y con la misma prioridad no se puede. ${SAVE_RULES}`,
        createPermission: RATES_WRITE,
        updatePermission: RATES_WRITE,
        synonyms: ['crear temporada', 'cambiar fechas de temporada alta', 'nueva temporada'],
        fields: [
          nameField(80),
          dateField('from_date', 'Primera noche'),
          dateField('to_date', 'Última noche'),
          integer('priority', 'Prioridad', 0, 1000),
          color(),
          active(),
        ],
        dto: { create: CreateSeasonDto, update: UpdateSeasonDto },
        unique: [{ key: 'name', label: 'el nombre' }],
        checkWith: 'list_lodging_seasons',
        check: ({ values, current }, { rows, planned }) => {
          const season = seasonOf(values, current);
          if (season.to < season.from)
            return 'la última noche es antes de la primera';
          if (!season.active) return null;
          const edited = new Map(planned.map((line) => [line.id, line]));
          const others = [
            ...rows
              .filter((row) => row.id !== current?.id)
              .map((row) => ({
                name: row.name,
                ...seasonOf(edited.get(row.id)?.values ?? {}, row),
              })),
            ...planned
              .filter((line) => line.id === null)
              .map((line) => ({ name: line.name, ...seasonOf(line.values, null) })),
          ];
          const clash = others.find(
            (other) =>
              other.active &&
              other.priority === season.priority &&
              other.from <= season.to &&
              other.to >= season.from,
          );
          return clash
            ? `se cruza con ${clash.name}, que tiene la misma prioridad (${season.priority}): dale otra prioridad`
            : null;
        },
        create: (dto) => seasonsService.create(dto),
        update: (id, dto) => seasonsService.update(id, dto),
        undoCreated: {
          permission: RATES_WRITE,
          run: (id) => seasonsService.update(id, { is_active: false }),
        },
      },
    }),
    ...buildStoreListTools({
      domain: DOMAIN,
      one: 'política de cancelación',
      many: 'políticas de cancelación',
      feminine: true,
      load: () => policiesService.findAll(),
      name: (row) => row.name,
      read: {
        tool: 'list_cancellation_policies',
        description:
          'Lista las políticas de cancelación del hotel: cuánto se cobra según las horas de aviso y si el huésped no llega. Úsala para «¿qué pasa si cancelan un día antes?». No la uses para cancelar una reserva (transition_booking). Requiere una tienda con hospedaje. Devuelve cada política con sus reglas.',
        permissions: [RATES_READ],
        synonyms: ['políticas de cancelación', 'penalidad por cancelar', 'no show'],
        isActive: (row) => row.is_active !== false,
        columns: (row) => ({
          name: row.name,
          rules: row.rules ?? [],
          no_show_penalty: row.no_show_penalty ?? null,
          is_active: row.is_active,
        }),
      },
      save: {
        tool: 'save_cancellation_policies',
        description: `Crea políticas de cancelación del hotel o cambia sus reglas y el cobro cuando el huésped no llega. Úsala para «crea la Flexible: gratis hasta 48 horas y luego una noche». No la uses para asignarla a un plan (save_lodging_rate_plans); las reservas ya hechas conservan la suya. Requiere nombre y reglas; una lista vacía es cancelación gratis. ${SAVE_RULES}`,
        createPermission: RATES_WRITE,
        updatePermission: RATES_WRITE,
        synonyms: ['crear política de cancelación', 'cambiar penalidad', 'cobro por no llegar'],
        fields: [
          nameField(120),
          {
            key: 'rules',
            label: 'Reglas',
            required: true,
            schema: {
              type: 'array',
              description: 'Todas las reglas; reemplazan las anteriores',
              items: {
                type: 'object',
                properties: {
                  hours_before: {
                    type: 'integer',
                    description: 'Aplica si avisa con menos de estas horas',
                  },
                  ...PENALTY,
                },
                required: ['hours_before', 'penalty_type', 'penalty_value'],
              },
            },
            clean: (value: any[]) =>
              [...value].sort((a, b) => b.hours_before - a.hours_before),
            problem: (value: any[]) =>
              value.length > 10
                ? 'caben hasta 10 reglas'
                : value.some(
                      (rule) => rule.hours_before < 0 || rule.hours_before > 8760,
                    )
                  ? 'las horas van de 0 a 8760'
                  : ruleProblem(() => normalizeRules(value), () => ({
                      message: BAD_RULES,
                    })),
            text: (value: any[]) =>
              value
                .map(
                  (rule) =>
                    `con menos de ${rule.hours_before} h: ${penaltyText(rule)}`,
                )
                .join('; ') || 'cancelación gratis',
          },
          {
            key: 'no_show_penalty',
            label: 'Si no llega',
            nullable: true,
            schema: {
              type: 'object',
              properties: PENALTY,
              required: ['penalty_type', 'penalty_value'],
            },
            problem: (value: any) =>
              ruleProblem(
                () => normalizeRules([{ hours_before: 0, ...value }]),
                () => ({ message: BAD_RULES }),
              ),
            text: penaltyText,
          },
          active(),
        ],
        dto: {
          create: CreateCancellationPolicyDto,
          update: UpdateCancellationPolicyDto,
        },
        unique: [{ key: 'name', label: 'el nombre' }],
        checkWith: 'list_cancellation_policies',
        create: (dto) => policiesService.create(dto),
        update: (id, dto) => policiesService.update(id, dto),
        undoCreated: {
          permission: RATES_WRITE,
          run: (id) => policiesService.update(id, { is_active: false }),
        },
      },
    }),
  ];
}

const BAD_RULES =
  'cada regla lleva horas distintas y cobra de 1 a 30 noches o de 0 a 100 %';

const PENALTY = {
  penalty_type: {
    type: 'string',
    enum: ['nights', 'percent'],
    description: 'nights = noches, percent = % de la estadía',
  },
  penalty_value: { type: 'number' },
};

const penaltyText = (rule: any): string =>
  rule.penalty_type === 'nights'
    ? `${quantityText(rule.penalty_value)} ${Number(rule.penalty_value) === 1 ? 'noche' : 'noches'}`
    : `${quantityText(rule.penalty_value)} % de la estadía`;

const dateField = (key: string, label: string): ListField =>
  text(key, label, 10, {
    required: true,
    schema: { type: 'string', description: `${label}, AAAA-MM-DD` },
    pattern: {
      test: /^\d{4}-\d{2}-\d{2}$/,
      reason: 'las fechas van como AAAA-MM-DD',
    },
    from: (row) => day(row[key]),
  });

const seasonOf = (values: Record<string, any>, current: ListRow | null) => ({
  from: String(values.from_date ?? day(current?.from_date)),
  to: String(values.to_date ?? day(current?.to_date)),
  priority: Number(values.priority ?? current?.priority ?? 0),
  active: (values.is_active ?? current?.is_active ?? true) !== false,
});

const CAPACITY = [
  'base_occupancy',
  'max_adults',
  'max_children',
  'max_occupancy',
] as const;

const recounts = (values: ListValues): boolean =>
  'max_adults' in values || 'max_children' in values;

/** Igual que al guardar: cambiar adultos o niños recalcula el total. */
const capacityWith = (values: ListValues, current: ListRow | null) => {
  const guest = (key: string) => values[key] ?? current?.[key];
  return resolveCapacity({
    base_occupancy: guest('base_occupancy'),
    max_adults: guest('max_adults'),
    max_children: guest('max_children'),
    max_occupancy:
      values.max_occupancy ??
      (recounts(values) ? undefined : current?.max_occupancy),
  });
};

export function createRoomTypeTools(
  deps: { unitTypesService: UnitTypesService } & Pick<StoreListDeps, 'moduleGate'>,
): RegisteredTool[] {
  const { unitTypesService, moduleGate } = deps;
  const guests = (key: string, label: string, min: number, extra = {}) =>
    integer(key, label, min, 100, extra);
  return buildStoreListTools({
    domain: DOMAIN,
    one: 'tipo de habitación',
    many: 'tipos de habitación',
    gate: () => moduleGate.blockForLodging(),
    load: () => unitTypesService.findAll(),
    name: (row) => row.name,
    read: {
      tool: 'list_room_types',
      description:
        'Lista los tipos de habitación (doble, suite, cabaña) con capacidad, camas, comodidades, precio base y cuántas habitaciones tiene cada uno. Úsala para «¿qué tipos de habitación ofrezco?» o para saber el unit_type_id. No la uses para habitaciones puntuales (list_rooms) ni para disponibilidad (quote_lodging_availability). Requiere una tienda con hospedaje. Devuelve cada tipo; el precio solo si tu rol lo ve.',
      permissions: [INVENTORY_READ],
      synonyms: ['tipos de habitación', 'categorías de cuartos', 'suites y dobles'],
      isActive: (row) => row.is_active !== false,
      columns: (row) => ({
        name: row.name,
        code: row.code ?? null,
        description: row.description ?? null,
        ...Object.fromEntries(CAPACITY.map((key) => [key, row[key]])),
        bed_config: row.bed_config ?? null,
        amenities: row.amenities ?? [],
        base_price: amount(row.product?.base_price),
        rooms: row._count?.units ?? 0,
        is_active: row.is_active,
      }),
    },
    save: {
      tool: 'save_room_types',
      description: `Crea tipos de habitación o cambia su nombre, capacidad, camas, comodidades, precio base por noche y si se venden. Úsala para «crea el tipo Cabaña para 4 personas en 280.000». No la uses para numerar habitaciones (save_rooms), ni para el precio de un plan tarifario (save_lodging_rate_plans), ni para fotos, impuestos o sobreventa, que se cambian en Hospedaje › Habitaciones. Requiere nombre, máximo de adultos y precio base al crear. ${SAVE_RULES}`,
      createPermission: INVENTORY_WRITE,
      updatePermission: INVENTORY_WRITE,
      synonyms: ['crear tipo de habitación', 'cambiar capacidad de la suite', 'nuevo tipo de cuarto'],
      fields: [
        nameField(120),
        text('code', 'Código', 30, { nullable: true }),
        text('description', 'Descripción', 2000, { nullable: true }),
        guests('max_adults', 'Máximo de adultos', 1, { required: true }),
        guests('max_children', 'Máximo de niños', 0),
        guests('max_occupancy', 'Máximo de personas', 1),
        guests('base_occupancy', 'Personas incluidas en el precio', 1),
        text('bed_config', 'Camas', 255, { nullable: true }),
        {
          key: 'amenities',
          label: 'Comodidades',
          schema: {
            type: 'array',
            description: 'La lista completa',
            items: { type: 'string', enum: LODGING_AMENITY_CODES },
          },
          clean: (value: string[]) => [...new Set(value)],
        },
        money('base_price', 'Precio base por noche (antes de impuestos)', {
          required: true,
          from: (row) => amount(row.product?.base_price),
        }),
        active(),
      ],
      dto: { create: CreateUnitTypeDto, update: UpdateUnitTypeDto },
      unique: [{ key: 'name', label: 'el nombre' }],
      checkWith: 'list_room_types',
      warn: ({ id, values }) => {
        if (id === null)
          return 'se crea sin impuesto; si cobras IVA, ponlo en Hospedaje › Habitaciones antes de vender';
        return 'base_price' in values
          ? 'las reservas con plan tarifario cobran el precio del plan, que no cambia aquí; si también debe cambiar, pídelo aparte'
          : null;
      },
      check: ({ values, current }) => {
        if (current && 'base_price' in values && current.product?.base_price == null)
          return 'tu rol no ve el precio de las habitaciones';
        return CAPACITY.some((key) => key in values)
          ? ruleProblem(() => capacityWith(values, current), describeError)
          : null;
      },
      // El total se recalcula solo: al deshacer vuelve el que tenía.
      undoExtra: (row, values) =>
        recounts(values) && !('max_occupancy' in values)
          ? {
              left: { max_occupancy: capacityWith(values, row).max_occupancy },
              back: { max_occupancy: row.max_occupancy },
            }
          : undefined,
      create: (dto) => unitTypesService.create(dto),
      update: (id, dto) => unitTypesService.update(id, dto),
      undoCreated: {
        permission: INVENTORY_WRITE,
        run: (id) => unitTypesService.update(id, { is_active: false }),
      },
    },
  });
}

export function createRoomTools(
  deps: { unitsService: UnitsService } & StoreListDeps,
): RegisteredTool[] {
  const { unitsService, lookups, moduleGate } = deps;
  return buildStoreListTools({
    domain: DOMAIN,
    one: 'habitación',
    many: 'habitaciones',
    feminine: true,
    gate: () => moduleGate.blockForLodging(),
    load: () => unitsService.findAll(),
    name: (row) => row.code,
    read: {
      tool: 'list_rooms',
      description:
        'Lista las habitaciones físicas del hotel (101, 102, Cabaña 1) con su tipo, piso y zona. Úsala para «¿qué habitaciones hay en el segundo piso?». No la uses para saber cuáles están libres en unas fechas (quote_lodging_availability) ni para los tipos (list_room_types). Requiere una tienda con hospedaje. Devuelve cada habitación y si está en venta.',
      permissions: [INVENTORY_READ],
      synonyms: ['habitaciones', 'cuartos del hotel', 'números de habitación'],
      isActive: (row) => row.is_active !== false,
      searchIn: (row) =>
        [row.code, row.unit_type?.name, row.floor, row.zone].filter(Boolean).join(' '),
      columns: (row) => ({
        code: row.code,
        unit_type_id: row.unit_type_id,
        unit_type: row.unit_type?.name ?? null,
        floor: row.floor ?? null,
        zone: row.zone ?? null,
        is_active: row.is_active,
      }),
    },
    save: {
      tool: 'save_rooms',
      description: `Crea habitaciones numeradas o cambia su número, tipo, piso, zona y si están en venta. Úsala para «crea las habitaciones 201 a 210 tipo Doble» o «saca de venta la 105». No la uses para bloquear unas fechas por arreglos ni para registrar huéspedes. Requiere número y unit_type_id (de list_room_types) al crear; con noches ya asignadas no cambia de tipo ni se desactiva. ${SAVE_RULES}`,
      createPermission: INVENTORY_WRITE,
      updatePermission: INVENTORY_WRITE,
      synonyms: ['crear habitaciones', 'numerar cuartos', 'sacar habitación de venta'],
      fields: [
        text('code', 'Número', 30, { required: true }),
        {
          key: 'unit_type_id',
          label: 'Tipo',
          required: true,
          schema: { type: 'number' },
          lookup: {
            load: () => lookups.roomTypes(),
            missing: 'ese tipo de habitación no existe en esta tienda',
          },
        },
        text('floor', 'Piso', 30, { nullable: true }),
        text('zone', 'Zona', 60, { nullable: true }),
        active({ editOnly: true }),
      ],
      dto: { create: CreateUnitDto, update: UpdateUnitDto },
      unique: [{ key: 'code', label: 'el número' }],
      checkWith: 'list_rooms',
      create: (dto) => unitsService.create(dto),
      update: (id, dto) => unitsService.update(id, dto),
      undoCreated: {
        permission: INVENTORY_WRITE,
        run: (id) => unitsService.update(id, { is_active: false }),
      },
    },
  });
}
