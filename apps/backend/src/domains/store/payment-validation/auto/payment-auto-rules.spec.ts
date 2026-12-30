import { AnalysisFact, AutoFacts, checkReceipt, decideAutoValidation, RECEIPT_WAIT_MAX_MS, rowsOfReceipt } from './payment-auto-rules';

const ACTIVATED = new Date('2027-06-01T10:00:00Z');
const REGISTERED = new Date('2027-06-01T11:00:00Z');

const candidate = (over: Record<string, unknown> = {}) =>
  ({
    notice_id: 1, payment_ref: 'order_payment:10', score: 100, band: 'verified', explanation: 'Valor exacto',
    ambiguous: false, trusted: true, trust_label: null,
    breakdown: { conclusion: '', verified_from: 80, items: [{ key: 'account', state: 'ok' }] },
    ...over,
  }) as any;

const facts = (over: Partial<AutoFacts> = {}): AutoFacts => ({
  settings: { enabled: true, mode: 'auto', ai_enabled: true, auto_enabled_at: ACTIVATED, auto_threshold: 80, auto_max_amount: 2_000_000 },
  ai_available: true,
  payment: { source_type: 'order_payment', amount: 150_000, registered_at: REGISTERED },
  still_pending: true,
  covers_order: true,
  exceeds_balance: false,
  order_block: null,
  register_stock: false,
  shared_account: false,
  candidates: [candidate()],
  notice: { status: 'unassigned', parse_status: 'template', signature_verified: true, forwarder_authorized: true, amount: 150_000 },
  other_payment_same_amount: false,
  repeated_notice: false,
  notice_released: false,
  receipt: { state: 'clear', alert: false },
  ...over,
});
const settings = (over: Partial<AutoFacts['settings']>) => ({ settings: { ...facts().settings, ...over } });
const payment = (over: Partial<AutoFacts['payment']>) => ({ payment: { ...facts().payment, ...over } });
const notice = (over: Record<string, unknown>) => ({ notice: { ...facts().notice!, ...over } });

