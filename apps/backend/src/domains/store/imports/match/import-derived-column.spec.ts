import { movedRef, virtualColumns } from '../staging/staging-layout';

/** u6-20 · the cell of a SKU or a supplier code the file has no column for. */
describe('derived columns', () => {
  it('exist only while the file has no column for the field', () => {
    expect(virtualColumns(['sku'], [{ field: 'name' }, { field: null }])).toEqual([{ ref: '@sku', field: 'sku' }]);
    expect(virtualColumns(['sku'], [{ field: 'sku' }])).toEqual([]);
  });

  it('what the person wrote in them survives a corrected file with its columns moved', () => {
    const at = new Map([[0, 2]]);
    expect(movedRef('@sku', at)).toBe('@sku');
    expect(movedRef('0', at)).toBe('2');
    expect(movedRef('1', at)).toBeNull();
  });
});
