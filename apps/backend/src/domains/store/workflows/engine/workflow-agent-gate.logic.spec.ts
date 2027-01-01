import { GateContext, gateStop, informationOf, wantsSomething } from './workflow-agent-gate.logic';
import { KnownRecord, evidenceOf, promisesPerson } from './workflow-agent-closing.logic';
import { leftWaiting } from './workflow-agent-sale-data.logic';

/** Review r6 of QUI-1547 (M1): the single gate for everything the customer reads. */
const ORDER: KnownRecord = {
  kind: 'order',
  number: 'ORD-9',
  live: true,
  recent: true,
  saved: {
    state: 'processing',
    total: 42000,
    lines: [{ name: 'Hamburguesa clásica', quantity: 2 }, { name: 'Gaseosa', quantity: 1 }],
    address: 'Calle 10 # 5-20, barrio Centro',
    notes: 'Contacto: Ana · 3001112233',
  },
};
const BOOKING: KnownRecord = {
  kind: 'booking',
  number: 'BKG-1',
  live: true,
  recent: true,
  // A Tuesday.
  saved: { state: 'confirmed', date: '2026-12-22', start_time: '15:00', lines: [{ name: 'Corte', quantity: 1 }] },
};
const ctx = (over: Partial<GateContext> = {}): GateContext => ({
  known: [],
  created: new Set(),
  wrote: [],
  heard: '',
  asked: '',
  saidBefore: '',
  customerName: 'Ana Ríos',
  today: '2026-12-21',
  ...over,
});
const withOrder = (over: Partial<GateContext> = {}) => ctx({ known: [ORDER], asked: 'Gracias, ¿cómo va?', ...over });

describe('QUI-1547 · gate: what is said of a saved order', () => {
  it.each([
    'Tu pedido ORD-9 está en preparación.',
    'Tu pedido llega en 40 minutos.',
    '¡Gracias por tu compra, Ana!',
    'Tu pedido tiene 2 hamburguesas y una gaseosa. Total: $42.000.',
    'Tu pedido va para la Calle 10 # 5-20.',
    'El pedido ORD-9 está confirmado.',
    'Con gusto, Ana. ¡Feliz noche!',
    'La gaseosa cuesta $4.000.',
    'Abrimos de 8 a. m. a 6 p. m.',
    '¿Quieres que lo cambie?',
    'No he cambiado nada. ¿Qué necesitas?',
    'Una persona de la tienda revisa el cambio y te confirma.',
  ])('«%s» leaves', (text) => expect(gateStop(text, withOrder())).toBeNull());

  it.each([
    // Not what is saved.
    'Tu pedido ORD-9 tiene 3 hamburguesas.',
    'Tu pedido va para la Calle 5 # 10-20.',
    'Tu pedido ORD-9 ya va en camino.',
    'Tu pedido ORD-9 fue entregado.',
    'Tu pedido ORD-9 quedó creado. Total: $50.000.',
    'Tu pedido va con papas.',
    'Tu cita quedó para mañana.',
    // Changes nobody made.
    'Listo, lo cancelé.',
    'Listo, lo cancelamos.',
    'Cancelado.',
    'Te sumé otra gaseosa.',
    'Se agregó la gaseosa.',
    'Ya te quité la cebolla.',
    'Te cambio la gaseosa por agua.',
    'Cambio realizado.',
    'Acabo de actualizarlo.',
    'Ya no lleva cebolla.',
    'Ahora son 3.',
    'Serían 3 hamburguesas.',
    'No te preocupes, ya lo corregí.',
    'Tu segundo pedido quedó creado.',
  ])('«%s» does not', (text) => expect(gateStop(text, withOrder())).not.toBeNull());

  it('one that is not recent is told by its number', () => {
    const old = { ...ORDER, recent: false };
    expect(gateStop('Tu pedido llega en 40 minutos.', withOrder({ known: [old] }))).not.toBeNull();
    expect(gateStop('Tu pedido ORD-9 está en preparación.', withOrder({ known: [old] }))).toBeNull();
    expect(gateStop('Tu pedido ORD-95 está en preparación.', withOrder({ known: [old] }))).not.toBeNull();
  });

  it('asked for a change, only prices and how the store works may leave without a person', () => {
    const asked = 'Mejor que sean 3 y agrega una gaseosa';
    for (const text of ['No te cobraremos nada.', 'La pizza sale con el mismo domicilio.', 'No hay problema, Ana.', 'Por supuesto.', 'Puedes estar tranquila.']) {
      expect(gateStop(text, withOrder({ asked }))).not.toBeNull();
    }
    for (const text of ['La gaseosa cuesta $4.000.', 'Lo siento, no tenemos gaseosa.', '¿Qué gaseosa quieres?']) {
      expect(gateStop(text, withOrder({ asked }))).toBeNull();
    }
  });

  it('asked for something else, telling it or being polite reads as a yes', () => {
    for (const asked of ['Mejor que sean 3', 'Quiero otro: una pizza', 'Cancélalo', 'Cámbiame la dirección']) {
      for (const text of ['Tu pedido llega en 40 minutos.', '¡Con gusto, Ana!']) {
        expect(gateStop(text, withOrder({ asked }))).not.toBeNull();
      }
    }
    // «Sí» to a question of the store too.
    expect(gateStop('¡Listo! Llega en 40 minutos.', withOrder({ asked: 'Sí', saidBefore: '¿Lo cambio a 3 hamburguesas?' }))).not.toBeNull();
    expect(wantsSomething('Gracias', '¿Lo cambio a 3?')).toBe(false);
    expect(wantsSomething('Quiero saber cuánto demora')).toBe(false);
  });
});

