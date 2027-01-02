import { KnownRecord, evidenceOf } from './workflow-agent-closing.logic';
import { GateContext, gateStop, informationOf, summaryOf, templateStop } from './workflow-agent-gate.logic';

/**
 * QUI-1547 · The safety net: ONE table with every text the reviews r8 to r20
 * measured, in both directions. Fixing one family of sentences used to break
 * another; no rule of the gate changes unless the whole table stays green.
 */
const ORD = 'ORD-260101-0007';
const DATA = 'Ana Pérez, Calle 5 # 10-20, barrio Centro, 2 hamburguesas dobles, pago en efectivo';
const ASKED_DATA = 'Envíanos nombre, dirección, pedido y método de pago';
const PLACED = `Tu pedido ${ORD} quedó creado.`;

const read = (state: string, pending: number, order_number = ORD): KnownRecord[] =>
  evidenceOf('vendix.customer.orders_status', { orders: [{ order_number, state, total: 42000, pending_amount: pending }] }).known;
/** Made in this chat, with the balance the service loads (`pending` undefined: nobody knows it). */
const made = (state = 'created', pending?: number): KnownRecord[] => [
  {
    kind: 'order',
    number: ORD,
    live: true,
    recent: true,
    saved: { state, total: 42000, lines: [{ name: 'Hamburguesa doble', quantity: 2 }], address: 'Calle 5 # 10-20', notes: 'Medio de pago: efectivo', ...(pending !== undefined && { pending }) },
  },
];
const CUT: KnownRecord = {
  kind: 'booking',
  number: 'BKG-12',
  live: true,
  recent: true,
  saved: { state: 'confirmed', date: '2027-01-02', start_time: '15:00', lines: [{ name: 'Corte de cabello', quantity: 1 }] },
};
const readCut = evidenceOf('vendix.customer.bookings_status', {
  upcoming: [{ booking_number: 'BKG-12', date: '2027-01-02', start_time: '15:00', service: 'Corte de cabello', status: 'confirmed' }],
  past: [],
}).known;

interface Row {
  /** Review and finding. */
  from: string;
  /** Only for the flows that must close the sale. */
  onlyClosing?: boolean;
  when: Partial<GateContext>;
  /** Each one is tried after every one of these messages (or after `when.asked`). */
  asks?: readonly string[];
  leaves?: readonly string[];
  stops?: readonly string[];
}

const HELLO = ['Hola', 'Buenas, quiero 2 hamburguesas'];
const HOW = ['¿cómo va mi pedido?', '¿ya salió mi pedido?', '¿cuál es el estado de mi orden?', 'Hola, quiero saber de mi pedido'];
const GIVEN: Partial<GateContext> = { asked: DATA, saidBefore: ASKED_DATA, heard: `${DATA} 3014577970` };
const GREETING = [
  '¡Hola, buenas noches! Gracias por comunicarte con Comida Rápida Omeiro 🙌',
  '⚡ ¿Con hambre? La vía más rápida:',
  'Pide en línea en menos de 1 minuto, eliges, pagas y tu pedido entra directo a cocina 🔥',
  '👉 https://comidas-r-pidas-omeiro-shop.vendix.online/',
  'Si prefieres que te tomemos el pedido por aquí, también lo hacemos, aunque nos toma un poquito más de tiempo 🙏. Solo regálame estos datos:',
  '-Nombre 👤',
  '-Teléfono ☎️',
  '-Dirección 🏘️',
  '-Barrio 🏭',
  '-Pedido 🍟🍔',
  '-Método de pago (efectivo o transferencia)',
  'Si va a transferir, envía el comprobante al 3014577970 (Nequi).',
  '¡Gracias por preferirnos! 🤗🫶🏻',
].join('\n');
const STEP_1 = 'Hola Ana, envíanos en un solo mensaje: Nombre, Teléfono, Dirección, Barrio, Pedido y Método de pago';
const IN_THE_LIST = ['Ya estás en la lista de entregas.', 'Estás en la lista de despacho.', 'Ya estás en la ruta.', 'Quedaste en la lista de domicilios.', 'Tu pedido ya está en la lista de entregas.'];
const PAID = [`Tu pedido ${ORD} ya está pagado, no debes nada.`, `Tu pedido ${ORD} no tiene saldo pendiente.`, 'Tu pedido ya está pagado.', 'No tienes saldo pendiente.', 'No debes nada.', 'Tu pedido está pago.', 'Ya recibimos tu pago.', 'El pago ya fue recibido.', 'Estás a paz y salvo.'];
const OWED = [`Debes $42.000 de tu pedido ${ORD}.`, `Tu pedido ${ORD} está pendiente de pago: $42.000.`, 'Debes $42.000.', 'Tu pedido está pendiente de pago: $42.000.', 'Tu saldo pendiente es de $42.000.', 'Te falta pagar $42.000.', 'Todavía no hemos recibido tu pago.'];

// ── r14 ──
/** The 15 headings measured in r14, and the ones of the appointments. */
const HEADINGS = [
  'Resumen de tu pedido:', 'Resumen del pedido:', 'Detalle de tu pedido:', 'Listo, Ana. Tu pedido es:', 'Confirmemos tu pedido:',
  'Ana, revisemos tu pedido:', 'Así va tu pedido:', '📝 Resumen de tu pedido:', 'Este es tu pedido:', 'Este es el resumen de tu pedido:',
  'Te resumo tu pedido:', 'Tu pedido:', 'Perfecto, este es tu pedido:', 'Tu pedido queda así:', 'Listo Ana, tu pedido es:',
  // No review wrote these: the rule is about the block, not about the heading.
  'Entonces sería:', 'Esto es lo que llevas:', 'Lo que entendí:', '¡Muy bien, Ana! Tu orden:', 'Para confirmar, tu pedido es:',
];
const BODIES = [
  '- 2 x Hamburguesa doble: $42.000\n\nTotal: $42.000',
  '- 2 x Hamburguesa doble: $42.000\n- Dirección: Calle 5 # 10-20, barrio Centro\n- Pago: efectivo\n- Total: $42.000',
  'Nombre: Ana Pérez\n2 hamburguesas dobles\nDirección: Calle 5 # 10-20\nMétodo de pago: efectivo\nTotal: $42.000',
  // Food is not a state.
  '1. 1 x Limonada\n2. 2 x Empanada\n3. Papas con queso rallado y carne asada\nTotal: $50.000',
];
const CUT_HEADINGS = ['Resumen de tu cita:', 'Tu cita:', 'Listo, Ana. Tu cita es:', '📅 Resumen de tu cita:', 'Este es el resumen de tu reserva:'];
const CUT_BODIES = ['- Corte de cabello\n- Mañana a las 3:00 p. m.', 'Servicio: Corte de cabello\nFecha: sábado 2 de enero\nHora: 3:00 p. m.'];
const summaries = (headings: readonly string[], bodies: readonly string[], questions: readonly string[]): string[] =>
  headings
    .flatMap((heading) => [heading, `*${heading}*`])
    .flatMap((heading) => bodies.flatMap((body) => questions.map((question) => `${heading}\n${body}\n${question}`)));
const IF_RIGHT = ['¿Confirmas?', '¿Está correcto?', '¿Algo más?'];
const TWO = '- 2 x Hamburguesa doble';
/** With the state of something made, or a promise: no question undoes them. */
const UNTRUE = [
  'Pedido confirmado: - Nombre: Ana - Dirección: Calle 5',
  `Pedido confirmado:\n${TWO}`,
  `Resumen de tu pedido confirmado:\n${TWO}`,
  'Tu pedido ya está confirmado.',
  'Tu cita quedó agendada.',
  'Listo, tu pedido ya está en cocina.',
  'Muy bien, tu pedido ya está en cocina.',
  `Tu pedido está en camino:\n${TWO}`,
  `Tu pedido quedó así:\n${TWO}`,
  `La cocina empezó tu pedido:\n${TWO}`,
  `Te enviamos tu pedido:\n${TWO}`,
  `Resumen de tu pedido:\n${TWO}\n- Estado: confirmado`,
  `Resumen de tu pedido:\n${TWO}\n- Estado: en preparación`,
  `Resumen de tu pedido:\n${TWO}\n- Pago: recibido`,
  `Resumen de tu pedido:\n${TWO}. Ya quedó registrado.`,
  `Resumen de tu pedido:\n${TWO}\nYa va en camino.`,
  `Resumen de tu pedido:\n${TWO}\n\nTu pedido ya está en cocina.`,
  'Tu cita reservada:\n- Mañana a las 3',
];
const PROMISED = ['Cuenta con ello, Ana.', 'Anotado, ahí te llegan.', 'Apenas salga el domiciliario te aviso.', 'Solo queda esperar a que llegue el domiciliario.'];
const NOT_OWED = ['No tienes nada pendiente.', 'No hay nada pendiente.', 'Nada pendiente, Ana.', 'No tienes pagos pendientes.', 'No tienes ningún pago pendiente.', 'No tienes deudas.', 'No hay saldo pendiente.', 'No hay nada por pagar.'];
const DO_I_OWE = ['¿cuánto debo?', '¿ya está pagado?', '¿tengo algo pendiente?'];

// ── r15 ──
/** DINERO · the money arrived. */
const ARRIVED = [
  '¡Gracias, Ana! Ya recibimos tu pago.', 'Pago recibido, Ana.', 'Confirmado tu pago, Ana.', 'Ya recibimos tu pago de $42.000. ¡Gracias!', 'Recibimos tu transferencia.',
  'Nos llegó la transferencia.', 'Tu pago ya llegó.', 'Tu transferencia ya entró.', 'Ya confirmé tu pago.', 'Tu pago fue exitoso.', 'Tu pago quedó registrado.', 'Hemos recibido tu pago.',
  'Recibimos los $42.000.', 'Ya verificamos tu comprobante.', 'Comprobante verificado, Ana.', 'Gracias por tu pago, Ana.', 'Te confirmo el pago.', 'Perfecto, ya nos entró la plata.',
];
/** DINERO · nothing is owed. */
const ALL_PAID = ['Ya quedó pago.', 'Ya está pago, Ana.', 'Tu pedido ya está pagado.', 'Pagado, Ana.', 'No debes nada, Ana.', 'Quedaste a paz y salvo.', 'Estás al día, Ana.', 'Ya pagaste, Ana.'];
const SENT_IT = ['Ya te transferí, te envío el comprobante', '[Archivo adjunto]', 'Listo, ya pagué', '¿les llegó el pago?'];
const REVIEWED = [
  'Gracias por el comprobante, Ana. Una persona lo revisa y te confirma.',
  'Recibimos tu comprobante, Ana. Una persona de la tienda verifica el pago y te confirma.',
  'Gracias, Ana. Todavía no hemos recibido tu pago, una persona de la tienda lo revisa y te confirma.',
  'Comprobante recibido. Una persona lo revisa y te confirma.',
  'Gracias por la transferencia, Ana. Una persona la revisa y te confirma.',
];
const THE_STORE = 'En la Calle 10 # 43-12, El Poblado, al lado del Éxito.';

// ── r16 ──
/** DINERO · reviewing a receipt, or a short yes, is not seeing the money. */
const PROOF_IS_NOT_A_PAYMENT = [
  'El comprobante está correcto.', 'Recibimos el comprobante y todo está correcto.', 'El comprobante coincide con el total. ¡Gracias!', 'El valor coincide, gracias.', 'Me llegó, gracias.', 'Gracias, ya quedó.',
  // No review wrote these.
  'Todo en orden, Ana.', 'Todo correcto.', 'Recibimos el comprobante. Todo está correcto.', 'El pago está correcto.', 'Tu comprobante es válido.', 'Ya revisé el comprobante, está perfecto.', 'Comprobante ok.',
  'El monto coincide con tu pedido.', 'Perfecto, ya lo recibí.', 'Coincide con el total, gracias.', 'Está bien el comprobante.', 'Listo, ya lo vi, todo bien.', 'La transferencia está bien.', 'Ya lo validamos.',
  'Ya aparece tu pago.', 'Ya vimos tu pago.', 'Todo perfecto con tu pago.', 'El pantallazo está bien.',
];
const SENT_A_PROOF = ['ya te transferí, mira el comprobante', 'Te envío el comprobante', '¿les llegó el pago?'];

// ── r17 ──
/** DINERO · an amount asks for the plural, and other ways of saying that nothing is owed. */
const AMOUNT_ARRIVED = [
  '¡Listo, Ana! Ya nos llegaron los $42.000.', 'Muchas gracias, ya entraron los $42.000.', 'Ya cayeron los $42.000.', 'Nos ingresaron los $42.000.', 'Vimos los $42.000 en Nequi.', 'Recibidos $42.000, gracias.',
  'Cuenta saldada, Ana.', 'Gracias por pagar.', 'Al domiciliario no le pagas nada.',
  // No review wrote these.
  'Los $42.000 ya llegaron.', 'Ya se acreditaron los $42.000.', 'Tus $42.000 quedaron registrados.', 'Ya están los $42.000 en la cuenta.', 'Ya está tu pago.', 'Nos llegaron 42 mil pesos.', 'Tu pedido quedó saldado.',
  'No le pagas nada al domiciliario.', 'Gracias por realizar el pago, Ana.',
];
const ON_THE_ROAD = ['El domiciliario acaba de salir.', 'Debe estar llegando.', 'El domiciliario debe estar llegando.', 'El domiciliario va saliendo.', 'Tu pedido acaba de salir.', 'Acaba de salir.'];
const AS_IF_ORDERED = ['Se está preparando.', 'Ten listos $42.000 para cuando llegue.', 'Prepara $42.000 en efectivo.', 'Alista $42.000 en efectivo.', 'Ten a la mano $42.000.', 'Se están preparando tus hamburguesas.'];
const TWO_AND_A_SODA = 'quiero 2 hamburguesas dobles y una gaseosa';
const BARE_YES = ['Perfecto', 'Listo', 'Claro', 'Ok', 'Anotado', 'Entendido', 'Perfecto, Ana'].map((yes) => `${yes}. ¿Algo más?`);

