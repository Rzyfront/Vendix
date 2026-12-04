import { legalDataWarnings } from './fiscal-legal-data-step.component';

/** F5-R12: avisos de Datos legales (no bloquean guardar ni continuar). */
describe('legalDataWarnings', () => {
  it('NIT con caracteres no válidos y sin régimen: los dos avisos, en ese orden', () => {
    expect(legalDataWarnings({ nit: '90012A456', tax_regime: undefined })).toEqual([
      'El NIT tiene caracteres no válidos',
      'Falta el régimen tributario',
    ]);
  });

  it('NIT con puntos, guion o espacios es válido', () => {
    expect(legalDataWarnings({ nit: '900.123.456-7', tax_regime: 'COMUN' })).toEqual([]);
    expect(legalDataWarnings({ nit: '900 123 456', tax_regime: 'COMUN' })).toEqual([]);
  });

  it('sin NIT avisa que falta; sin régimen avisa que falta', () => {
    expect(legalDataWarnings({ nit: '', tax_regime: 'COMUN' })).toEqual(['Falta el NIT']);
    expect(legalDataWarnings({ nit: '900123456' })).toEqual(['Falta el régimen tributario']);
  });

  it('sin valor todavía no hay avisos', () => {
    expect(legalDataWarnings(null)).toEqual([]);
  });
});
