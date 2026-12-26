import { createReturnDecisionTool, refundDecisionProblem, returnChoices } from './return-decision.tool';
import { describeToolError } from '../tool-error-guide';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

const CONTEXT = { store_id: 7, user_id: 9 } as never;
const LINE = {
  order_item_id: 1, available: 2, returnable: 2, decidable: 2, held: 2, pending_replacement: 0,
  is_delivered: true, replaceable: 5, is_serialized: false, serials_per_unit: 0,
  sold_serials: [], available_serials: [],
};

function build(line: Partial<Record<keyof typeof LINE, unknown>> = {}) {
  const returns = {
    getOptions: jest.fn().mockResolvedValue({ version: '0:0', is_open: true, lines: [{ ...LINE, ...line }] }),
    list: jest.fn().mockResolvedValue([]),
    decide: jest.fn(),
    deliver: jest.fn(),
    cancel: jest.fn(),
  };
  const tool = createReturnDecisionTool({
    ordersService: {
      findOne: jest.fn().mockResolvedValue({ order_number: 'V-1', order_items: [{ id: 1, product_name: 'Vaso' }] }),
    } as never,
    returnDecisionService: returns as never,
  });
  return {
    returns,
    preview: (args: object) => tool.preview!(args, CONTEXT),
    run: async (args: object) => JSON.parse(await tool.handler!(args, CONTEXT)),
  };
}
const decide = (line: object, reason = 'Llegó roto') => ({
  order_id: 3, action: 'decide', reason,
  items: [{ order_item_id: 1, quantity: 1, inventory_action: 'write_off', ...line }],
});
const row = (extra: object) => ({
  id: 5, order_item_id: 1, quantity: 1, inventory_action: 'write_off', decision: 'replace',
  replacement_status: 'delivered', order_items: { product_name: 'Vaso' }, ...extra,
});

