import {
  accountTypeForCode,
  normalizeAccountType,
  planAccountImport,
} from './account-import.util';

/**
 * r3 H2 — Como contador con un plan propio, quiero importar mi PUC por CSV en
 * el asistente y que se valide completo antes de crear nada: si una fila
 * tiene un error, veo cuál y por qué y mi plan no queda a medias; si reintento,
 * las cuentas que ya están no chocan.
 */
describe('planAccountImport (r3 H2)', () => {
  const rows = [
    { code: '1', name: 'Activo' },
    { code: '11', name: 'Disponible' },
    { code: '1105', name: 'Caja' },
    { code: '110505', name: 'Caja general', account_type: 'Asset' },
    { code: '5', name: 'Gastos', account_type: 'GASTOS' },
    { code: '51', name: 'Operacionales de administración' },
    { code: '5135', name: 'Servicios' },
    { code: '513550', name: 'Transporte, fletes y acarreos', account_type: 'gasto' },
  ];

  it('ordena padres antes que hijas, deduce padre, nivel, tipo y auxiliares', () => {
    const plan = planAccountImport([...rows].reverse(), []);
    expect(plan.errors).toEqual([]);
    expect(plan.creates.map((a) => a.code)).toEqual(['1', '11', '1105', '110505', '5', '51', '5135', '513550']);
    const caja = plan.creates.find((a) => a.code === '110505')!;
    expect(caja).toMatchObject({ parent_code: '1105', level: 4, account_type: 'asset', nature: 'debit', accepts_entries: true });
    expect(plan.creates.find((a) => a.code === '1105')).toMatchObject({ parent_code: '11', level: 3, accepts_entries: false });
    // Type with comma in the name, upper case and Spanish synonyms.
    expect(plan.creates.find((a) => a.code === '513550')).toMatchObject({ account_type: 'expense', name: 'Transporte, fletes y acarreos' });
    expect(plan.creates.find((a) => a.code === '5')!.account_type).toBe('expense');
  });

  it('sin columna de tipo lo deduce de la clase; tipos en español o inglés, cualquier caja', () => {
    expect(accountTypeForCode('240802')).toBe('liability');
    expect(accountTypeForCode('310505')).toBe('equity');
    expect(accountTypeForCode('613505')).toBe('expense');
    expect(accountTypeForCode('810505')).toBeNull();
    expect(normalizeAccountType('', '413505')).toBe('revenue');
    expect(normalizeAccountType('Ingresos', '4')).toBe('revenue');
    expect(normalizeAccountType('PASIVO', '2')).toBe('liability');
    expect(normalizeAccountType('Costos de ventas', '6')).toBe('expense');
    expect(normalizeAccountType('banana', '1')).toBeUndefined();
  });

  it('reúne los errores de todas las filas, sin planear nada a medias', () => {
    const plan = planAccountImport(
      [
        { code: '1', name: 'Activo' },
        { code: '1105', name: 'Caja', account_type: 'banana' },
        { code: '11A', name: 'Mal código' },
        { code: '1', name: 'Repetida' },
        { code: '2205', name: 'Proveedores' },
        { code: '110505', name: 'Caja general', parent_code: '1110' },
        { code: '810505', name: 'Orden' },
        { code: '120505', name: '' },
      ],
      [],
    );
    expect(plan.errors.map((e) => [e.row, e.code])).toEqual([
      [2, '1105'],
      [3, '11A'],
      [4, '1'],
      [5, '2205'],
      [6, '110505'],
      [7, '810505'],
      [8, '120505'],
    ]);
    expect(plan.errors[0].message).toContain('«banana»');
    expect(plan.errors[2].message).toContain('repetida en el archivo (también en la fila 1)');
    expect(plan.errors[3].message).toContain('no tiene cuenta padre');
    expect(plan.errors[4].message).toContain('no puede estar bajo 1110');
  });

  it('reintento idempotente: las cuentas que ya están se saltan y cuelgan del plan', () => {
    const existing = [
      { id: 1, code: '1', name: 'Activo', level: 1, accepts_entries: false, account_type: 'asset', nature: 'debit' },
      { id: 2, code: '11', name: 'Disponible', level: 2, accepts_entries: false, account_type: 'asset', nature: 'debit' },
    ];
    const plan = planAccountImport(rows.slice(0, 4), existing);
    expect(plan.errors).toEqual([]);
    expect(plan.skipped).toEqual(['1', '11']);
    expect(plan.creates.map((a) => [a.code, a.parent_code, a.level])).toEqual([
      ['1105', '11', 3],
      ['110505', '1105', 4],
    ]);
  });

  it('no cuelga subcuentas de una cuenta del plan que recibe movimientos', () => {
    const existing = [
      { id: 1, code: '1105', name: 'Caja', level: 3, accepts_entries: true, account_type: 'asset', nature: 'debit' },
    ];
    const plan = planAccountImport([{ code: '110505', name: 'Caja general' }], existing);
    expect(plan.errors[0].message).toContain('recibe movimientos');
    expect(plan.creates).toEqual([]);
  });

  it('naturaleza de correctoras por nombre y padre (r2 H1)', () => {
    const plan = planAccountImport(
      [
        { code: '1', name: 'Activo' },
        { code: '15', name: 'Propiedades, planta y equipo' },
        { code: '1592', name: 'Depreciación acumulada' },
        { code: '159205', name: 'Construcciones y edificaciones' },
      ],
      [],
    );
    expect(plan.creates.find((a) => a.code === '1592')!.nature).toBe('credit');
    expect(plan.creates.find((a) => a.code === '159205')!.nature).toBe('credit');
  });
});
