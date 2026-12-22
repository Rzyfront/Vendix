/**
 * QUI-1332 — reglas puras del aviso «Nueva actualización disponible».
 *
 * La versión sale del CONTENIDO del bundle (apps/frontend/scripts/app-version.cjs), nunca del
 * commit ni de la fecha: un deploy con el mismo código publica el mismo identificador.
 */

export const APP_VERSION_URL = '/app-version.json';
/** Siempre es la shell neutra de la app: spa-rewrite.js nunca la cambia por la comercial. */
export const APP_SHELL_URL = '/index.html';
const APP_VERSION_META = 'vendix-app-version';
const APP_NAME = 'vendix-web';
const VERSION_RE = /^[0-9a-f]{32}$/;

/** Primer recordatorio; después se duplica: 5, 10, 20, 40, 80… minutos. */
export const FIRST_REMINDER_MS = 5 * 60_000;

/** Espera después del aviso número `timesShown` (1 = el primero que vio la persona). */
export function reminderDelayMs(timesShown: number): number {
  const step = Math.min(Math.max(timesShown, 1) - 1, 20);
  return FIRST_REMINDER_MS * 2 ** step;
}

export function isVersionId(value: unknown): value is string {
  return typeof value === 'string' && VERSION_RE.test(value);
}

/** Versión del HTML con el que cargó esta pestaña; null en la portada comercial, el prerender o en local. */
export function readDocumentVersion(doc: Document): string | null {
  const value = doc.querySelector(`meta[name="${APP_VERSION_META}"]`)?.getAttribute('content');
  return isVersionId(value) ? value : null;
}

/** Solo acepta el formato exacto que publica el deploy; cualquier otra cosa es null. */
export function parsePublishedVersion(body: string): string | null {
  try {
    const data = JSON.parse(body) as { app?: unknown; version?: unknown } | null;
    return data && data.app === APP_NAME && isVersionId(data.version) ? data.version : null;
  } catch {
    return null;
  }
}

export interface PublishedShell {
  version: string;
  /** JS y CSS que el HTML nuevo necesita para arrancar. */
  assets: string[];
}

export function parsePublishedShell(html: string): PublishedShell | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const version = readDocumentVersion(doc);
  if (!version) return null;
  const assets = new Set<string>();
  doc.querySelectorAll('script[src], link[rel="modulepreload"], link[rel="stylesheet"]').forEach((el) => {
    const url = el.getAttribute('src') ?? el.getAttribute('href');
    if (url && !/^(https?:)?\/\//.test(url)) assets.add(url.startsWith('/') ? url : `/${url}`);
  });
  return assets.size ? { version, assets: [...assets] } : null;
}

/** Falló la descarga de un pedazo de la app (mensajes de Chrome, Firefox y Safari). */
export function isChunkLoadError(error: unknown): boolean {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  return (
    message.includes('Failed to fetch dynamically imported module') ||
    message.includes('error loading dynamically imported module') ||
    message.includes('Importing a module script failed') ||
    message.includes('is not a valid JavaScript MIME type') ||
    message.includes('Outdated Optimize Dep')
  );
}

/** Angular no incluye la causa cuando un `@defer` sin `@error` no pudo bajar su código: solo NG0750. */
export function isDeferLoadError(error: unknown): boolean {
  return Math.abs(Number((error as { code?: unknown } | null)?.code)) === 750;
}

const COMMERCIAL_HOSTS = ['vendix.online', 'www.vendix.online'];
const COMMERCIAL_HOST_APP_PATHS = /^\/(admin|super-admin|superadmin|repartos|onboarding)(\/|$)/;

/** Portada y páginas comerciales de vendix.online: ahí nunca se avisa. */
export function isCommercialPage(location: Pick<Location, 'hostname' | 'pathname'>): boolean {
  return COMMERCIAL_HOSTS.includes(location.hostname) && !COMMERCIAL_HOST_APP_PATHS.test(location.pathname);
}

export interface ReminderEntry {
  count: number;
  nextAt: number;
}

const REMINDER_KEY = 'vendix:update-reminder';
const REMINDER_TTL_MS = 30 * 24 * 60 * 60_000;

/**
 * Escalera de recordatorios, compartida entre pestañas. La clave es la versión que la persona
 * tiene abierta, no la publicada: si sale otra más nueva, la escalera sigue donde iba, y al
 * actualizar empieza limpia sin tocar la de otra pestaña que siga en la versión anterior.
 */
export class ReminderLadder {
  /** Respaldo si el navegador no deja escribir en localStorage o alguien lo borra. */
  private memory: ReminderEntry | null = null;

  constructor(
    private readonly version: string,
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  ) {}

  read(now: number): ReminderEntry | null {
    const stored = this.readAll()[this.version] ?? null;
    const entry = !stored || (this.memory && this.memory.count > stored.count) ? this.memory : stored;
    // Un reloj del equipo atrasado no puede dejar el aviso mudo para siempre.
    return entry && { ...entry, nextAt: Math.min(entry.nextAt, now + reminderDelayMs(entry.count)) };
  }

  isDue(now: number): boolean {
    const entry = this.read(now);
    return !entry || now >= entry.nextAt;
  }

  /**
   * Toma el turno de mostrar el aviso. Desde ese momento cuenta como «Recordarme más tarde»:
   * si cierran la pestaña o lo ignoran, el siguiente ya quedó agendado y otra pestaña no lo repite.
   */
  claim(now: number): boolean {
    if (!this.isDue(now)) return false;
    this.write((this.read(now)?.count ?? 0) + 1, now);
    return true;
  }

  /** Reinicia la espera actual desde ahora, sin subir de escalón. Sin avisos previos no hay nada que aplazar. */
  snooze(now: number): void {
    const entry = this.read(now);
    if (entry) this.write(entry.count, now);
  }

  private write(count: number, now: number): void {
    this.memory = { count, nextAt: now + reminderDelayMs(count) };
    const all = this.readAll();
    for (const [version, entry] of Object.entries(all)) {
      if (entry.nextAt < now - REMINDER_TTL_MS) delete all[version];
    }
    all[this.version] = this.memory;
    try {
      this.storage?.setItem(REMINDER_KEY, JSON.stringify(all));
    } catch {
      // Sin espacio o bloqueado: queda la copia en memoria de esta pestaña.
    }
  }

  private readAll(): Record<string, ReminderEntry> {
    try {
      const data: unknown = JSON.parse(this.storage?.getItem(REMINDER_KEY) ?? '{}');
      if (!data || typeof data !== 'object') return {};
      return Object.fromEntries(
        Object.entries(data as Record<string, ReminderEntry>).filter(
          ([, e]) => Number.isFinite(e?.count) && Number.isFinite(e?.nextAt),
        ),
      );
    } catch {
      return {};
    }
  }
}
