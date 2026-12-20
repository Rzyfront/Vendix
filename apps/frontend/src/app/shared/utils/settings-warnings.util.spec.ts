import { extractSettingsWarnings } from './settings-warnings.util';

describe('extractSettingsWarnings', () => {
  const warning = { code: 'DIAN_NIT_CHANGED_WITH_ACTIVE_DIAN', message: 'El certificado es del NIT anterior' };

  it('lee warnings planos (organización)', () => {
    expect(extractSettingsWarnings({ warnings: [warning] })).toEqual([warning.message]);
  });

  it('lee warnings dentro de data (tienda)', () => {
    expect(extractSettingsWarnings({ data: { warnings: [warning] } })).toEqual([warning.message]);
  });

  it('ignora avisos sin mensaje o vacíos', () => {
    expect(extractSettingsWarnings({ warnings: [{ code: 'X' }, { message: '  ' }, null, warning] })).toEqual([
      warning.message,
    ]);
  });

  it('sin warnings o respuesta nula devuelve lista vacía', () => {
    expect(extractSettingsWarnings(null)).toEqual([]);
    expect(extractSettingsWarnings({ data: {} })).toEqual([]);
    expect(extractSettingsWarnings({ warnings: 'x' })).toEqual([]);
  });
});
