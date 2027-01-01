import { GateContext, gateStop, informationOf, wantsSomething } from './workflow-agent-gate.logic';
import type { KnownRecord } from './workflow-agent-closing.logic';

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
