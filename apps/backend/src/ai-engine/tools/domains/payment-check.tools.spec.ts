import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { createPaymentCheckTools } from './payment-check.tools';

const MESA = { payment_ref: 'order_payment:5', order_label: 'Mesa 12', amount: 45000, registered_at: '2027-01-05T20:30:00Z' };
const CONFIRMED = {
  outcome: 'answered', check_id: 9, status: 'confirmed', asked_amount: 45000, can_apply: true, sale_options: [MESA],
  bank_notice: { notice_id: 3, amount: 45000 }, applied_to: null,
};

function build(result: unknown = CONFIRMED, channel: 'vex' | 'whatsapp' = 'vex') {
  const checks = {
    check: jest.fn().mockResolvedValue(result),
    pick: jest.fn().mockResolvedValue(CONFIRMED),
    get: jest.fn().mockResolvedValue(result),
    apply: jest.fn().mockResolvedValue({ ...CONFIRMED, applied_to: MESA }),
    describe: jest.fn().mockResolvedValue('✅ Confirmado'),
  };
  const blocks = {
    create: jest.fn(async (input) => ({ id: 'b1', ...input })),
    toUiBlock: jest.fn(async (row) => ({ block_id: row.id, kind: row.kind, data: row.data })),
  };
  const [check, apply] = createPaymentCheckTools({ checks, blocks, channelOf: async () => channel } as never);
  const call = async (args: Record<string, unknown>, conversation_id: number | undefined = 11) =>
    JSON.parse(await check.handler!(args, { store_id: 1, user_id: 7, conversation_id }));
  return { checks, blocks, check, apply, call };
}

describe('check_payment', () => {
  it('muestra una tarjeta que solo lleva el número de la consulta', async () => {
    const t = build();
    const out = await t.call({ attachment_id: 'att_4', amount: null, around: '' });
    expect(t.checks.check).toHaveBeenCalledWith({ attachment_id: 'att_4', channel: 'vex' });
    expect(t.blocks.create).toHaveBeenCalledWith({ conversation_id: 11, kind: 'payment_check', spec: {}, data: { check_id: 9 } });
    expect(out.data).toMatchObject({ block_id: 'b1', kind: 'payment_check', check_id: 9, status: 'confirmed', sale_options: [MESA] });
  });

  it.each(['reading', 'sha256', 'store_id', 'user_id', 'channel', 'status'])('no acepta «%s» de fuera', async (field) => {
    const t = build();
    expect((await t.call({ amount: 45000, [field]: 'x' })).error).toContain(field);
    expect(t.checks.check).not.toHaveBeenCalled();
  });

  it('por WhatsApp responde en texto, sin tarjeta ni ofrecer aplicarlo', async () => {
    const t = build(CONFIRMED, 'whatsapp');
    const out = await t.call({ amount: 45000 });
    expect(t.checks.check).toHaveBeenCalledWith({ amount: 45000, channel: 'whatsapp' });
    expect(t.checks.describe).toHaveBeenCalledWith(CONFIRMED, false);
    expect(t.blocks.create).not.toHaveBeenCalled();
    expect(out.data).toMatchObject({ can_apply: false, sale_options: [] });
  });

  it('si falta algo, lo pide en texto', async () => {
    const t = build({ outcome: 'needs_input', reason: 'several_matches', check_id: 9, matches: [{ notice_id: 3, occurred_at: 'x' }], asked_amount: 45000, missing: [] });
    const out = await t.call({ amount: 45000 });
    expect(out.data).toMatchObject({ status: 'several_matches', check_id: 9, matches: [{ notice_id: 3, occurred_at: 'x' }] });
    expect(t.blocks.create).not.toHaveBeenCalled();
  });

  it('con el asistente o su lectura con IA apagados lee el comprobante y propone registrar el pago', async () => {
    for (const reason of ['assistant_off', 'reading_off']) {
    const off = { outcome: 'needs_input', reason, check_id: null, matches: [], asked_amount: null, missing: [] };
    const next = async (args: Record<string, unknown>, channel: 'vex' | 'whatsapp' = 'vex') =>
      JSON.stringify(await build(off, channel).call(args));
    expect(await next({ attachment_id: 'att_4' })).toContain('ai_extract_document');
    expect(await next({ attachment_id: 'att_4' })).toContain('propón registrar el pago');
    expect(await next({ amount: 45000 })).not.toContain('ai_extract_document');
    expect(await next({ attachment_id: 'att_4' }, 'whatsapp')).not.toContain('ai_extract_document');
    }
  });

  it('el pago elegido sigue la misma consulta: no abre otra sin el comprobante', async () => {
    const t = build();
    const out = await t.call({ check_id: 9, notice_id: 3 });
    expect(t.checks.pick).toHaveBeenCalledWith(9, 3);
    expect(t.checks.check).not.toHaveBeenCalled();
    expect(out.data).toMatchObject({ kind: 'payment_check', check_id: 9 });
    for (const args of [{ check_id: 9 }, { notice_id: 3, amount: 45000 }, { check_id: 9, notice_id: 3, amount: 45000 }, { check_id: 'x', notice_id: 3 }]) {
      expect((await t.call(args)).error).toContain('solo check_id y notice_id');
    }
    expect(t.checks.pick).toHaveBeenCalledTimes(1);
  });
});

