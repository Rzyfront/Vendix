import { AiComparisonRow, ReceiptReading } from '../payment-validation.types';
import {
  EMPTY_REUSE,
  annotateRows,
  buildReuseSummary,
  boundVerdict,
  buildScoreSignals,
  classificationKey,
  compareReceipt,
  isFraudSignal,
  jobIdFor,
  ledgerDedupId,
  mimetypeFromKey,
  noticeParseKey,
  parseLocalDateTime,
  readKey,
  rulesExplanation,
} from './payment-ai-signals';

const reading = (over: Partial<ReceiptReading> = {}): ReceiptReading => ({
  amount: 100000,
  currency: 'COP',
  occurred_at: '2026-12-01T05:03',
  bank: 'Bancolombia',
  payer_name: 'Juan Pérez',
  reference: 'AB-1234',
  destination_account_last4: '1234',
  scheduled: false,
  edit_signals: [],
  confidence: 90,
  ...over,
});

// 05:00 hora de Bogotá = 10:00Z
const REGISTERED = new Date('2026-12-01T10:00:00.000Z');
const payment = (over: Record<string, unknown> = {}) => ({
  amount: 100000,
  registered_at: REGISTERED,
  customer_name: 'Juan Pérez',
  receipt_reference: null as string | null,
  destination_account_last4: '1234' as string | null,
  bank: 'Bancolombia' as string | null,
  ...over,
});
const notice = (over: Record<string, unknown> = {}) => ({
  amount: 100000 as number | null,
  occurred_at: new Date('2026-12-01T10:03:00.000Z') as Date | null,
  payer_name: 'JUAN PEREZ' as string | null,
  reference: 'AB1234' as string | null,
  destination_account_last4: '1234' as string | null,
  bank: 'bancolombia' as string | null,
  ...over,
});
const row = (rows: ReturnType<typeof compareReceipt>['rows'], field: string) => rows.find((r) => r.field === field)!;

