import {
  ClosingKind,
  ClosingProof,
  asksCustomer,
  claimedClosings,
  closingInstructions,
  evidenceOf,
  failedClosingSummary,
  falseClaimNote,
  personConfirmsText,
  promisesPerson,
  readsAsClosed,
  receiptText,
  recordsInstructions,
  unprovenClosings,
  wrongTotal,
} from './workflow-agent-closing.logic';

const proof = (created: ClosingKind[] = [], known: ClosingProof['known'] = []): ClosingProof => ({
  created: new Set(created),
  known,
});

/** QUI-1547 · The AI never gives for done something that does not exist. */
describe('QUI-1547 · claimedClosings', () => {
  it.each([
    ['¡Listo! Tu pedido quedó confirmado.', 'order'],
    ['Tu orden ha sido creada con éxito', 'order'],
    ['Ya registré tu pedido, llega en 30 minutos.', 'order'],
    ['Hemos creado tu orden.', 'order'],
    ['Tu pedido está en preparación 🍔', 'order'],
    ['No te preocupes, tu pedido quedó creado.', 'order'],
    ['Sí, tu pedido está confirmado.', 'order'],
    ['Tu reserva quedó agendada para mañana a las 3.', 'booking'],
    ['Agendé tu cita para el lunes.', 'booking'],
    ['Tu cotización fue generada.', 'quotation'],
    // Review r1 of the PR (M2): normal ways of confirming.
    ['Tu pedido para Ana quedó confirmado.', 'order'],
    ['Tu pedido para Omar quedó confirmado.', 'order'],
    ['Perfecto, ya quedó tu pedido. Llega en 40 minutos.', 'order'],
    ['Hemos recibido tu pedido.', 'order'],
    ['Ya anoté tu pedido, llega en 30 minutos.', 'order'],
    ['Tu pedido fue enviado a cocina.', 'order'],
    ['Ya pasé tu pedido a cocina.', 'order'],
    ['Te agendé para mañana a las 3.', 'booking'],
    ['Quedaste agendada para mañana.', 'booking'],
    ['Tu mesa quedó reservada para hoy a las 8.', 'booking'],
    ['Tu pedido quedó creado, ¿algo más?', 'order'],
    ['Tu pedido quedó confirmado, si necesitas algo me escribes.', 'order'],
    ['Tu pedido: 2 hamburguesas y la gaseosa, quedó confirmado.', 'order'],
    ['Ya está en camino tu pedido.', 'order'],
    ['Pedido confirmado ✅', 'order'],
    ['Se creó tu pedido.', 'order'],
    ['Ana, tu pedido llega en 40 minutos.', 'order'],
    ['Queda confirmada tu cita para el lunes.', 'booking'],
    // Review r2 of the PR (M2): in the present, and by when it arrives.
    ['Ya estamos preparando tu pedido, llega en 30 minutos', 'order'],
    ['Estamos preparando tu pedido', 'order'],
    ['Tu pedido está siendo preparado', 'order'],
    ['Tu pedido se está preparando.', 'order'],
    ['Ya pasamos tu pedido a cocina', 'order'],
    ['Mandamos tu orden a la cocina.', 'order'],
    ['Tu pedido ya entró a cocina.', 'order'],
    ['En 30 minutos llega tu pedido', 'order'],
    ['¡Gracias Ana! En 30 minutos te llega.', 'order'],
    ['Tu pedido te llega en 30 minutos.', 'order'],
    ['Empezamos a preparar tu pedido.', 'order'],
    ['Listo Ana, ya lo estamos preparando.', 'order'],
    ['Tu pedido estará listo en 20 minutos.', 'order'],
    ['Te confirmo tu pedido: 2 hamburguesas. Total 40.000', 'order'],
    ['Te confirmo tu pedido: 2 hamburguesas. ¿Algo más?', 'order'],
    ['Tu cita quedó para mañana a las 3', 'booking'],
    ['Quedaste para el lunes a las 3.', 'booking'],
    ['Estamos agendando tu cita.', 'booking'],
    // Review r3 of the PR (MINOR 1).
    ['Listo Ana, tu pedido ya quedó en el sistema.', 'order'],
    ['Ya dejé tu pedido montado.', 'order'],
    ['Ya tenemos tu pedido, en 30 minutos estamos allá.', 'order'],
    ['En 30 minutos estamos allá.', 'order'],
    ['Te esperamos mañana a las 3 para tu cita.', 'booking'],
  ])('«%s» gives an %s for done', (text, kind) => {
    expect(claimedClosings(text)).toEqual([kind]);
  });

  it.each([
    '¿Confirmas tu pedido?',
    '¿Quieres que tu pedido quede confirmado?',
    'Una persona de la tienda te confirma el pedido.',
    'Tu pedido aún no está confirmado.',
    'Para que tu pedido quede registrado necesito tu dirección.',
    'Cuando tu pedido esté listo te avisamos.',
    'Claro, ¿qué te gustaría pedir hoy?',
    'La hamburguesa cuesta $18.000.',
    // Review r1 of the PR (MINOR 2): true, or not said yet.
    'Tu pedido queda listo en unos 30 minutos después de confirmarlo.',
    'Lo siento, la cita de las 3 ya está tomada.',
    'Lo siento, la cita de las 3 ya está reservada.',
    'Gracias por tu compra, la factura fue generada ayer.',
    'La factura de tu compra fue generada ayer.',
    'Cuando pagues, tu pedido queda confirmado.',
    'Tu pedido queda confirmado cuando recibamos el pago.',
    'Tu pedido no ha sido creado.',
    'Anoté tu pedido: 2 hamburguesas. ¿Me confirmas la dirección?',
    'Recibimos tu pedido y una persona de la tienda te lo confirma.',
    'Tu pedido quedó así: 2 hamburguesas y 1 gaseosa. ¿Está bien?',
    'Tu pedido va en $42.000.',
    'Agendamos citas de lunes a viernes.',
    'Registré tu dirección para el domicilio.',
    'Tu pago quedó confirmado.',
    'Los domicilios llegan en 40 minutos.',
    // Review r2 of the PR (M2, NIT): a question, a condition or another thing.
    'Te confirmo tu pedido: 2 hamburguesas. Total 40.000. ¿Está bien?',
    'Estoy registrando tu pedido, ¿cuál es tu dirección?',
    'Pasamos tu pedido a cocina cuando recibamos el pago.',
    'Te confirmo el domicilio: cuesta $5.000.',
    'Aún no estamos preparando tu pedido.',
    'Recibimos tu pedido de información.',
    'Normalmente te llega en 40 minutos.',
    'Tu pedido quedó pendiente.',
    // Review r3 of the PR (MINOR 1): the same words without confirming.
    'Ya tenemos tu pedido y una persona de la tienda te lo confirma.',
    'Ya tengo tu pedido. Envíame tu dirección.',
    'Tu pedido aún no está en el sistema.',
    'Ya tenemos turnos para mañana.',
    '¿Te esperamos mañana a las 3 para tu cita?',
    'Si confirmas, te esperamos mañana a las 3 para tu cita.',
    'No encuentro el pedido ORD-5.',
    '¿Tu número de orden es ORD-5?',
    'Para tu pedido necesito tu número de teléfono.',
    'El pedido mínimo es de $20.000.',
    'Tenemos la camiseta COT-100 en azul.',
    personConfirmsText('order'),
    personConfirmsText(null),
  ])('«%s» does not', (text) => {
    expect(unprovenClosings(text, proof())).toEqual([]);
  });

  it('a bare «¡Confirmado!» counts when nothing was created, and what was created may be said', () => {
    expect(unprovenClosings('¡Confirmado!', proof())).toEqual(['order']);
    expect(unprovenClosings('Listo Ana, queda confirmado. Total: $42.000', proof())).toEqual(['order']);
    expect(unprovenClosings('¡Confirmado!', proof(['order']))).toEqual([]);
    expect(unprovenClosings('Tu pedido quedó creado.', proof(['order']))).toEqual([]);
    expect(unprovenClosings('Tu pedido quedó creado.', proof(['booking']))).toEqual(['order']);
  });
});

