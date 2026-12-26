/**
 * Lo que una escritura ya aplicada cuenta de su relectura (`readBack`), para
 * los dos caminos de aprobación: el lote y el paso suelto. Sin esto, el «no
 * pude confirmarlo, no lo repitas» de la herramienta no llega a la persona.
 */

/** Va al inicio: un recorte posterior del resumen no puede quitar el aviso. */
export const UNCONFIRMED_PREFIX =
  'Sin confirmar, no lo repitas antes de revisarlo: ';
const UNCONFIRMED_ALONE =
  'El cambio se envió, pero quedó sin confirmar. No lo repitas: revísalo antes.';
/** Lo que guarda el paso de un plan (`markCurrentChangeStep`). */
export const APPLIED_SUMMARY_MAX = 300;
/** Tope por escritura: el modelo recibe hasta 25 en un mismo turno. */
const READ_BACK_DETAIL_MAX = 400;

const cut = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

function parseOutput(output: unknown): Record<string, unknown> | null {
  if (typeof output !== 'string') return null;
  try {
    const parsed = JSON.parse(output);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * `revisar` lo usan las listas (`store-list.factory`): ahí `verificado: false`
 * también significa «se leyó y quedó distinto», y su resumen ya lo explica.
 */
export function isUnconfirmedWrite(output: unknown): boolean {
  const parsed = parseOutput(output);
  return parsed?.verificado === false && parsed.revisar === undefined;
}

/** El resumen de la herramienta, con el aviso si no se pudo releer. */
export function withUnconfirmedNotice(
  output: unknown,
  summary: string | null,
  max: number,
): string | null {
  if (!isUnconfirmedWrite(output)) return summary;
  return cut(summary ? `${UNCONFIRMED_PREFIX}${summary}` : UNCONFIRMED_ALONE, max);
}

/** Una línea para el modelo: lo que quedó guardado o cómo comprobarlo. */
export function readBackLine(output: unknown): string | undefined {
  const parsed = parseOutput(output);
  if (!parsed) return undefined;
  if (parsed.verificado === false) {
    // En las listas `quedo` trae lo pedido cuando no se pudo releer: nunca se
    // cuenta como guardado, y `revisar` dice qué falta por comprobar.
    const detail = [parsed.revisar, parsed.nota].find(
      (text) => typeof text === 'string',
    );
    return cut(
      ['sin confirmar.', detail].filter(Boolean).join(' '),
      READ_BACK_DETAIL_MAX,
    );
  }
  if (parsed.quedo === undefined || parsed.quedo === null) return undefined;
  return cut(`guardado: ${JSON.stringify(parsed.quedo)}`, READ_BACK_DETAIL_MAX);
}
