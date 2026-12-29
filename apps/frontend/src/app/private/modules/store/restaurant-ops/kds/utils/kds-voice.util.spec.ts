import type { KitchenTicket } from '../interfaces';
import { KDS_DELIVERABLE_DEFAULTS } from './kds-deliverable-types';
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
    id: 99999,
    status: 'pending',
    daily_number: 4,
    business_date: `${DAY}T00:00:00.000Z`,
    fired_at: new Date(T0).toISOString(),
    updated_at: new Date(T0).toISOString(),
    table: { id: 9, name: 'Mesa 4' },
    items: [],
    ...over,
  }) as unknown as KitchenTicket;

describe('frases naturales de la voz del KDS (QUI-1299)', () => {
  const andreaTicket = (over: object = {}) =>
    ticket({
      table: null,
      order: { users: { first_name: 'Andrea', last_name: 'López' } },
      items: [dish('Hamburguesa BBQ')],
      ...over,
    });

  const tableTicket = (over: object = {}) =>
    ticket({
      table: { id: 4, name: 'Mesa 4' },
      order: null,
      items: [dish('Hamburguesa BBQ')],
      ...over,
    });

  const numberTicket = (over: object = {}) =>
    ticket({
      table: null,
      order: null,
      daily_number: 4,
      items: [dish('Hamburguesa BBQ')],
      ...over,
    });

  it('QUI-1505: dice quién entrega solo cuando la tienda apagó ese pedido en cocina', () => {
    const counterOff = { ...KDS_DELIVERABLE_DEFAULTS, counter: false };
    const sale = (over: object = {}) =>
      ticket({
        table: null,
        order: { delivery_type: 'direct_delivery', served_in_place: false },
        items: [dish('Hamburguesa BBQ')],
        ...over,
      });
    const plain = ticketPhrase('ready', sale());
    expect(ticketPhrase('ready', sale(), KDS_DELIVERABLE_DEFAULTS)).toBe(plain);
    expect(ticketPhrase('ready', sale(), counterOff)).toBe(`${plain}. Lo entrega la caja`);
    // En la mesa siempre entrega el mesero: la frase no cambia.
    expect(ticketPhrase('ready', tableTicket(), counterOff)).toBe(ticketPhrase('ready', tableTicket()));
    expect(ticketPhrase('preparing', sale(), counterOff)).not.toContain('Lo entrega');

    const soda = sale({ items: [dish('Gaseosa', 1, { is_delivery_only: true })] });
    expect(ticketPhrase('new', soda, counterOff)).toContain('. Lo entrega la caja');
    const long = sale({ items: [1, 2, 3].map((n) => dish(`${'palabra '.repeat(20)}${n}`)) });
    expect(ticketPhrase('ready', long, counterOff).length).toBeLessThanOrEqual(KDS_PHRASE_MAX_LENGTH);
    expect(ticketPhrase('ready', long, counterOff)).toMatch(/Lo entrega la caja$/);
  });

  describe('tabla completa de momentos (nombre, mesa y sin nombre ni mesa)', () => {
    it('Entra (new)', () => {
      expect(ticketPhrase('new', andreaTicket())).toBe(
        'Nuevo pedido para Andrea: una hamburguesa BBQ',
      );
      expect(ticketPhrase('new', tableTicket())).toBe(
        'Nuevo pedido para la mesa 4: una hamburguesa BBQ',
      );
      expect(ticketPhrase('new', numberTicket())).toBe(
        'Nuevo pedido número 4: una hamburguesa BBQ',
      );
    });

    it('En preparación (preparing)', () => {
      expect(ticketPhrase('preparing', andreaTicket())).toBe(
        'En preparación, la hamburguesa BBQ de Andrea',
      );
      expect(ticketPhrase('preparing', tableTicket())).toBe(
        'En preparación, la hamburguesa BBQ de la mesa 4',
      );
      expect(ticketPhrase('preparing', numberTicket())).toBe(
        'En preparación, la hamburguesa BBQ del pedido 4',
      );
    });

    it('Listo (ready)', () => {
      expect(ticketPhrase('ready', andreaTicket())).toBe(
        'Pedido listo: la hamburguesa BBQ de Andrea',
      );
      expect(ticketPhrase('ready', tableTicket())).toBe(
        'Pedido listo: la hamburguesa BBQ de la mesa 4',
      );
      expect(ticketPhrase('ready', numberTicket())).toBe(
        'Pedido 4 listo: una hamburguesa BBQ',
      );
    });

    it('Entregado (delivered)', () => {
      expect(ticketPhrase('delivered', andreaTicket())).toBe('Entregado el pedido de Andrea');
      expect(ticketPhrase('delivered', tableTicket())).toBe('Entregado el pedido de la mesa 4');
      expect(ticketPhrase('delivered', numberTicket())).toBe('Entregado el pedido 4');
    });

    it('Demorado (delayed)', () => {
      expect(ticketPhrase('delayed', andreaTicket())).toBe(
        'Está demorado el pedido de Andrea: una hamburguesa BBQ',
      );
      expect(ticketPhrase('delayed', tableTicket())).toBe(
        'Está demorado el pedido de la mesa 4: una hamburguesa BBQ',
      );
      expect(ticketPhrase('delayed', numberTicket())).toBe(
        'Está demorado el pedido 4: una hamburguesa BBQ',
      );
    });

    it('Cancelado (cancelled) — incluso cuando sus líneas ya vienen canceladas', () => {
      const cancelledItem = dish('Hamburguesa BBQ', 1, { status: 'cancelled' });
      expect(ticketPhrase('cancelled', andreaTicket({ items: [cancelledItem] }))).toBe(
        'Se canceló el pedido de Andrea: una hamburguesa BBQ',
      );
      expect(ticketPhrase('cancelled', tableTicket({ items: [cancelledItem] }))).toBe(
        'Se canceló el pedido de la mesa 4: una hamburguesa BBQ',
      );
      expect(ticketPhrase('cancelled', numberTicket({ items: [cancelledItem] }))).toBe(
        'Se canceló el pedido 4: una hamburguesa BBQ',
      );
    });

    it('Devuelto a un paso anterior (reverted)', () => {
      expect(ticketPhrase('reverted', andreaTicket({ status: 'in_preparation' }))).toBe(
        'El pedido de Andrea volvió a preparación',
      );
      expect(ticketPhrase('reverted', tableTicket({ status: 'in_preparation' }))).toBe(
        'El pedido de la mesa 4 volvió a preparación',
      );
      expect(ticketPhrase('reverted', numberTicket({ status: 'in_preparation' }))).toBe(
        'El pedido 4 volvió a preparación',
      );
      expect(ticketPhrase('reverted', tableTicket({ status: 'pending' }))).toBe(
        'El pedido de la mesa 4 volvió a pendiente',
      );
    });

    it('Por entregar (bebidas / delivery-only)', () => {
      const waters = [dish('Agua', 2, { is_delivery_only: true, status: 'ready' })];
      expect(ticketPhrase('new', andreaTicket({ status: 'ready', items: waters }))).toBe(
        'Para entregar a Andrea: dos aguas',
      );
      expect(ticketPhrase('new', tableTicket({ status: 'ready', items: waters }))).toBe(
        'Para entregar en la mesa 4: dos aguas',
      );
      expect(ticketPhrase('new', numberTicket({ status: 'ready', items: waters }))).toBe(
        'Para entregar, pedido 4: dos aguas',
      );
    });

    it('Vencidos al cierre (expired)', () => {
      expect(expiredPhrase(3)).toBe('Quedaron tres pedidos vencidos');
      expect(expiredPhrase(1)).toBe('Quedó un pedido vencido');
      expect(expiredPhrase(25)).toBe('Quedaron 25 pedidos vencidos');
      expect(expiredPhrase(0)).toBe('Quedaron pedidos vencidos');
    });
  });

  it('ticket mixto separa lo que se prepara de lo que se entrega', () => {
    const t = tableTicket({
      items: [
        dish('Hamburguesa BBQ'),
        dish('Gaseosa', 1, { is_delivery_only: true, status: 'ready' }),
      ],
    });
    expect(ticketPhrase('new', t)).toBe(
      'Nuevo pedido para la mesa 4: una hamburguesa BBQ. Para entregar: una gaseosa',
    );
  });

  it('con cinco platos dice tres y termina con «y dos más»', () => {
    const items = ['Sopa', 'Arroz', 'Café', 'Jugo', 'Flan'].map((n) => dish(n));
    expect(ticketPhrase('new', tableTicket({ items }))).toBe(
      'Nuevo pedido para la mesa 4: una sopa, un arroz, un café y dos más',
    );
    expect(ticketPhrase('new', tableTicket({ items: items.slice(0, 4) }))).toContain('y uno más');
  });

  it('dice la variante y distingue dos variantes del mismo plato', () => {
    const singleVariant = tableTicket({
      items: [dish('Hamburguesa BBQ', 1, { variant_label: 'Doble' })],
    });
    expect(ticketPhrase('new', singleVariant)).toBe(
      'Nuevo pedido para la mesa 4: una hamburguesa BBQ doble',
    );
    expect(ticketPhrase('ready', singleVariant)).toBe(
      'Pedido listo: la hamburguesa BBQ doble de la mesa 4',
    );

    const twoVariants = andreaTicket({
      items: [
        dish('Hamburguesa BBQ', 1, { variant_label: 'Doble' }),
        dish('Hamburguesa BBQ', 1, { variant_label: 'Sencilla' }),
      ],
    });
    expect(ticketPhrase('new', twoVariants)).toBe(
      'Nuevo pedido para Andrea: una hamburguesa BBQ doble y una hamburguesa BBQ sencilla',
    );
  });

  it('suma el mismo plato con la misma variante en dos líneas y omite el cancelado en avisos activos', () => {
    const items = [
      dish('Limón', 1, { notes: 'sin azúcar' }),
      dish('Limón', 1),
      dish('Sopa', 1, { status: 'cancelled' }),
    ];
    expect(ticketPhrase('new', tableTicket({ items }))).toBe(
      'Nuevo pedido para la mesa 4: dos limones',
    );
  });

  it('género, plural y artículos suenan correctos («dos limonadas», «unos tacos», «una sopa», «los tacos», «la sopa»)', () => {
    expect(
      ticketPhrase(
        'new',
        andreaTicket({
          items: [dish('Limonada', 2), dish('Tacos', 1), dish('Sopa', 1)],
        }),
      ),
    ).toBe('Nuevo pedido para Andrea: dos limonadas, unos tacos y una sopa');

    expect(
      ticketPhrase(
        'preparing',
        andreaTicket({
          items: [dish('Tacos', 1), dish('Sopa', 1)],
        }),
      ),
    ).toBe('En preparación, los tacos y la sopa de Andrea');

    expect(
      ticketPhrase(
        'new',
        tableTicket({
          items: [dish('Papas fritas', 1), dish('Tacos al pastor', 2), dish('Carne asada', 1)],
        }),
      ),
    ).toBe('Nuevo pedido para la mesa 4: unas papas fritas, dos tacos al pastor y una carne asada');

    expect(
      ticketPhrase(
        'new',
        tableTicket({ items: [dish('Agua', 1)] }),
      ),
    ).toBe('Nuevo pedido para la mesa 4: un agua');

    expect(
      ticketPhrase(
        'ready',
        tableTicket({ items: [dish('Agua', 1)] }),
      ),
    ).toBe('Pedido listo: el agua de la mesa 4');
  });

  it('las notas y las adiciones no se leen', () => {
    const t = andreaTicket({
      order: {
        users: { first_name: 'Andrea', last_name: 'Gómez' },
        notes: 'sin cebolla por alergia',
        table_note: 'cumpleaños',
      },
      items: [
        dish('Hamburguesa', 1, {
          notes: 'término medio',
          addons: [{ id: 1, name: 'Tocineta extra', quantity: 1 }],
        }),
      ],
    });
    const phrase = ticketPhrase('new', t);
    expect(phrase).toBe('Nuevo pedido para Andrea: una hamburguesa');
    expect(phrase).not.toContain('cebolla');
    expect(phrase).not.toContain('término');
    expect(phrase).not.toContain('Tocineta');
  });

  it('privacidad: solo primer nombre o apodo; nunca apellido, teléfono ni correo', () => {
    const say = (customer_alias: string) =>
      ticketPhrase('delivered', ticket({ table: null, daily_number: 12, order: { customer_alias } }));
    expect(say('Juan Pérez 3001234567')).toBe('Entregado el pedido de Juan');
    expect(say('3001234567')).toBe('Entregado el pedido 12');
    expect(say('ana@correo.com')).toBe('Entregado el pedido 12');
    expect(say('Sr. Gómez')).toBe('Entregado el pedido 12');
    expect(say('Don Carlos Ruiz')).toBe('Entregado el pedido de Don Carlos');
    expect(say('El Mono')).toBe('Entregado el pedido de El Mono');
  });

  it('un cliente escrito en MAYÚSCULAS se dice como nombre, no deletreado', () => {
    const say = (first_name: string) =>
      ticketPhrase('delivered', ticket({ table: null, order: { users: { first_name } } }));
    expect(say('MARÍA PÉREZ')).toBe('Entregado el pedido de María');
    expect(say('ANA')).toBe('Entregado el pedido de Ana');
    expect(say('DON JOSÉ')).toBe('Entregado el pedido de Don José');
    expect(say('JJ')).toBe('Entregado el pedido de JJ');
  });

  it('sin mesa: estación de servicio, luego cliente, luego número diario', () => {
    const station = ticket({
      table: null,
      order: { service_session: { id: 1, station: { id: 1, name: 'Billar 2' } } },
      items: [dish('Cerveza', 2)],
    });
    expect(ticketPhrase('new', station)).toBe(
      'Nuevo pedido para la estación Billar 2: dos cervezas',
    );
    expect(ticketPhrase('ready', station)).toBe(
      'Pedido listo: las dos cervezas de la estación Billar 2',
    );

    const generic = ticket({
      table: null,
      daily_number: 12,
      order: { users: { first_name: 'Consumidor', last_name: 'Final' } },
      items: [dish('Sopa')],
    });
    expect(ticketPhrase('new', generic)).toBe('Nuevo pedido número 12: una sopa');
  });

  it('con mesa y cliente dice solo la mesa, y normaliza números de mesa', () => {
    expect(ticketPhrase('delivered', ticket({ order: { customer_alias: 'Ana' } }))).toBe(
      'Entregado el pedido de la mesa 4',
    );
    expect(ticketPhrase('delivered', ticket({ table: { id: 1, name: '7' } }))).toBe(
      'Entregado el pedido de la mesa 7',
    );
  });

  it('nunca dice «undefined», ni el id interno, ni una frase a medias si falta un dato', () => {
    const bare = ticket({
      id: 48291,
      daily_number: null,
      table: null,
      order: null,
      items: [],
    });
    for (const kind of ['new', 'preparing', 'ready', 'delivered', 'delayed', 'cancelled', 'reverted'] as const) {
      const phrase = ticketPhrase(kind, bare);
      expect(phrase).not.toContain('undefined');
      expect(phrase).not.toContain('null');
      expect(phrase).not.toContain('48291');
      expect(phrase).not.toMatch(/[:,\s]$/);
      expect(phrase.length).toBeGreaterThan(5);
    }
  });

  it('nunca pasa del tope del servidor y corta sin partir palabras', () => {
    const items = ['a', 'b', 'c', 'd'].map((x) => dish(`${x} ${'Plato larguísimo '.repeat(20)}`, 12.5));
    const phrase = ticketPhrase('new', ticket({ table: { id: 1, name: 'Mesa '.repeat(40) }, items }));
    expect(phrase.length).toBeLessThanOrEqual(KDS_PHRASE_MAX_LENGTH);
    expect(phrase).not.toMatch(/[,:;]$/);
    expect(phrase).toContain('y uno más');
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

  it('QUI-1458: «Listo» que entregó solo se anuncia como listo; con la opción apagada, como entregado', () => {
    const missed = (autoDelivery: boolean) => {
      const own = new KdsVoiceTracker();
      own.sync([ticket()], DAY, T0, undefined, autoDelivery);
      const done = ticket({ status: 'delivered', ready_at: at(2), updated_at: at(2) });
      return kinds(own.sync([done], DAY, T0 + 2 * MINUTE, undefined, autoDelivery));
    };
    expect(missed(true)).toEqual(['ready']);
    expect(missed(false)).toEqual(['delivered']);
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

  it('QUI-1329: un cerrado que solo está en el índice no se anuncia ni al traerlo; deshacerlo sí', () => {
    const done = { id: 7, status: 'delivered' as const, updated_at: at(1) };
    const closed = new Map([[7, { ...done, has_dishes: true, has_deliveries: false }]]);
    const see = (tickets: KitchenTicket[], refs = closed) =>
      kinds(tracker.sync(tickets, DAY, T0, refs));

    expect(see([])).toEqual([]);
    expect(see([ticket(done)])).toEqual([]); // «Ver más»
    expect(see([])).toEqual([]); // vuelve a salir de memoria
    expect(
      see([ticket({ id: 7, status: 'in_preparation', updated_at: at(5) })], new Map()),
    ).toEqual(['reverted']);
  });
});
