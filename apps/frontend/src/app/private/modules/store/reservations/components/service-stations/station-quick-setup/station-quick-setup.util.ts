import type { ServiceStation, StationBookingOfferInput, StationRentalRules, StationRules, StationType } from '../service-stations.service';
import { formatBlock } from '../station-rental-form/station-rental-form.component';

/** QUI-1413: what the store answers about how a station is booked. */
export interface StationOfferForm {
  /** null = not answered yet (a new station, or one that is booked today with a service linked by hand). */
  enabled: boolean | null;
  /** Empty = the station name (a group keeps the name it has). */
  name: string;
  description: string;
  imageUrl: string | null;
  imageChanged: boolean;
  durationMinutes: number | null;
  online: boolean;
  /** Another station that is the same; null = it is the only one of its kind. */
  joinStationId: number | null;
}

export type StationCharge = 'time' | 'fixed' | 'none';
export type StationBookingMoney = 'none' | 'full' | 'partial' | 'consumable';

export const EMPTY_OFFER: StationOfferForm = {
  enabled: null,
  name: '',
  description: '',
  imageUrl: null,
  imageChanged: false,
  durationMinutes: 60,
  online: true,
  joinStationId: null,
};

/** Services linked by hand that are booked today: the station is reserved with them, not with its own. */
export function manualBookingServices(station: ServiceStation | null): string[] {
  if (!station || station.booking_service?.enabled) return [];
  return (station.services ?? [])
    .filter((item) => item.product?.requires_booking && item.product_id !== station.booking_product_id)
    .map((item) => item.product!.name);
}

export function offerFrom(station: ServiceStation): StationOfferForm {
  const service = station.booking_service;
  // Saying «Llegan sin reserva» of a station that is booked by hand would not be true: it stays unanswered.
  const unused = manualBookingServices(station).length ? null : false;
  if (!service) return { ...EMPTY_OFFER, enabled: unused };
  const grouped = service.group_stations.length > 0;
  return {
    enabled: service.enabled || unused,
    // The name field stays empty while the service simply follows its station.
    name: !grouped && service.name === station.name ? '' : service.name,
    description: service.description ?? '',
    imageUrl: service.image_url,
    imageChanged: false,
    durationMinutes: service.duration_minutes,
    online: service.online,
    joinStationId: service.group_stations[0]?.id ?? null,
  };
}

/**
 * The station whose price, tax and conditions this one takes when saving: the chosen equal station, while they
 * are not in the same group yet. Null once they share the service: then a change reaches all of them.
 */
export function joiningStation(offer: StationOfferForm, stationId: number | null, stations: readonly ServiceStation[]): ServiceStation | null {
  if (!offer.enabled || offer.joinStationId === null) return null;
  const chosen = stations.find((station) => station.id === offer.joinStationId);
  const own = stations.find((station) => station.id === stationId)?.booking_service?.product_id;
  return chosen && chosen.booking_service?.product_id !== own ? chosen : null;
}

/** Body of the save; undefined for a station that was never booked this way and stays so: nothing about it changes. */
export function offerPayload(offer: StationOfferForm, initial?: StationOfferForm): StationBookingOfferInput | undefined {
  if (!offer.enabled) return initial?.enabled ? { enabled: false } : undefined;
  const joinChanged = offer.joinStationId !== (initial?.joinStationId ?? null);
  return {
    enabled: true,
    name: offer.name.trim() || null,
    description: offer.description.trim() || null,
    ...(offer.imageChanged ? { image_url: offer.imageUrl } : {}),
    ...(offer.durationMinutes ? { duration_minutes: offer.durationMinutes } : {}),
    online: offer.online,
    ...(joinChanged ? { join_station_id: offer.joinStationId } : {}),
  };
}

export function chargeOf(rental: StationRentalRules): StationCharge {
  if (rental.rental_block_minutes == null) return 'none';
  return rental.pricing_mode;
}

/** Same reading the backend does: with a rental, a deposit is its minimum payment; without one, it is consumable. */
export function moneyOf(rental: StationRentalRules, rules: StationRules): StationBookingMoney {
  if (chargeOf(rental) === 'none') return rules.deposit_policy === 'required' ? 'consumable' : 'none';
  if (rental.booking_prepay_mode === 'full') return 'full';
  if (rental.booking_prepay_mode === 'partial' || rules.deposit_policy === 'required') return 'partial';
  return 'none';
}

export interface StationMoneyRules {
  rental: StationRentalRules;
  rules: StationRules;
}

const NO_PREPAY = { booking_prepay_mode: 'none', booking_prepay_percent: null, booking_prepay_amount: null } as const;
const NO_DEPOSIT = { deposit_policy: 'none', deposit_amount: null, deposit_amount_mode: 'fixed', deposit_percent: null } as const;

