import { IMPORT_ENABLED_SCOPE, IMPORT_MAX_ROWS } from '../../contracts/import-decisions';
import {
  IMPORT_ROW_LIMIT_OPTIONS,
  importLoadRowLimit,
  importRowLimit,
  importRunRowLimit,
  tooManySheetsError,
} from './tabular-limits';
import { TABULAR_WORKER_SOURCE } from './tabular-worker.source';

/** u6-00 · two caps (§16.1): what is read (50.000) and what is loaded (`max_rows`). */
describe('topes de filas y hojas (§14.9 «Entrega básica»)', () => {
  it('10.000 filas por cargar entran; 10.001 no, y dice cuántas, el máximo y qué hacer', () => {
    expect(IMPORT_ENABLED_SCOPE.max_rows).toBe(10_000);
    expect(importLoadRowLimit(10_000)).toBeUndefined();
    expect(importLoadRowLimit(10_001)).toMatchObject({ rows: 10_001, max: 10_000, can_split: false });
    expect(importLoadRowLimit(23_000)?.reason).toBe(
      'Hay 23.000 filas por cargar y el máximo por importación es 10.000. Divide el archivo y súbelo por partes',
    );
  });

  it('50.000 filas leídas entran; 50.001 no', () => {
    expect(importRowLimit(IMPORT_MAX_ROWS)).toBeUndefined();
    expect(importRowLimit(50_001)).toMatchObject({ rows: 50_001, max: 50_000, can_split: false });
    expect(importRowLimit(73_000)?.reason).toBe(
      'Tu archivo tiene 73.000 filas y podemos leer hasta 50.000. Divide el archivo y súbelo por partes',
    );
  });

  it('varios archivos que suman más del máximo: el aviso habla de la suma, no de un archivo', () => {
    expect(importRunRowLimit([30_000, 30_000])).toMatchObject({
      rows: 60_000,
      can_split: false,
      reason: 'Tus 2 archivos suman 60.000 filas y podemos leer hasta 50.000 por importación. Quita alguno y súbelo en otra importación',
    });
    expect(importRunRowLimit([73_000, 0, null])?.reason).toContain('Tu archivo tiene 73.000 filas');
  });

  it('ninguna tarjeta de tope ofrece «Dividir»', () => {
    expect(IMPORT_ROW_LIMIT_OPTIONS).toEqual([{ value: 'remove_file', label: 'Quitar archivo' }]);
  });

  it('un libro con demasiadas hojas: el mismo mensaje en sus dos copias', () => {
    expect(tooManySheetsError(25).message).toBe('El libro tiene 25 hojas y el máximo son 20. Divide el libro en varios archivos');
    expect(TABULAR_WORKER_SOURCE).toContain("'. Divide el libro en varios archivos'");
    expect(TABULAR_WORKER_SOURCE).not.toContain('Guarda solo las hojas');
  });
});
