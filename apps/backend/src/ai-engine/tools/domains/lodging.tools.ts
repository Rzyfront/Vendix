import { randomUUID } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisteredTool, ToolExecutionContext, ToolPreview } from '../interfaces/tool.interface';
import { LodgingBookingEngineService } from '../../../domains/store/hospitality/reservations/booking-engine/booking-engine.service';
import { BookingSearchDto } from '../../../domains/store/hospitality/reservations/booking-engine/booking-engine.dto';
import { LodgingReservationsService } from '../../../domains/store/hospitality/reservations/reservations.service';
import { LodgingDepositsService } from '../../../domains/store/hospitality/reservations/deposits/deposits.service';
import {
  LodgingGuestMessagesJob,
  PrecheckinArrival,
} from '../../../domains/store/hospitality/reservations/guest-messages/guest-messages.job';
import { formatShortDate } from '../../../domains/store/hospitality/reservations/stay-dates';
import { toolErrorMessage } from '../tool-error-guide';
import { pageParameters, pageRows } from '../tool-page';
import { readBack } from './read-back';

export interface LodgingToolDeps {
  bookingEngine: Pick<LodgingBookingEngineService, 'search'>;
  reservations: Pick<LodgingReservationsService, 'create' | 'findOne'>;
  /** Full name of a customer of the current store, or null when it is not one. */
  findCustomerName: (customer_id: number) => Promise<string | null>;
  deposits: Pick<LodgingDepositsService, 'summary' | 'createLink'>;
  /** Reservation of the current store by its number ("RES-0031"), or null. */
  findReservation: (
    reservation_number: string,
  ) => Promise<{ id: number; reservation_number: string; guest_name: string } | null>;
  guestMessages: Pick<LodgingGuestMessagesJob, 'precheckinArrivals' | 'sendPrecheckinNow'>;
}

type SearchResult = Awaited<ReturnType<LodgingBookingEngineService['search']>>;
type SearchRoomType = SearchResult['room_types'][number];

const NEW_STAY = 'Nueva reserva de hotel';

const isoDay = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString().slice(0, 10) : null;

function searchDto(args: Record<string, unknown>): BookingSearchDto | null {
  const dto = plainToInstance(
    BookingSearchDto,
    {
      arrival_date: args.arrival_date,
      departure_date: args.departure_date,
      adults: args.adults,
      children: args.children ?? 0,
    },
    { enableImplicitConversion: true },
  );
  return validateSync(dto).length > 0 ? null : dto;
}

const INVALID_STAY_STEP =
  'Pide llegada y salida en formato YYYY-MM-DD y al menos 1 adulto (máximo 30 adultos y 30 niños).';

/** "doble" picks "Doble"; "doble" with "Doble" and "Doble superior" picks the exact one. */
function pickRoomType(
  types: SearchRoomType[],
  wanted: string,
): { type: SearchRoomType } | { error: string } {
  const key = wanted.trim().toLocaleLowerCase('es');
  const names = types.map((t) => t.name).join(', ');
  const exact = types.filter((t) => t.name.toLocaleLowerCase('es') === key);
  const matches = exact.length ? exact : types.filter((t) => t.name.toLocaleLowerCase('es').includes(key));
  if (matches.length === 1) return { type: matches[0] };
  if (!types.length) return { error: 'Ningún tipo de habitación activo admite esa cantidad de huéspedes.' };
  return matches.length === 0
    ? { error: `No hay un tipo de habitación "${wanted}" para esos huéspedes. Tipos disponibles: ${names}.` }
    : { error: `"${wanted}" coincide con varios tipos: ${matches.map((t) => t.name).join(', ')}. Pide cuál.` };
}

function formatMoney(amount: string, currency: string): string {
  const value = Number(amount);
  return `${currency === 'COP' ? '$' : `${currency} `}${value.toLocaleString('es-CO', { maximumFractionDigits: 2 })}`;
}

interface PlannedStay {
  dto: BookingSearchDto;
  customer_id: number;
  customer_name: string;
  result: SearchResult;
  type: SearchRoomType;
}

