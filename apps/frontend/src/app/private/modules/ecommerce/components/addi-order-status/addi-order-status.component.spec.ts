import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { CartService } from '../../services/cart.service';
import { AddiOrderStatus, CheckoutService } from '../../services/checkout.service';
import { AddiOrderStatusComponent } from './addi-order-status.component';

/** QUI-1406 · Lo que lee el cliente en su pedido mientras Addi responde, y después. */
describe('AddiOrderStatusComponent', () => {
  let fixture: ComponentFixture<AddiOrderStatusComponent>;
  let clearCart: jasmine.Spy;
  let abandon: jasmine.Spy;

  const status = (values: Partial<AddiOrderStatus>): AddiOrderStatus =>
    ({ status: 'waiting', message: null, checkout_url: null, ...values }) as AddiOrderStatus;

  const render = async (current: AddiOrderStatus): Promise<string> => {
    clearCart = jasmine.createSpy('clearCartPaidWithAddi');
    abandon = jasmine
      .createSpy('abandonAddi')
      .and.returnValue(of({ success: true, data: status({ status: 'closed', message: 'Cerrado.' }) }));
    TestBed.configureTestingModule({
      imports: [AddiOrderStatusComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: CartService, useValue: { clearCartPaidWithAddi: clearCart } },
        {
          provide: CheckoutService,
          useValue: { addiStatus: () => of({ success: true, data: current }), abandonAddi: abandon },
        },
      ],
    });
    fixture = TestBed.createComponent(AddiOrderStatusComponent);
    fixture.componentRef.setInput('orderId', 40);
    return text();
  };

  const text = async (): Promise<string> => {
    fixture.detectChanges();
    await fixture.whenStable();
    return (fixture.nativeElement as HTMLElement).textContent ?? '';
  };

  afterEach(() => fixture.destroy());

  it('esperando: deja continuar en Addi o pagar de otra forma, que cierra el pedido', async () => {
    const shown = await render(status({ checkout_url: 'https://addi.test/x' }));
    expect(shown).toContain('Esperando a Addi');
    expect(shown).toContain('Continuar en Addi');
    expect(shown).toContain('Pagar de otra forma');

    fixture.componentInstance.payAnotherWay();
    expect(abandon).toHaveBeenCalledOnceWith({ orderId: 40, publicOrderToken: null });
    expect(await text()).toContain('Este pedido no se pagó con Addi');
    expect(clearCart).not.toHaveBeenCalled();
  });

  it('en revisión: pide no pagar de nuevo y no ofrece otro pago', async () => {
    const shown = await render(status({ message: 'Addi aprobó un valor distinto al de la compra.' }));
    expect(shown).toContain('no pagues de nuevo');
    expect(shown).not.toContain('Pagar de otra forma');
  });

  it('sin aprobar: dice que no se cobró nada', async () => {
    const shown = await render(status({ status: 'closed', message: 'Addi no aprobó la compra.' }));
    expect(shown).toContain('No se te cobró nada por este pedido.');
  });

  it('cerrado después de una aprobación: nunca dice que no se cobró nada', async () => {
    const shown = await render(
      status({ status: 'closed', late: true, message: 'La tienda está revisando tu dinero.' }),
    );
    expect(shown).toContain('La tienda está revisando tu dinero.');
    expect(shown).not.toContain('No se te cobró nada');
  });

  it('reactivado con dinero por revisar: no dice que está cancelado ni manda a comprar otra vez', async () => {
    const shown = await render(
      status({ status: 'closed', late: true, reopened: true, message: 'La tienda está revisando tu dinero.' }),
    );
    expect(shown).toContain('Tu compra con Addi está en revisión');
    expect(shown).not.toContain('está cancelado');
    expect(shown).not.toContain('Volver al carrito');
  });

  it('aprobado: vacía el carrito de ese pedido', async () => {
    await render(status({ status: 'approved' }));
    expect(clearCart).toHaveBeenCalledOnceWith('40');
  });
});