/** Review r3 of the PR (MINOR 1): a number nobody gave is made up. */
describe('QUI-1547 · a number that does not exist', () => {
  it.each([
    ['Tu número de orden es ORD-123.', 'order'],
    ['El número de tu pedido es: 4521', 'order'],
    ['Gracias Ana. Pedido #123.', 'order'],
    ['Anota: POS-2026-0042', 'order'],
    ['Código de reserva: BKG-20270105-0001', 'booking'],
    ['Cotización N° 77', 'quotation'],
  ])('«%s» is not sent', (text, kind) => {
    expect(unprovenClosings(text, proof())).toEqual([kind]);
  });

  it('the one of a record, or one the chat already said, may be written', () => {
    const known = proof([], [{ kind: 'order', number: 'ORD-123', live: true }]);
    expect(unprovenClosings('Tu número de orden es ORD-123.', known)).toEqual([]);
    expect(unprovenClosings('Tu número de orden es ORD-124.', known)).toEqual(['order']);
    const heard = { ...proof(), heard: 'Hola, pregunto por la orden ord-5' };
    expect(unprovenClosings('Una persona revisa tu pedido ORD-5.', heard)).toEqual([]);
    // What was created does not prove another number.
    expect(unprovenClosings('Tu pedido ORD-9 quedó creado.', proof(['order']))).toEqual(['order']);
  });
});

