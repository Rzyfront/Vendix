import {
  COLOMBIAN_BANKS,
  OTHER_BANK_CODE,
  findColombianBank,
  needsBankChoice,
} from './colombian-banks';

describe('lista de bancos de Colombia (QUI-1461)', () => {
  it('el nombre oficial de cada banco se reconoce como ese mismo banco', () => {
    for (const bank of COLOMBIAN_BANKS) {
      expect(findColombianBank(bank.name)?.code).toBe(bank.code);
    }
  });

  it('no repite claves ni nombres, y ninguna clave es la de «Otro»', () => {
    expect(new Set(COLOMBIAN_BANKS.map((b) => b.code)).size).toBe(COLOMBIAN_BANKS.length);
    expect(new Set(COLOMBIAN_BANKS.map((b) => b.name)).size).toBe(COLOMBIAN_BANKS.length);
    expect(COLOMBIAN_BANKS.some((b) => b.code === OTHER_BANK_CODE)).toBe(false);
  });

  it.each([
    ['NEQUI', 'nequi'],
    ['Nequi de Bancolombia', 'nequi'],
    ['banco de bogota', 'banco_bogota'],
    ['Nu', 'nu'],
    ['Ahorros Davivienda', 'davivienda'],
    ['ITAÚ', 'itau'],
    ['Dale!', 'dale'],
  ])('«%s» es %s', (text, code) => {
    expect(findColombianBank(text)?.code).toBe(code);
  });

  it.each([
    'Laura Santander Ejemplo',
    'Iris Ejemplo',
    'Dale clic para ver tus movimientos',
    'Sucursal Bogota Occidente',
    'Otro banco',
    '',
  ])('«%s» no es un banco', (text) => {
    expect(findColombianBank(text)).toBeNull();
  });

  it('invita a elegir solo si no se reconoce y no se eligió «Otro»', () => {
    expect(needsBankChoice({ bank_name: 'Persona de Ejemplo' })).toBe(true);
    expect(needsBankChoice({ bank_name: 'Bancolombia' })).toBe(false);
    expect(needsBankChoice({ bank_name: 'Banco del Exterior', bank_code: OTHER_BANK_CODE })).toBe(false);
  });
});
