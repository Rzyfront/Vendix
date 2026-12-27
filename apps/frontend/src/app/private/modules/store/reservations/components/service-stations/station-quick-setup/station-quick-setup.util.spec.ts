import type { ServiceStation } from '../service-stations.service';
import { DEFAULT_RENTAL_RULES } from '../station-rental-form/station-rental-form.component';
import { DEFAULT_STATION_RULES } from '../station-rules-form/station-rules-form.component';
import {
  applyTemplate,
  cancelNote,
  EMPTY_OFFER,
  joiningStation,
  manualBookingServices,
  minutesLabel,
  moneyOf,
  offerError,
  offerFrom,
  offerPayload,
  offerPreview,
  STATION_BUSINESS_TEMPLATES,
  withCharge,
  withMoney,
} from './station-quick-setup.util';

const blank = { rental: DEFAULT_RENTAL_RULES, rules: DEFAULT_STATION_RULES };
const priced = (price: number, block = 60) => {
  const next = withCharge(blank, 'time', 60);
  return { ...next, rental: { ...next.rental, rental_block_minutes: block, rental_block_price: price } };
};
const template = (id: string) => STATION_BUSINESS_TEMPLATES.find((item) => item.id === id)!;

describe('station quick setup (QUI-1413)', () => {
  it('leaves a station that was never booked this way untouched', () => {
    const offer = offerFrom({ id: 1, name: 'Billar 1' } as ServiceStation);
    expect(offer.enabled).toBeFalse();
    expect(offerPayload(offer, offer)).toBeUndefined();
  });

  it('a station booked today with a service linked by hand is not shown as walk-in only', () => {
    const service = (requires_booking: boolean) => ({ product_id: 5, product: { id: 5, name: 'Cancha 1 hora', service_duration_minutes: 60, requires_booking } });
    const booked = { id: 1, name: 'Cancha 1', services: [service(true)] } as unknown as ServiceStation;
    const offer = offerFrom(booked);
    expect(manualBookingServices(booked)).toEqual(['Cancha 1 hora']);
    expect(offer.enabled).toBeNull();
    // Saving without answering changes nothing about how it is booked.
    expect(offerError(offer, blank.rental, blank.rules, true)).toBeNull();
    expect(offerPayload(offer, offer)).toBeUndefined();
    expect(offerPayload({ ...offer, enabled: false }, offer)).toBeUndefined();

    expect(offerFrom({ ...booked, services: [service(false)] } as unknown as ServiceStation).enabled).toBeFalse();
  });

  it('asks how customers arrive before saving a new station', () => {
    expect(offerError(EMPTY_OFFER, blank.rental, blank.rules)).toContain('Dinos si la estación se reserva');
  });

  it('shows the price, the deposit and what is left', () => {
    const half = withMoney(priced(80000), 'partial');
    const preview = offerPreview({ ...EMPTY_OFFER, enabled: true, durationMinutes: 120 }, half.rental, half.rules);
    expect(preview).toEqual({ minutes: 120, total: 160000, now: 80000, later: 80000, money: 'partial' });
  });

  it('rounds the booking up to whole blocks', () => {
    const { rental, rules } = priced(20000, 45);
    expect(offerPreview({ ...EMPTY_OFFER, durationMinutes: 60 }, rental, rules).minutes).toBe(90);
  });

  it('a consumable deposit needs a free station and is cleared when it starts charging', () => {
    const vip = withMoney(blank, 'consumable');
    expect(moneyOf(vip.rental, vip.rules)).toBe('consumable');
    expect(offerError({ ...EMPTY_OFFER, enabled: true }, vip.rental, vip.rules)).toContain('por adelantado');
    const charging = withCharge(vip, 'time', 60);
    expect(charging.rules.deposit_policy).toBe('none');
    expect(moneyOf(charging.rental, charging.rules)).toBe('none');
  });

  it('a template fills everything but the price', () => {
    const court = applyTemplate(template('cancha'), EMPTY_OFFER, blank);
    expect(court.offer.enabled).toBeTrue();
    expect(moneyOf(court.rental, court.rules)).toBe('partial');
    expect(court.rules.cancel_refund_hours).toBe(24);
    expect(offerError(court.offer, court.rental, court.rules)).toContain('cuánto cuesta');
  });

  it('switching templates leaves no rule of the previous one', () => {
    const vip = applyTemplate(template('vip'), EMPTY_OFFER, blank);
    const chair = applyTemplate(template('silla'), vip.offer, vip);
    expect(moneyOf(chair.rental, chair.rules)).toBe('none');
    expect(chair.rental.rental_block_minutes).toBeNull();
    expect(chair.rules.cancel_refund_hours).toBeNull();
  });

  it('sends the photo and the group only when they change', () => {
    const initial = { ...EMPTY_OFFER, enabled: true, joinStationId: 4 };
    expect(offerPayload(initial, initial)).toEqual({
      enabled: true,
      name: null,
      description: null,
      duration_minutes: 60,
      online: true,
    });
    expect(offerPayload({ ...initial, joinStationId: null }, initial)?.join_station_id).toBeNull();
    expect(offerPayload({ ...initial, enabled: false }, initial)).toEqual({ enabled: false });
  });

  it('knows when a station takes the price of another group, and when it is already in it', () => {
    const service = (product_id: number) => ({ enabled: true, product_id, group_stations: [] });
    const stations = [
      { id: 1, name: 'Billar 1', booking_service: service(100) },
      { id: 2, name: 'Billar 2', booking_service: service(100) },
      { id: 3, name: 'Billar 3', booking_service: null },
    ] as unknown as ServiceStation[];
    const join = { ...EMPTY_OFFER, enabled: true, joinStationId: 1 };
    expect(joiningStation(join, 3, stations)?.id).toBe(1);
    expect(joiningStation(join, null, stations)?.id).toBe(1);
    expect(joiningStation(join, 2, stations)).toBeNull();
    expect(joiningStation({ ...join, enabled: false }, 3, stations)).toBeNull();
    expect(joiningStation({ ...join, joinStationId: null }, 3, stations)).toBeNull();
  });

  it('says what happens with the money of a cancelled booking', () => {
    const money = (value: number) => `$${value}`;
    const note = (rules: Partial<typeof DEFAULT_STATION_RULES>, asked = true) => {
      const current = asked ? withMoney(priced(80000), 'partial') : priced(80000);
      const merged = { ...current.rules, ...rules };
      return cancelNote(offerPreview({ ...EMPTY_OFFER, enabled: true }, current.rental, merged), merged, money);
    };
    expect(note({})).toBe('Si el cliente cancela, no se le devuelve lo que pagó.');
    expect(note({ cancel_refund_hours: 24 })).toContain('al menos 24 horas antes, recupera lo que pagó. Después, no se le devuelve');
    expect(note({ cancel_retention_mode: 'percent', cancel_retention_value: 30 })).toContain('se retiene el 30 %');
    expect(note({ cancel_retention_mode: 'amount', cancel_retention_value: 5000 })).toContain('se retienen $5000');
    expect(note({}, false)).toBeNull();
  });

  it('writes durations the way people say them', () => {
    expect([45, 60, 90, 180, 1440, 2880].map(minutesLabel)).toEqual(['45 min', '1 h', '1 h 30 min', '3 h', '1 día', '2 días']);
  });
});