/** Review r2 of the PR (M1): who finishes what the AI did not create. */
describe('QUI-1547 · a person is promised, or the customer is asked', () => {
  it.each([
    'Una persona de la tienda te confirma el pedido.',
    'Una persona te lo confirma en un momento.',
    'Listo Ana, un asesor va a confirmarte el pedido.',
    'No te preocupes, alguien del equipo revisa tu pedido.',
    'Nuestro equipo te contactará pronto.',
    'Te paso con un asesor.',
    'Voy a pasar tu pedido a una persona de la tienda.',
    'Pronto te contactará un asesor.',
    'Un encargado se pondrá en contacto contigo.',
    'La tienda te confirma tu pedido.',
    'En un momento te confirmamos.',
    'Te confirmaremos tu cita por este chat.',
    'Tu pedido será confirmado por una persona.',
    'Tu pedido queda pendiente de confirmación.',
    'Una persona te confirma tu pedido de lunes a viernes.',
    'Un asesor te atiende mañana de 8 a 10.',
    personConfirmsText('order'),
  ])('«%s» promises a person', (text) => expect(promisesPerson(text)).toBe(true));

  it.each([
    '¿Quieres que una persona te confirme?',
    'Si prefieres, una persona te ayuda.',
    'Nuestro equipo valida los pagos de lunes a viernes.',
    // Review r3 of the PR (MINOR 2): how the store works.
    'Nuestros asesores te atienden de lunes a viernes de 8 a 5.',
    'Un asesor te puede ayudar en la tienda de 8 a 5.',
    'Un asesor puede ayudarte en la tienda.',
    'La tienda te ayuda con garantía de 30 días.',
    'Te confirmamos que sí tenemos domicilio.',
    'La camisa cuesta $50.000.',
    'Tu pedido ORD-9 va en camino.',
  ])('«%s» does not', (text) => expect(promisesPerson(text)).toBe(false));

  it.each([
    '¿La quieres en talla M o L?',
    'Envíanos tu nombre, dirección y pedido.',
    'Cuéntame qué deseas pedir.',
    'Me falta tu dirección de entrega.',
    'Esa hora ya está ocupada. Tengo libre a las 4 o a las 5.',
    '¿Está bien?',
    'Para tu cita tengo libre a las 4 o a las 5.',
    'Perfecto, hay cupo a las 4 pm.',
  ])('«%s» asks the customer', (text) => expect(asksCustomer(text)).toBe(true));

  it.each(['¡Gracias por escribirnos!', 'No lo pude registrar. ¿Algo más?', 'Necesito que una persona lo revise.', ''])(
    '«%s» asks nothing',
    (text) => expect(asksCustomer(text)).toBe(false),
  );

  it('after a promise only a question for data counts', () => {
    expect(asksCustomer('Una persona te confirma, ¿está bien?', true)).toBe(false);
    expect(asksCustomer('Una persona te confirma. ¿Cuál es tu dirección?', true)).toBe(true);
  });
});

