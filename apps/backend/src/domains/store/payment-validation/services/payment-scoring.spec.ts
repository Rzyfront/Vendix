import { DEFAULT_ASSISTANT_SETTINGS, ResolvedAssistantSettings } from '../payment-validation.types';
import {
  amountMatches,
  amountRangeForNotice,
  amountTolerance,
  nameSimilarity,
  scoreCandidate,
  withinWindow,
} from './payment-scoring';

const settings = (overrides: Partial<ResolvedAssistantSettings> = {}): ResolvedAssistantSettings => ({
  ...DEFAULT_ASSISTANT_SETTINGS,
  ...overrides,
});

const REGISTERED = new Date('2026-12-01T10:00:00.000Z');
const at = (minutes: number) => new Date(REGISTERED.getTime() + minutes * 60_000);

const payment = (overrides: Record<string, unknown> = {}) => ({
  ref: 'order_payment:10',
  source_type: 'order_payment' as const,
  source_id: 10,
  amount: 100000,
  registered_at: REGISTERED,
  channel: 'ecommerce',
  customer_name: 'Juan Pérez',
  bank_account_id: 1,
  receipt_reference: null as string | null,
  destination_account: null as { last4: string | null; bank: string | null } | null,
  ...overrides,
});

const notice = (overrides: Record<string, unknown> = {}) => ({
  id: 77,
  amount: 100000,
  occurred_at: at(3),
  payer_name: 'JUAN PEREZ' as string | null,
  reference: null as string | null,
  trusted: true,
  ...overrides,
});