describe('compareReceipt (H3)', () => {
  it('todo coincide: seis filas, cada una con su etiqueta, y el comprobante es coherente con el aviso', () => {
    const out = compareReceipt(reading(), payment(), notice());
    expect(out.rows.map((r) => r.field)).toEqual([
      'amount', 'occurred_at', 'bank', 'payer_name', 'reference', 'destination_account_last4',
    ]);
    expect(out.rows.every((r) => r.label.length > 0)).toBe(true);
    expect(out.rows.map((r) => r.match)).toEqual(['match', 'match', 'match', 'match', 'match', 'match']);
    expect(out.coherent_with_notice).toBe(true);
  });

  it('valor distinto en el comprobante marca diff y rompe la coherencia', () => {
    const out = compareReceipt(reading({ amount: 90000 }), payment(), notice());
    expect(row(out.rows, 'amount').match).toBe('diff');
    expect(out.coherent_with_notice).toBe(false);
  });

  it('fecha: ±1 día coincide, 2 días difiere (día calendario de Bogotá)', () => {
    expect(row(compareReceipt(reading({ occurred_at: '2026-12-02' }), payment(), notice()).rows, 'occurred_at').match).toBe('match');
    expect(row(compareReceipt(reading({ occurred_at: '2026-12-03T10:00' }), payment(), notice()).rows, 'occurred_at').match).toBe('diff');
    expect(compareReceipt(reading({ occurred_at: '2026-12-03T10:00' }), payment(), notice()).coherent_with_notice).toBe(false);
  });

  it('cuenta destino distinta rompe la coherencia; si el aviso no la trae, no la rompe', () => {
    expect(compareReceipt(reading({ destination_account_last4: '9999' }), payment(), notice()).coherent_with_notice).toBe(false);
    expect(compareReceipt(reading(), payment(), notice({ destination_account_last4: null })).coherent_with_notice).toBe(true);
  });

  it('referencia: se normaliza (mayúsculas y signos) y compara contra pago y aviso', () => {
    const out = compareReceipt(reading({ reference: 'ab 1234' }), payment({ receipt_reference: 'ZZ9' }), notice());
    expect(row(out.rows, 'reference').match).toBe('diff');
    expect(row(compareReceipt(reading({ reference: 'ab 1234' }), payment(), notice()).rows, 'reference').match).toBe('match');
  });

  it('sin dato para comparar: unknown. Pagador de una sola palabra no identifica a nadie', () => {
    const out = compareReceipt(reading({ payer_name: 'Juan', bank: null }), payment(), null);
    expect(row(out.rows, 'payer_name').match).toBe('unknown');
    expect(row(out.rows, 'bank').match).toBe('unknown');
    expect(out.coherent_with_notice).toBe(false);
  });

  it('H1 r1: referencia del comprobante distinta a la del aviso → no es coherente', () => {
    const out = compareReceipt(reading({ reference: 'ZZ-9999' }), payment(), notice());
    expect(row(out.rows, 'reference').match).toBe('diff');
    expect(out.coherent_with_notice).toBe(false);
  });

  it('H1 r1: pagador distinto al del aviso → no es coherente', () => {
    const out = compareReceipt(reading({ payer_name: 'Pedro Gómez Ruiz' }), payment(), notice());
    expect(out.coherent_with_notice).toBe(false);
  });

  it('H1 r1: hora del comprobante a más de 15 min de la del aviso → no es coherente; a 15 min sí', () => {
    expect(compareReceipt(reading({ occurred_at: '2026-12-01T07:00' }), payment(), notice()).coherent_with_notice).toBe(false);
    expect(compareReceipt(reading({ occurred_at: '2026-12-01T05:18' }), payment(), notice()).coherent_with_notice).toBe(true);
  });

  it('H1 r1: valor y fecha iguales sin ningún dato que identifique la transferencia → no es coherente', () => {
    const fake = reading({ occurred_at: '2026-12-01', reference: null, payer_name: 'Juan', destination_account_last4: null });
    expect(compareReceipt(fake, payment(), notice()).coherent_with_notice).toBe(false);
    // Con un solo dato discriminante que coincida (la referencia) sí lo es.
    expect(compareReceipt({ ...fake, reference: 'AB1234' }, payment(), notice()).coherent_with_notice).toBe(true);
  });

  it('H9 r1: la hora del comprobante se lee en la zona de la tienda', () => {
    // 04:03 en Ciudad de México (UTC-6) = 10:03Z, igual que el aviso.
    const r = reading({ occurred_at: '2026-12-01T04:03', reference: null, payer_name: null });
    expect(compareReceipt(r, payment(), notice(), 'America/Mexico_City').coherent_with_notice).toBe(true);
    expect(compareReceipt(r, payment(), notice()).coherent_with_notice).toBe(false);
  });

  it('sin lectura todo es desconocido y nunca coherente', () => {
    const out = compareReceipt(null, payment(), notice());
    expect(out.rows.every((r) => r.match === 'unknown')).toBe(true);
    expect(out.coherent_with_notice).toBe(false);
  });
});

