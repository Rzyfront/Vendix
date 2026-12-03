import { StoreListItem, StoreType } from '../interfaces/store.interface';

/**
 * Mobile card subtitle for the organization store list (QUI-1073).
 *
 * `ItemListComponent` calls `subtitleTransform` with the whole item, so the
 * transform must read the nested organization name itself. Falls back to the
 * store type label (same formatter as the table badge), then to 'N/A'.
 */
export function storeCardSubtitle(
  item: Pick<StoreListItem, 'organizations' | 'store_type'> | null | undefined,
  formatStoreType: (type: StoreType) => string,
): string {
  const organizationName = item?.organizations?.name;
  if (typeof organizationName === 'string' && organizationName.trim()) {
    return organizationName;
  }
  if (item?.store_type) {
    return formatStoreType(item.store_type);
  }
  return 'N/A';
}
