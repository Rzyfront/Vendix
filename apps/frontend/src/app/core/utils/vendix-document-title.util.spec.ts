import { Title } from '@angular/platform-browser';
import { AppType } from '../models/environment.enum';
import {
  NEUTRAL_DOCUMENT_TITLE,
  VENDIX_DOCUMENT_TITLE,
  syncGenericDocumentTitle,
} from './vendix-document-title.util';

describe('syncGenericDocumentTitle — pantallas de Vendix sin «Tienda en línea»', () => {
  function sync(current: string, env: AppType | null, url: string): string {
    const title = new Title(document.implementation.createHTMLDocument(current));
    syncGenericDocumentTitle(title, env, url);
    return title.getTitle();
  }

  const vendixScreens: [AppType, string][] = [
    [AppType.VENDIX_LANDING, '/'],
    [AppType.VENDIX_LANDING, '/legal/terminos'],
    [AppType.VENDIX_LANDING, '/ayuda'],
    [AppType.STORE_ADMIN, '/admin/vex'],
    [AppType.ORG_ADMIN, '/onboarding'],
    [AppType.STORE_DELIVERY, '/repartos'],
    [AppType.STORE_ECOMMERCE, '/auth/login?returnUrl=%2F'],
    [AppType.ORG_LANDING, '/auth/login'],
    [AppType.STORE_HOME, '/auth/login'],
    [AppType.ORG_LANDING, '/pricing'],
    [AppType.STORE_LANDING, '/pricing?plan=pro'],
  ];
  for (const [env, url] of vendixScreens) {
    it(`${env} ${url}: título de Vendix`, () => {
      expect(sync(NEUTRAL_DOCUMENT_TITLE, env, url)).toBe(VENDIX_DOCUMENT_TITLE);
    });
  }

  const storeScreens: [AppType, string][] = [
    [AppType.STORE_ECOMMERCE, '/'],
    [AppType.STORE_ECOMMERCE, '/catalog'],
    [AppType.STORE_ECOMMERCE, '/administracion'],
    [AppType.STORE_ECOMMERCE, '/pricing'],
    [AppType.STORE_LANDING, '/'],
    [AppType.ORG_LANDING, '/'],
  ];
  for (const [env, url] of storeScreens) {
    it(`${env} ${url}: sigue neutro y no hereda el título de Vendix`, () => {
      expect(sync(NEUTRAL_DOCUMENT_TITLE, env, url)).toBe(NEUTRAL_DOCUMENT_TITLE);
      expect(sync(VENDIX_DOCUMENT_TITLE, env, url)).toBe(NEUTRAL_DOCUMENT_TITLE);
    });
  }

  it('no pisa el título propio de una página ni de una tienda', () => {
    expect(sync('Iniciar sesión | Vendix', AppType.VENDIX_LANDING, '/auth/login')).toBe('Iniciar sesión | Vendix');
    expect(sync('Mi tienda', AppType.STORE_ECOMMERCE, '/auth/login')).toBe('Mi tienda');
  });

  it('con el dominio sin resolver no toca nada', () => {
    expect(sync(NEUTRAL_DOCUMENT_TITLE, null, '/auth/login')).toBe(NEUTRAL_DOCUMENT_TITLE);
  });
});