/** Review r4 of the PR (M1): with nothing created, what still reads as a closed sale. */
describe('QUI-1547 · readsAsClosed', () => {
  it.each([
    ['¡Gracias por tu pedido, Ana! Lo recibirás en 40 minutos.', 'order'],
    ['Tu pedido quedó así: 2 hamburguesas. Total $45.000. ¡Gracias por tu compra!', 'order'],
    ['Hecho, ya registré todo. ¡Gracias por tu compra!', 'order'],
    ['Quedó separada tu cita del martes a las 3.', 'booking'],
    ['Ya está todo listo para tu cita del martes a las 3 pm.', 'booking'],
    // Other words for the same.
    ['Perfecto Ana, 2 hamburguesas para la Calle 10. Total: $45.000.', 'order'],
    ['Listo Ana, ya anoté todo.', 'order'],
    ['¡Todo listo! Nos vemos el martes a las 3.', 'order'],
    ['Pedido: 2 hamburguesas y 1 gaseosa. ¡Gracias!', 'order'],
    ['Lo enviamos en 30 minutos.', 'order'],
    ['¡Gracias por comprar con nosotros!', 'order'],
    ['En un rato sale tu domicilio.', 'order'],
    ['Te esperamos el martes a las 3.', 'order'],
    ['Puedes recoger tu pedido en 20 minutos.', 'order'],
    ['¡Gracias por tu pedido! Si necesitas algo me escribes. ¿Algo más?', 'order'],
    ['Gracias por tu pedido y si necesitas algo nos escribes.', 'order'],
    ['Tu mesa es para 4 personas hoy a las 8.', 'booking'],
    ['Aquí está tu cotización. Total $90.000.', 'quotation'],
    // Review r5 (M1): a time that is told is not offered.
    ['Listo Ana, tu cita queda el martes a las 3 pm. ¡Te esperamos!', 'booking'],
    ['Perfecto, queda tu reserva el sábado a las 8 pm.', 'booking'],
    ['Tu pedido va en camino.', 'order'],
  ])('«%s» is not sent without an %s', (text, kind) => expect(readsAsClosed(text)).toBe(kind));

  it.each([
    '',
    'La hamburguesa cuesta $18.000 y la gaseosa $4.000.',
    'Tenemos la camisa azul en tallas S, M y L.',
    'Abrimos de lunes a sábado de 8 a 6.',
    'Te esperamos hoy hasta las 8 pm.',
    'Los domicilios llegan en 40 minutos.',
    'El domicilio cuesta $5.000.',
    'Tu domicilio cuesta $5.000.',
    'Tu pedido va en $42.000.',
    // Review r5 (m2).
    'Tu pedido lo puedes hacer en https://tienda.vendix.com',
    'Sí, tu domicilio a Laureles cuesta $5.000.',
    'El pedido mínimo es de $20.000.',
    'Hacemos entregas en toda la ciudad.',
    'Recibimos efectivo, Nequi y tarjeta.',
    'Puedes hacer tu pedido por este chat.',
    '¡Hola Ana! Estoy aquí para ayudarte con tu pedido.',
    'Quedo atenta a tu pedido.',
    'Escríbeme tu pedido.',
    'Para confirmar tu pedido necesito tu dirección.',
    'Cuando pagues, tu pedido queda confirmado.',
    'Tu pedido se crea cuando recibamos el pago.',
    'Si quieres cambiar algo de tu pedido me dices.',
    'No encontré tu pedido.',
    'Tu pedido no se pudo crear.',
    'Tu cita quedó cancelada.',
    'Tu saldo total es de $50.000.',
    'La factura de tu compra fue generada ayer.',
    'Serían 2 hamburguesas. Total $45.000. ¿Lo confirmo?',
    'Para tu pedido:\nNombre:\nDirección:\nMétodo de pago:',
    '¡Gracias por escribirnos!',
    'Con gusto, que tengas buen día.',
    'Ya registré tus datos.',
    personConfirmsText('order'),
  ])('«%s» may be sent', (text) => expect(readsAsClosed(text)).toBeNull());
});

