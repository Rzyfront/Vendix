import type { ReadBack } from './read-back';

/**
 * Para releer un borrado físico con `readBack`: el 404 ES la confirmación.
 * Cualquier otro fallo se propaga y la respuesta queda «sin comprobar», para
 * no convertir un timeout en «eliminado».
 */
export async function stillExists(
  read: () => Promise<unknown>,
): Promise<{ existe: boolean }> {
  try {
    await read();
    return { existe: true };
  } catch (error) {
    if ((error as { getStatus?: () => number })?.getStatus?.() === 404) {
      return { existe: false };
    }
    throw error;
  }
}

/**
 * Tras borrar: si al releer todavía aparece, el borrado queda sin confirmar en
 * vez de contarse como hecho. Va alrededor del `readBack` del borrado.
 */
export function confirmGone<R>(answer: ReadBack<R>): ReadBack<R> {
  if (!answer.verificado) return answer;
  if ((answer.quedo as { existe?: unknown } | null)?.existe !== true) {
    return answer;
  }
  return {
    verificado: false,
    nota: 'Lo volví a leer y todavía aparece: no quedó eliminado. No digas que se eliminó ni lo repitas sin revisarlo antes.',
  };
}
