import { ApiCatalogService, holdsRoutePermission } from './api-catalog.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { TEMPLATES_PERMISSIONS } from '../../../domains/store/templates/templates-permissions.constant';

/**
 * QUI-1199 r11 H2 · `@Permissions('old', 'new')` admits whoever holds ANY of
 * them (`PermissionsGuard`). Vex/Vexi must offer the same routes: a role with
 * only the old permission keeps seeing its template endpoints.
 */
describe('ApiCatalogService · route permissions mirror the guard (OR)', () => {
  const EMAIL_READ = [
    'store:email_templates:read',
    'store:email_templates:write',
    TEMPLATES_PERMISSIONS.READ,
    TEMPLATES_PERMISSIONS.MANAGE,
  ];
  const EMAIL_WRITE = ['store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE];
  let catalog: ApiCatalogService;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      permissions: [],
      access_token: 'synthetic-test-only',
      is_owner: false,
      is_super_admin: false,
    } as any);
    catalog = new ApiCatalogService({} as any, {} as any, {} as any);
    (catalog as any).entries = [
      { path: 'store/email-template-library', method: 'GET', area: 'store', domain: 'email-template-library', requiredPermissions: EMAIL_READ },
      { path: 'store/email-template-library', method: 'POST', area: 'store', domain: 'email-template-library', requiredPermissions: EMAIL_WRITE },
      { path: 'store/open', method: 'GET', area: 'store', domain: 'open', requiredPermissions: [] },
    ];
  });

  afterEach(() => jest.restoreAllMocks());

  const visible = (scopes: string[]) => catalog.listFor(scopes).map((e) => `${e.method} ${e.path}`);

  it('a supervisor with only the old read permission still sees the email library list', () => {
    expect(visible(['store:email_templates:read'])).toEqual(['GET store/email-template-library', 'GET store/open']);
  });

  it('the new permission alone reaches the same routes as the old one', () => {
    expect(visible([TEMPLATES_PERMISSIONS.MANAGE])).toEqual([
      'GET store/email-template-library',
      'POST store/email-template-library',
      'GET store/open',
    ]);
  });

  it('a role with none of the listed permissions does not see the route', () => {
    expect(visible(['orders:read'])).toEqual(['GET store/open']);
  });

  it('holdsRoutePermission: empty list is open, otherwise any one permission is enough', () => {
    expect(holdsRoutePermission([], [])).toBe(true);
    expect(holdsRoutePermission(['a', 'b'], ['b'])).toBe(true);
    expect(holdsRoutePermission(['a', 'b'], ['c'])).toBe(false);
  });
});
