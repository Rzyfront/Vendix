import { parsePucCsv, pucTypeForCode, readImportRowErrors } from './puc-csv';

/**
 * r3 H2 — Como contador, subo en el asistente el CSV de mi plan tal como lo
 * exporta mi software: nombres con comas entre comillas, separador punto y
 * coma, tipos en mayúscula o en español, o sin columna de tipo. Veo cada línea
 * con error antes de importar y nada se envía mientras quede alguna.
 */
describe('parsePucCsv (r3 H2)', () => {
  it('nombres con comas entre comillas y tipos en mayúscula o en español', () => {
    const csv = [
      'code,name,account_type,parent_code',
      '5,Gastos,GASTOS,',
      '51,Operacionales de administración,Expense,5',
      '5135,Servicios,gasto,51',
      '513550,"Transporte, Fletes y Acarreos",Gasto,5135',
      '15,"Propiedades, planta y equipo",Activo,',
      '1592,"Depreciación ""acumulada""",ASSET,15',
    ].join('\r\n');
    const { rows, errors } = parsePucCsv(csv);
    expect(errors).toEqual([]);
    expect(rows.find((r) => r.code === '513550')).toEqual({
      code: '513550',
      name: 'Transporte, Fletes y Acarreos',
      account_type: 'expense',
      parent_code: '5135',
    });
    expect(rows.find((r) => r.code === '15')?.name).toBe('Propiedades, planta y equipo');
    expect(rows.find((r) => r.code === '1592')?.name).toBe('Depreciación "acumulada"');
    expect(rows.find((r) => r.code === '5')).toEqual({ code: '5', name: 'Gastos', account_type: 'expense' });
  });

  it('separador punto y coma, BOM y encabezados en español; sin tipo se deduce de la clase', () => {
    const csv = '﻿Código;Nombre\n1;Activo\n2408;Impuesto sobre las ventas por pagar\n413505;Venta de mercancías, al detal\n';
    const { rows, errors } = parsePucCsv(csv);
    expect(errors).toEqual([]);
    expect(rows.map((r) => [r.code, r.account_type])).toEqual([
      ['1', 'asset'],
      ['2408', 'liability'],
      ['413505', 'revenue'],
    ]);
    expect(rows[2].name).toBe('Venta de mercancías, al detal');
    expect(pucTypeForCode('613505')).toBe('expense');
    expect(pucTypeForCode('810505')).toBeNull();
  });

  it('lista cada línea con error: coma sin comillas, tipo desconocido, código, repetida, clase de orden', () => {
    const csv = [
      'code,name,account_type',
      '513550,Transporte, Fletes y Acarreos,expense',
      '1105,Caja,banana',
      '11A,Código malo,asset',
      '1105,Caja otra vez,asset',
      '810505,Bienes recibidos en custodia,',
      '110505,Caja general,asset',
    ].join('\n');
    const { rows, errors } = parsePucCsv(csv);
    expect(errors.map((e) => e.line)).toEqual([2, 3, 4, 6]);
    expect(errors[0].message).toContain('escríbelo entre comillas');
    expect(errors[1].message).toContain('«banana»');
    expect(errors[2].message).toContain('«11A»');
    expect(errors[3].message).toContain('cuentas de orden');
    // 1105 «Caja otra vez» is the first valid 1105 (line 3 was rejected).
    expect(rows.map((r) => r.code)).toEqual(['1105', '110505']);
  });

  it('sin code/name en el encabezado o sin filas no hay cuentas', () => {
    expect(parsePucCsv('cuenta_x,nombre_y\n1,Activo').errors[0].message).toContain('code y name');
    expect(parsePucCsv('code,name\n').rows).toEqual([]);
  });

  it('lee los errores por fila que devuelve el backend', () => {
    expect(
      readImportRowErrors({ row_errors: [{ row: 2, code: '1105', message: 'El tipo «banana» no se reconoce.' }, { bad: 1 }] }),
    ).toEqual(['El tipo «banana» no se reconoce.']);
    expect(readImportRowErrors(null)).toEqual([]);
  });
});