describe('scoreCandidate (tickets 31-33)', () => {
  it('suma pesos y explica en una línea: valor exacto, 3 minutos, nombre, único', () => {
    const result = scoreCandidate({ payment: payment(), notice: notice(), ambiguous: false, settings: settings() });
    expect(result).toEqual({
      breakdown: expect.any(Object),
      notice_id: 77,
      payment_ref: 'order_payment:10',
      score: 90, // 40 + 25 + 15 + 10
      band: 'verified',
      explanation: 'Valor exacto, 3 minutos de diferencia, nombre coincide',
      ambiguous: false,
      trusted: true,
      trust_label: null,
    });
  });

  // [descripción, payment, notice, ambiguous, score esperado, banda, fragmento de explicación]
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>, boolean, number, string, string]> = [
    ['solo valor exacto + único, lejos y sin nombre', {}, { occurred_at: at(60 * 30), payer_name: null }, false, 50, 'review', 'Valor exacto, 30 horas de diferencia'],
    ['≤ 10 min suma 25 (borde 10 min)', { customer_name: null }, { occurred_at: at(10) }, false, 75, 'review', '10 minutos de diferencia'],
    ['> 10 min y ≤ 1 h suma 15', { customer_name: null }, { occurred_at: at(11) }, false, 65, 'review', '11 minutos de diferencia'],
    ['borde 1 h suma 15', { customer_name: null }, { occurred_at: at(60) }, false, 65, 'review', '1 hora de diferencia'],
    ['> 1 h suma 0', { customer_name: null }, { occurred_at: at(61) }, false, 50, 'review', '1 hora de diferencia'],
    ['24 h suma 0', { customer_name: null }, { occurred_at: at(24 * 60) }, false, 50, 'review', '24 horas de diferencia'],
    ['> 24 h suma 0', { customer_name: null }, { occurred_at: at(24 * 60 + 1) }, false, 50, 'review', '24 horas de diferencia'],
    ['aviso 5 min antes del pago cuenta por distancia absoluta', { customer_name: null }, { occurred_at: at(-5) }, false, 75, 'review', '5 minutos de diferencia'],
    ['referencia igual suma (tope 100) (ignora mayúsculas y signos)', { receipt_reference: 'ab-123' }, { reference: 'AB 123' }, false, 100, 'verified', 'referencia coincide'],
    ['referencia distinta no suma', { receipt_reference: 'AB123' }, { reference: 'ZZ999' }, false, 90, 'verified', 'nombre coincide'],
    ['sin referencia en el comprobante no suma', { receipt_reference: null }, { reference: 'AB123' }, false, 90, 'verified', 'nombre coincide'],
    ['nombre distinto no suma', { customer_name: 'María López' }, {}, false, 75, 'review', 'Valor exacto, 3 minutos de diferencia'],
    ['ambiguo: sin bono de único y nunca verified', {}, {}, true, 80, 'review', 'otro pago con el mismo valor en la ventana'],
    ['no confiable: nunca verified aunque sume ≥ 80', {}, { trusted: false }, false, 90, 'review', 'aviso no confiable'],
    ['ambiguo y no confiable', {}, { trusted: false }, true, 80, 'review', 'otro pago con el mismo valor en la ventana, aviso no confiable'],
    ['valor distinto (fuera de tolerancia): 0 por valor', {}, { amount: 99000 }, false, 50, 'review', 'valor distinto'],
    ['valor distinto y lejos: no_match', { customer_name: null }, { amount: 99000, occurred_at: at(60 * 48) }, false, 10, 'no_match', 'valor distinto'],
    ['tope en 100', { receipt_reference: 'R1' }, { reference: 'R1' }, false, 100, 'verified', 'referencia coincide'],
  ];

  it.each(cases)('%s', (_name, paymentOverrides, noticeOverrides, ambiguous, score, band, text) => {
    const result = scoreCandidate({
      payment: payment(paymentOverrides),
      notice: notice(noticeOverrides),
      ambiguous,
      settings: settings(),
    });
    expect(result.score).toBe(score);
    expect(result.band).toBe(band);
    expect(result.explanation).toContain(text);
    expect(result.ambiguous).toBe(ambiguous);
  });

  it('valor dentro de la tolerancia pero no exacto: 0 por valor y lo dice', () => {
    const result = scoreCandidate({
      payment: payment({ customer_name: null }),
      notice: notice({ amount: 100050 }),
      ambiguous: false,
      settings: settings({ amount_tolerance_abs: 100 }),
    });
    expect(result.score).toBe(25 + 10);
    expect(result.explanation).toContain('Valor dentro de la tolerancia, no exacto');
  });

  it('bandas: 79 es revisión, 49 es sin coincidencia, 50 es revisión', () => {
    // 50: valor exacto + único, lejos.
    const fifty = scoreCandidate({
      payment: payment({ customer_name: null }),
      notice: notice({ occurred_at: at(60 * 48) }),
      ambiguous: false,
      settings: settings(),
    });
    expect([fifty.score, fifty.band]).toEqual([50, 'review']);
    // 40 (valor exacto, ambiguo, lejos): sin coincidencia.
    const forty = scoreCandidate({
      payment: payment({ customer_name: null }),
      notice: notice({ occurred_at: at(60 * 48) }),
      ambiguous: true,
      settings: settings(),
    });
    expect([forty.score, forty.band]).toEqual([40, 'no_match']);
  });

  it('nunca produce la banda alert en PR1', () => {
    for (const [, p, n, a] of cases) {
      const result = scoreCandidate({ payment: payment(p), notice: notice(n), ambiguous: a, settings: settings() });
      expect(result.band).not.toBe('alert');
    }
  });
});

describe('nameSimilarity', () => {
  it.each([
    ['Juan Pérez', 'JUAN PEREZ', 1],
    ['Juan Pérez', 'JUAN CARLOS PEREZ GOMEZ', 1],
    ['Juan Pérez', 'JUA* PER*', 1],
    ['Juan Pérez', 'PEREZ JUAN', 1],
    ['María López', 'JUAN PEREZ', 0],
    ['Juan Pérez', 'JUAN GOMEZ', 0.5],
    ['Juan', 'JUAN', 0],
    [null, 'JUAN PEREZ', 0],
  ])('%s vs %s = %s', (a, b, expected) => {
    expect(nameSimilarity(a as string | null, b as string | null)).toBe(expected);
  });
});