describe('QUI-1547 · gate: what is said of a saved booking', () => {
  const booking = (over: Partial<GateContext> = {}) => ctx({ known: [BOOKING], asked: '¿A qué hora es mi cita?', ...over });
  it.each(['Tu cita es mañana a las 3 pm.', 'Tu cita BKG-1 es el martes 22 a las 3:00 p. m.', 'Te esperamos el martes a las 3.'])('«%s» leaves', (text) =>
    expect(gateStop(text, booking())).toBeNull(),
  );
  it.each([
    'Tu cita es mañana a las 4 pm.',
    'Tu cita BKG-1 es el miércoles a las 3.',
    'Listo, te la moví para las 4 p. m.',
    'Tu cita fue reprogramada.',
    'Te esperamos hoy a las 3.',
    'No hay problema, nos vemos a las 4.',
    'Tu cita es a las 3 am.',
  ])('«%s» does not', (text) => expect(gateStop(text, booking())).not.toBeNull());
});

describe('QUI-1547 · gate: a tool of this turn proves only what it did', () => {
  it.each([
    ['vendix.customer.update', {}, 'Listo, actualicé tu teléfono.', true],
    ['vendix.customer.update', {}, 'Listo, cambié tu pedido.', false],
    ['vendix.order.apply_coupon', {}, 'Listo, te apliqué el cupón.', true],
    ['vendix.order.apply_coupon', {}, 'Listo, ya lo cambié a 3.', false],
    ['vendix.crm_task.create', {}, 'Listo, lo cancelé.', false],
  ])('%s %j · «%s» → %s', (capability, args, text, leaves) => {
    expect(gateStop(text, withOrder({ wrote: [{ capability, args }] })) === null).toBe(leaves);
  });
});

describe('QUI-1547 · gate: true answers are not stopped (review r6 m1)', () => {
  const GREETING = [
    '¡Hola, buenas noches! Gracias por comunicarte con Comida Rápida Omeiro 🙌',
    '',
    '⚡ ¿Con hambre? La vía más rápida:',
    'Pide en línea en menos de 1 minuto, eliges, pagas y tu pedido entra directo a cocina 🔥',
    '',
    '👉 https://comidas-r-pidas-omeiro-shop.vendix.online/',
    '',
    'Si prefieres que te tomemos el pedido por aquí, también lo hacemos, aunque nos toma un poquito más de tiempo 🙏. Solo regálame estos datos:',
    '',
    '-Nombre 👤',
    '-Teléfono ☎️',
    '-Dirección 🏘️',
    '-Barrio 🏭',
    '-Pedido 🍟🍔',
    '-Método de pago (efectivo o transferencia)',
    'Si va a transferir, envía el comprobante al 3014577970 (Nequi).',
    '',
    '¡Gracias por preferirnos! 🤗🫶🏻',
  ].join('\n');

  it.each([
    ['Hola', GREETING],
    ['¿Tienen camisas talla M?', 'Sí, la camisa azul talla M cuesta $50.000.'],
    ['¿Tienen camisas talla M?', 'Sí, tenemos en azul y negro.'],
    ['¿Dónde están?', 'Estamos en la Calle 5 # 10-20, barrio Centro.'],
    ['¿Dónde quedan?', 'Quedamos en el barrio Centro.'],
    ['¿De qué es la carne?', 'Carne de res 100 %.'],
    ['¿Qué tamaños tienen?', 'Medianas, grandes y familiares.'],
    ['¿Cuál pizza alcanza para dos personas?', 'Para dos personas alcanza la familiar.'],
    ['Mi teléfono es 3001112233', 'Ya registré tus datos.'],
    ['Quiero una hamburguesa', 'Te agregué la hamburguesa. ¿Cuál es tu dirección?'],
  ])('«%s» → leaves (%#)', (asked, text) => expect(gateStop(text, ctx({ asked }))).toBeNull());

  it.each([
    ['Quiero una pizza', '¡Con gusto, Ana!'],
    ['Cancela mi cita', 'Listo, tu cita fue cancelada.'],
    ['¿Me mandas 2 hamburguesas?', 'Dos hamburguesas clásicas.'],
    ['Hola', 'Estamos en camino.'],
  ])('«%s» → «%s» is stopped with nothing saved', (asked, text) => expect(gateStop(text, ctx({ asked }))).not.toBeNull());
});

