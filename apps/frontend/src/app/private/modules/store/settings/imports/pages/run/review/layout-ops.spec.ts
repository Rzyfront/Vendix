import type { ImportLayoutOp } from '../../../services/review.api';
import { importAddLayoutOp, importColumnIndex, importSplitPreview } from './layout-ops';

describe('Ajustes de una tabla (u5-03, §7.6)', () => {
  const split = (col: number): ImportLayoutOp => ({ op: 'split', col, separator: ';' });

  it('unir dos columnas corre las que siguen y descarta lo que se partió en ellas', () => {
    const ops = [split(0), split(2), split(4), { op: 'header_row', row_ref: 'a' } as ImportLayoutOp];
    expect(importAddLayoutOp(ops, { op: 'merge', cols: [1, 2] })).toEqual([
      split(0),
      split(3),
      { op: 'header_row', row_ref: 'a' },
      { op: 'merge', cols: [1, 2] },
    ]);
  });

  it('partir otra vez la misma columna y elegir otros encabezados reemplaza; quitar filas se suma', () => {
    expect(importAddLayoutOp([split(1)], { op: 'split', col: 1, separator: '|' })).toEqual([{ op: 'split', col: 1, separator: '|' }]);
    expect(importAddLayoutOp([{ op: 'header_row', row_ref: 'a' }], { op: 'header_row', row_ref: 'b' })).toEqual([
      { op: 'header_row', row_ref: 'b' },
    ]);
    expect(importAddLayoutOp([{ op: 'drop_rows', row_refs: ['a'] }], { op: 'drop_rows', row_refs: ['a', 'b'] })).toEqual([
      { op: 'drop_rows', row_refs: ['a', 'b'] },
    ]);
  });

  it('solo una columna del archivo tiene lugar propio', () => {
    expect([importColumnIndex('3'), importColumnIndex('~3'), importColumnIndex('~3.2')]).toEqual([3, null, null]);
  });

  it('la vista previa parte como el servidor: sin distinguir mayúsculas y sin tomar el texto como patrón', () => {
    expect(importSplitPreview('Camisa TALLA M', { text: ' talla ' })).toEqual(['Camisa', 'M']);
    expect(importSplitPreview('a.b', { text: '.' })).toEqual(['a', 'b']);
    expect(importSplitPreview('uno   dos', '  ')).toEqual(['uno', 'dos']);
    expect(importSplitPreview('', ';')).toEqual(['']);
  });
});
