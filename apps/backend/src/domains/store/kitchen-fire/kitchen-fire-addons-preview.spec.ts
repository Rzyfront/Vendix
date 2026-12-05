import { KitchenFireService } from './kitchen-fire.service';
import { addonServedQuantity } from './addon-consumption';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/**
 * QUI-1000 — el modal "Verificar ticket para cocinar" (y el preview de envío)
 * no mencionaban las adiciones. Ambos las leen por `loadAddonsByItem`, que
 * usa la MISMA regla de cantidad que el ticket y el descuento
 * (`addonServedQuantity`): `per_unit` × cantidad de la línea, `per_line` × 1,
 * con su unidad (`uom`).
 */
describe('KitchenFireService — adiciones del modal de verificación (QUI-1000)', () => {
  function build(rows: unknown[]) {
    const prisma: any = {
      order_item_options: { findMany: jest.fn().mockResolvedValue(rows) },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      products: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new KitchenFireService(
      prisma as any,
      { explodeBom: jest.fn().mockResolvedValue([]) } as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { pushToStore: jest.fn() } as any,
      {} as any,
    );
    return { service, prisma };
  }

  // Torta ×2 con Ganache 250 g por unidad, vela «Número 7» por línea y
  // fresas 0.5 kg por línea.
  const ROWS = [
    { order_item_id: 10, group_name: 'Cubierta', option_name: 'Ganache', scope: 'per_unit', quantity: '250.0000', uom: 'g', note: 'Solo encima' },
    { order_item_id: 10, group_name: 'Velas', option_name: 'Vela de número', scope: 'per_line', quantity: '1.0000', uom: null, note: 'Número 7' },
    { order_item_id: 11, group_name: 'Frutas', option_name: 'Fresas', scope: 'per_line', quantity: '0.5000', uom: 'kg', note: null },
  ];

  describe('addonServedQuantity (regla compartida)', () => {
    it('per_unit multiplica por la línea; per_line no', () => {
      expect(addonServedQuantity('250.0000', 'per_unit', 2)).toBe(500);
      expect(addonServedQuantity(250, 'per_line', 2)).toBe(250);
      expect(addonServedQuantity(250, 'per_unit', null)).toBe(0);
    });
  });

  describe('loadAddonsByItem', () => {
    it('aplica scope per_unit con la cantidad de la línea y proyecta la uom', async () => {
      const { service, prisma } = build(ROWS);

      const map = await (service as any).loadAddonsByItem([
        { id: 10, quantity: 2 },
        { id: 11, quantity: 1 },
      ]);

      expect(prisma.order_item_options.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { order_item_id: { in: [10, 11] } },
          select: expect.objectContaining({ scope: true, uom: true }),
          orderBy: { id: 'asc' },
        }),
      );
      expect(map.get(10)).toEqual([
        { group_name: 'Cubierta', option_name: 'Ganache', quantity: 500, uom: 'g', note: 'Solo encima' },
        { group_name: 'Velas', option_name: 'Vela de número', quantity: 1, uom: null, note: 'Número 7' },
      ]);
      expect(map.get(11)).toEqual([
        { group_name: 'Frutas', option_name: 'Fresas', quantity: 0.5, uom: 'kg', note: null },
      ]);
    });

    it('no arrastra ruido de coma flotante (0.1 × 3 = 0.3)', async () => {
      const { service } = build([
        { order_item_id: 10, group_name: 'Salsas', option_name: 'Salsa', scope: 'per_unit', quantity: '0.1000', uom: 'kg', note: null },
      ]);
      const map = await (service as any).loadAddonsByItem([{ id: 10, quantity: 3 }]);
      expect(map.get(10)[0].quantity).toBe(0.3);
    });

    it('sin líneas no consulta la base y devuelve un mapa vacío', async () => {
      const { service, prisma } = build([]);
      const map = await (service as any).loadAddonsByItem([]);
      expect(map.size).toBe(0);
      expect(prisma.order_item_options.findMany).not.toHaveBeenCalled();
    });
  });

  describe('previewFire (modal de envío)', () => {
    it('cada línea trae sus adiciones con la cantidad servida y la uom', async () => {
      const { service } = build(ROWS);
      jest.spyOn(service, 'prepareFireContext').mockResolvedValue({
        preparedItems: [
          {
            orderItem: { id: 10, product_id: 1, product_variant_id: null, variant_attributes: null, product_name: 'Torta', quantity: 2 },
            bomLines: [],
          },
        ],
        recipeLessItems: [
          { id: 11, product_id: 2, product_variant_id: null, variant_attributes: null, product_name: 'Copa', quantity: 1 },
        ],
        skippedItemIds: [],
      } as any);

      const preview = await service.previewFire(100, [10, 11]);

      const torta = preview.items.find((i) => i.order_item_id === 10)!;
      const copa = preview.items.find((i) => i.order_item_id === 11)!;
      expect(torta.addons).toEqual([
        { group_name: 'Cubierta', option_name: 'Ganache', quantity: 500, uom: 'g', note: 'Solo encima' },
        { group_name: 'Velas', option_name: 'Vela de número', quantity: 1, uom: null, note: 'Número 7' },
      ]);
      expect(copa.addons).toEqual([
        { group_name: 'Frutas', option_name: 'Fresas', quantity: 0.5, uom: 'kg', note: null },
      ]);
    });

    it('una línea sin adiciones viaja con addons: []', async () => {
      const { service } = build([]);
      jest.spyOn(service, 'prepareFireContext').mockResolvedValue({
        preparedItems: [],
        recipeLessItems: [
          { id: 11, product_id: 2, product_variant_id: null, variant_attributes: null, product_name: 'Copa', quantity: 1 },
        ],
        skippedItemIds: [],
      } as any);

      const preview = await service.previewFire(100, [11]);
      expect(preview.items[0].addons).toEqual([]);
    });
  });

  // QUI-1152: un servicio agendado guarda su reserva en la nota como
  // `[BOOKING:{...}]`. Los modales de cocina muestran solo el texto de la persona.
  describe('notas sin la reserva (QUI-1152)', () => {
    const MARKER = '[BOOKING:{"booking_id":7,"notes":"a}]b","provider_name":"Ana Gómez"}]';

    it('el modal «Confirmar envío a cocina» no muestra el marcador de la reserva', async () => {
      const { service, prisma } = build([]);
      prisma.order_items.findMany.mockResolvedValue([
        { id: 10, notes: `Llevar bloqueador ${MARKER}` },
        { id: 11, notes: MARKER },
        { id: 12, notes: '  Sin cebolla  ' },
      ]);
      jest.spyOn(service, 'prepareFireContext').mockResolvedValue({
        preparedItems: [
          {
            orderItem: { id: 10, product_id: 1, product_variant_id: null, variant_attributes: null, product_name: 'Tour', quantity: 1 },
            bomLines: [],
          },
        ],
        recipeLessItems: [
          { id: 11, product_id: 2, product_variant_id: null, variant_attributes: null, product_name: 'Tour', quantity: 1 },
          { id: 12, product_id: 3, product_variant_id: null, variant_attributes: null, product_name: 'Copa', quantity: 1 },
        ],
        skippedItemIds: [],
      } as any);

      const preview = await service.previewFire(100, [10, 11, 12]);

      expect(preview.items.map((i) => i.notes)).toEqual(['Llevar bloqueador', null, 'Sin cebolla']);
    });

    it('el detalle del ticket en pantalla no muestra el marcador de la reserva', async () => {
      const { service, prisma } = build([]);
      prisma.order_items.findMany.mockResolvedValue([
        { id: 10, notes: `Llevar bloqueador ${MARKER}` },
        { id: 11, notes: MARKER },
      ]);
      const line = (order_item_id: number) => ({
        order_item_id,
        product_id: 1,
        product_variant_id: null,
        quantity: 1,
        notes: null,
        exclusions: [],
        product: { name: 'Tour', recipes: [] },
      });
      jest.spyOn(service as any, 'getTicketForStore').mockResolvedValue({
        ticket: { items: [line(10), line(11)] },
        store_id: 1,
      });

      const verification = await service.getTicketVerification(55);

      expect(verification.items.map((i) => i.notes)).toEqual(['Llevar bloqueador', null]);
    });
  });

  describe('getTicketVerification (modal «Verificar ticket para cocinar»)', () => {
    it('usa la cantidad del renglón del ticket para las adiciones per_unit', async () => {
      const { service } = build(ROWS.filter((r) => r.order_item_id === 10));
      jest.spyOn(service as any, 'getTicketForStore').mockResolvedValue({
        ticket: {
          items: [
            {
              order_item_id: 10,
              product_id: 1,
              product_variant_id: null,
              quantity: 2,
              notes: null,
              exclusions: [],
              product: { name: 'Torta', recipes: [] },
            },
          ],
        },
        store_id: 1,
      });

      const verification = await service.getTicketVerification(55);

      expect(verification.items).toHaveLength(1);
      expect(verification.items[0].addons).toEqual([
        { group_name: 'Cubierta', option_name: 'Ganache', quantity: 500, uom: 'g', note: 'Solo encima' },
        { group_name: 'Velas', option_name: 'Vela de número', quantity: 1, uom: null, note: 'Número 7' },
      ]);
    });
  });
});
