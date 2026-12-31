import { Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import {
  VexiSpeechSegmenter,
  firstSentenceEnd,
  lastClauseEnd,
  hasWordCharacter,
} from './vexi-speech.segmenter';
import {
  isTransientSpeechError,
  localizeNumbersForSpeech,
  stripMarkdownForSpeech,
  VexiSpeechService,
} from './vexi-speech.service';
import { VexiSpeechCache } from './vexi-speech.cache';
import { isSynthesisLoss, type VexiAudioFrame } from './vexi-speech.pipeline';
import {
  MAX_SEGMENT_LENGTH,
  SEGMENT_TARGETS,
  VOICE_FILLERS,
} from './vexi-speech.constants';

describe('firstSentenceEnd', () => {
  it('requires whitespace or end-of-string after the terminator', () => {
    // The whole reason the guard exists: a business assistant emits amounts
    // constantly, and without it every decimal reads as two numbers.
    expect(firstSentenceEnd('El total es 3.14 y ya')).toBeNull();
    expect(firstSentenceEnd('Vendiste 1.500 unidades hoy')).toBeNull();
  });

  it('finds a real sentence end', () => {
    expect(firstSentenceEnd('Hola. Chau')).toBe(5);
    expect(firstSentenceEnd('¿Cuántas ventas? Muchas')).toBe(16);
    expect(firstSentenceEnd('Listo!')).toBe(6);
  });

  it('closes the sentence after an amount when a real period follows', () => {
    // The decimal is skipped, the terminator after "unidades" is taken.
    expect(firstSentenceEnd('Vendiste 1.500 unidades. Nada más')).toBe(24);
  });

  it('does not treat a common abbreviation as a sentence end', () => {
    expect(firstSentenceEnd('Habló el Sr. Pérez ayer.')).toBe(24);
    expect(firstSentenceEnd('Ver ref. 1234 arriba.')).toBe(21);
  });

  it('does not treat a single-letter initial as a sentence end', () => {
    expect(firstSentenceEnd('Vino J. Pérez hoy.')).toBe(18);
  });

  it('treats an ellipsis as a real pause, not an abbreviation', () => {
    // A run of dots is never an abbreviation, so the check must only apply to a
    // lone period. The index lands past the whole run, not past the first dot.
    expect(firstSentenceEnd('A ver... dejame')).toBe(8);
  });
});

describe('lastClauseEnd', () => {
  it('returns the index past the last clause boundary', () => {
    expect(lastClauseEnd('uno, dos, tres')).toBe(9);
    expect(lastClauseEnd('sin comas aquí')).toBeNull();
  });

  it('ignores a colon glued to the next character', () => {
    // Same whitespace guard: "12:30" is a time, not a clause boundary.
    expect(lastClauseEnd('a las 12:30')).toBeNull();
  });
});

describe('VexiSpeechSegmenter', () => {
  it('emits the first sentence as soon as it closes', () => {
    const segmenter = new VexiSpeechSegmenter();

    const segments = segmenter.push('Tenés 47 ventas hoy. ');

    expect(segments).toEqual(['Tenés 47 ventas hoy.']);
    // The point of the first target: sound starts on a short cut, not on a
    // paragraph.
    expect(segments[0].length).toBeLessThanOrEqual(
      SEGMENT_TARGETS[0] * 1.4,
    );
  });

  it('holds text back mid-stream until a boundary is worth taking', () => {
    const segmenter = new VexiSpeechSegmenter();

    // Under the first target with nothing closed: waiting is correct.
    expect(segmenter.push('Tenés 47')).toEqual([]);
    expect(segmenter.pending()).toBe('Tenés 47');
  });

  it('emits the remainder on flush even without closing punctuation', () => {
    const segmenter = new VexiSpeechSegmenter();
    segmenter.push('y ya está');

    expect(segmenter.flush()).toEqual(['y ya está']);
    expect(segmenter.pending()).toBe('');
  });

  it('grows the budget so later segments sound like sentences', () => {
    const segmenter = new VexiSpeechSegmenter();

    // No sentence terminators at all, so every cut is a budgeted one and the
    // growth is visible directly.
    const segments = segmenter.push('palabra, '.repeat(200));

    expect(segments.length).toBeGreaterThanOrEqual(4);
    const lengths = segments.slice(0, 4).map((s) => s.length);

    expect(lengths[0]).toBeLessThanOrEqual(SEGMENT_TARGETS[0]);
    expect(lengths[1]).toBeLessThanOrEqual(SEGMENT_TARGETS[1]);
    expect(lengths[2]).toBeLessThanOrEqual(SEGMENT_TARGETS[2]);
    expect(lengths[3]).toBeLessThanOrEqual(SEGMENT_TARGETS[3]);

    // Strictly increasing is the property that matters: the first is cheap to
    // start, the rest are long enough not to sound clipped.
    expect(lengths[1]).toBeGreaterThan(lengths[0]);
    expect(lengths[2]).toBeGreaterThan(lengths[1]);
    expect(lengths[3]).toBeGreaterThan(lengths[2]);
  });

  it('cuts a runaway sentence instead of waiting for a period', () => {
    const segmenter = new VexiSpeechSegmenter();

    // ~500 characters with commas and no terminator. Waiting for the period
    // would hold the audio hostage for the whole answer.
    const source = 'primero mucho texto, segundo mucho texto, '.repeat(12);
    const segments = [...segmenter.push(source), ...segmenter.flush()];

    expect(segments.length).toBeGreaterThan(1);
    // Sound starts on a fraction of the answer, not on all of it.
    expect(segments[0].length).toBeLessThanOrEqual(SEGMENT_TARGETS[0]);

    // The invariant that matters is that no cut lands inside a word: rejoining
    // reproduces the source exactly. A mid-word cut would turn "texto" into
    // "text" + "o" and the join would read "text o".
    expect(segments.join(' ').replace(/\s+/g, ' ').trim()).toBe(
      source.replace(/\s+/g, ' ').trim(),
    );
  });

  it('never splits an amount across segments', () => {
    const segmenter = new VexiSpeechSegmenter();

    const segments = [
      ...segmenter.push(
        'relleno de texto para pasar el presupuesto inicial y forzar un corte ' +
          'presupuestado antes de llegar al monto 1.500 pesos exactos',
      ),
      ...segmenter.flush(),
    ];

    const joined = segments.join(' ');
    expect(joined).toContain('1.500');
    // A cut inside the decimal would leave a segment ending in "1." and the
    // next starting with "500", which the synthesizer reads as two numbers.
    expect(segments.some((s) => /\d\.$/.test(s))).toBe(false);
    expect(segments.some((s) => /^\d{3}\b/.test(s))).toBe(false);
  });

  describe('QUI-1541 · never cuts inside a word, a figure or a name', () => {
    /** Every way the stream may deliver the text: whole, and in pieces. */
    const cuts = (text: string): string[][] =>
      [text.length, 1, 2, 3, 5, 7].map((size) => {
        const segmenter = new VexiSpeechSegmenter();
        const out: string[] = [];
        for (let i = 0; i < text.length; i += size)
          out.push(...segmenter.push(text.slice(i, i + size)));
        return [...out, ...segmenter.flush()];
      });

    it.each([
      ['1.500.000', 'Hoy vendiste en total $ 1.500.000 en la tienda principal'],
      ['$ 1.500.000', 'Llevas ventas del día por casi $ 1.500.000 en caja'],
      ['1,5 millones', 'Las ventas de este mes llegaron a 1,5 millones de pesos'],
      ['treinta y cinco', 'En la bodega principal quedan treinta y cinco cajas'],
      ['10 por ciento', 'El descuento que aplicaste fue de 10 por ciento sobre todo'],
      ['Ana María Restrepo', 'La clienta que más compró es Ana María Restrepo este mes'],
      ['María de la Cruz', 'La factura pendiente quedó para María de la Cruz hoy'],
      ['Cra. 45', 'El pedido se entrega mañana en la Cra. 45 con la calle diez'],
      [
        'www.vendix.online/pedidos/seguimiento/1234567890',
        'Mira www.vendix.online/pedidos/seguimiento/1234567890 ahora',
      ],
    ])('keeps «%s» together', (unit, text) => {
      for (const segments of cuts(text)) {
        expect(segments.filter((segment) => segment.includes(unit))).toHaveLength(1);
        expect(segments.join(' ')).toBe(text);
      }
    });

    it('prefers the pause before a connector', () => {
      const [first] = new VexiSpeechSegmenter().push(
        'Vendiste mucho café esta semana porque hubo feria en el centro',
      );
      expect(first).toBe('Vendiste mucho café esta semana');
    });
  });

  it.each([
    'dos millones quinientos mil pesos',
    'ciento veinticinco mil pesos',
    'cuarenta y cinco mil pesos',
    '2 millones 500 mil pesos',
    'dos millones y medio',
    '15 de enero de 2027',
    'Ferretería y Pinturas',
    'Pérez y Asociados',
    '12 millones de pesos',
    'un millón de pesos',
    'medio millón de pesos',
    '3 y media',
    'Cl. 45 # 12-30',
    'Nro. 4589',
    'Of. 301',
    'Pérez y Cía. Ltda.',
    'EE. UU.',
    'factura Nro. 4589',
    'Dg. 22 # 8-15',
    'Pérez S.A.S.',
    'tres y media',
    '3.5',
    '1.500',
    'mitienda.vendix.com',
    'ferreteria.com',
    'ventas-diciembre.xlsx',
    'Node.js',
    'ventas@mitienda.com',
    'mitienda.com/pedidos?estado=1',
  ])('never splits «%s», wherever the budget ends', (unit) => {
    for (let pad = 0; pad < 60; pad++) {
      const words = 'la nota dice eso mismo '.repeat(4).slice(0, pad).trim();
      const text = `${words} ${unit} segun lo que quedó registrado en la tienda esta semana`.trim();
      for (const chunks of [[text], text.match(/.{1,4}/gsu)!]) {
        const segmenter = new VexiSpeechSegmenter();
        const segments = [
          ...chunks.flatMap((chunk) => segmenter.push(chunk)),
          ...segmenter.flush(),
        ];
        expect(segments.join(' ')).toBe(text);
        expect(segments.some((segment) => segment.includes(unit))).toBe(true);
      }
    }
  });

  it.each(['mitienda.vendix.com', 'ventas-diciembre.xlsx', 'Node.js', '3.5'])(
    'still closes the sentence that ends in «%s»',
    (unit) => {
      const segmenter = new VexiSpeechSegmenter();
      // «3.5.» ends in a lone digit, which is read like a list number.
      const text = unit === '3.5' ? 'Subió a 3.5 hoy.' : `Mira ${unit}.`;
      expect(segmenter.push(text)).toEqual([]);
      expect(segmenter.push(' ')).toEqual([text]);
    },
  );

  it.each(['.', '?', '!', '...', '…', '?!'])(
    'waits for the character after «%s», or for the end of the answer',
    (end) => {
      const live = new VexiSpeechSegmenter();
      expect(live.push(`Bueno${end}`)).toEqual([]);
      expect(live.push(' Ya')).toEqual([`Bueno${end}`]);

      const last = new VexiSpeechSegmenter();
      expect(last.push(`Bueno${end}`)).toEqual([]);
      expect(last.flush()).toEqual([`Bueno${end}`]);
    },
  );

  it('reads «Bueno...» whole, wherever it falls', () => {
    for (let pad = 0; pad < 60; pad++) {
      const words = 'la nota dice eso mismo '.repeat(4).slice(0, pad).trim();
      const text = `${words} Bueno... sigamos con las ventas de hoy`.trim();
      const segmenter = new VexiSpeechSegmenter();
      const segments = [...segmenter.push(text), ...segmenter.flush()];
      expect(segments.join(' ')).toBe(text);
      expect(segments.some((s) => s.includes('Bueno...'))).toBe(true);
    }
  });

  it('a long text without a single pause is cut in linear time, at its spaces', () => {
    const text = 'CAMISETA POLO NEGRA TALLA M '.repeat(430).slice(0, 12_000).trim();
    const segmenter = new VexiSpeechSegmenter();
    // Looking again at everything pending with each letter took about 20 s.
    // Counted instead of timed: the clock of a loaded machine proves nothing.
    const looks = jest.spyOn(segmenter as never, 'canPauseAt');
    const segments = [...segmenter.push(text), ...segmenter.flush()];

    expect(looks.mock.calls.length).toBeLessThan(text.length * 45);
    expect(segments.join(' ')).toBe(text);
    for (const segment of segments)
      expect(segment.length).toBeLessThanOrEqual(MAX_SEGMENT_LENGTH);
  });

  it('a text without spaces is still bounded', () => {
    const segmenter = new VexiSpeechSegmenter();
    const segments = [...segmenter.push('A'.repeat(1_500)), ...segmenter.flush()];
    expect(segments.map((s) => s.length)).toEqual([600, 600, 300]);
  });

  it('consumes punctuation-only text instead of speaking it', () => {
    const segmenter = new VexiSpeechSegmenter();
    segmenter.push('— — —');

    // Handing "—" to a synthesizer either errors or emits a noise.
    expect(segmenter.flush()).toEqual([]);
  });

  it('keeps markers in the emitted text so captions stay formatted', () => {
    const segmenter = new VexiSpeechSegmenter();

    const segments = segmenter.push('El **total** es 1.500 pesos. ');

    // The segmenter never cleans: the turn strips markdown over the whole
    // answer before cutting (SpeechMarkdownFilter), on the audio branch only.
    expect(segments[0]).toBe('El **total** es 1.500 pesos.');
  });
});

describe('hasWordCharacter', () => {
  it('accepts accented letters and digits, rejects punctuation', () => {
    expect(hasWordCharacter('ñ')).toBe(true);
    expect(hasWordCharacter('7')).toBe(true);
    expect(hasWordCharacter('¿—…!')).toBe(false);
  });
});

describe('stripMarkdownForSpeech', () => {
  it('removes emphasis markers without touching amounts', () => {
    expect(stripMarkdownForSpeech('El **total** es 1.500')).toBe(
      'El total es 1.500',
    );
  });

  it('keeps a link label and drops its target', () => {
    expect(
      stripMarkdownForSpeech('Mirá [el reporte](https://vendix.com/r/1) ahí'),
    ).toBe('Mirá el reporte ahí');
  });

  it('removes list markers but never a decimal', () => {
    expect(stripMarkdownForSpeech('- Coca\n- Pepsi')).toBe('Coca Pepsi');
    expect(stripMarkdownForSpeech('1. Primero\n2. Segundo')).toBe(
      'Primero Segundo',
    );
    // The trailing-space requirement is what separates the two cases.
    expect(stripMarkdownForSpeech('1.500 pesos')).toBe('1.500 pesos');
  });

  it('flattens a table into readable prose', () => {
    expect(
      stripMarkdownForSpeech('| Producto | Stock |\n|---|---|\n| Coca | 12 |'),
    ).toBe('Producto Stock Coca 12');
  });

  it('drops fenced code entirely', () => {
    expect(
      stripMarkdownForSpeech('Mirá esto:\n```sql\nSELECT 1;\n```\nlisto'),
    ).toBe('Mirá esto: listo');
  });

  it('removes heading and quote markers', () => {
    expect(stripMarkdownForSpeech('## Resumen\n> nota')).toBe('Resumen nota');
  });
});

describe('localizeNumbersForSpeech', () => {
  it('moves the currency word after the amount, the way it is spoken', () => {
    expect(localizeNumbersForSpeech('Vendiste $1.500.000 hoy', 'COP')).toBe(
      'Vendiste 1.500.000 pesos hoy',
    );
    expect(localizeNumbersForSpeech('El total es COP 45.000', 'COP')).toBe(
      'El total es 45.000 pesos',
    );
    expect(localizeNumbersForSpeech('Costó 45.000 COP', 'COP')).toBe(
      'Costó 45.000 pesos',
    );
  });

  it('speaks the currency of the store, not of the symbol', () => {
    // "$" is not a currency. The same character is pesos in Bogotá and dollars
    // in Miami, and only the store knows which.
    expect(localizeNumbersForSpeech('Son $20', 'USD')).toBe('Son 20 dólares');
    expect(localizeNumbersForSpeech('Son $20', 'PEN')).toBe('Son 20 soles');
  });

  it('spells an unmapped code instead of guessing pesos', () => {
    // Wrong but honest. Guessing a currency name is how a report ends up
    // claiming an amount in a unit it was never denominated in.
    expect(localizeNumbersForSpeech('Son XOF 500', 'XOF')).toBe('Son 500 XOF');
  });

  it('groups a long integer so it reads as a quantity', () => {
    // Ungrouped, a synthesizer reads this as a digit stream: "uno cinco cero
    // cero cero cero cero".
    expect(localizeNumbersForSpeech('Tenés 1500000 en caja', 'COP')).toBe(
      'Tenés 1.500.000 en caja',
    );
    expect(localizeNumbersForSpeech('Son 45000 unidades', 'COP')).toBe(
      'Son 45.000 unidades',
    );
  });

  it('leaves short numbers and already-grouped ones alone', () => {
    expect(localizeNumbersForSpeech('Quedan 47 ventas', 'COP')).toBe(
      'Quedan 47 ventas',
    );
    expect(localizeNumbersForSpeech('Son 999 unidades', 'COP')).toBe(
      'Son 999 unidades',
    );
    expect(localizeNumbersForSpeech('Ya son 1.500.000', 'COP')).toBe(
      'Ya son 1.500.000',
    );
  });

  it('never regroups something that carries a decimal', () => {
    // Grouping the integer part of "1500.50" would produce "1.500.50", which is
    // not a number in any locale — it is worse than leaving it untouched.
    expect(localizeNumbersForSpeech('El promedio es 1500.50', 'COP')).toBe(
      'El promedio es 1500.50',
    );
    expect(localizeNumbersForSpeech('El factor es 3.14', 'COP')).toBe(
      'El factor es 3.14',
    );
    expect(localizeNumbersForSpeech('Son 1500,75 unidades', 'COP')).toBe(
      'Son 1500,75 unidades',
    );
  });

  it('never touches an identifier that happens to contain digits', () => {
    // The guard that matters most in practice. Vexi names SKUs, NITs, order
    // numbers and phone numbers constantly, and none of them is a quantity.
    expect(localizeNumbersForSpeech('El SKU es QA-1234567', 'COP')).toBe(
      'El SKU es QA-1234567',
    );
    expect(localizeNumbersForSpeech('NIT 900123456-7', 'COP')).toBe(
      'NIT 900123456-7',
    );
    expect(localizeNumbersForSpeech('La orden ORD2024001 llegó', 'COP')).toBe(
      'La orden ORD2024001 llegó',
    );
  });

  it('says percent as a word', () => {
    expect(localizeNumbersForSpeech('Subió 12%', 'COP')).toBe(
      'Subió 12 por ciento',
    );
  });

  it('defaults to the CO currency when the store resolved none', () => {
    expect(localizeNumbersForSpeech('Son $500')).toBe('Son 500 pesos');
  });
});

describe('VexiSpeechCache', () => {
  let cache: VexiSpeechCache;
  const params = {
    model: 'gpt-4o-mini-tts',
    voice: 'shimmer',
    format: 'mp3',
    speed: 1,
    // Obligatorio desde que el volumen entro a la clave de cache: un params
    // sin vol produce una clave distinta a la que warmFillers pinneo.
    vol: 1,
  };
  const audio = { audioBase64: 'AAAA', contentType: 'audio/mpeg' };

  beforeEach(() => {
    cache = new VexiSpeechCache();
  });

  it('keys on everything that changes the audio', () => {
    const base = cache.key('Listo', params);

    expect(cache.key('Listo', params)).toBe(base);
    expect(cache.key('Listo', { ...params, voice: 'coral' })).not.toBe(base);
    expect(cache.key('Listo', { ...params, speed: 1.2 })).not.toBe(base);
    expect(cache.key('Hecho', params)).not.toBe(base);
  });

  it('serves a repeated phrase from cache', () => {
    const key = cache.key('Listo', params);
    cache.set(key, audio);

    expect(cache.get(key)).toEqual(audio);
  });

  it('evicts the least recently used entry past the count cap', () => {
    const first = cache.key('phrase-0', params);
    for (let i = 0; i < 205; i++) {
      cache.set(cache.key(`phrase-${i}`, params), audio);
    }

    expect(cache.stats().entries).toBeLessThanOrEqual(200);
    expect(cache.get(first)).toBeNull();
  });

  it('refreshes an entry on read so a hot phrase is not evicted', () => {
    const hot = cache.key('hot', params);
    cache.set(hot, audio);

    for (let i = 0; i < 199; i++) {
      cache.set(cache.key(`cold-${i}`, params), audio);
      // Touching it keeps it at the recent end of the order.
      cache.get(hot);
    }
    cache.set(cache.key('one-more', params), audio);

    expect(cache.get(hot)).toEqual(audio);
  });

  it('never evicts a pinned filler under LRU pressure', () => {
    const filler = cache.key(VOICE_FILLERS[0], params);
    cache.pin(filler, audio);

    for (let i = 0; i < 250; i++) {
      cache.set(cache.key(`noise-${i}`, params), audio);
    }

    // Its entire value is being instant; an evicted filler would pay a full
    // round-trip at the exact moment the design promised zero.
    expect(cache.get(filler)).toEqual(audio);
    expect(cache.hasPinned(filler)).toBe(true);
  });
});

describe('VexiSpeechService', () => {
  let service: VexiSpeechService;
  let cache: VexiSpeechCache;
  let aiEngine: { runSpeech: jest.Mock };
  let prisma: { ai_engine_applications: { findUnique: jest.Mock } };
  let settings: { getStoreCurrency: jest.Mock };

  const params = {
    model: 'gpt-4o-mini-tts',
    voice: 'shimmer',
    format: 'mp3',
    speed: 1,
    // Obligatorio desde que el volumen entro a la clave de cache: un params
    // sin vol produce una clave distinta a la que warmFillers pinneo.
    vol: 1,
  };

  beforeEach(() => {
    cache = new VexiSpeechCache();
    aiEngine = {
      runSpeech: jest.fn().mockResolvedValue({
        success: true,
        audioBase64: 'AAAA',
        contentType: 'audio/mpeg',
      }),
    };
    prisma = { ai_engine_applications: { findUnique: jest.fn() } };
    settings = { getStoreCurrency: jest.fn().mockResolvedValue('COP') };

    service = new VexiSpeechService(
      prisma as any,
      aiEngine as any,
      cache,
      settings as any,
    );
    // Retries wait real milliseconds in production; specs record them instead.
    jest.spyOn(service as any, 'wait').mockResolvedValue(undefined);
  });

  describe('voice and the AI balance (QUI-1477)', () => {
    it('without balance it stops at once instead of retrying', async () => {
      aiEngine.runSpeech.mockRejectedValue(
        new VendixHttpException(ErrorCodes.AI_POOL_001),
      );
      expect(isSynthesisLoss(await service.synthesize('Hola', params))).toBe(true);
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(1);
    });

    it('the shared fillers are not charged to the store', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      await service.warmFillers();
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(VOICE_FILLERS.length);
      for (const call of aiEngine.runSpeech.mock.calls)
        expect(call[3]).toEqual({ platformAudio: true });
    });
  });

  describe('resolveParams', () => {
    it('reads the voice an operator configured', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        metadata: {
          speech: { voice: 'coral', response_format: 'wav', speed: 1.1 },
        },
        config: { model_id: 'gpt-4o-mini-tts' },
      });

      await expect(service.resolveParams()).resolves.toEqual({
        model: 'gpt-4o-mini-tts',
        voice: 'coral',
        format: 'wav',
        speed: 1.1,
        // Sin vol en la metadata, así que cae al default del proveedor. El
        // respaldo NO sube el volumen a propósito: un respaldo que lo subiera
        // escondería que la configuración real no se pudo leer.
        vol: 1,
      });
    });

    it('reads the volume an operator configured', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        metadata: {
          speech: { voice: 'coral', response_format: 'wav', speed: 1, vol: 1.5 },
        },
        config: { model_id: 'gpt-4o-mini-tts' },
      });

      // El volumen entra a la clave de caché, así que leerlo mal no da audio
      // silencioso: da el audio VIEJO, y el ajuste parece no hacer nada.
      await expect(service.resolveParams()).resolves.toMatchObject({ vol: 1.5 });
    });

    it('falls back to the seeded defaults when the row is missing', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(null);

      // Must match the seed exactly: a key built from `undefined` would miss
      // every entry the warm pass created.
      await expect(service.resolveParams()).resolves.toEqual(params);
    });

    it('ignores a blank or non-positive override', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        metadata: { speech: { voice: '   ', response_format: '', speed: 0 } },
        config: null,
      });

      // Zero speed is not "unset", it is invalid — and `Number('')` is 0, so a
      // truthiness check here would silently accept a cleared field as a value.
      await expect(service.resolveParams()).resolves.toEqual(params);
    });

    it('survives a lookup failure without killing the turn', async () => {
      prisma.ai_engine_applications.findUnique.mockRejectedValueOnce(
        new Error('db down'),
      );

      await expect(service.resolveParams()).resolves.toEqual(params);
    });
  });

  describe('resolveParams with a catalog voice (F8 T49)', () => {
    const app = {
      metadata: {
        speech: {
          voice: 'base-voice',
          response_format: 'mp3',
          speed: 1.1,
          vol: 1.5,
          agent_voices: { vex: { voice: 'legacy-vex-voice' } },
        },
      },
      config: { model_id: 'app-model' },
    };
    const profileOf = (over: Record<string, unknown> = {}) => ({
      voice_profile: {
        voice_id: 'Kore',
        speed: null,
        vol: null,
        is_active: true,
        config: { id: 42, model_id: 'gemini-tts', is_active: true },
        ...over,
      },
    });
    let agents: { findUnique: jest.Mock };

    beforeEach(() => {
      agents = { findUnique: jest.fn() };
      (prisma as any).ai_agents = agents;
      prisma.ai_engine_applications.findUnique.mockResolvedValue(app);
    });

    it('reads with the profile assigned to the agent, over metadata.speech', async () => {
      agents.findUnique.mockResolvedValue(profileOf());

      await expect(service.resolveParams('vex')).resolves.toEqual({
        model: 'gemini-tts',
        voice: 'Kore',
        format: 'mp3',
        speed: 1.1,
        vol: 1.5,
        configId: 42,
      });
      expect(agents.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { key: 'vex' } }),
      );
    });

    it('lets the profile carry its own speed and volume', async () => {
      agents.findUnique.mockResolvedValue(profileOf({ speed: '0.9', vol: 2 }));

      await expect(service.resolveParams('vex')).resolves.toMatchObject({
        speed: 0.9,
        vol: 2,
      });
    });

    it('assigning a voice to Vex leaves Vexi on its own voice', async () => {
      agents.findUnique.mockImplementation(({ where }: any) =>
        where.key === 'vex' ? profileOf() : { voice_profile: null },
      );

      const vex = await service.resolveParams('vex');
      const vexi = await service.resolveParams('vexi');

      expect(vex).toMatchObject({ voice: 'Kore', configId: 42 });
      expect(vexi).toEqual({
        model: 'app-model',
        voice: 'base-voice',
        format: 'mp3',
        speed: 1.1,
        vol: 1.5,
      });
    });

    it('falls back to metadata.speech when the agent has no profile', async () => {
      agents.findUnique.mockResolvedValue({ voice_profile: null });

      const out = await service.resolveParams('vex');

      expect(out.voice).toBe('legacy-vex-voice');
      expect(out.configId).toBeUndefined();
    });

    it.each([
      ['the profile is inactive', profileOf({ is_active: false })],
      [
        'its provider is inactive',
        profileOf({ config: { id: 42, model_id: 'm', is_active: false } }),
      ],
    ])('falls back when %s', async (_name, row) => {
      agents.findUnique.mockResolvedValue(row);

      const out = await service.resolveParams('vex');

      expect(out.voice).toBe('legacy-vex-voice');
      expect(out.configId).toBeUndefined();
    });

    it('falls back when the profile lookup fails', async () => {
      agents.findUnique.mockRejectedValue(new Error('db down'));

      await expect(service.resolveParams('vex')).resolves.toMatchObject({
        voice: 'legacy-vex-voice',
      });
    });

    it('does not look for a profile without an agent', async () => {
      await service.resolveParams();

      expect(agents.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('synthesize', () => {
    it('synthesizes a catalog voice on its own provider and model', async () => {
      await service.synthesize('Hola.', {
        ...params,
        model: 'gemini-tts',
        voice: 'Kore',
        configId: 42,
      });

      expect(aiEngine.runSpeech).toHaveBeenCalledWith(
        'vexi_voice_tts',
        { text: 'Hola.' },
        expect.objectContaining({ voice: 'Kore', model: 'gemini-tts' }),
        { configId: 42 },
      );
    });

    it('keeps the fallback call unchanged: no model, no provider override', async () => {
      await service.synthesize('Hola.', params);

      const call = aiEngine.runSpeech.mock.calls[0];
      expect(call).toHaveLength(3);
      expect(call[2]).not.toHaveProperty('model');
    });

    it('never serves one provider\'s cached audio for another', async () => {
      await service.synthesize('Listo.', { ...params, configId: 42 });
      await service.synthesize('Listo.', { ...params, configId: 43 });
      await service.synthesize('Listo.', params);

      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(3);
    });

    it('sends stripped prose while the caller keeps the markers', async () => {
      await service.synthesize('El **total** es 1.500 pesos.', params);

      expect(aiEngine.runSpeech).toHaveBeenCalledWith(
        'vexi_voice_tts',
        { text: 'El total es 1.500 pesos.' },
        expect.objectContaining({ voice: 'shimmer', responseFormat: 'mp3' }),
      );
    });

    it('serves the second identical segment from cache', async () => {
      await service.synthesize('Listo.', params);
      await service.synthesize('Listo.', params);

      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(1);
    });

    it('skips a segment that cleans down to nothing', async () => {
      await expect(service.synthesize('**', params)).resolves.toBeNull();
      expect(aiEngine.runSpeech).not.toHaveBeenCalled();
    });

    it('reports a lost segment, with its reason, instead of throwing when the provider fails', async () => {
      aiEngine.runSpeech.mockResolvedValueOnce({
        success: false,
        error: 'AI_PROVIDER_002',
      });

      // A failed synthesis is a worse voice experience; a thrown error would
      // take the captions down with it. Not transient: no retry.
      await expect(service.synthesize('Hola.', params)).resolves.toEqual({
        lost: true,
        reason: 'AI_PROVIDER_002',
      });
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(1);
    });

    it('does not cache a failed synthesis', async () => {
      aiEngine.runSpeech.mockResolvedValueOnce({ success: false, error: 'x' });

      await service.synthesize('Hola.', params);
      await service.synthesize('Hola.', params);

      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(2);
    });

    it('T14: marca el audio generado con sus segundos y el acierto de caché como gratis', async () => {
      const text = 'Tenés cuarenta y siete ventas hoy.';
      const first = await service.synthesize(text, params);
      const second = await service.synthesize(text, params);

      // 'AAAA' no es un MP3 legible: cae al estimado por texto (15 car/s).
      expect(first).toEqual(
        expect.objectContaining({ generated: true, audioBase64: 'AAAA' }),
      );
      if (!first || isSynthesisLoss(first)) throw new Error('expected audio');
      expect(first.seconds).toBeCloseTo(text.length / 15, 5);
      expect(second).toEqual(
        expect.objectContaining({ generated: false, seconds: 0 }),
      );
    });
  });

  describe('transient provider failures', () => {
    // OpenRouter's 429 body for Gemini TTS: the message never says "429".
    const RATE_LIMITED = {
      success: false,
      error: 'Provider returned error',
      statusCode: 429,
    };

    it('classifies by HTTP status when there is one, by message otherwise', () => {
      expect(isTransientSpeechError('Provider returned error', 429)).toBe(true);
      expect(isTransientSpeechError('Bad gateway', 502)).toBe(true);
      expect(isTransientSpeechError('Request timeout', 408)).toBe(true);
      expect(isTransientSpeechError('Invalid voice', 400)).toBe(false);
      expect(isTransientSpeechError('Unauthorized', 401)).toBe(false);
      expect(isTransientSpeechError('fetch failed')).toBe(true);
      expect(isTransientSpeechError('ETIMEDOUT')).toBe(true);
      expect(isTransientSpeechError('Speech model returned no audio')).toBe(true);
      expect(isTransientSpeechError('Invalid voice id')).toBe(false);
    });

    it('retries a 429 with backoff, then succeeds', async () => {
      aiEngine.runSpeech
        .mockResolvedValueOnce(RATE_LIMITED)
        .mockResolvedValueOnce(RATE_LIMITED);

      const audio = await service.synthesize('Tienes 47 ventas hoy.', params);

      expect(audio).toEqual(
        expect.objectContaining({ audioBase64: 'AAAA', generated: true }),
      );
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(3);
      expect((service as any).wait.mock.calls).toEqual([[500], [1500]]);
    });

    it('honours the provider Retry-After, capped so the gap stays short', async () => {
      aiEngine.runSpeech
        .mockResolvedValueOnce({ ...RATE_LIMITED, retryAfterMs: 2000 })
        .mockResolvedValueOnce({ ...RATE_LIMITED, retryAfterMs: 60_000 });

      await service.synthesize('Hola, ¿cómo vas?', params);

      expect((service as any).wait.mock.calls).toEqual([[2000], [5000]]);
    });

    it('retries a thrown network timeout and a 200 without audio', async () => {
      aiEngine.runSpeech
        .mockRejectedValueOnce(new Error('ETIMEDOUT'))
        .mockResolvedValueOnce({
          success: false,
          error: 'Speech model returned no audio',
        });

      const audio = await service.synthesize('Hola, ¿cómo vas?', params);

      expect(audio).toEqual(expect.objectContaining({ audioBase64: 'AAAA' }));
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(3);
    });

    it('does not retry a permanent failure (bad voice, 400)', async () => {
      aiEngine.runSpeech.mockResolvedValueOnce({
        success: false,
        error: 'Invalid voice',
        statusCode: 400,
      });

      await expect(service.synthesize('Hola.', params)).resolves.toEqual({
        lost: true,
        reason: '400: Invalid voice',
      });
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(1);
    });

    it('gives up after the retries and reports the segment as lost with status and reason', async () => {
      aiEngine.runSpeech.mockResolvedValue(RATE_LIMITED);

      const result = await service.synthesize('Tienes 47 ventas hoy.', params);

      expect(result).toEqual({
        lost: true,
        reason: '429: Provider returned error',
      });
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(3);
    });

    it('a lost segment does not break the rest of the turn, and the turn is reported incomplete', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) =>
          vars.text.startsWith('Dos')
            ? RATE_LIMITED
            : {
                success: true,
                audioBase64: `b64:${vars.text}`,
                contentType: 'audio/wav',
              },
      );

      const result = await service.synthesizeText(
        'Uno, la primera frase. Dos, la segunda frase. Tres, la tercera frase.',
      );

      expect(result.frames.map((f) => f.audio_base64)).toEqual([
        'b64:Uno, la primera frase.',
        'b64:Tres, la tercera frase.',
      ]);
      expect(result.complete).toBe(false);
      expect(result.lost).toEqual([
        { index: 1, reason: '429: Provider returned error' },
      ]);
    });
  });

  describe('synthesis concurrency', () => {
    /** A provider whose calls stay open until the test releases them. */
    function holdProvider() {
      const pending: Array<() => void> = [];
      let inFlight = 0;
      let maxInFlight = 0;
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise<void>((resolve) => pending.push(resolve));
          inFlight--;
          return {
            success: true,
            audioBase64: `b64:${vars.text}`,
            contentType: 'audio/wav',
          };
        },
      );
      return {
        get maxInFlight() {
          return maxInFlight;
        },
        async drain() {
          while (pending.length) {
            pending.splice(0).forEach((resolve) => resolve());
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        },
      };
    }

    async function settleWhileReleasing(
      turn: { settle(): Promise<void> },
      provider: ReturnType<typeof holdProvider>,
    ) {
      let done = false;
      const settled = turn.settle().then(() => {
        done = true;
      });
      while (!done) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await provider.drain();
      }
      await settled;
    }

    const FOUR = 'Uno, primera. Dos, segunda. Tres, tercera. Cuatro, cuarta. ';

    it('reads the concurrency from configuration and defaults to 3', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce(null);
      await expect(service.resolveSynthesisConcurrency()).resolves.toBe(3);

      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        metadata: { speech: { max_concurrency: 1 } },
      });
      await expect(service.resolveSynthesisConcurrency()).resolves.toBe(1);

      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        metadata: { speech: { max_concurrency: 'muchas' } },
      });
      await expect(service.resolveSynthesisConcurrency()).resolves.toBe(3);

      prisma.ai_engine_applications.findUnique.mockResolvedValueOnce({
        metadata: { speech: { max_concurrency: 50 } },
      });
      await expect(service.resolveSynthesisConcurrency()).resolves.toBe(8);

      prisma.ai_engine_applications.findUnique.mockRejectedValueOnce(
        new Error('db down'),
      );
      await expect(service.resolveSynthesisConcurrency()).resolves.toBe(3);
    });

    it('a whole turn synthesizes three segments at a time with the default', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      const provider = holdProvider();

      const turn = await service.openTurn(Date.now());
      turn.push(FOUR);
      turn.flush();
      await settleWhileReleasing(turn, provider);

      expect(aiEngine.runSpeech.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(provider.maxInFlight).toBe(3);
      expect(turn.isComplete()).toBe(true);
    });

    it('lets two segments through at once when an operator sets 2', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue({
        metadata: { speech: { max_concurrency: 2 } },
      });
      const provider = holdProvider();

      const turn = await service.openTurn(Date.now());
      turn.push(FOUR);
      turn.flush();
      await settleWhileReleasing(turn, provider);

      expect(provider.maxInFlight).toBe(2);
    });

    it('a provider that limits requests gets fewer at once, and the answer is whole', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      let inFlight = 0;
      const refusedAt: number[] = [];
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) => {
          inFlight++;
          const crowd = inFlight;
          await new Promise<void>((resolve) => setImmediate(resolve));
          inFlight--;
          if (crowd > 1) {
            refusedAt.push(crowd);
            return { success: false, error: 'busy', statusCode: 429 };
          }
          return {
            success: true,
            audioBase64: Buffer.from(vars.text).toString('base64'),
            contentType: 'audio/wav',
          };
        },
      );

      const turn = await service.openTurn(Date.now());
      turn.push(FOUR.repeat(3));
      turn.flush();
      const frames: VexiAudioFrame[] = [];
      for await (const frame of turn.settleOrdered()) frames.push(frame);

      expect(turn.isComplete()).toBe(true);
      expect(frames.map((f) => f.index)).toEqual(frames.map((_, i) => i));
      // Only the opening burst was refused: afterwards it went one by one.
      expect(refusedAt.length).toBeLessThanOrEqual(4);
    });

    it('stops retrying once nobody is listening', async () => {
      aiEngine.runSpeech.mockResolvedValue({
        success: false,
        error: 'busy',
        statusCode: 429,
      });
      await service.synthesize('Hola', params, 'COP', () => false);
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(1);
    });

    it('two stores speaking at once are not serialized behind each other', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      const provider = holdProvider();

      const a = service.synthesize('Primera tienda, primera frase.', params);
      const b = service.synthesize('Segunda tienda, otra frase.', params);
      await new Promise<void>((resolve) => setImmediate(resolve));

      // The limit is per turn: a store does not wait on another store's audio.
      expect(provider.maxInFlight).toBe(2);
      await provider.drain();
      await Promise.all([a, b]);
    });
  });

  describe('multi-paragraph answer read with a catalog voice (voz corta)', () => {
    const ANSWER = [
      '## Resumen de hoy\n\n',
      'Hoy llevas **47 ventas** por un total de 1.500.000 pesos. ',
      'Es un buen día comparado con la semana pasada.\n\n',
      'Los productos que más se movieron fueron:\n',
      '1. Café de origen, con 12 unidades.\n',
      '2. Pan artesanal, con 9 unidades.\n\n',
      'Te recomiendo reponer el café antes del viernes, ',
      'porque al ritmo actual se agota en dos días. ',
      '¿Quieres que prepare la orden de compra al proveedor?',
    ];

    beforeEach(() => {
      (prisma as any).ai_agents = {
        findUnique: jest.fn().mockResolvedValue({
          voice_profile: {
            voice_id: 'Puck',
            speed: null,
            vol: null,
            is_active: true,
            config: {
              id: 20,
              model_id: 'google/gemini-3.8-flash-lite-tts',
              is_active: true,
              provider: 'Custom',
            },
          },
        }),
      };
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
    });

    async function speak(): Promise<{
      frames: Array<{ index: number; audio_base64: string }>;
      complete: boolean;
    }> {
      const turn = await service.openTurn(Date.now(), { agentKey: 'vex' });
      // Streamed the way the chat produces it: chunk by chunk.
      for (const chunk of ANSWER) turn.push(chunk);
      turn.flush();
      const frames: Array<{ index: number; audio_base64: string }> = [];
      for await (const frame of turn.settleOrdered()) frames.push(frame);
      return { frames, complete: turn.isComplete() };
    }

    it('queues and returns every segment, in order, with the whole text', async () => {
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) => ({
          success: true,
          audioBase64: Buffer.from(vars.text).toString('base64'),
          contentType: 'audio/wav',
        }),
      );

      const { frames, complete } = await speak();

      expect(frames.length).toBeGreaterThan(3);
      expect(frames.map((f) => f.index)).toEqual(frames.map((_, i) => i));
      const spoken = frames.map((f) =>
        Buffer.from(f.audio_base64, 'base64').toString(),
      );
      const sent = aiEngine.runSpeech.mock.calls.map(
        ([, vars]: [string, { text: string }]) => vars.text,
      );
      expect(spoken).toEqual(sent);
      // Nothing after the first paragraph went missing.
      expect(spoken.join(' ')).toContain('Resumen de hoy');
      expect(spoken.join(' ')).toContain('Pan artesanal');
      expect(spoken.join(' ')).toContain('orden de compra al proveedor?');
      expect(spoken.join(' ')).not.toMatch(/[#*]/);
      expect(complete).toBe(true);
      // Every call went to the profile's provider config, never the app's.
      for (const call of aiEngine.runSpeech.mock.calls) {
        expect(call[3]).toEqual({ configId: 20, deliver: expect.any(Function) });
        expect(call[2]).toEqual(
          expect.objectContaining({
            voice: 'Puck',
            model: 'google/gemini-3.8-flash-lite-tts',
          }),
        );
      }
    });

    it('still reads every segment when the provider rate-limits some calls (429)', async () => {
      const seen = new Set<string>();
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) =>
          // Every second segment is refused once, as OpenRouter does under load.
          !seen.has(vars.text) && seen.add(vars.text).size % 2 === 0
            ? { success: false, error: 'Provider returned error', statusCode: 429 }
            : {
                success: true,
                audioBase64: Buffer.from(vars.text).toString('base64'),
                contentType: 'audio/wav',
              },
      );

      const { frames, complete } = await speak();

      const spoken = frames.map((f) =>
        Buffer.from(f.audio_base64, 'base64').toString(),
      );
      expect(spoken.join(' ')).toContain('orden de compra al proveedor?');
      expect(frames.map((f) => f.index)).toEqual(frames.map((_, i) => i));
      expect(complete).toBe(true);
    });
  });

  describe('turn diagnostics', () => {
    it('logs one line per turn with provider, model and segment counts, never the text', async () => {
      const agents = {
        findUnique: jest.fn().mockResolvedValue({
          voice_profile: {
            voice_id: 'Puck',
            speed: null,
            vol: null,
            is_active: true,
            config: {
              id: 20,
              model_id: 'google/gemini-3.8-flash-lite-tts',
              is_active: true,
              provider: 'Custom',
            },
          },
        }),
      };
      (prisma as any).ai_agents = agents;
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) =>
          vars.text.startsWith('Dos')
            ? { success: false, error: 'Provider returned error', statusCode: 429 }
            : { success: true, audioBase64: 'UklG', contentType: 'audio/wav' },
      );
      const log = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);

      await service.synthesizeText(
        'Uno, la primera frase secreta. Dos, la segunda frase secreta. Tres, la tercera frase secreta.',
        { agentKey: 'vex' },
      );

      const lines = log.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.startsWith('Speech turn'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        /^Speech turn provider=Custom model_id=google\/gemini-3\.8-flash-lite-tts segments_total=3 segments_ok=2 segments_failed=1 ms_total=\d+ complete=false$/,
      );
      expect(lines[0]).not.toContain('secreta');
      log.mockRestore();
    });

    it('keeps the provider name out of the cache key', async () => {
      const withProvider = { ...params, configId: 20, provider: 'Custom' };
      const without = { ...params, configId: 20 };
      expect(cache.key('Hola.', withProvider)).toBe(cache.key('Hola.', without));
    });
  });

  describe('synthesizeText', () => {
    it('segments a full message in order and reuses cache on repeated clicks', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) => ({
          success: true,
          audioBase64: `b64:${vars.text}`,
          contentType: 'audio/mpeg',
        }),
      );

      const text =
        'Tienes 47 ventas hoy por $1.500.000. El producto más vendido fue Café Sello Rojo y el margen promedio subió 12%.';

      const firstResult = await service.synthesizeText(text);
      expect(firstResult.complete).toBe(true);
      const first = firstResult.frames;
      expect(first.length).toBeGreaterThanOrEqual(2);
      expect(first.map((f) => f.index)).toEqual(first.map((_, idx) => idx));
      const callsAfterFirst = aiEngine.runSpeech.mock.calls.length;
      expect(callsAfterFirst).toBe(first.length);

      // Second click on the same message hits VexiSpeechCache for every segment.
      const second = (await service.synthesizeText(text)).frames;
      expect(second).toEqual(first);
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(callsAfterFirst);
    });

    it('reads with the agent voice, shares the streaming cache key and meters only generated audio', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue({
        metadata: {
          speech: { voice: 'base-voice', agent_voices: { vex: { voice: 'vex-voice' } } },
        },
        config: { model_id: 'app-model' },
      });
      (prisma as any).ai_agents = { findUnique: jest.fn(async () => null) };
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) => ({
          success: true,
          audioBase64: `b64:${vars.text}`,
          contentType: 'audio/mpeg',
        }),
      );
      const text = 'Hoy vendiste bastante. Mañana revisamos el inventario.';

      // Streaming turn (voice mode) with Vex's voice warms the cache.
      const turn = await service.openTurn(Date.now(), { agentKey: 'vex' });
      turn.push(text);
      turn.flush();
      for await (const _frame of turn.settleOrdered()) void _frame;
      const streamed = aiEngine.runSpeech.mock.calls.length;
      expect(streamed).toBeGreaterThan(0);
      expect(aiEngine.runSpeech.mock.calls[0][2]).toEqual(
        expect.objectContaining({ voice: 'vex-voice' }),
      );

      // «Escuchar» on the same message: same key, zero provider calls, no charge.
      const cachedMeter = jest.fn();
      const replay = await service.synthesizeText(text, {
        agentKey: 'vex',
        meter: cachedMeter,
      });
      expect(replay.frames.length).toBe(streamed);
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(streamed);
      expect(cachedMeter).not.toHaveBeenCalled();

      // New text is generated, so it is metered with positive seconds.
      const meter = jest.fn();
      await service.synthesizeText('Otro mensaje distinto para escuchar.', {
        agentKey: 'vex',
        meter,
      });
      expect(meter).toHaveBeenCalled();
      for (const [seconds] of meter.mock.calls) expect(seconds).toBeGreaterThan(0);
    });

    it('QUI-1541: what was silenced before it sounded is charged when «Escuchar» reads it', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      // Same rule as the engine: with `heard`, charged only if it sounds.
      const charged: string[] = [];
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }, _o: unknown, execution: any) => {
          const charge = () => charged.push(vars.text);
          if (!execution?.heard) charge();
          else void execution.heard.then((heard: boolean) => heard && charge());
          return { success: true, audioBase64: 'QUJD'.repeat(4000), contentType: 'audio/mpeg' };
        },
      );
      const text = 'Primera frase. Segunda frase. Tercera frase. Cuarta frase.';
      const turn = await service.openTurn(Date.now(), { chargeWhenHeard: true });
      turn.push(text);
      turn.flush();
      const live: VexiAudioFrame[] = [];
      for await (const frame of turn.settleOrdered()) live.push(frame);
      turn.abort();
      await new Promise((resolve) => setImmediate(resolve));
      expect(live).toHaveLength(4);
      expect(charged).toEqual(['Primera frase.']);

      const meter = jest.fn();
      expect((await service.synthesizeText(text, { meter })).frames).toHaveLength(4);
      expect(charged).toEqual([
        'Primera frase.',
        'Segunda frase.',
        'Tercera frase.',
        'Cuarta frase.',
      ]);
      expect(meter).toHaveBeenCalledTimes(3);

      // Paid once: listening again is free.
      await service.synthesizeText(text, { meter });
      expect(charged).toHaveLength(4);
      expect(meter).toHaveBeenCalledTimes(3);
    });

    it('QUI-1541: «Escuchar» never charges again what already sounded, however the text arrived', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      aiEngine.runSpeech.mockResolvedValue({
        success: true,
        audioBase64: 'QUJD',
        contentType: 'audio/mpeg',
      });
      const answers = [
        'Las ventas de esta semana suman 8.450.000 pesos y superan en un 14 por ciento a las de la semana pasada. El día más fuerte fue el sábado.',
        '¡Hola! Ya reviso lo que necesitas.\n\n## Clientes\n\n1. **Ana María Restrepo**: $ 1.500.000\n2. *Pérez y Asociados*: $ 320.500\n\n- [Ver el reporte](https://vendix.com/r/1)\n- Entra a vendix.com... ¿Quieres verlo?!',
        'Estos son los datos:\n\n| Producto | Ventas |\n|---|---|\n| Café de la Sierra | 1.200 |\n| Panela | 85 |\n\n```json\n{"a": [1, 2]}\n```\n\nEl producto que más se vendió en la tienda principal durante todo el mes fue el café.',
      ];
      for (const [i, answer] of answers.entries()) {
        for (let size = 1; size <= 7; size++) {
          // The store name keeps every round out of the previous one's cache.
          const text = `En la tienda ${'abcdefg'[size - 1]}${'xyz'[i]} esto pasó: ${answer}`;
          const turn = await service.openTurn(Date.now(), { chargeWhenHeard: true });
          for (let at = 0; at < text.length; at += size)
            turn.push(text.slice(at, at + size));
          turn.flush();
          const heard: VexiAudioFrame[] = [];
          for await (const frame of turn.settleOrdered()) heard.push(frame);
          await new Promise((resolve) => setImmediate(resolve));
          // Everything the short stub audio had time to sound is paid.
          const spoken = aiEngine.runSpeech.mock.calls.map(([, vars]) => vars.text);
          turn.abort();
          await new Promise((resolve) => setImmediate(resolve));

          aiEngine.runSpeech.mockClear();
          const meter = jest.fn();
          const again = await service.synthesizeText(text, { meter });
          expect(again.frames).toHaveLength(heard.length);
          const charged = aiEngine.runSpeech.mock.calls.map(([, vars]) => vars.text);
          expect(charged).not.toContain(spoken[0]);
          // Same cuts: only what had not sounded, never a different piece.
          expect(spoken).toEqual(expect.arrayContaining(charged));
          expect(meter).toHaveBeenCalledTimes(charged.length);
          aiEngine.runSpeech.mockClear();
        }
      }
    });

    it('strips markdown over the whole message before cutting it', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      aiEngine.runSpeech.mockImplementation(
        async (_key: string, vars: { text: string }) => ({
          success: true,
          audioBase64: `b64:${vars.text}`,
          contentType: 'audio/mpeg',
        }),
      );
      const payload = JSON.stringify(
        Array.from({ length: 8 }, (_, i) => ({ sku: `SKU-${i}`, stock: i })),
        null,
        2,
      );

      const result = await service.synthesizeText(
        `Estos son los productos con poco stock.\n\n\`\`\`json\n${payload}\n\`\`\`\n\nRevísalos hoy, por favor.`,
      );

      const spoken = aiEngine.runSpeech.mock.calls
        .map(([, vars]) => vars.text)
        .join(' | ');
      expect(spoken).not.toMatch(/sku|SKU|stock"|[{}\[\]"`]/);
      expect(spoken).toContain('Estos son los productos con poco stock.');
      expect(spoken).toContain('Revísalos hoy, por favor.');
      expect(result.complete).toBe(true);
    });

    it('returns no frames for blank text without calling the provider', async () => {
      await expect(service.synthesizeText('   ')).resolves.toEqual({
        frames: [],
        complete: true,
        lost: [],
      });
      expect(aiEngine.runSpeech).not.toHaveBeenCalled();
    });
  });

  describe('fillers', () => {
    it('warms the bank once and is free the second time', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);

      const first = await service.warmFillers();
      expect(first.synthesized).toBe(VOICE_FILLERS.length);
      expect(aiEngine.runSpeech).toHaveBeenCalledTimes(VOICE_FILLERS.length);

      aiEngine.runSpeech.mockClear();
      const second = await service.warmFillers();

      expect(second.synthesized).toBe(0);
      expect(second.alreadyWarm).toBe(VOICE_FILLERS.length);
      expect(aiEngine.runSpeech).not.toHaveBeenCalled();
    });

    it('never picks the phrase it just used', () => {
      let previous = service.pickFiller(null);

      for (let i = 0; i < VOICE_FILLERS.length * 2; i++) {
        const next = service.pickFiller(previous);
        // Repetition is what makes filler read as a tic instead of as a person
        // thinking.
        expect(next).not.toBe(previous);
        previous = next;
      }
    });

    it('spreads across the bank instead of walking a fixed cycle', () => {
      // Properties, not a sequence: the pick is random, so asserting an exact
      // order would be asserting the PRNG. What matters is that no consecutive
      // pair repeats and that the pool is genuinely being used — the previous
      // implementation satisfied the first and failed the second, walking the
      // bank in order so that four picks told you the fifth.
      const seen: string[] = [];
      let previous: string | null = null;

      for (let i = 0; i < 20; i++) {
        const next = service.pickFiller(previous);
        expect(next).not.toBe(previous);
        seen.push(next);
        previous = next;
      }

      expect(new Set(seen).size).toBeGreaterThanOrEqual(5);
      // Every pick has to be a real phrase from the bank, never undefined from
      // an index walked off the end.
      for (const phrase of seen) {
        expect(VOICE_FILLERS).toContain(phrase);
      }
    });

    it('always answers with something speakable, even for an unknown previous', () => {
      // A bank that changed between deploys leaves conversations remembering a
      // phrase that no longer exists. Filtering it out must not empty the pool.
      const phrase = service.pickFiller('una frase que ya no está en el banco');

      expect(VOICE_FILLERS).toContain(phrase);
    });

    it('remembers the last phrase per conversation, not globally', () => {
      service.rememberFiller(1, VOICE_FILLERS[0]);
      service.rememberFiller(2, VOICE_FILLERS[3]);

      // Two people talking at once must not shape each other's rotation.
      expect(service.lastFiller(1)).toBe(VOICE_FILLERS[0]);
      expect(service.lastFiller(2)).toBe(VOICE_FILLERS[3]);
      expect(service.lastFiller(99)).toBeNull();
    });

    it('ignores a null phrase so a failed synthesis does not erase the guard', () => {
      service.rememberFiller(1, VOICE_FILLERS[0]);
      service.rememberFiller(1, null);

      // `usedFiller()` is null when the bank could not be synthesized. Writing
      // that through would drop the repeat guard for the next turn.
      expect(service.lastFiller(1)).toBe(VOICE_FILLERS[0]);
    });

    it('bounds the memory so a long-lived process cannot grow it forever', () => {
      for (let id = 1; id <= 600; id++) {
        service.rememberFiller(id, VOICE_FILLERS[id % VOICE_FILLERS.length]);
      }

      // Oldest-first eviction: the earliest conversations are gone, the recent
      // ones survive. Losing an old one costs at most one audible repeat.
      expect(service.lastFiller(1)).toBeNull();
      expect(service.lastFiller(600)).toBe(
        VOICE_FILLERS[600 % VOICE_FILLERS.length],
      );
    });

    it('serves a warmed filler without touching the provider', async () => {
      prisma.ai_engine_applications.findUnique.mockResolvedValue(null);
      await service.warmFillers();
      aiEngine.runSpeech.mockClear();

      const audio = await service.fillerAudio(VOICE_FILLERS[0], params);

      expect(audio).toEqual({
        audioBase64: 'AAAA',
        contentType: 'audio/mpeg',
      });
      expect(aiEngine.runSpeech).not.toHaveBeenCalled();
    });
  });
});