describe('resolve_return (QUI-1402)', () => {
  it('sin la decisión de la persona pregunta, aunque el motivo parezca decirla', async () => {
    const { returns, preview, run } = build();
    for (const args of [decide({}, 'Producto dañado, reponer'), { order_id: 3, action: 'decide', reason: 'x', items: [{ order_item_id: 1, quantity: 1, decision: 'refund', inventory_action: 'restock' }] }]) {
      const shown = await preview(args);
      expect(shown.status).toBe('error');
      expect(shown.message).toContain('¿Qué hacemos con esta devolución?');
      expect((await run(args)).error).toContain('No elijas por ella');
    }
    expect(returns.decide).not.toHaveBeenCalled();
  });

  it('tampoco supone qué pasa con el producto', async () => {
    const shown = await build().preview(decide({ decision: 'replace', inventory_action: undefined }));
    expect(shown).toMatchObject({ status: 'error', message: expect.stringContaining('Elige qué pasa con el producto') });
  });

  it('antes de aprobar dice qué se repone, quién asume y que no sale dinero', async () => {
    const shown = await build().preview(decide({ decision: 'replace' }));
    const text = JSON.stringify(shown.changes);
    expect(shown.status).toBe('ok');
    expect(text).toContain('1 unidad: se repone sin cobro; lo devuelto queda como dañado');
    expect(text).toContain('la tienda');
    expect(text).toContain('No sale dinero');
    expect(JSON.stringify((await build().preview(decide({ decision: 'customer_assumes' }))).changes)).toContain('lo asume el cliente');
  });

  it('sin existencias lo dice y ofrece otra opción o reponer después', async () => {
    const { preview } = build({ replaceable: 0 });
    expect((await preview(decide({ decision: 'replace' }))).message).toContain('replace_later');
    expect(await preview(decide({ decision: 'replace', replace_later: true }))).toMatchObject({ status: 'ok' });
  });

  it('lo que vuelve a la venta cuenta como existencia para reponer', async () => {
    const { preview } = build({ replaceable: 0 });
    const swap = decide({ decision: 'replace', inventory_action: 'restock' });
    expect(await preview(swap)).toMatchObject({ status: 'ok' });
  });

  it('un producto con serial pide cuál se entrega y muestra su número', async () => {
    const { preview } = build({ is_serialized: true, serials_per_unit: 1, available_serials: [{ id: 40, serial_number: 'SN-40' }] });
    expect((await preview(decide({ decision: 'replace' }))).message).toContain('40: SN-40');
    const shown = await preview(decide({ decision: 'replace', replacement_serial_ids: [40] }));
    expect(JSON.stringify(shown.changes)).toContain('SN-40');
  });

  it('reponer lo que ya está en la tienda no pregunta por los seriales del cliente', async () => {
    const { preview } = build({
      available: 3, decidable: 3, returnable: 2, held: 2,
      is_serialized: true, serials_per_unit: 1, available_serials: [{ id: 40, serial_number: 'SN-40' }],
      sold_serials: [{ id: 10, serial_number: 'SN-10' }, { id: 11, serial_number: 'SN-11' }],
    });
    const args = { decision: 'replace', inventory_action: 'no_return', replacement_serial_ids: [40] };
    expect(await preview(decide(args))).toMatchObject({ status: 'ok' });
    expect((await preview(decide({ ...args, returned_serial_ids: [11] }))).message).toContain('ya está en la tienda');
  });

  it('si solo una parte ya está en la tienda, no propone «no volvió» para todas', async () => {
    const { preview } = build({ held: 1, returnable: 1 });
    const args = { quantity: 2, inventory_action: 'restock' };
    const replace = (await preview(decide({ ...args, decision: 'replace' }))).message;
    expect(replace).toContain('primero repón 1 unidad con no_return y después 1 unidad con restock');
    const assumed = (await preview(decide({ ...args, decision: 'customer_assumes' }))).message;
    expect(assumed).toContain('Registra solo 1 unidad');
    expect(assumed).not.toContain('no_return');
  });

  it('antes de devolver el dinero avisa que una parte ya está en la tienda, y solo entonces', async () => {
    const hint = async (line: object) =>
      (await returnChoices(build(line).returns as never, 3))!.por_renglon[0].aviso;
    const mixed = await hint({ returnable: 1, held: 1 });
    expect(mixed).toContain('1 unidad ya en la tienda y 1 por volver');
    expect(mixed).toContain('Pregunta si lo que falta va a volver');
    expect(await hint({})).toBeUndefined();
    expect(await hint({ returnable: 0, held: 0 })).toBeUndefined();
  });

  it('el rechazo de lo que ya volvió dice qué hacer si otras faltan por volver', () => {
    const { message } = describeToolError(new VendixHttpException(ErrorCodes.RET_DECISION_ALREADY_BACK_001));
    expect(message).toContain('haz dos devoluciones');
  });

  it('si el cliente tiene varios seriales, pregunta cuál es de esta devolución', async () => {
    const { preview } = build({
      is_serialized: true, serials_per_unit: 1, available_serials: [{ id: 40, serial_number: 'SN-40' }],
      sold_serials: [{ id: 10, serial_number: 'SN-10' }, { id: 11, serial_number: 'SN-11' }],
    });
    const args = { decision: 'replace', inventory_action: 'no_return', replacement_serial_ids: [40] };
    expect((await preview(decide(args))).message).toContain('10: SN-10, 11: SN-11');
    expect(await preview(decide({ ...args, returned_serial_ids: [11] }))).toMatchObject({ status: 'ok' });
  });

  it('no deja reponer lo que no se ha entregado ni más de lo que queda', async () => {
    expect((await build({ is_delivered: false }).preview(decide({ decision: 'replace' }))).message).toContain('no se ha entregado');
    expect((await build().preview(decide({ decision: 'replace', quantity: 3 }))).message).toContain('quedan 2 unidades');
  });

  it('registra a nombre de quien aprobó y responde lo guardado', async () => {
    const { returns, run } = build();
    returns.decide.mockResolvedValue({ decisions: [row({ replacement_status: 'pending' })] });
    const answer = await run(decide({ decision: 'replace', replace_later: true }));
    expect(returns.decide).toHaveBeenCalledWith(
      3,
      expect.objectContaining({ reason: 'Llegó roto', request_key: expect.stringMatching(/^vex-/) }),
      { id: 9 },
    );
    expect(answer).toMatchObject({ verificado: true, resumen: '1 × Vaso: queda por reponer' });
  });

  it('entrega o quita solo una reposición pendiente', async () => {
    const { returns, preview, run } = build();
    expect((await preview({ order_id: 3, action: 'deliver', decision_id: 5 })).message).toContain('pendiente');
    returns.list.mockResolvedValue([row({ replacement_status: 'pending' })]);
    expect(await preview({ order_id: 3, action: 'deliver', decision_id: 5 })).toMatchObject({ status: 'ok' });
    returns.deliver.mockResolvedValue([row({}), row({ id: 6 })]);
    expect((await run({ order_id: 3, action: 'deliver', decision_id: 5 })).quedo).toHaveLength(1);
  });

  it('un rechazo del servicio no se cuenta como hecho', async () => {
    const { returns, run } = build();
    returns.decide.mockRejectedValue(new VendixHttpException(ErrorCodes.RET_DECISION_STOCK_001));
    expect(await run(decide({ decision: 'replace' }))).toMatchObject({ error_code: 'RET_DECISION_STOCK_001' });
  });
});

describe('devolver dinero con Vex', () => {
  it('exige lo que eligió la persona y que el método corresponda', () => {
    expect(refundDecisionProblem({ refund_method: 'cash' })).toContain('¿Qué hacemos con esta devolución?');
    expect(refundDecisionProblem({ return_decision: 'refund', refund_method: 'store_credit' })).toBeTruthy();
    expect(refundDecisionProblem({ return_decision: 'store_credit', refund_method: 'cash' })).toBeTruthy();
    expect(refundDecisionProblem({ return_decision: 'refund', refund_method: 'cash' })).toBeNull();
    expect(refundDecisionProblem({ return_decision: 'store_credit', refund_method: 'store_credit' })).toBeNull();
  });

  it('la cotización trae la pregunta con las existencias', async () => {
    const { returns } = build();
    expect(await returnChoices(returns as never, 3)).toMatchObject({
      pregunta: expect.stringContaining('No elijas por ella'),
      por_renglon: [{ order_item_id: 1, existencias_para_reponer: 5 }],
    });
    returns.getOptions.mockRejectedValue(new Error('x'));
    expect(await returnChoices(returns as never, 3)).toBeNull();
  });
});
