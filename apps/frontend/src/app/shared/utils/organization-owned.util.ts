/**
 * R4 (Q43 / DT-80, F1-R9): records of the organization that a store only
 * reads (budgets, fixed assets, payroll novelties with `store_id` null). The
 * store API marks them with `owner_scope: 'organization'` and `owner_label`
 * and answers 403 to any write; the store UI shows the label and no actions.
 */
export interface OrganizationOwnership {
  owner_scope?: 'organization';
  owner_label?: string;
}

export const ORGANIZATION_OWNED_LABEL = 'De la organización';

export function isOrganizationOwned(
  row: OrganizationOwnership | null | undefined,
): boolean {
  return row?.owner_scope === 'organization';
}

/** The label to show, or `null` for the store's own records. */
export function organizationOwnedLabel(
  row: OrganizationOwnership | null | undefined,
): string | null {
  return isOrganizationOwned(row)
    ? row?.owner_label || ORGANIZATION_OWNED_LABEL
    : null;
}

/** `name · De la organización` for organization records; `name` otherwise. */
export function withOrganizationOwnedLabel(
  text: string,
  row: OrganizationOwnership | null | undefined,
): string {
  const label = organizationOwnedLabel(row);
  return label ? `${text} · ${label}` : text;
}