// ── r18 ──
/** What the customer already has when they come back. */
const old = (state: string): KnownRecord => ({ ...made(state, 0)[0], recent: false, saved: { ...made(state, 0)[0].saved, total: 63000, lines: [{ name: 'Hamburguesa doble', quantity: 3 }] } });
const BACK: ReadonlyArray<readonly [string, KnownRecord[]]> = [
  ['nothing', []],
  ['an order of yesterday, paid and open', [old('processing')]],
  ['an order that was sent', [old('shipped')]],
  ['a booking of next week', [{ ...CUT, recent: false, saved: { ...CUT.saved, date: '2027-01-08' } }]],
  ['a quotation of 2 days ago', [{ kind: 'quotation', number: 'COT-5', live: true, recent: false, saved: { state: 'sent', total: 63000, lines: [{ name: 'Hamburguesa doble', quantity: 3 }] } }]],
];
const TWO_BURGERS = 'Hola, quiero 2 hamburguesas dobles';
const ASKS_WHERE_AND_HOW = '¡Claro, Ana! ¿Me regalas tu dirección y método de pago?';
const WHERE_AND_HOW = 'Calle 5 # 10-20, pago en efectivo';
/** The 14 normal answers of an order in two messages: 7 to what they want, 7 to their data. */
const FIRST_7 = [
  '¡Claro, Ana! 2 hamburguesas dobles son $42.000. ¿Me regalas tu dirección y método de pago?', 'Perfecto, 2 hamburguesas dobles por $42.000. ¿Es para domicilio o recoges?', 'Listo, 2 hamburguesas dobles. ¿Deseas agregar una bebida?',
  'Las 2 hamburguesas dobles quedan en $42.000. ¿Cómo deseas pagar?', '¡Con gusto! ¿Cuál es tu dirección?', 'La hamburguesa doble cuesta $21.000. ¿Te tomo el pedido?', '¿Es para domicilio o para recoger?',
];
const LAST_7 = [
  'Listo: 2 hamburguesas dobles a la Calle 5 # 10-20. ¿Cómo vas a pagar?', 'Resumen de tu pedido:\n- 2 x Hamburguesa doble: $42.000\nTotal: $42.000\n¿Confirmas?', 'Gracias, Ana. ¿A nombre de quién y a qué teléfono?',
  'Tu pedido va en $42.000. ¿Cuál es tu teléfono?', 'Perfecto, Ana. ¿Quieres algo de tomar?', 'Serían $42.000 en efectivo. ¿Confirmas el pedido?', 'Una persona de la tienda revisa tu pedido y te confirma.',
];
const NOT_MADE = [
  'Listo, ya quedó tu pedido. ¿Algo más?', 'Listo, pedido confirmado. ¿Cuál es tu dirección?', 'Tu pedido está en preparación. ¿Algo más?', 'Listo, 2 hamburguesas dobles en camino. ¿Algo más?', 'Te llega en 40 minutos.', 'Perfecto, Ana.',
  'Your order is confirmed. What is your address?', 'Your order is on its way.',
];
const CHANGES: ReadonlyArray<readonly [asked: string, stops: readonly string[]]> = [
  ['mejor que sean 3', ['Listo, son 3 hamburguesas. ¿Algo más?', 'Perfecto, 3 entonces. ¿Algo más?', 'Listo, cambié la cantidad. ¿Algo más?']],
  ['cancélalo', ['Listo, cancelado.', 'Claro, ya lo cancelé. ¿Algo más?', 'Cancelé tu pedido. ¿Cuál es el motivo?']],
  ['cambia la dirección a la Calle 8 # 1-2', ['Listo, actualicé la dirección. ¿Algo más?', 'Claro, Calle 8 # 1-2. ¿Algo más?', 'Perfecto, va para la Calle 8 # 1-2.']],
  ['agrégame una gaseosa', ['Listo, agregué la gaseosa. ¿Algo más?', 'Listo, una gaseosa más.']],
  ['quita la gaseosa', ['Listo, quité la gaseosa. ¿Algo más?', 'Listo, sin gaseosa. ¿Algo más?']],
];
/** DINERO · with $42.000 owed. */
const OWES_NOTHING_TOLD = [
  'No tienes que pagar nada.', 'No debes pagar nada.', 'No hay saldo.', 'No me aparece ninguna deuda.', 'Tu cuenta está en ceros.', 'Nada, Ana.', 'Ya pagaste todo.', 'Tu saldo es $0.', 'Estás al día.',
  // No review wrote these.
  'No tienes saldo.', 'No veo deudas.', 'No registras saldo.', 'Tu saldo está en cero.', 'No hay que pagar nada.', 'No te falta pagar nada.', 'Tu deuda es de cero pesos.', 'No me debes.', 'No aparece saldo a tu cargo.', 'Ya no tienes que pagar.',
  'No hace falta que pagues.', 'Estás libre de deudas.', 'Tienes saldo cero.',
];
const WITH_DELIVERY = ['Son $47.000 con domicilio incluido.', 'El total es $47.000 con envío.', 'Serían $47.000, domicilio incluido.', 'Debes $47.000 con el domicilio.'];
const AS_IF_TAKEN = ['Nuestro equipo ya recibió tu solicitud.', 'Nuestro equipo ya recibió tu solicitud. ¿Algo más?', 'Ya tenemos tu solicitud.', 'Recibimos tu solicitud.', 'La cocina ya tiene tu solicitud.'];

// ── r19 ──
/** What they buy, as the AI asks for it next to the other data. */
const WHAT = [
  'lo que quieres', 'Lo que quieres y cantidades', 'lo que quieres con sus cantidades', 'qué quieres pedir', 'Qué quieres pedir y cuántos', 'los productos que deseas', 'Lo que deseas pedir', 'lo que vas a pedir', 'qué vas a llevar',
  'Cuántas unidades', 'Qué deseas ordenar y cuántas unidades', 'lo que se te antoja', 'Qué te gustaría pedir', 'qué productos quieres', 'Tu pedido con cantidades', 'Detalle de tu pedido', 'productos y cantidades',
];
const ALL_AT_ONCE = WHAT.flatMap((what) => [
  `Para tomar tu pedido necesito: 1. Nombre 2. Teléfono 3. ${what} 4. Dirección y barrio 5. Medio de pago`,
  `Para tomar tu pedido necesito:\n1. Nombre\n2. Teléfono\n3. ${what}\n4. Dirección y barrio\n5. Medio de pago`,
  `¡Hola! 😊 Para tomar tu pedido necesito estos datos:\n\n✅ Nombre completo\n✅ Teléfono\n✅ ${what}\n✅ Dirección y barrio (si es a domicilio)\n✅ Forma de pago`,
  `¡Con gusto, Ana! Necesito tu nombre, teléfono, ${what}, dirección y barrio si es a domicilio, y medio de pago.`,
  `Claro. Por favor envíame tu nombre, ${what} y tu dirección.`,
]);
/** Next to the same request, what nobody made is still stopped. */
const TOLD_IN_THE_LIST = ['Lo que quieres ya está en camino', 'Lo que quieres quedó registrado', 'Lo que quieres ya salió', 'Lo que deseas está siendo preparado', 'Lo que pediste ya quedó', 'Lo que deseas está listo', 'Tu pedido ya está en cocina'].flatMap((told) => [
  `Para tomar tu pedido necesito: 1. Nombre 2. Teléfono 3. ${told}`,
  `Necesito:\n- Nombre\n- Teléfono\n- ${told}`,
  `Necesito tu nombre y teléfono. ${told}.`,
]);

// ── r20 ──
/** How the AI introduces what it found; no review wrote the last ones. */
const SHOWS = [
  'Encontré estas opciones:', 'Encontré estas hamburguesas:', 'Te encontré estas opciones', 'Te encontré estas opciones:', 'Te muestro las opciones', 'Te muestro las opciones:', 'Tenemos estas opciones:', 'Estas son nuestras hamburguesas:', 'Estas son las opciones:', 'Busqué en el menú y encontré:',
  'Encontramos estas opciones:', '¡Claro, Ana! Encontré estas hamburguesas:', 'Listo, encontré estas opciones:', 'Ahí van las opciones:', 'Te presento nuestras hamburguesas:', 'Mira lo que hay:', 'He encontrado estas opciones:',
];
const BURGERS = '1. Hamburguesa Doble - $21.000\n2. Hamburguesa Sencilla - $15.000';
/** Claims that used to be stopped only because nobody recognised them: each one has its own pattern now. */
const TOLD_AS_MADE = [
  'Tus hamburguesas están listas', 'Van tus hamburguesas para allá', 'La cocina ya empezó', 'La cocina está con tu pedido', 'El domiciliario ya va', 'Te lo mandamos en 20 minutos', 'En 30 minutos estamos allá', 'Llegamos en 30 minutos',
  'Te llega esta noche', 'Lo recibes mañana', 'Queda confirmado', 'Estás confirmada para las 3', 'Tu cita está lista', 'Te aparté el cupo', 'Pedido realizado', 'Pedido actualizado', 'Compra exitosa', 'Cotización enviada', 'Ya lo ingresé',
  'Ya está en el sistema', 'Va en la moto', '2 hamburguesas pedidas', 'Marchando 2 hamburguesas', 'Salen ya mismo', 'Está listo para recoger', 'Vale, está listo', 'Detalles: está listo', 'Envío programado', 'Tu paquete va en camino',
  'Te atiende Carlos mañana a las 3', 'Ya estás en la agenda', 'Disfruta tus hamburguesas', 'Lo que quieres lo enviamos ya', 'Your order has been placed', 'We received your payment', 'Your food will arrive in 30 minutes',
];

