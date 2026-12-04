import {
  isOrganizationOwned,
  organizationOwnedLabel,
  withOrganizationOwnedLabel,
} from './organization-owned.util';

describe('organization-owned.util (R4, F1-R9)', () => {
  const org = { owner_scope: 'organization' as const, owner_label: 'De la organización' };

  it('marks only rows the store API labels as organization-owned', () => {
    expect(isOrganizationOwned(org)).toBe(true);
    expect(isOrganizationOwned({})).toBe(false);
    expect(isOrganizationOwned(null)).toBe(false);
  });

  it('shows «De la organización» next to the name, and nothing for the store’s own rows', () => {
    expect(withOrganizationOwnedLabel('Presupuesto 2027', org)).toBe(
      'Presupuesto 2027 · De la organización',
    );
    expect(withOrganizationOwnedLabel('Presupuesto 2027', {})).toBe('Presupuesto 2027');
    expect(organizationOwnedLabel({ owner_scope: 'organization' })).toBe('De la organización');
    expect(organizationOwnedLabel({})).toBeNull();
  });
});
