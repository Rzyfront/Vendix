import type { TemplateVariableGroup } from '../../../shared/template-variables.model';
import { DESIGNER_VARIABLE_GROUPS, pickVariableGroups } from './email-designer.component';

/**
 * QUI-1222 S8 · Como dueño de tienda, quiero insertar variables (cliente,
 * tienda, pedido, cupón) desde un menú del diseñador, para no escribirlas a mano.
 */
describe('pickVariableGroups (QUI-1222)', () => {
  const group = (key: TemplateVariableGroup['key'], count = 1): TemplateVariableGroup => ({
    key,
    label: key,
    variables: Array.from({ length: count }, (_, i) => ({
      key: `${key}.v${i}`,
      label: `V${i}`,
      description: '',
      group: key,
      sample: 'x',
    })),
  });

  it('ordena cliente, tienda, pedido, cupón y producto, y deja fuera los demás grupos', () => {
    const picked = pickVariableGroups([group('booking'), group('store'), group('promotion'), group('customer'), group('order')]);
    expect(picked.map((g) => g.key)).toEqual(['customer', 'store', 'order', 'promotion']);
    expect(DESIGNER_VARIABLE_GROUPS[0]).toBe('customer');
  });

  it('omite los grupos vacíos', () => {
    expect(pickVariableGroups([group('customer', 0), group('store')]).map((g) => g.key)).toEqual(['store']);
  });
});