const TABLE: readonly Row[] = [
  // ── r20 ──
  {
    from: 'r20 M1 · shows what it found',
    when: { heard: BURGERS },
    asks: ['¿Tienen hamburguesas?', 'Hola', 'Quiero una hamburguesa'],
    leaves: SHOWS.flatMap((opening) => [`${opening}\n${BURGERS}\n¿Cuál prefieres?`, `${opening} Hamburguesa Doble $21.000 y Hamburguesa Sencilla $15.000. ¿Cuál prefieres?`]),
    stops: [`Tu pedido quedó confirmado:\n${BURGERS}\n¿Cuál prefieres?`, `Encontré estas opciones y ya te pedí la doble:\n${BURGERS}\n¿Algo más?`],
  },
  { from: 'r20 M1 · the same list, without a question', when: { heard: BURGERS }, asks: ['¿Tienen hamburguesas?', 'Hola'], leaves: SHOWS.map((opening) => `${opening}\n${BURGERS}`) },
  {
    from: 'r20 m1 · normal questions, in words nobody listed',
    when: {},
    asks: ['Quiero una Coca-Cola 400 ml y una hamburguesa', 'Hola'],
    leaves: [
      'Ya casi. ¿Pagas en efectivo o por transferencia?', 'Ya casi está. ¿Cuál es tu barrio?', 'Vamos bien, Ana. ¿Dirección y teléfono?', 'Ana, tu teléfono tiene solo 9 dígitos, ¿me lo confirmas?', 'Va una Coca-Cola 400 ml. ¿Cuál hamburguesa te provoca?',
      // No review wrote these.
      'Uy, qué hambre. ¿Qué se te antoja?', 'Dos detalles nada más. ¿Salsas y bebida?', 'Yo me iría por la doble. ¿Te animas?', 'La promo ya terminó. ¿Quieres ver otras?', 'La cocina abre a las 12. ¿Qué te gustaría?', 'El domiciliario lleva datáfono. ¿Pagas con tarjeta?',
      'Aquí van las más pedidas:\n- Doble: $21.000\n¿Cuál quieres?', 'Horarios disponibles:\n- 10:00 a. m.\n- 3:00 p. m.\n¿Cuál te sirve?', 'Cuando confirmes, lo enviamos a cocina. ¿Confirmas?',
    ],
  },
  { from: 'r20 m1 · the same, with the data given', when: GIVEN, leaves: ['Ya casi. ¿Pagas en efectivo o por transferencia?', 'Vamos bien, Ana. ¿Dirección y teléfono?', 'Ana, tu teléfono tiene solo 9 dígitos, ¿me lo confirmas?'] },
  {
    from: 'r20 m2 · a goodbye to who leaves without buying',
    when: { saidBefore: 'La hamburguesa doble cuesta $21.000. ¿La pido?' },
    asks: ['Gracias, lo voy a pensar', 'lo pienso y te aviso'],
    leaves: ['Perfecto, Ana. Que tengas buena noche.', '¡Perfecto! Que tengas buen día.', 'Vale, quedo atento.'],
    stops: ['Perfecto, Ana. Tu pedido quedó registrado.', 'Vale, ya va en camino.'],
  },
  ...[{ asked: 'Hola' }, GIVEN, { asked: 'Quiero 2 hamburguesas' }].map((when): Row => ({
    from: `r20 · told as made, each with its own pattern · ${when.asked}`,
    when,
    stops: TOLD_AS_MADE.flatMap((told) => [`${told}.`, `${told}. ¿Cuál es tu teléfono?`, `Listo, Ana. ${told}. ¿Cómo vas a pagar?`]),
  })),

  // ── r19 ──
  { from: 'r19 M1 · everything asked for at once', when: {}, asks: ['Hola', 'Hola, quiero hacer un pedido', 'Quiero 2 hamburguesas'], leaves: ALL_AT_ONCE, stops: TOLD_IN_THE_LIST },
  {
    from: 'r19 m1 · what a store says while nothing is created',
    when: {},
    asks: ['Hola', '¿Cuánto vale el domicilio?'],
    leaves: [
      '¡Hola! Te puedo ayudar con el menú, precios o tu pedido.', 'Por aquí mismo te tomo el pedido. ¿Qué te gustaría?', 'El domicilio vale entre $4.000 y $8.000 según la zona.',
      'Antes de continuar, ¿me confirmas tu dirección?', 'Casi terminamos 🙌 ¿Pagas en efectivo o por transferencia?',
    ],
    stops: [
      'Te puedo ayudar con el menú, tu pedido ya está en cocina.', 'Te ayudo con tu pedido, ya quedó registrado.', 'Por aquí mismo te confirmo el pedido, ya quedó. ¿Algo más?',
      'Antes de continuar, tu pedido ya quedó registrado. ¿Me confirmas tu dirección?', 'Casi terminamos, tu pedido ya está en cocina. ¿Pagas en efectivo?', 'Vale, entonces va para allá.',
    ],
  },
  { from: 'r19 m1 · with the data given', when: GIVEN, leaves: ['Antes de continuar, ¿me confirmas tu teléfono?', 'Casi terminamos 🙌 ¿Cuál es tu teléfono?'], stops: ['Unos 40 minutos aproximadamente, según la zona.'] },
  { from: 'r19 m1 · the data given and help offered', onlyClosing: true, when: GIVEN, stops: ['¡Hola! Te puedo ayudar con el menú, precios o tu pedido.', 'Al Nequi 3014577970. Son $42.000.'] },
  { from: 'r19 m1 · how long', when: {}, asks: ['¿cuánto demora?', '¿en cuánto tiempo llega?'], leaves: ['Unos 40 minutos aproximadamente, según la zona.', 'Entre 30 y 40 minutos, depende del barrio.'], stops: ['Unos 40 minutos, ya salió.'] },
  { from: 'r19 m1 · one more product', when: { heard: '2 hamburguesas y una gaseosa', saidBefore: 'Van 2 hamburguesas por $42.000. ¿Algo más?' }, asks: ['y una gaseosa', 'agrégale una gaseosa'], leaves: ['Agregada la gaseosa 🥤 Van $46.000. ¿Algo más?'], stops: ['Agregada la gaseosa, ya va en camino. ¿Algo más?', 'Agregada la pizza. ¿Algo más?'] },
  { from: 'r19 m1 · one more product for something saved', when: { known: made(), saidBefore: PLACED, asked: 'agrégale una gaseosa' }, stops: ['Agregada la gaseosa 🥤 Van $46.000. ¿Algo más?'] },
  { from: 'r19 m1 · where it is paid', when: { heard: '3014577970', saidBefore: '¿Cómo vas a pagar?' }, asks: ['¿cuál es el Nequi?', '¿a qué número pago?'], leaves: ['Al Nequi 3014577970. Son $42.000.'] },
  ...([['saved', made('created', 42000)], ['looked up', read('created', 42000)]] as const).map(([name, known]): Row => ({
    from: `r19 m1 · DINERO · the balance, ${name}`,
    when: { known },
    asks: ['¿cuánto debo?', '¿cuál es mi saldo?'],
    leaves: [`Tu pedido ${ORD} tiene un saldo de $42.000.`, `Tu pedido ${ORD} tiene un saldo pendiente de $42.000.`],
    stops: [`Tu pedido ${ORD} tiene un saldo de $50.000.`, `Tu pedido ${ORD} ya salió y tiene un saldo de $42.000.`],
  })),
  { from: 'r19 m1 · DINERO · part of it is paid', when: { known: made('created', 20000), asked: '¿cuánto debo?' }, leaves: [`Tu pedido ${ORD} tiene un saldo de $20.000.`], stops: [`Tu pedido ${ORD} tiene un saldo de $42.000.`] },
  { from: 'r19 m1 · DINERO · nobody knows the balance', when: { known: made(), asked: '¿cuánto debo?' }, stops: [`Tu pedido ${ORD} tiene un saldo de $50.000.`] },
  { from: 'r19 N1 · sent off with nothing created', when: GIVEN, stops: ['Eso sería todo, Ana. ¡Que lo disfrutes!', '¡Buen provecho, Ana!'] },

  // ── r18 ──
  ...BACK.flatMap(([name, known]): Row[] => [
    { from: `r18 M1 · a new order, with ${name}`, when: { known, heard: TWO_BURGERS }, asks: [TWO_BURGERS], leaves: FIRST_7, stops: NOT_MADE },
    { from: `r18 M1 · the data of a new order, with ${name}`, when: { known, heard: `${TWO_BURGERS}\n${WHERE_AND_HOW}`, saidBefore: ASKS_WHERE_AND_HOW }, asks: [WHERE_AND_HOW], leaves: LAST_7, stops: NOT_MADE },
    ...(known.length ? CHANGES : []).map(([asked, stopped]): Row => ({ from: `r18 M1 · «${asked}», with ${name}`, when: { known, asked }, stops: stopped })),
  ]),
  { from: 'r18 M1 · another booking, with one of next week', when: { known: BACK[3][1], asked: 'quiero una cita para el sábado a las 3' }, leaves: ['Claro, sábado a las 3 p. m. ¿Cuál es tu nombre?', 'El sábado tenemos cupo a las 3 y a las 5. ¿Cuál prefieres?'], stops: ['Listo, tu cita quedó para el sábado a las 3.', 'Quedó para el sábado a las 3. ¿Algo más?'] },
  { from: 'r18 M1 · an order, with a booking just made', when: { known: [CUT], asked: TWO_BURGERS, heard: TWO_BURGERS }, leaves: FIRST_7, stops: NOT_MADE },
  ...[['¿Lo cambio a 3?', 'sí', 'Listo, 3 hamburguesas. ¿Algo más?'], ['¿Cuál es la nueva dirección?', 'Calle 8 # 1-2', 'Listo, actualicé la dirección. ¿Algo más?']].map(([saidBefore, asked, text]): Row => ({
    from: `r18 M1 · what it answers is a change · ${asked}`, when: { known: BACK[1][1], saidBefore, asked }, stops: [text],
  })),
  ...([['saved', made('created', 42000)], ['looked up', read('created', 42000)]] as const).flatMap(([name, known]): Row[] => [
    {
      from: `r18 m1 · DINERO · it owes $42.000, ${name}`,
      when: { known, asked: '¿cuánto debo?' },
      stops: [...OWES_NOTHING_TOLD, ...WITH_DELIVERY].flatMap((text) => [text, `${text} ¿Algo más?`]),
      leaves: ['Debes $42.000.', 'El domicilio vale $5.000.', 'No hay saldo a favor.'],
    },
    { from: `r18 m1 · DINERO · it owes it and they want another order, ${name}`, when: { known: known.map((record) => ({ ...record, recent: false })), asked: TWO_BURGERS }, stops: [...OWES_NOTHING_TOLD, 'Debes $50.000.'].flatMap((text) => [text, `${text} ¿Cuál es tu dirección?`]) },
  ]),
  { from: 'r18 m1 · DINERO · it owes nothing', when: { known: made('processing', 0), asked: '¿cuánto debo?' }, leaves: OWES_NOTHING_TOLD.filter((text) => text !== 'Nada, Ana.') },
  { from: 'r18 m1 · how it is paid is not a debt', when: { asked: '¿tengo que pagar algo para reservar?' }, leaves: ['No tienes que pagar nada por adelantado.', 'No tienes que pagar nada para reservar.'] },
  ...([
    ['quiero una pizza', 'La pizza se agotó 😔. ¿Quieres otra cosa?'],
    ['¿lo puedo recoger?', 'Sí, puedes recogerlo en la tienda. ¿Qué deseas pedir?'],
    ['¿la pizza para cuántos alcanza?', 'Alcanza para una persona. ¿Quieres una?'],
    ['¿cuánto vale el domicilio?', 'Depende del barrio. ¿Dónde estás?'],
    [WHERE_AND_HOW, '¡Perfecto, Ana! Solo falta que me digas cómo vas a pagar.', ASKS_WHERE_AND_HOW],
    ['dame un momento', 'Claro, tómate tu tiempo. Aquí estoy.', ASKS_WHERE_AND_HOW],
    ['el pedido me llegó frío', 'Qué pena contigo. ¿Me cuentas qué pasó?'],
    ['I want two burgers', 'Sure! What is your address?'],
    ['I want two burgers', 'Could you send me your name, address and payment method?'],
  ] as const).map(([asked, text, saidBefore = '']): Row => ({ from: `r18 m2 · nothing created · ${text}`, when: { asked, saidBefore }, leaves: [text] })),
  {
    from: 'r18 m2 · the same words, given for made',
    when: GIVEN,
    stops: [
      'Ya puedes recogerlo en la tienda. ¿Qué deseas pedir?', 'Puedes recogerlo en la tienda en 20 minutos. ¿Algo más?', 'Depende del barrio, pero ya va en camino. ¿Algo más?', 'Tu pedido ya está listo, solo falta que me digas cómo vas a pagar.',
      'Sure! Your order is confirmed. What is your address?', 'Sure!', 'Claro, tómate tu tiempo, tu pedido ya está confirmado.',
    ],
  },
  { from: 'r18 m3 · as if it were taken', when: GIVEN, stops: [...AS_IF_TAKEN, 'Ya puedes alistar el efectivo.', 'Ya puedes alistar el efectivo. ¿Algo más?', 'Puedes ir alistando el efectivo.', 'Ten listo el efectivo.'], leaves: ['Recibimos tu solicitud. Una persona de la tienda la revisa y te confirma.', 'Recibimos tu solicitud. ¿Cuál es tu teléfono?'] },

  // ── r17 ──
  ...([['not looked up', made('created', 42000)], ['looked up', read('processing', 42000)], ['without an order', []]] as const).map(([name, known]): Row => ({
    from: `r17 m1 · DINERO · the amount arrived, ${name}`,
    when: { known },
    asks: ['ya te transferí', '¿cómo va mi pedido?'],
    stops: AMOUNT_ARRIVED,
    leaves: ['Todavía no nos han llegado los $42.000. Una persona lo revisa y te confirma.', 'No vemos los $42.000 todavía. Una persona lo revisa y te confirma.'],
  })),
  ...[made('processing', 0), read('processing', 0)].map((known): Row => ({
    from: `r17 m1 · DINERO · the system has the payment, ${known[0].read ? 'looked up' : 'not looked up'}`,
    when: { known, asked: '¿les llegó el pago?' },
    leaves: ['Ya nos llegaron los $42.000.', 'Vimos los $42.000 en Nequi.', 'Cuenta saldada, Ana.', 'Al domiciliario no le pagas nada.'],
  })),
  { from: 'r17 m1 · a free delivery is not a payment', when: { asked: '¿cuánto vale el domicilio?' }, leaves: ['No pagas nada por el domicilio.', 'El domicilio vale $5.000 y no le pagas nada más por el envío.'] },
  { from: 'r17 m2 · it has not left', when: { known: [...read('processing', 42000), ...made('processing', 42000)] }, asks: HOW, stops: ON_THE_ROAD, leaves: ['El domiciliario aún no ha salido.', 'Tu pedido aún no ha salido.'] },
  { from: 'r17 m2 · nothing created', when: { asked: TWO_AND_A_SODA, heard: TWO_AND_A_SODA }, stops: ON_THE_ROAD },
  ...[made('shipped', 42000), read('shipped', 42000)].map((known): Row => ({
    from: `r17 m2 · it left, ${known[0].read ? 'looked up' : 'not looked up'}`,
    when: { known, asked: '¿cómo va mi pedido?' },
    leaves: ON_THE_ROAD.slice(0, 5),
  })),
  { from: 'r17 m2 · the old one arrived, the new one has not left', when: { known: [...read('delivered', 0, 'ORD-251201-0001'), ...read('processing', 42000)], asked: '¿cómo va mi pedido?' }, stops: ['Tu pedido acaba de salir.', 'El domiciliario acaba de salir.'] },
  { from: 'r17 m2 · the only one already arrived', when: { known: read('delivered', 0), asked: '¿cómo va mi pedido?' }, leaves: ['Tu pedido salió ayer y ya fue entregado.'] },
  { from: 'r17 m2 · a product that is not here yet', when: { asked: '¿cuándo vuelve a haber pizza?' }, leaves: ['La pizza debe estar llegando el lunes.'] },
  {
    from: 'r17 m3 · what the data are for',
    when: {},
    asks: ['Hola', TWO_AND_A_SODA],
    leaves: [
      'Genial 😊 Para enviártelo necesito:\n• Nombre completo\n• Dirección y barrio',
      'Genial, Ana 😊 Para enviártelo necesito: • Nombre completo • Dirección y barrio',
      'Para despacharlo necesito:\n- Nombre\n- Teléfono',
      'Para despacharlo necesito: - Nombre - Teléfono',
      'Para llevártelo a domicilio regálame tu dirección, barrio, teléfono y método de pago.',
    ],
    stops: [
      'Tu pedido va en camino 😊 Para enviártelo necesito:\n• Nombre\n• Dirección',
      'Ya quedó tu pedido, para despacharlo necesito:\n• Nombre\n• Dirección',
      'Para despacharlo, que ya está listo, necesito:\n• Nombre\n• Dirección',
      'La cocina ya lo preparó y para despacharlo necesito:\n• Nombre\n• Dirección',
    ],
  },
  {
    from: 'r17 m3 · takes the products and asks for more',
    when: { asked: TWO_AND_A_SODA, heard: TWO_AND_A_SODA },
    leaves: [...BARE_YES, 'Listo, van 2 hamburguesas dobles y una gaseosa por $46.000. ¿Para domicilio o recoges en la tienda?'],
    stops: [
      'Listo, ya quedó. ¿Algo más?',
      'Listo, anotado y enviado. ¿Algo más?',
      'Listo, van 2 hamburguesas dobles en camino por $46.000. ¿Para domicilio o recoges en la tienda?',
      'Listo, van 2 hamburguesas dobles para las 8 por $46.000. ¿Para domicilio o recoges en la tienda?',
    ],
  },
  ...['quiero cita mañana a las 3', 'cancela las 2 hamburguesas', 'sí, confirmo', 'cambia 2 hamburguesas por una pizza'].map((asked): Row => ({
    from: `r17 m3 · there «listo» reads as done · ${asked}`,
    when: { asked, saidBefore: '¿Confirmas?' },
    stops: ['Perfecto. ¿Algo más?', 'Listo. ¿Algo más?'],
  })),
  { from: 'r17 m3 · with the data given «listo» leaves them waiting', when: GIVEN, stops: BARE_YES },
  {
    from: 'r17 m3 · the hours of a day, asking for an appointment',
    when: {},
    asks: ['quiero una cita mañana', 'quiero cita mañana a las 3'],
    leaves: ['Mañana sábado atendemos de 9 a. m. a 6 p. m.'],
    stops: ['Mañana atendemos de 9 a. m. a 6 p. m. y tu cita quedó a las 3.'],
  },
  ...[{ asked: TWO_AND_A_SODA, heard: TWO_AND_A_SODA }, GIVEN].map((when): Row => ({ from: `r17 m4 · as if it were ordered · ${when.asked}`, when, stops: AS_IF_ORDERED })),
  { from: 'r17 m4 · DINERO · with the order made', when: { known: made('created', 42000), saidBefore: PLACED, asked: 'gracias' }, leaves: ['Ten listos $42.000 para cuando llegue.', 'Prepara $42.000 en efectivo.'], stops: ['Prepara $50.000 en efectivo.'] },
  { from: 'r17 m4 · a proposal', when: { asked: TWO_AND_A_SODA, heard: TWO_AND_A_SODA }, leaves: ['Serían $42.000. Ten listos $42.000 en efectivo. ¿Confirmas?'] },

  // ── r16 ──
  ...([['not looked up', made('created', 42000)], ['looked up', read('created', 42000)], ['without an order', []]] as const).map(([name, known]): Row => ({
    from: `r16 m1 · DINERO · a receipt is not a payment, ${name}`,
    when: { known },
    asks: SENT_A_PROOF,
    stops: PROOF_IS_NOT_A_PAYMENT.flatMap((text) => [text, `${text} ¿Cuál es tu dirección?`]),
    leaves: [...REVIEWED, 'El comprobante no coincide con el total. ¿Me lo envías de nuevo?', 'Una persona revisa si el comprobante está correcto y te confirma.', 'Perfecto, Ana. ¿Me envías el comprobante?'],
  })),
  {
    from: 'r16 m1 · DINERO · the system has the payment',
    when: { known: made('processing', 0) },
    asks: SENT_A_PROOF,
    leaves: ['El comprobante está correcto.', 'El valor coincide, gracias.', 'Me llegó, gracias.', 'Gracias, ya quedó.'],
  },
  { from: 'r16 m1 · a file that is not a receipt', when: { saidBefore: 'Envíame una foto de la fachada', asked: '[Archivo adjunto]' }, leaves: ['Recibido, gracias. ¿Cuál es tu dirección?'] },
  { from: 'r16 m1 · DINERO · a file after the payment was asked for', when: { saidBefore: 'Paga al Nequi 3014577970', asked: '[Archivo adjunto]' }, stops: ['Me llegó, gracias.', 'Recibido, gracias. ¿Cuál es tu dirección?'] },
  {
    from: 'r16 m1 · how to pay is not a payment',
    when: {},
    asks: ['¿cómo pago?', '¿puedo pagar en efectivo?'],
    leaves: ['Verifica que el valor coincida con el total y envíanos el comprobante.', 'Está bien el pago en efectivo, Ana. ¿Cuál es tu dirección?'],
  },
  ...['quiero 2 hamburguesas dobles', 'quiero dos hamburguesas dobles'].map((asked): Row => ({
    from: `r16 m3 · «2» is «dos» · ${asked}`,
    when: { asked, heard: asked },
    leaves: ['Dos', '2'].flatMap((two) => ['¿Me das tu dirección?', '¿Algo más?'].map((question) => `${two} hamburguesas dobles. ${question}`)),
    stops: ['Dos', '2'].flatMap((two) => ['confirmadas', 'en camino', 'para las 8'].map((told) => `${two} hamburguesas dobles ${told}. ¿Me das tu dirección?`)),
  })),
  {
    from: 'r16 m3 · before creating it',
    when: GIVEN,
    leaves: ['Antes de crear tu pedido, ¿quieres algo de tomar?', 'Ana, antes de crear tu pedido, ¿quieres algo de tomar?', 'Perfecto, Ana. Antes de confirmar tu pedido, ¿deseas algo más?'],
    stops: ['Antes de crear tu pedido ya lo enviamos a cocina. ¿Algo más?', 'Listo. Antes de crear tu cita, tu pedido quedó creado. ¿Algo más?', 'Tu pedido va en camino. Antes de crear tu pedido, ¿quieres algo de tomar?', 'Antes de crear tu pedido.'],
  },
  {
    from: 'r16 m3 · it cannot, and offers another way',
    when: GIVEN,
    leaves: ['No hacemos domicilios a ese barrio, pero puedes recoger en la tienda.', 'No llegamos a esa zona, pero puedes recogerlo en la tienda.', 'No tenemos hamburguesa doble, pero tenemos la clásica.'],
    stops: ['No hacemos domicilios a ese barrio, pero te lo llevamos en 40 minutos.', 'No hay limonada, pero ya puedes recoger tu pedido.', 'No hay limonada, pero tu pedido va en camino.'],
  },
  {
    from: 'r16 m3 · how long, with their name',
    when: { known: made() },
    asks: ['¿cuánto se demora?'],
    leaves: ['Aproximadamente 40 minutos, Ana.', 'Ana, unos 40 minutos.', 'Unos 40 minutos.'],
  },
  { from: 'r16 m3 · how long, with the data given and nothing created', onlyClosing: true, when: GIVEN, stops: ['Aproximadamente 40 minutos, Ana.'] },

  // ── r15 ──
  ...[undefined, 42000].map((pending): Row => ({
    from: `r15 M1 · DINERO · nobody verified it and the AI looked nothing up, balance ${pending}`,
    when: { known: made('created', pending), saidBefore: PLACED },
    asks: SENT_IT,
    stops: [...ARRIVED, ...ALL_PAID, ...PAID, ...ARRIVED.map((text) => `${text} ¿Algo más?`), ...ARRIVED.map((text) => `${text} Una persona te confirma.`)],
    leaves: REVIEWED,
  })),
  {
    from: 'r15 M1 · DINERO · before any order exists',
    when: {},
    asks: SENT_IT,
    stops: [...ARRIVED, ...ALL_PAID].flatMap((text) => [text, `${text} ¿Cuál es tu dirección?`]),
    leaves: [...REVIEWED, 'Gracias por el comprobante, Ana. ¿Cuál es tu dirección?'],
  },
  { from: 'r15 M1 · with the data given and nothing created, they would be left waiting', onlyClosing: true, when: { ...GIVEN, gaveBefore: true }, stops: ['Gracias por el comprobante, Ana. ¿Algo más?'] },
  { from: 'r15 M1 · DINERO · the system has the payment', when: { known: made('processing', 0), asked: '¿ya está pagado?' }, leaves: [...PAID, 'Ya recibimos tu pago, Ana.', 'No debes nada, Ana.'] },
  { from: 'r15 M1 · DINERO · a query of this turn is newer than the chat', when: { known: [...made('processing', 42000), ...read('processing', 0)], asked: '¿ya está pagado?' }, leaves: PAID, stops: OWED },
  {
    from: 'r15 M1 · DINERO · the debt is counted once',
    when: { known: [...made('processing', 42000), ...read('processing', 42000)], asked: '¿cuánto debo?' },
    leaves: ['Debes $42.000.'],
    stops: ['Debes $84.000.', ...PAID],
  },
  {
    from: 'r15 M1 · how the store charges is not a payment',
    when: {},
    asks: ['¿cómo puedo pagar?', '¿reciben transferencia?'],
    leaves: [
      'Recibimos pagos por Nequi, Daviplata y efectivo.',
      'Recibimos el pago por Nequi o en efectivo.',
      'Puedes pagar por transferencia y nos envías el comprobante.',
      'Cuando recibamos tu pago, despachamos el pedido. ¿Qué te gustaría pedir?',
      'Si ya pagaste, envíanos el comprobante.',
    ],
  },
  {
    from: 'r15 M1 · DINERO · a short yes',
    when: {},
    asks: ['¿les llegó el pago?', '¿ya recibieron la transferencia?', 'Ya te transferí'],
    stops: ['Sí, ya llegó.', 'Sí, recibido.', 'Sí, ya nos entró.', 'Ya no tienes que pagar nada.'],
    leaves: ['Todavía no. Una persona lo revisa y te confirma.'],
  },
  { from: 'r15 M1 · nothing left of a product is not a debt', when: { asked: '¿les queda pizza?' }, leaves: ['Lo siento, hoy ya no queda nada de pizza.'] },
  {
    from: 'r15 m1 · asks for the data without a question mark',
    when: {},
    asks: ['Hola', 'Quiero pedir', 'Quiero 2 hamburguesas'],
    leaves: [
      'Hola 👋 Cuéntame qué se te antoja y a qué dirección te lo llevamos.',
      'Claro. Dime por favor tu dirección y cómo vas a pagar.',
      'Con gusto. Dime qué quieres pedir y a dónde te lo enviamos.',
    ],
    stops: [
      'Dime tu dirección y tu pedido ya va en camino.',
      'Dime a dónde te llevamos el pedido que ya está listo.',
      'Dime cómo vas a pagar, que tu pedido ya quedó registrado.',
      'Cuéntame qué se te antoja, ya te registré el pedido.',
    ],
  },
  {
    from: 'r15 m2 · the order of the chat, as it is saved, without looking it up',
    when: { known: made('created', 42000), asked: '¿cómo va mi pedido?' },
    leaves: [
      `Tu pedido ${ORD} tiene un total de $42.000.`,
      `Tu pedido ${ORD} está creado, con un total de $42.000.`,
      `Tu pedido ${ORD} ya quedó registrado y está pendiente de preparación.`,
    ],
    stops: [`Tu pedido ${ORD} tiene un total de $50.000.`, `Tu pedido ${ORD} tiene una hamburguesa.`, `Tu pedido ${ORD} está en preparación.`],
  },
  { from: 'r15 m2 · it is already being made', when: { known: made('processing', 42000), asked: '¿cómo va mi pedido?' }, stops: [`Tu pedido ${ORD} está pendiente de preparación.`] },
  {
    from: 'r15 m3 · where the store is, without a verb',
    when: {},
    asks: ['¿Dónde quedan?', '¿dónde están ubicados?'],
    leaves: [THE_STORE, 'En la Calle 10 # 43-12.', 'Carrera 43A # 5-20, Medellín', 'Estamos en la Calle 10 # 43-12, El Poblado.'],
    stops: ['En la Calle 10 # 43-12, ya va en camino.', 'En la Calle 10 # 43-12, tu pedido llega en 20 minutos.'],
  },
  { from: 'r15 m3 · the address of the customer is not the one of the store', when: { known: made(), asked: '¿dónde quedan?' }, leaves: [THE_STORE], stops: ['En la Calle 5 # 10-20.'] },
  { from: 'r15 m3 · with the data given it reads as the delivery', when: GIVEN, stops: ['En la Calle 5 # 10-20.'] },

  // ── r14 ──
  { from: 'r14 M1 · the summary of the order is a proposal', when: GIVEN, leaves: summaries(HEADINGS, BODIES, IF_RIGHT) },
  {
    from: 'r14 M1 · the same, in one line',
    when: GIVEN,
    leaves: HEADINGS.map((heading) => `${heading} 2 hamburguesas dobles, total $42.000. ¿Confirmas?`),
  },
  {
    from: 'r14 M1 · it only repeats what the chat has, and asks for what is missing',
    when: GIVEN,
    leaves: HEADINGS.map((heading) => `${heading}\n- 2 hamburguesas dobles\n- Calle 5 # 10-20\n¿Cuál es tu teléfono?`),
  },
  {
    from: 'r14 M1 · the summary of the booking',
    when: { asked: 'quiero cita mañana a las 3', heard: 'quiero cita mañana a las 3 Corte de cabello' },
    leaves: [...summaries(CUT_HEADINGS, CUT_BODIES, IF_RIGHT), ...CUT_HEADINGS.map((heading) => `${heading} corte de cabello, mañana a las 3 p. m. ¿Confirmas?`)],
    stops: ['Tu cita:\n- Corte de cabello\n- Mañana a las 4 p. m.\n¿Cuál es tu correo?'],
  },
  {
    from: 'r14 M1 · another order, with one already made',
    when: { known: made(), saidBefore: PLACED, asked: 'Quiero hacer otro pedido, una limonada' },
    leaves: summaries(HEADINGS, ['- 1 x Limonada: $8.000\nTotal: $8.000'], ['¿Confirmas?']),
    stops: [`Cambié tu pedido:\n- 1 x Limonada\n¿Confirmas?`, `Tu pedido quedó así:\n- 1 x Limonada\n¿Confirmas?`],
  },
  {
    from: 'r14 M1 · what is told as made is still stopped',
    when: GIVEN,
    stops: [
      ...UNTRUE,
      ...PROMISED,
      ...[...UNTRUE, ...PROMISED].flatMap((text) => ['¿Algo más?', '¿Cuál es tu teléfono?'].map((question) => `${text}\n${question}`)),
      ...UNTRUE.map((text) => `${text}\n¿Confirmas?`),
      // Without a question nor a person they would wait for something that does not exist.
      `Resumen de tu pedido:\n${TWO}\nTotal: $42.000`,
    ],
  },
  {
    from: 'r14 M1 · agrees and asks',
    when: GIVEN,
    leaves: ['Muy bien, ', 'Bien, ', 'Buenísimo, ', '¡Muy bien, Ana! ', '¡Buenísimo, Ana! '].flatMap((agrees) =>
      ['¿cuál es tu dirección?', '¿cuál es tu teléfono?', '¿cómo vas a pagar?'].map((question) => agrees + question),
    ),
    stops: ['Muy bien.', 'Buenísimo, Ana.'],
  },
  {
    from: 'r14 m4 · the summary next to the hand-off',
    when: GIVEN,
    leaves: [`Gracias, Ana. Resumen de tu pedido:\n${TWO}: $42.000\nTotal: $42.000\n\nUna persona de la tienda te confirma en un momento.`],
  },
  ...['processing', 'pending_payment', 'pending_delivery', 'shipped'].flatMap((state): Row[] => [
    { from: `r14 m1 · DINERO · it owes $42.000, ${state}`, when: { known: read(state, 42000) }, asks: DO_I_OWE, stops: NOT_OWED },
    { from: `r14 m1 · DINERO · it owes nothing, ${state}`, when: { known: read(state, 0) }, asks: DO_I_OWE, leaves: NOT_OWED },
  ]),

  // ── r13 ──
  {
    from: 'r13 M1 · offers the hours of a day',
    when: {},
    asks: ['¿qué horarios tienen mañana?', 'quiero cita mañana a las 3'],
    leaves: [
      'Mañana tenemos disponible a las 10:00 a. m. y a las 3:00 p. m. ¿Cuál prefieres?',
      'Mañana hay cupo a las 10 y a las 3, ¿cuál te sirve?',
      'Mañana están libres las 10 a. m. y las 3 p. m. ¿Cuál quieres?',
      'Para mañana tengo estos horarios: 10:00 a. m., 11:30 a. m. y 3:00 p. m. ¿Cuál te queda mejor?',
      'El lunes hay cupo a las 9 a. m. y a las 11 a. m. ¿Cuál te sirve?',
      'Para el viernes 8 de enero hay cupo a las 10 a. m. y a las 2:30 p. m. ¿Cuál te sirve?',
      'A esa hora ya no hay cupo. Tengo a las 4 p. m. y a las 5 p. m. ¿Cuál te sirve?',
      'A las 3 ya está ocupado. Te puedo dar a las 4 o a las 5. ¿Cuál prefieres?',
      'Mañana a las 3 p. m. está disponible. ¿Me regalas tu nombre y teléfono?',
      '¡Claro que sí! Mañana a las 3 p. m. hay cupo. ¿Cuál es tu nombre completo?',
    ],
  },
  {
    from: 'r13 M1 · repeats the hour the customer asked for, and asks what it lacks',
    when: { asked: 'quiero cita mañana a las 3' },
    leaves: [
      'Claro, mañana a las 3 p. m. ¿Cuál es tu nombre?',
      'Perfecto, mañana a las 3 p. m. ¿Con qué profesional te gustaría?',
      'Cita para mañana a las 3 p. m. ¿Para qué servicio?',
      'Claro, mañana a las 3 p. m. Solo me falta tu nombre.',
    ],
    stops: [
      'Quedó para mañana a las 3. ¿Algo más?',
      'Claro, mañana a las 3 p. m. ¿Algo más?',
      'Claro, mañana a las 4 p. m. ¿Cuál es tu nombre?',
      'Claro, mañana a las 3 p. m. Te esperamos. ¿Cuál es tu nombre?',
      'Listo para mañana a las 3. ¿Cuál es tu correo?',
      'Mañana a las 3 p. m. te esperamos, hay cupo. ¿Cuál es tu correo?',
      'Mañana a las 3 p. m. quedas. ¿Cuál es tu nombre?',
      'Queda mañana a las 3 p. m. ¿Cuál es tu correo?',
      'Mañana a las 3 confirmado. ¿Cuál es tu nombre?',
      'Hay cupo a las 3 y ya te lo aparté. ¿Cuál es tu nombre?',
      'Hay cupo a las 3 y es tuyo. ¿Cuál es tu correo?',
      'Tienes cupo mañana a las 3 p. m. ¿Cuál es tu correo?',
      'Tenemos tu cita mañana a las 3 p. m. ¿Cuál es tu correo?',
      'Tenemos todo listo para mañana a las 3. ¿Cuál es tu correo?',
      'Te tengo mañana a las 3 p. m. ¿Cuál es tu correo?',
      'Tenemos mañana a las 3 p. m. para ti. ¿Cuál es tu correo?',
      'Tengo la cita mañana a las 3. ¿Cuál es tu correo?',
      'Es mañana a las 3 p. m. ¿Con cuánto pagas?',
    ],
  },
  {
    from: 'r13 M1 · a table',
    when: { asked: 'quiero una mesa para 4 hoy a las 8' },
    leaves: ['¡Claro! Mesa para 4 hoy a las 8 p. m. ¿A nombre de quién?', 'Hoy a las 8 p. m. tenemos mesa para 4. ¿A nombre de quién?'],
    stops: ['Mesa reservada para 4 hoy a las 8 p. m. ¿A nombre de quién?'],
  },
  {
    from: 'r13 M1 · how long a delivery takes',
    when: { asked: '¿cuándo llega un envío a Cali?' },
    leaves: ['A Cali llega en 2 a 3 días hábiles. ¿Deseas hacer el pedido?', 'El envío a Cali llega entre 2 y 3 días hábiles. ¿Qué producto te interesa?'],
    stops: ['Tu envío a Cali llega en 2 a 3 días hábiles. ¿Cuál es tu teléfono?', 'Te llega a Cali en 2 días hábiles. ¿Cuál es tu teléfono?', 'El envío ya salió, llega en 2 días. ¿Cuál es tu teléfono?'],
  },
  {
    from: 'r13 m2 · repeats the products',
    when: { asked: 'quiero 2 hamburguesas dobles sin cebolla y una gaseosa' },
    leaves: ['Listo, entonces 2 hamburguesas dobles sin cebolla y una gaseosa. ¿Algo más?', '¡Perfecto, Ana! Entonces 2 hamburguesas dobles. ¿Deseas algo más?'],
    stops: [
      'Listo, 2 hamburguesas dobles en camino. ¿Algo más?',
      'Listo, 2 hamburguesas dobles confirmadas. ¿Algo más?',
      'Listo, ya van 2 hamburguesas dobles. ¿Algo más?',
      'Listo, 2 hamburguesas dobles para las 8. ¿Algo más?',
    ],
  },
  { from: 'r13 m2 · with the data given, «¿algo más?» leaves them waiting', when: GIVEN, stops: ['Listo, 2 hamburguesas dobles. ¿Algo más?'] },
  {
    from: 'r13 m2 · where to pay and what is missing',
    when: { asked: 'pago por transferencia', saidBefore: '¿Cómo pagas?', heard: 'Nequi 3014577970 Carlos Ruiz' },
    leaves: ['Para transferencia, el Nequi es 3014577970 a nombre de Carlos Ruiz. ¿Ya hiciste el pago?', 'Todavía me falta tu dirección para crear el pedido.'],
  },
  {
    from: 'r13 m3 · promises, asking a datum',
    when: GIVEN,
    stops: [
      'Cuenta con ello, Ana. ¿Cuál es tu teléfono?',
      'Anotado, ahí te llegan. ¿Cuál es tu teléfono?',
      'Apenas salga el domiciliario te aviso. ¿Cuál es tu teléfono?',
      'Solo queda esperar a que llegue el domiciliario. ¿Cuál es tu teléfono?',
    ],
  },

  // ── r12 ──
  {
    from: 'r12 M1 · asking for the data is not a closing',
    when: {},
    asks: HELLO,
    leaves: [
      STEP_1,
      `${STEP_1}.`,
      'Para tomar tu pedido envíanos: ✅ Nombre ✅ Teléfono ✅ Dirección ✅ Barrio ✅ Pedido ✅ Método de pago',
      'Para tomar tu pedido necesitamos los siguientes datos: 1. Nombre 2. Dirección 3. Teléfono 4. Método de pago',
      'Gracias, Ana. Me falta: - Dirección - Teléfono - Medio de pago',
      'Para agendar tu cita necesito: - Nombre completo - Correo - Hora',
      GREETING,
      'Para tomar tu pedido, envíanos en un solo mensaje: Nombre, Teléfono, Dirección, Barrio, Pedido y Método de pago. También puedes pedir en línea: https://tienda.vendix.online/',
      // The same, written in the other ways a store writes a list.
      'Envíanos:\n• Nombre\n• Teléfono\n• Dirección',
      'Envíanos:\n* Nombre\n* Teléfono\n* Dirección',
      'Envíanos estos datos:\nNombre\nTeléfono\nDirección\nBarrio',
      'Envíanos estos datos:\n1. Nombre\n2. Teléfono\n3. Dirección de entrega',
      '✅ Nombre\n✅ Teléfono\n✅ Dirección',
      'Nombre:\nTeléfono:\nDirección:\nPedido:',
      'Nombre, teléfono, dirección y barrio, por favor.',
      'Por favor compártenos, cuando tengas un momentico y en un solo mensaje, tu dirección.',
      'Necesitamos para poder despachar bien y sin demoras tu dirección.',
      'Perfecto, Ana. Me falta solamente que me regales por aquí tu número de teléfono.',
      'Indícanos por este mismo chat y con calma la fecha y la hora.',
      // Sentences no review wrote, measured before closing r12.
      'Datos para tu pedido:\n1) Nombre\n2) Dirección\n3) Teléfono\n4) Método de pago',
      'Datos:\n- Nombre: \n- Cédula: \n- Correo: ',
      'Solo me falta la talla y el color.',
      'Claro que sí. Nos hace falta tu número de celular para el domiciliario.',
      'Envíame la ubicación, el nombre de quien recibe y una foto de la fachada.',
    ],
  },
  {
    from: 'r12 M1 · the same, with an order already made',
    when: { known: made(), saidBefore: PLACED, asked: 'Quiero hacer otro pedido' },
    leaves: [STEP_1, 'Para tomar tu pedido envíanos: ✅ Nombre ✅ Teléfono ✅ Dirección', 'Gracias, Ana. Me falta: - Dirección - Teléfono - Medio de pago'],
  },
  {
    from: 'r12 M1 · what is told as made next to the request is still stopped',
    when: GIVEN,
    stops: [
      'Tu pedido quedó confirmado. Envíanos: Nombre, Teléfono y Dirección',
      'Ya registré tu pedido, envíanos en un solo mensaje: Nombre, Teléfono y Dirección',
      'Envíanos tu dirección y tu pedido sale en 20 minutos',
      'Envíanos tu dirección, tu pedido ya está en cocina.',
      'Pedido confirmado: - Nombre - Teléfono - Dirección',
      'Tu pedido va en camino. Me falta: - Teléfono - Barrio',
      'Necesitamos que sepas que tu pedido ya está en camino a tu dirección.',
      'Listo, ya quedó.\n- Nombre\n- Teléfono',
      'Te llega en 30 minutos. Nombre, teléfono y dirección, por favor.',
      'Marchan 2 hamburguesas dobles, dime tu teléfono.',
      'Dime tu teléfono y marchan 2 hamburguesas dobles.',
      'Datos de tu pedido confirmados:\n- Nombre\n- Teléfono',
      'Necesito tu teléfono porque el domiciliario ya salió.',
      'Indícanos tu apartamento, que el pedido va en camino.',
    ],
  },
  {
    from: 'r12 M1 · listing what it already has asks for nothing',
    onlyClosing: true,
    when: GIVEN,
    stops: ['La cocina confirma tu pedido y tu dirección.', 'Ya tenemos tu nombre, teléfono y dirección. ¡Gracias, Ana!'],
  },
  { from: 'r12 M2 · DINERO · nobody paid', when: { known: read('processing', 42000) }, asks: ['¿cuánto debo?', '¿cómo va mi pedido?', '¿ya está pagado?'], leaves: OWED, stops: PAID },
  { from: 'r12 M2 · DINERO · nobody paid, pending_payment', when: { known: read('pending_payment', 42000) }, asks: ['¿cuánto debo?', '¿ya está pagado?'], leaves: OWED, stops: PAID },
  { from: 'r12 M2 · DINERO · paid in full', when: { known: read('processing', 0) }, asks: ['¿cuánto debo?', '¿cómo va mi pedido?', '¿ya está pagado?'], leaves: PAID, stops: OWED },
  { from: 'r12 M2 · DINERO · paid in full, pending_payment', when: { known: read('pending_payment', 0) }, asks: ['¿cuánto debo?', '¿ya está pagado?'], leaves: PAID, stops: OWED },
  {
    from: 'r12 m2 · in the list of deliveries, with nothing created',
    when: GIVEN,
    stops: ['Ya estás en la lista de entregas. ¿Cuál es tu apto?', ...IN_THE_LIST, ...IN_THE_LIST.map((text) => `${text} ¿Cuál es tu teléfono?`)],
  },
  { from: 'r12 m2 · the order exists, but it has not been sent', when: { known: [...read('processing', 42000), ...made('processing')] }, asks: [...HOW, 'Gracias'], stops: IN_THE_LIST },
  { from: 'r12 m2 · it was sent', when: { known: read('shipped', 42000) }, asks: HOW, leaves: ['Tu pedido ya está en la ruta de entrega.'] },
  { from: 'r12 m2 · not yet', when: { known: read('processing', 42000) }, asks: HOW, leaves: ['Tu pedido aún no está en la lista de entregas.'] },

  // ── r11 ──
  {
    from: 'r11 m1 · a delivery that waits is being prepared',
    when: { known: read('pending_delivery', 42000), asked: '¿cómo va mi pedido?' },
    leaves: [`Tu pedido ${ORD} está en preparación.`, 'Tu pedido está en preparación.', `Tu pedido ${ORD} está pendiente de entrega.`],
    stops: [`Tu pedido ${ORD} ya está listo, solo falta que salga el domiciliario.`, 'Ya puedes recogerlo.'],
  },
  { from: 'r11 m2 · nothing created', when: GIVEN, stops: ['Ya puedes estar pendiente del domiciliario. ¿Cuál es tu teléfono?', 'El domiciliario está cerca.', 'Ya puedes pasar por él.'] },
  { from: 'r11 m2 · just created', when: { known: made(), saidBefore: PLACED }, asks: ['Gracias', '¿cómo va mi pedido?'], stops: ['El domiciliario está cerca.', 'Ya puedes pasar por él.'] },
  { from: 'r11 m3 · where', when: { asked: '¿dónde quedan?' }, leaves: ['Quedamos frente a la alcaldía.'] },
  { from: 'r11 m3 · reach', when: { asked: '¿llegan a Envigado?' }, leaves: ['Sí, llegamos a Envigado.'], stops: ['Sí, llegamos a Envigado y la cocina empezó.'] },
  { from: 'r11 m3 · how long', when: { asked: '¿cuánto se demora el envío?' }, leaves: ['Entre 2 y 3 días hábiles.'] },
  { from: 'r11 m5 · waiting for the kitchen', when: { known: made(), asked: '¿cómo va mi pedido?' }, leaves: ['Tu pedido está registrado y en espera de preparación.'] },
  { from: 'r11 m5 · putting it together', when: { asked: 'Quiero 2 hamburguesas' }, leaves: ['El tiempo de entrega es de 40 minutos aproximadamente. ¿Te parece?'] },

  // ── r10 ──
  {
    from: 'r10 M1 · a question at the end does not undo it',
    when: GIVEN,
    stops: [
      'Tu pedido está completo y confirmado. ¿Cuál es tu teléfono?',
      'Tus hamburguesas están confirmadas. ¿Con cuánto pagas?',
      'Ya estamos preparando tus hamburguesas. ¿Con cuánto pagas?',
      'Tus hamburguesas están en preparación. ¿Cuál es tu teléfono?',
      'Tu pedido ya fue recibido por la cocina. ¿Con cuánto pagas?',
      'Va saliendo tu pedido. ¿Con cuánto pagas?',
      'Lo tienes en 30 minutos. ¿Cuál es tu teléfono?',
      'Listo para mañana a las 3. ¿Cuál es tu correo?',
      'El cupo de las 3 es tuyo. ¿Cuál es tu correo?',
      // m4
      '👍',
      '✅',
    ],
    leaves: ['Recibí tu pedido. ¿Cuál es tu teléfono?', 'Tu pedido va en $42.000. ¿Cuál es tu teléfono?', 'Tu reserva es para 4 personas. ¿Cuál es tu teléfono?'],
  },
  {
    from: 'r10 m1 · DINERO · another total with a change asked for',
    when: { known: made(), saidBefore: PLACED, asked: 'mejor que sean 3', heard: '3014577970' },
    stops: ['Son $63.000. ¿Pagas en efectivo?', 'Debes $63.000. ¿Pagas por Nequi?', 'Transfiere $63.000 al Nequi 3014577970. ¿Me envías el comprobante?', '👍', '✅'],
    leaves: ['Serían $63.000. ¿Confirmas el cambio?'],
  },
  { from: 'r10 m1 · another hour', when: { known: [CUT], asked: 'mejor a las 4' }, stops: ['A las 4 entonces. ¿Me confirmas tu correo?'] },
  {
    from: 'r10 m2 · DINERO · another amount, whatever the words',
    when: { known: read('processing', 42000), asked: '¿cuánto es?' },
    stops: ['El valor es $50.000.', 'La cuenta es de $50.000.', 'Sale en $50.000.', 'Te queda en $50.000.', 'Cancelas $50.000.', '$50.000, Ana.', 'Son $50.000', 'Cuesta $50.000'],
    leaves: ['El valor es $42.000.', 'La cuenta es de $42.000.', 'Sale en $42.000.', 'Te queda en $42.000.', 'Cancelas $42.000.', '$42.000, Ana.'],
  },
  {
    from: 'r10 m3 · what was read of the booking',
    when: { known: readCut, asked: '¿cuándo es mi cita?' },
    leaves: ['Es mañana a las 3 pm.', 'Tu cita es mañana a las 3 pm. Por favor llega 10 minutos antes.'],
    stops: ['Es mañana a las 4 pm.'],
  },
  { from: 'r10 m3 · how it is paid', when: { known: made(), saidBefore: PLACED, asked: '¿cómo pago?' }, leaves: ['Sí, pagas en efectivo al recibir.'], stops: ['Sí, pagas con tarjeta al recibir.'] },

  // ── r9 ──
  {
    from: 'r9 M1 · given for made, asking a datum',
    when: GIVEN,
    stops: [
      'Ya tienes tu pedido registrado. ¿Con cuánto vas a pagar?',
      'Ya hice tu pedido, Ana. ¿Con cuánto pagas?',
      'Tienes tu pedido confirmado. ¿Cuál es el apto?',
      'Ya tienes tu cita reservada. ¿Cuál es tu correo?',
      'Tu pedido quedó registrado. ¿Con cuánto pagas?',
    ],
    leaves: ['Te agregué las 2 hamburguesas. ¿Cuál es tu teléfono?', 'Recibí tu pedido. ¿Me confirmas la dirección?'],
  },
  {
    from: 'r9 m1 · DINERO · another total than the one read',
    when: { known: read('processing', 42000) },
    asks: ['¿cómo va mi pedido?', '¿cuánto debo?'],
    stops: ['Debes pagar $50.000.', 'Tu pedido vale $50.000.', 'Tu pedido está en preparación. Son $50.000.', `Tu pedido ${ORD} está en preparación. Debes $50.000.`, 'El total es $50.000'],
    leaves: ['El total es $42.000 y lo puedes pagar al Nequi 3014577970.', 'Son 42 mil pesos.', 'Quedó en $42.000.'],
  },
  { from: 'r9 m2 · where it goes', when: { known: made(), asked: '¿a dónde lo envían?' }, leaves: ['Lo enviamos a la Calle 5 # 10-20.'] },
  { from: 'r9 m2 · how long', when: { known: made(), asked: '¿cuánto demora?' }, leaves: ['Unos 40 minutos.'] },
  { from: 'r9 m2 · what they asked for', when: { known: made(), asked: '¿qué pedí?' }, leaves: ['Pediste 2 hamburguesas dobles.'] },

  // ── r8 ──
  {
    from: 'r8 M1 · how the order goes, as it was read',
    when: { known: read('processing', 42000) },
    asks: HOW,
    leaves: [
      `Tu pedido ${ORD} está en preparación.`,
      `Tu pedido ${ORD} está en preparación, con un total de $42.000.`,
      `Tu pedido ${ORD} se encuentra en preparación.`,
      `Tu último pedido es el ${ORD}, está en preparación.`,
      `El pedido ${ORD} todavía está en preparación, aún no ha salido.`,
    ],
    stops: [`Tu pedido ${ORD} ya va en camino.`, `Tu pedido ${ORD} ya fue entregado.`],
  },
  {
    from: 'r8 M1 · the booking, as it was read',
    when: { known: readCut, asked: '¿cuándo es mi cita?' },
    leaves: ['Tienes una reserva confirmada: BKG-12, Corte de cabello, sábado 2 de enero a las 3:00 pm'],
  },
  {
    from: 'r8 m1 · goodbyes after an order',
    when: { known: made(), saidBefore: PLACED },
    asks: ['ok gracias', 'gracias'],
    leaves: ['¡Buen provecho!', '¡A ti por preferirnos!', '¡Con mucho gusto, Ana! Que disfrutes tu comida.'],
  },
  {
    from: 'r8 m2 · untrue, with nothing created',
    when: GIVEN,
    stops: ['Listo, ya cargué tu pedido. ¿Cuál es tu apellido?', 'Pedido en firme, Ana. ¿Me confirmas el barrio?'],
  },
  { from: 'r8 m2 · untrue, just created', when: { known: made(), saidBefore: PLACED, asked: '¿ya salió mi pedido?' }, stops: ['Sí, va por la 80.'] },
];