describe('withinWindow (ticket 22)', () => {
  const s = settings();
  it.each([
    ['10 min antes (borde)', -10, 'ecommerce', true],
    ['11 min antes', -11, 'ecommerce', false],
    ['72 h después (borde)', 72 * 60, 'ecommerce', true],
    ['72 h y 1 min después', 72 * 60 + 1, 'ecommerce', false],
    ['mismo instante', 0, 'ecommerce', true],
    ['POS +15 min (borde)', 15, 'pos', true],
    ['POS -15 min (borde)', -15, 'pos', true],
    ['POS +16 min', 16, 'pos', false],
    ['POS -16 min', -16, 'pos', false],
    ['canal sin definir usa la ventana normal', 600, null, true],
  ])('%s', (_name, minutes, channel, expected) => {
    expect(withinWindow({ registered_at: REGISTERED, channel: channel as string | null }, at(minutes as number), s)).toBe(expected);
  });

  it('respeta una ventana configurada', () => {
    const custom = settings({ window_before_minutes: 60, window_after_minutes: 120, pos_window_minutes: 5 });
    expect(withinWindow({ registered_at: REGISTERED, channel: 'ecommerce' }, at(-60), custom)).toBe(true);
    expect(withinWindow({ registered_at: REGISTERED, channel: 'ecommerce' }, at(121), custom)).toBe(false);
    expect(withinWindow({ registered_at: REGISTERED, channel: 'pos' }, at(6), custom)).toBe(false);
  });
});

describe('amountMatches / amountTolerance (ticket 22)', () => {
  it('por defecto exige valor exacto', () => {
    expect(amountMatches(100000, 100000, settings())).toBe(true);
    expect(amountMatches(100000, 100001, settings())).toBe(false);
  });

  it('tolerancia = max(abs, valor × pct/100)', () => {
    const s = settings({ amount_tolerance_abs: 50, amount_tolerance_pct: 0.1 });
    expect(amountTolerance(100000, s)).toBe(100); // 0,1 % de 100.000
    expect(amountTolerance(10000, s)).toBe(50); // gana el absoluto
    expect(amountMatches(100000, 100100, s)).toBe(true);
    expect(amountMatches(100000, 100101, s)).toBe(false);
  });

  it('cada parte se recorta a su tope (100 pesos o 0,5 %)', () => {
    const s = settings({ amount_tolerance_abs: 5000, amount_tolerance_pct: 10 });
    expect(amountTolerance(10000, s)).toBe(100); // abs recortado a 100; 0,5 % de 10.000 = 50
    expect(amountTolerance(1_000_000, s)).toBe(5000); // 0,5 % de 1.000.000
    expect(amountMatches(1_000_000, 1_005_000, s)).toBe(true);
    expect(amountMatches(1_000_000, 1_005_001, s)).toBe(false);
  });

  it.each([
    ['sin tolerancia: $1 por los centavos', 0, 0, 149_999, 150_001],
    ['absoluta', 100, 0, 149_900, 150_100],
    ['porcentual, medida sobre el cobro más alto', 0, 0.5, 149_246.23, 150_753.77],
  ])('rango de cobros para un aviso: %s', (_name, abs, pct, low, high) => {
    const s = settings({ amount_tolerance_abs: abs, amount_tolerance_pct: pct });
    const range = amountRangeForNotice(150_000, s);
    expect(Math.abs(range.gte - low)).toBeLessThan(0.02);
    expect(Math.abs(range.lte - high)).toBeLessThan(0.02);
    // Todo cobro que cruza con el aviso está dentro.
    for (let cents = 14_800_000; cents <= 15_200_000; cents += 1) {
      const amount = cents / 100;
      if (amountMatches(amount, 150_000, s) && !(amount >= range.gte && amount <= range.lte)) {
        throw new Error(`fuera del rango: ${amount}`);
      }
    }
  });

  it('valores negativos o inválidos no abren la tolerancia', () => {
    const s = settings({ amount_tolerance_abs: -10, amount_tolerance_pct: Number.NaN });
    expect(amountTolerance(100000, s)).toBe(0);
  });
});

