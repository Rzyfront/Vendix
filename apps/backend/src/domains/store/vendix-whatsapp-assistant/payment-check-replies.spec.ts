import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { RequestContextService } from '../../../common/context/request-context.service';
import { CHOICE, readChoice, readCommand, readSpokenAmount } from './assistant-commands';
import { PaymentCheckReplies } from './payment-check-replies.service';

const NORTE = { id: 1, name: 'Tienda Norte' };
const MESA = { payment_ref: 'order_payment:5', order_label: 'Mesa 12', amount: 45000, registered_at: '2027-01-05T20:30:00Z' };
const ANTICIPO = { ...MESA, payment_ref: 'payment_request:6', order_label: 'Anticipo #6' };
const CONFIRMED = { outcome: 'answered', check_id: 9, status: 'confirmed', can_apply: true, sale_options: [MESA] };
const ALL = ['store:payments:check', 'store:payments:validate'];

function build(options: { result?: unknown; permissions?: string[]; approvals_on?: boolean; linked?: boolean; stores?: object[] } = {}) {
  const { result = CONFIRMED, permissions = ALL, approvals_on = true, linked = true, stores = [NORTE] } = options;
  const checks = {
    check: jest.fn().mockResolvedValue(result),
    pick: jest.fn().mockResolvedValue(CONFIRMED),
    get: jest.fn().mockResolvedValue(result),
    describe: jest.fn().mockResolvedValue('✅ Confirmado'),
  };
  const media = { downloadReceipt: jest.fn().mockResolvedValue({ status: 'ok', content: Buffer.from('x'), mimetype: 'image/jpeg' }) };
  const attachments = { store: jest.fn().mockResolvedValue({ attachment_id: 'att_4' }) };
  const sender = { reply: jest.fn().mockResolvedValue({ status: 'sent' }) };
  const service = new PaymentCheckReplies(
    { platform_whatsapp_links: { findFirst: async () => (linked ? { id: 7, phone: '+573000000001' } : null) } } as never,
    {
      approvalsOn: async () => approvals_on,
      storesFor: async () => stores,
      context: async (user_id: number, store_id: number) => ({ user_id, store_id, permissions }),
    } as never,
    sender as never,
    media as never,
    attachments as never,
    checks as never,
    {} as never,
  );
  const inside = <T>(fn: () => Promise<T>) => RequestContextService.runIsolated({ store_id: 1, user_id: 9, permissions } as never, fn);
  return {
    checks, media, attachments, sender,
    photo: () => inside(() => service.byPhoto(NORTE, '987')),
    amount: (value: number | null) => inside(() => service.byAmount(NORTE, value)),
    pick: () => inside(() => service.byPick(NORTE, 9, 3)),
    settle: (channel = 'whatsapp') => service.onSettled({ check_id: 9, store_id: 1, user_id: 9, channel, answer: {} } as never),
  };
}

describe('preguntar por un pago con palabras', () => {
  it.each([
    ['¿Entraron 45 mil hace un momento?', 45000],
    ['ya llegaron $45.000', 45000],
    ['Oye, cayó 1,2 millones?', 1200000],
    ['entró una transferencia de 80000 pesos', 80000],
    ['¿entraron 45000 hace un momento?', 45000],
    ['¿llegaron 45 mil de Rosa?', 45000],
    ['Confírmame este pago', null],
    ['¿Ya entró la plata?', null],
  ])('«%s»', (text, amount) => expect(readCommand(text)).toEqual({ kind: 'payment', amount }));

  it.each([
    '¿Cuántos pedidos entraron hoy?', '¿Entraron 45 mil ayer?', 'llegaron 45 unidades', 'llegaron 2000 vasos', 'ya llegaron las 1.500 servilletas', 'llegaron 45 mil tapas', 'cuánto entró', '¿llegó la mercancía de 45.000?',
    '¿entró el pago de 3001234567?', 'llegó la transferencia del 310 456 7890', 'llegó la plata del +57 3104567890',
    'llegó el pago de la orden 10432', 'entró el pago de la factura 20451', 'entró el pago de la mesa 1204',
  ])('«%s» la entiende Vex', (text) => expect(readCommand(text).kind).toBe('ask'));

  it('un valor dudoso no se adivina', () => {
    expect(readSpokenAmount('45 mil 500')).toBeNull();
    expect(readSpokenAmount('$45.000,50')).toBeNull();
    expect(readSpokenAmount('hola')).toBeNull();
    for (const phone of ['3001234567', '300 123 4567', '300-1234567']) expect(readSpokenAmount(phone)).toBeNull();
  });

  it('los botones vuelven con lo que se eligió', () => {
    expect(readChoice(CHOICE.pickPayment(9, 3))).toEqual({ kind: 'payment_pick', check_id: 9, notice_id: 3 });
    expect(readChoice(CHOICE.applyPayment(9, 'order_payment:5'))).toEqual({ kind: 'payment_apply', check_id: 9, payment_ref: 'order_payment:5' });
    expect(readChoice(CHOICE.applyPayment(9, 'payment_request:6'))).toEqual({ kind: 'payment_apply', check_id: 9, payment_ref: 'payment_request:6' });
    for (const id of ['wa:pay-apply:0_o5', 'wa:pay-apply:9_x5', 'wa:pay-pick:abc_1', 'wa:pay-pick:0_1']) expect(readChoice(id)).toBeNull();
  });
});

