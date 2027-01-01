import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
    expect(result.unconfirmed).toEqual(['pizza']);
    expect(result.delivery.address).toBeNull();
    expect(result.delivery.type).toBeNull();
    expect(result.payments).toEqual([]);
    expect(result.customer).toEqual({ name: null, document: null, phone: null, email: null, phrase: null, phone_phrase: null });
  });

  it('la nota y la variante de la línea también salen de los mensajes', () => {
    const read = (line: Record<string, unknown>, ...said: string[]) =>
      readExtraction({ lines: [line] }, sources(...said)).lines[0];
    const burger = { phrase: 'Dos hamburguesas', product: 'hamburguesa' };
    const said = 'Dos hamburguesas sin cebolla y una coca';
    expect(read({ ...burger, note: 'alérgico al maní', variant: 'doble' }, said)).toMatchObject({
      note: null, variant: null,
    });
    expect(read({ ...burger, note: 'sin cebolla, alérgico al maní' }, said).note).toBe('sin cebolla');
    expect(read({ product: 'queso', note: 'bien curado, 1,5 libras' }, 'queso bien curado 1,5 libras').note)
      .toBe('bien curado, 1,5 libras');
    expect(read({ product: 'coca', variant: '1.5' }, 'una coca de litro y medio').variant).toBe('1.5');
    expect(read({ product: 'camisa', variant: 'grande' }, 'dos camisas grandes').variant).toBe('grande');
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

  it.each([
    ['20.000', 20000],
    ['$ 1.250.000', 1250000],
    ['20,000 COP', 20000],
    ['20000.50', 20000.5],
    [20000, 20000],
    ['20 mil', null],
    ['-500', null],
    ['', null],
    [null, null],
  ])('el monto acordado %j se lee como %j', (amount, expected) => {
    const { payments } = readExtraction(
      { payments: [{ method: 'Nequi', amount }] },
      sources(`pago ${amount} con Nequi`),
    );
    expect(payments[0].amount).toBe(expected);
  });

  it.each([
    ['te abono 50 mil por nequi', 50000],
    ['te abono 50mil por nequi', 50000],
    ['nequi 50k', 50000],
    ['abono $50.000 a nequi', 50000],
    ['cincuenta mil por nequi', 50000],
    ['ciento veinticinco mil por nequi', 125000],
    ['treinta y cinco mil por nequi', 35000],
    ['nequi 1 millón 200 mil', 1200000],
    ['30 mil en efectivo y 20 mil nequi', 20000],
    ['nequi 50 mil, 30 mil efectivo', 50000],
  ])('«%s» confirma el monto %d', (said, amount) => {
    const result = readExtraction({ payments: [{ method: 'nequi', amount }] }, sources(said));
    expect(result.payments[0].amount).toBe(amount);
    expect(result.unconfirmed).toEqual([]);
  });

  it('un monto que el cliente no escribió no se acuerda y se dice', () => {
    const read = (amount: unknown) =>
      readExtraction({ payments: [{ method: 'nequi', amount }] }, sources('pago con nequi'));
    expect(read(80000).payments[0].amount).toBeNull();
    expect(read(80000).unconfirmed).toEqual(['nequi por 80.000']);
    expect(read('20 mil').unconfirmed).toEqual(['nequi por 20 mil']);
    expect(read(0).unconfirmed).toEqual([]);
    expect(read(null).unconfirmed).toEqual([]);
  });

  it('lo que la IA escribe distinto al cliente se dice, no desaparece', () => {
    const drinks = readExtraction(
      { lines: [{ phrase: '2 perros', product: 'perro', quantity: 2 }, { phrase: 'una coca', product: 'coca' }] },
      sources('2 perros y una koka'),
    );
    expect(drinks.lines.map(({ product }) => product)).toEqual(['perro']);
    expect(drinks.unconfirmed).toEqual(['coca']);
    const burger = readExtraction(
      { lines: [{ phrase: 'dos amburguezas con kezo', product: 'hamburguesa', additions: ['queso'], variant: 'doble', note: 'bien asada' }] },
      sources('dos amburguezas con kezo'),
    );
    expect(burger.lines[0]).toMatchObject({ additions: [], variant: null, note: null });
    expect(burger.unconfirmed.sort()).toEqual(['hamburguesa: bien asada', 'hamburguesa: doble', 'hamburguesa: queso']);
  });

  it('la instrucción de la IA nombra el abono y es la misma en el seed y la migración', () => {
    const migration = readFileSync(
      join(__dirname, '../../../../../../prisma/migrations/20270428093000_crm_chat_order_ai_app/migration.sql'),
      'utf8',
    );
    const seed = readFileSync(
      join(__dirname, '../../../../../../prisma/seeds/crm-chat-order-ai.application.ts'),
      'utf8',
    );
    const prompt = /\$prompt\$([\s\S]+)\$prompt\$/.exec(migration)![1];
    expect(prompt).toContain('te abono 50 mil');
    expect(seed).toContain(prompt);
    const reservations = readFileSync(
      join(__dirname, '../../../../../../prisma/migrations/20270630100000_crm_chat_order_reservation_prompt/migration.sql'),
      'utf8',
    );
    const added = /\$prompt\$([\s\S]+)\$prompt\$/.exec(reservations)![1];
    expect(added).toContain('llámame al');
    expect(seed).toContain(prompt + added);
  });

  describe('QUI-1516 · reserva', () => {
    const message = 'Quiero una mesa en la terraza para el viernes a las 8:00 p. m. para 4 personas';
    const said = {
      service: 'mesa', date: '2026-12-25', time: '20:00', people: 4, place: 'terraza', note: null, phrase: message,
    };

    it('lee fecha, hora, personas y lugar con su frase', () => {
      const result = readExtraction({ reservation: said }, sources(message));
      expect(result.reservation).toEqual({
        ...said,
        phrases: { service: message, date: message, time: message, people: message, place: message },
      });
      expect(result.unconfirmed).toEqual([]);
    });

    it('cada dato trae la frase de su mensaje, también si otro nombró otro día', () => {
      const result = readExtraction(
        { reservation: { ...said, date: '2027-01-02', people: 6, place: 'mesa 5', phrase: 'Quiero una mesa para el viernes a las 8:00 p. m.' } },
        sources('Quiero una mesa para el viernes a las 8:00 p. m.', 'mejor el 2 de enero', 'seremos 6', 'en la mesa 5'),
      );
      expect(result.unconfirmed).toEqual([]);
      expect(result.reservation).toMatchObject({
        date: '2027-01-02',
        phrases: {
          date: 'mejor el 2 de enero',
          time: 'Quiero una mesa para el viernes a las 8:00 p. m.',
          people: 'seremos 6',
          place: 'en la mesa 5',
        },
      });
    });

    it('«mañana» se cuenta desde el día en que se envió el mensaje', () => {
      const text = 'una mesa para mañana';
      const calendar = { today: '2026-12-24', dayOf: () => '2026-12-23' };
      const on = (date: string) =>
        readExtraction({ reservation: { phrase: text, date } }, sources(text), calendar).reservation?.date;
      expect(on('2026-12-24')).toBe('2026-12-24');
      expect(on('2026-12-25')).toBeNull();
    });

    it('sin las palabras del cliente no hay reserva', () => {
      expect(readExtraction({ reservation: { ...said, phrase: 'reservar un salón' } }, sources(message)).reservation).toBeNull();
      expect(readExtraction({ reservation: null }, sources(message)).reservation).toBeNull();
    });

    it('lo que nadie escribió queda vacío y se dice', () => {
      const result = readExtraction(
        { reservation: { ...said, date: '2026-12-24', time: '21:00', people: 6 } },
        sources(message),
      );
      expect(result.reservation).toMatchObject({ date: null, time: null, people: null, place: 'terraza' });
      expect(result.unconfirmed).toEqual([
        'Reserva: fecha jueves, 24 de diciembre', 'Reserva: hora 9:00 p. m.', 'Reserva: personas 6',
      ]);
    });

    it('pedido y reserva en el mismo mensaje se leen los dos', () => {
      const text = `${message} y dos hamburguesas`;
      const result = readExtraction(
        { lines: [{ phrase: 'dos hamburguesas', product: 'hamburguesa', quantity: 2 }], reservation: said },
        sources(text),
      );
      expect(result.lines).toHaveLength(1);
      expect(result.reservation?.people).toBe(4);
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

describe('QUI-1529 · notas internas como contexto', () => {
  const texts = sources('una de 45', 'y una 1.5');
  const notes = ['es una salchipapa grande', 'es una Coca-Cola'].map((text, index) => ({
    note_id: 11 + index, text, created_at: at,
  }));
  const fries = { phrase: 'una de 45', message_id: 1, product: 'Salchipapa', quantity: 1 };
  const coke = { phrase: 'una 1.5', message_id: 2, product: 'Coca-Cola', quantity: 1, variant: '1.5' };

  it('la nota dice el producto y queda como origen, no como texto del pedido', () => {
    const { lines, unconfirmed } = readExtraction({ lines: [fries, coke] }, texts, undefined, notes);
    expect(lines).toEqual([
      expect.objectContaining({
        phrase: 'una de 45', message_id: 1, product: 'Salchipapa', note: null,
        internal_note: 'es una salchipapa grande',
      }),
      expect.objectContaining({
        phrase: 'una 1.5', message_id: 2, product: 'Coca-Cola', variant: '1.5', said_variant: '1.5',
        internal_note: 'es una Coca-Cola',
      }),
    ]);
    expect(unconfirmed).toEqual([]);
  });

  it('la variante que solo dice la nota sirve para buscar, pero no para escribirla', () => {
    const read = (variant: string) =>
      readExtraction({ lines: [{ ...fries, variant }] }, texts, undefined, notes).lines[0];
    expect(read('grande')).toMatchObject({ variant: 'grande', said_variant: null });
    expect(read('45 grande')).toMatchObject({ variant: '45 grande', said_variant: '45' });
    expect(readExtraction({ lines: [{ ...fries, variant: 'grande' }] }, texts).lines[0].variant).toBeNull();
  });

  it('una nota sola no crea líneas ni se copia en notas o adiciones', () => {
    const result = readExtraction(
      {
        lines: [
          { phrase: 'es una Coca-Cola', message_id: 12, product: 'Coca-Cola', quantity: 1 },
          { ...fries, note: 'salchipapa de 45', additions: ['salchipapa grande'] },
        ],
        order_note: 'salchipapa de 45',
      },
      texts, undefined, notes,
    );
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({ note: null, additions: [] });
    expect(result.order_note).toBeNull();
    expect(result.unconfirmed).toContain('Coca-Cola');
  });

  it('viajan aparte de los mensajes; sin notas la entrada es la misma de siempre', () => {
    const later = new Date(at.getTime() + 60_000);
    const input = JSON.parse(
      buildExtractionInput(
        [texts[0], { ...texts[1], created_at: later }],
        undefined,
        [notes[0], { ...notes[1], created_at: later }],
      ),
    );
    expect(input.messages).toHaveLength(2);
    expect(input.internal_notes).toEqual([
      { note_id: 11, text: 'es una salchipapa grande', after_message_id: 1 },
      { note_id: 12, text: 'es una Coca-Cola', after_message_id: 2 },
    ]);
    expect(buildExtractionInput(texts, undefined, [])).toBe(buildExtractionInput(texts));
    expect(buildExtractionInput(texts)).not.toContain('internal_notes');
  });
});