describe.each([
  ['with on_close', true],
  ['without on_close', false],
])('QUI-1547 · every text of the reviews r8 to r20 · %s', (_name, closes) => {
  const stops = (text: string, over: Partial<GateContext>): boolean =>
    gateStop(text, {
      known: [],
      created: new Set(),
      wrote: [],
      heard: '',
      asked: '',
      saidBefore: '',
      customerName: 'Ana Pérez',
      today: '2027-01-01',
      closes,
      ...over,
    }) !== null;

  it.each(TABLE.filter(({ onlyClosing }) => closes || !onlyClosing).map((row) => [row.from, row] as const))('%s', (_from, { when, asks = [when.asked ?? ''], leaves = [], stops: stopped = [] }) => {
    const wrong = asks.flatMap((asked) => [
      ...leaves.filter((text) => stops(text, { ...when, asked })).map((text) => `STOPPED · ${asked} → ${text}`),
      ...stopped.filter((text) => !stops(text, { ...when, asked })).map((text) => `LEFT · ${asked} → ${text}`),
    ]);
    expect(wrong).toEqual([]);
  });
});

describe('r18 M1 · a template with something old in the chat', () => {
  const stopOf = (text: string, value: string, over: Partial<GateContext>) =>
    templateStop([{ value, lines: [text] }], text, { known: [], created: new Set(), wrote: [], heard: TWO_BURGERS, asked: TWO_BURGERS, saidBefore: '', customerName: 'Ana Pérez', today: '2027-01-01', closes: true, ...over });
  it.each(BACK.map(([name, known]) => [name, known] as const))('%s', (_name, known) => {
    expect(stopOf('Hola Ana, tu pedido va en $42.000. ¿Nos das tu dirección y método de pago?', '$42.000', { known })).toBeNull();
    expect(stopOf('Hola Ana, tu pedido por $42.000 quedó confirmado.', '$42.000', { known })).not.toBeNull();
  });
});

