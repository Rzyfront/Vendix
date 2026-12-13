/**
 * C7 (Parte C): avisos no bloqueantes que el backend devuelve en `warnings[]`
 * al guardar settings (p. ej. NIT cambiado con la DIAN ya activa). Funciona con
 * la respuesta plana (organización) o dentro del envelope `data` (tienda).
 * Un aviso mal formado se ignora; nunca lanza.
 */
export function extractSettingsWarnings(response: unknown): string[] {
  const root = response as {
    warnings?: unknown;
    data?: { warnings?: unknown };
  } | null;
  const raw = root?.warnings ?? root?.data?.warnings;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((w) => (w as { message?: unknown } | null)?.message)
    .filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
}
