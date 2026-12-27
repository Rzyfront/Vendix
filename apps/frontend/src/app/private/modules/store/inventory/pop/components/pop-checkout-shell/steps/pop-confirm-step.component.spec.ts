import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../../../shared/pipes/currency/currency.pipe';
import { PopCartState, PopCartSummary } from '../../../interfaces/pop-cart.interface';
import { PopConfirmStepComponent } from './pop-confirm-step.component';

describe('PopConfirmStepComponent — retención de la compra (QUI-1208)', () => {
  const render = async (summary: Partial<PopCartSummary>) => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => Promise.resolve(null), format: (n: number) => `$${n}` },
        },
      ],
    });
    const fixture = TestBed.createComponent(PopConfirmStepComponent);
    fixture.componentRef.setInput('cartState', {
      items: [],
      summary: { subtotal: 2_000_000, total: 2_000_000, ...summary },
    } as unknown as PopCartState);
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    return (host.querySelector('.cnf-totals')?.textContent ?? '').replace(/\s+/g, ' ');
  };

  it('muestra el concepto, la tarifa y el valor, y avisa del que no se aplicó', async () => {
    const text = await render({
      withholding_amount: 80_000,
      withholding_lines: [
        {
          withholding_type: 'retefuente',
          concept_code: 'SERV',
          concept_name: 'Servicios generales',
          rate: 0.04,
          base: 2_000_000,
          amount: 80_000,
          role: 'practiced',
        },
      ],
      withholding_review: ['Honorarios persona natural'],
    });
    expect(text).toContain('Retención estimada (Servicios generales, 4 %)');
    expect(text).toContain('$80000');
    expect(text).toContain('no se aplicó «Honorarios persona natural»');
    expect(text).toContain('no se descuenta del total ni del pago');
    expect(text).toContain('al emitir el «Documento soporte»');
    // El total de la orden no cambia.
    expect(text).toContain('Total$2000000');
  });

  it('avisa que la mercancía va sin retención si falta el concepto de Compras', async () => {
    const text = await render({
      withholding_amount: 0,
      withholding_lines: [],
      withholding_missing_purchase: true,
    });
    expect(text).toContain('La mercancía va sin retención en la fuente');
    expect(text).toContain('«Compras»');
  });

  it('sin retención no agrega nada', async () => {
    const text = await render({ withholding_amount: 0, withholding_lines: [], withholding_review: [] });
    expect(text).not.toContain('Retención');
    expect(text).not.toContain('contador');
  });
});
