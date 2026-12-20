import { signal } from '@angular/core';
import { OrderDetailsPageComponent } from './order-details-page.component';

/**
 * QUI-1324 — «Imprimir ticket» del detalle de la orden imprime por
 * `PosTicketService.printOrderTicket`, el MISMO método que usan «Imprimir
 * ticket» del POS y de la mesa: misma orden ⇒ mismo papel (FE si la tiene,
 * tiquete POS si no, «Pre-cuenta» pequeño mientras no esté pagada).
 * Métodos REALES del prototipo con dobles mínimos (patrón de `*.audit.spec`).
 */
describe('OrderDetailsPageComponent — Imprimir ticket (QUI-1324)', () => {
  const proto = OrderDetailsPageComponent.prototype as any;

  function page(order: { id: number } | null, printOrderTicket: jasmine.Spy) {
    const self = Object.create(proto);
    Object.assign(self, {
      order: signal(order),
      ticketService: { printOrderTicket },
      toastService: jasmine.createSpyObj('ToastService', ['error', 'success']),
    });
    return self;
  }

  it('imprime la orden por el camino compartido con POS y mesa', async () => {
    const printOrderTicket = jasmine.createSpy('printOrderTicket').and.resolveTo({ documents: 1 });
    const self = page({ id: 4312 }, printOrderTicket);

    await self.printOrder();

    expect(printOrderTicket).toHaveBeenCalledOnceWith(4312);
    expect(self.toastService.error).not.toHaveBeenCalled();
  });

  it('sin orden cargada no imprime', async () => {
    const printOrderTicket = jasmine.createSpy('printOrderTicket');
    const self = page(null, printOrderTicket);

    await self.printOrder();

    expect(printOrderTicket).not.toHaveBeenCalled();
  });

  it('si el gateway falla avisa al cajero', async () => {
    const printOrderTicket = jasmine.createSpy('printOrderTicket').and.rejectWith(new Error('gateway caído'));
    const self = page({ id: 4312 }, printOrderTicket);

    await self.printOrder();

    expect(self.toastService.error).toHaveBeenCalledOnceWith('Error al generar el ticket');
  });
});