describe('PaymentCheckReplies', () => {
  it('una foto se consulta directo y ofrece aplicarla', async () => {
    const t = build();
    const reply = await t.photo();
    expect(t.checks.check).toHaveBeenCalledWith({ channel: 'whatsapp', attachment_id: 'att_4' });
    expect(reply).toMatchObject({
      kind: 'ask:payment', store_id: 1, body: '*Tienda Norte*\n✅ Confirmado',
      interactive: { buttons: [{ id: CHOICE.applyPayment(9, MESA.payment_ref), title: 'Aplicar a Mesa 12' }, { id: CHOICE.menu }] },
    });
  });

  it('con varias ventas deja elegir; con las aprobaciones apagadas no ofrece ninguna', async () => {
    const result = { ...CONFIRMED, sale_options: [MESA, ANTICIPO] };
    const { interactive } = await build({ result }).photo();
    expect(interactive).toMatchObject({ type: 'list', rows: [{ title: 'Mesa 12' }, { title: 'Anticipo #6' }] });
    const off = build({ result, approvals_on: false });
    expect((await off.photo()).interactive).toMatchObject({ type: 'buttons', buttons: [{ id: CHOICE.menu }] });
    expect(off.checks.describe).toHaveBeenCalledWith(result, false);
  });

  it('dos pagos iguales se eligen de una lista, y sigue la misma consulta', async () => {
    const at = '2027-01-05T20:42:00.000Z';
    const result = { outcome: 'needs_input', reason: 'several_matches', asked_amount: 45000, check_id: 9, matches: [
      { notice_id: 3, occurred_at: at, payer_name: 'Ana', bank: 'Nequi', used: false },
      { notice_id: 4, occurred_at: at, payer_name: 'Beto', bank: 'Nequi', used: true },
    ] };
    const t = build({ result });
    const { interactive } = await t.photo();
    expect(interactive).toMatchObject({
      rows: [
        { id: CHOICE.pickPayment(9, 3), description: 'Ana · Nequi' },
        { id: CHOICE.pickPayment(9, 4), description: 'Ya se usó · Beto · Nequi' },
      ],
    });
    t.checks.check.mockClear();
    expect((await t.pick()).interactive).toMatchObject({ buttons: [{ id: CHOICE.applyPayment(9, MESA.payment_ref) }, {}] });
    expect(t.checks.pick).toHaveBeenCalledWith(9, 3);
    expect(t.checks.check).not.toHaveBeenCalled();
  });

  it('sin permiso no descarga ni consulta nada', async () => {
    const t = build({ permissions: ['store:orders:read'] });
    expect((await t.photo()).kind).toBe('ask_denied');
    expect((await t.amount(45000)).kind).toBe('ask_denied');
    expect((await t.pick()).kind).toBe('ask_denied');
    expect(t.checks.pick).not.toHaveBeenCalled();
    expect(t.media.downloadReceipt).not.toHaveBeenCalled();
    expect(t.checks.check).not.toHaveBeenCalled();
  });

  it.each(['too_large', 'unsupported', 'unavailable'])('un archivo que no sirve (%s) pide otro', async (status) => {
    const t = build();
    t.media.downloadReceipt.mockResolvedValue({ status });
    expect((await t.photo()).body).toMatch(/foto/);
    expect(t.attachments.store).not.toHaveBeenCalled();
  });

  it('sin valor lo pide, y un error de Vendix se dice en palabras', async () => {
    const t = build();
    expect((await t.amount(null)).body).toContain('Envíame la foto del comprobante');
    t.checks.check.mockRejectedValue(new VendixHttpException(ErrorCodes.PAYVAL_CHECK_INPUT));
    expect((await t.amount(45000)).body).toContain('Envía la foto');
  });

  it('cuando termina la espera avisa una vez, con los permisos de ese momento', async () => {
    const t = build();
    await t.settle();
    expect(t.sender.reply).toHaveBeenCalledWith(
      expect.objectContaining({ reference: 'paycheck:9:final', to: '+573000000001', link_id: 7, user_id: 9, store_id: 1 }),
    );
    for (const other of [build({ linked: false }), build({ stores: [] }), build({ permissions: [] })]) {
      await other.settle();
      expect(other.sender.reply).not.toHaveBeenCalled();
    }
    await t.settle('vex');
    expect(t.sender.reply).toHaveBeenCalledTimes(1);
  });

  it('si el envío falló por algo pasajero, se repite', async () => {
    const t = build();
    t.sender.reply.mockResolvedValue({ status: 'failed', retryable: true, error: 'x' });
    await expect(t.settle()).rejects.toThrow();
    t.sender.reply.mockResolvedValue({ status: 'failed', retryable: false, error: 'x' });
    await expect(t.settle()).resolves.toBeUndefined();
  });
});
