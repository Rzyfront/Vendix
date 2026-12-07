import { ParseIntPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { StoreShippingMethodsController } from './store-shipping-methods.controller';
import { StoreShippingZonesController } from './store-shipping-zones.controller';

/**
 * QUI-571: a rejected shipping request must leave the controller as a thrown
 * exception (so the global filter emits the real HTTP status), never as a
 * returned `responseService.error(...)` envelope answered with 200/201.
 */

const METHODS_HANDLERS: Array<[string, unknown[]]> = [
  ['reEnable', [5]],
  ['getAvailable', []],
  ['getEnabled', []],
  ['getStats', []],
  ['findOne', [5]],
  ['getPolicy', [5]],
  ['enable', [5, {}]],
  ['update', [5, {}]],
  ['disable', [5]],
  ['remove', [5]],
  ['reorder', [{ methods: [] }]],
];

const ZONES_HANDLERS: Array<[string, unknown[]]> = [
  ['getSystemZones', []],
  ['getSystemZoneRates', [3]],
  ['duplicateSystemZone', [3]],
  ['duplicateSystemRate', [3, { target_zone_id: 4 }]],
  ['getStats', []],
  ['getAvailableShippingMethods', []],
  ['getRateTaxOptions', []],
  ['getStoreZones', []],
  ['createZone', [{}]],
  ['updateZone', [3, {}]],
  ['deleteZone', [3]],
  ['getSystemZoneUpdates', [3]],
  ['syncWithSystem', [3]],
  ['getStoreZoneRates', [3]],
  ['createRate', [{}]],
  ['updateRate', [3, {}]],
  ['deleteRate', [3]],
];

/** Service double whose every method rejects with the given error. */
function rejectingService(error: Error): any {
  return new Proxy({}, { get: () => jest.fn().mockRejectedValue(error) });
}

function responseServiceSpy() {
  return {
    success: jest.fn(),
    created: jest.fn(),
    updated: jest.fn(),
    deleted: jest.fn(),
    error: jest.fn(),
  };
}

describe('Store shipping controllers propagate the real HTTP status (QUI-571)', () => {
  describe('StoreShippingMethodsController', () => {
    it.each(METHODS_HANDLERS)(
      '%s rethrows the typed service exception instead of returning an error envelope',
      async (handler, args) => {
        const error = new VendixHttpException(ErrorCodes.SHIP_FIND_001);
        const response = responseServiceSpy();
        const controller = new StoreShippingMethodsController(
          rejectingService(error),
          response as any,
        );

        await expect((controller as any)[handler](...args)).rejects.toBe(error);
        expect(error.getStatus()).toBe(404);
        expect(response.error).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['reEnable', 'methodId'],
      ['findOne', 'methodId'],
      ['getPolicy', 'methodId'],
      ['enable', 'systemMethodId'],
      ['update', 'methodId'],
      ['disable', 'methodId'],
      ['remove', 'methodId'],
    ])('%s validates :%s with ParseIntPipe (real 400)', (handler, param) => {
      const args = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        StoreShippingMethodsController,
        handler,
      );
      const routeArg = Object.values(args).find(
        (arg: any) => arg.data === param,
      ) as { pipes: unknown[] };
      expect(routeArg.pipes).toContain(ParseIntPipe);
    });

    it('ParseIntPipe answers a non-numeric id with a 400 exception', async () => {
      await expect(
        new ParseIntPipe().transform('abc', {
          type: 'param',
          data: 'methodId',
        }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('still wraps successful results with the response service', async () => {
      const method = { id: 5 };
      const service = { findOne: jest.fn().mockResolvedValue(method) };
      const response = responseServiceSpy();
      response.success.mockReturnValue({ success: true, data: method });
      const controller = new StoreShippingMethodsController(
        service as any,
        response as any,
      );

      await expect(controller.findOne(5)).resolves.toEqual({
        success: true,
        data: method,
      });
      expect(service.findOne).toHaveBeenCalledWith(5);
    });
  });

  describe('StoreShippingZonesController', () => {
    it.each(ZONES_HANDLERS)(
      '%s rethrows the typed service exception instead of returning an error envelope',
      async (handler, args) => {
        const error = new VendixHttpException(ErrorCodes.SHIP_PERM_001);
        const response = responseServiceSpy();
        const controller = new StoreShippingZonesController(
          rejectingService(error),
          response as any,
        );

        await expect((controller as any)[handler](...args)).rejects.toBe(error);
        expect(error.getStatus()).toBe(403);
        expect(response.error).not.toHaveBeenCalled();
      },
    );

    it('still wraps successful deletes with the response service', async () => {
      const service = {
        deleteStoreZone: jest.fn().mockResolvedValue(undefined),
      };
      const response = responseServiceSpy();
      response.deleted.mockReturnValue({ success: true });
      const controller = new StoreShippingZonesController(
        service as any,
        response as any,
      );

      await expect(controller.deleteZone(3)).resolves.toEqual({
        success: true,
      });
      expect(service.deleteStoreZone).toHaveBeenCalledWith(3);
    });
  });
});
