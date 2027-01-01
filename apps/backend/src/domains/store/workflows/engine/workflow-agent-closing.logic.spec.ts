import {
  ChatRecord,
  claimedClosings,
  closingInstructions,
  evidenceOf,
  failedClosingSummary,
  personConfirmsText,
  provenByRecords,
  receiptText,
  unprovenClosings,
} from './workflow-agent-closing.logic';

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
    personConfirmsText('order'),
    personConfirmsText(null),
  ])('«%s» does not', (text) => {
    expect(unprovenClosings(text, new Set())).toEqual([]);
  });

  it('a bare «¡Confirmado!» counts when nothing was created, and what was created may be said', () => {
    expect(unprovenClosings('¡Confirmado!', new Set())).toEqual(['order']);
    expect(unprovenClosings('¡Confirmado!', new Set(['order']))).toEqual([]);
    expect(unprovenClosings('Tu pedido quedó creado.', new Set(['order']))).toEqual([]);
    expect(unprovenClosings('Tu pedido quedó creado.', new Set(['booking']))).toEqual(['order']);
  });
});

describe('QUI-1547 · what proves a closing', () => {
  it('a write that went well, or a query that returned records', () => {
    expect(evidenceOf('vendix.order.create', undefined)).toEqual(['order']);
    expect(evidenceOf('vendix.customer.orders_status', { orders: [] })).toEqual([]);
    expect(evidenceOf('vendix.customer.orders_status', { orders: [{}] })).toEqual(['order']);
    expect(evidenceOf('vendix.order.find', undefined)).toEqual([]);
    expect(evidenceOf('vendix.catalog.search_products', { products: [{}] })).toEqual([]);
  });

  it('a record of the last hours, or an older one that the text names', () => {
    const now = new Date('2026-12-31T15:00:00Z');
    const record = (hours: number): ChatRecord => ({
      kind: 'order',
      number: 'ORD-9',
      text: '',
      created_at: new Date(now.getTime() - hours * 3_600_000),
    });
    expect(provenByRecords([record(1)], 'Tu pedido quedó creado.', now)).toEqual(['order']);
    expect(provenByRecords([record(48)], 'Tu pedido quedó creado.', now)).toEqual([]);
    expect(provenByRecords([record(48)], 'Tu pedido ORD-9 fue creado.', now)).toEqual(['order']);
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
