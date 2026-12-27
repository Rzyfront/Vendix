import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { By } from '@angular/platform-browser';
import { MultiSelectorComponent } from '../../../../../../shared/components/multi-selector/multi-selector.component';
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
  let listAvailable: jasmine.Spy;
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
    listAvailable = jasmine
      .createSpy('listAvailable')
      .and.returnValue(of([{ id: 77, serial_number: 'SN-77' }]));
    await TestBed.configureTestingModule({
      imports: [RouteSerialsComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: SerialNumbersService,
          useValue: { listAvailable },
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

  describe('con la lista que manda el servidor', () => {
    const serial = (id: number, over: object = {}) => ({
      id,
      serial_number: `SN-${id}`,
      product_id: 5,
      product_variant_id: null,
      location_id: 3,
      ...over,
    });
    const twins = [line, { ...line, dispatch_note_item_id: 11, dispatch_number: 'RM-2' }];
    const failure = (details: object, message = 'Faltan los números de serie') =>
      new HttpErrorResponse({
        status: 400,
        error: { error_code: 'SERIAL_REQUIRED_001', message, details },
      });
    const selectors = () =>
      fixture.debugElement
        .queryAll(By.directive(MultiSelectorComponent))
        .map((d) => d.componentInstance as MultiSelectorComponent);
    const labels = () => selectors().map((s) => s.options().map((o) => o.label));
    const areas = () => Array.from(document.querySelectorAll('textarea'));
    const type = (index: number, value: string) => {
      areas()[index].value = value;
      areas()[index].dispatchEvent(new Event('input'));
    };
    const confirmButton = () =>
      Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Confirmar',
      )!;

    // El repartidor no tiene permiso para leer el módulo de números de serie.
    beforeEach(() => listAvailable.and.returnValue(throwError(() => new Error('403'))));

    it('el repartidor, sin permiso de inventario, elige de la lista', async () => {
      fixture.componentInstance.ask(
        failure({
          serial_lines: [line],
          available_serials: [serial(77), serial(78), serial(79, { location_id: 4 })],
        }),
        retry,
      );
      await paint();
      expect(listAvailable).not.toHaveBeenCalled();
      expect(labels()).toEqual([['SN-77', 'SN-78']]);
      expect(text()).not.toContain('No hay seriales en stock');
      selectors()[0].valueChange.emit([78]);
      await paint();
      press('Confirmar');
      expect(retry).toHaveBeenCalledOnceWith([{ dispatch_note_item_id: 10, serial_ids: [78] }]);
    });

    it('un número elegido en una línea ya no se ofrece ni se acepta en la otra', async () => {
      fixture.componentInstance.ask(
        failure({ serial_lines: twins, available_serials: [serial(77), serial(78)] }),
        retry,
      );
      await paint();
      selectors()[0].valueChange.emit([77]);
      await paint();
      expect(labels()).toEqual([['SN-77', 'SN-78'], ['SN-78']]);
      type(1, 'SN-77');
      await paint();
      expect(text()).toContain('Ya está elegido: SN-77');
      expect(confirmButton().disabled).toBeTrue();
      type(1, 'SN-78');
      await paint();
      expect(confirmButton().disabled).toBeFalse();
    });

    it('si otro tomó un número, lo dice y conserva los demás', async () => {
      const pool = [serial(77), serial(78), serial(79)];
      fixture.componentInstance.ask(
        failure({ serial_lines: twins, available_serials: pool }),
        retry,
      );
      await paint();
      selectors()[0].valueChange.emit([77]);
      selectors()[1].valueChange.emit([78]);
      await paint();
      press('Confirmar');
      await paint();
      fixture.componentInstance.ask(
        failure(
          { serial_lines: twins, available_serials: pool.slice(1), rejected_item_id: 10 },
          'Un número de serie de «Cámara» ya no está disponible. Elige otro.',
        ),
        retry,
      );
      await paint();
      expect(text()).toContain('ya no está disponible');
      expect(text()).toContain('0 / 1');
      expect(text()).toContain('1 / 2 líneas completas');
      expect(labels()).toEqual([['SN-79'], ['SN-78', 'SN-79']]);
    });
  });

  it('si la lista no carga lo dice, y no que no hay números', async () => {
    listAvailable.and.returnValue(throwError(() => new Error('403')));
    fixture.componentInstance.ask(missing, retry);
    await paint();
    expect(text()).toContain('No pudimos cargar los números de serie');
    expect(text()).not.toContain('No hay seriales en stock');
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
