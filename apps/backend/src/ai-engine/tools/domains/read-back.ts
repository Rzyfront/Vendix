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

/** Tope de `summary`: el plan de varios pasos descarta uno más largo. */
const SUMMARY_MAX = 200;

/**
 * `summary` es la línea que ve la persona, en su tarjeta o en un plan de varios
 * pasos. Se envía cuando hay algo que advertir; sin avisos no se envía. Lo que
 * va primero no se corta.
 */
export function cautionSummary(
  ...parts: Array<string | null | undefined | false>
): { summary?: string } {
  const text = parts.filter(Boolean).join(' ');
  if (!text) return {};
  return {
    summary:
      text.length > SUMMARY_MAX
        ? `${text.slice(0, SUMMARY_MAX - 1).trimEnd()}…`
        : text,
  };
}

const UNCONFIRMED_SUMMARY =
  'El cambio se envió, pero no pude confirmar cómo quedó. Revísalo antes de repetirlo.';

/**
 * La línea que se guarda en la conversación y se lee en voz alta al aplicar una
 * tarjeta: el `summary` de la herramienta o, si no pudo releer, el aviso de que
 * quedó sin confirmar. Sin nada que decir devuelve null; no se inventa un «listo».
 */
export function appliedSummary(output: string): string | null {
  try {
    const parsed = JSON.parse(output) as {
      summary?: unknown;
      verificado?: unknown;
    } | null;
    if (typeof parsed?.summary === 'string' && parsed.summary.trim()) {
      return parsed.summary.trim();
    }
    return parsed?.verificado === false ? UNCONFIRMED_SUMMARY : null;
  } catch {
    // No toda herramienta responde JSON: un texto corto ya es la frase.
    const text = output?.trim();
    return text && text.length <= 400 ? text : null;
  }
}

/** Los avisos de una operación en una línea; si son varios, lo dice antes. */
export function warningsLine(avisos: readonly unknown[]): string | null {
  if (!avisos.length) return null;
  const text = avisos.map(String).join(' ');
  return avisos.length > 1 ? `Hay ${avisos.length} avisos: ${text}` : text;
}
