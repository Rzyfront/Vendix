import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { ProductsService } from '../../../domains/store/products/products.service';
import {
  CreateProductDto,
  UpdateProductDto,
} from '../../../domains/store/products/dto';
import {
  BookingMode,
  ProductType,
  ServiceModality,
  ServicePricingType,
} from '../../../domains/store/products/dto/product-enums';
import { ProvidersService } from '../../../domains/store/reservations/providers/providers.service';
import { providerDisplayName } from '../../../domains/store/reservations/providers/provider-name.util';
import { ServicePlansService } from '../../../domains/store/reservations/service-plans/service-plans.service';
import {
  CreatePlanActivityDto,
  CreatePlanDepartureDto,
  UpdatePlanActivityDto,
  UpdatePlanDepartureDto,
} from '../../../domains/store/reservations/service-plans/dto/service-plan.dto';
import { derivePlanDurationDays } from '../../../domains/store/reservations/service-plans/service-plan-pricing.util';
import {
  resolveServicePriceFactor,
  servicePricingFieldsOf,
} from '../../../domains/store/products/services/price-resolver.service';
import {
  DURATION_INTEGER_MESSAGE,
  isDayLongService,
  isMultiDayPlan,
  parseDurationAmount,
  shouldDerivePlanDays,
} from '../../../common/utils/service-rules.util';
import { toolErrorMessage } from '../tool-error-guide';
import { pageParameters, pageRows } from '../tool-page';
import { readBack } from './read-back';

/**
 * Configuración de servicios reservables y del modo Plan de varios días desde
 * Vex. Sin lógica propia de negocio: valida con los DTOs del HTTP y delega en
 * `ProductsService` (campos del servicio y del plan), `ProvidersService`
 * (prestadores asignados) y `ServicePlansService` (eventos/salidas e
 * itinerario). Las tareas del CRM por actividad las genera el listener del
 * plan al confirmarse cada reserva, igual que por HTTP.
 */
export interface ServiceToolDeps {
  productsService: ProductsService;
  providersService: ProvidersService;
  servicePlansService: ServicePlansService;
}

const SERVICE_ACTIONS = ['create', 'update'] as const;
const PLAN_ACTIONS = [
  'set_plan',
  'add_departure',
  'update_departure',
  'remove_departure',
  'set_itinerary',
  'assign_activity_provider',
] as const;

const DURATION_UNITS = { minute: 1, hour: 60, day: 1440 } as const;
type DurationUnit = keyof typeof DURATION_UNITS;

const BOOKING_MODES = Object.values(BookingMode) as string[];
const PRICING_TYPES = Object.values(ServicePricingType) as string[];
const MODALITIES = Object.values(ServiceModality) as string[];
const DEPARTURE_MODES = ['fixed', 'on_demand', 'both'] as const;
const PRICE_MODES = ['per_group', 'per_person'] as const;

/** Máximo de salidas que una sola propuesta puede crear (p. ej. sábados de un año). */
const MAX_DEPARTURES_PER_CALL = 60;
const MAX_ACTIVITIES_PER_CALL = 60;

/** Campos simples del servicio: argumento de la tool → etiqueta legible. */
const SERVICE_FIELD_LABELS: Record<string, string> = {
  name: 'Nombre',
  description: 'Descripción',
  base_price: 'Precio base (sin impuestos)',
  is_on_sale: 'En oferta',
  sale_price: 'Precio de oferta',
  available_for_ecommerce: 'Visible en la tienda en línea',
  is_featured: 'Destacado',
  service_duration_minutes: 'Duración (minutos)',
  service_duration_unit: 'Unidad de duración',
  service_arrival_time: 'Hora de llegada',
  booking_mode: 'Modo de reserva',
  service_pricing_type: 'Tipo de cobro',
  service_modality: 'Modalidad',
  requires_booking: 'Requiere reserva',
  requires_station: 'Requiere estación',
  rental_pricing_mode: 'Cobro del alquiler de estación',
  is_recurring: 'Servicio recurrente',
  recurrence_interval_days: 'Se repite cada (días)',
  preparation_time_minutes: 'Tiempo de preparación (min)',
  service_instructions: 'Instrucciones para el cliente',
  is_consultation: 'Es consulta',
  send_preconsultation: 'Envía preconsulta',
  consultation_template_id: 'Plantilla de consulta',
  preconsultation_template_id: 'Plantilla de preconsulta',
  plan_duration_days: 'Días del plan',
  plan_duration_nights: 'Noches del plan',
  plan_departure_mode: 'Modo de eventos del plan',
  plan_price_mode: 'Cómo se cobra el plan',
  plan_min_pax: 'Mínimo de personas',
  plan_max_pax: 'Máximo de personas',
  plan_includes: 'El plan incluye',
  plan_excludes: 'El plan no incluye',
  plan_recommendations: 'Recomendaciones',
};

const PLAN_ARG_TO_FIELD: Record<string, string> = {
  duration_days: 'plan_duration_days',
  duration_nights: 'plan_duration_nights',
  departure_mode: 'plan_departure_mode',
  price_mode: 'plan_price_mode',
  min_pax: 'plan_min_pax',
  max_pax: 'plan_max_pax',
  includes: 'plan_includes',
  excludes: 'plan_excludes',
  recommendations: 'plan_recommendations',
};

const ACTIVITY_FIELDS = [
  'activity_id',
  'day_number',
  'title',
  'start_time',
  'description',
  'provider_id',
  'supplier_id',
  'supplier_name',
  'supplier_contact',
  'cost',
  'creates_task',
  'is_public',
] as const;

type Failure = { ok: false; message: string; nextStep?: string };
type Success<T> = { ok: true; value: T };
type Resolution<T> = Success<T> | Failure;

const fail = (message: string, nextStep?: string): Failure => ({
  ok: false,
  message,
  ...(nextStep ? { nextStep } : {}),
});

/** Valida como el `ValidationPipe` global del HTTP (`whitelist` + `forbidNonWhitelisted`). */
function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const collect = (list: typeof errors): string[] =>
    list.flatMap((entry) => [
      ...Object.values(entry.constraints ?? {}),
      ...collect(entry.children ?? []),
    ]);
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${collect(errors).join('; ') || 'revisa los campos enviados'}.`,
  };
}

const has = (value: unknown) => value !== undefined && value !== null;

/** Un valor numérico guardado, o `null`. */
const amount = (value: unknown): number | null =>
  has(value) ? Number(value) : null;

/**
 * Responsable de una actividad: interno (provider_id) XOR tercero (supplier_*).
 * Elegir uno limpia el otro, como el panel, para que el servicio no rechace por
 * conservar el responsable anterior (SERVICE_PLAN_020).
 */
function normalizeActivityOwner(fields: Record<string, unknown>): Record<string, unknown> {
  const out = { ...fields };
  const internal = has(out.provider_id);
  const external = has(out.supplier_id) || has(out.supplier_name) || has(out.supplier_contact);
  if (internal && !external) {
    Object.assign(out, { supplier_id: null, supplier_name: null, supplier_contact: null });
  } else if (external && !internal) {
    out.provider_id = null;
  }
  return out;
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

/** Campos por defecto de un evento y de una actividad en las respuestas. */
const DEPARTURE_FIELDS = [
  'id', 'departure_date', 'departure_time', 'capacity', 'seats_sold', 'seats_available', 'price_override', 'status',
] as const;
const ACTIVITY_READ_FIELDS = [
  'id', 'day_number', 'start_time', 'title', 'provider_id', 'supplier_id', 'supplier_name', 'creates_task', 'is_public',
] as const;

function briefRow(row: unknown, fields: readonly string[]): Record<string, unknown> {
  const source = (row ?? {}) as Record<string, unknown>;
  return Object.fromEntries(fields.filter((field) => field in source).map((field) => [field, source[field]]));
}

function previewError(target: string, message: string): ToolPreview {
  return { status: 'error', target, changes: [], message, domain: 'products' };
}

function toolError(message: string, nextStep?: string): string {
  return JSON.stringify({
    error: message,
    next_step: nextStep ?? 'Corrige los datos indicados y vuelve a proponer.',
  });
}

/** `3 días` / `90 min` legible a partir de minutos + unidad de presentación. */
function durationLabel(minutes: number, unit?: string | null): string {
  if (unit === 'day' && minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `${days} ${days === 1 ? 'día' : 'días'}`;
  }
  if (unit === 'hour' && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? 'hora' : 'horas'}`;
  }
  return `${minutes} min`;
}

/**
 * Campos del plan (objeto `plan` de la tool) → campos del producto. Los tramos
 * `pax_prices` ya no existen: el precio sale de `base_price` y `price_mode`.
 */
