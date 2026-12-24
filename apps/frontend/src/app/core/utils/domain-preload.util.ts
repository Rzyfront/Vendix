/** Lo que deja el script de `index.html` que pide el dominio mientras baja el JS. */
interface DomainPreload {
  url: string;
  /** Nunca se rechaza: `null` si la consulta falló. */
  body: Promise<unknown>;
}

/**
 * Respuesta adelantada de `url`, una sola vez. `null` si no se pidió, falló o es
 * de otra dirección: quien llama hace la consulta normal, con sus reintentos.
 */
export async function takeDomainPreload<T>(
  url: string,
  host: { __vendixDomain?: DomainPreload } | undefined = typeof window === 'undefined'
    ? undefined
    : (window as unknown as { __vendixDomain?: DomainPreload }),
): Promise<T | null> {
  const preload = host?.__vendixDomain;
  if (!host || !preload) return null;
  // Un reintento de la persona debe consultar de nuevo.
  delete host.__vendixDomain;
  if (preload.url !== url) return null;
  try {
    return ((await preload.body) as T | null) ?? null;
  } catch {
    return null;
  }
}