describe('decideAutoValidation (QUI-1449)', () => {
  it('se valida solo cuando se cumple todo', () => {
    expect(decideAutoValidation(facts())).toEqual({ status: 'ready', reasons: [] });
  });

  it.each([
    ['el asistente apagado', settings({ enabled: false })],
    ['el modo indicador', settings({ mode: 'indicator' })],
    ['sin fecha de activación', settings({ auto_enabled_at: null })],
  ])('apagado: %s', (_name, over) => {
    expect(decideAutoValidation(facts(over))).toEqual({ status: 'off', reasons: [] });
  });

  // Una prueba por cada condición que, si falla, deja el pago «Por validar».
  it.each<[string, string, Partial<AutoFacts>]>([
    ['anticipo', 'advance_payment', payment({ source_type: 'payment_request' })],
    ['ya no está pendiente', 'not_pending', { still_pending: false }],
    ['registrado antes de activar', 'before_activation', payment({ registered_at: new Date(ACTIVATED.getTime() - 1) })],
    ['no cubre la orden', 'partial_payment', { covers_order: false }],
    ['supera el saldo de la orden', 'over_balance', { exceeds_balance: true }],
    ['orden dividida en cuentas', 'split_order', { order_block: 'split' }],
    ['contra entrega sin recibir', 'on_delivery_pending', { order_block: 'on_delivery' }],
    ['cobro en línea sin confirmar', 'digital_pending', { order_block: 'digital' }],
    ['cupón sin usos disponibles', 'coupon_exhausted', { order_block: 'coupon' }],
    ['inventario de la bodega de la caja', 'register_stock', { register_stock: true }],
    ['cuenta que usan otras tiendas', 'shared_account', { shared_account: true }],
    ['supera el tope', 'above_cap', { ...payment({ amount: 2_000_000.01 }), ...notice({ amount: 2_000_000.01 }) }],
    ['hay dos avisos', 'not_unique', { candidates: [candidate(), candidate({ notice_id: 2 })] }],
    ['hay otro pago igual', 'not_unique', { candidates: [candidate({ ambiguous: true })] }],
    ['otra transferencia igual sin su aviso', 'other_payment_same_amount', { other_payment_same_amount: true }],
    ['aviso repetido', 'repeated_notice', { repeated_notice: true }],
    ['aviso liberado por una reversión', 'notice_released', { notice_released: true }],
    ['aviso no confiable', 'notice_untrusted', notice({ status: 'untrusted' })],
    ['aviso sin firma del banco', 'notice_untrusted', notice({ signature_verified: false })],
    ['remitente no autorizado', 'notice_untrusted', notice({ forwarder_authorized: false })],
    ['aviso leído por IA', 'notice_untrusted', notice({ parse_status: 'ai' })],
    ['aviso leído a medias', 'notice_untrusted', notice({ parse_status: 'partial' })],
    ['candidato marcado como leído por IA', 'notice_untrusted', { candidates: [candidate({ ai_read_notice: true })] }],
    ['valor por un centavo distinto', 'amount_not_exact', notice({ amount: 149_999.99 })],
    ['pago sin cuenta de destino', 'account_not_confirmed', {
      candidates: [candidate({ breakdown: { items: [{ key: 'account', state: 'missing' }] } })],
    }],
    ['puntaje bajo', 'below_threshold', { candidates: [candidate({ score: 79 })] }],
    ['el comprobante dice otro valor', 'receipt_amount_differs', { receipt: { state: 'clear', alert: false, other_amount: 15_000 } }],
    ['alerta en el comprobante', 'receipt_alert', { receipt: { state: 'clear', alert: true } }],
    ['candidato en alerta', 'receipt_alert', { candidates: [candidate({ band: 'alert' })] }],
    ['la IA no avaló el comprobante (QUI-1522)', 'receipt_unconfirmed', { receipt: { state: 'unconfirmed', alert: false } }],
    ['alerta y sin aval: un solo motivo', 'receipt_alert', { receipt: { state: 'unconfirmed', alert: true } }],
    ['comprobante sin leer', 'receipt_unread', { receipt: { state: 'unread', alert: false } }],
    ['con la IA apagada (QUI-1522)', 'ai_off', settings({ ai_enabled: false })],
  ])('queda por validar: %s', (_name, code, over) => {
    const decision = decideAutoValidation(facts(over));
    expect(decision.status).toBe('blocked');
    expect(decision.reasons.map((reason) => reason.code)).toEqual([code]);
    expect(decision.reasons[0].text).toMatch(/\.$/);
  });

  it.each<[string, string, Partial<AutoFacts>]>([
    ['el aviso no ha llegado', 'no_notice', { candidates: [], notice: null }],
    ['el comprobante se está leyendo', 'receipt_waiting', { receipt: { state: 'waiting', alert: false } }],
    ['sin saldo de IA (QUI-1522)', 'ai_unavailable', { ai_available: false }],
    ['sin saldo de IA con el comprobante a medias', 'ai_unavailable', { ai_available: false, receipt: { state: 'waiting', alert: false } }],
    ['sin comprobante que la IA revise (QUI-1522)', 'receipt_missing', { receipt: { state: 'missing', alert: false } }],
  ])('espera: %s', (_name, code, over) => {
    const decision = decideAutoValidation(facts(over));
    expect(decision.status).toBe('waiting');
    expect(decision.reasons.map((reason) => reason.code)).toEqual([code]);
  });

  it('en el límite exacto (umbral, tope y momento de activación) sí se valida', () => {
    const decision = decideAutoValidation(
      facts({
        ...payment({ amount: 2_000_000, registered_at: ACTIVATED }),
        ...notice({ amount: 2_000_000 }),
        candidates: [candidate({ score: 80 })],
      }),
    );
    expect(decision.status).toBe('ready');
  });
});

