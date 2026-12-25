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
