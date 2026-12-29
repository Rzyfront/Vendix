import { announceFireResult, buildFireOrderItemsPayload } from './kitchen-fire.util';

describe('QUI-1192 kitchen-fire.util (mesa y estación)', () => {
  it('arma el cuerpo con exclusiones y notas solo cuando las hay', () => {
    expect(buildFireOrderItemsPayload(9, [1, 2], { exclusions: [] })).toEqual({ order_id: 9, order_item_ids: [1, 2] });
    const exclusion = { order_item_id: 1, component_product_ids: [5] };
    expect(buildFireOrderItemsPayload(9, [1], [exclusion])).toEqual({ order_id: 9, order_item_ids: [1], exclusions: [exclusion] });
    expect(buildFireOrderItemsPayload(9, [1], { exclusions: [], item_notes: [{ order_item_id: 1, notes: 'sin sal' }] })).toEqual({
      order_id: 9,
      order_item_ids: [1],
      item_notes: [{ order_item_id: 1, notes: 'sin sal' }],
    });
  });

  it('con comanda confirma e imprime; sin comanda avisa; los faltantes de stock se avisan', () => {
    const toast = jasmine.createSpyObj('toast', ['success', 'warning']);
    const printer = jasmine.createSpyObj('printer', ['printAfterFire', 'followOrder']);
    announceFireResult({ kitchen_ticket_id: 7, kitchen_ticket_ids: [7, 8], cogs_total: 0, order_id: 9 }, toast, printer);
    expect(toast.success).toHaveBeenCalledWith('Enviado a cocina — ticket #7');
    expect(printer.printAfterFire).toHaveBeenCalledWith([7, 8]);
    // QUI-1484: solo las comandas de este envío; una ronda anterior sin imprimir no cuenta.
    expect(printer.followOrder).toHaveBeenCalledOnceWith(9, [7, 8]);

    toast.success.calls.reset();
    printer.printAfterFire.calls.reset();
    announceFireResult(null, toast, printer);
    expect(toast.success).not.toHaveBeenCalled();
    expect(printer.printAfterFire).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith('No se enviaron platos a cocina (puede que ya estuvieran enviados).');

    toast.warning.calls.reset();
    announceFireResult({ kitchen_ticket_id: 7, cogs_total: 0, order_id: 9, stock_warnings: [{ product_name: 'Pan' } as never] }, toast, printer);
    expect(printer.printAfterFire).toHaveBeenCalledWith([7]);
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });
});
