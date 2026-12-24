import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../pipes/currency/currency.pipe';
import { PromptModalComponent } from './prompt-modal.component';
import { CANCEL_REASON_PRESETS } from '../../constants/cancel-reasons.constant';

describe('PromptModalComponent — QUI-1308 motivos rápidos (suggestions)', () => {
  let fixture: ComponentFixture<PromptModalComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PromptModalComponent],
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
    fixture = TestBed.createComponent(PromptModalComponent);
    fixture.componentRef.setInput('title', 'Motivo de cancelación');
  });

  afterEach(() => fixture?.destroy());

  const chips = (): HTMLButtonElement[] =>
    Array.from(fixture.nativeElement.querySelectorAll('app-reason-chips button'));

  it('sin suggestions no pinta motivos rápidos (los demás prompts no cambian)', async () => {
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('app-reason-chips')).toBeNull();
  });

  it('tocar un motivo llena el campo; se puede editar y se confirma lo escrito', async () => {
    fixture.componentRef.setInput('suggestions', CANCEL_REASON_PRESETS);
    await fixture.whenStable();
    expect(chips().length).toBe(CANCEL_REASON_PRESETS.length);

    const confirmed: string[] = [];
    fixture.componentInstance.confirm.subscribe((value) => confirmed.push(value));

    chips()[3].click();
    await fixture.whenStable();
    expect(fixture.componentInstance.inputValue).toBe('Demora');
    expect(chips()[3].getAttribute('aria-pressed')).toBe('true');
    const field: HTMLInputElement = fixture.nativeElement.querySelector('input');
    expect(field.value).toBe('Demora');

    fixture.componentInstance.onValueChange('Demora: la sopa');
    fixture.componentInstance.onConfirm();
    expect(confirmed).toEqual(['Demora: la sopa']);
  });

  it('«Otro» no se confirma hasta contar qué pasó', async () => {
    fixture.componentRef.setInput('suggestions', CANCEL_REASON_PRESETS);
    await fixture.whenStable();
    const confirmed: string[] = [];
    fixture.componentInstance.confirm.subscribe((value) => confirmed.push(value));

    chips()[7].click();
    fixture.componentInstance.onConfirm();
    await fixture.whenStable();
    expect(confirmed).toEqual([]);
    expect(fixture.nativeElement.querySelector('[role="alert"]')?.textContent).toContain('qué pasó');

    fixture.componentInstance.onValueChange('Otro: se fue la luz');
    fixture.componentInstance.onConfirm();
    expect(confirmed).toEqual(['Otro: se fue la luz']);
  });

  it('un prompt sin motivos deja escribir «Otro»', async () => {
    const confirmed: string[] = [];
    fixture.componentInstance.confirm.subscribe((value) => confirmed.push(value));
    fixture.componentInstance.onValueChange('Otro');
    fixture.componentInstance.onConfirm();
    expect(confirmed).toEqual(['Otro']);
  });
});
