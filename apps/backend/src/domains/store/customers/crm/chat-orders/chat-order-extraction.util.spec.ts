import {
  buildExtractionInput,
  ChatOrderSource,
  readExtraction,
} from './chat-order-extraction.util';

const at = new Date('2026-12-23T15:00:00Z');
const sources = (...texts: string[]): ChatOrderSource[] =>
  texts.map((text, index) => ({ message_id: index + 1, text, created_at: at }));

describe('QUI-1312 · lectura de los mensajes', () => {
  const texts = sources(
    'Dos hamburguesas sin cebolla y una coca',
    'a la calle 10 #5-20',
    'pago con Nequi',
  );

  it('conserva lo que el cliente escribió, con su frase y su mensaje', () => {
    const result = readExtraction(
      {
        lines: [
          { phrase: 'Dos hamburguesas sin cebolla', message_id: 1, product: 'hamburguesa', quantity: 2, note: 'sin cebolla' },
          { phrase: 'una coca', message_id: 99, product: 'coca', quantity: 1 },
        ],
        delivery: { type: 'delivery', address: 'calle 10 #5-20', city: null, phrase: 'a la calle 10 #5-20' },
        payments: [{ method: 'Nequi', amount: null, phrase: 'pago con Nequi' }],
      },
      texts,
    );
    expect(result.lines).toEqual([
      expect.objectContaining({ product: 'hamburguesa', quantity: 2, note: 'sin cebolla', message_id: 1 }),
      expect.objectContaining({ product: 'coca', quantity: 1, message_id: 1, phrase: 'una coca' }),
    ]);
    expect(result.delivery).toEqual({
      type: 'delivery', address: 'calle 10 #5-20', city: null, phrase: 'a la calle 10 #5-20',
    });
    expect(result.payments).toEqual([{ method: 'Nequi', amount: null, phrase: 'pago con Nequi' }]);
  });

  it('descarta lo que la IA inventa', () => {
    const result = readExtraction(
      {
        lines: [{ phrase: 'una pizza', product: 'pizza', quantity: 1 }],
        delivery: { type: 'delivery', address: 'carrera 99 torre norte', city: 'Medellín' },
        payments: [{ method: 'Bancolombia' }],
        customer: { name: 'Juan Pérez', document: '1020304050', phone: '3001234567', email: 'x@y.co' },
      },
      texts,
    );
    expect(result.lines).toEqual([]);
    expect(result.delivery.address).toBeNull();
    expect(result.delivery.type).toBeNull();
    expect(result.payments).toEqual([]);
    expect(result.customer).toEqual({ name: null, document: null, phone: null, email: null, phrase: null });
  });

  it('acepta los datos del cliente aunque cambien los separadores', () => {
    const result = readExtraction(
      { customer: { name: 'Ana Gómez', document: '1.020.304', phone: '300 123 4567', email: 'ANA@x.co' } },
      sources('Soy Ana Gómez cc 1020304 cel 3001234567 ana@x.co'),
    );
    expect(result.customer).toMatchObject({
      name: 'Ana Gómez', document: '1.020.304', phone: '300 123 4567', email: 'ANA@x.co',
    });
  });

  it('nunca falla con una respuesta rara y corrige cantidades imposibles', () => {
    expect(readExtraction(null, texts).lines).toEqual([]);
    expect(readExtraction({ lines: 'x', payments: {}, delivery: [] }, texts).lines).toEqual([]);
    const [zero, half] = readExtraction(
      { lines: [{ product: 'coca', quantity: -3 }, { product: 'cebolla', quantity: 0.5 }] },
      texts,
    ).lines;
    expect(zero.quantity).toBe(1);
    expect(half).toMatchObject({ quantity: 1, note: 'Pidió 0,5' });
  });

  it('los productos que pasan del máximo se dicen con su frase', () => {
    const phrases = Array.from({ length: 43 }, (_, index) => `producto ${index + 1}`);
    const result = readExtraction(
      { lines: phrases.map((phrase) => ({ phrase, product: phrase, quantity: 1 })) },
      sources(phrases.join(', ')),
    );
    expect(result.lines).toHaveLength(40);
    expect(result.omitted_lines).toEqual(['producto 41', 'producto 42', 'producto 43']);
    expect(readExtraction({}, texts).omitted_lines).toEqual([]);
  });

  it('los mensajes viajan como datos, sin nada más de la conversación', () => {
    expect(JSON.parse(buildExtractionInput(texts))).toEqual({
      messages: texts.map(({ message_id, text }) => ({ message_id, text })),
    });
  });
});
