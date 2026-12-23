import { expenseCategoryAccountLabel } from './expense-category-account-label.util';

describe('expenseCategoryAccountLabel (r6 H9)', () => {
  it('muestra código y nombre de la cuenta', () => {
    expect(expenseCategoryAccountLabel({ account_code: '513530', account_name: 'Arrendamientos' })).toBe(
      '513530 · Arrendamientos',
    );
  });

  it('muestra solo el código si el PUC de la tienda no tiene la cuenta', () => {
    expect(expenseCategoryAccountLabel({ account_code: '519999', account_name: null })).toBe('519999');
  });

  it('sin cuenta propia usa el mapeo por defecto', () => {
    expect(expenseCategoryAccountLabel({ account_code: null })).toBe('Por defecto');
    expect(expenseCategoryAccountLabel({ account_code: '  ' })).toBe('Por defecto');
  });

  it('L46: sin cuenta propia dice qué cuenta del mapeo se usará', () => {
    expect(
      expenseCategoryAccountLabel({ account_code: null }, { code: '519595', name: 'Otros' }),
    ).toBe('Por defecto: 519595 · Otros');
    expect(expenseCategoryAccountLabel({ account_code: null }, { code: '519595', name: '' })).toBe(
      'Por defecto: 519595',
    );
  });

  it('L46: con cuenta propia ignora el mapeo', () => {
    expect(
      expenseCategoryAccountLabel(
        { account_code: '513530', account_name: 'Arrendamientos' },
        { code: '519595', name: 'Otros' },
      ),
    ).toBe('513530 · Arrendamientos');
  });

  it('R4: con el mapeo bloqueado avisa en vez de nombrar la cuenta', () => {
    expect(expenseCategoryAccountLabel({ account_code: null }, null, 'no sirve, va a Partidas por Clasificar')).toBe(
      'Por defecto: no sirve, va a Partidas por Clasificar',
    );
  });
});
