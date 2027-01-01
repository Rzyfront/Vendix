import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { ReservationsService } from '../../../domains/store/reservations/reservations.service';
import { AvailabilityService } from '../../../domains/store/reservations/availability.service';
import { CreateBookingDto } from '../../../domains/store/reservations/dto/create-booking.dto';
import { StartBookingDto } from '../../../domains/store/reservations/dto/start-booking.dto';
import { BookingQueryDto } from '../../../domains/store/reservations/dto/booking-query.dto';
import { RescheduleBookingDto } from '../../../domains/store/reservations/dto/reschedule-booking.dto';
import {
  ApproveRescheduleRequestDto,
  RejectRescheduleRequestDto,
} from '../../../domains/store/reservations/dto/decide-reschedule-request.dto';
import { ProvidersService } from '../../../domains/store/reservations/providers/providers.service';
import { ProviderScheduleService } from '../../../domains/store/reservations/providers/provider-schedule.service';
import { BusinessHoursService } from '../../../domains/store/reservations/business-hours/business-hours.service';
import { CreateProviderDto } from '../../../domains/store/reservations/providers/dto/create-provider.dto';
import { providerDisplayName } from '../../../domains/store/reservations/providers/provider-name.util';
import { UpdateProviderDto } from '../../../domains/store/reservations/providers/dto/update-provider.dto';
import { AssignServiceDto } from '../../../domains/store/reservations/providers/dto/assign-service.dto';
import {
  ProviderScheduleItemDto,
  UpsertProviderScheduleDto,
} from '../../../domains/store/reservations/providers/dto/upsert-provider-schedule.dto';
import { CreateProviderExceptionDto } from '../../../domains/store/reservations/providers/dto/create-provider-exception.dto';
import { UpsertBusinessHoursDto } from '../../../domains/store/reservations/business-hours/dto/upsert-business-hours.dto';
import { booking_status_enum, order_channel_enum } from '@prisma/client';
import { readBack } from './read-back';
import { confirmGone } from './read-back-existence';
import { ProductsService } from '../../../domains/store/products/products.service';
import {
  dayLongServiceMinutes,
  isDateOnlyBooking,
} from '../../../domains/store/reservations/service-plans/service-plan-pricing.util';
import { toMinutes } from '../../../common/utils/schedule-window.util';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';

export interface ReservationsToolDeps {
  reservationsService: ReservationsService;
  availabilityService: AvailabilityService;
  providersService: ProvidersService;
  providerScheduleService: ProviderScheduleService;
  businessHoursService: BusinessHoursService;
  /**
   * QUI-1090: lee el `booking_mode` del servicio para no presentar bloqueos
   * ni exigir prestador en reserva libre. Opcional: sin él, las tools se
   * comportan como antes.
   */
  productsService?: Pick<ProductsService, 'findOne'>;
}

/** Nota que Vex repite al usuario cuando el servicio es de reserva libre. */
const FREE_BOOKING_NOTE =
  'Reserva libre: no se valida disponibilidad ni cupo (ninguna reserva bloquea a otra) y la reserva puede quedar sin responsable.';

// Derivados de los enums Prisma generados — nunca copias a mano.
const BOOKING_STATUSES: readonly booking_status_enum[] = Object.values(
  booking_status_enum,
);
const BOOKING_CHANNELS: readonly order_channel_enum[] = Object.values(
  order_channel_enum,
);

/** Transiciones de O-50 con el método dueño en `ReservationsService`. */
const BOOKING_TRANSITIONS = [
  'confirm',
  'start',
  'cancel',
  'complete',
  'no_show',
  'check_in',
] as const;

type BookingTransition = (typeof BOOKING_TRANSITIONS)[number];

/** O-51: reagendar directo o decidir una solicitud pendiente. */
const RESCHEDULE_ACTIONS = ['reschedule', 'approve', 'reject'] as const;

/**
 * O-51: estados que aceptan reprogramación (espejo del gate en
 * `ReservationsService.reschedule`). El preview anticipa el rechazo en vez
 * de prometer un cambio imposible.
 */
const RESCHEDULABLE_BOOKING_STATUSES = ['pending', 'confirmed'] as const;

/** O-52: configuración de proveedores y calendario maestro. */
const PROVIDER_ACTIONS = [
  'create',
  'update',
  'assign_service',
  'remove_service',
  'set_schedule',
  'add_exception',
  'remove_exception',
  'set_business_hours',
] as const;

/** O-52: nombre legible del día para previews con sujeto humano. */
const DAY_NAMES = [
  'domingo',
  'lunes',
  'martes',
  'miércoles',
  'jueves',
  'viernes',
  'sábado',
] as const;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Máximo de slots que se serializan antes de truncar. */
const MAX_SLOTS = 30;

/**
 * Horario 24 h y turnos nocturnos con el mismo criterio del HTTP
 * (`BusinessHoursDayDto`, `ProviderScheduleService`, S21): fin <= inicio =
 * el bloque termina al día siguiente; `00:00`–`00:00` = abierto 24 horas.
 * La tool acepta además dos atajos para el modelo, `all_day: true` y un fin
 * `24:00`, que se traducen a ese par antes de validar con el DTO.
 */
function normalizeClockRow(
  raw: unknown,
  startKey = 'start_time',
  endKey = 'end_time',
): Record<string, any> {
  if (!raw || typeof raw !== 'object') return {};
  const { all_day, ...rest } = raw as Record<string, any>;
  const out: Record<string, any> = { ...rest };
  if (all_day === true) {
    out[startKey] = '00:00';
    out[endKey] = '00:00';
  } else if (out[endKey] === '24:00') {
    out[endKey] = '00:00';
  }
  return out;
}

/** Fin == inicio solo vale como 24 h (`00:00`–`00:00`), igual que el servicio. */
function isZeroLengthBlock(start?: string | null, end?: string | null): boolean {
  return !!start && start === end && start !== '00:00';
}

/** "22:00–06:00 (termina al día siguiente)" / "24 horas" para el preview. */
function clockRangeLabel(start?: string | null, end?: string | null): string {
  if (start === '00:00' && end === '00:00') return '24 horas';
  const overnight = !!start && !!end && end !== '00:00' && end <= start;
  return `${start}–${end === '00:00' ? '24:00' : end}${overnight ? ' (termina al día siguiente)' : ''}`;
}

const ZERO_LENGTH_HINT =
  'la apertura y el cierre son la misma hora; usa all_day: true (o 00:00 a 00:00) para atender las 24 horas';

/** Fila del calendario maestro → payload de `BusinessHoursDayDto` (con turnos partidos). */
function businessHoursRow(raw: unknown): Record<string, unknown> {
  const row = normalizeClockRow(raw);
  const blocks = Array.isArray(row.blocks)
    ? row.blocks.map((block: unknown) => {
        const b = normalizeClockRow(block);
        return {
          ...(b.start_time ? { start_time: String(b.start_time) } : {}),
          ...(b.end_time ? { end_time: String(b.end_time) } : {}),
        };
      })
    : undefined;
  // Con turnos partidos el inicio/fin del día salen del primer y último bloque.
  const start = row.start_time ?? blocks?.[0]?.start_time;
  const end = row.end_time ?? blocks?.[blocks.length - 1]?.end_time;
  return {
    ...(row.day_of_week !== undefined && {
      day_of_week: Number(row.day_of_week),
    }),
    ...(start ? { start_time: String(start) } : {}),
    ...(end ? { end_time: String(end) } : {}),
    ...(row.is_active !== undefined ? { is_active: row.is_active === true } : {}),
    ...(blocks ? { blocks } : {}),
  };
}

/** Bloques efectivos de un día del calendario maestro (los `blocks` ganan). */
function businessDayBlocks(item: {
  start_time: string;
  end_time: string;
  blocks?: Array<{ start_time: string; end_time: string }>;
}): Array<{ start_time: string; end_time: string }> {
  return item.blocks?.length
    ? item.blocks
    : [{ start_time: item.start_time, end_time: item.end_time }];
}

/** Excepción de un prestador → payload de `CreateProviderExceptionDto`. */
function exceptionPayload(raw: unknown): Record<string, unknown> {
  const row = normalizeClockRow(raw, 'custom_start_time', 'custom_end_time');
  const customHours = !!(row.custom_start_time || row.custom_end_time);
  return {
    ...(row.date ? { date: String(row.date) } : {}),
    // Horario especial sin is_unavailable explícito = el día SÍ se atiende con ese horario.
    ...(row.is_unavailable !== undefined
      ? { is_unavailable: row.is_unavailable === true }
      : customHours
        ? { is_unavailable: false }
        : {}),
    ...(row.custom_start_time ? { custom_start_time: String(row.custom_start_time) } : {}),
    ...(row.custom_end_time ? { custom_end_time: String(row.custom_end_time) } : {}),
    ...(row.reason ? { reason: String(row.reason) } : {}),
  };
}

/** Rechazo legible de un horario especial inválido; null si está bien. */
function exceptionHoursError(dto: {
  custom_start_time?: string;
  custom_end_time?: string;
}): string | null {
  const { custom_start_time: start, custom_end_time: end } = dto;
  if (!start && !end) return null;
  if (!start || !end) {
    return 'El horario especial necesita custom_start_time y custom_end_time (o all_day: true).';
  }
  if (!HH_MM.test(start) || !HH_MM.test(end)) {
    return `El horario especial debe venir en HH:mm de 24 h. Recibido: ${start}–${end}.`;
  }
  if (isZeroLengthBlock(start, end)) return `Horario especial: ${ZERO_LENGTH_HINT}.`;
  return null;
}

function clamp(value: any, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(Math.floor(parsed), max);
}

function validateEnum<const T extends string>(
  value: any,
  allowed: readonly T[],
  field: string,
): T | undefined | { error: string } {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = String(value);
  const match = allowed.find((option) => option === parsed);
  if (match === undefined) {
    return {
      error: `${field} "${parsed}" no existe. Valores válidos: ${allowed.join(', ')}.`,
    };
  }
  return match;
}

function isError(value: any): value is { error: string } {
  return !!value && typeof value === 'object' && 'error' in value;
}

/**
 * Valida un DTO como el `ValidationPipe` global del HTTP (`whitelist` +
 * `forbidNonWhitelisted`). Mismo helper que `writes.tools.ts`.
 */
/** QUI-1167: `CreateBookingDto.product_id` is optional (station-only bookings); the agent always books a service. */
type ServiceBookingDto = CreateBookingDto & { product_id: number };
const SERVICE_REQUIRED_MESSAGE = 'product_id must be an integer number';
function withServiceProduct(dto: CreateBookingDto): ServiceBookingDto | null {
  return typeof dto.product_id === 'number' && Number.isInteger(dto.product_id) ? (dto as ServiceBookingDto) : null;
}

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
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

function bookingCustomerName(booking: any): string {
  const customer = booking?.customer;
  if (customer) {
    const full = [customer.first_name, customer.last_name]
      .filter(Boolean)
      .join(' ');
    if (full.trim()) return full.trim();
    if (customer.email) return customer.email;
    if (customer.phone) return customer.phone;
  }
  return 'Venta anónima (sin cliente)';
}

/** "Corte de cabello — Marcela Ríos — 2026-09-12 10:00": sujeto humano. */
function bookingSubject(booking: any): string {
  const service = booking?.product?.name ?? `servicio #${booking?.product_id}`;
  return `${service} — ${bookingCustomerName(booking)} — ${booking?.date ?? '?'} ${booking?.start_time ?? ''}`.trim();
}

/** Fila compacta para listados. */
function compactBooking(booking: any) {
  return {
    booking_id: booking.id,
    numero: booking.booking_number ?? null,
    cliente: bookingCustomerName(booking),
    customer_id: booking.customer_id ?? null,
    servicio: booking.product?.name ?? null,
    product_id: booking.product_id ?? null,
    fecha: booking.date ?? null,
    inicio: booking.start_time ?? null,
    fin: booking.end_time ?? null,
    estado: booking.status,
    proveedor: providerDisplayName(booking.provider) || null,
  };
}

/** QUI-1090 (B7): mensajes de `ReservationsService.assignProviderOnStart`. */
const START_PROVIDER_NOT_FREE =
  'El prestador de esta reserva se cambia reagendándola: solo las reservas libres lo asignan al iniciar.';
