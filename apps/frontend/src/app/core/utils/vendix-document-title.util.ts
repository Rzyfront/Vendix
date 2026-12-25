import type { Title } from '@angular/platform-browser';
import { AppType } from '../models/environment.enum';
import { isPanelAppType } from './panel-session.util';

/** Título de Vendix: el mismo de la portada prerenderizada (`index.marketing-preview.html`). */
export const VENDIX_DOCUMENT_TITLE = 'Vendix — Plataforma de gestión y e-commerce para tu negocio';

/** Título de la shell compartida (`src/index.html`): el que ve una tienda antes de poner el suyo. */
export const NEUTRAL_DOCUMENT_TITLE = 'Tienda en línea';

/** Pantallas de Vendix que también se abren en el dominio de una tienda u organización. */
const VENDIX_SCREEN_PATH =
  /^\/(auth|onboarding|admin|super-admin|superadmin|repartos|authenticate|integraciones)(\/|\?|#|$)/;

/** Planes de Vendix: solo existe en las portadas; en una tienda en línea la dirección es suya. */
const VENDIX_PRICING_PATH = /^\/pricing(\/|\?|#|$)/;

function isVendixScreen(env: AppType, url: string): boolean {
  if (env === AppType.VENDIX_LANDING || isPanelAppType(env) || VENDIX_SCREEN_PATH.test(url)) return true;
  return (
    (env === AppType.ORG_LANDING || env === AppType.STORE_LANDING) && VENDIX_PRICING_PATH.test(url)
  );
}

/**
 * La shell es neutra porque la reciben todas las tiendas, así que una pantalla de Vendix sin
 * título propio se quedaba con «Tienda en línea» en la pestaña. Solo cambia entre los dos títulos
 * genéricos: el de una página, un módulo o una tienda nunca se pisa. Sin entorno resuelto no
 * toca nada, porque todavía no se sabe si el dominio es de una tienda.
 */
export function syncGenericDocumentTitle(title: Title, env: AppType | null, url: string): void {
  if (!env) return;
  const [from, to] = isVendixScreen(env, url)
    ? [NEUTRAL_DOCUMENT_TITLE, VENDIX_DOCUMENT_TITLE]
    : [VENDIX_DOCUMENT_TITLE, NEUTRAL_DOCUMENT_TITLE];
  if (title.getTitle() === from) title.setTitle(to);
}