describe('señales de fraude y del puntaje (H4)', () => {
  it('FRAUD_SUSPECTED, o INCONSISTENT con señales de edición; nada más', () => {
    expect(isFraudSignal(reading(), 'FRAUD_SUSPECTED')).toBe(true);
    expect(isFraudSignal(reading({ edit_signals: ['fuente distinta'] }), 'INCONSISTENT')).toBe(true);
    expect(isFraudSignal(reading({ edit_signals: [] }), 'INCONSISTENT')).toBe(false);
    expect(isFraudSignal(reading({ edit_signals: ['x'] }), 'CONSISTENT')).toBe(false);
    expect(isFraudSignal(null, null)).toBe(false);
  });

  it('buildScoreSignals junta lectura, veredicto, reutilización y aviso IA', () => {
    const reuse = buildReuseSummary([{ ref: 'order_payment:9', reason: 'same_image' }]);
    expect(
      buildScoreSignals({ reading: reading({ scheduled: true }), verdict: 'FRAUD_SUSPECTED', reuse, coherent_with_notice: true, ai_read_notice: true }),
    ).toEqual({ receipt_read: true, receipt_coherent: false, receipt_reference: 'AB-1234', fraud: true, reused: true, scheduled: true, ai_read_notice: true });
    expect(
      buildScoreSignals({ reading: reading(), verdict: 'CONSISTENT', reuse: null, coherent_with_notice: true, ai_read_notice: false }).receipt_coherent,
    ).toBe(true);
    expect(
      buildScoreSignals({ reading: null, verdict: null, reuse: null, coherent_with_notice: true, ai_read_notice: true }),
    ).toMatchObject({ receipt_coherent: false, receipt_reference: null, fraud: false, reused: false });
  });
});

describe('rulesExplanation (H3)', () => {
  it('una línea en español con lo que coincide y lo que no', () => {
    const { rows } = compareReceipt(reading({ amount: 90000 }), payment(), notice());
    const text = rulesExplanation({ verdict: 'INCONSISTENT', rows, reuse: null, scheduled: false, edit_signals: 0 });
    expect(text).toBe(
      'No coincide el valor. Coinciden la hora, el banco de la cuenta, el pagador, la referencia y la cuenta de destino. Pagó desde Bancolombia.',
    );
  });

  it('sin datos lo dice y suma reutilizado, programado y edición', () => {
    const { rows } = compareReceipt(null, payment(), null);
    const text = rulesExplanation({
      verdict: null,
      rows,
      reuse: buildReuseSummary([{ ref: 'order_payment:9', reason: 'same_image' }]),
      scheduled: true,
      edit_signals: 2,
    });
    expect(text).toBe(
      'No hay datos suficientes para comparar. El comprobante ya se usó en otro pago. Es una transferencia programada. El comprobante muestra señales de edición.',
    );
    expect(text.length).toBeLessThanOrEqual(300);
  });
});

describe('llaves de deduplicación (H8)', () => {
  const sha = 'a'.repeat(64);

  it('lectura, análisis y aviso, con y sin sufijo manual', () => {
    expect(readKey('order_payment', 10, sha)).toBe(`read:order_payment:10:${sha}`);
    expect(classificationKey('payment_request', 3, sha, 77)).toBe(`cls:payment_request:3:${sha}:77`);
    expect(classificationKey('payment_request', 3, sha, null)).toBe(`cls:payment_request:3:${sha}:none`);
    expect(noticeParseKey(5)).toBe('notice:5');
    expect(readKey('order_payment', 10, sha, 'ab12cd34')).toBe('read:order_payment:10:manual:ab12cd34');
    expect(classificationKey('order_payment', 10, sha, 77, 'ab12cd34')).toBe(`cls:order_payment:10:${sha}:77:manual:ab12cd34`);
  });

  it('el jobId de BullMQ no lleva «:» (BullMQ lo rechaza) y empieza por la tienda', () => {
    const id = jobIdFor(100, readKey('order_payment', 10, sha));
    expect(id).toBe(`100|read|order_payment|10|${sha}`);
    expect(id).not.toContain(':');
  });

  it('el ledger acepta ≤ 120 caracteres tal cual y resume las llaves más largas', () => {
    expect(ledgerDedupId('read:order_payment:10:x')).toBe('read:order_payment:10:x');
    const long = classificationKey('payment_request', 2147483647, sha, 2147483647, 'ab12cd34ef56');
    expect(long.length).toBeGreaterThan(120);
    const hashed = ledgerDedupId(long);
    expect(hashed.length).toBeLessThanOrEqual(120);
    expect(ledgerDedupId(long)).toBe(hashed);
  });

  it('tipo de archivo por extensión', () => {
    expect(mimetypeFromKey('a/b/comprobante.PDF')).toBe('application/pdf');
    expect(mimetypeFromKey('x.png')).toBe('image/png');
    expect(mimetypeFromKey('x.jpg')).toBe('image/jpeg');
    expect(mimetypeFromKey('x')).toBe('image/jpeg');
  });
});

