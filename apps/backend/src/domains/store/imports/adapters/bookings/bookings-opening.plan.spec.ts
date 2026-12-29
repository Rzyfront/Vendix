import type { ImportStagingRow } from '../../contracts/imports-contract';
import { importDecisionKey } from '../../staging/staging.types';
import {
  Agenda,
  CustomerDirectory,
  ServiceDirectory,
  parseClock,
  planBookings,
  readStatus,
  serviceCardColumn,
  type AgendaEntry,
  type BookableService,
  type BookingCustomer,
  type BookingProvider,
  type BookingsCatalog,
} from './bookings-opening.plan';

/**
 * u6-11 · reglas de las reservas futuras (odd/tasks/importador-universal.md
 * §18.3). Como dueño que llega con la agenda llena, quiero que cada cita
 * entre a su hora con su persona, o que me digan por qué no.
 */
const service = (id: number, name: string, extra: Partial<BookableService> = {}): BookableService => ({
  id, name, sku: null, refused: null, minutes: 60, arrival: null, seats: false, providers: new Set([1, 2]), ...extra,
});
const ana: BookingProvider = { id: 1, names: ['Ana Ruiz'], is_active: true, concurrent: false };
const luis: BookingProvider = { id: 2, names: ['Luis Mora'], is_active: true, concurrent: false };
const juan: BookingCustomer = { id: 7, names: ['juan perez'], document: '1.020.304', phone: '+57 300 123 4567', email: 'juan@correo.com' };
const stored = (extra: Partial<AgendaEntry> = {}): AgendaEntry => ({
  date: '2027-01-15', end_date: null, start_time: '10:00', end_time: '11:00', product_id: 10, provider_id: 1, person: '#99', label: 'la reserva BKG-1', stored: true, ...extra,
});

interface Setup {
  services?: BookableService[];
  coming_services?: string[];
  providers?: BookingProvider[];
  customers?: BookingCustomer[];
  agenda?: AgendaEntry[];
}
const catalog = ({ services = [service(10, 'Corte'), service(11, 'Tinte completo')], coming_services = [], providers = [ana, luis], customers = [juan], agenda = [] }: Setup = {}): BookingsCatalog => ({
  services: new ServiceDirectory(services), coming_services: new Set(coming_services), providers, customers: new CustomerDirectory(customers), agenda: new Agenda(agenda),
  today: '2026-12-29', now: '15:00',
});
const BASE = { date: '2027-01-15', time: '10:00', service: 'corte', provider: 'ana ruiz', customer_name: 'Juan Pérez' };
const row = (data: Record<string, unknown>, n = 1): ImportStagingRow => ({
  id: n, table_id: '1', row_ref: `1:t:${n}`, row_number: n, data: { ...BASE, ...data }, action: 'create', status: 'valid', issues: [],
});
const plan = (rows: Record<string, unknown>[], setup?: Setup, answers = {}) => {
  const { rows: found, cards } = planBookings(rows.map((r, i) => row(r, i + 1)), catalog(setup), answers);
  const all = rows.map((_, i) => found.get(i + 1)!);
  return { all, cards, codes: all.map((o) => [o.action, ...o.issues.map((i) => i.code)]) };
};

