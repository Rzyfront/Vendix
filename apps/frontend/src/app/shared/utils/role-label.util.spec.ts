import { roleLabel } from './role-label.util';

describe('roleLabel', () => {
  it('traduce las claves internas de rol', () => {
    expect(roleLabel('accountant')).toBe('Contador');
    expect(roleLabel('fiscal_supervisor')).toBe('Supervisor fiscal');
    expect(roleLabel('Owner')).toBe('Dueño');
  });

  it('humaniza una clave desconocida y no devuelve la clave cruda', () => {
    expect(roleLabel('regional_lead')).toBe('Regional lead');
  });

  it('devuelve vacío sin clave', () => {
    expect(roleLabel(undefined)).toBe('');
    expect(roleLabel('  ')).toBe('');
  });
});
