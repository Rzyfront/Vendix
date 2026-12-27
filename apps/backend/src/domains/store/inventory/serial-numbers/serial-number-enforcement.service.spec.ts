import { SerialNumberEnforcementService } from './serial-number-enforcement.service';

/** La exigencia no cambia; el mensaje dice en español qué producto y cuántos. */
describe('SerialNumberEnforcementService.requireConfirmedSerials — mensaje', () => {
  const build = (requires_serial_numbers: boolean, valid = 0) =>
    new SerialNumberEnforcementService(
      {
        products: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ requires_serial_numbers, name: 'Celular' }),
        },
        inventory_serial_numbers: { count: jest.fn().mockResolvedValue(valid) },
      } as never,
      {} as never,
    );

  it('faltan: nombra el producto y cuántos', async () => {
    await expect(
      build(true).requireConfirmedSerials(7, 3, [1]),
    ).rejects.toMatchObject({
      errorCode: 'SERIAL_REQUIRED_001',
      message: 'Faltan números de serie de «Celular»: 2 de 3.',
    });
  });

  it('sobran: también se rechaza', async () => {
    await expect(
      build(true).requireConfirmedSerials(7, 1, [1, 2]),
    ).rejects.toMatchObject({
      errorCode: 'SERIAL_REQUIRED_001',
      message:
        'Sobran números de serie de «Celular»: se indicaron 2 y son 1.',
    });
  });

  it('un serial que ya salió se rechaza en español', async () => {
    await expect(
      build(true, 1).requireConfirmedSerials(7, 2, [1, 2]),
    ).rejects.toMatchObject({
      errorCode: 'SERIAL_REQUIRED_001',
      message: expect.stringContaining('números de serie de «Celular»'),
    });
  });

  it('completos, o producto sin serial: pasa', async () => {
    await expect(
      build(true, 2).requireConfirmedSerials(7, 2, [1, 2]),
    ).resolves.toBeUndefined();
    await expect(
      build(false).requireConfirmedSerials(7, 2, []),
    ).resolves.toBeUndefined();
  });
});