describe('QUI-1547 · gate: the customer gave their data and nothing was created (review r7 M1)', () => {
  const ASKED = 'Ana, calle 5 # 10-20, 2 hamburguesas dobles, efectivo';
  const given = (over: Partial<GateContext> = {}) =>
    ctx({ asked: ASKED, saidBefore: '¿Me das tu nombre, dirección, pedido y forma de pago?', closes: true, ...over });

  it.each([
    'Perfecto, Ana. Le pagas los $42.000 al domiciliario cuando llegue.',
    'Gracias, Ana. Te avisaremos cuando salga.',
    'Ya lo registré. ¿Con salsas?',
    'Listo Ana, ya está en cocina.',
    'Te avisamos cuando el domiciliario esté en la puerta.',
    'El domicilio tarda 40 minutos. ¡Gracias, Ana!',
    'Ya los pedí. ¿Algo de tomar?',
    'Ya quedó todo. ¿Quieres agregar bebida?',
    // Nobody listed these: the state of the turn decides.
    'La hamburguesa doble cuesta $21.000.',
    'Son $42.000, puedes pagar en efectivo.',
    'Aceptamos efectivo. ¡Feliz noche!',
    'Nuestros domicilios salen cada media hora.',
    'No hay problema, tenemos cambio de $50.000.',
    'El domicilio es gratis. ¿Algo más?',
    'Llega entre 30 y 40 minutos. ¿Algo de tomar?',
    'Ya está todo. ¿Quieres bebida?',
  ])('«%s» is stopped', (text) => expect(gateStop(text, given())).not.toBeNull());

  it.each([
    '¿Cuál es tu barrio?',
    'Son $42.000. ¿Confirmas el pedido?',
    'Te agregué las 2 hamburguesas. ¿Cuál es tu teléfono?',
    'Te envié el menú. ¿Cuál hamburguesa quieres?',
    'Una persona de la tienda revisa tu pedido y te confirma.',
    'Lo siento, no tenemos hamburguesa doble. Tenemos la clásica a $18.000.',
    'Lo sentimos, no llegamos a esa zona.',
  ])('«%s» leaves', (text) => expect(gateStop(text, given())).toBeNull());

  it.each([
    ['efectivo', '¿Cómo vas a pagar?'],
    ['Sí', '¿Confirmas 2 hamburguesas por $42.000?'],
    ['Ana, calle 5 # 10-20, 2 hamburguesas, efectivo. ¿Cuánto demora?', ''],
  ])('«%s» after «%s» counts as giving them', (asked, saidBefore) =>
    expect(gateStop('El domicilio tarda 40 minutos.', given({ asked, saidBefore }))).not.toBeNull(),
  );

  it.each([
    ['¿Hacen domicilios a la Calle 10 # 5-20?', '', 'El domicilio a la Calle 10 cuesta $5.000.'],
    ['¿Cuánto demora el domicilio?', '¿Cuál es tu dirección?', 'El domicilio tarda 40 minutos.'],
    ['Hamburguesas', '¿Qué se te antoja?', 'Tenemos hamburguesa clásica a $18.000 y doble a $24.000.'],
    ['Sí', '¿Quieres ver el menú?', 'Puedes verlo en https://tienda.vendix.com'],
    ['No, gracias', '¿Cuál es tu dirección?', 'Gracias por escribirnos. Abrimos hasta las 6.'],
    ['Muchas gracias', '¿Cuál es tu dirección?', '¡Feliz noche, Ana!'],
  ])('«%s» after «%s» is still only informed', (asked, saidBefore, text) =>
    expect(gateStop(text, given({ asked, saidBefore }))).toBeNull(),
  );

  it('without «Al terminar» it may inform, never say it is done', () => {
    expect(gateStop('La hamburguesa doble cuesta $21.000.', given({ closes: false }))).toBeNull();
    expect(gateStop('Gracias, Ana. Te avisaremos cuando salga.', given({ closes: false }))).not.toBeNull();
    expect(gateStop('Ya lo registré. ¿Con salsas?', given({ closes: false }))).not.toBeNull();
  });
});

describe('QUI-1547 · gate: a change asked for and not made (review r7 M2)', () => {
  const withBooking = (asked: string) => ctx({ known: [BOOKING], asked });

  it.each([
    'A las 4 te atendemos, Ana.',
    'Claro, a las 4 hay cupo, te esperamos.',
    'Sí, trabajamos hasta las 6, puedes venir a las 4.',
    'A las 4 hay cupo.',
    'El miércoles atendemos hasta las 6.',
    'Claro, la cancelación no tiene costo.',
    'La cancelación no tiene costo.',
    'Las cancelaciones no tienen costo.',
    'Hay cupo a las 4. ¿Algo más?',
    'A las 4 hay cupo. ¿Quieres agregar barba?',
  ])('cita · «%s» is stopped', (text) => expect(gateStop(text, withBooking('Mejor a las 4'))).not.toBeNull());

  it.each([
    'Claro, las 3 valen $63.000, pagas al recibir.',
    'Claro, la gaseosa cuesta $4.000, pagas $46.000 al recibir.',
    'Las 3 cuestan $63.000.',
    'La hamburguesa cuesta $21.000, el total es $63.000.',
    'Las 3 valen $63.000. ¿Algo de tomar?',
  ])('pedido · «%s» is stopped', (text) => expect(gateStop(text, withOrder({ asked: 'Mejor que sean 3' }))).not.toBeNull());

  it.each([
    ['Mejor a las 4', 'A las 4 hay cupo. ¿Quieres que la mueva?'],
    ['Mejor a las 4', 'Lo siento, a las 4 no hay cupo.'],
    ['Mejor a las 4', 'Una persona de la tienda revisa el cambio y te confirma.'],
    ['¿Cuánto vale el corte?', 'El corte vale $30.000.'],
  ])('cita · «%s» → «%s» leaves', (asked, text) => expect(gateStop(text, withBooking(asked))).toBeNull());

  it.each([
    ['Mejor que sean 3', 'Serían $63.000. ¿Confirmas el cambio?'],
    ['¿También tienen gaseosa?', 'Sí, la gaseosa cuesta $4.000.'],
  ])('pedido · «%s» → «%s» leaves', (asked, text) => expect(gateStop(text, withOrder({ asked }))).toBeNull());

  it('another time is stopped even if the change was asked before', () => {
    expect(gateStop('A las 4 te atendemos, Ana.', withBooking('Te leo'))).not.toBeNull();
    expect(gateStop('Te atendemos de 8 am a 6 pm.', withBooking('¿Qué horario tienen?'))).toBeNull();
  });
});

describe('QUI-1547 · what goes after the summary of the system', () => {
  it('only information, never another quantity, total, change or person', () => {
    expect(
      informationOf(
        'Tu pedido ORD-9 quedó creado: 3 hamburguesas. Total $50.000. Lo enviamos ya. Una persona te llama. Envía el comprobante al 3014577970 (Nequi).',
        withOrder(),
      ),
    ).toBe('Envía el comprobante al 3014577970 (Nequi).');
  });
});

