import { signal } from '@angular/core';
import { PrintUnansweredError } from '../../../../../../shared/services/vendix-print/direct-print.service';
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

  it('si Vendix Print no contesta pide mirar la impresora', async () => {
    const printOrderTicket = jasmine.createSpy('printOrderTicket').and.rejectWith(new PrintUnansweredError());
    const self = page({ id: 4312 }, printOrderTicket);

    await self.printOrder();

    expect(self.toastService.error).toHaveBeenCalledOnceWith(jasmine.stringContaining('Mira la impresora'));
  });

  describe('«Imprimir tiquete» de un reembolso (QUI-1359)', () => {
    const canPrint = (state: string, gateway_response: object | null = null): boolean =>
      proto.canPrintRefundTicket({ id: 900, state, gateway_response });

    it('se oculta mientras la pasarela no confirma la devolución', () => {
      expect(canPrint('processing', { awaiting_gateway: true })).toBeFalse();
      expect(canPrint('pending_approval', { awaiting_gateway: true })).toBeFalse();
    });

    it('vuelve al confirmarse, aunque el reembolso conserve la marca', () => {
      expect(canPrint('completed', { awaiting_gateway: true })).toBeTrue();
      expect(canPrint('processing', { awaiting_gateway: false, gateway_reversed: true } as object)).toBeTrue();
    });

    it('los demás reembolsos siguen igual', () => {
      expect(canPrint('completed')).toBeTrue();
      expect(canPrint('processing')).toBeTrue();
      expect(canPrint('processing', { manual_payout_required: true })).toBeTrue();
      expect(canPrint('failed')).toBeFalse();
    });
  });
});
