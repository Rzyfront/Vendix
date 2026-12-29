import { aiTableGroups, hasNamedColumns, type AiGroupTable } from './ai-table-groups';

/** Qué páginas leídas con IA son una sola pregunta (u4-09). */
const page = (n: number, headers: string[], header: unknown = null): AiGroupTable =>
  ({
    id: BigInt(n),
    source_id: 1,
    table_key: `ai-p${n}`,
    is_manual: false,
    locator: `pág. ${n}`,
    status: 'pending',
    target_key: null,
    column_map: headers.map((h, i) => ({ column_index: i, header: h, field: null })),
    decided_by: null,
    document_header: header,
  }) as unknown as AiGroupTable;
const keys = (tables: AiGroupTable[]) => aiTableGroups(tables).map((group) => group.map((t) => t.table_key));

describe('aiTableGroups', () => {
  it('mismas columnas en el mismo orden: un grupo; con otras o en otro orden, aparte', () => {
    expect(keys([page(1, ['Ref', 'Cant']), page(2, ['REF', ' cant ']), page(3, ['Cant', 'Ref'])])).toEqual([['ai-p1', 'ai-p2'], ['ai-p3']]);
  });

  it('una página sin títulos no se junta por su posición con la que sí los trae', () => {
    expect(keys([page(1, ['Ref', 'Cant']), page(2, ['', '']), page(3, ['Columna A', 'Columna B'])])).toEqual([['ai-p1'], ['ai-p2', 'ai-p3']]);
  });

  it('sin títulos: juntas solo con el mismo número de columnas; la que no dice cuántas tiene sigue a su documento (u5-46)', () => {
    expect(keys([page(1, ['', '', '']), page(2, ['', '', '', '', '']), page(3, ['Columna 1', 'Columna 2', 'Columna 3'])])).toEqual([['ai-p1', 'ai-p3'], ['ai-p2']]);
    expect(keys([page(1, []), page(2, ['', '', '']), page(3, ['Ref', 'Cant'])])).toEqual([['ai-p1', 'ai-p2'], ['ai-p3']]);
  });

  it('dos proveedores sin número ni total son dos preguntas; el NIT solo en la primera página no parte la factura (u5-46)', () => {
    const nit = (value: string) => [{ key: 'NIT', value }];
    const names = ['Ref', 'Cant'];
    expect(keys([page(1, names, nit('900123456')), page(2, names), page(3, names, nit('901999888')), page(4, names)])).toEqual([['ai-p1', 'ai-p2'], ['ai-p3', 'ai-p4']]);
    expect(keys([page(1, names, nit('900123456')), page(2, names), page(3, names), page(4, names)])).toEqual([['ai-p1', 'ai-p2', 'ai-p3', 'ai-p4']]);
  });

  it('«Columna SKU» es un título; «Columna C» en la tercera posición, no', () => {
    expect(hasNamedColumns(page(1, ['Columna A', 'Columna 2', 'Columna C']))).toBe(false);
    expect(hasNamedColumns(page(1, ['Columna SKU']))).toBe(true);
    expect(keys([page(1, ['Columna SKU', 'Ref']), page(2, ['', 'Ref'])])).toEqual([['ai-p1'], ['ai-p2']]);
  });
});