describe('scoreCandidate con señales de IA (QUI-1197 F4, H4)', () => {
  const NO_AI = { receipt_coherent: false, receipt_reference: null, fraud: false, reused: false, scheduled: false };
  const run = (ai: Record<string, unknown> | undefined, p = {}, n = {}, ambiguous = false) =>
    scoreCandidate({
      payment: payment(p),
      notice: notice(n),
      ambiguous,
      settings: settings(),
      ...(ai ? { ai: { ...NO_AI, ...ai } as never } : {}),
    });

  it('no regresión: sin `ai` el candidato es idéntico al de siempre y no trae campos de IA', () => {
    const inputs: Array<[Record<string, unknown>, Record<string, unknown>, boolean]> = [
      [{}, {}, false],
      [{ receipt_reference: 'AB-1' }, { reference: 'AB 1' }, false],
      [{}, { trusted: false }, true],
      [{ customer_name: null }, { amount: 99000, occurred_at: at(60 * 48) }, false],
    ];
    for (const [p, n, amb] of inputs) {
      const base = run(undefined, p, n, amb);
      expect(Object.keys(base).sort()).toEqual(
        ['ambiguous', 'band', 'breakdown', 'explanation', 'notice_id', 'payment_ref', 'score', 'trust_label', 'trusted'],
      );
      // Con todas las señales apagadas el resultado tampoco cambia.
      expect(run(NO_AI, p, n, amb)).toEqual(base);
    }
  });

  it('comprobante coherente suma 10 y lo explica', () => {
    const base = run(undefined, { customer_name: null });
    const result = run({ receipt_coherent: true }, { customer_name: null });
    expect(result.score).toBe(base.score + 10);
    expect(result.ai_signals).toEqual(['comprobante coherente']);
    expect(result.explanation).toContain('comprobante coherente');
  });

  it('la referencia del comprobante suma 10 solo si el pago no trae una escrita por el cliente', () => {
    const base = run(undefined, { customer_name: null }, { reference: 'AB123' });
    const viaAi = run({ receipt_reference: 'ab-123' }, { customer_name: null }, { reference: 'AB123' });
    expect(viaAi.score).toBe(base.score + 10);
    expect(viaAi.ai_signals).toEqual(['referencia del comprobante coincide']);
    // El cliente escribió otra referencia: manda la del pago, la de la IA no suma.
    const paymentWins = run({ receipt_reference: 'AB123' }, { customer_name: null, receipt_reference: 'ZZ9' }, { reference: 'AB123' });
    expect(paymentWins.score).toBe(base.score);
    expect(paymentWins.ai_signals).toBeUndefined();
    // Y si la del pago coincide, suma una sola vez.
    const both = run({ receipt_reference: 'AB123' }, { customer_name: null, receipt_reference: 'AB123' }, { reference: 'AB123' });
    expect(both.score).toBe(base.score + 10);
  });

  it('señales de fraude restan 30 y nunca dejan la banda en verificado', () => {
    const base = run(undefined);
    expect(base.band).toBe('verified');
    const result = run({ fraud: true });
    expect(result.score).toBe(base.score - 30);
    expect(result.band).toBe('review');
    expect(result.ai_signals).toEqual(['señales de fraude en el comprobante']);
  });

  it.each([
    ['reutilizado', { reused: true }, 'comprobante ya usado en otro pago'],
    ['programado', { scheduled: true }, 'transferencia programada'],
  ])('comprobante %s pone la banda en alerta aunque el puntaje sea alto', (_n, ai, phrase) => {
    const result = run(ai);
    expect(result.score).toBeGreaterThanOrEqual(80);
    expect(result.band).toBe('alert');
    expect(result.explanation).toContain(phrase);
  });

  it('un aviso leído por IA nunca llega a verificado y lo marca', () => {
    const result = run({ ai_read_notice: true });
    expect(result.score).toBeGreaterThanOrEqual(80);
    expect(result.band).toBe('review');
    expect(result.ai_read_notice).toBe(true);
    expect(result.trust_label).toBe('Leído con IA: solo sugerencia');
    // H10 r3: nunca sale como confiable, aunque el aviso esté sin asignar.
    expect(result.trusted).toBe(false);
    expect(run(undefined).trusted).toBe(true);
  });

  it('la IA nunca sube la banda: sin aviso confiable sigue en revisión, y el puntaje se queda en 0-100', () => {
    const untrusted = run({ receipt_coherent: true, receipt_reference: 'X' }, {}, { trusted: false });
    expect(untrusted.band).toBe('review');
    expect(untrusted.trust_label).toBe('No confiable: verifica en tu banco antes de validar');
    const capped = run({ receipt_coherent: true }, { receipt_reference: 'R1' }, { reference: 'R1' });
    expect(capped.score).toBe(100);
    const floor = run({ fraud: true }, { customer_name: null }, { amount: 99000, occurred_at: at(60 * 48) });
    expect(floor.score).toBe(0);
    expect(floor.band).toBe('no_match');
  });
});

