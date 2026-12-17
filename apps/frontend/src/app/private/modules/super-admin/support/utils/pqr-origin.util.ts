/**
 * Who sent a PQRS, as resolved by the server (`sender_origin`). `unknown` is a
 * store PQRS from before the origin was recorded: never guessed.
 */
export type PqrSenderOrigin = 'store' | 'customer' | 'platform' | 'unknown';

export function pqrSenderOriginLabel(
  origin: PqrSenderOrigin | null | undefined,
): string {
  switch (origin) {
    case 'store':
      return 'Equipo de la tienda';
    case 'customer':
      return 'Cliente final';
    case 'platform':
      return 'Formulario de Vendix';
    default:
      return 'Sin dato de origen';
  }
}
