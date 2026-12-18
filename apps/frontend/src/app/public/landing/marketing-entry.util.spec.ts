import {
  discardMarketingPrerender,
  shouldUseMarketingEntry,
} from './marketing-entry.util';

describe('marketing-entry.util — qué arranca en vendix.online/ (SEO-TECH-11)', () => {
  const ROOT = { hostname: 'vendix.online', pathname: '/' };
  const page = (root: string) =>
    new DOMParser().parseFromString(`<body>${root}</body>`, 'text/html');
  const prerender = () =>
    page('<app-root data-marketing-prerender ngh="0"><h1>Portada</h1></app-root>');
  const clear = () => {
    localStorage.removeItem('vendix_auth_state');
    localStorage.removeItem('vendix_user_environment');
    localStorage.removeItem('vendix_logged_out_recently');
  };
  const signIn = (env: string) => {
    localStorage.setItem(
      'vendix_auth_state',
      JSON.stringify({ user: { id: 1 }, tokens: { access_token: 't' } }),
    );
    localStorage.setItem('vendix_user_environment', env);
  };

  beforeEach(clear);
  afterEach(clear);

  it('sin sesión: arranque comercial, en el dominio y en www', () => {
    expect(shouldUseMarketingEntry(ROOT, prerender())).toBeTrue();
    expect(
      shouldUseMarketingEntry({ ...ROOT, hostname: 'www.vendix.online' }, prerender()),
    ).toBeTrue();
  });

  it('con sesión de panel: arranca la app normal', () => {
    signIn('STORE_ADMIN');
    expect(shouldUseMarketingEntry(ROOT, prerender())).toBeFalse();
  });

  it('sesión de cliente de tienda: arranque comercial', () => {
    signIn('STORE_ECOMMERCE');
    expect(shouldUseMarketingEntry(ROOT, prerender())).toBeTrue();
  });

  it('JSON dañado: arranque comercial, sin excepción', () => {
    signIn('STORE_ADMIN');
    localStorage.setItem('vendix_auth_state', '{');
    expect(shouldUseMarketingEntry(ROOT, prerender())).toBeTrue();
  });

  it('otro host, otra ruta o el shell neutro: app normal', () => {
    expect(shouldUseMarketingEntry({ ...ROOT, hostname: 'tienda.test' }, prerender())).toBeFalse();
    expect(shouldUseMarketingEntry({ ...ROOT, pathname: '/pricing' }, prerender())).toBeFalse();
    expect(shouldUseMarketingEntry(ROOT, page('<app-root></app-root>'))).toBeFalse();
  });

  it('la app normal sobre la portada no hidrata sus nodos; el shell neutro no cambia', () => {
    const doc = prerender();
    discardMarketingPrerender(doc);
    const root = doc.querySelector('app-root')!;
    expect(root.hasAttribute('ngSkipHydration')).toBeTrue();
    expect(root.hasAttribute('ngh')).toBeFalse();

    const neutral = page('<app-root ngh="0"></app-root>');
    discardMarketingPrerender(neutral);
    expect(neutral.querySelector('app-root')!.getAttribute('ngh')).toBe('0');
    expect(neutral.querySelector('app-root')!.hasAttribute('ngSkipHydration')).toBeFalse();
  });
});
