/**
 * Same branch the backend accepts for each withholding type
 * (`withholdingConceptAccountRule`): retefuente 2365, reteiva 2367,
 * reteica 2368.
 */
export function withholdingAccountPrefixesFor(
  type: string | null | undefined,
): readonly string[] {
  switch (type) {
    case 'reteiva':
      return ['2367'];
    case 'reteica':
      return ['2368'];
    default:
      return ['2365'];
  }
}