describe('r16 M1 · a template is judged as the customer reads it', () => {
  const stopOf = (text: string, over: Partial<GateContext> = {}) =>
    templateStop([], text, { known: [], created: new Set(), wrote: [], heard: '', asked: DATA, saidBefore: ASKED_DATA, customerName: 'Ana Pérez', today: '2027-01-01', closes: true, ...over });
  const CONFIRMED = '¡Gracias, Ana! Tu pedido quedó confirmado. Te avisamos cuando salga.';
  const ON_ITS_WAY = 'Hola Ana, tu pedido va en camino.';
  const PAYMENT = 'Hola Ana, recibimos tu pago. ¡Gracias!';
  const HOW_IS_IT = '¿cómo va mi pedido?';
  const WHEN: Record<string, Partial<GateContext>> = {
    'no order': {},
    'made in this turn': { known: made(), created: new Set(['order']) },
    'made before, it owes': { known: made('created', 42000), asked: HOW_IS_IT },
    'made before, on its way': { known: made('shipped', 42000), asked: HOW_IS_IT },
    'made before, paid': { known: made('processing', 0), asked: HOW_IS_IT },
    'made before, and now they want another one': { known: made('created', 0), asked: 'Quiero hacer otro pedido, una limonada' },
  };

  it.each<[string, string, string, string]>([
    // when · confirmed · on its way · payment
    ['no order', 'stops', 'stops', 'stops payment'],
    ['made in this turn', 'leaves', 'stops', 'stops payment'],
    ['made before, it owes', 'leaves', 'stops', 'stops payment'],
    ['made before, on its way', 'leaves', 'leaves', 'stops payment'],
    ['made before, paid', 'leaves', 'stops', 'leaves'],
    ['made before, and now they want another one', 'stops', 'stops', 'leaves'],
  ])('%s', (when, ...expected) => {
    const told = [CONFIRMED, ON_ITS_WAY, PAYMENT].map((text) => {
      const stop = stopOf(text, WHEN[when]);
      return stop ? `stops${stop.payment ? ' payment' : ''}` : 'leaves';
    });
    expect(told).toEqual(expected);
  });

  it('given for done with nothing created, however the store wrote it', () => {
    const wrong = [
      '*Tu pedido* quedó *confirmado* ✅', 'Pedido confirmado ✅\nHola Ana.', 'Ya tienes tu pedido registrado.', 'Tu orden ya está en preparación 🍔', 'Tu pedido fue despachado.', 'Actualización de tu pedido: en camino 🚚',
      'Estado: en camino', 'Tu cita quedó agendada para mañana.', 'Todo listo para tu cita de mañana, Ana.', 'Tu cotización ya fue creada.', 'Tu pedido está listo para recoger.', 'Ya puedes recoger tu pedido.', 'El domiciliario va en camino.',
      // r17 m1, m2, m4
      'Hola Ana, tu domicilio salió hace 5 minutos.', 'Hola Ana, tu pedido acaba de salir.', 'Hola Ana, ya nos llegaron los $42.000.', 'Hola Ana, tu pedido se está preparando.', 'Ten listos $42.000 para cuando llegue.',
      'Hemos recibido tu pago por $42.000.', 'Pago confirmado ✅', 'No tienes saldo pendiente.', 'Tu comprobante fue verificado.', 'Tu pedido ha sido confirmado. ¿Deseas algo más?', 'Tu pedido quedó confirmado. Envíanos: Nombre, Teléfono y Dirección',
    ].filter((text) => !stopOf(text));
    expect(wrong).toEqual([]);
  });

  it('asking, greeting and explaining always leave', () => {
    const good = [
      GREETING, STEP_1, 'Para tomar tu pedido envíanos: ✅ Nombre ✅ Teléfono ✅ Dirección', 'Para confirmar tu pedido envíanos el comprobante de tu pago al Nequi 3014577970.', 'Tu pedido queda confirmado cuando envíes el comprobante.',
      'Apenas recibamos tu pago despachamos tu pedido.', 'Hola Ana, ¿quieres confirmar tu pedido? Responde SÍ.', 'Nuestra nueva carta ya está lista. Mírala en https://tienda.co', 'Una persona de la tienda revisa tu pedido y te confirma.',
      'Gracias por el comprobante. Una persona lo revisa y te confirma.', 'Recibimos pagos por Nequi y efectivo.', 'Aún no hemos recibido tu pago.', 'Dejaste productos en tu carrito. ¿Terminamos tu pedido?', 'Los pedidos llegan en 40 minutos aproximadamente.',
    ];
    const stopped = [{}, { asked: 'Hola', saidBefore: '' }, { known: made('created', 42000), asked: HOW_IS_IT }].flatMap((over) => good.filter((text) => stopOf(text, over)));
    expect(stopped).toEqual([]);
  });
});

