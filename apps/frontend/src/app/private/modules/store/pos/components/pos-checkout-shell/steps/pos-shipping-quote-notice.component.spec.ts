import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { PosShippingQuoteNoticeComponent } from './pos-shipping-quote-notice.component';

describe('PosShippingQuoteNoticeComponent (pos-envio-flujo)', () => {
  let fixture: ComponentFixture<PosShippingQuoteNoticeComponent>;
  let component: PosShippingQuoteNoticeComponent;
  const text = (): string => (fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const button = (label: string): HTMLButtonElement =>
    [...fixture.nativeElement.querySelectorAll('button')].find(
      (b: HTMLButtonElement) => b.textContent?.trim() === label,
    ) as HTMLButtonElement;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [PosShippingQuoteNoticeComponent] });
    TestBed.overrideComponent(PosShippingQuoteNoticeComponent, {
      set: { imports: [FormsModule], schemas: [NO_ERRORS_SCHEMA] },
    });
    await TestBed.compileComponents();
    fixture = TestBed.createComponent(PosShippingQuoteNoticeComponent);
    component = fixture.componentInstance;
  });

  it('sin fallo ni precio manual no pinta nada', () => {
    fixture.detectChanges();
    expect(text()).toBe('');
  });

  it('dice la causa por cada tipo de fallo', () => {
    fixture.componentRef.setInput('methodName', 'Domicilio propio');
    fixture.componentRef.setInput('failure', 'unlocated');
    fixture.detectChanges();
    expect(text()).toContain('No pudimos calcular el envío: dirección no reconocida en el mapa');

    fixture.componentRef.setInput('failure', 'no_rate');
    fixture.detectChanges();
    expect(text()).toContain('sin cobertura para «Domicilio propio»');

    fixture.componentRef.setInput('failure', 'error');
    fixture.detectChanges();
    expect(text()).toContain('intenta de nuevo');
  });

  it('hotfix pos-direccion-cliente (P2): sin permiso no ofrece «Poner precio a mano»', () => {
    fixture.componentRef.setInput('failure', 'no_rate');
    fixture.componentRef.setInput('manualAllowed', false);
    fixture.detectChanges();
    expect(button('Corregir dirección')).toBeDefined();
    expect(button('Poner precio a mano')).toBeUndefined();
  });

  it('hotfix pos-direccion-cliente: el precio a mano trae un «Motivo (opcional)» que emite lo escrito', () => {
    fixture.componentRef.setInput('manual', true);
    fixture.componentRef.setInput('manualReason', 'Antes');
    fixture.detectChanges();
    const input = fixture.nativeElement.querySelector('[data-testid="pos-notice-manual-reason"]') as HTMLInputElement;
    expect(input.value).toBe('Antes');
    const reasons: string[] = [];
    component.manualReasonChange.subscribe((r) => reasons.push(r));
    input.value = 'Cliente frecuente';
    input.dispatchEvent(new Event('input'));
    expect(reasons).toEqual(['Cliente frecuente']);
  });

  it('emite «Corregir dirección» y «Poner precio a mano»', () => {
    fixture.componentRef.setInput('failure', 'no_rate');
    fixture.detectChanges();
    const fix = jasmine.createSpy('fix');
    const manual = jasmine.createSpy('manual');
    component.fixAddress.subscribe(fix);
    component.manualPrice.subscribe(manual);

    button('Corregir dirección').click();
    button('Poner precio a mano').click();

    expect(fix).toHaveBeenCalledTimes(1);
    expect(manual).toHaveBeenCalledTimes(1);
  });

  it('P1-3 · fallo del servidor ofrece «Reintentar»; sin cobertura no (reintentar no cambia nada)', () => {
    fixture.componentRef.setInput('failure', 'error');
    fixture.detectChanges();
    const retry = jasmine.createSpy('retry');
    component.retry.subscribe(retry);
    button('Reintentar').click();
    expect(retry).toHaveBeenCalledTimes(1);

    fixture.componentRef.setInput('failure', 'no_rate');
    fixture.detectChanges();
    expect(button('Reintentar')).toBeUndefined();
  });

  it('P2-2 · precio a mano sin valor: campo vacío y aviso de que falta el valor', () => {
    fixture.componentRef.setInput('manual', true);
    fixture.componentRef.setInput('awaitingValue', true);
    fixture.detectChanges();
    expect(text()).toContain('Escribe el valor del envío');

    fixture.componentRef.setInput('awaitingValue', false);
    fixture.detectChanges();
    expect(text()).not.toContain('Escribe el valor del envío');
  });

  it('recogida sin tarifa no ofrece «Corregir dirección»', () => {
    fixture.componentRef.setInput('failure', 'no_rate');
    fixture.componentRef.setInput('fixAddressAllowed', false);
    fixture.detectChanges();
    expect(button('Corregir dirección')).toBeUndefined();
    expect(button('Poner precio a mano')).toBeDefined();
  });

  it('en modo manual, Enter en el campo confirma el valor y no burbujea (no cobra)', () => {
    fixture.componentRef.setInput('manual', true);
    fixture.detectChanges();
    const amounts: number[] = [];
    component.manualAmountChange.subscribe((v) => amounts.push(v));
    const outer = jasmine.createSpy('outerKeydown');
    fixture.nativeElement.addEventListener('keydown', outer);

    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = '5000';
    input.dispatchEvent(new Event('input'));
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(enter);

    expect(amounts[amounts.length - 1]).toBe(5000);
    expect(enter.defaultPrevented).toBeTrue();
    expect(outer).not.toHaveBeenCalled();
    expect(text()).toContain('Envío a mano');
  });
});
