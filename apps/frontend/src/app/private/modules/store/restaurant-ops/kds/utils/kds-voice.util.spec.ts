import type { KitchenTicket } from '../interfaces';
import { expiredPhrase, KDS_PHRASE_MAX_LENGTH, ticketPhrase } from './kds-voice-phrases.util';
import { KdsVoiceTracker, type KdsVoiceEvent } from './kds-voice-tracker.util';

const DAY = '2026-12-17';
const T0 = Date.parse('2026-12-17T18:00:00Z');
const MINUTE = 60_000;

const dish = (name: string, quantity = 1, over: object = {}) => ({
  id: Math.random(),
  quantity,
  status: 'pending',
  product: { id: 1, name },
  ...over,
});

const ticket = (over: object = {}): KitchenTicket =>
  ({
    id: 1,
    status: 'pending',
    daily_number: 12,
    business_date: `${DAY}T00:00:00.000Z`,
    fired_at: new Date(T0).toISOString(),
    updated_at: new Date(T0).toISOString(),
    table: { id: 9, name: 'Mesa 4' },
    items: [],
    ...over,
  }) as unknown as KitchenTicket;

describe('frases de la voz del KDS (QUI-1272)', () => {
  it('un ticket nuevo dice qué pasó, la mesa y los platos', () => {
    const t = ticket({ items: [dish('Hamburguesa', 2), dish('Limonada')] });
    expect(ticketPhrase('new', t)).toBe('Nuevo, mesa 4: dos hamburguesas y una limonada');
  });

  it('QUI-1278: un ticket de puras entregas se anuncia como «Por entregar»', () => {
    const t = ticket({
      status: 'ready',
      items: [dish('Agua', 2, { is_delivery_only: true, status: 'ready' })],
    });
    expect(ticketPhrase('new', t)).toBe('Por entregar, mesa 4: dos aguas');
  });

  it('QUI-1278: un ticket mixto separa lo que se prepara de lo que se entrega', () => {
    const t = ticket({
      items: [
        dish('Hamburguesa'),
        dish('Gaseosa', 1, { is_delivery_only: true, status: 'ready' }),
      ],
    });
    expect(ticketPhrase('new', t)).toBe(
      'Nuevo, mesa 4: una hamburguesa. Por entregar: una gaseosa',
    );
  });

  it('los demás estados no repiten los platos', () => {
    const t = ticket({ items: [dish('Hamburguesa', 2)] });
    expect(ticketPhrase('preparing', t)).toBe('Preparando, mesa 4');
    expect(ticketPhrase('ready', t)).toBe('Listo, mesa 4');
    expect(ticketPhrase('delivered', t)).toBe('Entregado, mesa 4');
    expect(ticketPhrase('cancelled', t)).toBe('Cancelado, mesa 4');
    expect(ticketPhrase('delayed', t)).toBe('Demorado, mesa 4');
    expect(ticketPhrase('reverted', t)).toBe('De vuelta a pendiente, mesa 4');
  });

  it('con cinco platos dice tres y «y dos más»', () => {
    const items = ['Sopa', 'Arroz', 'Café', 'Jugo', 'Flan'].map((n) => dish(n));
    expect(ticketPhrase('new', ticket({ items }))).toBe(
      'Nuevo, mesa 4: una sopa, un arroz, un café y dos más',
    );
    expect(ticketPhrase('new', ticket({ items: items.slice(0, 4) }))).toContain('y uno más');
  });

  it('suma el mismo plato de dos líneas y omite el cancelado', () => {
    const items = [dish('Limón'), dish('Limón'), dish('Sopa', 1, { status: 'cancelled' })];
    expect(ticketPhrase('new', ticket({ items }))).toBe('Nuevo, mesa 4: dos limones');
  });

  it('un plato que ya está en plural no lleva «un» ni «una»', () => {
    const items = [dish('Papas fritas'), dish('Tacos al pastor', 2), dish('Carne asada')];
    expect(ticketPhrase('new', ticket({ items }))).toBe(
      'Nuevo, mesa 4: papas fritas, dos tacos al pastor y una carne asada',
    );
  });

  it('sin mesa: estación de servicio, luego cliente, luego número corto', () => {
    const owner = (order: object | null, over: object = {}) =>
      ticketPhrase('ready', ticket({ table: null, order, ...over })).replace('Listo, ', '');
    expect(owner({ service_session: { id: 1, station: { id: 1, name: 'Billar 2' } } })).toBe(
      'estación Billar 2',
    );
    expect(owner({ users: { first_name: 'Ana María', last_name: 'Pérez' } })).toBe('Ana');
    expect(owner({ customer_alias: 'El Mono' })).toBe('El Mono');
    expect(owner(null)).toBe('pedido 12');
    expect(owner({ users: { first_name: 'Consumidor', last_name: 'Final' } })).toBe('pedido 12');
  });

  it('del apodo no dice apellido, teléfono ni correo', () => {
    const say = (customer_alias: string) =>
      ticketPhrase('ready', ticket({ table: null, order: { customer_alias } }));
    expect(say('Juan Pérez 3001234567')).toBe('Listo, Juan');
    expect(say('3001234567')).toBe('Listo, pedido 12');
    expect(say('ana@correo.com')).toBe('Listo, pedido 12');
    expect(say('Sr. Gómez')).toBe('Listo, pedido 12');
    expect(say('Don Carlos Ruiz')).toBe('Listo, Don Carlos');
  });

  it('un cliente escrito en MAYÚSCULAS se dice como nombre, no deletreado', () => {
    const say = (first_name: string) =>
      ticketPhrase('ready', ticket({ table: null, order: { users: { first_name } } }));
    expect(say('MARÍA PÉREZ')).toBe('Listo, María');
    expect(say('ANA')).toBe('Listo, Ana');
    expect(say('DON JOSÉ')).toBe('Listo, Don José');
    expect(say('JJ')).toBe('Listo, JJ');
  });

  it('con mesa y cliente dice solo la mesa', () => {
    const t = ticket({ order: { customer_alias: 'Ana' } });
    expect(ticketPhrase('ready', t)).toBe('Listo, mesa 4');
    expect(ticketPhrase('ready', ticket({ table: { id: 1, name: '7' } }))).toBe('Listo, mesa 7');
  });

  it('nunca pasa del tope que acepta el servidor', () => {
    const items = ['a', 'b', 'c', 'd'].map((x) => dish(`${x} ${'Plato larguísimo '.repeat(20)}`, 12.5));
    const phrase = ticketPhrase('new', ticket({ table: { id: 1, name: 'Mesa '.repeat(40) }, items }));
    expect(phrase.length).toBeLessThanOrEqual(KDS_PHRASE_MAX_LENGTH);
    expect(phrase).toContain('y uno más');
  });

  it('los vencidos van en una sola frase', () => {
    expect(expiredPhrase(3)).toBe('Tres tickets vencidos');
    expect(expiredPhrase(1)).toBe('Un ticket vencido');
    expect(expiredPhrase(25)).toBe('25 tickets vencidos');
  });
});