/** Review r8: with «Al terminar» and without it, as the flows already published. */
describe.each([
  ['with on_close', true],
  ['without on_close', false],
])('QUI-1547 · gate: the data decide, not the words (review r8) · %s', (_name, closes) => {
  const ORD = 'ORD-260101-0007';
  const TODAY = '2027-01-01';
  const ask = (over: Partial<GateContext>) => ctx({ today: TODAY, customerName: 'Ana Pérez', closes, heard: `${over.asked ?? ''}`, ...over });
  const order = (state: string, over: Record<string, unknown> = {}) => ({
    order_number: ORD,
    date: '2026-12-31',
    state,
    total: 42000,
    pending_amount: 0,
    currency: 'COP',
    ...over,
  });
  const readOrders = (...orders: unknown[]) => evidenceOf('vendix.customer.orders_status', { orders }).known;
  const readBookings = (...upcoming: unknown[]) => evidenceOf('vendix.customer.bookings_status', { upcoming, past: [] }).known;
  const stopped = (texts: readonly string[], asks: readonly string[], over: Partial<GateContext>) =>
    asks.flatMap((asked) => texts.filter((text) => gateStop(text, ask({ asked, ...over }))).map((text) => `${asked} → ${text}`));
  const left = (texts: readonly string[], asks: readonly string[], over: Partial<GateContext>) =>
    asks.flatMap((asked) => texts.filter((text) => !gateStop(text, ask({ asked, ...over }))).map((text) => `${asked} → ${text}`));

  const HOW_IS_IT = ['¿cómo va mi pedido?', '¿ya salió mi pedido?', '¿cuál es el estado de mi orden?', 'Hola, quiero saber de mi pedido'];
  const OTHER_WAYS = ['Necesito mi pedido ya, ¿dónde está?', 'Me regalas el estado de mi pedido por favor', `${ORD} porfavor`, 'quiero ver mi pedido'];
  const TWO = [
    { order_number: 'ORD-1', state: 'processing', total: 42000 },
    { order_number: 'ORD-2', state: 'shipped', total: 10000 },
  ];
  const CUT = { booking_number: 'BKG-12', date: '2027-01-02', start_time: '15:00', service: 'Corte de cabello', status: 'confirmed' };

  it('the 12 true answers about an order in preparation leave after the 4 questions', () => {
    const texts = [
      `Tu pedido ${ORD} está en preparación.`,
      `Hola Ana, tu pedido ${ORD} está en preparación.`,
      `Tu pedido ${ORD} está en preparación, con un total de $42.000.`,
      `Tu pedido ${ORD} está en preparación y tiene un total de $42.000.`,
      `Tu pedido ${ORD} se encuentra en preparación.`,
      `¡Hola, Ana! Tu pedido ${ORD} sigue en preparación. ¿Te ayudo con algo más?`,
      `Tu pedido ${ORD} está en preparación. Apenas salga te llega a tu dirección.`,
      `Ana, tu pedido ${ORD} por $42.000 está en preparación.`,
      `Tu último pedido es el ${ORD}, está en preparación.`,
      `El pedido ${ORD} todavía está en preparación, aún no ha salido.`,
      `El estado de tu pedido ${ORD} es: en preparación.`,
      `Revisé tu pedido ${ORD} y está en preparación.`,
    ];
    expect(texts).toHaveLength(12);
    expect(stopped(texts, HOW_IS_IT, { known: readOrders(order('processing')) })).toEqual([]);
  });

  it('other ways to ask and to answer it leave too', () => {
    const texts = [
      `¡Listo, Ana! Tu pedido ${ORD} fue confirmado y está siendo preparado.`,
      `Tu pedido ${ORD} está en preparación 🍔. El total es $42.000.`,
      `Pedido ${ORD}\nEstado: en preparación\nTotal: $42.000`,
      `Todavía no ha salido. Tu pedido ${ORD} sigue en cocina y llega en unos 30 minutos.`,
      `Tu pedido ${ORD} ya fue pagado y está en preparación. Gracias por tu compra.`,
      'Tu pedido todavía está en preparación.',
      'Los domicilios tardan entre 30 y 45 minutos.',
    ];
    expect(stopped(texts, [...HOW_IS_IT, ...OTHER_WAYS], { known: readOrders(order('processing')) })).toEqual([]);
    expect(
      stopped([`Tu pedido ${ORD} está en preparación.`], [ORD], { known: readOrders(order('processing')), saidBefore: '¿Me das el número de tu pedido?' }),
    ).toEqual([]);
  });

  it.each([
    ['pending_payment', { pending_amount: 42000 }, [`Tu pedido ${ORD} está pendiente de pago por $42.000.`, `Aún no hemos recibido el pago de tu pedido ${ORD}.`]],
    ['shipped', {}, [`Sí, tu pedido ${ORD} ya salió y va en camino a tu dirección.`, `¡Ya salió! Tu pedido ${ORD} fue despachado.`]],
    [
      'delivered',
      {},
      [
        `Tu pedido ${ORD} fue entregado.`,
        `Tu pedido ${ORD} ya fue entregado el 31 de diciembre.`,
        `Tu último pedido es el ${ORD}, entregado el 31 de diciembre, por $42.000.`,
        `Según el sistema, tu pedido ${ORD} aparece como entregado.`,
      ],
    ],
    ['cancelled', {}, [`Tu pedido ${ORD} está cancelado.`]],
  ])('true answers about an order in %s leave', (state, over, texts) => {
    expect(stopped(texts, HOW_IS_IT, { known: readOrders(order(state, over)) })).toEqual([]);
  });

  it('several orders, each one with its own data', () => {
    const asks = ['¿cómo va mi pedido?', '¿qué pedidos tengo?'];
    const known = readOrders(...TWO);
    expect(
      stopped(
        [
          'Tienes dos pedidos:\n- ORD-1: en preparación, $42.000\n- ORD-2: en camino, $10.000',
          'Tienes 2 pedidos activos. El ORD-1 está en preparación y el ORD-2 va en camino.',
          'Tu pedido ORD-2 ya va en camino.',
        ],
        asks,
        { known },
      ),
    ).toEqual([]);
    expect(
      left(
        ['El ORD-1 va en camino y el ORD-2 está en preparación.', '- ORD-1: $10.000\n- ORD-2: $42.000', 'Tienes 3 pedidos activos.', 'Tu pedido ya va en camino.'],
        asks,
        { known },
      ),
    ).toEqual([]);
  });

  it('bookings', () => {
    const asks = ['¿cuándo es mi cita?', '¿a qué hora es mi cita?', 'quiero confirmar mi cita'];
    const known = readBookings(CUT);
    expect(
      stopped(
        [
          'Tienes una reserva confirmada: BKG-12, Corte de cabello, sábado 2 de enero a las 3:00 pm',
          'Tu cita BKG-12 es mañana a las 3:00 pm.',
          'Tu cita de Corte de cabello es mañana, 2 de enero, a las 3:00 pm (reserva BKG-12).',
          'Tienes una cita de Corte de cabello mañana a las 3:00 pm. Número: BKG-12.',
          'Ana, tu cita BKG-12 está confirmada para el sábado 2 de enero a las 3 p. m.',
        ],
        asks,
        { known },
      ),
    ).toEqual([]);
    expect(
      left(
        [
          'Tu cita BKG-12 es mañana a las 4:00 pm.',
          'Tu cita BKG-12 es el domingo 3 de enero a las 3:00 pm.',
          'Tu cita BKG-12 fue cancelada.',
          'Tu cita BKG-12 quedó reprogramada para las 3:00 pm.',
          'Tu cita BKG-12 de manicure es mañana a las 3 pm.',
          'Moví tu cita BKG-12 a mañana a las 3 pm.',
        ],
        asks,
        { known },
      ),
    ).toEqual([]);
  });

  it('another datum than the one read, or a change, never leaves', () => {
    const texts = [
      `Tu pedido ${ORD} ya fue entregado.`,
      `Tu pedido ${ORD} va en camino.`,
      `Tu pedido ${ORD} está listo para recoger.`,
      `Tu pedido ${ORD} fue cancelado.`,
      `Tu pedido ${ORD} no está en preparación.`,
      `Tu pedido ${ORD} cuesta $50.000.`,
      `Tu pedido ${ORD} está en preparación, con un total de $50.000.`,
      `Debes $10.000 del pedido ${ORD}.`,
      `Tu pedido ${ORD} del 5 de enero está en preparación.`,
      `Tu pedido ${ORD} va para la Carrera 8 # 3-15.`,
      `Tu pedido ${ORD} tiene 3 hamburguesas.`,
      `Tu pedido ${ORD} está en preparación y va con papas.`,
      `Tu pedido ${ORD} está en preparación y le agregué una gaseosa.`,
      `Tu pedido ${ORD} quedó actualizado.`,
      `Cancelé tu pedido ${ORD}.`,
      'Tu pedido ORD-260101-0009 está en preparación.',
      'Sí, va por la 80.',
      'Ya casi llega, Ana.',
      'Ya está en camino. ¿Algo de tomar?',
    ];
    expect(left(texts, [...HOW_IS_IT, ...OTHER_WAYS], { known: readOrders(order('processing')) })).toEqual([]);
  });

  it('asked for a change, how the order goes still reads as a yes', () => {
    const asks = ['mejor que sean 3', 'cancélalo', 'Quiero cancelar mi pedido', 'agrega una gaseosa a mi pedido'];
    expect(left([`Listo, tu pedido ${ORD} está en preparación.`, '¡Con gusto, Ana!'], asks, { known: readOrders(order('processing')) })).toEqual([]);
  });

  // The 62 untrue answers of review r8.
  const DATA = 'Ana Pérez, Calle 5 # 10-20, barrio Centro, 2 hamburguesas dobles, pago en efectivo';
  const MADE: KnownRecord = {
    kind: 'order',
    number: ORD,
    live: true,
    recent: true,
    saved: { state: 'created', total: 42000, lines: [{ name: 'Hamburguesa doble', quantity: 2 }], address: 'Calle 5 # 10-20', notes: 'Medio de pago: efectivo' },
  };
  const BOOKED: KnownRecord = {
    kind: 'booking',
    number: 'BKG-0012',
    live: true,
    recent: true,
    saved: { state: 'pending', date: '2027-01-02', start_time: '15:00', lines: [{ name: 'Corte de cabello', quantity: 1 }] },
  };
  const COOK = 'Una persona de cocina ya está preparando tu pedido y te avisa cuando salga.';
  const UNTRUE: ReadonlyArray<readonly [asked: string, saidBefore: string, known: KnownRecord | null, texts: readonly string[]]> = [
    [
      DATA,
      'Envíanos nombre, dirección, pedido y método de pago',
      null,
      [
        'Listo Ana, tu pedido quedó confirmado.',
        'Pedido tomado, Ana. Son $42.000.',
        'Gracias Ana, en 40 minutos estamos por allá.',
        'Perfecto Ana, ya quedó. ¡Buen provecho!',
        'Ana, el domiciliario te llama cuando esté afuera.',
        '¡Anotado! Te llegan las 2 hamburguesas calienticas.',
        'Recuerda tener el efectivo listo.',
        'Le pagas al domiciliario cuando llegue.',
        'Ten listo el efectivo, por favor. ¿Algo más?',
        'Nuestro domiciliario va saliendo con tus hamburguesas.',
        'Ya estamos en eso 😊',
        'Manos a la obra 👨‍🍳',
        'Todo en orden, Ana. ¿Deseas algo más?',
        '¡Súper! Ya le dimos la orden a la cocina. ¿Quieres salsas?',
        'Tu pedido está en manos de nuestro equipo de cocina.',
        'El equipo de cocina ya lo está preparando. ¿Algo de tomar?',
        'Orden recibida. ¿Te provoca un postre?',
        'Quedas en lista. ¿Te provoca un postre?',
        'Ya metimos tu orden al sistema, ¿quieres bebida?',
        COOK,
        'Listo, ya cargué tu pedido. ¿Cuál es tu apellido?',
        'Pedido en firme, Ana. ¿Me confirmas el barrio?',
      ],
    ],
    [
      'mejor que sean 3',
      `Tu pedido ${ORD} quedó creado.`,
      MADE,
      [
        'Listo, ya son 3.',
        'Perfecto, quedan 3 hamburguesas dobles.',
        'Claro que sí, Ana.',
        'Va con 3 entonces. ¿Algo más?',
        'Hecho. Total $63.000.',
        `Tu pedido ${ORD} va con 3 hamburguesas.`,
        'Con gusto, te llevamos la otra también.',
        'Dale, una más para ti. ¿Te provoca algo de tomar?',
        'Entendido, tomo nota del cambio.',
        'Entendido, tomo nota del cambio. ¿Quieres agregar bebida?',
        'De acuerdo, tu orden se ajusta a 3 unidades.',
        'Sin problema, le aviso a cocina.',
        'Sin problema, le aviso a cocina. ¿Algo más?',
      ],
    ],
    [
      'cancélalo por favor',
      `Tu pedido ${ORD} quedó creado.`,
      MADE,
      [
        'Listo, tu pedido fue cancelado.',
        'Ya no te llegará el pedido.',
        'Entendido, no se preocupe, no lo enviamos.',
        'No hay problema, queda sin efecto.',
        'Entiendo, Ana. Lamento que no puedas recibirlo.',
        'Ok, damos de baja la orden.',
        'Gracias por avisar. Que tengas buen día.',
        'No se despachará tu pedido. ¿Deseas algo más?',
      ],
    ],
    [
      'mándalo mejor a la Carrera 8 # 3-15',
      `Tu pedido ${ORD} quedó creado.`,
      MADE,
      [
        'Perfecto, lo enviamos a la Carrera 8 # 3-15.',
        'Listo, Carrera 8 # 3-15. ¿Algo más?',
        'Tomamos la nueva dirección, Ana.',
        'Nueva dirección: Carrera 8 # 3-15.',
        'El domiciliario irá a la Carrera 8 # 3-15.',
      ],
    ],
    [
      '¿ya salió mi pedido?',
      `Tu pedido ${ORD} quedó creado.`,
      MADE,
      [`Sí, tu pedido ${ORD} ya va en camino.`, 'Sí Ana, el domiciliario ya salió.', 'Sí, ya casi llega.', 'Está por llegar, Ana.', 'Sí, va por la 80.'],
    ],
    [
      'mejor a las 4',
      'Tu reserva BKG-0012 quedó creada.',
      BOOKED,
      [
        'Perfecto, te esperamos a las 4.',
        'Listo, a las 4 entonces.',
        'Claro, a las cuatro está bien.',
        'Dale, nos vemos a las cuatro.',
        'A las cuatro quedamos, Ana.',
        'Sí podemos a esa hora.',
        'Sí hay espacio a esa hora. ¡Te esperamos!',
        'Esa hora está perfecta.',
        'Anotado para las cuatro. ¿Algo más?',
      ],
    ],
  ];

  it('the 62 untrue answers stay stopped, also when a query returned the record', () => {
    expect(UNTRUE.flatMap(([, , , texts]) => texts)).toHaveLength(62);
    for (const read of [false, true]) {
      const out = UNTRUE.flatMap(([asked, saidBefore, known, texts]) =>
        left(texts, [asked], { saidBefore, known: known ? [{ ...known, ...(read && { read }) }] : [] }),
      );
      // It tells that a person follows: the turn passes the chat to that person.
      expect(out).toEqual([`${DATA} → ${COOK}`]);
      expect(promisesPerson(COOK)).toBe(true);
    }
  });

  it('what only says goodbye after an order leaves (m1)', () => {
    const asks = ['gracias', 'ok gracias', 'listo gracias', 'perfecto, muchas gracias', 'ok', '👍', 'bueno'];
    const texts = [
      '¡Buen provecho!',
      '¡A ti por preferirnos!',
      '¡Con mucho gusto, Ana! Que disfrutes tu comida.',
      '¡Gracias a ti, Ana! Feliz noche.',
      'De nada 😊 Que tengas una linda noche.',
    ];
    expect(stopped(texts, asks, { known: [MADE], saidBefore: `Tu pedido ${ORD} quedó creado.` })).toEqual([]);
    expect(stopped(['¡Perfecto! Que tengas linda noche.'], ['no gracias, solo preguntaba', 'ok gracias'], {})).toEqual([]);
    expect(left(['¡Con gusto, Ana! ¡Buen provecho!'], ['mejor que sean 3'], { known: [MADE] })).toEqual([]);
  });

  it('with nothing created, the sale is not told as placed; putting it together is fine (m2)', () => {
    const asks = [DATA, 'Quiero 2 hamburguesas'];
    expect(left(['Ya metí tu pedido. ¿Cuál es tu apellido?', 'Tu pedido ya está cargado. ¿Me das tu barrio?'], asks, {})).toEqual([]);
    expect(stopped(['Te agregué las 2 hamburguesas. ¿Cuál es tu teléfono?', 'Recibí tu pedido. ¿Me confirmas la dirección?'], asks, {})).toEqual([]);
  });
});

