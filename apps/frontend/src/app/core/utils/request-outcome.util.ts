/**
 * La petición falló sin saberse si el servidor la aplicó: sin respuesta o con un
 * error 5xx. Un rechazo (4xx) dice que no se hizo.
 */
export function isUnknownOutcome(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status !== 'number' || status < 400 || status >= 500;
}