/**
 * Resolves the stay the receptionist asked for: the room type by name, the
 * guest of this store and the same quote the booking screens show. Run by
 * both the preview and the handler, so the apply re-verifies everything.
 */
async function planStay(
  deps: LodgingToolDeps,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<PlannedStay | { error: string; next_step?: string }> {
  if (!context.store_id) {
    return { error: 'Sin tienda en contexto: las reservas siempre son de un hotel.' };
  }
  const dto = searchDto(args);
  if (!dto) return { error: 'Datos de la estadía inválidos.', next_step: INVALID_STAY_STEP };
  const customer_id = Number(args.customer_id);
  if (!Number.isInteger(customer_id) || customer_id <= 0) {
    return { error: 'Falta el huésped titular.', next_step: 'Búscalo con find_customer y usa su id.' };
  }
  const customer_name = await deps.findCustomerName(customer_id);
  if (!customer_name) {
    return {
      error: 'Ese huésped no es cliente de este hotel.',
      next_step: 'Búscalo con find_customer o créalo primero.',
    };
  }
  // The guest's allotment counts as in the reservation form; `create` stays the final judge.
  const result = await deps.bookingEngine.search(dto, { customer_id, with_images: false });
  const picked = pickRoomType(result.room_types, String(args.room_type ?? ''));
  if ('error' in picked) {
    return {
      error: picked.error,
      next_step: 'Mira los tipos disponibles en esas fechas con quote_lodging_availability.',
    };
  }
  return { dto, customer_id, customer_name, result, type: picked.type };
}

type DepositSummary = Awaited<ReturnType<LodgingDepositsService['summary']>>;

const DEPOSIT_LINK = 'Link de pago del depósito';

interface PlannedDepositLink {
  reservation_id: number;
  reservation_number: string;
  guest_name: string;
  summary: DepositSummary;
  /** Amount of the new link, or null when an unpaid link already covers the deposit. */
  amount: number | null;
  open_link: { amount: number; checkout_url: string } | null;
}

/**
 * H9.3 — what the deposit link of a reservation should charge: the amount the
 * receptionist named, or what the deposit still lacks once the unpaid links
 * are counted. Run by the preview and the handler, so the apply re-checks.
 */
async function planDepositLink(
  deps: LodgingToolDeps,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<PlannedDepositLink | { error: string; next_step?: string }> {
  if (!context.store_id) {
    return { error: 'Sin tienda en contexto: los depósitos siempre son de un hotel.' };
  }
  const number = String(args.reservation_number ?? '').trim();
  if (!number) {
    return { error: 'Falta el número de la reserva.', next_step: 'Pide el número de la reserva (por ejemplo RES-0031).' };
  }
  let amount: number | null = null;
  if (args.amount !== undefined && args.amount !== null && args.amount !== '') {
    amount = Number(args.amount);
    if (!Number.isFinite(amount) || amount <= 0 || Math.abs(Math.round(amount * 100) - amount * 100) > 1e-6) {
      return {
        error: 'El monto del depósito debe ser mayor a cero y con máximo 2 decimales.',
        next_step: 'Pide el monto a la persona u omite amount para cobrar lo que falta.',
      };
    }
  }
  const reservation = await deps.findReservation(number);
  if (!reservation) {
    return {
      error: `No encontré la reserva ${number} en este hotel.`,
      next_step: 'Confirma el número de la reserva con la persona.',
    };
  }
  const summary = await deps.deposits.summary(reservation.id);
  if (!summary.can_collect) {
    return {
      error: `La reserva ${reservation.reservation_number} ya no admite depósitos.`,
      next_step: 'Revisa su estado en Reservas; si el huésped ya ingresó, el pago se registra en el folio.',
    };
  }
  const unpaid = summary.movements.filter(
    (row) => row.kind === 'received' && row.status === 'pending' && row.method === 'wompi_link' && row.checkout_url,
  );
  const open = unpaid.length ? unpaid[unpaid.length - 1] : null;
  const open_link = open ? { amount: open.amount, checkout_url: open.checkout_url as string } : null;
  if (amount === null) {
    const unpaidTotal = unpaid.reduce((sum, row) => sum + row.amount, 0);
    const lacking = Math.round((Number(summary.pending) - unpaidTotal) * 100) / 100;
    if (lacking <= 0) {
      if (!open_link) {
        return {
          error: `La reserva ${reservation.reservation_number} no tiene depósito pendiente.`,
          next_step: 'Si el huésped quiere abonar más, pide el monto.',
        };
      }
    } else {
      amount = lacking;
    }
  }
  return {
    reservation_id: reservation.id,
    reservation_number: reservation.reservation_number,
    guest_name: reservation.guest_name,
    summary,
    amount,
    open_link,
  };
}

const PRECHECKIN = 'Pre check-in de las llegadas';
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

interface PlannedPrecheckin {
  arrival_date: string;
  /** Pending online check-in and with email: the ones that get it. */
  to_send: PrecheckinArrival[];
  without_email: PrecheckinArrival[];
  completed: PrecheckinArrival[];
  /** More arrivals than one request lists; only the first ones are shown and sent. */
  truncated: boolean;
}

/**
 * H9.4 — who gets the online check-in link among the confirmed arrivals of a
 * date (tomorrow by default). Run by the preview and the handler, so the
 * apply re-checks the list.
 */
async function planPrecheckin(
  deps: LodgingToolDeps,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<PlannedPrecheckin | { error: string; next_step?: string }> {
  if (!context.store_id) {
    return { error: 'Sin tienda en contexto: las llegadas siempre son de un hotel.' };
  }
  const raw = args.arrival_date === undefined || args.arrival_date === null ? '' : String(args.arrival_date).trim();
  if (raw && (!DATE_ONLY.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00.000Z`)))) {
    return { error: 'La fecha de llegada no es válida.', next_step: 'Pide la fecha de llegada en formato YYYY-MM-DD.' };
  }
  const found = await deps.guestMessages.precheckinArrivals(raw || undefined);
  const day = formatShortDate(found.arrival_date);
  if (found.arrival_date < found.today) {
    return {
      error: `El ${day} ya pasó: el pre check-in se envía antes de la llegada.`,
      next_step: 'Pide una fecha de llegada de hoy en adelante.',
    };
  }
  if (!found.has_link) {
    return {
      error: 'El enlace de pre check-in necesita la tienda en línea del hotel activa.',
      next_step: 'Pide activar el dominio de la tienda en línea en Configuración.',
    };
  }
  const pending = found.arrivals.filter((a) => !a.precheckin_done);
  const plan: PlannedPrecheckin = {
    arrival_date: found.arrival_date,
    to_send: pending.filter((a) => a.email),
    without_email: pending.filter((a) => !a.email),
    completed: found.arrivals.filter((a) => a.precheckin_done),
    truncated: found.truncated,
  };
  if (!found.arrivals.length) {
    return {
      error: `No hay llegadas confirmadas para el ${day}.`,
      next_step: 'Pregunta por otra fecha o revisa las reservas en la pantalla de Reservas.',
    };
  }
  if (!plan.to_send.length) {
    const reasons = [
      plan.completed.length ? `${plan.completed.length} ya completaron el pre check-in` : '',
      plan.without_email.length
        ? `sin correo: ${plan.without_email.map((a) => a.reservation_number).join(', ')}`
        : '',
    ].filter(Boolean);
    return {
      error: `No hay a quién enviarle el pre check-in del ${day} (${reasons.join('; ')}).`,
      next_step: plan.without_email.length ? 'Agrega el correo del huésped en su reserva.' : undefined,
    };
  }
  return plan;
}

function guidedError(error: string, nextStep?: string): string {
  return JSON.stringify({ error, ...(nextStep ? { next_step: nextStep } : {}) });
}

/**
 * Hospitality Suite (H9.1) — Vexi quotes a stay without opening the rack.
 *
 * Read-only. It runs the same search the hotel's booking engine shows
 * (`LodgingBookingEngineService.search`, H6.6), which prices every room type
 * with the desk quote (`LodgingReservationsService.quote`: default rate plan
 * or base price, availability and H2.3 restrictions). So the answer matches
 * what the screens show, and the store scoping comes from the same service.
 */
export function createLodgingTools(deps: LodgingToolDeps): RegisteredTool[] {
  const { bookingEngine, reservations } = deps;

  return [
    {
      name: 'quote_lodging_availability',
      version: '1',
      domain: 'lodging',
      readOnly: true,
      description:
        'Cotiza una estadía de hotel sin reservar nada. Úsala para «¿tengo dobles del 10 al 13 para 2 adultos y cuánto cuesta?». No la uses para crear la reserva (book_lodging_stay) ni para citas o turnos de servicios (check_booking_availability). No tiene requisitos. Devuelve por tipo de habitación que les cabe cuántas hay libres, total de la estadía, promedio por noche, anticipo al reservar, política de cancelación y por qué no se puede vender (por ejemplo estancia mínima). Para «dobles» o «suites» filtra por el nombre del tipo en la respuesta.',
      parameters: {
        type: 'object',
        properties: {
          arrival_date: { type: 'string', description: 'Llegada (YYYY-MM-DD).' },
          departure_date: {
            type: 'string',
            description: 'Salida (YYYY-MM-DD), el día en que se va: "del 10 al 13" son 3 noches.',
          },
          adults: { type: 'number', description: 'Adultos (mínimo 1).' },
          children: { type: 'number', description: 'Niños (por defecto 0).' },
          ...pageParameters(30),
        },
        required: ['arrival_date', 'departure_date', 'adults'],
      },
      requiredPermissions: ['store:lodging:reservations:read'],
      discovery: {
        synonyms: ['disponibilidad hotel', 'cotizar habitación', 'tarifa estadía', 'cupo habitaciones'],
        examples: [
          {
            intent: '¿Tengo dobles del 10 al 13 para 2 adultos y cuánto cuesta?',
            arguments: { arrival_date: '2026-11-10', departure_date: '2026-11-13', adults: 2 },
          },
        ],
      },
      handler: async (args, context) => {
        if (!context.store_id) {
          return guidedError('Sin tienda en contexto: la disponibilidad siempre es de un hotel.');
        }
        const dto = searchDto(args);
        if (!dto) {
          return guidedError('Datos de la estadía inválidos.', INVALID_STAY_STEP);
        }
        try {
          const result = await bookingEngine.search(dto, { with_images: false });
          const paged = pageRows(result.room_types, args, 30);
          return JSON.stringify({
            arrival_date: result.arrival_date,
            departure_date: result.departure_date,
            nights: result.nights,
            currency: result.currency,
            ...paged.page,
            room_types: paged.rows.map((type) => ({
              name: type.name,
              available_rooms: type.available,
              can_sell: type.bookable,
              reason_not_sellable: type.unavailable_reason,
              total_amount: type.total_amount,
              nightly_average: type.nightly_average,
              amount_due_now: type.amount_due_now,
              rate_plan: type.rate_plan?.name ?? null,
              cancellation_policy: type.cancellation_policy,
              max_adults: type.max_adults,
              max_children: type.max_children,
            })),
            ...(result.room_types.length === 0
              ? { note: 'Ningún tipo de habitación activo admite esa cantidad de huéspedes.' }
              : {}),
          });
        } catch (error) {
          return guidedError(toolErrorMessage(error));
        }
      },
    },
    /**
     * H9.2 — "resérvale la doble a Juan Pérez". The preview is the proposal
     * the receptionist confirms: guest, dates, room type, total, deposit due
     * now and cancellation policy, from the same quote as H9.1. Nothing is
     * created until "Confirmar"; the handler re-runs the quote and books
     * through `LodgingReservationsService.create` (availability lock,
     * restrictions, policy snapshot), the same path as the reservation form.
     */
    {
      name: 'book_lodging_stay',
      version: '1',
      domain: 'lodging',
      description:
        'Crea una reserva de hotel confirmada de UNA habitación para un huésped. Úsala para «resérvale la doble a Juan Pérez del 10 al 13». No la uses para solo cotizar (quote_lodging_availability) ni para citas o turnos de servicios (manage_bookings). Requiere antes cotizar con quote_lodging_availability y que el huésped ya sea cliente del hotel (find_customer da su id). La persona confirma la propuesta con total, anticipo y política de cancelación; si no hay cupo o hay una restricción como estancia mínima, no se reserva. Devuelve número de reserva, huésped, habitación, fechas, total y anticipo.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: { type: 'number', description: 'Huésped titular (id de find_customer).' },
          room_type: {
            type: 'string',
            description: 'Nombre del tipo de habitación tal como lo devuelve quote_lodging_availability (por ejemplo "Doble").',
          },
          arrival_date: { type: 'string', description: 'Llegada (YYYY-MM-DD).' },
          departure_date: {
            type: 'string',
            description: 'Salida (YYYY-MM-DD), el día en que se va: "del 10 al 13" son 3 noches.',
          },
          adults: { type: 'number', description: 'Adultos (mínimo 1).' },
          children: { type: 'number', description: 'Niños (por defecto 0).' },
          notes: { type: 'string', description: 'Nota para recepción. Opcional.' },
        },
        required: ['customer_id', 'room_type', 'arrival_date', 'departure_date', 'adults'],
      },
      requiredPermissions: ['store:lodging:reservations:write'],
      requiresConfirmation: true,
      discovery: {
        synonyms: ['reservar habitación', 'crear reserva hotel', 'apartar habitación', 'reservarle al huésped'],
        examples: [
          {
            intent: 'Resérvale la doble a Juan Pérez del 10 al 13 para 2 adultos',
            arguments: {
              customer_id: 42,
              room_type: 'Doble',
              arrival_date: '2026-11-10',
              departure_date: '2026-11-13',
              adults: 2,
            },
          },
        ],
      },
      preview: async (args, context): Promise<ToolPreview> => {
        let plan: Awaited<ReturnType<typeof planStay>>;
        try {
          plan = await planStay(deps, args, context);
        } catch (error) {
          return { status: 'error', target: NEW_STAY, changes: [], message: toolErrorMessage(error), domain: 'lodging' };
        }
        if ('error' in plan) {
          return { status: 'error', target: NEW_STAY, changes: [], message: plan.error, domain: 'lodging' };
        }
        const { dto, result, type, customer_name } = plan;
        const money = (amount: string) => formatMoney(amount, result.currency);
        const guests = `${dto.adults} adulto${dto.adults === 1 ? '' : 's'}${
          dto.children ? ` y ${dto.children} niño${dto.children === 1 ? '' : 's'}` : ''
        }`;
        return {
          status: type.bookable ? 'ok' : 'error',
          target: `Reserva de ${customer_name}`,
          domain: 'lodging',
          changes: [
            { field: 'room_type', label: 'Habitación', from: null, to: type.name },
            {
              field: 'stay',
              label: 'Estadía',
              from: null,
              to: `${result.arrival_date} al ${result.departure_date} · ${result.nights} noche${result.nights === 1 ? '' : 's'}`,
            },
            { field: 'guests', label: 'Huéspedes', from: null, to: guests },
            { field: 'total_amount', label: 'Total', from: null, to: money(type.total_amount) },
            { field: 'amount_due_now', label: 'Anticipo al reservar', from: null, to: money(type.amount_due_now) },
            {
              field: 'cancellation_policy',
              label: 'Política de cancelación',
              from: null,
              to: type.cancellation_policy ?? 'Sin política de cancelación',
            },
          ],
          ...(type.bookable ? {} : { message: `No se puede reservar: ${type.unavailable_reason}.` }),
        };
      },
      handler: async (args, context) => {
        try {
          const plan = await planStay(deps, args, context);
          if ('error' in plan) return guidedError(plan.error, plan.next_step);
          const { dto, type, result } = plan;
          if (!type.bookable) {
            return guidedError(
              `No se puede reservar ${type.name}: ${type.unavailable_reason}.`,
              'Ofrece otras fechas u otro tipo con quote_lodging_availability.',
            );
          }
          const reservation = await reservations.create({
            arrival_date: dto.arrival_date,
            departure_date: dto.departure_date,
            customer_id: plan.customer_id,
            rooms: [
              {
                unit_type_id: type.id,
                adults: dto.adults,
                children: dto.children ?? 0,
                ...(type.rate_plan ? { rate_plan_id: type.rate_plan.id } : {}),
              },
            ],
            ...(args.notes ? { notes: String(args.notes).trim().slice(0, 1000) } : {}),
          });
          return JSON.stringify({
            reservation_number: reservation.reservation_number,
            guest: plan.customer_name,
            room_type: type.name,
            arrival_date: result.arrival_date,
            departure_date: result.departure_date,
            nights: result.nights,
            total_amount: reservation.total_amount.toString(),
            amount_due_now: type.amount_due_now,
            cancellation_policy: type.cancellation_policy,
            status: 'Confirmada',
            ...(await readBack(
              () => reservations.findOne(reservation.id),
              (saved) => ({
                numero: saved.reservation_number,
                estado: saved.status,
                llegada: isoDay(saved.arrival_date),
                salida: isoDay(saved.departure_date),
                total: saved.total_amount == null ? null : Number(saved.total_amount),
                habitaciones: saved.rooms?.map((room) => room.unit_type?.name ?? null),
              }),
              'la pantalla de Reservas',
            )),
          });
        } catch (error) {
          return guidedError(toolErrorMessage(error));
        }
      },
    },
    /**
     * H9.3 — "dame el link del depósito de la RES-0031". The preview shows the
     * guest, the amount and what the deposit requires; once confirmed it runs
     * the same "Cobrar depósito → Link Wompi" path as the reservation screen
     * (`LodgingDepositsService.createLink`: cap under the reservation lock,
     * single-use link), and Wompi's confirmation credits the deposit (H3.5).
     * An unpaid link that already covers the deposit is handed back instead
     * of creating a second one.
     */
    {
      name: 'create_lodging_deposit_link',
      version: '1',
      domain: 'lodging',
      description:
        'Genera el link de pago en línea (Wompi) del depósito de una reserva de hotel para enviárselo al huésped. Úsala para «dame el link del depósito de la RES-0031». No la uses para registrar un pago ya recibido ni para cobrar a un huésped que ya está en casa, que se hace en el folio de la reserva. Requiere una reserva que aún admita depósitos (sin ingreso del huésped) y Wompi configurado. La persona confirma; cobra lo que falta del depósito u otro monto que pida, y si ya hay un link sin pagar que lo cubre, devuelve ese. Devuelve el link y el monto; el depósito aparece cuando el huésped paga.',
      parameters: {
        type: 'object',
        properties: {
          reservation_number: { type: 'string', description: 'Número de la reserva (por ejemplo "RES-0031").' },
          amount: {
            type: 'number',
            description: 'Monto del link en pesos. Opcional: por defecto, lo que le falta al depósito.',
          },
        },
        required: ['reservation_number'],
      },
      requiredPermissions: ['store:lodging:folio:close'],
      requiresConfirmation: true,
      discovery: {
        synonyms: ['link de pago depósito', 'cobrar anticipo reserva', 'link wompi reserva', 'enlace de pago hotel'],
        examples: [
          {
            intent: 'Genérame el link de pago del depósito de la reserva RES-0031',
            arguments: { reservation_number: 'RES-0031' },
          },
        ],
      },
      preview: async (args, context): Promise<ToolPreview> => {
        let plan: Awaited<ReturnType<typeof planDepositLink>>;
        try {
          plan = await planDepositLink(deps, args, context);
        } catch (error) {
          return { status: 'error', target: DEPOSIT_LINK, changes: [], message: toolErrorMessage(error), domain: 'lodging' };
        }
        if ('error' in plan) {
          return { status: 'error', target: DEPOSIT_LINK, changes: [], message: plan.error, domain: 'lodging' };
        }
        const { summary, amount, open_link } = plan;
        // Deposit links are Wompi links, charged in COP (`LodgingDepositsService.createLink`).
        const money = (value: number | string) => formatMoney(String(value), 'COP');
        const target = `Depósito de la reserva ${plan.reservation_number}`;
        if (amount === null) {
          return {
            status: 'error',
            target,
            changes: [],
            message: `Ya hay un link sin pagar por ${money(open_link!.amount)}: ${open_link!.checkout_url}. Envíale ese al huésped.`,
            domain: 'lodging',
          };
        }
        const required = summary.required.percent
          ? `${summary.required.percent} % · ${money(summary.required.amount)}`
          : money(summary.required.amount);
        return {
          status: open_link ? 'warning' : 'ok',
          target,
          domain: 'lodging',
          changes: [
            { field: 'guest', label: 'Huésped', from: null, to: plan.guest_name },
            { field: 'required', label: 'Depósito requerido', from: null, to: required },
            { field: 'received', label: 'Depósito recibido', from: null, to: money(summary.received) },
            { field: 'amount', label: 'Monto del link', from: null, to: money(amount) },
          ],
          message: open_link
            ? `Ya hay otro link sin pagar por ${money(open_link.amount)}; este se suma.`
            : 'Link de un solo uso. El depósito se registra cuando el huésped pague.',
        };
      },
      handler: async (args, context) => {
        try {
          const plan = await planDepositLink(deps, args, context);
          if ('error' in plan) return guidedError(plan.error, plan.next_step);
          if (plan.amount === null) {
            return JSON.stringify({
              reservation_number: plan.reservation_number,
              guest: plan.guest_name,
              amount: plan.open_link!.amount,
              payment_link: plan.open_link!.checkout_url,
              note: 'Ya existía este link sin pagar; no se creó otro.',
              applied: false,
            });
          }
          const before = new Set(plan.summary.movements.map((row) => row.id));
          const summary = await deps.deposits.createLink(plan.reservation_id, {
            amount: plan.amount,
            request_id: randomUUID(),
          });
          const created = summary.movements.find(
            (row) => !before.has(row.id) && row.method === 'wompi_link' && row.status === 'pending',
          );
          if (!created?.checkout_url) {
            return guidedError('No se pudo crear el link de pago.', 'Revisa la reserva en la pantalla de Reservas antes de crear otro.');
          }
          return JSON.stringify({
            reservation_number: plan.reservation_number,
            guest: plan.guest_name,
            amount: created.amount,
            payment_link: created.checkout_url,
            note: 'El depósito aparece en la reserva cuando el huésped pague.',
            ...(await readBack(
              async () => {
                const saved = await deps.deposits.summary(plan.reservation_id);
                return saved.movements.find((row) => row.id === created.id);
              },
              (saved) => ({
                deposito_id: saved.id,
                estado: saved.status,
                monto: saved.amount == null ? null : Number(saved.amount),
                metodo: saved.method_label ?? saved.method,
              }),
              'la pantalla de Reservas',
            )),
          });
        } catch (error) {
          return guidedError(toolErrorMessage(error));
        }
      },
    },
    /**
     * H9.4 — "mándale el pre check-in a las llegadas de mañana". The preview
     * lists who gets the email; once confirmed it sends the same pre-arrival
     * email of H8.2 (with the H8.1 online check-in link) and answers how many
     * went out. Already pre-registered guests and guests without email are
     * left out and named.
     */
    {
      name: 'send_lodging_precheckin',
      version: '1',
      domain: 'lodging',
      description:
        'Envía por correo el enlace de pre check-in a las llegadas confirmadas de una fecha que aún no lo completaron. Úsala para «mándale el pre check-in a las llegadas de mañana». No la uses para campañas o promociones (send_crm_campaign) ni para las citas de servicios (manage_bookings). Requiere la tienda en línea del hotel activa, una fecha que no haya pasado (por defecto mañana) y huéspedes con correo. La persona ve la lista y confirma antes de enviar. Devuelve cuántos correos salieron, cuáles no, y las reservas sin correo. El check-in de una habitación de hotel no se activa en la configuración: se hace en Recepción, con la reserva confirmada y el titular registrado en Huéspedes.',
      parameters: {
        type: 'object',
        properties: {
          arrival_date: {
            type: 'string',
            description: 'Fecha de llegada (YYYY-MM-DD). Opcional: por defecto, mañana.',
          },
        },
      },
      requiredPermissions: ['store:lodging:front_desk:operate'],
      requiresConfirmation: true,
      discovery: {
        synonyms: ['pre check-in', 'pre registro huéspedes', 'registro en línea llegadas', 'check-in online correo'],
        examples: [
          { intent: 'Mándale el pre check-in a las llegadas de mañana', arguments: {} },
          { intent: 'Envía el pre registro a los que llegan el 12 de noviembre', arguments: { arrival_date: '2026-11-12' } },
        ],
      },
      preview: async (args, context): Promise<ToolPreview> => {
        let plan: Awaited<ReturnType<typeof planPrecheckin>>;
        try {
          plan = await planPrecheckin(deps, args, context);
        } catch (error) {
          return { status: 'error', target: PRECHECKIN, changes: [], message: toolErrorMessage(error), domain: 'lodging' };
        }
        if ('error' in plan) {
          return { status: 'error', target: PRECHECKIN, changes: [], message: plan.error, domain: 'lodging' };
        }
        const resent = plan.to_send.filter((a) => a.reminder_sent).length;
        const notes = [
          `Se enviarán ${plan.to_send.length} correo(s) con el enlace de pre check-in.`,
          plan.without_email.length
            ? `Sin correo, no se envía: ${plan.without_email.map((a) => `${a.reservation_number} (${a.guest_name})`).join(', ')}.`
            : '',
          plan.completed.length ? `Ya completaron el pre check-in: ${plan.completed.length}.` : '',
          resent ? `${resent} ya habían recibido el recordatorio automático; se les reenvía.` : '',
          plan.truncated ? `Hay más llegadas: se muestran y envían solo las primeras ${plan.to_send.length + plan.without_email.length + plan.completed.length}.` : '',
        ].filter(Boolean);
        return {
          status: plan.without_email.length || resent || plan.truncated ? 'warning' : 'ok',
          target: `Pre check-in de las llegadas del ${formatShortDate(plan.arrival_date)}`,
          domain: 'lodging',
          changes: plan.to_send.map((a) => ({
            field: a.reservation_number,
            label: `${a.reservation_number} · ${a.guest_name}`,
            from: null,
            to: a.email,
          })),
          message: notes.join(' '),
        };
      },
      handler: async (args, context) => {
        try {
          const plan = await planPrecheckin(deps, args, context);
          if ('error' in plan) return guidedError(plan.error, plan.next_step);
          const { sent, failed } = await deps.guestMessages.sendPrecheckinNow(
            plan.to_send.map((a) => a.reservation_id),
          );
          const day = formatShortDate(plan.arrival_date);
          // Quien ya tenía un envío registrado no prueba que saliera este.
          const resent = new Set(
            plan.to_send.filter((a) => a.reminder_sent).map((a) => a.reservation_number),
          );
          const provable = sent.filter((n) => !resent.has(n));
          return JSON.stringify({
            arrival_date: plan.arrival_date,
            sent: sent.length,
            sent_to: sent,
            not_sent: failed,
            without_email: plan.without_email.map((a) => a.reservation_number),
            already_completed: plan.completed.length,
            ...(plan.truncated ? { truncated: true } : {}),
            ...(sent.length === 0 ? { applied: false } : {}),
            summary: `Salieron ${sent.length} de ${plan.to_send.length} correo(s) de pre check-in para las llegadas del ${day}.`,
            ...(failed.length ? { next_step: 'A los que no salieron se les puede enviar el enlace desde la reserva.' } : {}),
            // El servicio guarda cada envío: se relee ese registro.
            ...(sent.length
              ? await readBack(
                  async () =>
                    provable.length
                      ? deps.guestMessages.precheckinArrivals(plan.arrival_date)
                      : null,
                  ({ arrivals }) => {
                    const recorded = arrivals
                      .filter((a) => a.reminder_sent && provable.includes(a.reservation_number))
                      .map((a) => a.reservation_number);
                    return {
                      envios_registrados: recorded.length,
                      sin_registro: provable.filter((n) => !recorded.includes(n)),
                      reenvios_sin_comprobar: sent.filter((n) => resent.has(n)),
                    };
                  },
                  'la pantalla de Reservas',
                )
              : {}),
          });
        } catch (error) {
          return guidedError(toolErrorMessage(error));
        }
      },
    },
  ];
}
