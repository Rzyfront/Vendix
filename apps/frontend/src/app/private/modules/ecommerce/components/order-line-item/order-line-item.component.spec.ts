import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { OrderLineItemComponent, type OrderLineItemView } from './order-line-item.component';

describe('OrderLineItemComponent — cita de un servicio agendado (S6)', () => {
  const render = async (view: Partial<OrderLineItemView>) => {
    TestBed.configureTestingModule({
      imports: [OrderLineItemComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { currencyCode: signal('COP'), format: (v: number) => String(v), loadCurrency: () => undefined },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrderLineItemComponent);
    fixture.componentRef.setInput('item', {
      title: 'Playa de la Piscina y el Faro',
      unitPrice: 100000,
      quantity: 1,
      lineTotal: 100000,
      ...view,
    });
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  };

  it('muestra la fecha y el horario elegidos en la línea', async () => {
    const el = await render({ schedule: 'jue 17 dic · 8:00 a. m. – 12:00 p. m.' });
    expect(el.querySelector('[data-testid="line-schedule"]')?.textContent).toContain(
      'jue 17 dic · 8:00 a. m. – 12:00 p. m.',
    );
  });

  it('una línea sin cita no muestra el bloque', async () => {
    const el = await render({});
    expect(el.querySelector('[data-testid="line-schedule"]')).toBeNull();
  });
});