/** «¿Se cobra por tiempo, un valor fijo o nada?» The money asked to book is cleared when it stops making sense. */
export function withCharge(current: StationMoneyRules, charge: StationCharge, durationMinutes: number | null): StationMoneyRules {
  if (charge === chargeOf(current.rental)) return current;
  if (charge === 'none') {
    return {
      rental: { ...current.rental, ...NO_PREPAY, rental_block_minutes: null, rental_block_price: null, pricing_mode: current.rules.inherits_type_rules ? current.rental.pricing_mode : 'time' },
      rules: moneyOf(current.rental, current.rules) === 'none' ? current.rules : { ...current.rules, ...NO_DEPOSIT },
    };
  }
  const wasFree = chargeOf(current.rental) === 'none';
  const block = charge === 'fixed' ? Math.min(durationMinutes ?? 60, 1440) : 60;
  return {
    rental: {
      ...current.rental,
      pricing_mode: charge,
      rental_block_minutes: wasFree || charge === 'fixed' ? block : current.rental.rental_block_minutes,
      rental_block_unit: (wasFree || charge === 'fixed' ? block : current.rental.rental_block_minutes) === 1440 ? 'day' : 'hour',
    },
    rules: wasFree && current.rules.deposit_policy === 'required' ? { ...current.rules, ...NO_DEPOSIT } : current.rules,
  };
}

/** «¿Se pide dinero para reservar?» Only one rule stays on, so nobody is asked twice. */
export function withMoney(current: StationMoneyRules, money: StationBookingMoney): StationMoneyRules {
  if (money === moneyOf(current.rental, current.rules)) return current;
  return {
    rental: {
      ...current.rental,
      ...NO_PREPAY,
      ...(money === 'full' ? { booking_prepay_mode: 'full' as const } : {}),
      ...(money === 'partial' ? { booking_prepay_mode: 'partial' as const, booking_prepay_percent: 50 } : {}),
    },
    rules: {
      ...current.rules,
      ...NO_DEPOSIT,
      ...(money === 'consumable' ? { deposit_policy: 'required' as const, accumulates_consumption: true } : {}),
    },
  };
}

/** The booking lasts whole blocks of the rate (same rounding as the backend). */
export function bookingMinutes(rental: StationRentalRules, wanted: number | null): number {
  const base = wanted && wanted > 0 ? wanted : null;
  const block = rental.rental_block_minutes ?? 0;
  if (block <= 0 || !(Number(rental.rental_block_price) > 0)) return base ?? 60;
  if (!base && rental.pricing_mode === 'fixed') return block;
  return Math.max(1, Math.ceil((base ?? 60) / block)) * block;
}

export interface StationOfferPreview {
  minutes: number;
  /** Price of the usual booking; 0 = free. */
  total: number;
  /** What the customer pays when booking. */
  now: number;
  /** What is left to pay at the store. */
  later: number;
  money: StationBookingMoney;
}

export function offerPreview(offer: StationOfferForm, rental: StationRentalRules, rules: StationRules): StationOfferPreview {
  const minutes = bookingMinutes(rental, offer.durationMinutes);
  const price = Number(rental.rental_block_price ?? 0);
  const block = rental.rental_block_minutes ?? 0;
  const total = block > 0 && price > 0 ? round2(price * (rental.pricing_mode === 'fixed' ? 1 : minutes / block)) : 0;
  const money = moneyOf(rental, rules);
  if (money === 'none') return { minutes, total, now: 0, later: total, money };
  const share = (percent: number | null) => (total * Number(percent ?? 0)) / 100;
  const deposit =
    rules.deposit_policy !== 'required'
      ? 0
      : rules.deposit_amount_mode === 'percent'
        ? Math.max(share(rules.deposit_percent), Number(rules.deposit_amount ?? 0))
        : Number(rules.deposit_amount ?? 0);
  if (money === 'consumable') return { minutes, total, now: round2(deposit), later: 0, money };
  const prepay =
    rental.booking_prepay_mode === 'full'
      ? total
      : rental.booking_prepay_mode === 'partial'
        ? Number(rental.booking_prepay_amount ?? 0) || share(rental.booking_prepay_percent)
        : 0;
  const now = round2(Math.min(total, Math.max(prepay, deposit)));
  return { minutes, total, now, later: round2(total - now), money };
}

