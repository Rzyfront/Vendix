import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../pipes/currency/currency.pipe';
import { ItemCancellationModalComponent, ItemCancellationSubmit } from './item-cancellation-modal.component';

describe('ItemCancellationModalComponent — QUI-1308 motivos rápidos', () => {
  let fixture: ComponentFixture<ItemCancellationModalComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ItemCancellationModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        // InputComponent / CurrencyPipe leen la moneda de la tienda.
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (n: number) => `$ ${n}`,
            loadCurrency: () => Promise.resolve(null),
            currencyDecimals: () => 0,
            currencyFormatStyle: () => 'standard',
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(ItemCancellationModalComponent);
    fixture.componentRef.setInput('itemName', 'Sopa del día');
    fixture.componentRef.setInput('isOpen', true);
  });

  afterEach(() => fixture?.destroy());

  it('tocar un motivo llena el campo obligatorio, sigue editable y se envía', async () => {
    await fixture.whenStable();
    const host: HTMLElement = fixture.nativeElement;
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('app-reason-chips button'));
    expect(buttons.map((b) => b.textContent?.trim())).toContain('Plato en mal estado');

    buttons.find((b) => b.textContent?.trim() === 'Plato en mal estado')!.click();
    await fixture.whenStable();
    const textarea = host.querySelector<HTMLTextAreaElement>('#item-cancellation-reason')!;
    expect(textarea.value).toBe('Plato en mal estado');
    expect(fixture.componentInstance.reason()).toBe('Plato en mal estado');

    textarea.value = 'Plato en mal estado: frío';
    textarea.dispatchEvent(new Event('input'));
    const emitted: ItemCancellationSubmit[] = [];
    fixture.componentInstance.confirmed.subscribe((value) => emitted.push(value));
    fixture.componentInstance.onConfirm();
    expect(emitted[0].reason).toBe('Plato en mal estado: frío');
  });

  it('«Otro» sin explicación no se envía', async () => {
    await fixture.whenStable();
    const emitted: ItemCancellationSubmit[] = [];
    fixture.componentInstance.confirmed.subscribe((value) => emitted.push(value));
    fixture.componentInstance.pickReason('Otro');
    fixture.componentInstance.onConfirm();
    expect(emitted).toEqual([]);
    fixture.componentInstance.reason.set('Otro: se fue la luz');
    fixture.componentInstance.onConfirm();
    expect(emitted[0].reason).toBe('Otro: se fue la luz');
  });
});
