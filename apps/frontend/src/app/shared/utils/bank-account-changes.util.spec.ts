import { bankAccountChanges, withTypedData } from './bank-account-changes.util';

describe('bankAccountChanges (QUI-1461)', () => {
  const saved = { id: 7, name: 'Tienda', bank_name: 'Nequi', bank_code: '007', account_number: '000-1', bre_b_key: '@llave' };

  it('sin cambios no hay nada que guardar, aunque falten campos vacíos', () => {
    expect(bankAccountChanges(saved, { ...saved })).toEqual({});
    expect(bankAccountChanges({ ...saved, bre_b_key: null }, { ...saved, bre_b_key: '' })).toEqual({});
  });

  it('solo manda lo que cambió; una llave vacía se borra y el titular vacío toma el banco', () => {
    expect(bankAccountChanges(saved, { ...saved, bre_b_key: '  ' })).toEqual({ bre_b_key: null });
    expect(bankAccountChanges(saved, { ...saved, name: '' })).toEqual({ name: 'Nequi' });
  });

  it('un número repetido toma lo escrito, pero lo que se dejó en blanco no borra nada', () => {
    const typed = { name: '', bank_name: 'Nequi', bank_code: null, account_number: '000-1', bre_b_key: '' };
    expect(bankAccountChanges(saved, withTypedData(saved, typed))).toEqual({});
    expect(bankAccountChanges(saved, withTypedData(saved, { ...typed, name: 'Otra' }))).toEqual({ name: 'Otra' });
  });

  it('el mismo texto dado de alta con «Otro» sí se guarda', () => {
    const typed = { name: '', bank_name: 'Nequi', bank_code: 'otro', account_number: '000-1' };
    expect(bankAccountChanges(saved, withTypedData(saved, typed))).toEqual({ bank_name: 'Nequi', bank_code: 'otro' });
  });
});