/** What happens with the money of a booking that is cancelled, as the backend decides it. Null when nothing is paid to book. */
export function cancelNote(preview: StationOfferPreview, rules: StationRules, formatMoney: (value: number) => string): string | null {
  if (!(preview.now > 0)) return null;
  const value = Number(rules.cancel_retention_value ?? 0);
  const kept =
    rules.cancel_retention_mode === 'percent' && value > 0
      ? `se retiene el ${value} % y el resto queda como saldo a favor`
      : rules.cancel_retention_mode === 'amount' && value > 0
        ? `se retienen ${formatMoney(value)} y el resto queda como saldo a favor`
        : 'no se le devuelve lo que pagó';
  const hours = rules.cancel_refund_hours;
  if (hours == null) return `Si el cliente cancela, ${kept}.`;
  return `Si cancela al menos ${hours === 1 ? '1 hora' : `${hours} horas`} antes, recupera lo que pagó. Después, ${kept}.`;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** "1 h 30 min", "2 h", "1 día". */
export function minutesLabel(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return formatBlock(minutes, 'day');
  if (minutes > 60 && minutes % 60 !== 0) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return formatBlock(minutes, 'hour');
}

/** First thing missing before the station can be saved; null when it is ready. `bookedByHand`: it may stay unanswered. */
export function offerError(offer: StationOfferForm, rental: StationRentalRules, rules: StationRules, bookedByHand = false): string | null {
  if (offer.enabled === null && !bookedByHand) return 'Dinos si la estación se reserva o si los clientes llegan sin reserva.';
  if (!offer.enabled || offer.joinStationId !== null) return null;
  if (chargeOf(rental) !== 'none' && !(Number(rental.rental_block_price) > 0)) {
    return 'Escribe cuánto cuesta. Si no se cobra por usar la estación, elige «No se cobra».';
  }
  if (moneyOf(rental, rules) === 'consumable' && rules.deposit_amount_mode === 'fixed' && !(Number(rules.deposit_amount) > 0)) {
    return 'Escribe cuánto se paga por adelantado para consumir.';
  }
  return null;
}

/** Ready values per kind of business. Prices are left to the owner, with an example next to the field. */
export interface StationBusinessTemplate {
  id: string;
  label: string;
  icon: string;
  stationType: StationType;
  enabled: boolean;
  charge: StationCharge;
  money: StationBookingMoney;
  durationMinutes: number;
  /** Hours before the start to cancel with a refund. */
  refundHours: number | null;
  nameExample: string;
  priceExample: number;
}

export const STATION_BUSINESS_TEMPLATES: readonly StationBusinessTemplate[] = [
  { id: 'billar', label: 'Mesa de billar', icon: 'target', stationType: 'sala', enabled: true, charge: 'time', money: 'none', durationMinutes: 60, refundHours: null, nameExample: 'Billar 1', priceExample: 20000 },
  { id: 'cancha', label: 'Cancha', icon: 'trophy', stationType: 'cancha', enabled: true, charge: 'time', money: 'partial', durationMinutes: 60, refundHours: 24, nameExample: 'Cancha 1', priceExample: 80000 },
  { id: 'sala', label: 'Sala o estudio', icon: 'users', stationType: 'sala', enabled: true, charge: 'time', money: 'full', durationMinutes: 60, refundHours: 24, nameExample: 'Sala de juntas', priceExample: 40000 },
  { id: 'vip', label: 'Mesa VIP o cava', icon: 'star', stationType: 'cava', enabled: true, charge: 'none', money: 'consumable', durationMinutes: 180, refundHours: 24, nameExample: 'Mesa VIP 1', priceExample: 200000 },
  { id: 'finca', label: 'Finca o pasadía', icon: 'home', stationType: 'finca', enabled: true, charge: 'fixed', money: 'partial', durationMinutes: 1440, refundHours: 72, nameExample: 'Finca La Palma', priceExample: 600000 },
  { id: 'silla', label: 'Barbería o salón', icon: 'scissors', stationType: 'barberia', enabled: true, charge: 'none', money: 'none', durationMinutes: 45, refundHours: null, nameExample: 'Silla 1', priceExample: 30000 },
  { id: 'lavadero', label: 'Lavadero o taller', icon: 'car', stationType: 'carro', enabled: false, charge: 'none', money: 'none', durationMinutes: 60, refundHours: null, nameExample: 'Bahía 1', priceExample: 30000 },
];

export function applyTemplate(
  template: StationBusinessTemplate,
  offer: StationOfferForm,
  current: StationMoneyRules,
): { offer: StationOfferForm } & StationMoneyRules {
  const charged = withCharge(current, template.charge, template.durationMinutes);
  const result = withMoney(charged, template.money);
  return {
    offer: { ...offer, enabled: template.enabled, durationMinutes: template.durationMinutes, joinStationId: null },
    rental: result.rental,
    rules: { ...result.rules, cancel_refund_hours: template.refundHours },
  };
}
