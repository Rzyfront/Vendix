import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import {
  CARRIER_ROUTE_UPDATED_EVENT,
  assertExpectedDriverInTx,
  emitCarrierRouteUpdated,
} from './carrier-route-guard';

/** QUI-660 r3 — guard del conductor esperado y aviso «planilla actualizada». */
describe('carrier-route-guard', () => {
  const STORE_ID = 10;
  const DRIVER = 7;

  afterEach(() => jest.restoreAllMocks());

  describe('emitCarrierRouteUpdated', () => {
    const assigned = (overrides: Record<string, unknown> = {}) => ({
      id: 500,
      route_number: 'PLN-500',
      is_carrier_route: false,
      is_primary_driver_external: false,
      driver_user_id: DRIVER,
      ...overrides,
    });
    let emitter: { emit: jest.Mock };

    const actor = (user_id: number | undefined) =>
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: STORE_ID, user_id } as ReturnType<
          typeof RequestContextService.getContext
        >);

    beforeEach(() => {
      emitter = { emit: jest.fn() };
    });

    it('la tienda cambia una planilla asignada → emite el evento al conductor', () => {
      actor(1);
      const emitted = emitCarrierRouteUpdated(
        emitter as unknown as EventEmitter2,
        STORE_ID,
        assigned(),
        'stops_added',
      );
      expect(emitted).toBe(true);
      expect(emitter.emit).toHaveBeenCalledWith(CARRIER_ROUTE_UPDATED_EVENT, {
        store_id: STORE_ID,
        route_id: 500,
        route_number: 'PLN-500',
        driver_user_id: DRIVER,
        change: 'stops_added',
      });
    });

    it('actor = conductor → no emite', () => {
      actor(DRIVER);
      expect(
        emitCarrierRouteUpdated(
          emitter as unknown as EventEmitter2,
          STORE_ID,
          assigned(),
          'reordered',
        ),
      ).toBe(false);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('ruta del pool (is_carrier_route) → no emite', () => {
      actor(1);
      emitCarrierRouteUpdated(
        emitter as unknown as EventEmitter2,
        STORE_ID,
        assigned({ is_carrier_route: true }),
        'dispatched',
      );
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('sin conductor o con conductor externo → no emite', () => {
      actor(1);
      emitCarrierRouteUpdated(
        emitter as unknown as EventEmitter2,
        STORE_ID,
        assigned({ driver_user_id: null }),
        'edited',
      );
      emitCarrierRouteUpdated(
        emitter as unknown as EventEmitter2,
        STORE_ID,
        assigned({ is_primary_driver_external: true }),
        'edited',
      );
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('assertExpectedDriverInTx', () => {
    const txWith = (rows: unknown[]) => {
      const tx = { $queryRaw: jest.fn().mockResolvedValue(rows) };
      return tx as typeof tx & Prisma.TransactionClient;
    };

    it('sin expectedDriverUserId no consulta nada', async () => {
      const tx = txWith([]);
      await assertExpectedDriverInTx(tx, 500, STORE_ID);
      await assertExpectedDriverInTx(tx, 500, STORE_ID, {});
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('bloquea la fila por id + store_id con FOR UPDATE y acepta al conductor', async () => {
      const tx = txWith([
        { driver_user_id: DRIVER, is_primary_driver_external: false },
      ]);
      await assertExpectedDriverInTx(tx, 500, STORE_ID, {
        expectedDriverUserId: DRIVER,
      });
      const [strings, ...values] = tx.$queryRaw.mock.calls[0];
      expect((strings as TemplateStringsArray).join('?')).toContain(
        'FOR UPDATE',
      );
      expect(values).toEqual([500, STORE_ID]);
    });

    it.each([
      ['otro conductor', [{ driver_user_id: 8, is_primary_driver_external: false }]],
      ['conductor externo', [{ driver_user_id: DRIVER, is_primary_driver_external: true }]],
      ['sin conductor', [{ driver_user_id: null, is_primary_driver_external: false }]],
      ['ruta inexistente', []],
    ])('%s → 404 CARRIER_NO_ACTIVE_ROUTE', async (_label, rows) => {
      const err = await assertExpectedDriverInTx(txWith(rows), 500, STORE_ID, {
        expectedDriverUserId: DRIVER,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect((err as VendixHttpException).getStatus()).toBe(404);
      expect((err as VendixHttpException).errorCode).toBe(
        'CARRIER_NO_ACTIVE_ROUTE',
      );
    });
  });
});
