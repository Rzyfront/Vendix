import { importFileSha256 } from './import-run.api';
import { sha256ByPieces } from './import-sha256';

const MB = 1024 * 1024;
const bytesOf = (length: number): Uint8Array<ArrayBuffer> => Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8)) & 0xff);
const native = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** u6-12 · la huella de un archivo grande sin traerlo entero a la memoria del navegador. */
describe('importFileSha256 (u6-12)', () => {
  it('por trozos da lo mismo que el navegador, en cada borde de bloque y de trozo', async () => {
    expect(await sha256ByPieces(new Blob(['abc']))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 191, 192, 1000]) {
      const bytes = bytesOf(length);
      expect([length, await sha256ByPieces(new Blob([bytes]), 128)]).toEqual([length, await native(bytes)]);
    }
  });

  it('un archivo de más de 25 MB nunca se pide entero; uno pequeño sigue como siempre', async () => {
    const bytes = bytesOf(26 * MB + 5);
    const big = new Blob([bytes]);
    const whole = spyOn(big, 'arrayBuffer').and.callThrough();
    const pieces = spyOn(big, 'slice').and.callThrough();
    expect(await importFileSha256(big)).toBe(await native(bytes));
    expect(whole).not.toHaveBeenCalled();
    expect(Math.max(...pieces.calls.allArgs().map(([from, to]) => to! - from!))).toBeLessThanOrEqual(4 * MB);
    const small = bytesOf(100);
    expect(await importFileSha256(new Blob([small]))).toBe(await native(small));
  });
});