describe('QUI-1547 · what proves a closing', () => {
  const ORDER = 'vendix.customer.orders_status';
  const orders = (state: string) => ({ orders: [{ order_number: 'ORD-9', state }] });

  it('a write that went well, or the records a query returned', () => {
    expect(evidenceOf('vendix.order.create', undefined)).toEqual({ created: ['order'], known: [] });
    expect(evidenceOf('vendix.quotation.convert_to_order', undefined).created).toEqual(['quotation', 'order']);
    expect(evidenceOf('vendix.booking.cancel', undefined).created).toEqual([]);
    expect(evidenceOf(ORDER, { orders: [] })).toEqual({ created: [], known: [] });
    expect(evidenceOf(ORDER, orders('processing')).known).toMatchObject([{ kind: 'order', number: 'ORD-9', live: true, saved: { state: 'processing' } }]);
    expect(evidenceOf(ORDER, orders('finished')).known).toMatchObject([{ kind: 'order', number: 'ORD-9', live: false }]);
    expect(
      evidenceOf('vendix.customer.bookings_status', {
        upcoming: [{ booking_number: 'RES-2', status: 'confirmed' }],
        past: [{ booking_number: 'RES-1', status: 'confirmed' }],
      }).known.map((record) => record.live),
    ).toEqual([true, false]);
    expect(evidenceOf('vendix.catalog.search_products', { products: [{}] })).toEqual({ created: [], known: [] });
  });

  it('what already existed never proves a new one: the text must give its number', () => {
    const seen = (state: string) => proof([], evidenceOf(ORDER, orders(state)).known);
    const unproven = (text: string, state: string) => unprovenClosings(text, seen(state));
    expect(unproven('¡Listo! Tu pedido quedó creado: 2 hamburguesas.', 'processing')).toEqual(['order']);
    expect(unproven('Tu pedido va en camino.', 'processing')).toEqual(['order']);
    expect(unproven('Tu pedido ORD-9 va en camino.', 'processing')).toEqual([]);
    expect(unproven('Tu pedido ORD-9 quedó confirmado.', 'processing')).toEqual([]);
    expect(unproven('Tu pedido ORD-95 quedó confirmado.', 'processing')).toEqual(['order']);
    // One that ended may be talked about, never given as just created.
    expect(unproven('Tu pedido ORD-9 quedó creado.', 'finished')).toEqual(['order']);
    expect(unproven('Tu pedido ORD-9 ya está listo.', 'finished')).toEqual([]);
  });
});

describe('QUI-1547 · the total the customer reads (review r5 m1)', () => {
  const receipt = { kind: 'order', number: 'ORD-801', total: 42000 };
  it.each([
    ['Tu pedido ORD-801 quedó creado. Total: $24.000', true],
    ['Total a pagar 24 mil', true],
    ['Total: $42.000', false],
    ['Total: 42000', false],
    ['El total es de $42.000,00', false],
    ['Total de 2 productos: $42.000', false],
    ['Total con domicilio: $47.000', true],
    ['Tu pedido ORD-801 quedó creado. Total: $60.000 con domicilio incluido.', true],
    ['Total: $99.000. Entrega en Calle 5 # 10-20.', true],
    ['Total: $42.000. Entrega en Calle 5 # 10-20.', false],
    ['Total: 0.', true],
    ['Total: COP 0.', true],
    ['Total: COP 99000.', true],
    ['Total: COP 42000.', false],
    ['Total del domicilio: $5.000', false],
    ['2 hamburguesas de $21.000. Total $42.000.', false],
    ['¡Gracias por tu compra!', false],
  ])('«%s» → %s', (text, wrong) => expect(wrongTotal(text, receipt)).toBe(wrong));
  it('without a total saved there is nothing to compare', () => {
    expect(wrongTotal('Total: $1.000', { kind: 'booking' })).toBe(false);
    expect(wrongTotal('Total: $1.000', null)).toBe(false);
  });
});