const START_PROVIDER_NOT_OFFERED =
  'El proveedor especificado no ofrece este servicio o no esta activo';

/** QUI-1090 (B7): `provider_id` opcional de start, validado como `StartBookingDto`. */
function parseStartProvider(
  args: Record<string, any>,
  action: string,
): { ok: true; providerId?: number } | { ok: false; message: string } {
  if (args.provider_id === undefined || args.provider_id === null) return { ok: true };
  if (action !== 'start') {
    return { ok: false, message: 'provider_id solo aplica a start (asignar el responsable al iniciar).' };
  }
  const validated = toValidatedDto(StartBookingDto, { provider_id: args.provider_id });
  if (!validated.ok) return { ok: false, message: validated.message };
  return { ok: true, providerId: validated.dto.provider_id };
}

export function createReservationsTools(
  deps: ReservationsToolDeps,
): RegisteredTool[] {
  const {
    reservationsService,
    availabilityService,
    providersService,
    providerScheduleService,
    businessHoursService,
    productsService,
  } = deps;

  /** La reserva como quedó guardada, para responder con hechos. */
  const readSavedBooking = (id: number) =>
    readBack(() => reservationsService.findOne(id), compactBooking, 'get_booking');

  const readSavedRequest = (storeId: number, requestId: number) =>
    readBack(
      () => reservationsService.getRescheduleRequestForAgent(storeId, requestId),
      (saved) => ({
        request_id: saved.id,
        estado: saved.status,
        motivo: saved.decision_reason ?? null,
        booking_id: saved.booking_id,
        fecha: saved.booking?.date ?? null,
        inicio: saved.booking?.start_time ?? null,
        fin: saved.booking?.end_time ?? null,
        estado_reserva: saved.booking?.status ?? null,
      }),
      'get_booking',
    );

  /** El prestador como quedó guardado; `project` elige lo que cambió la acción. */
  const readSavedProvider = <R>(id: number, project: (saved: any) => R) =>
    readBack(
      () => providersService.findOne(id),
      project,
      'Reservas en el panel',
    );

  const savedServices = (saved: any, productId: number) => ({
    provider_id: saved.id,
    product_id: productId,
    ofrece_el_servicio: (saved.services ?? []).some(
      (row: any) => row.product_id === productId,
    ),
    total_servicios: (saved.services ?? []).length,
  });

  /** A code tells Vex "nothing was applied": only when the service refused (4xx). */
  const refusedCode = (error: unknown): { error_code?: string } => {
    const { error_code } = toolFailure(error, 'reservations');
    return error_code ? { error_code } : {};
  };

  /**
   * A booking can also refuse after saving part of the change, so the code
   * needs a second proof: read again, the booking is as it was before.
   */
  async function refusalCode(
    error: unknown,
    bookingId: number,
    before: any,
  ): Promise<{ error_code?: string }> {
    const refused = refusedCode(error);
    // Without `before` the service was never asked to change anything.
    if (!refused.error_code || !before) return refused;
    const footprint = (b: any) =>
      JSON.stringify([b.status, b.provider_id, b.date, b.start_time, b.end_time]);
    const after = await reservationsService.findOne(bookingId).catch(() => null);
    return after && footprint(after) === footprint(before) ? refused : {};
  }

  /** true si el servicio es de reserva libre; ante cualquier duda, false (comportamiento previo). */
  async function isFreeBookingService(productId: number): Promise<boolean> {
    if (!productsService) return false;
    try {
      const product: any = await productsService.findOne(productId);
      return product?.booking_mode === 'free_booking';
    } catch {
      return false;
    }
  }

  /**
   * QUI-1090 (B6): horario efectivo de una reserva, con la misma regla que
   * `ReservationsService.applyTimelessStart` (`isDateOnlyBooking`). Sin
   * `start_time`, un servicio de días en reserva libre y sin estación empieza a su hora de llegada (00:00 si no tiene) y termina
   * según su duración; uno de horas exige la hora (mismo mensaje del servicio).
   * El DTO no se toca: el servicio completa la hora al crear.
   */
  async function resolveBookingTiming(dto: ServiceBookingDto): Promise<
    | { ok: true; timeless: boolean; start: string; end: string; arrival: string | null }
    | { ok: false; message: string }
  > {
    if (dto.start_time) {
      return { ok: true, timeless: false, start: dto.start_time, end: dto.end_time, arrival: null };
    }
    let product: any = null;
    if (productsService) {
      try {
        product = await productsService.findOne(dto.product_id);
      } catch (error: any) {
        return { ok: false, message: `No se pudo leer el servicio: ${toolErrorMessage(error)}` };
      }
    }
    // P2-2: misma regla única que el servicio (`isDateOnlyBooking`): solo un
    // servicio de días en reserva libre y sin estación se reserva sin hora.
    if (!isDateOnlyBooking(product)) {
      return { ok: false, message: 'Elige la hora de inicio: este servicio se reserva por franja horaria.' };
    }
    const durationMinutes = dayLongServiceMinutes(product) as number;
    const arrival: string | null = product?.service_arrival_time ?? null;
    const start = arrival ?? '00:00';
    const endMin = (toMinutes(start) + durationMinutes) % 1440;
    const end =
      dto.end_time ||
      `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
    return { ok: true, timeless: true, start, end, arrival };
  }

  const noStore = (what: string) =>
    JSON.stringify({
      error: `No hay una tienda activa, así que no puedo ver ${what}.`,
      next_step: 'Entra a la tienda en el panel para continuar.',
    });

  const invalidBookingId = (raw: any) =>
    JSON.stringify({
      error: `booking_id inválido: "${raw}". Usa list_bookings para obtener uno válido.`,
      next_step: 'Lista las reservas con list_bookings y usa su booking_id.',
    });

  return [
    // ─── O-46 list_bookings ────────────────────────────────────────────
    {
      name: 'list_bookings',
      version: '1',
      domain: 'reservations',
      readOnly: true,
      description:
        'Lista las reservas o citas de la tienda, por páginas. Úsala para «¿qué citas hay mañana?» o «muéstrame las reservas pendientes». No la uses para el detalle de una sola (get_booking) ni para ver horarios libres (check_booking_availability). No tiene requisitos. Devuelve por reserva número, cliente, servicio, fecha, horas, estado y quién atiende, con el total y si hay más páginas; filtra por estado, cliente, servicio, canal, fechas o texto. Para el detalle de una llama después a get_booking con su booking_id.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: BOOKING_STATUSES,
            description: 'Filtra por estado de la reserva.',
          },
          customer_id: {
            type: 'number',
            description:
              'Reservas de un cliente concreto. Obtén el id con find_customer.',
          },
          product_id: {
            type: 'number',
            description: 'Reservas de un servicio concreto.',
          },
          channel: {
            type: 'string',
            enum: BOOKING_CHANNELS,
            description: 'Filtra por canal de origen.',
          },
          date_from: {
            type: 'string',
            description: 'Inicio del rango YYYY-MM-DD. Opcional.',
          },
          date_to: {
            type: 'string',
            description: 'Fin del rango YYYY-MM-DD. Opcional.',
          },
          search: {
            type: 'string',
            description:
              'Texto libre contra número de reserva y notas.',
          },
          page: {
            type: 'number',
            description: 'Página, empezando en 1. Por defecto 1.',
          },
          limit: {
            type: 'number',
            description: 'Filas por página. Por defecto 10, máximo 50.',
          },
        },
      },
      requiredPermissions: ['store:reservations:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el listado de reservas');

        const status = validateEnum(args.status, BOOKING_STATUSES, 'status');
        if (isError(status)) return JSON.stringify(status);

        const channel = validateEnum(args.channel, BOOKING_CHANNELS, 'channel');
        if (isError(channel)) return JSON.stringify(channel);

        const from = args.date_from ? String(args.date_from) : undefined;
        const to = args.date_to ? String(args.date_to) : undefined;
        if ((from && !ISO_DATE.test(from)) || (to && !ISO_DATE.test(to))) {
          return JSON.stringify({
            error: `Las fechas deben venir en formato YYYY-MM-DD. Recibido: date_from="${from ?? ''}", date_to="${to ?? ''}".`,
            next_step: 'Vuelve a llamar list_bookings con las fechas como 2026-05-30.',
          });
        }
        if (from && to && from > to) {
          return JSON.stringify({
            error: `El rango está invertido: date_from (${from}) es posterior a date_to (${to}).`,
          });
        }

        const page = clamp(args.page, 1, 1000);
        const limit = clamp(args.limit, 10, 50);

        try {
          const query: BookingQueryDto = {
            page,
            limit,
            ...(args.search ? { search: String(args.search) } : {}),
            ...(status ? { status } : {}),
            ...(args.customer_id
              ? { customer_id: Number(args.customer_id) }
              : {}),
            ...(args.product_id ? { product_id: Number(args.product_id) } : {}),
            ...(channel ? { channel } : {}),
            ...(from ? { date_from: from } : {}),
            ...(to ? { date_to: to } : {}),
          };
          const result = await reservationsService.findAll(query);
          const data = (result.data ?? []).map(compactBooking);
          const { total, totalPages } = result.pagination;

          return JSON.stringify({
            paginacion: {
              total_reservas: total,
              pagina: page,
              por_pagina: limit,
              total_paginas: totalPages,
              hay_mas: page < totalPages,
            },
            mostrando: data.length,
            ...(page < totalPages && {
              nota: `Se muestran ${data.length} de ${total} reservas. Pide la página ${page + 1} si necesitas más, pero resume en vez de enumerar todo.`,
            }),
            data,
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudieron listar las reservas: ${toolErrorMessage(error)}`,
            next_step: 'Prueba list_bookings con menos filtros o revisa el módulo de Reservas en el panel.',
          });
        }
      },
    },

    // ─── O-47 get_booking ─────────────────────────────────────────────
    {
      name: 'get_booking',
      version: '1',
      domain: 'reservations',
      readOnly: true,
      description:
        'Muestra el detalle de una sola reserva. Úsala para «¿a qué hora es esa cita?» o «¿de quién es la reserva?», y antes de proponer cualquier cambio sobre ella. No la uses para buscar por fecha o cliente (list_bookings) ni para el correo del cliente (find_customer). Requiere el booking_id: si solo tienes fecha o cliente, lista antes con list_bookings. Devuelve estado, canal, fecha y horas, notas, cliente con teléfono, servicio y variante, quién atiende y la orden vinculada.',
      parameters: {
        type: 'object',
        properties: {
          booking_id: {
            type: 'number',
            description:
              'Identificador interno de la reserva, tal como lo devuelve list_bookings.',
          },
        },
        required: ['booking_id'],
      },
      requiredPermissions: ['store:reservations:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('el detalle de una reserva');

        const bookingId = Number(args.booking_id);
        if (!Number.isFinite(bookingId) || bookingId < 1) {
          return invalidBookingId(args.booking_id);
        }

        try {
          const booking: any = await reservationsService.findOne(bookingId);
          return JSON.stringify({
            reserva: {
              booking_id: booking.id,
              numero: booking.booking_number ?? null,
              estado: booking.status,
              canal: booking.channel ?? null,
              fecha: booking.date ?? null,
              inicio: booking.start_time ?? null,
              fin: booking.end_time ?? null,
              notas: booking.notes ?? null,
              creada: booking.created_at ?? null,
            },
            cliente: {
              customer_id: booking.customer_id ?? null,
              nombre: bookingCustomerName(booking),
              telefono: booking.customer?.phone ?? null,
            },
            servicio: {
              product_id: booking.product_id ?? null,
              nombre: booking.product?.name ?? null,
              duracion_minutos:
                booking.product?.service_duration_minutes ?? null,
              variante: booking.product_variants?.name ?? null,
              variant_sku: booking.product_variants?.sku ?? null,
            },
            proveedor: booking.provider
              ? {
                  provider_id: booking.provider.id,
                  nombre: providerDisplayName(booking.provider) || null,
                }
              : null,
            orden_vinculada: booking.order
              ? {
                  order_id: booking.order.id,
                  numero: booking.order.order_number,
                }
              : null,
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se encontró la reserva ${bookingId} en esta tienda: ${toolErrorMessage(error)}`,
            next_step: 'Lista las reservas con list_bookings para obtener un booking_id válido.',
          });
        }
      },
    },

    // ─── O-48 check_booking_availability ────────────────────────────────
    {
      name: 'check_booking_availability',
      version: '1',
      domain: 'reservations',
      readOnly: true,
      description:
        'Consulta los horarios libres de un servicio. Úsala para «¿hay cupo el viernes a las 3?» o «¿qué horarios libres hay esta semana?». No la uses para ver las citas ya agendadas (list_bookings) ni para productos en bodega (get_stock_levels). Requiere product_id y date_from; para revisar un horario concreto pasa start_time y end_time juntos. Es el paso obligatorio antes de manage_bookings: nunca propongas una reserva sin confirmar que el horario está libre. Devuelve si ese horario está libre (con alternativas si no) o la lista de horarios libres con su total; usa la duración de la variante si pasas product_variant_id.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'Servicio a consultar (producto con reserva).',
          },
          date_from: {
            type: 'string',
            description:
              'Fecha YYYY-MM-DD a consultar, o inicio del rango. Obligatoria.',
          },
          date_to: {
            type: 'string',
            description:
              'Fin del rango YYYY-MM-DD. Por defecto el mismo date_from.',
          },
          start_time: {
            type: 'string',
            description:
              'Hora HH:mm para verificar un slot concreto. Exige end_time.',
          },
          end_time: {
            type: 'string',
            description:
              'Hora HH:mm de fin del slot concreto. Exige start_time.',
          },
          provider_id: {
            type: 'number',
            description: 'Limita la consulta a un proveedor concreto. Opcional.',
          },
          product_variant_id: {
            type: 'number',
            description:
              'Variante del servicio (usa su duración/buffer efectivas). Opcional.',
          },
        },
        required: ['product_id', 'date_from'],
      },
      requiredPermissions: ['store:reservations:read'],
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la disponibilidad de reservas');

        const productId = Number(args.product_id);
        if (!Number.isFinite(productId) || productId < 1) {
          return JSON.stringify({
            error: `product_id inválido: "${args.product_id}".`,
            next_step: 'Busca el servicio con find_products y pasa su product_id.',
          });
        }
        const from = String(args.date_from ?? '');
        const to = String(args.date_to ?? from);
        if (!ISO_DATE.test(from) || !ISO_DATE.test(to)) {
          return JSON.stringify({
            error: `Las fechas deben venir en formato YYYY-MM-DD. Recibido: date_from="${from}", date_to="${to}".`,
          });
        }
        if (from > to) {
          return JSON.stringify({
            error: `El rango está invertido: date_from (${from}) es posterior a date_to (${to}).`,
          });
        }
        const start = args.start_time ? String(args.start_time) : undefined;
        const end = args.end_time ? String(args.end_time) : undefined;
        if ((start && !end) || (!start && end)) {
          return JSON.stringify({
            error:
              'start_time y end_time vienen en pareja: para verificar un slot concreto pasa ambas horas HH:mm.',
            next_step: 'Pasa start_time y end_time, u omite ambas para listar slots libres.',
          });
        }
        if ((start && !HH_MM.test(start)) || (end && !HH_MM.test(end))) {
          return JSON.stringify({
            error: `Las horas deben venir en formato HH:mm de 24h. Recibido: start_time="${start ?? ''}", end_time="${end ?? ''}".`,
            next_step: 'Vuelve a llamar check_booking_availability con horas como 14:30.',
          });
        }
        const providerId =
          args.provider_id !== undefined && args.provider_id !== null
            ? Number(args.provider_id)
            : undefined;
        const variantId =
          args.product_variant_id !== undefined &&
          args.product_variant_id !== null
            ? Number(args.product_variant_id)
            : undefined;

        try {
          const freeBooking = await isFreeBookingService(productId);
          if (start && end) {
            const free = await availabilityService.isSlotAvailable(
              productId,
              from,
              start,
              end,
              providerId,
            );
            if (free) {
              return JSON.stringify({
                disponible: true,
                slot: { fecha: from, inicio: start, fin: end },
                ...(freeBooking
                  ? { modo_reserva: 'free_booking', nota: FREE_BOOKING_NOTE }
                  : {}),
                next_step:
                  'El slot está libre: puedes proponer la reserva con manage_bookings.',
              });
            }
            const alternatives = await availabilityService.getAvailableSlots(
              productId,
              from,
              from,
              {
                ...(providerId !== undefined ? { provider_id: providerId } : {}),
                ...(variantId !== undefined ? { product_variant_id: variantId } : {}),
              },
            );
            return JSON.stringify({
              disponible: false,
              slot: { fecha: from, inicio: start, fin: end },
              alternativas: alternatives.slice(0, 8).map((slot) => ({
                fecha: slot.date,
                inicio: slot.start_time,
                fin: slot.end_time,
                proveedores_disponibles: slot.total_available,
              })),
              next_step:
                'Ese horario está ocupado: ofrece al usuario una de las alternativas.',
            });
          }

          // Reserva libre: la rejilla es la del horario de la tienda; filtrar
          // por prestador la vaciaría y el conteo por slot no es un límite.
          const slots = await availabilityService.getAvailableSlots(
            productId,
            from,
            to,
            {
              ...(providerId !== undefined && !freeBooking
                ? { provider_id: providerId }
                : {}),
              ...(variantId !== undefined ? { product_variant_id: variantId } : {}),
            },
          );
          const page = slots.slice(0, MAX_SLOTS);
          return JSON.stringify({
            rango: { desde: from, hasta: to },
            slots_libres: slots.length,
            mostrando: page.length,
            ...(slots.length > page.length && {
              nota: `Se muestran ${page.length} de ${slots.length} slots: acota el rango de fechas en vez de pedirlos todos.`,
            }),
            ...(freeBooking
              ? {
                  modo_reserva: 'free_booking',
                  reserva_libre: `${FREE_BOOKING_NOTE}${providerId !== undefined ? ' El filtro por prestador no aplica en reserva libre.' : ''}`,
                }
              : {}),
            slots: page.map((slot) => ({
              fecha: slot.date,
              inicio: slot.start_time,
              fin: slot.end_time,
              ...(freeBooking
                ? {}
                : { proveedores_disponibles: slot.total_available }),
            })),
            next_step:
              slots.length > 0
                ? 'Elige un slot con el usuario y crea la reserva con manage_bookings.'
                : 'No hay slots libres en el rango: prueba otras fechas.',
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo consultar la disponibilidad: ${toolErrorMessage(error)}`,
            next_step: 'Confirma que el producto sea un servicio con reserva usando find_products.',
          });
        }
      },
    },

    // ─── O-49 manage_bookings ─────────────────────────────────────────
    {
      name: 'manage_bookings',
      version: '1',
      domain: 'reservations',
      description:
        'Crea una reserva o cita. Úsala para «agéndale un corte a Ana el viernes» o «aparta ese horario». No la uses para mover una cita (reschedule_booking) ni para confirmarla o cancelarla (transition_booking). Requiere una fecha de hoy en adelante y que verifiques el horario con check_booking_availability primero, sin saltarlo; los planes en grupo no admiten orden vinculada. En servicios de reserva libre no hay cupo que validar y la reserva puede quedar sin responsable. Un servicio de uno o más días se reserva por fecha, sin horas: empieza a la hora de llegada del servicio (o a las 00:00) y el fin sale de la duración; un servicio de horas exige la hora. Devuelve la reserva creada con número, estado, fecha y horas; si el horario se ocupó antes de aplicar, la rechaza y ofrece alternativas en vez de sobre-reservar.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create'],
            description: 'Acción a ejecutar. Hoy solo create.',
          },
          product_id: {
            type: 'number',
            description: 'Servicio a reservar.',
          },
          date: {
            type: 'string',
            description: 'Fecha YYYY-MM-DD de la reserva. No puede ser anterior a hoy.',
          },
          start_time: {
            type: 'string',
            description:
              'Hora de inicio HH:mm (24h). Obligatoria salvo en servicios de uno o más días: omítela y se usa la hora de llegada del servicio.',
          },
          end_time: {
            type: 'string',
            description:
              'Hora de fin HH:mm (24h). Obligatoria con start_time; sin start_time se calcula con la duración del servicio.',
          },
          customer_id: {
            type: 'number',
            description:
              'Cliente dueño de la reserva (find_customer). Sin cliente queda como venta anónima.',
          },
          provider_id: {
            type: 'number',
            description:
              'Proveedor que atiende (sale de list_booking_providers). Opcional: en reserva libre puede quedar sin responsable.',
          },
          product_variant_id: {
            type: 'number',
            description: 'Variante del servicio. Opcional.',
          },
          notes: { type: 'string', description: 'Notas. Opcional.' },
          channel: {
            type: 'string',
            enum: BOOKING_CHANNELS,
            description: 'Canal de origen. Opcional.',
          },
          table_id: {
            type: 'number',
            description: 'Mesa a marcar como reservada. Opcional.',
          },
          order_id: {
            type: 'number',
            description: 'Orden vinculada. Opcional.',
          },
          service_location_type: {
            type: 'string',
            enum: ['home', 'shop'],
            description: 'Dónde se presta el servicio. Opcional.',
          },
          service_address_id: {
            type: 'number',
            description:
              'Dirección del cliente cuando service_location_type es home.',
          },
        },
        required: ['action', 'product_id', 'date'],
      },
      requiredPermissions: ['store:reservations:create'],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Nueva reserva',
            changes: [],
            message: 'No hay una tienda activa. Entra a la tienda en el panel para continuar.',
          };
        }
        if (String(args.action ?? '') !== 'create') {
          return {
            status: 'error',
            target: 'Nueva reserva',
            changes: [],
            message:
              'manage_bookings hoy solo crea (action=create). Reprogramar llega en reschedule_booking (P1).',
          };
        }
        const validated = toValidatedDto(CreateBookingDto, {
          ...(args.product_id !== undefined && {
            product_id: Number(args.product_id),
          }),
          ...(args.date ? { date: String(args.date) } : {}),
          ...(args.start_time ? { start_time: String(args.start_time) } : {}),
          ...(args.end_time ? { end_time: String(args.end_time) } : {}),
          ...(args.customer_id !== undefined && args.customer_id !== null && {
            customer_id: Number(args.customer_id),
          }),
          ...(args.provider_id !== undefined && args.provider_id !== null && {
            provider_id: Number(args.provider_id),
          }),
          ...(args.product_variant_id !== undefined &&
            args.product_variant_id !== null && {
              product_variant_id: Number(args.product_variant_id),
            }),
          ...(args.notes ? { notes: String(args.notes) } : {}),
          ...(args.channel ? { channel: String(args.channel) } : {}),
          ...(args.table_id !== undefined && args.table_id !== null && {
            table_id: Number(args.table_id),
          }),
          ...(args.order_id !== undefined && args.order_id !== null && {
            order_id: Number(args.order_id),
          }),
          ...(args.service_location_type
            ? { service_location_type: String(args.service_location_type) }
            : {}),
          ...(args.service_address_id !== undefined &&
            args.service_address_id !== null && {
              service_address_id: Number(args.service_address_id),
            }),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Nueva reserva',
            changes: [],
            message: validated.message,
          };
        }
        // QUI-1167: the DTO allows a station-only booking; the agent always books a service.
        const dto = withServiceProduct(validated.dto);
        if (!dto) {
          return { status: 'error', target: 'Nueva reserva', changes: [], message: SERVICE_REQUIRED_MESSAGE };
        }
        const date = String(dto.date).slice(0, 10);
        try {
          await reservationsService.assertNotBeforeStoreToday(context.store_id, date);
        } catch (error: any) {
          return {
            status: 'error',
            target: `Nueva reserva ${date}`,
            changes: [],
            message: toolErrorMessage(error),
          };
        }
        const timing = await resolveBookingTiming(dto);
        if (!timing.ok) {
          return {
            status: 'error',
            target: `Nueva reserva ${date}`,
            changes: [],
            message: timing.message,
          };
        }
        const { start, end } = timing;
        const target = timing.timeless
          ? `Nueva reserva ${date} (sin hora)`
          : `Nueva reserva ${date} ${start}–${end}`;
        let free: boolean;
        try {
          free = await availabilityService.isSlotAvailable(
            dto.product_id,
            date,
            start,
            end,
            dto.provider_id,
          );
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Nueva reserva',
            changes: [],
            message: `No se pudo verificar la disponibilidad: ${toolErrorMessage(error)}`,
          };
        }
        if (!free) {
          const alternatives = await availabilityService
            .getAvailableSlots(dto.product_id, date, date, {
              ...(dto.provider_id !== undefined
                ? { provider_id: dto.provider_id }
                : {}),
              ...(dto.product_variant_id !== undefined
                ? { product_variant_id: dto.product_variant_id }
                : {}),
            })
            .catch(() => []);
          const options = alternatives
            .slice(0, 5)
            .map((slot) => `${slot.start_time}–${slot.end_time}`)
            .join(', ');
          return {
            status: 'error',
            target,
            changes: [],
            message:
              `Ese horario ya está ocupado${options ? `; libres ese día: ${options}` : ''}. ` +
              'Elige otro slot (check_booking_availability) y vuelve a proponer.',
          };
        }
        return {
          status: 'ok',
          target,
          changes: [
            {
              field: 'horario',
              label: 'Horario',
              from: null,
              to: timing.timeless
                ? `${date} sin hora: ${timing.arrival ? `llegada ${timing.arrival}` : 'días completos desde las 00:00'}`
                : `${date} ${start}–${end}`,
            },
            {
              field: 'servicio',
              label: 'Servicio',
              from: null,
              to: `Servicio #${dto.product_id}${dto.product_variant_id ? `, variante #${dto.product_variant_id}` : ''}`,
            },
            {
              field: 'cliente',
              label: 'Cliente',
              from: null,
              to: dto.customer_id
                ? `Cliente #${dto.customer_id}`
                : 'Venta anónima (sin cliente)',
            },
            ...(dto.provider_id
              ? [
                  {
                    field: 'proveedor',
                    label: 'Proveedor',
                    from: null,
                    to: `Proveedor #${dto.provider_id}`,
                  },
                ]
              : (await isFreeBookingService(dto.product_id))
                ? [
                    {
                      field: 'proveedor',
                      label: 'Responsable',
                      from: null,
                      to: 'Sin asignar (reserva libre)',
                    },
                  ]
                : []),
          ],
          domain: 'reservations',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la creación de reservas');
        if (String(args.action ?? '') !== 'create') {
          return JSON.stringify({
            error: 'manage_bookings hoy solo crea (action=create).',
            error_code: 'INVALID_ARGS',
            next_step: 'Usa action=create; para mover una cita existente usa reschedule_booking.',
          });
        }
        const validated = toValidatedDto(CreateBookingDto, {
          ...(args.product_id !== undefined && {
            product_id: Number(args.product_id),
          }),
          ...(args.date ? { date: String(args.date) } : {}),
          ...(args.start_time ? { start_time: String(args.start_time) } : {}),
          ...(args.end_time ? { end_time: String(args.end_time) } : {}),
          ...(args.customer_id !== undefined && args.customer_id !== null && {
            customer_id: Number(args.customer_id),
          }),
          ...(args.provider_id !== undefined && args.provider_id !== null && {
            provider_id: Number(args.provider_id),
          }),
          ...(args.product_variant_id !== undefined &&
            args.product_variant_id !== null && {
              product_variant_id: Number(args.product_variant_id),
            }),
          ...(args.notes ? { notes: String(args.notes) } : {}),
          ...(args.channel ? { channel: String(args.channel) } : {}),
          ...(args.table_id !== undefined && args.table_id !== null && {
            table_id: Number(args.table_id),
          }),
          ...(args.order_id !== undefined && args.order_id !== null && {
            order_id: Number(args.order_id),
          }),
          ...(args.service_location_type
            ? { service_location_type: String(args.service_location_type) }
            : {}),
          ...(args.service_address_id !== undefined &&
            args.service_address_id !== null && {
              service_address_id: Number(args.service_address_id),
            }),
        });
        if (!validated.ok) {
          return JSON.stringify({
            error: validated.message,
            error_code: 'INVALID_ARGS',
            next_step: 'Corrige los campos indicados y vuelve a proponer la reserva.',
          });
        }
        const dto = withServiceProduct(validated.dto);
        if (!dto) {
          return JSON.stringify({
            error: SERVICE_REQUIRED_MESSAGE,
            error_code: 'INVALID_ARGS',
            next_step: 'Corrige los campos indicados y vuelve a proponer la reserva.',
          });
        }
        const date = String(dto.date).slice(0, 10);
        const timing = await resolveBookingTiming(dto);
        if (!timing.ok) {
          return JSON.stringify({
            error: timing.message,
            error_code: 'INVALID_ARGS',
            next_step:
              'Pasa start_time y end_time (HH:mm): solo los servicios de uno o más días se reservan sin hora.',
          });
        }
        const { start, end } = timing;
        try {
          const free = await availabilityService.isSlotAvailable(
            dto.product_id,
            date,
            start,
            end,
            dto.provider_id,
          );
          if (!free) {
            const alternatives = await availabilityService
              .getAvailableSlots(dto.product_id, date, date, {
                ...(dto.provider_id !== undefined
                  ? { provider_id: dto.provider_id }
                  : {}),
                ...(dto.product_variant_id !== undefined
                  ? { product_variant_id: dto.product_variant_id }
                  : {}),
              })
              .catch(() => []);
            return JSON.stringify({
              error: `El slot ${date} ${start}–${end} se ocupó antes de aplicar.`,
              error_code: 'INVALID_ARGS',
              alternativas: alternatives.slice(0, 8).map((slot) => ({
                fecha: slot.date,
                inicio: slot.start_time,
                fin: slot.end_time,
                proveedores_disponibles: slot.total_available,
              })),
              next_step:
                'Elige una alternativa con check_booking_availability y vuelve a proponer.',
            });
          }
          const created: any = await reservationsService.create(dto);
          return JSON.stringify({
            reserva_creada: {
              booking_id: created.id,
              numero: created.booking_number ?? null,
              estado: created.status,
              fecha: created.date ?? date,
              inicio: created.start_time ?? start,
              fin: created.end_time ?? end,
              responsable_id: created.provider_id ?? dto.provider_id ?? null,
            },
            ...(await readSavedBooking(created.id)),
            next_step:
              'La reserva quedó creada. Usa transition_booking (confirm) para confirmarla.',
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo crear la reserva: ${toolErrorMessage(error)}`,
            next_step:
              'Revisa con list_bookings que la reserva no haya quedado creada y confirma el horario con check_booking_availability.',
          });
        }
      },
    },

    // ─── O-50 transition_booking ───────────────────────────────────────
    {
      name: 'transition_booking',
      version: '1',
      domain: 'reservations',
      description:
        'Cambia el estado de una reserva: confirmar, iniciar, cancelar, completar, marcar que no asistió o registrar su llegada. Úsala para «confirma la cita de Ana» o «ya llegó el cliente». No la uses para cambiar fecha u hora (reschedule_booking) ni para crear una reserva (manage_bookings). Requiere que leas antes get_booking, porque cada cambio parte de un estado válido; confirmar exige el abono pedido si la reserva lo tiene, y registrar llegada solo aplica a reservas confirmadas en tiendas de servicios u hotel. El check-in de una habitación de hotel no se activa en la configuración: se hace en Recepción, con la reserva confirmada y el titular registrado en Huéspedes. Al iniciar una reserva libre sin estación puedes asignar o cambiar quién atiende con provider_id. Devuelve el estado anterior y el nuevo.',
      parameters: {
        type: 'object',
        properties: {
          booking_id: {
            type: 'number',
            description:
              'Identificador interno de la reserva. Lista con list_bookings.',
          },
          action: {
            type: 'string',
            enum: BOOKING_TRANSITIONS,
            description:
              'Transición: confirm, start, cancel, complete, no_show o check_in.',
          },
          provider_id: {
            type: 'number',
            description:
              'Solo con action=start. Responsable que atenderá: asigna o cambia el prestador de una reserva libre (free_booking) sin estación. Debe ofrecer el servicio y estar activo. En otras reservas el prestador se cambia reagendando.',
          },
        },
        required: ['booking_id', 'action'],
      },
      requiredPermissions: ['store:reservations:update'],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Mover reserva',
            changes: [],
            message: 'No hay una tienda activa. Entra a la tienda en el panel para continuar.',
          };
        }
        const bookingId = Number(args.booking_id);
        if (!Number.isFinite(bookingId) || bookingId < 1) {
          return {
            status: 'error',
            target: 'Mover reserva',
            changes: [],
            message: `booking_id inválido: "${args.booking_id}". Usa list_bookings para obtener uno válido.`,
          };
        }
        const action = String(args.action ?? '');
        if (!(BOOKING_TRANSITIONS as readonly string[]).includes(action)) {
          return {
            status: 'error',
            target: 'Mover reserva',
            changes: [],
            message: `action "${action}" no existe. Valores válidos: ${BOOKING_TRANSITIONS.join(', ')}.`,
          };
        }
        const startProvider = parseStartProvider(args, action);
        if (!startProvider.ok) {
          return {
            status: 'error',
            target: 'Mover reserva',
            changes: [],
            message: startProvider.message,
          };
        }
        let booking: any;
        try {
          booking = await reservationsService.findOne(bookingId);
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Mover reserva',
            changes: [],
            message: `No se encontró la reserva ${bookingId} en esta tienda: ${toolErrorMessage(error)}. Búscala con list_bookings.`,
          };
        }
        const currentResponsible =
          providerDisplayName(booking.provider) ||
          (booking.provider_id ? `Proveedor #${booking.provider_id}` : 'Sin asignar');
        let nextResponsible = currentResponsible;
        const providerId = startProvider.providerId;
        if (providerId !== undefined) {
          // QUI-1090 (B7): mismas reglas que ReservationsService.assignProviderOnStart.
          if (
            booking.product?.booking_mode !== 'free_booking' ||
            booking.product?.requires_station
          ) {
            return {
              status: 'error',
              target: `Reserva ${booking.booking_number ?? `#${booking.id}`}: ${bookingSubject(booking)}`,
              changes: [],
              message: START_PROVIDER_NOT_FREE,
            };
          }
        }
        if (providerId !== undefined && providerId !== booking.provider_id) {
          let provider: any;
          try {
            provider = await providersService.findOne(providerId);
          } catch (error: any) {
            return {
              status: 'error',
              target: `Reserva ${booking.booking_number ?? `#${booking.id}`}: ${bookingSubject(booking)}`,
              changes: [],
              message: `No se pudo leer el proveedor ${providerId}: ${toolErrorMessage(error)}`,
            };
          }
          const offers = (provider?.services ?? []).some(
            (row: any) => Number(row.product_id ?? row.product?.id) === Number(booking.product_id),
          );
          if (!offers || provider?.is_active === false) {
            return {
              status: 'error',
              target: `Reserva ${booking.booking_number ?? `#${booking.id}`}: ${bookingSubject(booking)}`,
              changes: [],
              message: START_PROVIDER_NOT_OFFERED,
            };
          }
          nextResponsible = providerDisplayName(provider) || `Proveedor #${providerId}`;
        }
        return {
          status: action === 'cancel' || action === 'no_show' ? 'warning' : 'ok',
          target: `Reserva ${booking.booking_number ?? `#${booking.id}`}: ${bookingSubject(booking)}`,
          changes: [
            {
              field: 'transicion',
              label: 'Transición',
              from: booking.status,
              to: action,
            },
            ...(action === 'start'
              ? [
                  {
                    field: 'responsable',
                    label: 'Responsable',
                    from: currentResponsible,
                    to: nextResponsible,
                  },
                ]
              : []),
          ],
          ...(action === 'cancel' || action === 'no_show'
            ? {
                message:
                  'Esta transición cierra la reserva: verifica con el usuario que es lo que quiere.',
              }
            : {}),
          domain: 'reservations',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('las transiciones de reservas');
        const bookingId = Number(args.booking_id);
        if (!Number.isFinite(bookingId) || bookingId < 1) {
          return invalidBookingId(args.booking_id);
        }
        const action = String(args.action ?? '') as BookingTransition;
        if (!(BOOKING_TRANSITIONS as readonly string[]).includes(action)) {
          return JSON.stringify({
            error: `action "${args.action}" no existe. Valores válidos: ${BOOKING_TRANSITIONS.join(', ')}.`,
            error_code: 'INVALID_ARGS',
            next_step: 'Usa confirm, start, cancel, complete, no_show o check_in.',
          });
        }
        const startProvider = parseStartProvider(args, action);
        if (!startProvider.ok) {
          return JSON.stringify({
            error: startProvider.message,
            error_code: 'INVALID_ARGS',
            next_step: 'Quita provider_id o úsalo con action=start.',
          });
        }
        let before: any;
        try {
          before = await reservationsService.findOne(bookingId);
          let after: any;
          switch (action) {
            case 'confirm':
              after = await reservationsService.confirm(bookingId);
              break;
            case 'start':
              // QUI-1090 (B7): el servicio valida y asigna el responsable.
              after =
                startProvider.providerId !== undefined
                  ? await reservationsService.start(bookingId, {
                      provider_id: startProvider.providerId,
                    })
                  : await reservationsService.start(bookingId);
              break;
            case 'cancel':
              after = await reservationsService.cancel(bookingId);
              break;
            case 'complete':
              after = await reservationsService.complete(bookingId);
              break;
            case 'no_show':
              after = await reservationsService.noShow(bookingId);
              break;
            case 'check_in':
              after = await reservationsService.checkIn(bookingId, 'staff');
              break;
            default:
              return JSON.stringify({
                error: `action "${args.action}" no existe.`,
                error_code: 'INVALID_ARGS',
                next_step: 'Usa confirm, start, cancel, complete, no_show o check_in.',
              });
          }
          return JSON.stringify({
            transicion: {
              booking_id: bookingId,
              numero: after?.booking_number ?? before?.booking_number ?? null,
              estado_anterior: before?.status ?? null,
              estado: after?.status ?? null,
              ...(action === 'start'
                ? {
                    responsable_id:
                      after?.provider_id ??
                      startProvider.providerId ??
                      before?.provider_id ??
                      null,
                  }
                : {}),
            },
            // Al completar, el anticipo pagó la orden: el panel saca su ticket.
            ...(after?.deposit_order_id && { ticket_cobro: { order_id: after.deposit_order_id } }),
            ...(await readSavedBooking(bookingId)),
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo mover la reserva: ${toolErrorMessage(error)}`,
            // Cancelling closes payment links before it can refuse.
            ...(action === 'cancel' && before
              ? {}
              : await refusalCode(error, bookingId, before)),
            next_step:
              'Mira el estado actual con get_booking: se confirma desde pendiente y la llegada solo desde confirmada en tiendas de servicios u hotel. Si falta el abono, regístralo en la reserva desde el panel de Reservas.',
          });
        }
      },
    },

    // ─── O-51 reschedule_booking ───────────────────────────────────────
    {
      name: 'reschedule_booking',
      version: '1',
      domain: 'reservations',
      description:
        'Reprograma una reserva o decide una solicitud de cambio pendiente. Úsala para «pásame la cita del martes al jueves» o «aprueba el cambio que pidió el cliente». No la uses para cancelar o confirmar (transition_booking) ni para crear una cita (manage_bookings). Requiere leer antes get_booking, que la reserva esté pendiente o confirmada y una fecha de hoy en adelante; approve y reject exigen request_id, y reject además el motivo. El horario nuevo se verifica libre (sin contar la propia reserva) al proponer y otra vez al aplicar. Devuelve el horario final, o la solicitud pendiente si la tienda exige aprobación.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: RESCHEDULE_ACTIONS,
            description:
              'reschedule: mover la cita (exige booking_id + date + start_time + end_time). approve/reject: decidir una solicitud (exige request_id; reject exige decision_reason).',
          },
          booking_id: {
            type: 'number',
            description:
              'Reserva a mover. Lista con list_bookings, detalla con get_booking.',
          },
          date: {
            type: 'string',
            description: 'Nueva fecha YYYY-MM-DD, de hoy en adelante.',
          },
          start_time: {
            type: 'string',
            description: 'Nueva hora de inicio HH:mm (24h).',
          },
          end_time: {
            type: 'string',
            description: 'Nueva hora de fin HH:mm (24h).',
          },
          reason: {
            type: 'string',
            description:
              'Motivo del cambio. Opcional; queda en la solicitud si la tienda exige aprobación.',
          },
          request_id: {
            type: 'number',
            description:
              'Solicitud pendiente a decidir (approve/reject); sale de list_reschedule_requests.',
          },
          decision_reason: {
            type: 'string',
            description:
              'Obligatorio al rechazar (el cliente lo recibe; mínimo 3 caracteres). Opcional al aprobar.',
          },
        },
        required: ['action'],
      },
      requiredPermissions: ['store:reservations:update'],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Reprogramar reserva',
            changes: [],
            message: 'No hay una tienda activa. Entra a la tienda en el panel para continuar.',
          };
        }
        const action = String(args.action ?? '');
        if (!(RESCHEDULE_ACTIONS as readonly string[]).includes(action)) {
          return {
            status: 'error',
            target: 'Reprogramar reserva',
            changes: [],
            message: `action "${action}" no existe. Valores válidos: ${RESCHEDULE_ACTIONS.join(', ')}.`,
          };
        }
        if (action === 'reschedule') {
          const bookingId = Number(args.booking_id);
          if (!Number.isFinite(bookingId) || bookingId < 1) {
            return {
              status: 'error',
              target: 'Reprogramar reserva',
              changes: [],
              message: `booking_id inválido: "${args.booking_id}". Usa list_bookings para obtener uno válido.`,
            };
          }
          const validated = toValidatedDto(RescheduleBookingDto, {
            ...(args.date ? { date: String(args.date) } : {}),
            ...(args.start_time
              ? { start_time: String(args.start_time) }
              : {}),
            ...(args.end_time ? { end_time: String(args.end_time) } : {}),
          });
          if (!validated.ok) {
            return {
              status: 'error',
              target: 'Reprogramar reserva',
              changes: [],
              message: validated.message,
            };
          }
          let booking: any;
          try {
            booking = await reservationsService.findOne(bookingId);
          } catch (error: any) {
            return {
              status: 'error',
              target: 'Reprogramar reserva',
              changes: [],
              message: `No se encontró la reserva ${bookingId} en esta tienda: ${toolErrorMessage(error)}. Búscala con list_bookings.`,
            };
          }
          if (
            !(RESCHEDULABLE_BOOKING_STATUSES as readonly string[]).includes(
              booking.status,
            )
          ) {
            return {
              status: 'error',
              target: `Reprogramar ${bookingSubject(booking)}`,
              changes: [],
              message: `La reserva está en estado '${booking.status}': solo se reprograma desde '${RESCHEDULABLE_BOOKING_STATUSES.join("' o '")}'.`,
            };
          }
          const dto = validated.dto;
          const date = String(dto.date).slice(0, 10);
          let free: boolean;
          try {
            await reservationsService.assertNotBeforeStoreToday(context.store_id, date);
          } catch (error: any) {
            return {
              status: 'error',
              target: `Reprogramar ${bookingSubject(booking)}`,
              changes: [],
              message: toolErrorMessage(error),
            };
          }
          try {
            free = await availabilityService.isSlotAvailable(
              booking.product_id,
              date,
              dto.start_time,
              dto.end_time,
              booking.provider_id ?? undefined,
              booking.id,
            );
          } catch (error: any) {
            return {
              status: 'error',
              target: `Reprogramar ${bookingSubject(booking)}`,
              changes: [],
              message: `No se pudo verificar la disponibilidad: ${toolErrorMessage(error)}`,
            };
          }
          if (!free) {
            const alternatives = await availabilityService
              .getAvailableSlots(booking.product_id, date, date, {
                ...(booking.provider_id !== undefined &&
                booking.provider_id !== null
                  ? { provider_id: booking.provider_id }
                  : {}),
              })
              .catch(() => []);
            const options = alternatives
              .slice(0, 5)
              .map((slot) => `${slot.start_time}–${slot.end_time}`)
              .join(', ');
            return {
              status: 'error',
              target: `Reprogramar ${bookingSubject(booking)}`,
              changes: [],
              message:
                `El horario ${date} ${dto.start_time}–${dto.end_time} está ocupado${options ? `; libres ese día: ${options}` : ''}. ` +
                'Elige otro slot (check_booking_availability) y vuelve a proponer.',
            };
          }
          return {
            status: 'ok',
            target: `Reprogramar ${bookingSubject(booking)}`,
            changes: [
              {
                field: 'horario',
                label: 'Horario',
                from: `${String(booking.date).slice(0, 10)} ${booking.start_time}–${booking.end_time}`,
                to: `${date} ${dto.start_time}–${dto.end_time}`,
              },
            ],
            message:
              'Si la tienda exige aprobación, esto crea una solicitud pendiente en vez de mover la cita.',
            domain: 'reservations',
          };
        }
        const requestId = Number(args.request_id);
        if (!Number.isFinite(requestId) || requestId < 1) {
          return {
            status: 'error',
            target: 'Decidir solicitud de reagenda',
            changes: [],
            message: `request_id inválido: "${args.request_id}".`,
          };
        }
        if (action === 'reject') {
          const validated = toValidatedDto(RejectRescheduleRequestDto, {
            ...(args.decision_reason
              ? { decision_reason: String(args.decision_reason) }
              : {}),
          });
          if (!validated.ok) {
            return {
              status: 'error',
              target: 'Rechazar solicitud de reagenda',
              changes: [],
              message: validated.message,
            };
          }
        }
        let request: any;
        try {
          request = await reservationsService.getRescheduleRequestForAgent(
            context.store_id,
            requestId,
          );
        } catch (error: any) {
          return {
            status: 'error',
            target: 'Decidir solicitud de reagenda',
            changes: [],
            message: `No se pudo leer la solicitud ${requestId}: ${toolErrorMessage(error)}`,
          };
        }
        if (!request) {
          return {
            status: 'error',
            target: 'Decidir solicitud de reagenda',
            changes: [],
            message: `La solicitud ${requestId} no existe en esta tienda.`,
          };
        }
        if (request.status !== 'pending') {
          return {
            status: 'error',
            target: `Solicitud #${requestId}`,
            changes: [],
            message: `La solicitud ya está en estado '${request.status}': solo las pendientes se deciden.`,
          };
        }
        const booking = request.booking ?? {};
        const from = `${String(booking.date ?? '?').slice(0, 10)} ${booking.start_time ?? ''}–${booking.end_time ?? ''}`.trim();
        const to = `${String(request.requested_date).slice(0, 10)} ${request.requested_start_time}–${request.requested_end_time}`;
        if (action === 'approve') {
          return {
            status: 'ok',
            target: `Aprobar reagenda #${requestId}: ${booking.product?.name ?? 'servicio'} — ${bookingCustomerName({ customer: booking.customer })}`,
            changes: [
              {
                field: 'solicitud',
                label: 'Solicitud',
                from: 'pending',
                to: 'approved',
              },
              { field: 'horario', label: 'Horario', from, to },
            ],
            domain: 'reservations',
          };
        }
        return {
          status: 'warning',
          target: `Rechazar reagenda #${requestId}: ${booking.product?.name ?? 'servicio'} — ${bookingCustomerName({ customer: booking.customer })}`,
          changes: [
            {
              field: 'solicitud',
              label: 'Solicitud',
              from: 'pending',
              to: 'rejected',
            },
            {
              field: 'motivo',
              label: 'Motivo (lo recibe el cliente)',
              from: null,
              to: String(args.decision_reason),
            },
          ],
          message: 'La reserva queda en su horario original.',
          domain: 'reservations',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id) return noStore('la reprogramación de reservas');
        const action = String(args.action ?? '');
        if (!(RESCHEDULE_ACTIONS as readonly string[]).includes(action)) {
          return JSON.stringify({
            error: `action "${action}" no existe. Valores válidos: ${RESCHEDULE_ACTIONS.join(', ')}.`,
            error_code: 'INVALID_ARGS',
            next_step: 'Usa reschedule, approve o reject.',
          });
        }
        if (action === 'reschedule') {
          const bookingId = Number(args.booking_id);
          if (!Number.isFinite(bookingId) || bookingId < 1) {
            return JSON.stringify({
              error: `booking_id inválido: "${args.booking_id}".`,
              error_code: 'INVALID_ARGS',
              next_step: 'Lista las reservas con list_bookings y usa su booking_id.',
            });
          }
          const validated = toValidatedDto(RescheduleBookingDto, {
            ...(args.date ? { date: String(args.date) } : {}),
            ...(args.start_time
              ? { start_time: String(args.start_time) }
              : {}),
            ...(args.end_time ? { end_time: String(args.end_time) } : {}),
          });
          if (!validated.ok) {
            return JSON.stringify({
              error: validated.message,
              error_code: 'INVALID_ARGS',
              next_step: 'Corrige los campos indicados y vuelve a proponer.',
            });
          }
          let before: any;
          try {
            before = await reservationsService.findOne(bookingId);
            if (
              !(RESCHEDULABLE_BOOKING_STATUSES as readonly string[]).includes(
                before.status,
              )
            ) {
              return JSON.stringify({
                error: `La reserva cambió a estado '${before.status}': solo se reprograma desde '${RESCHEDULABLE_BOOKING_STATUSES.join("' o '")}'.`,
                error_code: 'INVALID_ARGS',
                next_step: 'Lee la reserva con get_booking para ver su estado actual.',
              });
            }
            const dto = validated.dto;
            const date = String(dto.date).slice(0, 10);
            const free = await availabilityService.isSlotAvailable(
              before.product_id,
              date,
              dto.start_time,
              dto.end_time,
              before.provider_id ?? undefined,
              before.id,
            );
            if (!free) {
              const alternatives = await availabilityService
                .getAvailableSlots(before.product_id, date, date, {
                  ...(before.provider_id !== undefined &&
                  before.provider_id !== null
                    ? { provider_id: before.provider_id }
                    : {}),
                })
                .catch(() => []);
              return JSON.stringify({
                error: `El slot ${date} ${dto.start_time}–${dto.end_time} se ocupó antes de aplicar.`,
                error_code: 'INVALID_ARGS',
                alternativas: alternatives.slice(0, 8).map((slot) => ({
                  fecha: slot.date,
                  inicio: slot.start_time,
                  fin: slot.end_time,
                  proveedores_disponibles: slot.total_available,
                })),
                next_step:
                  'Elige una alternativa con check_booking_availability y vuelve a proponer.',
              });
            }
            const after: any = await reservationsService.reschedule(
              bookingId,
              dto,
            );
            // El service enruta según la política de la tienda: si movió la
            // cita, la fecha/hora volvió cambiada; si exige aprobación, la
            // devuelve intacta y crea la solicitud pendiente.
            const moved =
              String(after?.date ?? '').slice(0, 10) === date &&
              after?.start_time === dto.start_time &&
              after?.end_time === dto.end_time;
            if (!moved) {
              const saved = await readSavedBooking(bookingId);
              return JSON.stringify({
                solicitud_creada: {
                  booking_id: bookingId,
                  numero: after?.booking_number ?? null,
                  horario_actual: `${String(after?.date ?? '').slice(0, 10)} ${after?.start_time ?? ''}–${after?.end_time ?? ''}`.trim(),
                  horario_solicitado: `${date} ${dto.start_time}–${dto.end_time}`,
                },
                ...saved,
                // Lo que hay que decidir se dice siempre, aunque la relectura falle.
                nota: [
                  'La tienda exige aprobación: la cita NO se movió y quedó una solicitud pendiente. Decídela con action=approve o reject.',
                  ...(saved.verificado ? [] : [saved.nota]),
                ].join(' '),
              });
            }
            return JSON.stringify({
              reprogramacion: {
                booking_id: bookingId,
                numero: after?.booking_number ?? null,
                horario_anterior: `${String(before.date).slice(0, 10)} ${before.start_time}–${before.end_time}`,
                horario: `${date} ${dto.start_time}–${dto.end_time}`,
                estado: after?.status ?? null,
              },
              ...(await readSavedBooking(bookingId)),
            });
          } catch (error: any) {
            return JSON.stringify({
              error: `No se pudo reprogramar: ${toolErrorMessage(error)}`,
              ...(await refusalCode(error, bookingId, before)),
              next_step:
                'Lee la reserva con get_booking y verifica el slot con check_booking_availability.',
            });
          }
        }
        const userId = Number(context.user_id);
        if (!Number.isFinite(userId) || userId < 1) {
          return JSON.stringify({
            error: 'No sé qué usuario está decidiendo, y cada decisión queda a su nombre.',
            error_code: 'INVALID_ARGS',
            next_step: 'Inicia sesión en el panel o decide la solicitud desde Reservas.',
          });
        }
        const requestId = Number(args.request_id);
        if (!Number.isFinite(requestId) || requestId < 1) {
          return JSON.stringify({
            error: `request_id inválido: "${args.request_id}".`,
            error_code: 'INVALID_ARGS',
            next_step: 'Toma el request_id de la solicitud pendiente en Reservas en el panel.',
          });
        }
        try {
          const current: any =
            await reservationsService.getRescheduleRequestForAgent(
              context.store_id as number,
              requestId,
            );
          if (!current) {
            return JSON.stringify({
              error: `La solicitud ${requestId} no existe en esta tienda.`,
              error_code: 'INVALID_ARGS',
              next_step: 'Revisa la solicitud pendiente en el panel de Reservas y usa su request_id.',
            });
          }
          if (current.status !== 'pending') {
            return JSON.stringify({
              error: `La solicitud ya está en estado '${current.status}': solo las pendientes se deciden.`,
              error_code: 'INVALID_ARGS',
              next_step: 'Mira con get_booking el horario actual de la reserva: esa solicitud ya no se puede decidir.',
            });
          }
          if (action === 'approve') {
            const validated = toValidatedDto(ApproveRescheduleRequestDto, {
              ...(args.decision_reason
                ? { decision_reason: String(args.decision_reason) }
                : {}),
            });
            if (!validated.ok) {
              return JSON.stringify({
                error: validated.message,
                error_code: 'INVALID_ARGS',
                next_step: 'Corrige el motivo (decision_reason) y propón la decisión con reschedule_booking.',
              });
            }
            await reservationsService.approveRescheduleRequest(requestId, {
              decidedByUserId: userId,
              ...(validated.dto.decision_reason
                ? { decisionReason: validated.dto.decision_reason }
                : {}),
            });
            return JSON.stringify({
              decision: {
                request_id: requestId,
                resultado: 'approved',
                booking_id: current.booking_id,
                horario_aplicado: `${String(current.requested_date).slice(0, 10)} ${current.requested_start_time}–${current.requested_end_time}`,
              },
              nota: 'La solicitud quedó aprobada y la reserva se movió al slot solicitado.',
              ...(await readSavedRequest(context.store_id as number, requestId)),
            });
          }
          const validated = toValidatedDto(RejectRescheduleRequestDto, {
            ...(args.decision_reason
              ? { decision_reason: String(args.decision_reason) }
              : {}),
          });
          if (!validated.ok) {
            return JSON.stringify({
              error: validated.message,
              error_code: 'INVALID_ARGS',
              next_step: 'Pide al usuario un motivo de al menos 3 caracteres.',
            });
          }
          await reservationsService.rejectRescheduleRequest(requestId, {
            decidedByUserId: userId,
            decisionReason: validated.dto.decision_reason,
          });
          return JSON.stringify({
            decision: {
              request_id: requestId,
              resultado: 'rejected',
              booking_id: current.booking_id,
              motivo: validated.dto.decision_reason,
            },
            nota: 'La solicitud quedó rechazada y la reserva sigue en su horario original.',
            ...(await readSavedRequest(context.store_id as number, requestId)),
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo decidir la solicitud: ${toolErrorMessage(error)}`,
            // Approving an expired request rejects it and then refuses.
            ...((await reservationsService
              .getRescheduleRequestForAgent(context.store_id as number, requestId)
              .catch(() => null))?.status === 'pending'
              ? refusedCode(error)
              : {}),
            next_step: 'Revisa en el panel de Reservas si la solicitud sigue pendiente antes de decidir de nuevo.',
          });
        }
      },
    },

    // ─── O-52 manage_booking_providers ──────────────────────────────────
    {
      name: 'manage_booking_providers',
      version: '1',
      domain: 'reservations',
      description:
        'Configura quién atiende las reservas y sus horarios: crea o edita prestadores, les asigna o quita servicios, define horario semanal y días no disponibles, y cambia el horario de la tienda que limita toda la disponibilidad. Úsala para «Carlos no trabaja el lunes» o «cambia el horario de la tienda». No la uses para agendar citas (manage_bookings) ni para crear servicios (manage_service). Requiere, para asignar un servicio, un prestador activo que aún no lo tenga. Es configuración, no operación diaria. Devuelve el cambio aplicado.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: PROVIDER_ACTIONS,
            description:
              'create/update: alta y edición de proveedor. assign_service/remove_service: vínculo proveedor↔servicio. set_schedule: reemplaza el horario semanal propio (el proveedor deja de usar el horario de la tienda). add_exception/remove_exception: días no disponibles. set_business_hours: cambia el horario de la tienda (fuente única; lo heredan los prestadores con uses_store_hours). Horarios: admiten 24 h (all_day) y turnos que cruzan medianoche.',
          },
          provider_id: {
            type: 'number',
            description: 'Proveedor objetivo, de list_booking_providers (todo salvo create y set_business_hours).',
          },
          user_id: {
            type: 'number',
            description:
              'Usuario de la tienda (no cliente) a dar de alta como proveedor (solo create). Preferido.',
          },
          employee_id: {
            type: 'number',
            description:
              'Legado: empleado de nómina a dar de alta como proveedor (solo create, si no hay user_id).',
          },
          display_name: {
            type: 'string',
            description: 'Nombre visible del proveedor.',
          },
          avatar_url: { type: 'string', description: 'Foto. Opcional.' },
          bio: { type: 'string', description: 'Presentación. Opcional.' },
          is_active: {
            type: 'boolean',
            description: 'Activa o desactiva al proveedor (solo update).',
          },
          sort_order: {
            type: 'number',
            description: 'Orden en listados (solo update).',
          },
          uses_store_hours: {
            type: 'boolean',
            description:
              'true = el proveedor trabaja en el horario de la tienda (lo hereda en vivo); false = usa su horario propio (set_schedule). Cambiarlo no borra el horario propio guardado (solo update).',
          },
          product_id: {
            type: 'number',
            description: 'Servicio a asignar o quitar (assign/remove_service).',
          },
          schedule: {
            type: 'array',
            description:
              'Horario semanal COMPLETO que reemplaza al actual: [{day_of_week 0-6 (0=domingo), start_time HH:mm, end_time HH:mm, all_day?, block_order?, is_active?}]. Fin menor o igual que el inicio = turno que termina al día siguiente (22:00–06:00). 24 horas: all_day: true (equivale a 00:00–00:00; también se acepta end_time 24:00).',
            items: { type: 'object' },
          },
          exception: {
            type: 'object',
            description:
              'Excepción a crear: {date YYYY-MM-DD, is_unavailable?, custom_start_time? HH:mm, custom_end_time? HH:mm, all_day?, reason?}. Sin horario = día no disponible. Con horario especial (o all_day: true) el día se atiende en ese horario; admite turno nocturno (fin <= inicio).',
          },
          exception_id: {
            type: 'number',
            description: 'Excepción a eliminar (remove_exception).',
          },
          business_hours: {
            type: 'array',
            description:
              'Horario de la tienda por día: [{day_of_week 0-6, start_time HH:mm, end_time HH:mm, all_day?, is_active?, blocks? [{start_time, end_time}] (turno partido, máx 5)}]. Solo se reescriben los días enviados; is_active false = cerrado. Fin menor o igual que el inicio = cierra al día siguiente (18:00–02:00). 24 horas: all_day: true (= 00:00–00:00; también end_time 24:00).',
            items: { type: 'object' },
          },
        },
        required: ['action'],
      },
      // AND fail-closed: la mayoría de acciones son `reservations:update`,
      // pero `set_business_hours` toca el calendario maestro, cuyo dueño HTTP
      // exige `business_hours:write`. El registry solo sabe AND, así que la
      // tool exige ambos y nadie configura horarios por la puerta de atrás.
      requiredPermissions: [
        'store:reservations:update',
        'store:business_hours:write',
      ],
      requiresConfirmation: true,
      preview: async (args, context): Promise<ToolPreview> => {
        if (!context.store_id) {
          return {
            status: 'error',
            target: 'Configurar proveedores',
            changes: [],
            message: 'No hay una tienda activa. Entra a la tienda en el panel para continuar.',
          };
        }
        const action = String(args.action ?? '');
        if (!(PROVIDER_ACTIONS as readonly string[]).includes(action)) {
          return {
            status: 'error',
            target: 'Configurar proveedores',
            changes: [],
            message: `action "${action}" no existe. Valores válidos: ${PROVIDER_ACTIONS.join(', ')}.`,
          };
        }
        const providerName = (provider: any): string =>
          providerDisplayName(provider) ||
          `Proveedor #${provider?.id ?? args.provider_id}`;
        const needProvider = async (): Promise<any | ToolPreview> => {
          const providerId = Number(args.provider_id);
          if (!Number.isFinite(providerId) || providerId < 1) {
            return {
              status: 'error',
              target: 'Configurar proveedores',
              changes: [],
              message: `provider_id inválido: "${args.provider_id}". Toma el id del prestador de get_booking o de Reservas en el panel.`,
            };
          }
          try {
            return await providersService.findOne(providerId);
          } catch (error: any) {
            return {
              status: 'error',
              target: 'Configurar proveedores',
              changes: [],
              message: `No se encontró el prestador ${providerId} en esta tienda: ${toolErrorMessage(error)}. Revisa su id en Reservas en el panel.`,
            };
          }
        };
        const isPreview = (value: any): value is ToolPreview =>
          !!value && typeof value === 'object' && 'status' in value;

        if (action === 'create') {
          const validated = toValidatedDto(CreateProviderDto, {
            ...(args.user_id !== undefined &&
              args.user_id !== null && {
                user_id: Number(args.user_id),
              }),
            ...(args.employee_id !== undefined &&
              args.employee_id !== null && {
                employee_id: Number(args.employee_id),
              }),
            ...(args.display_name
              ? { display_name: String(args.display_name) }
              : {}),
            ...(args.avatar_url ? { avatar_url: String(args.avatar_url) } : {}),
            ...(args.bio ? { bio: String(args.bio) } : {}),
          });
          if (!validated.ok) {
            return {
              status: 'error',
              target: 'Nuevo proveedor',
              changes: [],
              message: validated.message,
            };
          }
          return {
            status: 'ok',
            target: `Nuevo proveedor${validated.dto.display_name ? `: ${validated.dto.display_name}` : ''}`,
            changes: [
              {
                field: validated.dto.user_id != null ? 'usuario' : 'empleado',
                label: validated.dto.user_id != null ? 'Usuario' : 'Empleado',
                from: null,
                to:
                  validated.dto.user_id != null
                    ? `Usuario #${validated.dto.user_id}`
                    : `Empleado #${validated.dto.employee_id}`,
              },
              ...(validated.dto.display_name
                ? [
                    {
                      field: 'nombre',
                      label: 'Nombre visible',
                      from: null,
                      to: validated.dto.display_name,
                    },
                  ]
                : []),
            ],
            domain: 'reservations',
          };
        }
        if (action === 'update') {
          const provider = await needProvider();
          if (isPreview(provider)) return provider;
          const validated = toValidatedDto(UpdateProviderDto, {
            ...(args.display_name
              ? { display_name: String(args.display_name) }
              : {}),
            ...(args.avatar_url ? { avatar_url: String(args.avatar_url) } : {}),
            ...(args.bio ? { bio: String(args.bio) } : {}),
            ...(args.is_active !== undefined && args.is_active !== null
              ? { is_active: args.is_active === true }
              : {}),
            ...(args.sort_order !== undefined && args.sort_order !== null
              ? { sort_order: Number(args.sort_order) }
              : {}),
            ...(args.uses_store_hours !== undefined && args.uses_store_hours !== null
              ? { uses_store_hours: args.uses_store_hours === true }
              : {}),
          });
          if (!validated.ok) {
            return {
              status: 'error',
              target: `Editar ${providerName(provider)}`,
              changes: [],
              message: validated.message,
            };
          }
          const dto = validated.dto as Record<string, any>;
          const labels: Record<string, string> = {
            display_name: 'Nombre visible',
            avatar_url: 'Foto',
            bio: 'Presentación',
            is_active: 'Activo',
            sort_order: 'Orden',
            uses_store_hours: 'Usa el horario de la tienda',
          };
          const changes = Object.keys(labels)
            .filter(
              (field) => dto[field] !== undefined && dto[field] !== null,
            )
            .map((field) => ({
              field,
              label: labels[field],
              from: provider[field] ?? null,
              to: dto[field],
            }));
          if (!changes.length) {
            return {
              status: 'error',
              target: `Editar ${providerName(provider)}`,
              changes: [],
              message:
                'No hay nada que cambiar: pasa al menos uno de display_name, avatar_url, bio, is_active, sort_order o uses_store_hours.',
            };
          }
          return {
            status: 'ok',
            target: `Editar ${providerName(provider)}`,
            changes,
            domain: 'reservations',
          };
        }
        if (action === 'assign_service' || action === 'remove_service') {
          const provider = await needProvider();
          if (isPreview(provider)) return provider;
          const productId = Number(args.product_id);
          if (!Number.isFinite(productId) || productId < 1) {
            return {
              status: 'error',
              target: `${action === 'assign_service' ? 'Asignar' : 'Quitar'} servicio`,
              changes: [],
              message: `product_id inválido: "${args.product_id}". Busca el servicio con find_products.`,
            };
          }
          if (action === 'assign_service') {
            const validated = toValidatedDto(AssignServiceDto, {
              product_id: productId,
            });
            if (!validated.ok) {
              return {
                status: 'error',
                target: 'Asignar servicio',
                changes: [],
                message: validated.message,
              };
            }
          }
          return {
            status: action === 'remove_service' ? 'warning' : 'ok',
            target: `${action === 'assign_service' ? 'Asignar' : 'Quitar'} servicio #${productId} ${action === 'assign_service' ? 'a' : 'de'} ${providerName(provider)}`,
            changes: [
              {
                field: 'servicio',
                label: 'Servicio',
                from: action === 'assign_service' ? null : `Servicio #${productId}`,
                to: action === 'assign_service' ? `Servicio #${productId}` : null,
              },
            ],
            ...(action === 'remove_service'
              ? {
                  message:
                    'El proveedor dejará de ofrecerse para ese servicio en la disponibilidad.',
                }
              : {}),
            domain: 'reservations',
          };
        }
        if (action === 'set_schedule') {
          const provider = await needProvider();
          if (isPreview(provider)) return provider;
          const rawItems = Array.isArray(args.schedule) ? args.schedule : [];
          const validated = toValidatedDto(UpsertProviderScheduleDto, {
            items: rawItems
                .map((raw: any) => normalizeClockRow(raw))
                .map((row: any) => ({
              ...(row?.day_of_week !== undefined && {
                day_of_week: Number(row.day_of_week),
              }),
              ...(row?.block_order !== undefined && {
                block_order: Number(row.block_order),
              }),
              ...(row?.start_time ? { start_time: String(row.start_time) } : {}),
              ...(row?.end_time ? { end_time: String(row.end_time) } : {}),
              ...(row?.is_active !== undefined
                ? { is_active: row.is_active === true }
                : {}),
            })),
          });
          if (!validated.ok) {
            return {
              status: 'error',
              target: `Horario de ${providerName(provider)}`,
              changes: [],
              message: validated.message,
            };
          }
          const zero = validated.dto.items.find((item) =>
            isZeroLengthBlock(item.start_time, item.end_time),
          );
          if (zero) {
            return {
              status: 'error',
              target: `Horario de ${providerName(provider)}`,
              changes: [],
              message: `${DAY_NAMES[zero.day_of_week]}: ${ZERO_LENGTH_HINT}.`,
            };
          }
          const summary = validated.dto.items
            .map(
              (item) =>
                `${DAY_NAMES[item.day_of_week]} ${clockRangeLabel(item.start_time, item.end_time)}${item.is_active === false ? ' (inactivo)' : ''}`,
            )
            .join(', ');
          return {
            status: 'ok',
            target: `Horario de ${providerName(provider)}`,
            changes: [
              {
                field: 'horario',
                label: 'Horario semanal (reemplaza al actual)',
                from: 'actual',
                to: summary,
              },
            ],
            domain: 'reservations',
          };
        }
        if (action === 'add_exception') {
          const provider = await needProvider();
          if (isPreview(provider)) return provider;
          const raw = (args.exception ?? {}) as Record<string, any>;
          const validated = toValidatedDto(
            CreateProviderExceptionDto,
            exceptionPayload(raw),
          );
          if (!validated.ok) {
            return {
              status: 'error',
              target: `Excepción de ${providerName(provider)}`,
              changes: [],
              message: validated.message,
            };
          }
          const hoursError = exceptionHoursError(validated.dto);
          if (hoursError) {
            return {
              status: 'error',
              target: `Excepción de ${providerName(provider)}`,
              changes: [],
              message: hoursError,
            };
          }
          const specialHours =
            validated.dto.is_unavailable === false &&
            !!validated.dto.custom_start_time;
          return {
            status: 'ok',
            target: specialHours
              ? `Horario especial ${validated.dto.date} — ${providerName(provider)}`
              : `No disponible ${validated.dto.date} — ${providerName(provider)}`,
            changes: [
              {
                field: 'excepcion',
                label: specialHours ? 'Horario especial' : 'Día no disponible',
                from: null,
                to: `${validated.dto.date}${specialHours ? ` ${clockRangeLabel(validated.dto.custom_start_time, validated.dto.custom_end_time)}` : ''}${validated.dto.reason ? ` (${validated.dto.reason})` : ''}`,
              },
            ],
            ...(specialHours
              ? {
                  message:
                    'El horario especial reemplaza los bloques de ese día; solo aplica si el prestador trabaja ese día de la semana.',
                }
              : {}),
            domain: 'reservations',
          };
        }
        if (action === 'remove_exception') {
          const exceptionId = Number(args.exception_id);
          if (!Number.isFinite(exceptionId) || exceptionId < 1) {
            return {
              status: 'error',
              target: 'Eliminar excepción',
              changes: [],
              message: `exception_id inválido: "${args.exception_id}". Revisa las excepciones del prestador en Reservas en el panel.`,
            };
          }
          return {
            status: 'warning',
            target: `Eliminar excepción #${exceptionId}`,
            changes: [
              {
                field: 'excepcion',
                label: 'Excepción',
                from: `#${exceptionId}`,
                to: null,
              },
            ],
            message: 'El día volverá a regirse por el horario semanal normal.',
            domain: 'reservations',
          };
        }
        // set_business_hours
        const rawItems = Array.isArray(args.business_hours)
          ? args.business_hours
          : [];
        const validated = toValidatedDto(UpsertBusinessHoursDto, {
          items: rawItems.map(businessHoursRow),
        });
        if (!validated.ok) {
          return {
            status: 'error',
            target: 'Calendario maestro de la tienda',
            changes: [],
            message: validated.message,
          };
        }
        // S21: fin <= inicio es un turno nocturno válido; solo se rechaza el
        // bloque de duración cero que no es el 24 h explícito (00:00–00:00).
        for (const item of validated.dto.items) {
          if (item.is_active === false) continue;
          if (businessDayBlocks(item).some((b) => isZeroLengthBlock(b.start_time, b.end_time))) {
            return {
              status: 'error',
              target: 'Calendario maestro de la tienda',
              changes: [],
              message: `Día ${item.day_of_week} (${DAY_NAMES[item.day_of_week]}): ${ZERO_LENGTH_HINT}.`,
            };
          }
        }
        const sent = new Set(validated.dto.items.map((item) => item.day_of_week));
        const omitted = [0, 1, 2, 3, 4, 5, 6]
          .filter((day) => !sent.has(day))
          .map((day) => DAY_NAMES[day]);
        return {
          status: 'warning',
          target: 'Calendario maestro de la tienda',
          changes: validated.dto.items.map((item) => ({
            field: `dia_${item.day_of_week}`,
            label: DAY_NAMES[item.day_of_week],
            from: 'actual',
            to:
              item.is_active === false
                ? 'cerrado'
                : businessDayBlocks(item)
                    .map((b) => clockRangeLabel(b.start_time, b.end_time))
                    .join(' y '),
          })),
          // El servicio solo reescribe los días enviados (`settings.pos.business_hours`).
          message:
            `Reemplaza el horario de los días enviados${omitted.length ? `; los omitidos (${omitted.join(', ')}) conservan su horario actual` : ''}. ` +
            'Los prestadores que usan el horario de la tienda lo heredan, y nadie podrá reservarse fuera de estas ventanas.',
          domain: 'reservations',
        };
      },
      handler: async (args, context) => {
        if (!context.store_id)
          return noStore('la configuración de proveedores');
        const action = String(args.action ?? '');
        if (!(PROVIDER_ACTIONS as readonly string[]).includes(action)) {
          return JSON.stringify({
            error: `action "${action}" no existe. Valores válidos: ${PROVIDER_ACTIONS.join(', ')}.`,
            error_code: 'INVALID_ARGS',
            next_step: 'Usa una de las acciones que admite manage_booking_providers.',
          });
        }
        const providerName = (provider: any): string =>
          providerDisplayName(provider) ||
          `Proveedor #${provider?.id ?? args.provider_id}`;
        try {
          if (action === 'create') {
            const validated = toValidatedDto(CreateProviderDto, {
              ...(args.user_id !== undefined &&
                args.user_id !== null && {
                  user_id: Number(args.user_id),
                }),
              ...(args.employee_id !== undefined &&
                args.employee_id !== null && {
                  employee_id: Number(args.employee_id),
                }),
              ...(args.display_name
                ? { display_name: String(args.display_name) }
                : {}),
              ...(args.avatar_url
                ? { avatar_url: String(args.avatar_url) }
                : {}),
              ...(args.bio ? { bio: String(args.bio) } : {}),
            });
            if (!validated.ok) {
              return JSON.stringify({
                error: validated.message,
                error_code: 'INVALID_ARGS',
                next_step: 'Corrige los campos indicados y vuelve a proponer.',
              });
            }
            const created: any = await providersService.create(validated.dto);
            return JSON.stringify({
              proveedor_creado: {
                provider_id: created?.id ?? null,
                nombre: providerName(created),
              },
              // Sin id, `findOne` devolvería cualquier prestador de la tienda.
              ...(created?.id
                ? await readSavedProvider(created.id, (saved) => ({
                    provider_id: saved.id,
                    nombre: providerName(saved),
                    activo: saved.is_active ?? null,
                  }))
                : {}),
              next_step:
                'Asígnale servicios (assign_service) y horario (set_schedule) para que aparezca disponible.',
            });
          }
          if (action === 'set_business_hours') {
            const rawItems = Array.isArray(args.business_hours)
              ? args.business_hours
              : [];
            const validated = toValidatedDto(UpsertBusinessHoursDto, {
              items: rawItems.map(businessHoursRow),
            });
            if (!validated.ok) {
              return JSON.stringify({
                error: validated.message,
                error_code: 'INVALID_ARGS',
                next_step: 'Corrige los días indicados y vuelve a proponer.',
              });
            }
            for (const item of validated.dto.items) {
              if (item.is_active === false) continue;
              if (businessDayBlocks(item).some((b) => isZeroLengthBlock(b.start_time, b.end_time))) {
                return JSON.stringify({
                  error: `Día ${item.day_of_week} (${DAY_NAMES[item.day_of_week]}): ${ZERO_LENGTH_HINT}.`,
                  error_code: 'INVALID_ARGS',
                  next_step: 'Corrige el día indicado y vuelve a proponer.',
                });
              }
            }
            await businessHoursService.upsertAll(
              context.store_id as number,
              validated.dto,
            );
            return JSON.stringify({
              calendario_maestro: {
                dias_definidos: validated.dto.items.length,
              },
              nota: 'El horario de la tienda quedó actualizado en los días enviados; los omitidos conservan su horario.',
              ...(await readBack(
                () => businessHoursService.getAllForStore(context.store_id as number),
                (days) => ({
                  dias: days.map((day) => ({
                    dia: DAY_NAMES[day.day_of_week],
                    abierto: day.is_active,
                    bloques: day.blocks.map((b) => `${b.start_time}-${b.end_time}`),
                  })),
                }),
                'Reservas en el panel',
              )),
            });
          }
          // Resto de acciones: re-verifican que el proveedor siga existiendo.
          const providerId = Number(args.provider_id);
          if (!Number.isFinite(providerId) || providerId < 1) {
            return JSON.stringify({
              error: `provider_id inválido: "${args.provider_id}".`,
              error_code: 'INVALID_ARGS',
              next_step: 'Toma el provider_id de get_booking o de Reservas en el panel.',
            });
          }
          const provider: any =
            await providersService.findOne(providerId);
          if (action === 'update') {
            const validated = toValidatedDto(UpdateProviderDto, {
              ...(args.display_name
                ? { display_name: String(args.display_name) }
                : {}),
              ...(args.avatar_url
                ? { avatar_url: String(args.avatar_url) }
                : {}),
              ...(args.bio ? { bio: String(args.bio) } : {}),
              ...(args.is_active !== undefined && args.is_active !== null
                ? { is_active: args.is_active === true }
                : {}),
              ...(args.sort_order !== undefined && args.sort_order !== null
                ? { sort_order: Number(args.sort_order) }
                : {}),
              ...(args.uses_store_hours !== undefined && args.uses_store_hours !== null
                ? { uses_store_hours: args.uses_store_hours === true }
                : {}),
            });
            if (!validated.ok) {
              return JSON.stringify({
                error: validated.message,
                error_code: 'INVALID_ARGS',
                next_step: 'Corrige los campos indicados y vuelve a proponer.',
              });
            }
            const dto = validated.dto as Record<string, any>;
            if (
              !['display_name', 'avatar_url', 'bio', 'is_active', 'sort_order', 'uses_store_hours'].some(
                (field) => dto[field] !== undefined && dto[field] !== null,
              )
            ) {
              return JSON.stringify({
                error: 'No hay nada que cambiar.',
                error_code: 'INVALID_ARGS',
                next_step:
                  'Pasa al menos uno de display_name, avatar_url, bio, is_active, sort_order o uses_store_hours.',
              });
            }
            const updated: any = await providersService.update(
              providerId,
              validated.dto,
            );
            return JSON.stringify({
              proveedor_actualizado: {
                provider_id: providerId,
                nombre: providerName(updated ?? provider),
              },
              ...(await readSavedProvider(providerId, (saved) => ({
                provider_id: saved.id,
                nombre: providerName(saved),
                activo: saved.is_active ?? null,
                bio: saved.bio ?? null,
                orden: saved.sort_order ?? null,
                usa_horario_tienda: saved.uses_store_hours ?? null,
              }))),
            });
          }
          if (action === 'assign_service') {
            const productId = Number(args.product_id);
            if (!Number.isFinite(productId) || productId < 1) {
              return JSON.stringify({
                error: `product_id inválido: "${args.product_id}".`,
                error_code: 'INVALID_ARGS',
                next_step: 'Busca el servicio con find_products y pasa su product_id.',
              });
            }
            await providersService.assignService(providerId, productId);
            return JSON.stringify({
              asignacion: {
                provider_id: providerId,
                proveedor: providerName(provider),
                product_id: productId,
              },
              nota: 'El proveedor ya ofrece ese servicio en la disponibilidad.',
              ...(await readSavedProvider(providerId, (saved) =>
                savedServices(saved, productId),
              )),
            });
          }
          if (action === 'remove_service') {
            const productId = Number(args.product_id);
            if (!Number.isFinite(productId) || productId < 1) {
              return JSON.stringify({
                error: `product_id inválido: "${args.product_id}".`,
                error_code: 'INVALID_ARGS',
                next_step: 'Busca el servicio con find_products y pasa su product_id.',
              });
            }
            await providersService.removeService(providerId, productId);
            return JSON.stringify({
              remocion: {
                provider_id: providerId,
                proveedor: providerName(provider),
                product_id: productId,
              },
              nota: 'El proveedor dejó de ofrecerse para ese servicio.',
              ...(await readSavedProvider(providerId, (saved) =>
                savedServices(saved, productId),
              )),
            });
          }
          if (action === 'set_schedule') {
            const rawItems = Array.isArray(args.schedule) ? args.schedule : [];
            const validated = toValidatedDto(UpsertProviderScheduleDto, {
              items: rawItems
                .map((raw: any) => normalizeClockRow(raw))
                .map((row: any) => ({
                ...(row?.day_of_week !== undefined && {
                  day_of_week: Number(row.day_of_week),
                }),
                ...(row?.block_order !== undefined && {
                  block_order: Number(row.block_order),
                }),
                ...(row?.start_time
                  ? { start_time: String(row.start_time) }
                  : {}),
                ...(row?.end_time ? { end_time: String(row.end_time) } : {}),
                ...(row?.is_active !== undefined
                  ? { is_active: row.is_active === true }
                  : {}),
              })),
            });
            if (!validated.ok) {
              return JSON.stringify({
                error: validated.message,
                error_code: 'INVALID_ARGS',
                next_step: 'Corrige el horario indicado y vuelve a proponer.',
              });
            }
            await providerScheduleService.upsertSchedule(
              providerId,
              validated.dto.items,
            );
            return JSON.stringify({
              horario: {
                provider_id: providerId,
                proveedor: providerName(provider),
                bloques: validated.dto.items.length,
              },
              nota: 'El horario semanal quedó reemplazado.',
              ...(await readSavedProvider(providerId, (saved) => ({
                provider_id: saved.id,
                bloques: (saved.schedules ?? []).map((row: any) => ({
                  dia: DAY_NAMES[row.day_of_week],
                  horario: `${row.start_time}-${row.end_time}`,
                  activo: row.is_active,
                })),
              }))),
            });
          }
          if (action === 'add_exception') {
            const raw = (args.exception ?? {}) as Record<string, any>;
            const validated = toValidatedDto(
              CreateProviderExceptionDto,
              exceptionPayload(raw),
            );
            if (!validated.ok) {
              return JSON.stringify({
                error: validated.message,
                error_code: 'INVALID_ARGS',
                next_step: 'Corrige la excepción indicada y vuelve a proponer.',
              });
            }
            const hoursError = exceptionHoursError(validated.dto);
            if (hoursError) {
              return JSON.stringify({
                error: hoursError,
                error_code: 'INVALID_ARGS',
                next_step: 'Corrige el horario especial y vuelve a proponer.',
              });
            }
            const created: any =
              await providerScheduleService.createException(
                providerId,
                validated.dto,
              );
            return JSON.stringify({
              excepcion_creada: {
                exception_id: created?.id ?? null,
                provider_id: providerId,
                fecha: validated.dto.date,
              },
              ...(await readBack(
                async () =>
                  (await providersService.findOne(providerId)).exceptions.find(
                    (row) => row.id === created?.id,
                  ),
                (saved) => ({
                  exception_id: saved.id,
                  fecha: saved.date,
                  no_disponible: saved.is_unavailable,
                  desde: saved.custom_start_time ?? null,
                  hasta: saved.custom_end_time ?? null,
                }),
                'Reservas en el panel',
              )),
            });
          }
          // remove_exception
          const exceptionId = Number(args.exception_id);
          if (!Number.isFinite(exceptionId) || exceptionId < 1) {
            return JSON.stringify({
              error: `exception_id inválido: "${args.exception_id}".`,
              error_code: 'INVALID_ARGS',
              next_step: 'Revisa las excepciones del prestador en Reservas en el panel y pasa exception_id.',
            });
          }
          await providerScheduleService.deleteException(
            exceptionId,
            providerId,
          );
          return JSON.stringify({
            excepcion_eliminada: { exception_id: exceptionId },
            nota: 'El día vuelve a regirse por el horario semanal normal.',
            ...confirmGone(await readSavedProvider(providerId, (saved) => ({
              exception_id: exceptionId,
              existe: (saved.exceptions ?? []).some(
                (row: any) => row.id === exceptionId,
              ),
            }))),
          });
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo aplicar el cambio: ${toolErrorMessage(error)}`,
            // Every action checks first and saves in one step.
            ...refusedCode(error),
            next_step: 'Revisa en el panel de Reservas qué quedó guardado y confirma los ids del prestador, el servicio o la excepción.',
          });
        }
      },
    },
  ];
}
