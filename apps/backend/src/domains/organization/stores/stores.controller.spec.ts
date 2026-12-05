import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';
import { StoresController } from './stores.controller';

/**
 * QUI-1077: the controller used to catch service errors and return
 * `responseService.notFound/conflict/error(...)` as the body, so Nest answered
 * HTTP 200 with `statusCode: 404` inside. Errors must reach the global filter
 * as exceptions so the HTTP status is real.
 */
describe('Organization StoresController — errors as real HTTP statuses (QUI-1077)', () => {
  const storeNotFound = () => new VendixHttpException(ErrorCodes.ORG_STORE_001);

  let service: Record<string, jest.Mock>;
  let controller: StoresController;

  beforeEach(() => {
    service = {
      create: jest.fn(),
      findAll: jest.fn(),
      checkCode: jest.fn(),
      getGlobalDashboard: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
      getStoreSettings: jest.fn(),
      updateStoreSettings: jest.fn(),
      resetStoreSettings: jest.fn(),
      getDashboard: jest.fn(),
    };
    controller = new StoresController(
      service as any,
      new ResponseService(),
      {} as any,
    );
  });

  async function caught(promise: Promise<unknown>): Promise<HttpException> {
    try {
      const body = await promise;
      throw new Error(`expected rejection, got body ${JSON.stringify(body)}`);
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      return error as HttpException;
    }
  }

  function expectStoreNotFound(error: HttpException) {
    expect(error.getStatus()).toBe(404);
    expect(error.getResponse()).toMatchObject({
      error_code: 'ORG_STORE_001',
      message: 'Tienda no encontrada',
    });
  }

  describe('PATCH :id (update)', () => {
    it('rejects with 404 «Tienda no encontrada» when the store does not exist', async () => {
      service.update.mockRejectedValue(storeNotFound());

      expectStoreNotFound(await caught(controller.update(999999, {} as any)));
    });

    it.each([
      [new BadRequestException('bad'), 400],
      [new ConflictException('dup'), 409],
      [new ForbiddenException('no'), 403],
    ])('propagates a 4xx from the service with its status (%s)', async (thrown, status) => {
      service.update.mockRejectedValue(thrown);

      const error = await caught(controller.update(1, {} as any));
      expect(error).toBe(thrown);
      expect(error.getStatus()).toBe(status);
    });

    it('rethrows unexpected errors instead of answering 200', async () => {
      const boom = new Error('db down');
      service.update.mockRejectedValue(boom);

      await expect(controller.update(1, {} as any)).rejects.toBe(boom);
    });

    it('keeps the happy path body', async () => {
      const store = { id: 1, name: 'Centro' };
      service.update.mockResolvedValue(store);

      await expect(controller.update(1, {} as any)).resolves.toEqual(
        new ResponseService().updated(store, 'Tienda actualizada exitosamente'),
      );
    });
  });

  it('GET :id rejects with 404 when the store does not exist', async () => {
    service.findOne.mockRejectedValue(storeNotFound());

    expectStoreNotFound(await caught(controller.findOne(999999)));
  });

  describe('DELETE :id', () => {
    it('rejects with 404 when the store does not exist', async () => {
      service.remove.mockRejectedValue(storeNotFound());

      expectStoreNotFound(await caught(controller.remove(999999)));
    });

    it('rejects with 400 and the Spanish message when the store has active orders', async () => {
      service.remove.mockRejectedValue(
        new BadRequestException('Cannot delete store with active orders'),
      );

      const error = await caught(controller.remove(1));
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toMatchObject({
        message: 'No se puede eliminar la tienda porque tiene órdenes activas',
      });
    });
  });

  it('GET :id/settings rejects with 404 when the store does not exist', async () => {
    service.getStoreSettings.mockRejectedValue(storeNotFound());

    expectStoreNotFound(await caught(controller.getSettings(999999)));
  });

  it('PATCH :id/settings rejects with 404 when the store does not exist', async () => {
    service.updateStoreSettings.mockRejectedValue(storeNotFound());

    expectStoreNotFound(
      await caught(controller.updateSettings(999999, {} as any)),
    );
  });

  it('POST :id/settings/reset rejects with 404 when the store does not exist', async () => {
    service.resetStoreSettings.mockRejectedValue(storeNotFound());

    expectStoreNotFound(await caught(controller.resetSettings(999999)));
  });

  it('GET :id/stats rethrows service errors', async () => {
    service.getDashboard.mockRejectedValue(storeNotFound());

    expect((await caught(controller.getStoreStats(999999, {} as any))).getStatus()).toBe(404);
  });

  it('GET stats rethrows unexpected errors', async () => {
    const boom = new Error('db down');
    service.getGlobalDashboard.mockRejectedValue(boom);

    await expect(controller.getStats()).rejects.toBe(boom);
  });

  it('GET / rethrows unexpected errors', async () => {
    const boom = new Error('db down');
    service.findAll.mockRejectedValue(boom);

    await expect(controller.findAll({} as any, {} as any)).rejects.toBe(boom);
  });

  describe('POST / (create)', () => {
    it('rejects with 409 on a duplicated store (P2002)', async () => {
      service.create.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), {
          code: 'P2002',
          meta: { target: ['slug'] },
        }),
      );

      const error = await caught(controller.create({} as any, {} as any));
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse()).toMatchObject({
        message: 'La tienda ya existe en esta organización',
      });
    });

    it('propagates a service ConflictException with its status', async () => {
      const thrown = new ConflictException('Store slug already exists');
      service.create.mockRejectedValue(thrown);

      await expect(controller.create({} as any, {} as any)).rejects.toBe(thrown);
    });
  });

  describe('GET check-code', () => {
    it('answers 200 with available:false when the code exists (frontend reads it)', async () => {
      service.checkCode.mockResolvedValue(true);

      const body: any = await controller.checkCode('TC01');
      expect(body.success).toBe(true);
      expect(body.data).toEqual({ available: false });
    });

    it('answers available:true when the code is free', async () => {
      service.checkCode.mockResolvedValue(false);

      const body: any = await controller.checkCode('TC02');
      expect(body.data).toEqual({ available: true });
    });

    it('rethrows unexpected errors', async () => {
      const boom = new Error('db down');
      service.checkCode.mockRejectedValue(boom);

      await expect(controller.checkCode('TC03')).rejects.toBe(boom);
    });
  });
});