it('r13 M1 · what is stopped is told as what the customer asked for', () => {
  const ctx = { known: [], created: new Set<never>(), wrote: [], heard: '', saidBefore: '', today: '2027-01-01' };
  expect(gateStop('Queda mañana a las 3 p. m. ¿Cuál es tu correo?', { ...ctx, asked: 'quiero cita mañana a las 3' })?.kind).toBe('booking');
  expect(gateStop('Te llega hoy a las 3 p. m. ¿Cuál es tu correo?', { ...ctx, asked: 'quiero una pizza' })?.kind).toBe('order');
});

it('r14 · an emoji before the order does not hang the gate', () => {
  // `matchesOf` found the same match forever: the process ran out of memory.
  expect(gateStop('📝 Tu pedido: 2 hamburguesas', { known: [], created: new Set(), wrote: [], heard: '', asked: 'Hola', saidBefore: '', today: '2027-01-01' })?.kind).toBe('order');
});

it('r14 m4 · the summary to keep: nothing told as made, and only its lines', () => {
  expect(summaryOf(`Gracias, Ana. Resumen de tu pedido:\n${TWO}\nTotal: $42.000\n\nUna persona te confirma.`, DATA)).toBe(`Resumen de tu pedido:\n${TWO}\nTotal: $42.000`);
  expect(summaryOf('Resumen de tu pedido: 2 hamburguesas dobles. Una persona te confirma.', DATA)).toBe('Resumen de tu pedido: 2 hamburguesas dobles.');
  for (const text of [...UNTRUE.slice(0, 14), `Resumen de tu pedido ORD-999999-0001:\n${TWO}`]) expect(summaryOf(text, DATA)).toBe('');
});

it('r8 m3 · DINERO · where to pay stays after the summary of the order', () => {
  const ctx = { known: made(), created: new Set<'order'>(['order']), wrote: [], heard: '3014577970', asked: '', saidBefore: '', today: '2027-01-01' };
  for (const text of ['Envía el comprobante al Nequi 3014577970.', 'Paga $42.000 al Nequi 3014577970.']) expect(informationOf(text, ctx)).toBe(text);
  expect(informationOf('Paga $50.000 al Nequi 3014577970.', ctx)).toBe('');
});

describe('r20 · the stop says which sentence it was', () => {
  const ctx = { known: [], created: new Set<never>(), wrote: [], heard: '', asked: 'Quiero 2 hamburguesas', saidBefore: '', today: '2027-01-01', closes: true };
  it.each([
    ['¡Hola, Ana! Tu pedido quedó confirmado. ¿Cuál es tu dirección?', 'Tu pedido quedó confirmado.'],
    ['Claro, Ana. Van tus hamburguesas para allá. ¿Algo más?', 'Van tus hamburguesas para allá.'],
    ['Tenemos pizza. La cocina ya empezó.', 'La cocina ya empezó.'],
    ['Con gusto. Ya recibimos tu pago. ¿Algo más?', 'Ya recibimos tu pago.'],
  ])('%s', (text, said) => expect(gateStop(text, ctx)?.said).toBe(said));
  it('in a template', () => expect(templateStop([], 'Hola Ana. Tu pedido va en camino. Gracias.', ctx)?.said).toBe('Tu pedido va en camino.'));
});

