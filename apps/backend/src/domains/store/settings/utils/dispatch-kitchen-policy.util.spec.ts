import { resolveDeliverDishesPolicy } from './dispatch-kitchen-policy.util';

describe('resolveDeliverDishesPolicy — entregar los platos al despachar', () => {
  const policy = (kitchen_mode?: string, chosen?: boolean | null) =>
    resolveDeliverDishesPolicy({
      restaurant: { kitchen_mode },
      dispatch: { deliver_dishes_on_dispatch: chosen },
    });

  it('sin elegir: encendido en física, apagado en las demás', () => {
    expect(policy('physical')).toBe('all');
    expect(policy('virtual')).toBe('off');
    expect(policy('hybrid')).toBe('off');
    expect(policy('physical', null)).toBe('all');
    expect(resolveDeliverDishesPolicy(null)).toBe('off');
  });

  it('lo elegido manda en cualquier modo', () => {
    expect(policy('physical', false)).toBe('off');
    expect(policy('virtual', true)).toBe('ready');
    expect(policy('hybrid', true)).toBe('ready');
  });

  it('cambiar de modo de cocina cambia la regla con los mismos ajustes', () => {
    expect([policy('virtual', true), policy('physical', true)]).toEqual(['ready', 'all']);
    expect([policy('virtual'), policy('physical')]).toEqual(['off', 'all']);
  });
});
