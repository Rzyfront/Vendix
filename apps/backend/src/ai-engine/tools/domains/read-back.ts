/**
 * «Listo» de verdad: después de escribir, la herramienta vuelve a leer y
 * responde con lo que quedó, no con lo que se pidió.
 *
 * Si la relectura falla, el cambio YA se aplicó: responder con un error haría
 * que se repitiera. Se dice que quedó sin comprobar y cómo comprobarlo.
 */
export type ReadBack<R> =
  | { verificado: true; quedo: R }
  | { verificado: false; nota: string };

export async function readBack<T, R>(
  read: () => Promise<T>,
  project: (fresh: NonNullable<T>) => R,
  howToCheck: string,
): Promise<ReadBack<R>> {
  try {
    const fresh = await read();
    if (fresh !== null && fresh !== undefined) {
      return { verificado: true, quedo: project(fresh as NonNullable<T>) };
    }
  } catch {
    // Cae a «sin comprobar»: la escritura no se deshace por una lectura fallida.
  }
  return {
    verificado: false,
    nota: `El cambio se envió, pero no pude volver a leerlo para confirmarlo. No lo repitas: compruébalo con ${howToCheck} antes de decir que quedó.`,
  };
}