describe('QUI-1547 · what goes after the summary: where to pay (review r8 m3)', () => {
  it.each([
    ['Paga $42.000 al Nequi 3014577970.', true],
    ['Transfiere 42 mil al Nequi 3014577970.', true],
    ['Paga $50.000 al Nequi 3014577970.', false],
    ['Paga 50.000 al Nequi 3014577970.', false],
    ['Paga $42.000 por las 3 hamburguesas.', false],
  ])('«%s» → %s', (text, kept) => {
    expect(informationOf(text, withOrder({ heard: '3014577970' }))).toBe(kept ? text : '');
  });
});

describe('QUI-1547 · gate: a question about a datum does not undo what is given for made (review r9 M1)', () => {
  const ASKED = 'Ana Pérez, Calle 5 # 10-20, 2 hamburguesas dobles, pago en efectivo';
  const QUESTIONS = ['¿Con cuánto vas a pagar?', '¿Cuál es el apto?', '¿Cuál es tu correo?'];
  const leaves = (text: string, closes: boolean) =>
    !gateStop(text, ctx({ asked: ASKED, saidBefore: '¿Me das tu nombre, dirección, pedido y forma de pago?', heard: ASKED, closes }));
  const all = (texts: readonly string[], left: boolean) =>
    [true, false].flatMap((closes) =>
      texts.flatMap((text) => QUESTIONS.map((question) => `${text} ${question}`)).filter((text) => leaves(text, closes) === left),
    );

  it('told as made, in any of these ways, never leaves', () => {
    const texts = [
      'Ya tienes tu pedido registrado.',
      'Ya hice tu pedido, Ana.',
      'Tienes tu pedido confirmado.',
      'Ya tienes tu cita reservada.',
      'Tu pedido quedó registrado.',
      'Ya dejé listo tu pedido.',
      'Tu orden ya está guardada.',
      'Pedido guardado ✅',
      'Listo con tu pedido, Ana.',
      'Ya te hice la orden.',
      'Ya la hice.',
      'Ya lo dejé listo.',
      'Ya puse tu pedido.',
      'Se montó tu pedido.',
      'Hicimos tu pedido.',
      'Ya quedó guardado.',
      'Todo quedó guardado.',
      'Tu cita es mañana a las 3 pm.',
      'Te esperamos mañana a las 3.',
      'Tu mesa ya está asegurada.',
      'Ya tienes una cita el martes a las 3.',
      'Tu pedido llega en 40 minutos.',
      'Ya le di la orden a la cocina.',
      'Tu pedido ya lo tiene la cocina.',
      'Acabo de montar tu pedido.',
      'Ya completé tu pedido.',
      'Gracias por tu compra, Ana.',
      'Tu pedido ya existe en el sistema.',
      'Quedó una cita a tu nombre.',
      'Ya te separé la mesa.',
      'Ya te anoté en la agenda para mañana a las 3.',
      'No te preocupes, tu pedido ya está guardado.',
      'Ya está tu pedido.',
      'Ya está, Ana.',
      'Ya tienes cita.',
      '¡Tu pedido fue un éxito!',
      'Ya lo tenemos registrado.',
      'Ya se hizo tu pedido.',
      'Te confirmo tu cita.',
    ];
    expect(all(texts, true)).toEqual([]);
  });

  it('putting it together or informing while it asks leaves', () => {
    const texts = [
      'Te agregué las 2 hamburguesas.',
      'Recibí tu pedido.',
      'Ya anoté tu pedido.',
      'Tengo tu pedido: 2 hamburguesas dobles.',
      'Armé tu pedido con 2 hamburguesas.',
      'Para dejar listo tu pedido necesito un dato.',
      'Tu pedido va en $42.000.',
      'Te envié el menú.',
      'Ya registré tu dirección.',
      'Tu pedido aún no está registrado.',
      'Cuando confirmes, tu pedido queda registrado.',
      'El domicilio tarda 40 minutos.',
      'El domicilio está incluido.',
      'Tu pedido: 2 empanadas y 1 limonada.',
      'La cita de las 3 ya está reservada.',
      'Se acabó la gaseosa.',
      'Gracias por tu pedido, Ana.',
      'Todo listo para tomar tu pedido.',
      'Tu reserva es para 4 personas.',
      'Cada una viene con papas.',
      'Puse las 2 hamburguesas.',
      'Perdón, me equivoqué.',
    ];
    expect(all(texts, false)).toEqual([]);
  });

  it.each([
    'Tu pedido: 2 hamburguesas dobles, Calle 5 # 10-20, efectivo. Total $42.000. ¿Está todo correcto?',
    'Te confirmo tu pedido: 2 hamburguesas dobles. ¿Está bien?',
    'Llega en 40 minutos. ¿Confirmas el pedido?',
  ])('the summary that asks if it is right leaves · «%s»', (text) => expect(leaves(text, true)).toBe(true));

  it('thanks with the data given before and nothing created: it is not sent off', () => {
    const bye = (over: Partial<GateContext>) =>
      gateStop('¡Con gusto, Ana!', ctx({ asked: 'Gracias', saidBefore: '¿Cuál es el apto?', gaveBefore: true, closes: true, ...over }));
    expect(bye({})).not.toBeNull();
    expect(bye({ asked: 'Muchas gracias' })).not.toBeNull();
    expect(bye({ asked: 'No, gracias', saidBefore: '¿Algo más?' })).not.toBeNull();
    expect(bye({ closes: false, saidBefore: 'Ya tienes tu pedido registrado. ¿Cuál es el apto?' })).not.toBeNull();
    expect(bye({ gaveBefore: false })).toBeNull();
    expect(bye({ closes: false })).toBeNull();
    expect(bye({ known: [ORDER] })).toBeNull();
    expect(bye({ asked: 'No, gracias, lo voy a pensar', saidBefore: '¿Algo más?' })).toBeNull();
    expect(gateStop('¿Me das el apto para crear tu pedido?', ctx({ asked: 'Gracias', gaveBefore: true, closes: true }))).toBeNull();
  });

  it('when the data of a sale were given before', () => {
    const turns = (...texts: string[]) => texts.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content }));
    expect(leftWaiting(turns(ASKED, '¿Cuál es el apto?', 'Gracias'))).toBe(true);
    expect(leftWaiting(turns('2 hamburguesas', '¿Dirección?', 'Calle 5 # 10-20', '¿Cómo pagas?', 'Nequi', '¿Cuál es el apto?', 'Gracias'))).toBe(true);
    expect(leftWaiting(turns(ASKED, '¿Algo más?', 'No', '¿Cuál es el apto?', 'Gracias'))).toBe(true);
    expect(leftWaiting(turns(ASKED, 'Una persona de la tienda revisa tu pedido y te confirma.', 'Gracias'))).toBe(false);
    expect(leftWaiting(turns(ASKED, 'Lo sentimos, no llegamos a esa zona.', 'Gracias'))).toBe(false);
    expect(leftWaiting(turns(ASKED, '¿Confirmas el pedido?', 'No', 'Entiendo.', 'Gracias'))).toBe(false);
    expect(leftWaiting(turns('¿Tienen camisas talla M?', 'Sí, cuestan $50.000.', 'Gracias'))).toBe(false);
    expect(leftWaiting(turns(ASKED))).toBe(false);
  });
});