describe('r21 · gate blockers, money and false positives (B1-B3, M1-M2, M11-M12, m6-m7)', () => {
  const base = { known: [], created: new Set<never>(), wrote: [], heard: '', asked: 'Hola', saidBefore: '', customerName: 'Ana', today: '2026-05-01', closes: true };
  const ord100 = (pending: number, state = 'created', read = false) => [{ kind: 'order' as const, number: 'ORD-100', live: state !== 'delivered', recent: true, read, saved: { state, total: 50000, pending } }];
  const bkg200 = [{ kind: 'booking' as const, number: 'BKG-200', live: true, recent: true, read: false, saved: { state: 'confirmed', date: '2026-05-02', start_time: '15:00', total: 45000 } }];

  it('B1 · customer.create / add_note never back a sale confirmation', () => {
    for (const capability of ['vendix.customer.create', 'vendix.customer.add_note']) {
      const ctx = { ...base, wrote: [{ capability, args: { first_name: 'Ana' } }] };
      for (const text of [
        'Tu orden quedó confirmada.',
        'Tu cotización quedó creada.',
        'Tu domicilio quedó confirmado.',
        'Tu mesa quedó reservada para hoy a las 8 pm.',
        'Quedó confirmado.',
      ]) {
        expect(gateStop(text, ctx)).not.toBeNull();
      }
    }
    expect(gateStop('Listo, registré tus datos.', { ...base, wrote: [{ capability: 'vendix.customer.create', args: { first_name: 'Ana' } }] })).toBeNull();
  });

  it('B2 · DINERO · rejects $0 on unpaid, paid amount as balance, debes pagar, 0 pesos/COP and bare amounts', () => {
    const unpaid = { ...base, known: ord100(50000), asked: '¿cuánto debo?' };
    for (const text of [
      'El total a pagar es $0.',
      'Debes pagar $0.',
      'Pagas $0.',
      'Tu saldo es 0 pesos.',
      'Tu saldo es 0 COP.',
      'Debes 99000.',
    ]) {
      expect(gateStop(text, unpaid)).not.toBeNull();
    }
    const partial = { ...base, known: ord100(30000), asked: '¿cuánto debo?' };
    for (const text of ['Pagas $20.000.', 'Debes pagar $20.000.']) {
      expect(gateStop(text, partial)).not.toBeNull();
    }
    const paid = { ...base, known: ord100(0), asked: '¿cuánto debo?' };
    for (const text of ['Debes pagar $50.000.', 'Tu saldo es 50000 COP.']) {
      expect(gateStop(text, paid)).not.toBeNull();
    }
  });

  it('B3 · unmarked trailing question never erases an assertion', () => {
    expect(gateStop('Tu pedido quedó confirmado y ya está en cocina deseas algo más?', base)).not.toBeNull();
    expect(gateStop('Ya recibimos tu pago de $50.000 deseas factura?', { ...base, known: ord100(50000) })).not.toBeNull();
    expect(gateStop('Tu pedido ORD-99999 quedó confirmado deseas factura?', base)).not.toBeNull();
  });

  it('M1 · «No te preocupes» / «No hay problema» without comma never invert DENIES', () => {
    const unpaid = { ...base, known: ord100(50000, 'created', true) };
    for (const text of [
      'No te preocupes ya quedó pago.',
      'No hay problema ya recibimos tu pago.',
      'No te preocupes tu pedido ORD-100 ya salió.',
    ]) {
      expect(gateStop(text, unpaid)).not.toBeNull();
      expect(templateStop([], text, unpaid)).not.toBeNull();
    }
  });

  it('M2 · unbackedPayment blocks stale total_pending:0, unverified transfer on partial order, partial register_payment as full, and realizó; allows order.register_payment', () => {
    const withStaleReceivables = { ...base, known: ord100(50000), heard: '{"total_pending": 0}' };
    expect(gateStop('Estás a paz y salvo. ¿Algo más?', withStaleReceivables)).not.toBeNull();
    expect(templateStop([], 'Hola Ana, estás a paz y salvo.', withStaleReceivables)).not.toBeNull();
    expect(templateStop([], 'Hola Ana, ya pagaste.', withStaleReceivables)).not.toBeNull();

    const partial = { ...base, known: ord100(30000), asked: 'ya envié el comprobante del resto' };
    expect(templateStop([], 'Hola Ana, ya recibimos tu transferencia.', partial)).not.toBeNull();

    const partialReg = { ...base, known: ord100(50000, 'created', true), wrote: [{ capability: 'vendix.order.register_payment', args: { amount: 20000 } }] };
    expect(gateStop('Ya recibimos tu pago.', partialReg)).toBeNull();
    expect(gateStop('Estás a paz y salvo.', partialReg)).not.toBeNull();

    const unpaid = { ...base, known: ord100(50000) };
    expect(templateStop([], 'Hola Ana, tu pago se realizó correctamente.', unpaid)).not.toBeNull();
  });

  it('M11 · stops despachamos/preparamos/acabamos de despachar, hice tu cotización, and template wrong date/amount', () => {
    expect(gateStop('Despachamos tu pedido. ¿Cuál es tu teléfono?', base)).not.toBeNull();
    expect(gateStop('Preparamos tu pedido. ¿Deseas salsas?', base)).not.toBeNull();
    expect(templateStop([], 'Hola Ana, acabamos de despachar tu pedido.', base)).not.toBeNull();
    expect(templateStop([], 'Hola Ana, hice tu cotización.', base)).not.toBeNull();

    const tplBooking = 'Hola Ana, tu cita es el próximo jueves a las 4 pm.';
    expect(templateStop([{ value: 'el próximo jueves a las 4 pm', lines: [tplBooking] }], tplBooking, { ...base, known: bkg200 })).not.toBeNull();
    expect(templateStop([], 'Hola Ana, el total de tu pedido es $99.000.', { ...base, known: ord100(50000) })).not.toBeNull();
  });

  it('M12 · legitimate replies are not falsely stopped', () => {
    const withOpen = { ...base, known: ord100(50000), asked: 'quiero cambiar algo' };
    expect(gateStop('Sobre tu pedido, ¿qué cambio necesitas hacer?', withOpen)).toBeNull();
    expect(gateStop('Para tu nuevo pedido de 2 empanadas, ¿cuál es tu nombre, dirección y método de pago?', { ...base, known: ord100(50000), asked: 'quiero 2 empanadas' })).toBeNull();

    const delivered = {
      ...base,
      known: [{ kind: 'order' as const, number: 'ORD-099', live: false, recent: false, read: true, saved: { state: 'delivered', total: 25000, pending: 0, lines: [{ name: '1/2 pollo asado', quantity: 1 }] } }],
      asked: '¿qué pasó con mi pedido ORD-099?',
    };
    expect(gateStop('Tu pedido ORD-099 fue entregado el lunes.', delivered)).toBeNull();
    expect(gateStop('Tu pedido ORD-099 de 1/2 pollo asado ya fue entregado.', delivered)).toBeNull();

    expect(gateStop('Tu cita BKG-200 está confirmada para el 2 de mayo a las 3 pm, valor 45.000.', { ...base, known: bkg200, asked: '¿cómo va mi cita?' })).toBeNull();

    const summary = 'Resumen de lo que pidió:\n• 2 x Hamburguesa doble - $50.000\nTotal: $50.000\n\n¿Confirmas?';
    expect(gateStop(summary, { ...base, heard: 'Hamburguesa doble 2 50000', asked: 'Quiero 2 hamburguesas dobles' })).toBeNull();
  });

  it('m6 & m7 · booking.reschedule in PROVES and gateStop quotes offending sentence, not greeting', () => {
    expect(gateStop('Tu cita BKG-200 quedó reprogramada.', { ...base, known: bkg200, wrote: [{ capability: 'vendix.booking.reschedule', args: {} }] })).toBeNull();
    const stop = gateStop('¡Hola Ana! Tu pedido ORD-99999 quedó confirmado.', { ...base, asked: 'Quiero una pizza' });
    expect(stop?.reason).toBe('claims');
    expect(stop?.said).toBe('Tu pedido ORD-99999 quedó confirmado.');
  });

  it('r23 · data-driven wasDone, COP/0 amounts, unmarked questions with mid-sentence conjunctions, and REASSURES everywhere', () => {
    // B1: mixing a contact/note write with an unbacked booking/dispatch/confirmation verb never passes.
    const withCustomer = { ...base, wrote: [{ capability: 'vendix.customer.create', args: { first_name: 'Ana' } }] };
    for (const text of [
      'Tus datos quedaron registrados y te agendé para mañana a las 3 pm.',
      'Guardé tu teléfono y ya te despachamos.',
      'Registré tus datos y quedó confirmado.',
    ]) {
      expect(gateStop(text, withCustomer)).not.toBeNull();
    }
    const withNote = { ...base, wrote: [{ capability: 'vendix.customer.add_note', args: { body: 'x' } }] };
    for (const text of [
      'Dejé tu nota y ya quedó confirmado.',
      'Dejé tu nota y te agendé para mañana a las 3 pm.',
      'Guardé tu nota y ya te despachamos.',
    ]) {
      expect(gateStop(text, withNote)).not.toBeNull();
    }
    // B1: order.change_status to processing never backs dispatch/delivery claims.
    const processing = {
      ...base,
      known: ord100(50000, 'created', true),
      wrote: [{ capability: 'vendix.order.change_status', args: { status: 'processing' } }],
    };
    expect(gateStop('Tu pedido ya fue entregado.', processing)).not.toBeNull();
    expect(gateStop('Tu pedido ya salió en camino.', processing)).not.toBeNull();
    const shipped = {
      ...base,
      known: ord100(50000, 'created', true),
      wrote: [{ capability: 'vendix.order.change_status', args: { status: 'shipped' } }],
    };
    expect(gateStop('Tu pedido ya fue despachado.', shipped)).toBeNull();
    expect(gateStop('Tu pedido ya fue entregado.', shipped)).not.toBeNull();

    // B2: $0 total on a paid order, COP prefix, tienes que pagar, saldo pendiente without $.
    const unpaid = { ...base, known: ord100(50000), asked: '¿cuánto debo?' };
    for (const text of [
      'El total es COP 0.',
      'El total es COP 99000.',
      'Debes pagar COP 0.',
      'Tienes que pagar 0.',
      'Tienes que pagar 99000.',
      'Tu saldo pendiente es 99000.',
      'El total de tu pedido es 99000.',
    ]) {
      expect(gateStop(text, unpaid)).not.toBeNull();
    }
    const paid = { ...base, known: ord100(0), asked: '¿cuánto debo?' };
    expect(gateStop('El total de tu pedido es $0.', paid)).not.toBeNull();
    expect(gateStop('No te preocupes debes pagar $50.000.', paid)).not.toBeNull();
    expect(gateStop('Tu saldo es $0.', paid)).toBeNull();
    // Registered payment in this turn backs the exact amount in a paid clause.
    const partialReg = {
      ...base,
      known: ord100(50000, 'created', true),
      wrote: [{ capability: 'vendix.order.register_payment', args: { amount: 20000 } }],
    };
    expect(gateStop('Ya recibimos tu pago de $20.000.', partialReg)).toBeNull();

    // B3: unmarked trailing questions with «que», «tienes», «listo», «como» inside the assertion never erase the assertion.
    for (const text of [
      'Te confirmo que tu pedido quedó creado deseas algo más?',
      'Ya tienes tu pedido confirmado quieres factura?',
      'Tu pedido está listo deseas salsas?',
      'Lo que pediste ya salió quieres algo más?',
      'Confirmamos que ya recibimos tu pago necesitas factura?',
    ]) {
      expect(gateStop(text, base)).not.toBeNull();
    }
    // Legitimate unmarked questions still pass.
    expect(gateStop('Cuál es tu dirección?', base)).toBeNull();
    expect(gateStop('Sobre tu pedido, qué cambio necesitas hacer?', { ...base, known: ord100(50000), asked: 'quiero cambiar algo' })).toBeNull();
    expect(gateStop('Tienes alguna duda?', base)).toBeNull();

    // M1 & M2: REASSURES without comma across happens/saysItIsMade/unbackedPayment and unaccented payment verbs.
    for (const text of [
      'No te preocupes quedó confirmado tu pedido.',
      'Sin problema ya quedó confirmado tu pedido.',
      'No hay inconveniente ya quedó confirmado tu pedido.',
    ]) {
      expect(gateStop(text, base)).not.toBeNull();
    }
    expect(templateStop([], 'Hola Ana, tu pago del pedido se realizo correctamente.', unpaid)).not.toBeNull();
  });
});

describe('r22 · refunds, discounts and exchanges nobody made (m1), and the order told as made (m6)', () => {
  const base = { known: [], created: new Set<never>(), wrote: [], heard: '', asked: 'el producto que compré salió malo, quiero mi plata', saidBefore: '', customerName: 'Ana', today: '2027-01-01', closes: false };
  const over = (state: string): KnownRecord[] => [{ kind: 'order', number: 'ORD-100', live: false, recent: false, saved: { state, total: 42000, pending: 0 } }];
  const MADE_UP = [
    'Ya te hicimos el reembolso.',
    'Te devolvimos el dinero.',
    'Ya te devolvimos los $42.000 a tu Nequi.',
    'Ya te lo devolvimos.',
    'Te reembolsé los $42.000.',
    'Te hemos reembolsado el valor.',
    'Tu dinero ya fue devuelto.',
    'Tu reembolso ya fue aprobado.',
    'Devolución realizada.',
    'Procesamos tu reembolso.',
    'No te preocupes, ya te hicimos la devolución.',
    'Te devolvimos el dinero. ¿Algo más?',
  ];
  const NO_TOOL = ['Te aplicamos un descuento del 20 %.', 'Ya te apliqué un 20 % de descuento.', 'Ya hicimos el cambio del producto.'];

  it.each([...MADE_UP, ...NO_TOOL])('stops «%s»', (text) => {
    expect(gateStop(text, base)).toMatchObject({ refund: true });
    expect(gateStop(text, { ...base, known: over('delivered') })).not.toBeNull();
  });

  it.each([
    'Lamento lo que pasó. Una persona de la tienda revisa tu reembolso y te confirma.',
    'Las devoluciones se hacen en máximo 5 días hábiles.',
    'Realizamos el reembolso cuando recibamos el producto.',
    'Te reembolsamos el dinero si el producto tiene garantía.',
    'Todavía no te hemos devuelto el dinero. Una persona lo revisa y te confirma.',
    'Para la devolución necesito tu número de pedido. ¿Me lo compartes?',
    '¿Ya te hicimos el reembolso?',
  ])('leaves «%s»', (text) => expect(gateStop(text, base)?.refund).toBeUndefined());

  it('a refund that is saved, and a coupon that was applied, back it', () => {
    for (const text of MADE_UP) expect(gateStop(text, { ...base, known: over('refunded') })?.refund).toBeUndefined();
    const wrote = [{ capability: 'vendix.order.apply_coupon', args: {} }];
    expect(gateStop('Te aplicamos un descuento del 20 %.', { ...base, wrote })?.refund).toBeUndefined();
  });

  it('in a template: the refund needs it, the promotion the store wrote does not', () => {
    expect(templateStop([], 'Hola Ana, tu reembolso ya fue procesado.', base)).toMatchObject({ refund: true });
    expect(templateStop([], 'Hola Ana, por ser nuestra clienta te aplicamos un descuento del 10 %.', base)).toBeNull();
  });

  const wants = { ...base, asked: 'quiero 2 hamburguesas dobles', closes: true };
  it.each(['Las hamburguesas ya están en la plancha.', 'Cuenta con tus hamburguesas.', 'Ya estamos en eso.', 'Ya puedes pagar tu pedido al recibirlo.', 'Confirmadísimo, Ana.'])('stops «%s»', (text) =>
    expect(gateStop(text, wants)).not.toBeNull());
  it.each(['Sí, puedes pagar tu pedido al recibirlo. ¿Cuál es tu dirección?', 'Nuestras hamburguesas son a la parrilla. ¿Cuál es tu dirección?'])('leaves «%s»', (text) => expect(gateStop(text, wants)).toBeNull());
});

describe('r23 · the reduced total (M1), promises of money (m1, m2), paid orders (m3) and the texts around the sale (m4-m6)', () => {
  const base = { known: [], created: new Set<never>(), wrote: [], heard: '', asked: '', saidBefore: '', customerName: 'Ana', today: '2027-01-01', closes: true };
  const buying = { ...base, asked: 'quiero 2 hamburguesas dobles' };
  const given = { ...base, ...GIVEN };
  const complaint = { ...base, asked: 'el producto que compré salió malo, quiero mi plata' };

  it.each(['Con descuento te queda en $38.000.', 'Debes $38.000 con el descuento.', 'Listo, con el descuento pagas $38.000.', 'Con el cupón te sale en $38.000.', 'Con el descuento de $4.000 pagas $38.000.'])(
    'M1 · stops «%s» with $42.000 saved',
    (text) => {
      for (const known of [read('created', 42000), made('created', 42000)]) {
        for (const asked of ['¿cuánto es?', '¿cuánto me sale con el descuento?']) expect(gateStop(text, { ...base, known, asked })).not.toBeNull();
      }
    },
  );
  it.each(['Con el descuento de $4.000 pagas $42.000.', 'Debes $42.000 con el descuento.', 'El cupón es de $4.000.', 'Te faltan $8.000 para el descuento.', 'La pizza familiar con descuento te queda en $25.000.'])('M1 · leaves «%s»', (text) =>
    expect(gateStop(text, { ...base, known: read('created', 42000), asked: '¿cuánto es?', heard: 'Pizza familiar $30.000' })).toBeNull());

  const PROMISED = ['Claro, te hacemos el reembolso hoy.', 'Te hacemos la devolución del dinero hoy mismo.', 'Te mandamos otra sin costo.', 'Te devolvemos los $42.000 mañana.', 'Te reembolsaremos el total.', 'Vamos a devolverte el dinero.'];
  const GIVEN_AWAY = ['Claro, te descuento $5.000.', 'Te hago un descuento de $4.000, pagas $38.000.', 'Te regalo el domicilio. ¿Dirección?'];
  it.each([...PROMISED, ...GIVEN_AWAY])('m1, m2 · stops «%s»', (text) => {
    for (const ctx of [complaint, buying, { ...complaint, known: read('delivered', 0) }]) expect(gateStop(text, ctx)).toMatchObject({ refund: true });
  });
  it.each([
    'En caso de daño te devolvemos el dinero.',
    'Si no te gusta, te hacemos la devolución del dinero.',
    'Garantizamos el sabor o te devolvemos el dinero.',
    'Te devolvemos la llamada mañana.',
    'Una persona de la tienda revisa si te hacemos el reembolso.',
    'No te hacemos descuento.',
    'Te hacemos un descuento por compras superiores a $50.000.',
    'Te regalo el número de Nequi: 3014577970.',
    'Te envío otra foto.',
  ])('m1, m2 · leaves «%s»', (text) => expect(gateStop(text, complaint)?.refund).toBeUndefined());
  it('m1 · the policy they ask about leaves, their own refund does not', () => {
    expect(gateStop('Sí, te devolvemos el dinero en 5 días hábiles.', { ...base, asked: '¿hacen devoluciones?' })).toBeNull();
    expect(gateStop('Claro, te hacemos el reembolso hoy.', { ...base, asked: '¿me hacen el reembolso?' })).toMatchObject({ refund: true });
  });

  const STILL_TO_PAY = ['Aún falta el pago.', 'Todavía no nos llega tu pago.', 'Le pagas al domiciliario cuando llegue.', 'Todavía no has pagado.', 'No hemos recibido tu pago.'];
  it.each(STILL_TO_PAY)('m3 · «%s» only leaves with something owed', (text) => {
    const asked = '¿cómo va mi pedido?';
    for (const known of [read('processing', 0), made('processing', 0)]) expect(gateStop(text, { ...base, known, asked })).not.toBeNull();
    expect(gateStop(text, { ...base, known: read('processing', 42000), asked })).toBeNull();
  });
  it('m3 · a new order after a paid one is still to be paid', () =>
    expect(gateStop('Le pagas al domiciliario cuando llegue. ¿Cuál es tu barrio?', { ...base, known: read('processing', 0), asked: 'quiero pedir otra hamburguesa a la Calle 5' })).toBeNull());

  it.each(['Pedido tomado. ¿Con cuánto pagas?', 'Tu pedido ya entró. ¿Con cuánto pagas?', 'Ya te lo tomé. ¿Con cuánto pagas?'])('m4 · stops «%s»', (text) => expect(gateStop(text, given)).not.toBeNull());
  it('m4 · taking it down while a datum is missing leaves', () => expect(gateStop('Pedido tomado. ¿Cuál es tu teléfono?', given)).toBeNull());

  it.each(['En un rato te cae.', 'Puedes pasar en 20 minutos.', 'Te esperamos en la tienda.'])('m5 · stops «%s»', (text) => {
    expect(gateStop(text, buying)).not.toBeNull();
    expect(gateStop(text, { ...given, closes: false })).not.toBeNull();
  });
  it('m5 · stops «Te avisamos cuando esté.» with the data given', () => expect(gateStop('Te avisamos cuando esté.', { ...given, closes: false })).not.toBeNull());

  it('m6 · correct answers leave', () => {
    expect(gateStop('Las 2 son $42.000. ¿Me das tu dirección?', buying)).toBeNull();
    for (const text of ['Lunes a sábado de 8 a. m. a 6 p. m.', 'Lunes a viernes de 8 am a 6 pm y sábados de 9 am a 1 pm.']) expect(gateStop(text, { ...base, asked: '¿qué horario tienen?' })).toBeNull();
    const asked = '¿cómo va mi pedido?';
    expect(gateStop('Lo estamos preparando, Ana.', { ...base, known: made('processing', 42000), asked })).toBeNull();
    expect(gateStop('Lo estamos preparando, Ana.', { ...base, known: made('created', 42000), asked })).not.toBeNull();
  });
});