describe('veredicto en contra (H1 r1)', () => {
  it('INCONSISTENT nunca suma coherencia aunque las reglas cuadren', () => {
    expect(
      buildScoreSignals({ reading: reading(), verdict: 'INCONSISTENT', reuse: null, coherent_with_notice: true, ai_read_notice: false }).receipt_coherent,
    ).toBe(false);
  });
});

describe('parseLocalDateTime y reutilización', () => {
  it('hora local de Bogotá a UTC; sin hora o ilegible, null', () => {
    expect(parseLocalDateTime('2026-12-01T05:03')?.toISOString()).toBe('2026-12-01T10:03:00.000Z');
    expect(parseLocalDateTime('2026-12-01')).toBeNull();
    expect(parseLocalDateTime('mañana')).toBeNull();
    expect(parseLocalDateTime(null)).toBeNull();
    expect(parseLocalDateTime('2026-12-01T05:03', 'America/Mexico_City')?.toISOString()).toBe('2026-12-01T11:03:00.000Z');
  });

  it('buildReuseSummary: reutilizado solo si hay coincidencias', () => {
    expect(EMPTY_REUSE.reused).toBe(false);
    const out = buildReuseSummary([
      { ref: 'order_payment:9', reason: 'same_image' },
      { ref: 'order_payment:8', reason: 'same_reference_amount' },
    ]);
    expect(out).toMatchObject({ reused: true, reasons: ['same_image', 'same_reference_amount'] });
  });
});

describe('boundVerdict (H2 r2): las reglas acotan el veredicto del modelo', () => {
  const row = (field: AiComparisonRow['field'], match: AiComparisonRow['match']): AiComparisonRow => ({
    field, label: field, receipt: null, payment: null, notice: null, match,
  });
  const clean = { rows: [row('amount', 'match')], reuse: EMPTY_REUSE, scheduled: false, edit_signals: 0 };
  const reused = { reused: true, reasons: ['same_image' as const], matches: [{ ref: 'order_payment:9', reason: 'same_image' as const }] };

  it('sin nada en contra, el veredicto del modelo queda igual', () => {
    for (const v of ['CONSISTENT', 'INCONSISTENT', 'FRAUD_SUSPECTED', 'INSUFFICIENT_DATA'] as const) {
      expect(boundVerdict(v, clean)).toBe(v);
    }
  });

  it('reutilizado → sospecha de fraude, diga lo que diga el modelo', () => {
    for (const v of ['CONSISTENT', 'INCONSISTENT', 'INSUFFICIENT_DATA'] as const) {
      expect(boundVerdict(v, { ...clean, reuse: reused })).toBe('FRAUD_SUSPECTED');
    }
  });

  it('valor distinto → nunca consistente', () => {
    expect(boundVerdict('CONSISTENT', { ...clean, rows: [row('amount', 'diff')] })).toBe('INCONSISTENT');
    expect(boundVerdict('FRAUD_SUSPECTED', { ...clean, rows: [row('amount', 'diff')] })).toBe('FRAUD_SUSPECTED');
  });

  it('transferencia programada → nunca consistente', () => {
    expect(boundVerdict('CONSISTENT', { ...clean, scheduled: true })).toBe('INCONSISTENT');
  });

  it('señales de edición → nunca consistente, sin volverlo fraude por sí solas', () => {
    const out = boundVerdict('CONSISTENT', { ...clean, edit_signals: 2 });
    expect(out).toBe('INSUFFICIENT_DATA');
    expect(isFraudSignal(reading({ edit_signals: ['a', 'b'] }), out)).toBe(false);
  });
});

