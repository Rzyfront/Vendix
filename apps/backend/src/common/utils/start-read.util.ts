/**
 * Arranca una lectura AHORA para esperarla más adelante, junto con otras.
 *
 * Sirve para lecturas independientes que antes iban en cadena: se arrancan
 * juntas y se esperan en el MISMO orden de siempre, así que el resultado —y el
 * error que gana cuando fallan varias— no cambia; solo se ahorra la espera.
 *
 * - Un fallo solo se reporta cuando alguien espera la promesa. Si el flujo sale
 *   antes por otro error, el de esta lectura no queda como rechazo sin manejar.
 * - Solo para LECTURAS fuera de una transacción: sobre un `tx` las consultas
 *   comparten conexión y no ganan nada.
 */
export function startRead<T>(run: () => T | PromiseLike<T>): Promise<T> {
  const read = (async () => run())();
  read.catch(() => undefined);
  return read;
}
