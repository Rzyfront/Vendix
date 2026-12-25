import { startRead } from './start-read.util';

describe('startRead', () => {
  it('arranca de inmediato y entrega el valor al esperarla', async () => {
    const run = jest.fn().mockResolvedValue(7);
    const read = startRead(run);
    expect(run).toHaveBeenCalledTimes(1);
    await expect(read).resolves.toBe(7);
  });

  it('un fallo que nadie espera no queda como rechazo sin manejar', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    startRead(() => Promise.reject(new Error('nadie me espera')));
    startRead(() => {
      throw new Error('tampoco si lanza en el acto');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('el fallo llega intacto a quien sí la espera', async () => {
    const failure = new Error('sin certificado');
    await expect(startRead(() => Promise.reject(failure))).rejects.toBe(failure);
  });
});