describe('QUI-1547 · fixed texts', () => {
  it('the confirmation says what was saved', () => {
    const text = receiptText({
      kind: 'order',
      number: 'ORD-15',
      total: 42000,
      lines: [{ name: 'Hamburguesa', quantity: 2, notes: 'sin cebolla' }],
      delivery_type: 'home_delivery',
    });
    expect(text).toBe(
      'Tu pedido ORD-15 quedó creado.\n• 2 x Hamburguesa (sin cebolla)\nTotal: $42.000\nEl costo del envío no está incluido.',
    );
  });

  it('one that already existed is not told as a new one', () => {
    expect(receiptText({ kind: 'order', number: 'ORD-15', total: 42000, already_created: true })).toBe(
      'Tu pedido ORD-15 ya estaba creado. Total: $42.000',
    );
  });

  it('a booking that already existed has no total to tell', () => {
    expect(receiptText({ kind: 'booking', number: 'BKG-1', already_created: true })).toBe('Tu reserva BKG-1 ya estaba creada.');
  });

  it('a change to what was already created goes to a person (review r3 M1)', () => {
    const record = (kind: ClosingKind) => [{ kind, number: 'X-1', text: 'X-1', created_at: new Date(0) }];
    const change = 'no crees otro: pasa el chat a una persona';
    expect(closingInstructions('order').join(' ')).toContain(change);
    expect(closingInstructions('quotation').join(' ')).toContain(change);
    expect(closingInstructions('booking').join(' ')).not.toContain(change);
    // Review r6 (M2): a booking is moved, never made again.
    const move = 'cambia el día, la hora o el servicio, o la cancela, no crees otra';
    expect(closingInstructions('booking').join(' ')).toContain(move);
    expect(recordsInstructions(record('booking')).join(' ')).toContain(move);
    expect(recordsInstructions(record('order')).join(' ')).toContain(change);
    expect(recordsInstructions(record('booking')).join(' ')).not.toContain(change);
  });

  it('the note of the hand-off carries the reason and what the customer gave', () => {
    const note = failedClosingSummary(
      'order',
      { items: [{ product_id: 7, quantity: 2 }, { product_id: 8, quantity: 1 }], contact_name: 'Ana', delivery_type: 'home_delivery', delivery_address: 'Calle 1' },
      'sin existencias.',
      new Map([[7, 'Hamburguesa']]),
    );
    expect(note).toContain('La IA no pudo crear el pedido: sin existencias.');
    expect(note).toContain('• 2 x Hamburguesa');
    expect(note).toContain('• 1 x Producto #8');
    expect(note).toContain('Nombre: Ana\nEntrega: Domicilio\nDirección: Calle 1');
  });

  it('without a way chosen only the truth rule is added; «pasar a una persona» creates nothing', () => {
    expect(closingInstructions(undefined)).toHaveLength(1);
    expect(closingInstructions('handoff').join(' ')).toContain('tú no creas pedidos');
    expect(closingInstructions('order').join(' ')).toContain('crea el pedido con la herramienta');
  });

  it('r20 · falseClaimNote quotes the exact sentence that was stopped', () => {
    const withQuote = falseClaimNote(['order'], true, true, 'Van tus hamburguesas para allá.');
    expect(withQuote).toContain('La frase que lo frenó es: «Van tus hamburguesas para allá.». Cámbiala o quítala.');
    const withoutQuote = falseClaimNote(['order'], true, true);
    expect(withoutQuote).not.toContain('La frase que lo frenó es:');
  });
});