describe('apply_payment_check', () => {
  it('pide confirmación y el permiso de validar, y no entra en un lote', () => {
    const { apply } = build();
    expect(apply).toMatchObject({ requiresConfirmation: true, irreversible: true });
    expect(apply.requiredPermissions).toContain('store:payments:validate');
  });

  it('muestra la venta y el valor antes de aprobar', async () => {
    const preview = await build().apply.preview!({ check_id: 9, payment_ref: MESA.payment_ref }, {});
    expect(preview).toMatchObject({ status: 'ok', target: expect.stringContaining('Mesa 12') });
  });

  it('avisa si el comprobante de la venta dice otro valor, y deja aplicar', async () => {
    const receipt_warning = 'El comprobante dice $40.000 y el aviso del banco $45.000';
    const preview = await build({ ...CONFIRMED, sale_options: [{ ...MESA, receipt_warning }] })
      .apply.preview!({ check_id: 9, payment_ref: MESA.payment_ref }, {});
    expect(preview).toMatchObject({ status: 'ok', message: expect.stringContaining(receipt_warning) });
  });

  it.each([
    ['sin confirmar', { ...CONFIRMED, status: 'pending', bank_notice: null }],
    ['ya aplicado', { ...CONFIRMED, applied_to: MESA }],
    ['otra venta', { ...CONFIRMED, sale_options: [] }],
  ])('no propone aplicar un pago %s', async (_name, result) => {
    const preview = await build(result).apply.preview!({ check_id: 9, payment_ref: MESA.payment_ref }, {});
    expect(preview.status).toBe('error');
  });

  it('si quedó cobrada pero falló un paso posterior, lo dice', async () => {
    const t = build();
    t.checks.apply.mockResolvedValue({ ...CONFIRMED, applied_to: MESA, warning: true });
    const out = JSON.parse(await t.apply.handler!({ check_id: 9, payment_ref: MESA.payment_ref }, {}));
    expect(out.data.message).toContain('Revisa la mesa o la orden');
  });

  it('entrega al panel la orden cobrada para sacar su ticket', async () => {
    const t = build();
    t.checks.apply.mockResolvedValue({ ...CONFIRMED, applied_to: MESA, ticket_cobro: { order_id: 412, payment_id: 5 } });
    const out = JSON.parse(await t.apply.handler!({ check_id: 9, payment_ref: MESA.payment_ref }, {}));
    expect(out.data.ticket_cobro).toEqual({ order_id: 412, payment_id: 5 });
  });

  it('si otro lo usó antes, lo dice y no lo da por hecho', async () => {
    const t = build();
    t.checks.apply.mockRejectedValue(new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_ALREADY_USED));
    const out = JSON.parse(await t.apply.handler!({ check_id: 9, payment_ref: MESA.payment_ref }, {}));
    expect(out.error_code).toBe('PAYVAL_NOTICE_ALREADY_USED');
    expect(out.data).toBeUndefined();
  });
});
