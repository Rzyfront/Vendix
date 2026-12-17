import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../pipes/currency/currency.pipe';
import { stationDepositLegend, StationDepositLegendInput } from '../../utils/station-deposit-legend.util';
import { StationDepositLegendComponent } from './station-deposit-legend.component';

async function render(input: StationDepositLegendInput): Promise<HTMLElement> {
  await TestBed.configureTestingModule({
    imports: [StationDepositLegendComponent],
    providers: [
      provideZonelessChangeDetection(),
      { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}`, loadCurrency: () => Promise.resolve() } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(StationDepositLegendComponent);
  fixture.componentRef.setInput('legend', stationDepositLegend(input));
  await fixture.whenStable();
  return fixture.nativeElement as HTMLElement;
}

describe('StationDepositLegendComponent (QUI-1283)', () => {
  it('shows name, amount and sentence', async () => {
    const host = await render({
      mode: 'consumable',
      amount: 50000,
      leftoverPolicy: 'refund_or_credit',
      accumulatesConsumption: true,
    });
    const text = host.textContent!.replace(/\s+/g, ' ').trim();
    expect(text).toContain('Anticipo consumible: $50000 para reservar');
    expect(host.querySelector('[data-testid="station-deposit-legend-text"]')!.textContent).toContain('Se descuenta de lo que consumas');
  });

  it('without a charge paints nothing and takes no space', async () => {
    const host = await render({ mode: 'none', amount: 0 });
    expect(host.textContent!.trim()).toBe('');
    expect(host.classList).toContain('hidden');
  });

  it('without a sentence leaves no empty line', async () => {
    const host = await render({ mode: 'consumable', amount: 50000, accumulatesConsumption: false });
    expect(host.querySelector('[data-testid="station-deposit-legend-text"]')).toBeNull();
  });
});
