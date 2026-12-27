import { roleLabel } from './role-label.util';

interface NamedEntity {
  name?: string | null;
}

export interface UserRoleContext {
  user?: { roles?: string[] | null } | null;
  organization?: NamedEntity | null;
  store?: NamedEntity | null;
}

/** The person's most relevant role and where: «Dueño de Café Central». */
export function userRoleDisplay(context: UserRoleContext | null | undefined): string {
  if (!context?.user) return 'Administrador';

  const { user, organization, store } = context;
  const roles = user.roles ?? [];
  if (roles.includes('super_admin')) return 'Super Administrador';
  if (roles.includes('admin')) return 'Administrador';
  if (roles.includes('owner')) {
    if (organization && store) return `Dueño de ${store.name}`;
    if (organization) return `Dueño de ${organization.name}`;
    return 'Dueño';
  }
  if (roles.includes('manager')) {
    return store ? `Gerente de ${store.name}` : 'Gerente';
  }
  return roleLabel(roles[0]) || 'Usuario';
}
