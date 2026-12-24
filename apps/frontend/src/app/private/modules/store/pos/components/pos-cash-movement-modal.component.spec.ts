import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, throwError } from 'rxjs';
import { PosCashMovementModalComponent } from './pos-cash-movement-modal.component';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';

/** QUI-1350: sin tipo preseleccionado; tipo, monto y nota obligatorios. */
describe('PosCashMovementModalComponent', () => {
  let fixture: ComponentFixture<PosCashMovementModalComponent>;
  let component: PosCashMovementModalComponent;
  let addMovement: jasmine.Spy;
  let response: Subject<unknown>;

  beforeEach(async () => {
    response = new Subject();
    addMovement = jasmine.createSpy('addMovement').and.returnValue(response);
    await TestBed.configureTestingModule({
      imports: [PosCashMovementModalComponent],
      providers: [
        { provide: PosCashRegisterService, useValue: { addMovement } },
        { provide: ToastService, useValue: { success() {}, error() {} } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('dot_comma'),
            currencyDecimals: signal(0),
            loadCurrency: () => Promise.resolve(),
            format: (value: number) => String(value),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PosCashMovementModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('sessionId', 7);
    await setOpen(true);
  });

  async function setOpen(open: boolean): Promise<void> {
    fixture.componentRef.setInput('isOpen', open);
    await fixture.whenStable();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const radios = () =>
    Array.from(root().querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  const checked = () => radios().map((r) => r.getAttribute('aria-checked'));
  const inputs = () =>
    Array.from(root().querySelectorAll<HTMLInputElement>('app-input input'));
  const submitButton = () =>
    Array.from(
      root().querySelectorAll<HTMLButtonElement>('.cm-footer button'),
    ).at(-1)!;
  const submitText = () =>
    submitButton().textContent!.replace(/\s+/g, ' ').trim();

  async function pick(index: number): Promise<void> {
    radios()[index].click();
    await fixture.whenStable();
  }

  /** Campos en orden de pantalla: 0 monto, 1 referencia, 2 notas. */
  async function type(index: number, text: string): Promise<void> {
    const el = inputs()[index];
    el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
  }

  function expectClean(): void {
    expect(checked()).toEqual(['false', 'false']);
    expect(root().querySelector('.cm-type-selected')).toBeNull();
    expect(inputs().map((i) => i.value)).toEqual(['', '', '']);
    expect(submitText()).toBe('Registrar');
    expect(submitButton().disabled).toBeTrue();
  }

  it('abre sin tipo elegido, con los campos vacíos y «Registrar» deshabilitado', () => {
    expectClean();
  });

  it('el botón nombra el tipo elegido', async () => {
    await pick(0);
    expect(checked()).toEqual(['true', 'false']);
    expect(submitText()).toBe('Registrar Entrada');
    await pick(1);
    expect(checked()).toEqual(['false', 'true']);
    expect(submitText()).toBe('Registrar Salida');
  });

  [0, 1].forEach((index) => {
    it(`${index === 0 ? 'entrada' : 'salida'}: exige monto mayor a cero y nota con texto`, async () => {
      await pick(index);
      expect(submitButton().disabled).toBeTrue();
      await type(0, '1000');
      expect(submitButton().disabled).toBeTrue();
      await type(2, '   ');
      expect(submitButton().disabled).toBeTrue();
      await type(2, 'Cambio de monedas');
      expect(submitButton().disabled).toBeFalse();
      await type(0, '0');
      expect(submitButton().disabled).toBeTrue();
    });
  });

  it('con monto y nota pero sin tipo no deja registrar', async () => {
    await type(0, '1000');
    await type(2, 'Cambio de monedas');
    expect(submitButton().disabled).toBeTrue();
  });

  it('marca la nota como obligatoria y la referencia como opcional', () => {
    expect(inputs().map((i) => i.getAttribute('aria-required'))).toEqual([
      'true',
      null,
      'true',
    ]);
  });

  it('el error de la nota corresponde al tipo elegido', () => {
    component.onFieldBlur('notes');
    expect(component.getFieldError('notes')).toBe('Escribe el motivo del movimiento');
    component.form.patchValue({ type: 'cash_in' });
    expect(component.getFieldError('notes')).toBe('Escribe el motivo de la entrada');
    component.form.patchValue({ type: 'cash_out' });
    expect(component.getFieldError('notes')).toBe('Escribe el motivo de la salida');
  });

  it('las flechas del teclado eligen el tipo', async () => {
    // Sin elección, Tab llega a las dos opciones; elegida una, solo a esa.
    expect(radios().map((r) => r.tabIndex)).toEqual([0, 0]);
    const press = async (index: number, key: string) => {
      radios()[index].dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true }),
      );
      await fixture.whenStable();
    };
    await press(0, 'ArrowRight');
    expect(checked()).toEqual(['false', 'true']);
    expect(radios().map((r) => r.tabIndex)).toEqual([-1, 0]);
    await press(1, 'ArrowLeft');
    expect(checked()).toEqual(['true', 'false']);
    await press(0, 'a');
    expect(checked()).toEqual(['true', 'false']);
  });

  async function fill(): Promise<void> {
    await pick(0);
    await type(0, '1000');
    await type(2, 'Cambio de monedas');
  }

  it('un doble toque registra un solo movimiento, también tras la respuesta', async () => {
    const closed: boolean[] = [];
    component.isOpenChange.subscribe((open) => closed.push(open));
    await fill();

    submitButton().click();
    submitButton().click();
    component.onSubmit();
    expect(addMovement).toHaveBeenCalledOnceWith(
      7,
      jasmine.objectContaining({
        type: 'cash_in',
        amount: 1000,
        notes: 'Cambio de monedas',
      }),
    );

    response.next({ id: 1 });
    response.complete();
    component.onSubmit();
    expect(addMovement).toHaveBeenCalledTimes(1);
    expect(closed).toEqual([false]);

    await setOpen(false);
    await setOpen(true);
    expectClean();
  });

  it('si el servidor falla conserva lo escrito y permite reintentar', async () => {
    addMovement.and.returnValue(throwError(() => new Error('sin red')));
    await fill();
    submitButton().click();
    await fixture.whenStable();
    expect(inputs()[2].value).toBe('Cambio de monedas');
    expect(submitButton().disabled).toBeFalse();
  });

  it('al cancelar y volver a abrir empieza limpia', async () => {
    await fill();
    component.onCancel();
    await setOpen(false);
    await setOpen(true);
    expectClean();
  });
});
