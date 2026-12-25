import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { SerialNumbersService } from '../../../serial-numbers/services/serial-numbers.service';
import { RouteSerialsComponent } from './route-serials.component';

const line = {
  dispatch_note_item_id: 10,
  dispatch_number: 'RM-1',
  product_id: 5,
  product_variant_id: null,
  product_name: 'Cámara',
  location_id: 3,
  dispatched_quantity: 1,
};
const missing = new HttpErrorResponse({
  status: 400,
  error: {
    error_code: 'SERIAL_REQUIRED_001',
    message: 'Faltan los números de serie',
    details: { serial_lines: [line] },
  },
});

describe('RouteSerialsComponent', () => {
  let fixture: ComponentFixture<RouteSerialsComponent>;
  let retry: jasmine.Spy;
  const text = () => document.body.textContent ?? '';
  const paint = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const press = (label: string) =>
    Array.from(document.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === label)!
      .click();

  beforeEach(async () => {
    retry = jasmine.createSpy('retry');
    await TestBed.configureTestingModule({
      imports: [RouteSerialsComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: SerialNumbersService,
          useValue: { listAvailable: () => of([{ id: 77, serial_number: 'SN-77' }]) },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(RouteSerialsComponent);
    await paint();
  });

  afterEach(() => fixture.destroy());

  it('deja pasar los errores que no son de seriales', async () => {
    expect(fixture.componentInstance.ask(new Error('Sin conexión'), retry)).toBeFalse();
    await paint();
    expect(text()).not.toContain('Números de serie por línea');
  });

  it('pide los que faltan, dice de qué remisión son y repite la acción con ellos', async () => {
    expect(fixture.componentInstance.ask(missing, retry)).toBeTrue();
    await paint();
    expect(text()).toContain('Cámara · RM-1');
    expect(text()).toContain('Los demás siguen en bodega');
    const area = document.querySelector('textarea')!;
    area.value = 'SN-77';
    area.dispatchEvent(new Event('input'));
    await paint();
    press('Confirmar');
    await paint();
    expect(retry).toHaveBeenCalledOnceWith([
      { dispatch_note_item_id: 10, serial_numbers: ['SN-77'] },
    ]);
    expect(fixture.componentInstance.open()).toBeFalse();
  });

  it('también lee los que vienen en un error ya traducido', () => {
    const wrapped = Object.assign(new Error('Faltan'), { details: { serial_lines: [line] } });
    expect(fixture.componentInstance.ask(wrapped, retry)).toBeTrue();
  });

  it('cancelar no repite nada y avisa a quien preguntó', async () => {
    const cancel = jasmine.createSpy('cancel');
    fixture.componentInstance.ask(missing, retry, cancel);
    await paint();
    press('Cancelar');
    await paint();
    expect(retry).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.open()).toBeFalse();
  });
});
