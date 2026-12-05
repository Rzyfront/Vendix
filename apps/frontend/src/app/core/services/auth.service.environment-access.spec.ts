import { AuthService } from './auth.service';

/**
 * Login gate of the frontend: which app each primary role may open. S18 adds
 * the partner app (API_PARTNER_ADMIN) for owner/admin; the rest is unchanged.
 */
describe('AuthService.validateUserEnvironmentAccess', () => {
  const allows = (roles: string[], env: string): boolean =>
    AuthService.prototype.validateUserEnvironmentAccess.call({}, roles, env);

  it('owner and admin may open the partner app', () => {
    expect(allows(['owner'], 'API_PARTNER_ADMIN')).toBeTrue();
    expect(allows(['admin'], 'api_partner_admin')).toBeTrue();
  });

  it('other roles may not open the partner app', () => {
    expect(allows(['manager'], 'API_PARTNER_ADMIN')).toBeFalse();
    expect(allows(['employee'], 'API_PARTNER_ADMIN')).toBeFalse();
    expect(allows(['carrier'], 'API_PARTNER_ADMIN')).toBeFalse();
    expect(allows(['customer'], 'API_PARTNER_ADMIN')).toBeFalse();
  });

  it('keeps every existing rule', () => {
    expect(allows(['owner'], 'ORG_ADMIN')).toBeTrue();
    expect(allows(['owner'], 'STORE_ADMIN')).toBeTrue();
    expect(allows(['owner'], 'VENDIX_ADMIN')).toBeFalse();
    expect(allows(['super_admin'], 'VENDIX_ADMIN')).toBeTrue();
    expect(allows(['manager'], 'STORE_ADMIN')).toBeTrue();
    expect(allows(['manager'], 'ORG_ADMIN')).toBeFalse();
    expect(allows(['customer'], 'STORE_ECOMMERCE')).toBeTrue();
    expect(allows(['carrier'], 'STORE_DELIVERY')).toBeTrue();
    expect(allows([], 'ORG_ADMIN')).toBeFalse();
  });
});
