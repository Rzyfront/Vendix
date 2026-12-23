import { RequestContextService } from './request-context.service';

/**
 * C1 (Parte C, r1 H17) — reabrir un mes exige el dueño o un rol de SISTEMA
 * `owner`/`admin`. Los roles personalizados no pueden llamarse igual que uno
 * de sistema (organization/roles/roles.service.ts:206,
 * store/roles/store-roles.service.ts:239), así que la comparación exacta
 * distingue «Admin» o «ADMIN» del rol de sistema.
 */
describe('RequestContextService.isOwnerOrAdmin · H17', () => {
  const base = { user_id: 1, organization_id: 1, is_super_admin: false };
  const check = (ctx: Record<string, unknown>) =>
    RequestContextService.run(ctx as never, () =>
      RequestContextService.isOwnerOrAdmin(),
    );

  it.each([
    ['is_owner', { ...base, is_owner: true, roles: [] }],
    ['system owner role', { ...base, is_owner: false, roles: ['owner'] }],
    ['system admin role', { ...base, is_owner: false, roles: ['manager', 'admin'] }],
  ])('%s passes', (_label, ctx) => {
    expect(check(ctx)).toBe(true);
  });

  it.each([['Admin'], ['ADMIN'], ['Owner'], ['org_admin'], ['ORG_ADMIN'], ['manager']])(
    'role %s does not pass',
    (role) => {
      expect(check({ ...base, is_owner: false, roles: [role] })).toBe(false);
    },
  );

  it('without context does not pass', () => {
    expect(RequestContextService.isOwnerOrAdmin()).toBe(false);
  });
});