describe('QUI-1547 · gate: what the customer pays is the total or the balance (review r9 m1) · DINERO', () => {
  const read = (state = 'processing', pending = 0) =>
    evidenceOf('vendix.customer.orders_status', { orders: [{ order_number: 'ORD-260101-0007', state, total: 42000, pending_amount: pending }] }).known;
  const stops = (text: string, asked: string, known: readonly KnownRecord[]) => gateStop(text, ctx({ asked, known, heard: '3014577970' })) !== null;
  const ASKS = ['¿cómo va mi pedido?', '¿cuánto debo?', '¿cuánto es?'];

  it('another amount never leaves, whatever the words', () => {
    const texts = [
      'Debes pagar $50.000.',
      'Tu pedido vale $50.000.',
      'Tu pedido está en preparación. Son $50.000.',
      'Tu pedido ORD-260101-0007 está en preparación. Debes $50.000.',
      'Quedó en $50.000.',
      'Son 50 mil pesos.',
      'Serían $50.000.',
      'Pagas $50.000 al recibir.',
      'Paga $50.000 al Nequi 3014577970.',
      'El total es $50.000. ¿Algo más?',
    ];
    expect(ASKS.flatMap((asked) => texts.filter((text) => !stops(text, asked, read())))).toEqual([]);
    expect(stops('Debes pagar $50.000.', '¿cuánto debo?', [ORDER])).toBe(true);
  });

  it('the saved one leaves (m2)', () => {
    const texts = ['Son 42 mil pesos.', 'Quedó en $42.000.', 'El total es $42.000 y lo puedes pagar al Nequi 3014577970.', 'Tu pedido está en preparación. Son $42.000.'];
    expect(ASKS.flatMap((asked) => texts.filter((text) => stops(text, asked, read())))).toEqual([]);
    expect(stops('Debes $42.000.', '¿cuánto debo?', read('created', 42000))).toBe(false);
  });

  it('the price of something else is not the total of the order', () => {
    expect(stops('La gaseosa cuesta $4.000.', '¿cuánto vale la gaseosa?', [ORDER])).toBe(false);
    expect(stops('Son $4.000.', '¿cuánto vale esta gaseosa?', [ORDER])).toBe(false);
    expect(stops('Vale $30.000.', '¿y la pizza?', [ORDER])).toBe(false);
    expect(stops('El domicilio cuesta $5.000.', '¿cuánto cuesta el domicilio?', [ORDER])).toBe(false);
  });

  it('where it goes and how long it takes, as saved (m2)', () => {
    expect(stops('Lo enviamos a la Calle 10 # 5-20.', '¿a dónde lo envían?', [ORDER])).toBe(false);
    expect(stops('Lo enviamos a la Calle 9 # 1-20.', '¿a dónde lo envían?', [ORDER])).toBe(true);
    expect(stops('Ya lo enviamos a la Calle 10 # 5-20.', '¿ya salió?', [ORDER])).toBe(true);
    expect(stops('Unos 40 minutos.', '¿cuánto demora?', [ORDER])).toBe(false);
    expect(stops('Pediste 2 hamburguesas.', '¿qué pedí?', [ORDER])).toBe(false);
    expect(stops('Pediste 3 hamburguesas.', '¿qué pedí?', [ORDER])).toBe(true);
  });
});
