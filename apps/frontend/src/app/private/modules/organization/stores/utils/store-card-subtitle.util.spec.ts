import { StoreType } from '../interfaces/store.interface';
import { storeCardSubtitle } from './store-card-subtitle.util';

describe('storeCardSubtitle (QUI-1073)', () => {
  const formatStoreType = (type: StoreType) =>
    type === StoreType.PHYSICAL ? 'Física' : `label:${type}`;

  it('returns the organization name for a store with organizations.name', () => {
    const item = {
      organizations: { id: 1, name: 'Org X', slug: 'org-x' },
      store_type: StoreType.PHYSICAL,
    };

    expect(storeCardSubtitle(item, formatStoreType)).toBe('Org X');
  });

  it('falls back to the store type label when the organization is missing', () => {
    const item = { store_type: StoreType.PHYSICAL } as Parameters<
      typeof storeCardSubtitle
    >[0];

    expect(storeCardSubtitle(item, formatStoreType)).toBe('Física');
  });

  it("returns 'N/A' when neither organization nor store type are present", () => {
    expect(storeCardSubtitle({} as never, formatStoreType)).toBe('N/A');
    expect(storeCardSubtitle(undefined, formatStoreType)).toBe('N/A');
  });

  it('never returns an object or "[object Object]"', () => {
    const results = [
      storeCardSubtitle(
        {
          organizations: { id: 1, name: 'Org X', slug: 'org-x' },
          store_type: StoreType.ONLINE,
        },
        formatStoreType,
      ),
      storeCardSubtitle(
        { organizations: null, store_type: StoreType.ONLINE } as never,
        formatStoreType,
      ),
      storeCardSubtitle(
        { organizations: { name: { nested: true } } } as never,
        formatStoreType,
      ),
    ];

    for (const result of results) {
      expect(typeof result).toBe('string');
      expect(result).not.toContain('[object Object]');
    }
  });
});