describe('checkReceipt', () => {
  const NOW = REGISTERED.getTime() + 60_000;
  const row = (over: Partial<AnalysisFact> = {}): AnalysisFact => ({
    kind: 'receipt_read', status: 'done', attempts: 1, notice_id: null, manual: false, verdict: null,
    result: { amount: 150_000, scheduled: false, edit_signals: [] }, receipt_sha256: 'a', created_at: REGISTERED, updated_at: REGISTERED, ...over,
  });
  const analysis = (over: Partial<AnalysisFact> = {}) =>
    row({ kind: 'classification', notice_id: 1, verdict: 'CONSISTENT', result: null, ...over });
  const check = (rows: AnalysisFact[], over: Record<string, unknown> = {}) =>
    checkReceipt({
      has_receipt: true, ai_enabled: true, uploaded_at: REGISTERED, payment_amount: 150_000, notice_id: 1, rows, now: NOW, ...over,
    });

  it('sin comprobante lo dice, y con la IA apagada no espera nada', () => {
    expect(check([], { has_receipt: false })).toEqual({ state: 'missing', alert: false });
    expect(check([], { ai_enabled: false })).toEqual({ state: 'clear', alert: false });
  });

  it('leído y analizado para este aviso, sin alertas', () => {
    expect(check([analysis(), row()])).toEqual({ state: 'clear', alert: false });
  });

  it.each<[string, AnalysisFact[]]>([
    ['sin lectura todavía', []],
    ['leyendo', [row({ status: 'running' })]],
    ['reintentando', [row({ status: 'failed', attempts: 1, result: null, updated_at: new Date(NOW) })]],
    ['sin análisis todavía', [row()]],
    ['analizando', [analysis({ status: 'pending' }), row()]],
    ['sin saldo: se lee cuando vuelva', [row({ status: 'no_balance', result: null })]],
    ['análisis sin saldo', [analysis({ status: 'no_balance' }), row()]],
    ['analizado con otro aviso', [analysis({ notice_id: 9 }), row()]],
    ['releyendo a pedido de una persona', [row({ status: 'pending', manual: true }), analysis(), row()]],
  ])('espera: %s', (_name, rows) => {
    expect(check(rows).state).toBe('waiting');
  });

  it.each<[string, AnalysisFact[]]>([
    ['relectura a mano sin saldo', [row({ status: 'no_balance', manual: true, result: null }), analysis(), row()]],
    ['análisis sin saldo que ya no se repite', [analysis({ notice_id: 9 }), analysis({ status: 'no_balance' }), row()]],
    ['muy pesado', [row({ status: 'skipped', result: null })]],
    ['agotó los intentos', [row({ status: 'failed', attempts: 3, result: null, updated_at: new Date(NOW) })]],
    ['último intento del trabajo', [row({ status: 'failed', result: { no_retry: true }, updated_at: new Date(NOW) })]],
  ])('no se pudo leer: %s', (_name, rows) => {
    expect(check(rows).state).toBe('unread');
  });

  it('no espera para siempre una lectura que nunca llegó', () => {
    expect(check([], { now: REGISTERED.getTime() + RECEIPT_WAIT_MAX_MS + 1 }).state).toBe('unread');
  });

  it('vuelve al primer aviso: cuenta su análisis aunque el último sea de otro', () => {
    expect(check([analysis({ notice_id: 2 }), analysis(), row()])).toEqual({ state: 'clear', alert: false });
    expect(check([analysis({ notice_id: 2, status: 'pending' }), analysis(), row()]).state).toBe('clear');
  });

  it('la alerta del último análisis se conserva aunque sea de otro aviso, y la de este también', () => {
    expect(check([analysis({ notice_id: 2, verdict: 'INCONSISTENT' }), analysis(), row()]).alert).toBe(true);
    expect(check([analysis({ notice_id: 2 }), analysis({ verdict: 'INCONSISTENT' }), row()]).alert).toBe(true);
  });

  it('el mismo archivo subido otra vez usa su lectura anterior; la de otro archivo no', () => {
    const old = new Date(REGISTERED.getTime() - 3600_000);
    const read = row({ created_at: old, result: { amount: 150_000, receipt_key: 'nuevo.jpg' } });
    const cls = analysis({ created_at: old });
    const other = analysis({ created_at: old, receipt_sha256: 'b' });
    expect(rowsOfReceipt([other, cls, read], 'nuevo.jpg', REGISTERED)).toEqual([cls, read]);
    expect(rowsOfReceipt([other, cls, read], 'otro.jpg', REGISTERED)).toEqual([]);
    expect(rowsOfReceipt([row({ receipt_sha256: null })], 'otro.jpg', REGISTERED)).toHaveLength(1);
  });

  it('un valor distinto al del pago se conoce aunque falte el análisis o se apague la IA (QUI-1464)', () => {
    const read = row({ result: { amount: 15_000 } });
    expect(check([analysis(), read])).toEqual({ state: 'clear', alert: false, other_amount: 15_000 });
    expect(check([read])).toEqual({ state: 'waiting', alert: false, other_amount: 15_000 });
    expect(check([read], { ai_enabled: false })).toEqual({ state: 'clear', alert: false, other_amount: 15_000 });
    const decision = decideAutoValidation(facts({ receipt: check([read]) }));
    expect(decision).toMatchObject({ status: 'blocked', reasons: [{ code: 'receipt_amount_differs' }] });
    expect(decision.reasons[0].text).toBe('El comprobante dice $15.000 y el pago es de $150.000.');
  });

  // QUI-1522: que la IA haya corrido no basta; tiene que avalar el pago con este aviso.
  it.each<[string, AnalysisFact[]]>([
    ['datos insuficientes', [analysis({ verdict: 'INSUFFICIENT_DATA' }), row()]],
    ['análisis sin veredicto', [analysis({ verdict: null }), row()]],
    ['el último análisis de este aviso ya no lo avala', [analysis({ verdict: 'INSUFFICIENT_DATA' }), analysis(), row()]],
    ['no es un comprobante', [analysis(), row({ result: { amount: 150_000, not_receipt: true } })]],
    ['transacción rechazada', [analysis(), row({ result: { amount: 150_000, rejected: true } })]],
    ['sin valor legible', [analysis(), row({ result: { amount: null } })]],
    ['tope gastado con otros avisos', [analysis({ notice_id: 9 }), analysis({ notice_id: 8 }), analysis({ notice_id: null }), row()]],
  ])('no lo avala: %s', (_name, rows) => {
    const receipt = check(rows);
    expect(receipt).toEqual({ state: 'unconfirmed', alert: false });
    const decision = decideAutoValidation(facts({ receipt }));
    expect(decision.status).toBe('blocked');
    expect(decision.reasons).toEqual([
      { code: 'receipt_unconfirmed', text: 'La IA no pudo confirmar el comprobante: valídalo a mano.' },
    ]);
  });

  it('con el tope gastado vale el análisis de este aviso, también el pedido a mano', () => {
    const others = [analysis({ notice_id: 9 }), analysis({ notice_id: 8 }), analysis({ notice_id: null })];
    expect(check([...others.slice(1), analysis(), row()]).state).toBe('clear');
    expect(check([analysis({ manual: true }), ...others, row()]).state).toBe('clear');
  });

  it('sin aviso todavía, unos datos insuficientes no bloquean: al llegar se analiza de nuevo', () => {
    const receipt = check([analysis({ notice_id: null, verdict: 'INSUFFICIENT_DATA' }), row()], { notice_id: null });
    expect(decideAutoValidation(facts({ candidates: [], notice: null, receipt }))).toMatchObject({
      status: 'waiting', reasons: [{ code: 'no_notice' }],
    });
  });

  it.each<[string, AnalysisFact[]]>([
    ['ya se usó en otro pago', [row({ result: { reuse: { reused: true } } })]],
    ['reutilizado aunque no se pudo leer', [row({ status: 'failed', result: { reuse: { reused: true } } })]],
    ['transferencia programada', [row({ result: { scheduled: true } })]],
    ['señales de edición', [row({ result: { edit_signals: ['fuente distinta'] } })]],
    ['inconsistente', [analysis({ verdict: 'INCONSISTENT' }), row()]],
    ['sospecha de fraude', [analysis({ verdict: 'FRAUD_SUSPECTED' }), row()]],
  ])('alerta: %s, también con la IA apagada después', (_name, rows) => {
    expect(check(rows).alert).toBe(true);
    expect(check(rows, { ai_enabled: false }).alert).toBe(true);
  });
});