describe('u6-11 · reglas de las reservas futuras', () => {
  it.each([
    ['10:00', '10:00'], ['9:05:00', '09:05'], ['2:30 p. m.', '14:30'], ['2:30 PM', '14:30'], ['12:15 a.m.', '00:15'], ['12 pm', '12:00'],
    ['14h', '14:00'], ['14h30', '14:30'], ['2.30 pm', '14:30'], ['14:30 p. m.', '14:30'], ['2027-01-15T10:00', '10:00'], ['15/01/2027 10:00', '10:00'],
    ['0.4375', '10:30'], ['0,5', '12:00'], [0.4375, '10:30'],
    ['9', null], ['25:00', null], ['10:75', null], ['en la tarde', null], ['', null], ['14 am', null], [null, null],
  ])('lee la hora «%s» como %s', (written, read) => expect(parseClock(written)).toBe(read));

  it.each([
    ['', 'confirmed'], ['Confirmada', 'confirmed'], ['Agendada', 'confirmed'], ['Pendiente', 'pending'], ['Sin confirmar', 'pending'], ['No confirmada', 'pending'],
  ])('el estado «%s» entra como %s', (said, status) => expect(readStatus(said)).toEqual({ status }));

  it('una cita completa entra con su cliente, servicio, responsable y duración', () => {
    const [found] = plan([{ customer_name: null, customer_document: '1020304', notes: 'Alergia', status: 'Pendiente' }]).all;
    expect(found.issues).toEqual([]);
    expect(found.booking).toMatchObject({ product_id: 10, provider_id: 1, customer_id: 7, contact: null, date: '2027-01-15', start_time: '10:00', end_time: '11:00', status: 'pending', notes: 'Alergia' });
  });

  it('dos citas a la misma hora con la misma persona: entra la primera y la otra dice por qué no', () => {
    const { all, codes } = plan([{}, { customer_name: 'Marta', time: '10:30' }, { customer_name: 'Pedro', time: '11:00' }, { customer_name: 'Rosa', provider: 'Luis Mora' }]);
    expect(codes).toEqual([['create'], ['error', 'booking_contact', 'provider_busy'], ['create', 'booking_contact'], ['create', 'booking_contact']]);
    expect(all[1].issues[1]).toMatchObject({ field: 'time', message: 'Ana Ruiz ya tiene una cita el 15/01/2027 de 10:00 a 11:00 (la fila 1): no se carga para no dejarle dos a la misma hora.' });
  });

  it('el cruce también se mira con la agenda de la tienda, y con la cita que cruza la medianoche', () => {
    expect(plan([{ time: '10:30' }], { agenda: [stored()] }).codes).toEqual([['error', 'provider_busy']]);
    expect(plan([{ time: '00:30' }], { agenda: [stored({ date: '2027-01-14', end_date: '2027-01-15', start_time: '23:30', end_time: '01:00' })] }).codes).toEqual([['error', 'provider_busy']]);
    expect(plan([{ time: '10:30' }], { agenda: [stored()], providers: [{ ...ana, concurrent: true }] }).codes).toEqual([['create']]);
  });

  it('el mismo cliente no queda dos veces a una hora, salvo con dos profesionales distintos', () => {
    expect(plan([{ provider: null }, { provider: null, service: 'Tinte completo' }]).codes).toEqual([['create'], ['error', 'customer_busy']]);
    expect(plan([{}, { provider: 'Luis Mora' }]).codes).toEqual([['create'], ['create']]);
  });

  it('una cita que ya está en la agenda no se repite', () => {
    const { all, codes } = plan([{}], { agenda: [stored({ person: '#7' })] });
    expect(codes).toEqual([['skip', 'already_booked']]);
    expect(all[0].issues[0].message).toBe('Ya está en tu agenda: es la reserva BKG-1.');
  });

  it('las pasadas, las canceladas y las atendidas quedan en el histórico con su motivo', () => {
    const { all, codes } = plan([
      { date: '2026-12-28' }, { date: '2026-12-29', time: '14:59' }, { date: '2026-12-29', time: '15:00' }, { status: 'Cancelada' }, { status: 'Atendida' }, { status: 'No asistió' },
      { date: '2026-12-01', service: 'Otro que ya no existe' },
    ]);
    expect(codes).toEqual([['skip', 'booking_past'], ['skip', 'booking_past'], ['create'], ['skip', 'booking_over'], ['skip', 'booking_over'], ['skip', 'booking_over'], ['skip', 'booking_past']]);
    expect(all[0].issues[0].message).toBe('No se carga: la cita era el 28/12/2026 y ya pasó. Queda en tus datos anteriores.');
  });

  it('un servicio que no existe pregunta cuál es, una vez por nombre, y la respuesta lo resuelve', () => {
    const rows = [{ service: 'Tinte' }, { service: 'TINTE', time: '14:00' }, { time: '16:00' }];
    const { cards, codes } = plan(rows);
    expect(codes).toEqual([['error', 'service_missing'], ['error', 'service_missing'], ['create']]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'relation', impact: 'low', message: 'El servicio «Tinte» no está en Vendix (2 citas). ¿Cuál es?', column: 'service:tinte' });
    expect(cards[0].options.map((o) => o.value)).toEqual(['service:11', 'service:10', 'leave_out']);

    const key = importDecisionKey('relation', serviceCardColumn('Tinte'));
    const chosen = plan(rows, {}, { [key]: 'service:11' });
    expect(chosen.codes).toEqual([['create'], ['create'], ['create']]);
    expect(chosen.all[0].booking?.product_id).toBe(11);
    // The card stays: the answer can be changed.
    expect(chosen.cards).toHaveLength(1);
    expect(plan(rows, {}, { [key]: 'leave_out' }).codes).toEqual([['skip', 'excluded_by_decision'], ['skip', 'excluded_by_decision'], ['create']]);
    // An answer about a service that is gone asks again.
    expect(plan(rows, {}, { [key]: 'service:999' }).codes[0]).toEqual(['error', 'service_missing']);
  });

  it('con muchos nombres sin coincidencia, los que faltan se preguntan al responder los primeros', () => {
    const rows = Array.from({ length: 35 }, (_, i) => ({ service: `Viejo ${i}`, date: `2027-02-${String((i % 28) + 1).padStart(2, '0')}`, time: `${8 + Math.floor(i / 28)}:00` }));
    const first = plan(rows).cards;
    expect(first).toHaveLength(30);
    const answers = Object.fromEntries(first.map((c) => [importDecisionKey(c.kind, c.column), 'service:10']));
    const next = plan(rows, {}, answers).cards;
    expect(next).toHaveLength(35);
    expect(plan(rows, {}, Object.fromEntries(next.map((c) => [importDecisionKey(c.kind, c.column), 'service:10']))).codes.every(([action]) => action === 'create')).toBe(true);
  });

  it('cada servicio sin coincidencia tiene su propia respuesta; la relación de una columna sigue siendo una', () => {
    expect(importDecisionKey('relation', serviceCardColumn('Tinte'))).not.toBe(importDecisionKey('relation', serviceCardColumn('Uñas')));
    expect(importDecisionKey('relation', 'c3')).toBe('relation');
  });

  it('un servicio que no se agenda dice qué hacer, y uno repetido pregunta cuál es', () => {
    const off = service(10, 'Corte', { refused: 'no se agenda: activa sus reservas en Productos.' });
    const { all, codes, cards } = plan([{}], { services: [off] });
    expect(codes).toEqual([['error', 'service_not_bookable']]);
    expect(all[0].issues[0].message).toBe('«Corte» no se agenda: activa sus reservas en Productos.');
    expect(cards).toEqual([]);
    expect(plan([{}], { services: [off, service(12, 'Corte')] }).all[0].booking?.product_id).toBe(12);
    expect(plan([{}], { services: [service(10, 'Corte'), service(12, 'Corte')] }).cards[0].message).toBe('Tienes 2 servicios llamados «corte» (1 cita). ¿Cuál es?');
  });

  it('un servicio y un cliente que vienen en esta misma importación cuentan', () => {
    const { all, cards } = plan([{ service: 'Masaje', customer_name: 'Rosa Gil' }], {
      coming_services: ['masaje'], customers: [{ id: null, names: ['rosa gil'], document: null, phone: null, email: null }],
    });
    expect(all[0]).toMatchObject({ action: 'create', issues: [], booking: { product_id: null, customer_id: null, contact: null } });
    expect(cards).toEqual([]);
  });

  it('el responsable tiene que existir, estar activo y ofrecer el servicio', () => {
    const code = (data: object, setup?: Setup) => plan([data as Record<string, unknown>], setup).codes[0];
    expect(code({ provider: 'Nadie' })).toEqual(['error', 'provider_missing']);
    expect(code({}, { providers: [{ ...ana, is_active: false }] })).toEqual(['error', 'provider_missing']);
    expect(code({}, { providers: [ana, { ...luis, names: ['Ana Ruiz'] }] })).toEqual(['error', 'provider_ambiguous']);
    expect(code({}, { services: [service(10, 'Corte', { providers: new Set([2]) })] })).toEqual(['error', 'provider_without_service']);
  });

  it('reconoce al cliente sin confundirlo con otra persona', () => {
    const who = (data: object, customers = [juan]) => plan([{ customer_name: null, ...data }], { customers }).all[0].booking?.customer_id ?? null;
    expect(who({ customer_phone: '3001234567' })).toBe(7);
    expect(who({ customer_email: 'JUAN@correo.com' })).toBe(7);
    // The phone of the house, another person; a namesake with another phone; another document.
    expect(who({ customer_phone: '3001234567', customer_name: 'Carlos Pérez' })).toBeNull();
    expect(who({ customer_name: 'Juan Pérez', customer_phone: '3119998877' })).toBeNull();
    expect(who({ customer_name: 'Juan Pérez', customer_document: '555' })).toBeNull();
    expect(who({ customer_name: 'Juan Pérez' }, [juan, { ...juan, id: 8, document: '9' }])).toBeNull();
  });

  it('quien no es cliente queda como contacto; un documento solo no alcanza', () => {
    const [contact] = plan([{ customer_name: 'Marta', customer_phone: '311 555' }]).all;
    expect(contact).toMatchObject({ action: 'create', booking: { customer_id: null, contact: { name: 'Marta', phone: '311 555', email: null } } });
    expect(plan([{ customer_name: null, customer_document: '555' }, { customer_name: null }]).codes).toEqual([['error', 'customer_missing'], ['error', 'required']]);
  });

  it('sin hora clara no adivina; un servicio por fecha toma la suya', () => {
    expect(plan([{ time: null }, { time: '9' }, { end_time: '10:00' }, { date: null }]).codes).toEqual([['error', 'required'], ['error', 'invalid_time'], ['error', 'invalid_time'], ['error', 'required']]);
    const [byDate] = plan([{ time: null }], { services: [service(10, 'Corte', { minutes: 2880, arrival: '08:00' })] }).all;
    expect(byDate.booking).toMatchObject({ start_time: '08:00', end_time: '08:00', entry: { end_date: '2027-01-17' } });
  });

  it('el anticipo se dice en la fila y no entra con la cita', () => {
    const [paid] = plan([{ advance: 50000 }]).all;
    expect(paid).toMatchObject({ action: 'create', advance: 50000 });
    expect(paid.issues[0]).toMatchObject({ code: 'advance_apart', severity: 'warning', field: 'advance' });
    expect(paid.issues[0].message).toContain('«Saldos a favor»');
  });

  it('una tabla de miles de citas se decide en segundos', () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => ({
      date: new Date(Date.UTC(2027, 0, 1 + Math.floor(i / 8))).toISOString().slice(0, 10), time: `${8 + (i % 8)}:00`, customer_name: `Cliente ${i}`,
    }));
    const started = Date.now();
    expect(plan(rows).all.every((o) => o.action === 'create')).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});
