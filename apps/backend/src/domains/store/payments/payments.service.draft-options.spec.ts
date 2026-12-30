import { Prisma } from '@prisma/client';
import { PaymentsService } from './payments.service';

/**
 * Adiciones en el POS (H1 del PR #1003): un borrador las guarda sin
 * agendamiento; el cobro de ese borrador exige el pedido programado porque
 * sus líneas persistidas son las que se venden.
 */
describe('PaymentsService — adiciones en borradores POS', () => {
  function build(optionsOnOrder: number, industries: string[] = []) {
    const optionPricingService = {
      resolve: jest.fn().mockResolvedValue({ unit_price_delta: new Prisma.Decimal(0), snapshots: [] }),
    };
    const service = Object.create(PaymentsService.prototype) as any;
    service.optionPricingService = optionPricingService;
    const tx = {
      order_item_options: { count: jest.fn().mockResolvedValue(optionsOnOrder) },
      stores: { findUnique: jest.fn().mockResolvedValue({ industries }) },
    };
    return { service, tx, optionPricingService };
  }

  it('QUI-1277: la caja usa la validación común, sin reglas propias por tipo de venta', async () => {
    const { service, tx, optionPricingService } = build(0, ['restaurant']);
    await service.resolvePosLineOptions(tx, { product_id: 5, option_ids: [11], quantity: 3 }, 1);
    expect(optionPricingService.resolve).toHaveBeenCalledWith(1, 5, [11], 3, { client: tx, scheduled: false });
  });

  it('QUI-1277: un pedido programado conserva su regla (obligatorios aunque no llegue el campo)', async () => {
    const { service, tx, optionPricingService } = build(0, ['restaurant']);
    await service.resolvePosLineOptions(tx, { product_id: 5, quantity: 1 }, 1, true);
    expect(optionPricingService.resolve).toHaveBeenCalledWith(1, 5, undefined, 1, { client: tx, scheduled: true });
  });

  it('QUI-1277: una línea sin adiciones también pasa por la validación (grupo obligatorio)', async () => {
    const { service, tx, optionPricingService } = build(0, ['restaurant']);
    optionPricingService.resolve.mockRejectedValue(new Error('Elige 1 opción en Cubierta'));
    await expect(service.resolvePosLineOptions(tx, { product_id: 5, quantity: 1 }, 1)).rejects.toThrow(
      'Elige 1 opción en Cubierta',
    );
  });

  it('B1: charging an unscheduled draft with add-ons is valid for a restaurant', async () => {
    const { service, tx } = build(2, ['restaurant']);
    await expect(service.assertAdoptedOptionsScheduled(tx, 77, 1)).resolves.toBeUndefined();
  });

  it('cobrar sin agendamiento un borrador con adiciones responde OPT_REQUIRES_SCHEDULE', async () => {
    const { service, tx } = build(2);
    await expect(service.assertAdoptedOptionsScheduled(tx, 77, 1)).rejects.toMatchObject({
      errorCode: 'OPT_REQUIRES_SCHEDULE',
    });
    expect(tx.order_item_options.count).toHaveBeenCalledWith({
      where: { store_id: 1, order_item: { order_id: 77, cancelled_at: null } },
    });
  });

  it('cobrar un borrador sin adiciones sigue igual que hoy', async () => {
    const { service, tx } = build(0);
    await expect(service.assertAdoptedOptionsScheduled(tx, 77, 1)).resolves.toBeUndefined();
  });
});
