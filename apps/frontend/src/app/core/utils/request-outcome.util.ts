interface HttpErrorLike {
  status?: unknown;
  error?: { details?: { payment_applied?: unknown; shipped_now?: unknown } } | null;
}

/** El error HTTP, aunque el servicio lo haya envuelto con el original en `cause`. */
function httpErrorOf(error: unknown): HttpErrorLike | null | undefined {
  const wrapped = error as (HttpErrorLike & { cause?: HttpErrorLike }) | null | undefined;
  return typeof wrapped?.status === 'number' ? wrapped : (wrapped?.cause ?? wrapped);
}

/**
 * La petición falló sin saberse si el servidor la aplicó: sin respuesta o con un
 * error 5xx. Un rechazo (4xx) dice que no se hizo.
 */
export function isUnknownOutcome(error: unknown): boolean {
  const status = httpErrorOf(error)?.status;
  return typeof status !== 'number' || status < 400 || status >= 500;
}

/** Falló antes de salir del equipo (una validación de la pantalla): el servidor no recibió nada. */
export function neverSent(error: unknown): boolean {
  const origin = (error as { cause?: unknown } | null)?.cause ?? error;
  return (
    origin instanceof Error &&
    origin.name !== 'TimeoutError' &&
    typeof (origin as { status?: unknown }).status !== 'number'
  );
}

/**
 * Falló, pero el cobro pudo quedar hecho: el servidor dice que cobró antes de fallar
 * (`details.payment_applied`), o no se sabe. Un rechazo sin esa marca no cobró nada.
 */
export function mayHaveCharged(error: unknown): boolean {
  return httpErrorOf(error)?.error?.details?.payment_applied === true || isUnknownOutcome(error);
}

/** El cobro entró y la misma petición alcanzó a despachar la orden antes de fallar. */
export function shippedBeforeFailing(error: unknown): boolean {
  return httpErrorOf(error)?.error?.details?.shipped_now === true;
}

/** Salió del equipo, falló, y el cobro pudo quedar hecho: hay que revisar la orden. */
export function chargeMayBeLost(error: unknown): boolean {
  return mayHaveCharged(error) && !neverSent(error);
}

/** Diferencia que se tolera entre el reloj del equipo y el del servidor. */
const CLOCK_TOLERANCE_MS = 2 * 60_000;

/** `at` (fecha del servidor) no es de antes de `since` (hora del equipo al pedirlo). */
export function happenedSince(at: string | null | undefined, since: number): boolean {
  const time = at ? new Date(at).getTime() : NaN;
  return time >= since - CLOCK_TOLERANCE_MS;
}
