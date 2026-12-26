import type { ApplyCtx } from '../contracts/import-target-handler.types';
import { isWhole, nextPageMark, readPageMark, reconcileInterrupted, reconcileUpdated, remainingMark, withoutOriginals } from './import-interrupted';
import type { ImportMatchRow } from './import-existing.types';

/** u6-26 · the mark of a page (§13.4). The adoption runs in `import-apply.interrupted.postgres.spec.ts`. */
const row = (id: number, data: Record<string, unknown> = {}): ImportMatchRow =>
  ({ id, data, group_key: null, action: 'create', status: 'valid' }) as unknown as ImportMatchRow;
const at = new Date('2026-12-24T10:00:00.000Z');

describe('u6-26 · marca de una página', () => {
  const customers = {
    findExisting: jest.fn(),
    recheckExisting: jest.fn(),
    homonymOf: (data: Record<string, unknown>) => ({ names: [], phone: null, strong: !!data.document_number }),
  };

  it('separa las filas sin llave fuerte y no guarda ningún valor del archivo', () => {
    const mark = nextPageMark(null, [row(1, { document_number: '10203040' }), row(2, { first_name: 'Ana' })], customers, '7', at);
    expect(mark).toEqual({ last_row_id: '7', at: [at.toISOString()], missing: [1], keyless: [2] });
    expect(JSON.stringify(mark)).not.toMatch(/10203040|Ana/);
  });

  it('un segundo intento conserva lo marcado por el primero y suma su hora', () => {
    const first = nextPageMark(null, [row(1)], {}, null, at);
    const second = nextPageMark(first, [row(2)], {}, null, new Date(at.getTime() + 60_000));
    expect(second).toMatchObject({ missing: [1, 2], at: [at.toISOString(), '2026-12-24T10:01:00.000Z'] });
  });

  it('se quita con la página, salvo las filas que una página más corta no alcanzó', () => {
    const mark = nextPageMark(null, [row(1), row(2)], {}, null, at);
    expect(remainingMark(mark, [{ id: 1 }, { id: 2 }])).toBeNull();
    expect(remainingMark(mark, [{ id: 1 }])).toMatchObject({ missing: [2] });
  });

  it('el registro que cambia la página se guarda antes del primer intento; el segundo no lo pisa y se quita con su fila', () => {
    const changed = (name: string) => ({ updates: [2], originals: { products: { 9: { name } } } });
    const first = nextPageMark(null, [row(1)], {}, null, at, changed('Antes'));
    const second = nextPageMark(first, [row(1)], {}, null, at, changed('Lo que dejó el corte'));
    expect(second).toMatchObject(changed('Antes'));
    expect(readPageMark(JSON.parse(JSON.stringify(second)))).toEqual(second);
    expect(remainingMark(second, [{ id: 1 }])).toMatchObject({ missing: [], ...changed('Antes') });
    expect(remainingMark(second, [{ id: 2 }])).toEqual({ last_row_id: null, at: second.at, missing: [1], keyless: [] });
    expect(remainingMark(second, [{ id: 1 }, { id: 2 }])).toBeNull();
  });

  it('una marca que no se entiende sigue contando como página empezada', () => {
    expect(readPageMark(null)).toBeNull();
    expect(readPageMark({ missing: 'x', at: ['nunca'] })).toEqual({ last_row_id: null, at: [], missing: [], keyless: [] });
  });

  it('compara lo guardado como lo escribe cada servicio: sin mayúsculas, tildes ni el redondeo de los valores', () => {
    const change = (before: string | null, after: string | null, field = 'name') => ({ field, before, after });
    expect(isWhole([change('Ana Gómez', 'ANA  GOMEZ'), change('4000.56', '4000.555')])).toBe(true);
    expect(isWhole([change('Ana Gómez', 'Ana Ruiz')])).toBe(false);
    expect(isWhole([change('4000.57', '4000.555')])).toBe(false);
    expect(isWhole([change(null, '5', 'stock_quantity')], ['stock_quantity'])).toBe(true);
  });

  it('un destino que no reconoce sus registros no vuelve a escribir las filas marcadas', async () => {
    const mark = nextPageMark(null, [row(1)], {}, null, at);
    const { adopted, rejected } = await reconcileInterrupted({}, [row(1), row(9)], mark, {} as ApplyCtx);
    expect([...rejected]).toEqual([1]);
    expect(adopted.size).toBe(0);
  });

  describe('una página que solo actualizaba (u6-34)', () => {
    const changed = { updates: [2, 3, 4], originals: { suppliers: { 9: { phone: '6011234567' } } } };
    const mark = nextPageMark(null, [], {}, '1', at, changed);
    const update = (id: number, existing_id: number | null = 9) => ({ ...row(id), action: 'update', existing_id }) as ImportMatchRow;

    it('sin los datos de los registros la marca conserva los ids y las horas', () => {
      const left = withoutOriginals(JSON.parse(JSON.stringify(mark)));
      expect(left).toEqual({ last_row_id: '1', at: [at.toISOString()], missing: [], keyless: [], updates: [2, 3, 4] });
      expect(readPageMark(left)).toMatchObject({ updates: [2, 3, 4], originals: {} });
    });

    it('cada fila sale como el destino la reconoce: cambiada, por revisar o sin tocar', async () => {
      const done = { row_id: 2n, status: 'updated' as const, entity_id: 9 };
      const adoptUpdated = jest.fn().mockResolvedValue(new Map<number, unknown>([[2, done], [3, null]]));
      const { adopted, rejected } = await reconcileUpdated({ adoptUpdated }, [update(2), update(3), update(4), update(8)], mark, {} as ApplyCtx);
      expect([...adopted]).toEqual([[2, done]]);
      expect([...rejected]).toEqual([3]);
      expect(adoptUpdated.mock.calls[0][0].map((u: { record_id: number; row: { id: number } }) => [u.row.id, u.record_id])).toEqual([[2, 9], [3, 9], [4, 9]]);
      expect(adoptUpdated.mock.calls[0][1]).toEqual(changed.originals);
    });

    it('un destino que no sabe reconocer lo que cambió las deja todas por revisar', async () => {
      const { adopted, rejected } = await reconcileUpdated({}, [update(2), update(3)], mark, {} as ApplyCtx);
      expect([adopted.size, [...rejected]]).toEqual([0, [2, 3]]);
    });
  });
});