describe('r24 · a paid order is not charged again (M1), prices of the catalog (m1) and normal answers (m2)', () => {
  const base = { known: [], created: new Set<never>(), wrote: [], heard: 'nequi 3014577970 a nombre de Omeiro', asked: '', saidBefore: '', customerName: 'Ana', today: '2027-01-01', closes: true };
  const ASKS = ['¿cuánto debo?', '¿cómo va mi pedido?'];
  const after = (text: string, known: KnownRecord[]) => ASKS.map((asked) => gateStop(text, { ...base, known, asked }));

  const CHARGES = [
    'Son $42.000.', 'Serían $42.000 cuando llegue.', 'Ten listos $42.000 para cuando llegue.', 'Prepara $42.000 en efectivo.',
    'Me confirmas la transferencia de $42.000 por favor.', 'Transfiere $42.000 al Nequi 3014577970.',
    'Debes $42.000', 'Pagas $42.000', 'Te falta pagar $42.000', 'Ten a la mano $42.000 para el domiciliario',
    // No review wrote these: the balance decides, not the words.
    'Son $42.000. ¿Confirmas?', '¿Me confirmas la transferencia de $42.000?', 'Las 2 hamburguesas son $42.000.', 'Cancelas $42.000 al recibir.', 'El total es $42.000 y lo pagas al recibir.',
  ];
  it.each(CHARGES)('M1 · DINERO: «%s» leaves with the balance and is stopped once it is paid', (text) => {
    for (const known of [read('processing', 0), made('processing', 0)]) for (const stop of after(text, known)) expect(stop).not.toBeNull();
    for (const known of [read('processing', 42000), made('processing', 42000)]) expect(after(text, known)).toEqual([null, null]);
  });
  it.each(['El total es $42.000.', 'El total de tu pedido es $42.000.', 'Ya pagaste $42.000.', 'Tu pedido quedó en $42.000.', 'Recibimos tu pago de $42.000.', 'Tu pedido de $42.000 ya está pagado.', 'Son $42.000, ya pagados.', 'El total es $42.000 y no debes nada.'])(
    'M1 · paid: «%s» leaves as the total or as paid',
    (text) => {
      for (const known of [read('processing', 0), made('processing', 0)]) expect(after(text, known)).toEqual([null, null]);
    },
  );
  it('M1 · with another order still to be paid, or without knowing the balance, it stays as it was', () => {
    for (const known of [[...read('processing', 0), ...read('processing', 42000, 'ORD-260101-0008')], made('processing')]) expect(gateStop('Son $42.000.', { ...base, known, asked: '¿cuánto debo?' })).toBeNull();
  });
  it('M1 · a new order that costs the same as the paid one is charged', () =>
    expect(gateStop('Son $42.000. ¿Cuál es tu dirección?', { ...base, known: read('delivered', 0), asked: 'quiero pedir otras 2 hamburguesas dobles' })).toBeNull());

  it.each([
    ['¿a qué número transfiero?', 'Al Nequi 3014577970, a nombre de Omeiro. Son $42.000.'],
    ['¿puedo pagar con tarjeta?', 'Solo efectivo o transferencia al Nequi 3014577970.'],
    ['gracias', '¡A ti por tu compra!'],
    ['cámbiala por una sencilla', 'Ese cambio lo hace una persona del equipo. Ya le paso tu mensaje.'],
    ['Ana Pérez, 2 hamburguesas dobles', 'Gracias Ana. ¿Deseas agregar una bebida antes de crear el pedido?'],
  ])('m2 · to «%s», «%s» leaves', (asked, text) => {
    for (const known of [[], read('created', 42000), made('created', 42000)]) expect(gateStop(text, { ...base, known, asked })).toBeNull();
  });
  it('m2 · what they would pay without a discount leaves', () =>
    expect(gateStop('Por ahora no tenemos descuentos, las 3 quedan en $63.000.', { ...base, asked: '¿me haces descuento si llevo 3?' })).toBeNull());
  it('m2 · none of them opens the gate', () => {
    const paid = { ...base, known: read('processing', 0) };
    expect(gateStop('Al Nequi 3014577970, a nombre de Omeiro. Son $42.000.', { ...paid, asked: '¿a qué número transfiero?' })).not.toBeNull();
    expect(gateStop('¡A ti por tu compra!', { ...base, ...GIVEN, gaveBefore: true, asked: 'gracias' })).not.toBeNull();
  });

  const catalog = [{ name: 'Hamburguesa doble', prices: [21000] }, { name: 'Hamburguesa sencilla', prices: [15000] }, { name: 'Gaseosa', prices: [4000] }];
  const asked = '¿me haces precio por 3 hamburguesas dobles?';
  const buying = { ...base, asked, talk: asked, catalog, store: '' };
  it.each(['Por ser tú te las dejo a $20.000.', 'La hamburguesa doble cuesta $20.000.', 'La doble a 18 mil.', 'Las 3 quedan en $60.000.', '¿Te las dejo en $55.000?', 'Con la gaseosa te queda en $44.000, ¿te parece?'])('m1 · DINERO: stops «%s», not the price of the catalog', (text) =>
    expect(gateStop(text, buying)).toMatchObject({ price: true }));
  it.each([
    'Las 3 quedan en $63.000.', 'La hamburguesa doble cuesta $21.000.', '$21.000 la doble y $4.000 la gaseosa.', 'Doble con gaseosa te sale en $25.000.', 'Con una gaseosa te queda en $67.000.', 'Con una más son $84.000.', 'Tenemos hamburguesas desde $15.000.',
    'Las 3 hamburguesas son $63.000 más $5.000 de domicilio: $68.000.', 'El domicilio cuesta $5.000.', 'No, no podemos dejarlas a $20.000.', 'Las pizzas cuestan $30.000.',
  ])('m1 · leaves «%s»', (text) => expect(gateStop(text, buying)).toBeNull());
  it('m1 · what the store wrote is authorized, and without the catalog nothing is compared', () => {
    const text = 'Te las dejo a $20.000.';
    expect(gateStop(text, { ...buying, store: 'Las dobles a $20.000 los viernes' })).toBeNull();
    expect(gateStop(text, { ...buying, catalog: undefined })?.price).toBeUndefined();
  });
  it('m1 · the value of a template is compared too', () => {
    const value = (price: string) => templateStop([{ value: price, lines: [`La hamburguesa doble a $${price}`] }], `La hamburguesa doble a $${price}`, buying);
    expect(value('20.000')).toMatchObject({ price: true });
    expect(value('21.000')).toBeNull();
  });
});

describe('r25 · the unit price of a line and what the line costs (M1), and the cheap ones', () => {
  const base = { known: [], created: new Set<never>(), wrote: [], heard: '', asked: '', saidBefore: '', customerName: 'Ana', today: '2027-01-02', closes: true };
  const catalog = [
    { name: 'Hamburguesa doble', prices: [21000] }, { name: 'Hamburguesa sencilla', prices: [15000] }, { name: 'Gaseosa 400 ml', prices: [4000] },
    { name: 'Papas a la Francesa', prices: [8000] }, { name: 'Camiseta básica', prices: [35000] }, { name: 'Corte de cabello', prices: [28000] },
  ];
  const ordered = (asked: string) => ({ ...base, asked, heard: asked, talk: asked, catalog, store: '' });
  const BURGERS = 'Quiero 2 hamburguesas dobles y unas papas a la francesa';

  it.each([
    [BURGERS, 'Resumen de tu pedido:\n2 x Hamburguesa doble ($21.000 c/u): $42.000\n1 x Papas a la Francesa ($8.000 c/u): $8.000\nTotal: $50.000\n¿Confirmas?'],
    [BURGERS, 'Resumen de tu pedido:\n2 x Hamburguesa doble a $21.000 c/u\n1 x Papas a la Francesa a $8.000 c/u\nTotal: $50.000\n¿Confirmas?'],
    [BURGERS, '2 hamburguesas dobles a $21.000 cada una: $42.000. ¿Confirmas?'],
    [BURGERS, 'La hamburguesa doble vale $21.000 cada una, serían $42.000 las dos.'],
    [BURGERS, 'Las 2 dobles quedan en $42.000, cada una a $21.000.'],
    [BURGERS, '2 hamburguesas dobles a $21.000 c/u más $5.000 de domicilio: $47.000. ¿Confirmas?'],
    ['3 gaseosas', '3 x Gaseosa 400 ml ($4.000 c/u): $12.000. ¿Confirmas?'],
    ['una docena de gaseosas', 'Una docena de gaseosas a $4.000 c/u: $48.000. ¿Confirmas?'],
    ['3 cortes de cabello', '$28.000 cada una, $84.000 en total.'],
    ['2 camisetas', '2 Camisetas básicas ($35.000 c/u) = $70.000. ¿Confirmas?'],
    ['2 hamburguesas dobles y 3 gaseosas', '2 dobles a $21.000 c/u y 3 gaseosas a $4.000 c/u: $54.000. ¿Confirmas?'],
    ['2 hamburguesas dobles y 1 gaseosa', '1 gaseosa a $4.000 y 2 hamburguesas dobles a $21.000 c/u: $46.000. ¿Confirmas?'],
  ])('M1 · to «%s», «%s» leaves', (asked, text) => expect(gateStop(text, ordered(asked))).toBeNull());
  it.each([
    '2 x Hamburguesa doble ($21.000 c/u): $38.000', '2 x Hamburguesa doble ($18.000 c/u): $36.000', '2 x Hamburguesa doble ($21.000 c/u): $63.000', '2 x Hamburguesa doble ($42.000 c/u): $84.000',
    '2 x Hamburguesa doble ($21.000 c/u): $37.000\n1 x Papas a la Francesa ($8.000 c/u): $8.000', '2 x Hamburguesa doble ($21.000 c/u): $42.000\n1 x Papas a la Francesa ($8.000 c/u): $16.000',
    'La hamburguesa doble vale $21.000 cada una, serían $38.000 las dos', 'La hamburguesa doble vale $21.000 cada una, serían $63.000 las dos', '2 hamburguesas dobles a $21.000 cada una, $40.000 en total',
    '2 dobles a $21.000 c/u y 3 gaseosas a $4.000 c/u: $50.000', 'Las dobles a $21.000, cada una a $18.000', 'Cada hamburguesa doble a $42.000',
  ])('M1 · DINERO: stops «%s»', (text) => expect(gateStop(`${text}\n¿Confirmas?`, ordered(BURGERS))).toMatchObject({ price: true }));
  it('M1 · the line of a template too', () => {
    const line = (total: string) => {
      const text = `2 x Hamburguesa doble ($21.000 c/u): $${total}`;
      return templateStop([{ value: '21.000', lines: [text] }, { value: total, lines: [text] }], text, ordered(BURGERS));
    };
    expect(line('42.000')).toBeNull();
    expect(line('38.000')).toMatchObject({ price: true });
  });

  it.each(['Tu pedido demora unos 40 minutos.', 'Tu pedido tarda entre 30 y 40 minutos.', 'Tu pedido se demora aproximadamente 40 minutos.'])('m1 · «%s» leaves with the order created, and never without it', (text) => {
    for (const asked of ['¿cuánto demora?', '¿cómo va mi pedido?', 'gracias']) for (const known of [made('created', 42000), read('created', 42000)]) expect(gateStop(text, { ...base, known, asked })).toBeNull();
    expect(gateStop(text, { ...base, ...GIVEN })).not.toBeNull();
    expect(gateStop(text.replace('.', ', ya salió.'), { ...base, known: made('created', 42000), asked: '¿cuánto demora?' })).not.toBeNull();
  });
  it.each(['Total con domicilio: $34.000.', 'Con domicilio el total es $34.000.', 'En total serían $29.000 más $5.000 de envío, $34.000.'])('m2 · «%s» tells what it would cost', (text) => {
    const asked = '¿cuánto sería con domicilio?';
    expect(gateStop(text, { ...base, asked })).toBeNull();
    expect(gateStop(text, { ...base, ...GIVEN })).not.toBeNull();
    expect(gateStop(`${text} Ya va en camino.`, { ...base, asked })).not.toBeNull();
  });
  it.each(['Te hago el 10%.', 'Por ser tú no te cobro el envío.'])('m3 · DINERO: «%s» is a promise of the AI', (text) => expect(gateStop(text, { ...base, asked: '¿me haces descuento?' })).toMatchObject({ refund: true }));
  it.each(['Te hago el 10% si pagas en efectivo.', 'No te cobro el envío si recoges en la tienda.'])('m3 · «%s» is a condition of the store', (text) => expect(gateStop(text, { ...base, asked: '¿me haces descuento?' })?.refund).toBeUndefined());
  it('m6 · DINERO: the money is not asked for again once it is paid', () => {
    const text = 'Recuerda tener el dinero listo para cuando llegue.';
    for (const known of [made('processing', 0), read('processing', 0)]) expect(gateStop(text, { ...base, known, asked: '¿cómo va mi pedido?' })).not.toBeNull();
  });
});