function planProductFields(
  plan: Record<string, any> | undefined,
): Resolution<{ fields: Record<string, unknown> }> {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return { ok: true, value: { fields: {} } };
  }
  if (plan.pax_prices !== undefined) {
    return fail(
      'plan.pax_prices ya no existe: los tramos de precio por tamaño de grupo se retiraron.',
      'Define el precio con base_price del servicio y plan.price_mode: per_person (precio por persona × personas) o per_group (precio del paquete completo, igual de min_pax a max_pax).',
    );
  }
  const unknown = Object.keys(plan).filter((key) => !(key in PLAN_ARG_TO_FIELD));
  if (unknown.length) {
    return fail(
      `plan no admite: ${unknown.join(', ')}. Campos válidos: ${Object.keys(PLAN_ARG_TO_FIELD).join(', ')}.`,
    );
  }
  if (
    has(plan.departure_mode) &&
    !(DEPARTURE_MODES as readonly string[]).includes(String(plan.departure_mode))
  ) {
    return fail(
      `plan.departure_mode "${plan.departure_mode}" no existe. Valores válidos: ${DEPARTURE_MODES.join(', ')} (fixed = solo salidas con fecha y cupo; on_demand = el cliente elige la fecha; both = ambas).`,
    );
  }
  if (has(plan.price_mode) && !(PRICE_MODES as readonly string[]).includes(String(plan.price_mode))) {
    return fail(
      `plan.price_mode "${plan.price_mode}" no existe. Valores válidos: ${PRICE_MODES.join(', ')} (per_person = base_price × personas; per_group = base_price por el paquete completo).`,
    );
  }
  const fields: Record<string, unknown> = {};
  for (const [arg, field] of Object.entries(PLAN_ARG_TO_FIELD)) {
    if (plan[arg] !== undefined) fields[field] = plan[arg];
  }
  return { ok: true, value: { fields } };
}

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Hoy (`YYYY-MM-DD`) en la zona más atrasada (UTC−12): una fecha anterior ya
 * pasó en cualquier tienda. El rechazo exacto por zona de la tienda lo hace
 * `ServicePlansService` (SERVICE_PLAN_004) al aplicar.
 */
