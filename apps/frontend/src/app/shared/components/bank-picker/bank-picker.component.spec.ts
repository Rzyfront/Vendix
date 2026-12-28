import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SelectorComponent } from '../selector/selector.component';
import { By } from '@angular/platform-browser';
import { CurrencyFormatService } from '../../pipes/currency/currency.pipe';
import { BankChoice, BankPickerComponent } from './bank-picker.component';

describe('BankPickerComponent (QUI-1461)', () => {
  let fixture: ComponentFixture<BankPickerComponent>;
  let choices: BankChoice[];

  // `app-input` pide el formato de moneda, que aquí no se usa.
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [{ provide: CurrencyFormatService, useValue: {} }] });
  });

  function open(bankName: string, bankCode: string | null = null): void {
    fixture = TestBed.createComponent(BankPickerComponent);
    fixture.componentRef.setInput('bankName', bankName);
    fixture.componentRef.setInput('bankCode', bankCode);
    choices = [];
    fixture.componentInstance.bankChange.subscribe((choice) => choices.push(choice));
    fixture.detectChanges();
  }

  const text = (): string => fixture.nativeElement.textContent;

  it('una cuenta que ya está bien queda seleccionada sola, sin cambiarla', () => {
    open('NEQUI');
    expect(fixture.componentInstance.selected()).toBe('nequi');
    expect(text()).not.toContain('Hoy dice');
    expect(choices).toEqual([]);
  });

  it('con el titular en el banco invita a elegirlo, y al elegir guarda el nombre oficial', () => {
    open('Persona de Ejemplo');
    expect(text()).toContain('Elige el banco');
    expect(text()).toContain('Persona de Ejemplo');
    fixture.componentInstance.choose('banco_bogota');
    expect(choices).toEqual([{ bank_name: 'Banco de Bogotá', bank_code: null }]);
  });

  it('«Otro» va al final y deja escribir el banco sin volver a invitar', () => {
    open('');
    const options = (fixture.debugElement.query(By.directive(SelectorComponent)).componentInstance as SelectorComponent).options();
    expect(options[0].label).toBe('Bancolombia');
    expect(options[options.length - 1].label).toBe('Otro');
    fixture.componentInstance.choose('otro');
    expect(choices).toEqual([{ bank_name: '', bank_code: 'otro' }]);

    open('Banco del Exterior', 'otro');
    expect(text()).not.toContain('Hoy dice');
    expect(fixture.nativeElement.querySelector('app-input')).not.toBeNull();
  });

  it('cambiar de un banco a otro borra el código del anterior', () => {
    open('Bancolombia', '007');
    fixture.componentInstance.choose('bancolombia');
    expect(choices).toEqual([]);
    fixture.componentInstance.choose('nequi');
    expect(choices).toEqual([{ bank_name: 'Nequi', bank_code: null }]);
  });

  it('al elegir el banco ofrece pasar el texto anterior a Titular, y solo lo pasa si la persona acepta', () => {
    open('Persona de Ejemplo');
    fixture.componentRef.setInput('previousName', 'Persona de Ejemplo');
    fixture.componentRef.setInput('holder', 'Cuenta principal');
    const holders: string[] = [];
    fixture.componentInstance.holderChange.subscribe((name) => holders.push(name));
    fixture.detectChanges();
    const offer = (): HTMLElement | null => fixture.nativeElement.querySelector('[data-testid="bank-holder-offer"]');
    expect(offer()).toBeNull();

    fixture.componentRef.setInput('bankName', 'Bancolombia');
    fixture.detectChanges();
    expect(offer()?.textContent).toContain('Persona de Ejemplo');
    expect(holders).toEqual([]);
    offer()!.querySelector('button')!.click();
    expect(holders).toEqual(['Persona de Ejemplo']);

    fixture.componentRef.setInput('holder', 'Persona de Ejemplo');
    fixture.detectChanges();
    expect(offer()).toBeNull();
  });
});
