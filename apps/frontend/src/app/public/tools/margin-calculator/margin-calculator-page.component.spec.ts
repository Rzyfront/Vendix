import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { MarginCalculatorPageComponent, leerNumero } from './margin-calculator-page.component';
import { MARGIN_CALCULATOR_INDEXABLE } from './margin-calculator-page.config';

/** SEO-TECH-19: calculadora pública, sin cuenta, noindex hasta la revisión del contador. */
describe('MarginCalculatorPageComponent (SEO-TECH-19)', () => {
  let fixture: ComponentFixture<MarginCalculatorPageComponent>;
  let el: HTMLElement;

  async function escribir(id: string, valor: string): Promise<void> {
    const input = el.querySelector<HTMLInputElement>(`#${id}`)!;
    input.value = valor;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    await fixture.whenStable();
  }

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MarginCalculatorPageComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([{ path: '**', children: [] }])],
    }).compileComponents();
    fixture = TestBed.createComponent(MarginCalculatorPageComponent);
    el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();
  });

  afterEach(() => fixture.destroy());

  it('shows the worked example price: cost 10.000, 30 % margin, VAT 19 % → 17.000', async () => {
    await escribir('costo', '10.000');
    await escribir('porcentaje', '30');
    const texto = el.querySelector('.calculator-result')?.textContent ?? '';
    expect(texto).toContain('17.000');
    expect(texto).toContain('14.286');
    expect(texto).toContain('2.714');
  });

  it('switches to markup: 30 % over 10.000 without tax → 13.000', async () => {
    fixture.componentInstance.impuesto.set('NINGUNO');
    fixture.componentInstance.modo.set('markup');
    await escribir('costo', '10000');
    await escribir('porcentaje', '30');
    expect(el.querySelector('.calculator-price')?.textContent).toContain('13.000');
  });

  it('explains an impossible margin instead of showing a price', async () => {
    await escribir('costo', '10000');
    await escribir('porcentaje', '100');
    expect(el.querySelector('.calculator-error')?.textContent).toContain('menor que 100 %');
    expect(el.querySelector('.calculator-price')).toBeNull();
  });

  it('reads Colombian number formats and rejects text', () => {
    expect(leerNumero('12.500')).toBe(12500);
    expect(leerNumero('$ 1.234.567')).toBe(1234567);
    expect(leerNumero('30,5')).toBe(30.5);
    expect(leerNumero('')).toBeNull();
    expect(Number.isNaN(leerNumero('abc') as number)).toBeTrue();
  });

  it('stays noindex with the draft label and asks for no contact data', () => {
    expect(MARGIN_CALCULATOR_INDEXABLE).toBeFalse();
    expect(el.querySelector('.preview-label')).not.toBeNull();
    expect(el.querySelector('input[type="email"], input[type="tel"]')).toBeNull();
  });
});
