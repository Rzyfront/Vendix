import { Injectable } from '@angular/core';
import {
  APP_SHELL_URL,
  APP_VERSION_URL,
  PublishedShell,
  parsePublishedShell,
  parsePublishedVersion,
} from './app-update.util';

const REQUEST_TIMEOUT_MS = 15_000;
/** Bajar la versión nueva completa con un internet lento puede tardar. */
const DOWNLOAD_TIMEOUT_MS = 90_000;

/**
 * QUI-1332 — consulta la versión publicada. Usa `fetch` directo: son archivos estáticos del mismo
 * dominio y no deben pasar por los interceptores de la API (token, tienda, avisos de error).
 */
@Injectable({ providedIn: 'root' })
export class AppUpdateProbeService {
  /**
   * Devuelve la versión nueva SOLO si no hay ninguna duda: dos consultas separadas dicen lo mismo,
   * es distinta a `own` y el index.html publicado ya es el de esa versión. Red caída, portal de
   * wifi, 404, HTML, JSON raro o un deploy a medias dan null.
   */
  async confirmNewVersion(own: string, confirmDelayMs: number): Promise<PublishedShell | null> {
    const first = await this.publishedVersion();
    if (!first || first === own) return null;
    await new Promise((resolve) => setTimeout(resolve, confirmDelayMs));
    if ((await this.publishedVersion()) !== first) return null;
    const shell = await this.publishedShell();
    return shell?.version === first ? shell : null;
  }

  /** Baja a la caché del navegador todo lo que la versión nueva necesita para arrancar. */
  async download(shell: PublishedShell): Promise<boolean> {
    const results = await Promise.all(
      shell.assets.map(async (url) => {
        const body = await this.read(url, /javascript|css/, 'default', DOWNLOAD_TIMEOUT_MS);
        return body !== null;
      }),
    );
    return results.every(Boolean);
  }

  private async publishedVersion(): Promise<string | null> {
    const body = await this.read(APP_VERSION_URL, /json/, 'no-store');
    return body === null ? null : parsePublishedVersion(body);
  }

  private async publishedShell(): Promise<PublishedShell | null> {
    const body = await this.read(APP_SHELL_URL, /html/, 'no-store');
    return body === null ? null : parsePublishedShell(body);
  }

  private async read(
    url: string,
    contentType: RegExp,
    cache: RequestCache,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<string | null> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const response = await fetch(url, { cache, credentials: 'same-origin', signal: abort.signal });
      if (response.status !== 200 || response.redirected) return null;
      if (!contentType.test(response.headers.get('content-type') ?? '')) return null;
      return await response.text();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
