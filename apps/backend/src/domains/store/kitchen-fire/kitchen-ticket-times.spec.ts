import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { KitchenTicketLookupQueryDto } from './dto';
import {
  KdsClosedTicketRef,
  KitchenFireService,
  olderClosedTicketIds,
} from './kitchen-fire.service';
import {
  kitchenTicketRevertTimes,
  kitchenTicketStatusTimes,
} from './kitchen-ticket-times.util';

const NOW = new Date('2026-12-22T18:00:00.000Z');

describe('QUI-1329 — horas de cierre del ticket de cocina', () => {
  it('cada estado fija su hora y borra las que dejan de valer', () => {
    expect(kitchenTicketStatusTimes('ready', NOW)).toEqual({
      ready_at: NOW,
      delivered_at: null,
      cancelled_at: null,
    });
    // La entrega no toca `ready_at`: sin ella el tiempo de entrega no existe.
    expect(kitchenTicketStatusTimes('delivered', NOW)).toEqual({
      delivered_at: NOW,
      cancelled_at: null,
    });
    expect(kitchenTicketStatusTimes('cancelled', NOW)).toEqual({ cancelled_at: NOW });
  });

  it('deshacer borra lo que ya no pasó y nunca inventa una hora', () => {
    expect(kitchenTicketRevertTimes('ready')).toEqual({
      delivered_at: null,
      cancelled_at: null,
    });
    for (const target of ['in_preparation', 'pending'] as const) {
      expect(kitchenTicketRevertTimes(target)).toEqual({
        ready_at: null,
        delivered_at: null,
        cancelled_at: null,
      });
    }
  });
});

describe('QUI-1329 — foto del tablero con memoria acotada', () => {
  const ref = (
    id: number,
    status: KdsClosedTicketRef['status'] = 'delivered',
    kds_id = 1,
  ): KdsClosedTicketRef => ({
    id,
    kds_id,
    status,
    business_date: NOW,
    updated_at: NOW,
    has_dishes: true,
    has_deliveries: false,
  });

  it('el límite es por estación y por estado', () => {
    const refs = [ref(9), ref(8, 'cancelled'), ref(7), ref(6, 'delivered', 2), ref(5), ref(4, 'cancelled')];
    expect(olderClosedTicketIds(refs, 1)).toEqual([7, 5, 4]);
    expect(olderClosedTicketIds(refs, 10)).toEqual([]);
  });

  const build = () => {
    const findMany = jest.fn(async (args: any) =>
      args.select
        ? [
            { id: 30, kds_id: 1, status: 'delivered', updated_at: NOW, business_date: NOW, items: [{ is_delivery_only: false }, { is_delivery_only: true }] },
            { id: 20, kds_id: 1, status: 'delivered', updated_at: NOW, business_date: NOW, items: [{ is_delivery_only: true }] },
          ]
        : [{ id: 30, items: [] }],
    );
    const service = new KitchenFireService(
      { kitchen_tickets: { findMany }, store_settings: { findUnique: async () => null } } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      undefined, undefined, undefined, { signUrl: async () => undefined } as any,
    );
    return { service, findMany };
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 7 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('sin límite (app móvil o tablero con la versión anterior) trae el día completo', async () => {
    const { service, findMany } = build();
    const snap = await service.getActiveTicketsSnapshot(120);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(Object.keys(findMany.mock.calls[0][0].where)).toEqual(['store_id', 'business_date']);
    expect(snap).not.toHaveProperty('closed');
  });

  it('con límite solo excluye cerrados viejos, y devuelve el índice completo', async () => {
    const { service, findMany } = build();
    const snap = await service.getActiveTicketsSnapshot(120, 1);

    const { where } = findMany.mock.calls[1][0];
    // Nunca un filtro por estado: un ticket activo no puede quedar fuera.
    expect(where).toMatchObject({ store_id: 7, id: { notIn: [20] } });
    expect(where).not.toHaveProperty('status');
    expect(snap.closed).toEqual([
      expect.objectContaining({ id: 30, has_dishes: true, has_deliveries: true }),
      expect.objectContaining({ id: 20, has_dishes: false, has_deliveries: true }),
    ]);
    expect(snap.closed?.[0]).not.toHaveProperty('items');
  });

  it('QUI-1457: la foto dice si la tienda pide confirmar; sin ajuste, sí', async () => {
    const { service } = build();
    expect((await service.getActiveTicketsSnapshot(120)).confirm_status_change).toBe(true);
    (service as any).prisma.store_settings.findUnique = async () => ({
      settings: { restaurant: { kds_confirm_status_change: false } },
    });
    expect((await service.getActiveTicketsSnapshot(120)).confirm_status_change).toBe(false);
  });

  it('QUI-1505: la foto dice qué pedidos entrega la cocina; sin ajuste, los de siempre', async () => {
    const { service } = build();
    expect((await service.getActiveTicketsSnapshot(120)).deliverable_types).toMatchObject({
      table: false,
      counter: true,
    });
    (service as any).prisma.store_settings.findUnique = async () => ({
      settings: { restaurant: { kds_deliverable_types: { counter: false } } },
    });
    expect((await service.getActiveTicketsSnapshot(120)).deliverable_types).toMatchObject({
      counter: false,
      takeaway: true,
    });
  });

  it('QUI-1457: al guardar los ajustes avisa solo a los tableros de esa tienda', async () => {
    const { service } = build();
    const findUnique = jest.fn(async () => ({
      settings: { restaurant: { kds_confirm_status_change: false } },
    }));
    (service as any).prisma.withoutScope = () => ({ store_settings: { findUnique } });
    const push = jest.spyOn(service as any, 'pushKitchenEvent').mockImplementation(() => undefined);

    await service.onStoreSettingsUpdated({ store_id: 9, lazy: true });
    expect(push).not.toHaveBeenCalled();
    await service.onStoreSettingsUpdated({ store_id: 9 });
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: 9 } }));
    expect(push).toHaveBeenCalledWith(
      9,
      expect.objectContaining({
        type: 'settings.updated',
        confirm_status_change: false,
        deliverable_types: expect.objectContaining({ table: false, counter: true }),
        kitchen: expect.objectContaining({ kitchen_auto_fire: { enabled: false } }),
      }),
    );
  });

  it('«Ver más» solo lee tickets de la tienda en contexto', async () => {
    const { service, findMany } = build();
    await service.findTicketsByIds([20, 21]);
    expect(findMany.mock.calls[0][0].where).toEqual({ store_id: 7, id: { in: [20, 21] } });
  });

  it('`ids` llega como lista separada por comas y se valida', () => {
    const errors = (ids?: string) =>
      validateSync(plainToInstance(KitchenTicketLookupQueryDto, { ids })).length;
    expect(plainToInstance(KitchenTicketLookupQueryDto, { ids: '3,4' }).ids).toEqual([3, 4]);
    expect(errors('3,4')).toBe(0);
    for (const bad of [undefined, '', '3,abc', '0', Array(51).fill(1).join(',')]) {
      expect(errors(bad)).toBeGreaterThan(0);
    }
  });
});
