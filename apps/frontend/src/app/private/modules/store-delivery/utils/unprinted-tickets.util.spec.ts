import { warnUnprintedTickets } from './unprinted-tickets.util';

describe('warnUnprintedTickets', () => {
  const shown = (orders?: string[]) => {
    const show = jasmine.createSpy('show').and.returnValue('1');
    warnUnprintedTickets({ show }, orders);
    return show;
  };

  it('todo impreso: no avisa', () => {
    expect(shown()).not.toHaveBeenCalled();
  });

  it('falló antes de saber qué órdenes faltan: avisa sin nombrarlas', () => {
    expect(shown([]).calls.mostRecent().args[0].description).toBe(
      'No se pudieron imprimir los tiquetes. Pídelos en la tienda.',
    );
  });

  it('dice qué órdenes faltan y el aviso no se va solo', () => {
    expect(shown(['ORD-55'])).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({
        description: 'No se imprimió el de la orden ORD-55. Pídelo en la tienda.',
        duration: 0,
      }),
    );
    expect(shown(['ORD-55', 'ORD-56']).calls.mostRecent().args[0].description).toContain(
      'ORD-55, ORD-56',
    );
  });
});