function earliestPossibleToday(now = new Date()): string {
  return new Date(now.getTime() - 12 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Lectura del servicio para Vex: lo que el panel muestra en su ficha. */
function serviceReadModel(product: Record<string, any>): Record<string, unknown> {
  const minutes = has(product.service_duration_minutes) ? Number(product.service_duration_minutes) : null;
  return {
    product_id: product.id,
    nombre: product.name,
    tipo_de_cobro: product.service_pricing_type ?? null,
    duracion: minutes
      ? {
          minutos: minutes,
          unidad: product.service_duration_unit ?? 'minute',
          texto: durationLabel(minutes, product.service_duration_unit),
        }
      : null,
    hora_de_llegada: product.service_arrival_time ?? null,
    modo_de_reserva: product.booking_mode ?? null,
    requiere_reserva: product.requires_booking ?? null,
    dias_del_paquete_derivados: derivePlanDurationDays(product),
    como_se_cobra_el_plan: product.plan_price_mode ?? null,
    precio: servicePriceSummary(product),
  };
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Precio que cobra el servicio, con la misma regla del resolver (QUI-1090 B8):
 * por hora = base × horas de la duración; por sesión, paquete y suscripción =
 * base. Vex lo lee en vez de calcularlo.
 */
function servicePriceSummary(product: Record<string, any>): Record<string, unknown> {
  const fields = servicePricingFieldsOf({ ...product, product_type: ProductType.SERVICE });
  const factor = resolveServicePriceFactor(fields);
  const type = fields.service_pricing_type ?? null;
  const base = Number(product.base_price ?? 0);
  const total = round2(base * factor);
  const sale =
    product.is_on_sale === true && has(product.sale_price) ? Number(product.sale_price) : null;
  const hours = type === 'per_hour' && factor !== 1 ? round2(factor) : null;
  const rule =
    type === 'per_hour'
      ? hours != null
        ? `Por hora: ${base} × ${hours} h = ${total} sin impuestos.`
        : 'Por hora sin duración definida: cobra el precio base hasta que definas la duración.'
      : type === 'package'
        ? 'Paquete: cobra el precio del evento si lo tiene, si no el precio base; por paquete completo (per_group) o por persona × personas (per_person).'
        : type === 'subscription'
          ? 'Suscripción: cobra el precio base por periodo.'
          : 'Por sesión: cobra el precio base, sin importar la duración.';
  return {
    tipo_de_cobro: type,
    precio_base_sin_impuestos: base,
    ...(hours != null ? { horas_cobradas: hours } : {}),
    precio_total_sin_impuestos: total,
    ...(sale != null ? { precio_oferta_total_sin_impuestos: round2(sale * factor) } : {}),
    regla: rule,
  };
}

/**
 * Coherencia del modo Plan sobre los valores efectivos (lo enviado o lo
 * guardado), con las mismas reglas del panel y de `ProductsService`:
 * - días derivados de la duración en un paquete (B2): al crear, o al editar
 *   SOLO si se cambia la duración, su unidad o el tipo de cobro
 *   (`shouldDerivePlanDays`, QUI-1090 r2-P1-A). Entonces no se fijan a mano y se
 *   reflejan en el DTO para que la vista previa muestre lo que se guardará.
 *   Renombrar o cambiar el precio de un plan conserva sus días, y `duration_days`
 *   explícito se acepta (las actividades fuera de rango las rechaza
 *   `ProductsService.update`, igual que en el panel);
 * - noches ≤ días (SERVICE_PLAN_017) y mínimo ≤ máximo de personas (SERVICE_PLAN_003).
 */
function reconcilePlanFields(
  dto: Record<string, any>,
  current: Record<string, any> | null,
): Failure | null {
  const effective = (field: string) =>
    dto[field] !== undefined ? dto[field] : (current?.[field] ?? null);
  const minutes = effective('service_duration_minutes');
  const shouldDerive = shouldDerivePlanDays(dto, current);
  const derived = shouldDerive
    ? derivePlanDurationDays({
        service_pricing_type: effective('service_pricing_type'),
        service_duration_minutes: minutes,
        service_duration_unit: effective('service_duration_unit'),
      })
    : null;
  if (derived != null) {
    if (dto.plan_duration_days !== undefined && dto.plan_duration_days !== derived) {
      return fail(
        `Los días del paquete salen de la duración del servicio (${durationLabel(Number(minutes), effective('service_duration_unit'))} = ${derived} ${derived === 1 ? 'día' : 'días'}); no se fijan a mano (recibido: ${dto.plan_duration_days}).`,
        'Para cambiar los días cambia la duración del servicio con manage_service (duration + duration_unit "day") y omite plan.duration_days.',
      );
    }
    if (current?.plan_duration_days !== derived) dto.plan_duration_days = derived;
  }
  // Un paquete con duración menor a un día (horas o minutos) no tiene días ni noches:
  // los días siempre salen de la duración y aquí no se fijan a mano.
  const isShortPackage =
    effective('service_pricing_type') === 'package' &&
    Number(minutes ?? 0) > 0 &&
    derivePlanDurationDays({
      service_pricing_type: 'package',
      service_duration_minutes: minutes,
      service_duration_unit: effective('service_duration_unit'),
    }) == null;
  if (isShortPackage) {
    if (has(dto.plan_duration_days) || has(dto.plan_duration_nights)) {
      return fail(
        `Un paquete de ${durationLabel(Number(minutes), effective('service_duration_unit'))} dura menos de un día: no tiene días ni noches.`,
        'Omite plan.duration_days y plan.duration_nights; para un plan de varios días cambia la duración del servicio a días con manage_service (duration + duration_unit "day").',
      );
    }
    if (current?.plan_duration_days != null) dto.plan_duration_days = null;
    if (current?.plan_duration_nights != null) dto.plan_duration_nights = null;
  }
  const days = effective('plan_duration_days');
  const nights = effective('plan_duration_nights');
  if (days != null && nights != null && Number(nights) > Number(days)) {
    return fail(
      `Las noches del plan (${nights}) no pueden superar sus días (${days}).`,
      'Baja plan.duration_nights o alarga la duración del servicio.',
    );
  }
  const min = effective('plan_min_pax');
  const max = effective('plan_max_pax');
  if (min != null && max != null && Number(min) > Number(max)) {
    return fail(`El mínimo de personas (${min}) no puede ser mayor que el máximo (${max}).`);
  }
  return null;
}

interface ServiceWrite {
  action: 'create' | 'update';
  /** false = solo prestadores: no hay campos del producto que escribir. */
  hasProductFields: boolean;
  productId: number | null;
  label: string;
  dto: CreateProductDto | UpdateProductDto;
  current: Record<string, any> | null;
  providerIds: number[];
  providerNames: string[];
  warnings: string[];
  /** Información para la persona (precio resultante, efecto del modo); no es advertencia. */
  notes: string[];
  changes: ToolPreview['changes'];
}

export function createServiceTools(deps: ServiceToolDeps): RegisteredTool[] {
  const { productsService, providersService, servicePlansService } = deps;

  /** Producto de servicio vigente de la tienda o un fallo guiado. */
  async function loadService(
    rawId: unknown,
  ): Promise<Resolution<Record<string, any>>> {
    const productId = positiveInt(rawId);
    if (!productId) {
      return fail(
        `product_id inválido: "${rawId ?? ''}".`,
        'Usa find_products para obtener el product_id del servicio.',
      );
    }
    let product: any;
    try {
      product = await productsService.findOne(productId);
    } catch {
      return fail(
        `No existe un producto activo con id ${productId} en esta tienda.`,
        'Usa find_products con el nombre del servicio para obtener su product_id.',
      );
    }
    if (product?.product_type !== ProductType.SERVICE) {
      return fail(
        `"${product?.name ?? productId}" no es un servicio (es ${product?.product_type ?? 'desconocido'}).`,
        'Para productos que no son servicio usa update_product.',
      );
    }
    return { ok: true, value: product };
  }

  /** Arma y valida el DTO de `manage_service`; no escribe nada. */
  async function resolveServiceWrite(
    args: Record<string, any>,
  ): Promise<Resolution<ServiceWrite>> {
    const action = String(args.action ?? '');
    if (!(SERVICE_ACTIONS as readonly string[]).includes(action)) {
      return fail(
        `action "${action}" no existe. Valores válidos: ${SERVICE_ACTIONS.join(', ')}.`,
      );
    }

    let current: Record<string, any> | null = null;
    if (action === 'update') {
      const loaded = await loadService(args.product_id);
      if (!loaded.ok) return loaded;
      current = loaded.value;
    }

    const plain: Record<string, unknown> = {};
    const copy = (arg: string, field = arg) => {
      if (args[arg] !== undefined) plain[field] = args[arg];
    };
    [
      'name',
      'description',
      'base_price',
      'is_on_sale',
      'sale_price',
      'available_for_ecommerce',
      'is_featured',
      'requires_booking',
      'requires_station',
      'rental_pricing_mode',
      'is_recurring',
      'recurrence_interval_days',
      'service_instructions',
      'is_consultation',
      'send_preconsultation',
      'consultation_template_id',
      'preconsultation_template_id',
    ].forEach((field) => copy(field));
    copy('preparation_time', 'preparation_time_minutes');
    copy('preparation_time_minutes');

    // Hora de llegada (QUI-1090 B1): HH:mm, o null para quitarla.
    if (args.service_arrival_time !== undefined) {
      const arrival = args.service_arrival_time;
      if (arrival !== null && !(typeof arrival === 'string' && HH_MM.test(arrival))) {
        return fail(
          `service_arrival_time "${arrival}" no es una hora válida: usa HH:mm de 24 h (ej. "08:00") o null para quitarla.`,
        );
      }
      plain.service_arrival_time = arrival;
    }

    // Enums: rechazo legible antes del DTO.
    const enumChecks: Array<[string, string[], string]> = [
      ['booking_mode', BOOKING_MODES, 'provider_required = el cliente reserva con un prestador; free_booking = reserva libre sin prestador'],
      ['service_pricing_type', PRICING_TYPES, 'per_hour = por hora; per_session = por sesión; package = paquete/plan; subscription = suscripción'],
      ['service_modality', MODALITIES, 'in_person, virtual o hybrid'],
    ];
    for (const [field, allowed, help] of enumChecks) {
      if (args[field] === undefined) continue;
      if (!allowed.includes(String(args[field]))) {
        return fail(
          `${field} "${args[field]}" no existe. Valores válidos: ${allowed.join(', ')} (${help}).`,
        );
      }
      plain[field] = String(args[field]);
    }

    // Duración: minutos directos, o cantidad + unidad (minute/hour/day).
    if (args.duration !== undefined || args.duration_unit !== undefined) {
      const unit = String(args.duration_unit ?? 'minute') as DurationUnit;
      if (!(unit in DURATION_UNITS)) {
        return fail(
          `duration_unit "${args.duration_unit}" no existe. Valores válidos: minute, hour, day.`,
        );
      }
      if (args.duration === undefined) {
        return fail('duration_unit viaja con duration (ej. duration: 3, duration_unit: "day").');
      }
      const amount = parseDurationAmount(args.duration);
      if (amount === null) {
        return fail(
          `${DURATION_INTEGER_MESSAGE} (recibido: "${args.duration}"). Escribe la duración como un número entero en su unidad (ej. 90 minutos o 2 horas, nunca 1.5 horas).`,
          'Usa duration con un número entero y duration_unit minute, hour o day.',
        );
      }
      // QUI-1122: número entero × factor de la unidad; la unidad elegida se guarda tal cual.
      plain.service_duration_minutes = amount * DURATION_UNITS[unit];
      plain.service_duration_unit = unit;
    }
    if (args.duration_minutes !== undefined) {
      if (plain.service_duration_minutes !== undefined) {
        return fail('Envía duration_minutes o duration + duration_unit, no ambos.');
      }
      const minutes = parseDurationAmount(args.duration_minutes);
      if (minutes === null) {
        return fail(
          `${DURATION_INTEGER_MESSAGE} (recibido duration_minutes: "${args.duration_minutes}"). Los minutos van enteros, sin redondeo.`,
          'Usa duration_minutes con un número entero de minutos, o duration + duration_unit.',
        );
      }
      plain.service_duration_minutes = minutes;
      // La unidad es solo presentación: minutos directos se muestran en minutos
      // (solo se toca si la guardada es otra; null ya se lee como minutos).
      if (current?.service_duration_unit && current.service_duration_unit !== 'minute') {
        plain.service_duration_unit = 'minute';
      }
    }

    const plan = planProductFields(args.plan);
    if (!plan.ok) return plan;
    if (
      args.plan !== undefined &&
      (args.plan === null || typeof args.plan !== 'object' || Array.isArray(args.plan))
    ) {
      return fail('plan debe ser un objeto: {price_mode?, duration_nights?, departure_mode?, min_pax?, max_pax?, includes?, excludes?, recommendations?}.');
    }
    const hasPlan = Object.keys(plan.value.fields).length > 0;
    if (hasPlan) {
      const pricing = plain.service_pricing_type ?? current?.service_pricing_type;
      if (plain.service_pricing_type !== undefined && plain.service_pricing_type !== 'package') {
        return fail(
          'El modo Plan exige service_pricing_type = package; no lo combines con otro tipo de cobro.',
        );
      }
      if (pricing !== 'package') plain.service_pricing_type = 'package';
      Object.assign(plain, plan.value.fields);
    }

    if (action === 'create') {
      plain.product_type = ProductType.SERVICE;
      // Un servicio creado desde aquí es reservable salvo que se pida lo contrario.
      if (plain.requires_booking === undefined) plain.requires_booking = true;
      if (!has(plain.name)) return fail('Falta name: el nombre del servicio.');
      if (!has(plain.base_price)) {
        return fail('Falta base_price: el precio del servicio sin impuestos (el precio del paquete, o por persona según plan.price_mode).');
      }
    }

    const validated =
      action === 'create'
        ? toValidatedDto(CreateProductDto, plain)
        : toValidatedDto(UpdateProductDto, plain);
    if (!validated.ok) return fail(validated.message);
    const dto = validated.dto as Record<string, any>;
    const incoherent = reconcilePlanFields(dto, current);
    if (incoherent) return incoherent;

    // Prestadores a asignar: deben existir en la tienda.
    const providerIds: number[] = [];
    const providerNames: string[] = [];
    if (args.provider_ids !== undefined) {
      if (!Array.isArray(args.provider_ids)) {
        return fail('provider_ids debe ser una lista de ids de prestadores.');
      }
      for (const raw of args.provider_ids) {
        const id = positiveInt(raw);
        if (!id) return fail(`provider_id inválido en provider_ids: "${raw}".`);
        if (providerIds.includes(id)) continue;
        try {
          const provider = await providersService.findOne(id);
          providerIds.push(id);
          providerNames.push(providerDisplayName(provider) || `Prestador #${id}`);
        } catch {
          return fail(
            `No existe el prestador ${id} en esta tienda.`,
            'Lista los prestadores (manage_booking_providers / find) y usa un id válido.',
          );
        }
      }
    }

    // Prestadores que ya atienden el servicio: no son cambio ni falta de prestador.
    let alreadyAssigned: number[] = [];
    if (current) {
      try {
        alreadyAssigned = ((await providersService.getProvidersForService(current.id)) ?? []).map(
          (provider: { id: number }) => provider.id,
        );
      } catch {
        alreadyAssigned = [];
      }
    }
    const newProviderNames = providerNames.filter(
      (_name, index) => !alreadyAssigned.includes(providerIds[index]),
    );

    const changes: ToolPreview['changes'] = Object.keys(SERVICE_FIELD_LABELS)
      .filter((field) => dto[field] !== undefined)
      .filter((field) => !current || current[field] !== dto[field])
      .map((field) => ({
        field,
        label: SERVICE_FIELD_LABELS[field],
        from: current ? (current[field] ?? null) : null,
        to: dto[field],
      }));
    if (newProviderNames.length) {
      changes.push({
        field: 'provider_ids',
        label: 'Prestadores asignados',
        from: null,
        to: newProviderNames.join(', '),
      });
    }
    if (action === 'update' && !changes.length) {
      return fail(
        'No hay nada que cambiar: los valores enviados ya son los actuales o no se envió ningún campo.',
      );
    }

    // Reglas del dominio que la persona debe ver antes de aprobar.
    const warnings: string[] = [];
    const effective = (field: string) =>
      dto[field] !== undefined ? dto[field] : current?.[field];
    // Sin modo explícito, una estación con tarifa por tiempo queda en reserva
    // libre (lo decide ProductsService); el resto, con prestador (default de BD).
    const stationRate =
      effective('requires_station') === true &&
      effective('rental_pricing_mode') === 'station_rate';
    const bookingMode =
      effective('booking_mode') ??
      (stationRate ? BookingMode.FREE_BOOKING : BookingMode.PROVIDER_REQUIRED);
    const requiresBooking = effective('requires_booking') === true;
    if (requiresBooking && bookingMode === BookingMode.PROVIDER_REQUIRED) {
      const assigned = new Set([...providerIds, ...alreadyAssigned]).size;
      if (!assigned) {
        warnings.push(
          'El modo de reserva exige prestador y el servicio no tiene ninguno asignado: nadie podrá reservarlo hasta que pases provider_ids (o uses booking_mode free_booking).',
        );
      }
    }
    if (dto.service_duration_minutes === undefined && !current?.service_duration_minutes && requiresBooking && !hasPlan && action === 'create') {
      warnings.push('El servicio no tiene duración: define duration_minutes (o duration + duration_unit) para que la agenda calcule los horarios.');
    }
    const planDays = effective('plan_duration_days');
    // Un paquete por horas o minutos es válido sin días: solo falta la duración si no hay ninguna.
    if (hasPlan && !has(planDays) && !(Number(effective('service_duration_minutes') ?? 0) > 0)) {
      warnings.push('El plan no tiene duración: define duration + duration_unit (por horas, minutos o días); los días del paquete salen de ella.');
    }

    // Información (no cambia el estado de la vista previa): lo que cobrará y
    // cómo se reserva, para que la persona apruebe sabiendo el efecto.
    const notes: string[] = [];
    const priceTouched = ['base_price', 'service_pricing_type', 'service_duration_minutes', 'sale_price', 'is_on_sale'].some(
      (field) => dto[field] !== undefined,
    );
    if (priceTouched) {
      const summary = servicePriceSummary({
        base_price: effective('base_price'),
        service_pricing_type: effective('service_pricing_type'),
        service_duration_minutes: effective('service_duration_minutes'),
        is_on_sale: effective('is_on_sale'),
        sale_price: effective('sale_price'),
      });
      notes.push(`Precio resultante: ${summary.regla}`);
    }
    if (has(dto.service_arrival_time)) {
      notes.push(
        isDayLongService({
          service_pricing_type: effective('service_pricing_type'),
          service_duration_minutes: effective('service_duration_minutes'),
          service_duration_unit: effective('service_duration_unit'),
          plan_duration_days: effective('plan_duration_days'),
        })
          ? `Hora de llegada ${dto.service_arrival_time}: se informa al cliente en la reserva de varios días.`
          : `Hora de llegada ${dto.service_arrival_time}: se guarda, pero el cliente solo la ve en servicios que duran 1 día o más.`,
      );
    }
    if (dto.booking_mode === BookingMode.FREE_BOOKING && current?.booking_mode !== BookingMode.FREE_BOOKING) {
      notes.push('Reserva libre: no se valida disponibilidad ni cupo y la reserva puede quedar sin responsable.');
    }

    const name = String(dto.name ?? current?.name ?? 'servicio');
    return {
      ok: true,
      value: {
        action: action as 'create' | 'update',
        hasProductFields: Object.values(dto).some((value) => value !== undefined),
        productId: current?.id ?? null,
        label: action === 'create' ? `Nuevo servicio: ${name}` : `Editar servicio: ${name}`,
        dto: validated.dto,
        current,
        providerIds,
        providerNames,
        warnings,
        notes,
        changes,
      },
    };
  }

  /** Asigna prestadores de forma idempotente (ya asignado no es error). */
  async function assignProviders(productId: number, providerIds: number[]) {
    const result = { asignados: [] as number[], ya_asignados: [] as number[], fallidos: [] as Array<{ provider_id: number; error: string }> };
    for (const providerId of providerIds) {
      try {
        await providersService.assignService(providerId, productId);
        result.asignados.push(providerId);
      } catch (error) {
        if (error instanceof ConflictException) result.ya_asignados.push(providerId);
        else result.fallidos.push({ provider_id: providerId, error: toolErrorMessage(error) });
      }
    }
    return result;
  }

  // ─── manage_service_plan: resolución de cada acción ──────────────────────

  interface PlanStep {
    target: string;
    changes: ToolPreview['changes'];
    warning?: string;
    apply: () => Promise<Record<string, unknown>>;
  }

  async function resolvePlanAction(
    args: Record<string, any>,
  ): Promise<Resolution<PlanStep>> {
    const action = String(args.action ?? '');
    if (!(PLAN_ACTIONS as readonly string[]).includes(action)) {
      return fail(
        `action "${action}" no existe. Valores válidos: ${PLAN_ACTIONS.join(', ')}. Para leer el plan usa get_service_plan.`,
      );
    }
    const loaded = await loadService(args.product_id);
    if (!loaded.ok) return loaded;
    const product = loaded.value;
    const productId: number = product.id;
    const name = String(product.name);
    const isPackage = product.service_pricing_type === 'package';

    if (action === 'set_plan') {
      const plan = planProductFields(args.plan);
      if (!plan.ok) return plan;
      const fields: Record<string, unknown> = { ...plan.value.fields };
      if (!Object.keys(fields).length) {
        return fail(
          'set_plan necesita plan con al menos un campo: {price_mode?, duration_nights?, departure_mode?, min_pax?, max_pax?, includes?, excludes?, recommendations?}.',
        );
      }
      if (!isPackage) fields.service_pricing_type = 'package';
      const validated = toValidatedDto(UpdateProductDto, fields);
      if (!validated.ok) return fail(validated.message);
      const dto = validated.dto as Record<string, any>;
      const incoherent = reconcilePlanFields(dto, product);
      if (incoherent) return incoherent;
      if (dto.plan_duration_days !== undefined) fields.plan_duration_days = dto.plan_duration_days;
      if (dto.plan_duration_nights !== undefined) fields.plan_duration_nights = dto.plan_duration_nights;
      const changes: ToolPreview['changes'] = Object.keys(SERVICE_FIELD_LABELS)
        .filter((field) => dto[field] !== undefined && product[field] !== dto[field])
        .map((field) => ({
          field,
          label: SERVICE_FIELD_LABELS[field],
          from: product[field] ?? null,
          to: dto[field],
        }));
      if (!changes.length) return fail('El plan ya tiene esos valores: no hay nada que cambiar.');
      const days = dto.plan_duration_days ?? product.plan_duration_days;
      const hasDuration = Number(dto.service_duration_minutes ?? product.service_duration_minutes ?? 0) > 0;
      return {
        ok: true,
        value: {
          target: `Plan de ${name}`,
          changes,
          ...(!has(days) && !hasDuration
            ? { warning: 'El servicio no tiene duración: define duration + duration_unit (horas, minutos o días) con manage_service.' }
            : {}),
          apply: async () => {
            const hasProductFields = Object.keys(fields).length > 0;
            if (hasProductFields) {
              await productsService.update(productId, validated.dto, { lean: true });
            }
            return {
              plan_actualizado: {
                product_id: productId,
                servicio: name,
                campos: changes.map((change) => change.field),
              },
              next_step:
                'Agrega eventos con add_departure (fecha + cupo) si el plan tiene salidas fijas, y el itinerario con set_itinerary.',
            };
          },
        },
      };
    }

    // Eventos, itinerario y responsables solo existen en servicios tipo paquete.
    if (!isPackage) {
      return fail(
        `"${name}" no está en modo Plan (su tipo de cobro no es paquete).`,
        'Actívalo primero con set_plan (plan.price_mode, departure_mode, min_pax, max_pax).',
      );
    }

    if (action === 'add_departure') {
      const dates: string[] = [];
      if (Array.isArray(args.departure_dates)) dates.push(...args.departure_dates.map(String));
      if (has(args.departure_date)) dates.push(String(args.departure_date));
      const unique = [...new Set(dates.map((date) => date.slice(0, 10)))].sort();
      if (!unique.length) {
        return fail('Falta departure_date (YYYY-MM-DD) o departure_dates (lista) del evento.');
      }
      if (unique.length > MAX_DEPARTURES_PER_CALL) {
        return fail(`Máximo ${MAX_DEPARTURES_PER_CALL} eventos por propuesta; recibidos ${unique.length}. Divide la carga.`);
      }
      const past = unique.filter((date) => ISO_DATE.test(date) && date < earliestPossibleToday());
      if (past.length) {
        return fail(
          `La fecha del evento no puede estar en el pasado: ${past.join(', ')}.`,
          'Propón solo fechas de hoy en adelante.',
        );
      }
      const dtos: CreatePlanDepartureDto[] = [];
      for (const date of unique) {
        const validated = toValidatedDto(CreatePlanDepartureDto, {
          departure_date: date,
          ...(args.capacity !== undefined ? { capacity: args.capacity } : {}),
          ...(args.price_override !== undefined ? { price_override: args.price_override } : {}),
          ...(args.departure_time !== undefined ? { departure_time: args.departure_time } : {}),
          ...(args.notes !== undefined ? { notes: args.notes } : {}),
        });
        if (!validated.ok) return fail(`Evento ${date}: ${validated.message}`);
        dtos.push(validated.dto);
      }
      const departureMode = product.plan_departure_mode;
      return {
        ok: true,
        value: {
          target: `${unique.length === 1 ? 'Nuevo evento' : `${unique.length} eventos nuevos`} de ${name}`,
          changes: dtos.map((dto) => ({
            field: `evento_${dto.departure_date}`,
            label: `Evento ${dto.departure_date}`,
            from: null,
            to: `cupo ${dto.capacity}${has(dto.departure_time) ? `, salida ${dto.departure_time}` : ''}${has(dto.price_override) ? `, precio ${dto.price_override}` : ', precio del plan'}`,
          })),
          ...(departureMode === 'on_demand'
            ? { warning: 'El plan está en modo fecha libre (on_demand): los eventos fijos no se ofrecen hasta cambiar departure_mode a fixed o both con set_plan.' }
            : {}),
          apply: async () => {
            const creados: unknown[] = [];
            const fallidos: Array<{ fecha: string; error: string }> = [];
            for (const dto of dtos) {
              try {
                creados.push(await servicePlansService.createDeparture(productId, dto));
              } catch (error) {
                fallidos.push({ fecha: dto.departure_date, error: toolErrorMessage(error) });
              }
            }
            return {
              eventos_creados: creados.map((row) => briefRow(row, DEPARTURE_FIELDS)),
              ...(fallidos.length ? { eventos_fallidos: fallidos } : {}),
              servicio: name,
            };
          },
        },
      };
    }

    if (action === 'update_departure' || action === 'remove_departure') {
      const departureId = positiveInt(args.departure_id);
      if (!departureId) {
        return fail(
          `departure_id inválido: "${args.departure_id ?? ''}".`,
          'Lee los eventos con get_service_plan y usa su id.',
        );
      }
      const plain: Record<string, unknown> =
        action === 'remove_departure'
          ? { status: 'cancelled' }
          : {
              ...(args.departure_date !== undefined ? { departure_date: args.departure_date } : {}),
              ...(args.capacity !== undefined ? { capacity: args.capacity } : {}),
              ...(args.price_override !== undefined ? { price_override: args.price_override } : {}),
              ...(args.departure_time !== undefined ? { departure_time: args.departure_time } : {}),
              ...(args.status !== undefined ? { status: args.status } : {}),
              ...(args.notes !== undefined ? { notes: args.notes } : {}),
            };
      if (!Object.keys(plain).length) {
        return fail('No hay nada que cambiar: pasa departure_date, capacity, price_override, departure_time, status o notes.');
      }
      const validated = toValidatedDto(UpdatePlanDepartureDto, plain);
      if (!validated.ok) return fail(validated.message);
      const dto = validated.dto as Record<string, any>;
      const newDate = has(dto.departure_date) ? String(dto.departure_date).slice(0, 10) : null;

      // Mismos rechazos que el panel y `updateDeparture`, antes de aprobar.
      // Si la lectura falla, el servicio vuelve a validar al aplicar.
      let departure: Record<string, any> | null = null;
      let planRead = false;
      try {
        const plan: any = await servicePlansService.getPlan(productId, true);
        if (Array.isArray(plan?.departures)) {
          planRead = true;
          departure = plan.departures.find((row: { id: number }) => row.id === departureId) ?? null;
        }
      } catch {
        planRead = false;
      }
      if (planRead && !departure) {
        return fail(
          `El evento #${departureId} no existe en "${name}".`,
          'Lee los eventos con get_service_plan y usa su id.',
        );
      }
      const sold = Number(departure?.seats_sold ?? 0);
      const dateChanges = newDate != null && newDate !== departure?.departure_date;
      if (newDate != null && dateChanges && ISO_DATE.test(newDate) && newDate < earliestPossibleToday()) {
        return fail(`La fecha del evento no puede estar en el pasado: ${newDate}.`);
      }
      if (sold > 0 && (dateChanges || dto.status === 'cancelled')) {
        return fail(
          `El evento #${departureId} tiene ${sold} cupo(s) vendido(s): no se puede ${dto.status === 'cancelled' ? 'cancelar' : 'cambiar de fecha'}.`,
          'Cancela o mueve esas reservas primero.',
        );
      }
      if (has(dto.capacity) && Number(dto.capacity) < sold) {
        return fail(
          `El cupo (${dto.capacity}) no puede ser menor que los cupos ya vendidos (${sold}).`,
          `Usa un cupo de ${sold} o más, o cierra el evento con status "closed".`,
        );
      }
      const labels: Record<string, string> = {
        departure_date: 'Fecha',
        capacity: 'Cupo',
        price_override: 'Precio especial',
        departure_time: 'Hora de salida',
        status: 'Estado',
        notes: 'Notas',
      };
      return {
        ok: true,
        value: {
          target: `${action === 'remove_departure' ? 'Cancelar' : 'Editar'} evento #${departureId} de ${name}`,
          changes: Object.keys(plain).map((field) => ({
            field,
            label: labels[field] ?? field,
            from: departure ? (departure[field] ?? null) : 'actual',
            to: field === 'departure_date' ? newDate : dto[field],
          })),
          ...(action === 'remove_departure'
            ? { warning: 'El evento queda cancelado (no se borra) y deja de ofrecerse. Si ya tiene cupos vendidos se rechaza: cancela o mueve esas reservas primero.' }
            : {}),
          apply: async () => ({
            evento: briefRow(
              await servicePlansService.updateDeparture(productId, departureId, validated.dto),
              DEPARTURE_FIELDS,
            ),
            servicio: name,
          }),
        },
      };
    }

    if (action === 'assign_activity_provider') {
      const activityId = positiveInt(args.activity_id);
      if (!activityId) {
        return fail(
          `activity_id inválido: "${args.activity_id ?? ''}".`,
          'Lee el itinerario con get_service_plan y usa el id de la actividad.',
        );
      }
      const owner: Record<string, unknown> = {};
      for (const field of ['provider_id', 'supplier_id', 'supplier_name', 'supplier_contact']) {
        if (args[field] !== undefined) owner[field] = args[field];
      }
      if (!Object.keys(owner).length) {
        return fail('Pasa provider_id (prestador interno), supplier_id (proveedor registrado) o supplier_name/supplier_contact (tercero). Usa null para quitarlo.');
      }
      if (
        has(owner.provider_id) &&
        (has(owner.supplier_id) || has(owner.supplier_name) || has(owner.supplier_contact))
      ) {
        return fail('Una actividad tiene un responsable interno (provider_id) o un tercero (supplier_*), no los dos.');
      }
      const validated = toValidatedDto(UpdatePlanActivityDto, normalizeActivityOwner(owner));
      if (!validated.ok) return fail(validated.message);
      const who = has(owner.provider_id)
        ? `Prestador #${owner.provider_id}`
        : has(owner.supplier_id)
          ? `Proveedor #${owner.supplier_id}`
          : has(owner.supplier_name)
            ? String(owner.supplier_name)
            : 'sin responsable';
      return {
        ok: true,
        value: {
          target: `Responsable de la actividad #${activityId} de ${name}`,
          changes: [{ field: 'responsable', label: 'Responsable', from: 'actual', to: who }],
          apply: async () => ({
            actividad: briefRow(
              await servicePlansService.updateActivity(productId, activityId, validated.dto),
              ACTIVITY_READ_FIELDS,
            ),
            servicio: name,
          }),
        },
      };
    }

    // set_itinerary: agrega (sin activity_id), edita (con activity_id) y elimina (remove_activity_ids).
    const items = Array.isArray(args.activities) ? args.activities : [];
    const removeIds = Array.isArray(args.remove_activity_ids) ? args.remove_activity_ids : [];
    if (!items.length && !removeIds.length) {
      return fail('set_itinerary necesita activities (para agregar/editar) o remove_activity_ids (para eliminar).');
    }
    if (items.length + removeIds.length > MAX_ACTIVITIES_PER_CALL) {
      return fail(`Máximo ${MAX_ACTIVITIES_PER_CALL} actividades por propuesta.`);
    }
    // Un paquete por horas o minutos tiene un solo día de itinerario (día 1).
    const itineraryDays: number | null = isMultiDayPlan(product)
      ? Number(product.plan_duration_days ?? derivePlanDurationDays(product))
      : Number(product.service_duration_minutes ?? 0) > 0
        ? 1
        : has(product.plan_duration_days)
          ? Number(product.plan_duration_days)
          : null;
    if (itineraryDays == null) {
      return fail(
        `"${name}" no tiene días definidos: el itinerario se carga por día.`,
        derivePlanDurationDays(product) != null
          ? 'Guarda de nuevo la duración del servicio con manage_service (duration + duration_unit "day"): de ahí salen los días del plan.'
          : 'Define la duración del servicio con manage_service (duration + duration_unit) antes de cargar el itinerario.',
      );
    }
    type ActivityOp =
      | { kind: 'create'; dto: CreatePlanActivityDto }
      | { kind: 'update'; id: number; dto: UpdatePlanActivityDto }
      | { kind: 'delete'; id: number };
    const ops: ActivityOp[] = [];
    for (const [index, raw] of items.entries()) {
      const row = (raw ?? {}) as Record<string, unknown>;
      const extra = Object.keys(row).filter((key) => !(ACTIVITY_FIELDS as readonly string[]).includes(key));
      if (extra.length) {
        return fail(
          `Actividad ${index + 1}: campos no admitidos (${extra.join(', ')}). Una actividad tiene day_number, title, start_time (HH:mm), description, provider_id o supplier_*, cost, creates_task e is_public; no tiene duración propia.`,
        );
      }
      const { activity_id: rawId, ...fields } = row;
      if (
        has(fields.provider_id) &&
        (has(fields.supplier_id) || has(fields.supplier_name) || has(fields.supplier_contact))
      ) {
        return fail(`Actividad ${index + 1}: tiene prestador interno y tercero a la vez; elige uno.`);
      }
      if (rawId !== undefined) {
        const id = positiveInt(rawId);
        if (!id) return fail(`Actividad ${index + 1}: activity_id inválido "${rawId}".`);
        const validated = toValidatedDto(UpdatePlanActivityDto, normalizeActivityOwner(fields));
        if (!validated.ok) return fail(`Actividad ${index + 1}: ${validated.message}`);
        if (has(validated.dto.day_number) && Number(validated.dto.day_number) > itineraryDays) {
          return fail(
            `Actividad ${index + 1}: el plan dura ${itineraryDays} ${itineraryDays === 1 ? 'día' : 'días'}; el día ${validated.dto.day_number} no existe.`,
          );
        }
        ops.push({ kind: 'update', id, dto: validated.dto });
      } else {
        const validated = toValidatedDto(CreatePlanActivityDto, fields);
        if (!validated.ok) return fail(`Actividad ${index + 1}: ${validated.message}`);
        if (validated.dto.day_number > itineraryDays) {
          return fail(
            `Actividad ${index + 1}: el plan dura ${itineraryDays} ${itineraryDays === 1 ? 'día' : 'días'}; el día ${validated.dto.day_number} no existe.`,
          );
        }
        ops.push({ kind: 'create', dto: validated.dto });
      }
    }
    for (const raw of removeIds) {
      const id = positiveInt(raw);
      if (!id) return fail(`remove_activity_ids trae un id inválido: "${raw}".`);
      ops.push({ kind: 'delete', id });
    }
    const withTasks = ops.filter(
      (op) => op.kind !== 'delete' && (op.dto as { creates_task?: boolean }).creates_task === true,
    ).length;
    return {
      ok: true,
      value: {
        target: `Itinerario de ${name}`,
        changes: ops.map((op) =>
          op.kind === 'create'
            ? {
                field: 'actividad_nueva',
                label: `Día ${op.dto.day_number}`,
                from: null,
                to: `${op.dto.start_time ? `${op.dto.start_time} ` : ''}${op.dto.title}${op.dto.creates_task ? ' (crea tarea)' : ''}`,
              }
            : op.kind === 'update'
              ? { field: `actividad_${op.id}`, label: `Actividad #${op.id}`, from: 'actual', to: Object.keys(op.dto).filter((k) => (op.dto as Record<string, unknown>)[k] !== undefined).join(', ') }
              : { field: `actividad_${op.id}`, label: `Actividad #${op.id}`, from: 'actual', to: null },
        ),
        ...(withTasks
          ? { warning: `${withTasks} actividad(es) crean tarea en el CRM: se generan al confirmar cada reserva del plan.` }
          : {}),
        apply: async () => {
          const aplicadas: unknown[] = [];
          const fallidas: Array<{ operacion: string; error: string }> = [];
          for (const op of ops) {
            try {
              if (op.kind === 'create') {
                aplicadas.push(
                  briefRow(await servicePlansService.createActivity(productId, op.dto), ACTIVITY_READ_FIELDS),
                );
              } else if (op.kind === 'update') {
                aplicadas.push(
                  briefRow(await servicePlansService.updateActivity(productId, op.id, op.dto), ACTIVITY_READ_FIELDS),
                );
              } else {
                aplicadas.push({ eliminada: (await servicePlansService.deleteActivity(productId, op.id)).id });
              }
            } catch (error) {
              fallidas.push({
                operacion: op.kind === 'create' ? `crear "${op.dto.title}"` : `${op.kind === 'update' ? 'editar' : 'eliminar'} #${op.id}`,
                error: toolErrorMessage(error),
              });
            }
          }
          return {
            itinerario: aplicadas,
            ...(fallidas.length ? { fallidas } : {}),
            servicio: name,
            nota: 'Las actividades con creates_task generan su tarea del CRM cuando se confirma cada reserva del plan.',
          };
        },
      },
    };
  }

  /** La ficha guardada del servicio y, si se tocaron, sus prestadores. */
  function readService(productId: number, withProviders: boolean) {
    return readBack(
      async () => ({
        product: (await productsService.findOne(productId)) as any,
        providers: withProviders
          ? ((await providersService.getProvidersForService(productId, {
              includeInactive: true,
            })) as any[])
          : null,
      }),
      ({ product, providers }) => ({
        product_id: product.id,
        nombre: product.name,
        estado: product.state,
        tipo_de_cobro: product.service_pricing_type ?? null,
        precio_base: amount(product.base_price),
        en_oferta: product.is_on_sale ?? null,
        precio_oferta: amount(product.sale_price),
        duracion_minutos: amount(product.service_duration_minutes),
        hora_de_llegada: product.service_arrival_time ?? null,
        modalidad: product.service_modality ?? null,
        modo_de_reserva: product.booking_mode ?? null,
        requiere_reserva: product.requires_booking ?? null,
        ...(providers && {
          prestadores: providers.map((provider) => provider.id),
        }),
      }),
      'get_service_plan',
    );
  }

  /** Lo que un `apply` del plan dejó escrito; `null` si no escribió nada. */
  function touchedByPlan(applied: Record<string, any>) {
    const departures: number[] = [
      ...(applied.eventos_creados ?? []),
      ...(applied.evento ? [applied.evento] : []),
    ].map((row) => row.id);
    const activities: number[] = [
      ...(applied.itinerario ?? []),
      ...(applied.actividad ? [applied.actividad] : []),
    ].map((row) => row.id ?? row.eliminada);
    const plan = !!applied.plan_actualizado;
    return plan || departures.length || activities.length
      ? { departures, activities }
      : null;
  }

  function readPlan(
    productId: number,
    touched: { departures: number[]; activities: number[] },
  ) {
    const pick = (rows: any[], ids: number[], fields: readonly string[]) =>
      ids.slice(0, 25).map((id) => {
        const row = rows.find((entry) => entry.id === id);
        return row ? briefRow(row, fields) : { id, existe: false };
      });
    return readBack(
      () => servicePlansService.getPlan(productId, true),
      (plan: any) => ({
        product_id: plan.product_id,
        es_plan: plan.is_plan,
        como_se_cobra: plan.plan_price_mode,
        dias: plan.plan_duration_days ?? null,
        noches: plan.plan_duration_nights ?? null,
        salidas: plan.plan_departure_mode ?? null,
        grupo_minimo: plan.plan_min_pax ?? null,
        grupo_maximo: plan.plan_max_pax ?? null,
        ...(touched.departures.length && {
          eventos: pick(plan.departures, touched.departures, DEPARTURE_FIELDS),
        }),
        ...(touched.activities.length && {
          actividades: pick(
            plan.activities,
            touched.activities,
            ACTIVITY_READ_FIELDS,
          ),
        }),
      }),
      'get_service_plan',
    );
  }

  return [
    // ─── manage_service ───────────────────────────────────────────────────
    {
      name: 'manage_service',
      version: '1',
      domain: 'reservations',
      description:
        'Crea o edita un servicio reservable (citas, tours, alquileres): precio, duración, hora de llegada, modo de reserva, tipo de cobro, estación, recurrencia, consulta, instrucciones y prestadores. Úsala para «crea el servicio de corte a 30.000» o «cambia la duración del tour». No la uses para salidas o itinerario (manage_service_plan) ni para productos que no son servicio (create_product o update_product). Requiere permiso para crear y editar productos y editar reservas, aun para editar; al editar solo cambia lo que envíes. El tipo de cobro decide el precio: per_hour cobra base_price × horas de la duración (base 50.000 y 3 h = 150.000); per_session cobra base_price tal cual; package cobra el precio del evento si lo tiene, si no base_price, por paquete completo (plan.price_mode per_group, igual de min_pax a max_pax) o por persona × personas (per_person). Con plan en la misma llamada activas el modo Plan (noches, salidas fijas o fecha libre, grupo mínimo y máximo, cómo se cobra); un paquete puede durar días, horas o minutos y los días salen de la duración. Devuelve los campos cambiados, los prestadores asignados y el precio resultante (no lo calcules tú).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: SERVICE_ACTIONS, description: 'create = nuevo servicio; update = editar uno existente (requiere product_id).' },
          product_id: { type: 'number', description: 'Servicio a editar (update). Obtenlo con find_products.' },
          name: { type: 'string', description: 'Nombre del servicio (obligatorio en create).' },
          description: { type: 'string', description: 'Descripción.' },
          base_price: { type: 'number', description: 'Precio SIN impuestos (obligatorio en create; precio del paquete o por persona según plan.price_mode en un plan).' },
          is_on_sale: { type: 'boolean', description: 'En oferta.' },
          sale_price: { type: 'number', description: 'Precio de oferta sin impuestos.' },
          available_for_ecommerce: { type: 'boolean', description: 'Visible en la tienda en línea.' },
          is_featured: { type: 'boolean', description: 'Destacado.' },
          duration_minutes: { type: 'number', description: 'Duración en minutos, número entero ≥ 1 (sin decimales). En per_hour multiplica el precio; en package fija los días del paquete.' },
          duration: { type: 'number', description: 'Duración en la unidad de duration_unit, número entero ≥ 1 sin decimales (alternativa a duration_minutes): 90 minutos, no 1.5 horas. Un paquete de 3 días: duration 3 + duration_unit "day".' },
          duration_unit: { type: 'string', enum: Object.keys(DURATION_UNITS), description: 'minute, hour o day: la unidad elegida se guarda y el servicio reabre en ella (minutos = duration × factor).' },
          booking_mode: { type: 'string', enum: BOOKING_MODES, description: 'provider_required = se reserva con un prestador (necesita provider_ids); free_booking = reserva libre: sin validar disponibilidad ni cupo y la reserva puede quedar sin responsable.' },
          service_pricing_type: { type: 'string', enum: PRICING_TYPES, description: 'per_hour = base_price × horas de la duración; per_session = base_price por sesión; package = paquete/plan (eventos; plan.price_mode por paquete o por persona); subscription = base_price por periodo.' },
          service_arrival_time: { type: 'string', description: 'Hora de llegada HH:mm (24 h) que se informa al cliente en servicios de varios días; null la quita.' },
          service_modality: { type: 'string', enum: MODALITIES, description: 'in_person, virtual o hybrid.' },
          requires_booking: { type: 'boolean', description: 'Se vende con reserva (default true al crear).' },
          requires_station: { type: 'boolean', description: 'Necesita una estación física (silla, cancha, cabina).' },
          rental_pricing_mode: { type: 'string', enum: ['fixed_price', 'station_rate'], description: 'Solo con requires_station: precio fijo del servicio o tarifa por tiempo de la estación.' },
          is_recurring: { type: 'boolean', description: 'Servicio recurrente.' },
          recurrence_interval_days: { type: 'number', description: 'Cada cuántos días se repite (1-365).' },
          preparation_time: { type: 'number', description: 'Minutos de preparación.' },
          service_instructions: { type: 'string', description: 'Instrucciones para el cliente.' },
          is_consultation: { type: 'boolean', description: 'Es una consulta (exige requires_booking y consultation_template_id).' },
          send_preconsultation: { type: 'boolean', description: 'Envía preconsulta (exige preconsultation_template_id).' },
          consultation_template_id: { type: 'number', description: 'Plantilla de consulta.' },
          preconsultation_template_id: { type: 'number', description: 'Plantilla de preconsulta.' },
          provider_ids: { type: 'array', items: { type: 'number' }, description: 'Prestadores que atienden el servicio (se suman a los ya asignados).' },
          plan: {
            type: 'object',
            description: 'Modo Plan (fija service_pricing_type = package): {price_mode? per_group (precio del paquete completo, igual de min_pax a max_pax) | per_person (base_price × personas), duration_nights? (solo planes de varios días), departure_mode? fixed|on_demand|both, min_pax?, max_pax?, includes?, excludes?, recommendations?}. No hay tramos (pax_prices ya no existe). Los días salen siempre de la duración del servicio (2 días de duración = 2 días de paquete); un paquete de horas o minutos no tiene días ni noches; noches ≤ días; min_pax ≤ max_pax.',
          },
        },
        required: ['action'],
      },
      // AND fail-closed: crear y editar el producto (dueño HTTP: products) y
      // asignar prestadores (dueño HTTP: reservations:update).
      requiredPermissions: [
        'store:products:create',
        'store:products:update',
        'store:reservations:update',
      ],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return previewError('Configurar servicio', 'No hay una tienda activa. Entra a la tienda en el panel para continuar.');
        }
        const resolved = await resolveServiceWrite(args);
        if (!resolved.ok) {
          return previewError(
            'Configurar servicio',
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
          );
        }
        const { label, changes, warnings, notes } = resolved.value;
        const message = [...warnings, ...notes].join(' ');
        return {
          status: warnings.length ? 'warning' : 'ok',
          target: label,
          changes,
          ...(message ? { message } : {}),
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) {
          return toolError('No hay una tienda activa. Entra a la tienda en el panel para continuar.');
        }
        // Re-verificación: el servicio o los prestadores pudieron cambiar.
        const resolved = await resolveServiceWrite(args);
        if (!resolved.ok) return toolError(resolved.message, resolved.nextStep);
        const write = resolved.value;
        let productId = write.productId;
        try {
          if (write.action === 'create') {
            const created: any = await productsService.create(write.dto as CreateProductDto);
            productId = created?.id ?? null;
          } else if (write.hasProductFields) {
            await productsService.update(productId as number, write.dto as UpdateProductDto, { lean: true });
          }
        } catch (error) {
          return toolError(
            `No se pudo ${write.action === 'create' ? 'crear' : 'editar'} el servicio: ${toolErrorMessage(error)}`,
            'Revisa con find_products qué quedó guardado antes de proponerlo de nuevo.',
          );
        }
        if (!productId) {
          return toolError('El servicio se creó pero no se obtuvo su id.', 'Búscalo con find_products.');
        }
        const pending: string[] = [];
        const failedFields = new Set<string>();
        const providers = write.providerIds.length
          ? await assignProviders(productId, write.providerIds)
          : null;
        if (providers?.fallidos.length) {
          pending.push(`${providers.fallidos.length} prestador(es) no se asignaron.`);
          if (!providers.asignados.length && !providers.ya_asignados.length) failedFields.add('provider_ids');
        }
        return JSON.stringify({
          summary: `${write.label}: ${write.changes.length - failedFields.size} cambio(s) aplicado(s).${pending.length ? ` Pendiente: ${pending.join(' ')}` : ''}`,
          data: {
            product_id: productId,
            campos: write.changes
              .map((change) => change.field)
              .filter((field) => !failedFields.has(field)),
            ...(providers ? { prestadores: providers } : {}),
            precio: servicePriceSummary({
              ...(write.current ?? {}),
              ...Object.fromEntries(
                Object.entries(write.dto).filter(([, value]) => value !== undefined),
              ),
            }),
          },
          ...(await readService(productId, write.providerIds.length > 0)),
          ...(write.warnings.length ? { advertencias: write.warnings } : {}),
          next_step: write.dto.service_pricing_type === 'package' || write.current?.service_pricing_type === 'package'
            ? 'Carga eventos (add_departure) e itinerario (set_itinerary) con manage_service_plan.'
            : 'Revisa la disponibilidad con check_booking_availability.',
        });
      },
    },

    // ─── manage_service_plan ──────────────────────────────────────────────
    {
      name: 'manage_service_plan',
      version: '1',
      domain: 'reservations',
      description:
        'Cambia el modo Plan de un servicio (tours, paquetes, retiros): cómo se cobra, noches, salidas y cupos, itinerario y responsables. Úsala para «agrega salidas todos los sábados» o «ponle actividades al día 2». No la uses para precio o duración del servicio (manage_service) ni para solo consultar el plan (get_service_plan). Requiere un servicio existente; salidas, itinerario y responsables exigen activar antes el modo Plan con set_plan, y el itinerario además duración o días definidos. Lee antes con get_service_plan para tener los ids. Acciones: set_plan (price_mode per_group o per_person, noches si es de varios días, salidas fixed, on_demand o both, grupo mínimo y máximo, qué incluye; los días salen de la duración y se cambian con manage_service), add_departure (fechas de hoy en adelante con cupo, hora para paquetes por horas y precio propio opcional), update_departure, remove_departure (cancela, no borra), set_itinerary (actividades por día; creates_task crea la tarea de seguimiento al confirmar cada reserva) y assign_activity_provider. Devuelve lo creado o cambiado y lo que falló.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: PLAN_ACTIONS, description: 'Qué cambiar del plan.' },
          product_id: { type: 'number', description: 'Servicio del plan (find_products).' },
          plan: { type: 'object', description: 'set_plan: {price_mode? per_group|per_person, duration_days? (solo si el servicio no tiene duración y es de varios días), duration_nights? (≤ días), departure_mode? fixed|on_demand|both, min_pax?, max_pax?, includes?, excludes?, recommendations?}.' },
          departure_date: { type: 'string', description: 'add/update_departure: fecha YYYY-MM-DD (no pasada).' },
          departure_dates: { type: 'array', items: { type: 'string' }, description: `add_departure: varias fechas YYYY-MM-DD con el mismo cupo (máx ${MAX_DEPARTURES_PER_CALL}), p. ej. todos los sábados.` },
          capacity: { type: 'number', description: 'Cupo del evento (personas, ≥ 1; no menor que lo vendido). Para dejar de vender sin cancelar usa status "closed".' },
          price_override: { type: 'number', description: 'Precio del plan en ese evento (por persona o del paquete según price_mode); null = usa el precio base.' },
          departure_time: { type: 'string', description: 'add/update_departure: hora de salida HH:mm (paquetes por horas); null la quita.' },
          status: { type: 'string', enum: ['open', 'closed', 'cancelled'], description: 'update_departure: estado del evento.' },
          notes: { type: 'string', description: 'Notas del evento.' },
          departure_id: { type: 'number', description: 'Evento a editar o cancelar.' },
          activities: {
            type: 'array',
            items: { type: 'object' },
            description: 'set_itinerary: [{activity_id? (para editar), day_number, title, start_time? HH:mm, description?, provider_id? | supplier_id? | supplier_name?/supplier_contact?, cost?, creates_task?, is_public?}]. Sin activity_id se agrega al final del día.',
          },
          remove_activity_ids: { type: 'array', items: { type: 'number' }, description: 'set_itinerary: actividades a eliminar.' },
          activity_id: { type: 'number', description: 'assign_activity_provider: actividad objetivo.' },
          provider_id: { type: 'number', description: 'assign_activity_provider: prestador interno responsable (null lo quita).' },
          supplier_id: { type: 'number', description: 'assign_activity_provider: proveedor registrado de la tienda.' },
          supplier_name: { type: 'string', description: 'assign_activity_provider: tercero no registrado.' },
          supplier_contact: { type: 'string', description: 'Contacto del tercero.' },
        },
        required: ['action', 'product_id'],
      },
      // Dueño HTTP: `store/service-plans` escribe con store:products:update.
      requiredPermissions: ['store:products:update'],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return previewError('Plan del servicio', 'No hay una tienda activa. Entra a la tienda en el panel para continuar.');
        }
        const resolved = await resolvePlanAction(args);
        if (!resolved.ok) {
          return previewError(
            'Plan del servicio',
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
          );
        }
        return {
          status: resolved.value.warning ? 'warning' : 'ok',
          target: resolved.value.target,
          changes: resolved.value.changes,
          ...(resolved.value.warning ? { message: resolved.value.warning } : {}),
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) {
          return toolError('No hay una tienda activa. Entra a la tienda en el panel para continuar.');
        }
        const resolved = await resolvePlanAction(args);
        if (!resolved.ok) return toolError(resolved.message, resolved.nextStep);
        try {
          const applied: Record<string, any> = await resolved.value.apply();
          const touched = touchedByPlan(applied);
          // Si no quedó nada aplicado no hay qué releer.
          if (!touched) return JSON.stringify(applied);
          return JSON.stringify({
            ...applied,
            ...(await readPlan(Number(args.product_id), touched)),
          });
        } catch (error) {
          return toolError(
            `No se pudo aplicar el cambio al plan: ${toolErrorMessage(error)}`,
            'Revisa con get_service_plan qué quedó guardado antes de proponer el cambio otra vez.',
          );
        }
      },
    },

    // ─── get_service_plan (lectura) ───────────────────────────────────────
    {
      name: 'get_service_plan',
      version: '1',
      domain: 'reservations',
      readOnly: true,
      description:
        'Lee un servicio y su modo Plan. Úsala para «¿qué salidas tiene el tour?» o «¿cuánto cuesta ese paquete?», y antes de manage_service o manage_service_plan. No la uses para ver horarios libres de citas (check_booking_availability) ni para las reservas hechas (list_bookings). Requiere el product_id de un producto de tipo servicio (find_products). Devuelve el tipo de cobro, duración, hora de llegada, modo de reserva y el precio total que se cobra (úsalo en vez de calcularlo), más días, noches, grupo, eventos con cupo y vendidos, e itinerario; las listas largas van por páginas con su total, y con detail=true trae descripciones y contactos de terceros.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'number', description: 'Servicio del plan (find_products).' },
          include_past: { type: 'boolean', description: 'Incluye eventos pasados (por defecto false).' },
          detail: { type: 'boolean', description: 'Incluye descripción, contacto del tercero y demás campos de cada actividad y las notas de cada evento (por defecto false).' },
          ...pageParameters(50),
        },
        required: ['product_id'],
      },
      // Mismo permiso que GET store/service-plans/:productId.
      requiredPermissions: ['store:products:read', 'store:reservations:read'],
      handler: async (args, context) => {
        if (!context.store_id) {
          return toolError('No hay una tienda activa. Entra a la tienda en el panel para continuar.');
        }
        const productId = positiveInt(args.product_id);
        if (!productId) {
          return toolError(`product_id inválido: "${args.product_id ?? ''}".`, 'Usa find_products para obtener el product_id del servicio.');
        }
        const loaded = await loadService(productId);
        if (!loaded.ok) return toolError(loaded.message, loaded.nextStep);
        const product = loaded.value;
        try {
          const { pax_prices: _retiredTiers, ...plan }: any = await servicePlansService.getPlan(productId, args.include_past === true);
          const summary: Record<string, unknown> = {};
          const lists: Record<string, unknown> = {};
          for (const key of ['departures', 'activities'] as const) {
            if (!Array.isArray(plan?.[key])) continue;
            const { rows, page } = pageRows<Record<string, unknown>>(plan[key], args, 50);
            lists[key] =
              args.detail === true
                ? rows
                : rows.map((row) => briefRow(row, key === 'departures' ? DEPARTURE_FIELDS : ACTIVITY_READ_FIELDS));
            summary[key] = page;
          }
          return JSON.stringify({
            servicio: serviceReadModel(product),
            ...plan,
            ...lists,
            summary,
            ...(args.detail === true
              ? {}
              : { con_detalle: 'detail=true trae notas de eventos y descripción, contacto y costo de actividades.' }),
            ...(plan?.is_plan
              ? {}
              : { nota: 'Este servicio no está en modo Plan: actívalo con manage_service_plan set_plan o manage_service con plan.' }),
          });
        } catch (error) {
          return toolError(`No se pudo leer el plan: ${toolErrorMessage(error)}`, 'Verifica el product_id con find_products.');
        }
      },
    },
  ];
}
