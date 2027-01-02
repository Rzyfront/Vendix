import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { importReviewProviders } from '../../pages/run/review/review.testing';
import { ImportReviewApi, type ImportReviewField } from '../../services/review.api';
import { ImportFieldInputComponent } from './import-field-input.component';

/** Como tendero, al corregir un dato, quiero el control que le sirve: plata, fecha o una lista de mi tienda. */
describe('ImportFieldInput (u5-03, §14.4 «Errores»)', () => {
  let fixture: ComponentFixture<ImportFieldInputComponent>;
  const list = jasmine.createSpy('list');
  const control = async (field: Partial<ImportReviewField> | null, value = ''): Promise<string> => {
    fixture = TestBed.createComponent(ImportFieldInputComponent);
    fixture.componentRef.setInput('label', 'Dato');
    fixture.componentRef.setInput('value', value);
    fixture.componentRef.setInput('field', field && { key: 'x', label: 'Dato', required: false, ...field });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement.getAttribute('data-control');
  };
  beforeEach(() => {
    list.and.returnValue(of(['Camisas', 'Gorras']));
    TestBed.configureTestingModule({ providers: [...importReviewProviders(), { provide: ImportReviewApi, useValue: { list } }] });
  });

  it('plata, fecha, opciones fijas y texto', async () => {
    expect(await control({ type: 'money' })).toBe('money');
    expect(await control({ type: 'date' }, '2026-12-01')).toBe('date');
    expect(await control({ enum_values: ['CC', 'NIT'] })).toBe('list');
    expect(await control({})).toBe('text');
    expect(await control(null)).toBe('text');
  });

  it('un costo de 12,5 conserva su decimal aunque la moneda no los tenga; uno entero usa los de la tienda', async () => {
    await control({ type: 'money' }, '12.5');
    expect(fixture.componentInstance.decimals()).toBe(1);
    await control({ type: 'money' }, '45000');
    expect(fixture.componentInstance.decimals()).toBeUndefined();
  });

  it('lo que el archivo trae y el control no entiende se corrige como texto, sin perderlo', async () => {
    expect(await control({ type: 'money' }, 'cuarenta mil')).toBe('text');
    expect(await control({ type: 'money' }, '45.000')).toBe('text');
    expect(await control({ type: 'date' }, '31-dic')).toBe('text');
    expect(await control({ key: 'category_names' }, 'Camisas, Ropa')).toBe('text');
  });

  it('una lista de la tienda se elige; si no se pudo leer, se escribe', async () => {
    expect(await control({ key: 'category_names' }, 'Gorras')).toBe('list');
    expect(fixture.componentInstance.options().map((option) => option.label)).toEqual(['Camisas', 'Gorras']);
    list.and.returnValue(throwError(() => new Error('x')));
    expect(await control({ key: 'category_names' })).toBe('text');
  });
});
