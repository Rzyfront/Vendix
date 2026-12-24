import { AppType } from '../models/environment.enum';
import { getPanelSessionEnvironment } from './panel-session.util';

describe('panel-session.util — sesión de panel guardada (SEO-TECH-11)', () => {
  const KEYS = [
    'vendix_auth_state',
    'vendix_user_environment',
    'vendix_logged_out_recently',
  ];
  const SESSION = JSON.stringify({ user: { id: 1 }, tokens: { access_token: 't' } });
  const clear = () => KEYS.forEach((k) => localStorage.removeItem(k));

  beforeEach(clear);
  afterEach(clear);

  it('sin sesión: null', () => {
    expect(getPanelSessionEnvironment()).toBeNull();
  });

  for (const env of [
    AppType.ORG_ADMIN,
    AppType.STORE_ADMIN,
    AppType.VENDIX_ADMIN,
    AppType.STORE_DELIVERY,
    AppType.API_PARTNER_ADMIN,
  ]) {
    it(`sesión de panel ${env}: devuelve su entorno`, () => {
      localStorage.setItem('vendix_auth_state', SESSION);
      localStorage.setItem('vendix_user_environment', env);
      expect(getPanelSessionEnvironment()).toBe(env);
    });
  }

  it('sesión de cliente de tienda: null', () => {
    localStorage.setItem('vendix_auth_state', SESSION);
    localStorage.setItem('vendix_user_environment', AppType.STORE_ECOMMERCE);
    expect(getPanelSessionEnvironment()).toBeNull();
  });

  it('entorno de panel sin token o sin usuario: null', () => {
    localStorage.setItem('vendix_user_environment', AppType.STORE_ADMIN);
    expect(getPanelSessionEnvironment()).toBeNull();
    localStorage.setItem('vendix_auth_state', JSON.stringify({ user: { id: 1 }, tokens: null }));
    expect(getPanelSessionEnvironment()).toBeNull();
    localStorage.setItem('vendix_auth_state', JSON.stringify({ tokens: { access_token: 't' } }));
    expect(getPanelSessionEnvironment()).toBeNull();
  });

  it('JSON dañado: null, sin excepción', () => {
    localStorage.setItem('vendix_user_environment', AppType.STORE_ADMIN);
    localStorage.setItem('vendix_auth_state', '{"user":');
    expect(getPanelSessionEnvironment()).toBeNull();
  });

  it('localStorage bloqueado: null, sin excepción', () => {
    spyOn(Storage.prototype, 'getItem').and.throwError('SecurityError');
    expect(getPanelSessionEnvironment()).toBeNull();
  });

  it('cierre de sesión de hace menos de 30 s: descarta el entorno, también al repetir', () => {
    localStorage.setItem('vendix_auth_state', SESSION);
    localStorage.setItem('vendix_user_environment', AppType.STORE_ADMIN);
    localStorage.setItem('vendix_logged_out_recently', String(Date.now() - 5000));
    expect(getPanelSessionEnvironment()).toBeNull();
    expect(getPanelSessionEnvironment()).toBeNull();
  });

  it('cierre de sesión antiguo: no descarta la sesión actual', () => {
    localStorage.setItem('vendix_auth_state', SESSION);
    localStorage.setItem('vendix_user_environment', AppType.STORE_ADMIN);
    localStorage.setItem('vendix_logged_out_recently', String(Date.now() - 60000));
    expect(getPanelSessionEnvironment()).toBe(AppType.STORE_ADMIN);
    expect(getPanelSessionEnvironment()).toBe(AppType.STORE_ADMIN);
  });
});