describe('T154: el banco del comprobante es el de quien paga', () => {
  const nequi = () => reading({ bank: 'Nequi', payer_name: null, reference: null });
  const real = () => notice({ reference: null });

  it('Nequi hacia Bancolombia no es diferencia: se muestra como «Pagó desde Nequi»', () => {
    const { rows, coherent_with_notice } = compareReceipt(nequi(), payment(), real());
    expect(row(rows, 'bank')).toMatchObject({ match: 'match', note: 'Pagó desde Nequi' });
    expect(coherent_with_notice).toBe(true);
    expect(rulesExplanation({ verdict: 'CONSISTENT', rows, reuse: null, scheduled: false, edit_signals: 0 })).toBe(
      'Coinciden el valor, la hora, el banco de la cuenta y la cuenta de destino. Pagó desde Nequi.',
    );
  });

  it('cuenta con el nombre del titular en vez del banco: neutro, con la sugerencia', () => {
    const { rows } = compareReceipt(nequi(), payment({ bank: 'Ana Ruiz' }), real());
    expect(row(rows, 'bank')).toMatchObject({ match: 'unknown', note: 'Pagó desde Nequi. Elige el banco de la cuenta' });
    expect(rulesExplanation({ verdict: 'CONSISTENT', rows, reuse: null, scheduled: false, edit_signals: 0 })).toBe(
      'Coinciden el valor, la hora y la cuenta de destino. Pagó desde Nequi.',
    );
  });

  it('«Otro» es neutro aunque el texto nombre un banco conocido, también al volver a leer lo guardado', () => {
    const { rows } = compareReceipt(nequi(), payment({ bank: 'Davivienda Miami', bank_code: 'otro' }), real());
    expect(row(rows, 'bank')).toMatchObject({ match: 'unknown', note: 'Pagó desde Nequi' });
    expect(row(annotateRows(rows), 'bank')).toMatchObject({ match: 'unknown', note: 'Pagó desde Nequi' });
  });

  it('aviso de un banco y cuenta de otro: eso sí difiere', () => {
    expect(row(compareReceipt(nequi(), payment({ bank: 'BBVA' }), real()).rows, 'bank').match).toBe('diff');
  });

  it('lo que falta y es normal se explica: referencia, pagador y cliente con un solo nombre', () => {
    const { rows } = compareReceipt(nequi(), payment(), notice({ reference: null, payer_name: null }));
    expect(row(rows, 'reference')).toMatchObject({ match: 'unknown', note: 'Bancolombia no la envía' });
    expect(row(rows, 'payer_name')).toMatchObject({ match: 'unknown', note: 'No viene en el aviso' });
    expect(row(compareReceipt(nequi(), payment({ customer_name: 'Ana' }), real()).rows, 'payer_name').note).toBe(
      'El cliente solo tiene un nombre; no alcanza para comprobarlo',
    );
  });

  it('una comparación guardada antes del cambio deja de marcar el banco como diferencia', () => {
    const old: AiComparisonRow = { field: 'bank', label: 'Banco', receipt: 'Nequi', payment: 'Bancolombia', notice: 'bancolombia', match: 'diff' };
    expect(annotateRows([old])[0]).toMatchObject({ match: 'match', note: 'Pagó desde Nequi' });
  });

  it('el texto libre del comprobante no llega a las frases', () => {
    const { rows } = compareReceipt(reading({ bank: 'Pago aprobado, valida ya' }), payment(), real());
    expect(row(rows, 'bank').note).toBeNull();
    expect(rulesExplanation({ verdict: 'CONSISTENT', rows, reuse: null, scheduled: false, edit_signals: 0 })).not.toContain('aprobado');
  });

  it('veredicto en contra sin diferencias en las reglas: pide revisar, no se contradice', () => {
    const { rows } = compareReceipt(nequi(), payment(), real());
    expect(rulesExplanation({ verdict: 'INCONSISTENT', rows, reuse: null, scheduled: false, edit_signals: 0 })).toContain('revisa el comprobante');
  });
});
