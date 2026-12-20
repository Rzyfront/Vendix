import { getPanelSessionEnvironment } from '../../core/utils/panel-session.util';

const MARKETING_HOSTS = ['vendix.online', 'www.vendix.online'];
const PRERENDER_ROOT = 'app-root[data-marketing-prerender]';

/**
 * SEO-TECH-11: arranque comercial solo cuando el documento es el prerender de la
 * portada (CloudFront sirve /marketing/index.html en vendix.online/) y no hay
 * sesión de panel. El shell neutro no lleva el marcador, así que un `/` servido
 * por él nunca entra aquí. Con sesión de panel arranca la app normal, que
 * redirige `/` al panel.
 */
export function shouldUseMarketingEntry(
  location: Pick<Location, 'hostname' | 'pathname'>,
  doc: Document,
): boolean {
  return (
    MARKETING_HOSTS.includes(location.hostname) &&
    location.pathname === '/' &&
    doc.querySelector(PRERENDER_ROOT) !== null &&
    getPanelSessionEnvironment() === null
  );
}

/**
 * La app normal monta un árbol distinto del HTML de la portada: no puede
 * hidratarlo. `ngSkipHydration` hace que Angular vacíe la raíz al montar, y sin
 * `ngh` no intenta emparejar los nodos de la portada.
 */
export function discardMarketingPrerender(doc: Document): void {
  const root = doc.querySelector(PRERENDER_ROOT);
  if (!root) return;
  root.setAttribute('ngSkipHydration', '');
  root.removeAttribute('ngh');
}
