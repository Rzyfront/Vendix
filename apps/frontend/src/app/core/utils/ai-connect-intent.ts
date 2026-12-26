/** Solicitud de conexión de una IA que espera a que la persona inicie sesión (QUI-1385). */
const STORAGE_KEY = 'vendix_ai_connect';
/** Lo que dura la solicitud en el servidor. */
const TTL_MS = 30 * 60_000;

export const AI_CONNECT_PATH = '/auth/conectar-ia';

export function rememberAiConnect(uid: string, now = Date.now()): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ uid, at: now }));
  } catch {
    // Sin almacenamiento, la persona vuelve a empezar desde el programa.
  }
}

export function forgetAiConnect(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Igual vence sola.
  }
}

/** Ruta a la que se vuelve después de iniciar sesión, una sola vez. */
export function takeAiConnectRoute(now = Date.now()): string | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as {
      uid?: unknown;
      at?: unknown;
    } | null;
    forgetAiConnect();
    if (
      typeof saved?.uid !== 'string' ||
      !/^[\w-]{1,64}$/.test(saved.uid) ||
      typeof saved.at !== 'number' ||
      now - saved.at > TTL_MS
    ) {
      return null;
    }
    return `${AI_CONNECT_PATH}/${saved.uid}`;
  } catch {
    return null;
  }
}