describe('KdsVoiceTracker (QUI-1272)', () => {
  let tracker: KdsVoiceTracker;
  const kinds = (events: KdsVoiceEvent[]) => events.map((e) => e.kind);
  const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString();
  const sync = (tickets: KitchenTicket[], minutes = 0, day = DAY) =>
    kinds(tracker.sync(tickets, day, T0 + minutes * MINUTE));

  beforeEach(() => (tracker = new KdsVoiceTracker()));

  it('lo que ya estaba al abrir no se anuncia, ni siquiera lo ya demorado', () => {
    expect(sync([ticket(), ticket({ id: 2, status: 'ready' })], 30)).toEqual([]);
    expect(sync([ticket(), ticket({ id: 2, status: 'ready' })], 31)).toEqual([]);
  });

  it('anuncia una vez cada cambio de estado', () => {
    sync([]);
    expect(sync([ticket()])).toEqual(['new']);
    expect(sync([ticket()])).toEqual([]);
    expect(sync([ticket({ status: 'in_preparation', updated_at: at(1) })])).toEqual(['preparing']);
    expect(sync([ticket({ status: 'ready', updated_at: at(2) })])).toEqual(['ready']);
    expect(sync([ticket({ status: 'in_preparation', updated_at: at(3) })])).toEqual(['reverted']);
    expect(sync([ticket({ status: 'cancelled', updated_at: at(4) })])).toEqual(['cancelled']);
    expect(sync([ticket({ status: 'ready', updated_at: at(5) })])).toEqual(['reverted']);
    expect(sync([ticket({ status: 'delivered', updated_at: at(6) })])).toEqual(['delivered']);
  });

  it('QUI-1278: un ticket de entregas nace «ready» pero se anuncia como nuevo, sin «demorado»', () => {
    sync([]);
    const t = ticket({
      status: 'ready',
      items: [dish('Agua', 1, { is_delivery_only: true, status: 'ready' })],
    });
    expect(sync([t])).toEqual(['new']);
    expect(sync([t], 30)).toEqual([]);
  });

  it('al reconectar no repite, y una foto vieja no deshace el último cambio', () => {
    sync([]);
    sync([ticket({ status: 'ready', updated_at: at(2) })]);
    expect(sync([])).toEqual([]); // reset del stream
    expect(sync([ticket({ updated_at: at(1) })])).toEqual([]);
    expect(sync([ticket({ status: 'ready', updated_at: at(2) })])).toEqual([]);
  });

  it('demorado: con el tiempo del tablero (10 min por defecto) y una sola vez', () => {
    sync([]);
    sync([ticket()]);
    expect(sync([ticket()], 9.9)).toEqual([]);
    expect(sync([ticket()], 10)).toEqual(['delayed']);
    expect(sync([ticket()], 20)).toEqual([]);
    expect(sync([ticket({ status: 'in_preparation', updated_at: at(21) })], 21)).toEqual([
      'preparing',
    ]);
  });

  it('demorado usa el menor tiempo de preparación y no aplica a un ticket listo', () => {
    sync([]);
    const quick = { items: [dish('Café', 1, { product: { name: 'Café', preparation_time_minutes: 2 } })] };
    sync([ticket(quick), ticket({ id: 2, status: 'ready' })]);
    expect(sync([ticket(quick), ticket({ id: 2, status: 'ready' })], 2)).toEqual(['delayed']);
    expect(sync([ticket({ id: 2, status: 'ready' })], 60)).toEqual([]);
  });

  it('al cerrar el día cuenta juntos los que nadie entregó, una sola vez', () => {
    sync([
      ticket(),
      ticket({ id: 2, status: 'in_preparation' }),
      ticket({ id: 3, status: 'ready' }),
      ticket({ id: 4, status: 'delivered' }),
    ]);
    const events = tracker.sync([], '2026-12-18', T0 + 600 * MINUTE);
    expect(events).toEqual([{ kind: 'expired', count: 3 }]);
    expect(sync([], 601, '2026-12-18')).toEqual([]);
  });

  it('un ticket que falta en una foto del mismo día no es un vencido ni vuelve como nuevo', () => {
    sync([]);
    sync([ticket()]);
    expect(sync([])).toEqual([]);
    expect(sync([ticket()])).toEqual([]);
  });
});
