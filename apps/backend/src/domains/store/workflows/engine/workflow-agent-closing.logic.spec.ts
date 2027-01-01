import {
  ClosingKind,
  ClosingProof,
  asksCustomer,
  claimedClosings,
  closingInstructions,
  evidenceOf,
  failedClosingSummary,
  personConfirmsText,
  promisesPerson,
  receiptText,
  unprovenClosings,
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
    personConfirmsText('order'),
  ])('«%s» promises a person', (text) => expect(promisesPerson(text)).toBe(true));

  it.each([
    '¿Quieres que una persona te confirme?',
    'Si prefieres, una persona te ayuda.',
    'Nuestro equipo valida los pagos de lunes a viernes.',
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

describe('QUI-1547 · what proves a closing', () => {
  const ORDER = 'vendix.customer.orders_status';
  const orders = (state: string) => ({ orders: [{ order_number: 'ORD-9', state }] });

  it('a write that went well, or the records a query returned', () => {
    expect(evidenceOf('vendix.order.create', undefined)).toEqual({ created: ['order'], known: [] });
    expect(evidenceOf('vendix.quotation.convert_to_order', undefined).created).toEqual(['quotation', 'order']);
    expect(evidenceOf('vendix.booking.cancel', undefined).created).toEqual([]);
    expect(evidenceOf(ORDER, { orders: [] })).toEqual({ created: [], known: [] });
    expect(evidenceOf(ORDER, orders('processing')).known).toEqual([{ kind: 'order', number: 'ORD-9', live: true }]);
    expect(evidenceOf(ORDER, orders('finished')).known).toEqual([{ kind: 'order', number: 'ORD-9', live: false }]);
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
});
