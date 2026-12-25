import { VendixHttpException } from '@common/errors';
import { RouteFlowController } from './route-flow.controller';

describe('RouteFlowController.quickClose (QUI-1376)', () => {
  const quickClose = jest.fn();
  const previewQuickClose = jest.fn();
  const controller = new RouteFlowController(
    { quickClose, previewQuickClose } as any,
    {} as any,
    {} as any,
    {} as any,
    { success: (data: unknown, message: string) => ({ data, message }) } as any,
  );
  const dto = (action: 'deliver' | 'release' | 'reject') => ({
    preview_token: 't',
    received_total: 0,
    stops: [{ stop_id: 1, action }],
  });
  const userWith = (...names: string[]) => ({
    user: {
      roles: ['staff'],
      permissions: names.map((name) => ({ name, status: 'active' })),
    },
  });
  const SETTLE = 'store:dispatch_routes:settle';
  const RELEASE = 'store:dispatch_routes:release_stop';

  beforeEach(() => {
    quickClose.mockReset().mockResolvedValue({ already_closed: false });
    previewQuickClose.mockReset().mockResolvedValue({ stops: [] });
  });

  it('no deja cerrar a quien no puede liquidar paradas', async () => {
    await expect(
      controller.quickClose(7, dto('deliver'), userWith()),
    ).rejects.toBeInstanceOf(VendixHttpException);
    expect(quickClose).not.toHaveBeenCalled();
  });

  it('sacar una remisión pide además el permiso de sacarla de la ruta', async () => {
    await expect(
      controller.quickClose(7, dto('release'), userWith(SETTLE)),
    ).rejects.toBeInstanceOf(VendixHttpException);
    await controller.quickClose(7, dto('release'), userWith(SETTLE, RELEASE));
    await controller.quickClose(7, dto('reject'), userWith(SETTLE));
    expect(quickClose).toHaveBeenCalledTimes(2);
  });

  it('la vista previa avisa desde el comienzo, con los mismos permisos', async () => {
    await expect(controller.previewQuickClose(7, {}, userWith())).rejects.toThrow(
      'No tienes permiso para registrar las paradas',
    );
    const release = { stops: dto('release').stops };
    await expect(
      controller.previewQuickClose(7, release, userWith(SETTLE)),
    ).rejects.toThrow('No tienes permiso para sacar remisiones');
    expect(previewQuickClose).not.toHaveBeenCalled();

    await controller.previewQuickClose(7, {}, userWith(SETTLE));
    await controller.previewQuickClose(7, release, userWith(SETTLE, RELEASE));
    expect(previewQuickClose).toHaveBeenCalledTimes(2);
  });

  it('un permiso inactivo no cuenta', async () => {
    const user = {
      user: { roles: [], permissions: [{ name: SETTLE, status: 'inactive' }] },
    };
    await expect(controller.quickClose(7, dto('deliver'), user)).rejects.toBeInstanceOf(
      VendixHttpException,
    );
  });

  it('el segundo toque responde que ya estaba cerrada', async () => {
    quickClose.mockResolvedValue({ already_closed: true });
    await expect(
      controller.quickClose(7, dto('deliver'), userWith(SETTLE)),
    ).resolves.toMatchObject({ message: 'La ruta ya estaba cerrada' });
  });
});