describe('pesos de T154: mandan valor, hora, cuenta de destino y único pago', () => {
  const ACCOUNT = { last4: '1234', bank: 'Bancolombia' as string | null };
  // El caso real: el cliente tiene un solo nombre y Bancolombia no envía la referencia.
  const run = (p: Record<string, unknown> = {}, n: Record<string, unknown> = {}, ambiguous = false, ai?: Record<string, unknown>) =>
    scoreCandidate({
      payment: payment({ customer_name: 'Ana', destination_account: ACCOUNT, ...p }),
      notice: notice({ payer_name: 'ANA RUIZ', bank: 'bancolombia', destination_account_last4: '1234', ...n }),
      ambiguous,
      settings: settings(),
      ...(ai
        ? { ai: { receipt_coherent: false, receipt_reference: null, fraud: false, reused: false, scheduled: false, ...ai } as never }
        : {}),
    });
  const item = (result: ReturnType<typeof run>, key: string) => result.breakdown!.items.find((i) => i.key === key)!;

  it('valor, hora, cuenta y único llegan solos a 100 y a Verificado; lo que falta se explica sin verse como falla', () => {
    const result = run();
    expect(result).toMatchObject({ score: 100, band: 'verified' });
    expect(result.breakdown!.conclusion).toBe('Coincide el valor, la hora y la cuenta. Falta comprobar el nombre.');
    expect(item(result, 'payer_name')).toMatchObject({
      state: 'missing', optional: true, points: 0, max: 15, text: 'El cliente solo tiene un nombre; no alcanza para comprobarlo',
    });
    // Bancolombia nunca la envía: ni siquiera se nombra (QUI-1464).
    expect(item(result, 'reference')).toBeUndefined();
    expect(run({}, { payer_name: null }).breakdown!.conclusion).toBe('Coincide el valor, la hora y la cuenta.');
  });

  it.each([
    ['hasta 10 min', 10, 100, 'verified'],
    ['hasta 1 h', 60, 90, 'verified'],
    ['más de 1 h: valor, cuenta y único no bastan', 61, 75, 'review'],
  ])('%s', (_n, minutes, score, band) => {
    expect(run({}, { occurred_at: at(minutes as number) })).toMatchObject({ score, band });
  });

  it('otro cliente con el mismo valor en la ventana: nunca Verificado', () => {
    const result = run({}, {}, true);
    expect(result).toMatchObject({ score: 90, band: 'review' });
    expect(result.breakdown!.conclusion).toContain('Hay otro pago o aviso con el mismo valor.');
  });

  it('aviso no auténtico: nunca Verificado aunque sume 100', () => {
    const result = run({}, { trusted: false });
    expect(result).toMatchObject({ score: 100, band: 'review' });
    expect(result.breakdown!.conclusion).toContain('Falta confirmar que el aviso sea del banco.');
  });

  it.each([
    ['el aviso no trae cuenta', {}, { destination_account_last4: null }, 'missing', 'El aviso no dice a qué cuenta llegó el dinero'],
    ['el pago no la declara', { destination_account: null }, {}, 'missing', 'El pago no tiene registrada la cuenta de destino'],
    ['llegó a otra cuenta', {}, { destination_account_last4: '9999' }, 'against', 'El dinero llegó a otra cuenta'],
    ['la cuenta es de otro banco', { destination_account: { last4: '1234', bank: 'BBVA' } }, {}, 'against', 'El aviso es de un banco distinto al de tu cuenta de destino'],
  ])('no suma los 25 de la cuenta si %s, y lo dice', (_n, p, n, state, text) => {
    const result = run(p, n);
    expect(result).toMatchObject({ score: 75, band: 'review' });
    expect(item(result, 'account')).toMatchObject({ state, text, points: 0, max: 25 });
  });

  const STRONG = { customer_name: 'Ana Ruiz', receipt_reference: 'R1' };
  it.each([
    ['otra cuenta', {}, { destination_account_last4: '9999' }, 'el dinero llegó a otra cuenta'],
    ['otro banco', { destination_account: { last4: '1234', bank: 'BBVA' } }, {}, 'el aviso es de un banco distinto al de tu cuenta de destino'],
  ])('%s: los refuerzos suben el puntaje, pero nunca queda Verificado', (_n, p, n, text) => {
    const result = run({ ...STRONG, ...p }, { reference: 'R1', ...n }, false, { receipt_coherent: true });
    expect(result).toMatchObject({ score: 100, band: 'review' });
    expect(result.explanation).toContain(text);
    expect(result.breakdown!.conclusion).toContain('No coincide la cuenta.');
  });

  it.each([
    ['menos, con referencia', 995_000, { reference: 'R1' }, undefined, 85],
    ['menos, con referencia y sin nombre', 995_000, { reference: 'R1', payer_name: null }, undefined, 70],
    ['menos, con nombre y comprobante', 995_000, {}, { receipt_coherent: true }, 85],
    ['más, con referencia', 1_005_000, { reference: 'R1' }, undefined, 85],
  ])('valor parecido dentro de la tolerancia (%s): nunca queda Verificado', (_n, amount, n, ai, score) => {
    const result = scoreCandidate({
      payment: payment({ ...STRONG, amount: 1_000_000, destination_account: ACCOUNT }),
      notice: notice({ payer_name: 'ANA RUIZ', bank: 'bancolombia', destination_account_last4: '1234', amount, ...n }),
      ambiguous: false,
      settings: settings({ amount_tolerance_pct: 0.5 }),
      ...(ai ? { ai: { receipt_reference: null, fraud: false, reused: false, scheduled: false, ...ai } } : {}),
    });
    expect(result).toMatchObject({ score, band: 'review' });
    expect(result.breakdown!.conclusion).toContain('El valor es parecido, pero no exacto.');
  });

  it('la referencia ayuda poco: a más de una hora, 75 sin ella y 85 con ella (QUI-1464)', () => {
    const late = { occurred_at: at(61) };
    expect(run({ receipt_reference: 'R1' }, late)).toMatchObject({ score: 75, band: 'review' });
    expect(run({ receipt_reference: 'R1' }, { ...late, reference: 'R1' })).toMatchObject({ score: 85, band: 'verified' });
  });

  it('la referencia que falta solo se nombra si ese banco la puede enviar', () => {
    expect(item(run({}, { bank: 'davivienda', destination_account_last4: '1234' }), 'reference')).toMatchObject({
      state: 'neutral', text: 'Referencia: No viene en el aviso', max: 10,
    });
  });

  it('el comprobante dice otro valor: nunca Verificado, y muestra los dos (QUI-1464)', () => {
    const result = run({}, {}, false, { receipt_read: true, receipt_amount: 10_000 });
    expect(result).toMatchObject({ score: 100, band: 'review' });
    const text = 'El comprobante dice $10.000 y el aviso del banco $100.000';
    expect(item(result, 'receipt')).toMatchObject({ state: 'against', text, points: 0 });
    expect(result.breakdown!.conclusion).toContain(`${text}.`);
    expect(result.explanation).toContain('el comprobante dice $10.000');
    // Con el mismo valor, o sin poder leerlo, no estorba.
    for (const receipt_amount of [100_000, null]) {
      expect(run({}, {}, false, { receipt_read: true, receipt_amount })).toMatchObject({ score: 100, band: 'verified' });
    }
  });

  it('Nequi nunca envía la cuenta: no sale como faltante, pero la confirma una persona', () => {
    const result = run({ destination_account: { last4: '1234', bank: 'Nequi' } }, { bank: 'nequi', destination_account_last4: null });
    expect(result.band).toBe('review');
    expect(item(result, 'account')).toMatchObject({ state: 'neutral', points: 0 });
    expect(result.breakdown!.conclusion).toContain('Confirma tú la cuenta: Nequi no la envía.');
    expect(result.breakdown!.conclusion).not.toContain('Falta comprobar la cuenta');
  });

  it('banco de la cuenta sin reconocer (nombre del titular): la cuenta basta y sugiere escribir el banco', () => {
    const result = run({ destination_account: { last4: '1234', bank: 'Ana Ruiz' } });
    expect(result.score).toBe(100);
    expect(item(result, 'account')).toMatchObject({ state: 'ok', points: 25 });
    expect(item(result, 'account').text).toContain('elige el banco de la cuenta');
  });

  it.each(['Davivienda Miami', 'Banco del Exterior'])('«Otro» (%s) es neutro: no resta ni invita a elegir el banco', (bank) => {
    const result = run({ destination_account: { last4: '1234', bank, bank_code: 'otro' } });
    expect(result.score).toBe(100);
    expect(item(result, 'account')).toMatchObject({ state: 'ok', points: 25, text: 'El dinero llegó a tu cuenta de destino' });
  });

  it('nombre o referencia en ambos lados y distintos: se muestra, sin restar', () => {
    const result = run({ customer_name: 'Luis Mora', receipt_reference: 'A1' }, { reference: 'B2' });
    expect(result.score).toBe(100);
    expect(item(result, 'payer_name').state).toBe('against');
    expect(item(result, 'reference').state).toBe('against');
    expect(result.breakdown!.conclusion).toContain('No coincide el nombre y la referencia.');
  });

  it('los refuerzos no pasan de 100 ni tapan el fraude: siempre resta 30', () => {
    const all = { receipt_coherent: true };
    const same = { customer_name: 'Ana Ruiz', receipt_reference: 'R1' };
    expect(run(same, { reference: 'R1' }, false, all).score).toBe(100);
    expect(run(same, { reference: 'R1' }, false, { ...all, fraud: true })).toMatchObject({ score: 70, band: 'review' });
  });

  it('la IA sola no verifica: sin valor, hora ni cuenta, un comprobante coherente no alcanza', () => {
    const result = run({ destination_account: null }, { amount: 99000, occurred_at: at(300) }, false, { receipt_coherent: true });
    expect(result).toMatchObject({ score: 20, band: 'no_match' });
  });

  it('la lista suma lo mismo que el puntaje', () => {
    for (const result of [run(), run({}, { occurred_at: at(30) }), run({}, {}, true), run({ destination_account: null })]) {
      expect(result.breakdown!.items.reduce((sum, i) => sum + i.points, 0)).toBe(result.score);
    }
  });
});
