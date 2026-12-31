import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  DispatchCouriersService,
  courierNameKey,
  type DispatchCourier,
} from '../../services/dispatch-couriers.service';
import { DispatchCouriersModalComponent } from './dispatch-couriers-modal.component';

describe('DispatchCouriersModalComponent — «Domiciliarios rápidos»', () => {
  const juan: DispatchCourier = {
    id: 1, name: 'Juan', uses_count: 86, last_used_at: new Date().toISOString(), similar_to: null,
  };
  const juanP: DispatchCourier = {
    id: 2, name: 'Juan P', uses_count: 1, last_used_at: null, similar_to: { id: 1, name: 'Juan' },
  };
  let service: jasmine.SpyObj<DispatchCouriersService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;

  async function open() {
    const fixture = TestBed.createComponent(DispatchCouriersModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    const click = async (label: string, index = 0) => {
      await fixture.whenStable();
      [...root.querySelectorAll('button')]
        .filter((b) => b.textContent?.trim() === label)
        [index].click();
      await fixture.whenStable();
    };
    return { fixture, cmp: fixture.componentInstance, root, click };
  }

  beforeEach(() => {
    service = jasmine.createSpyObj('DispatchCouriersService', [
      'list', 'create', 'rename', 'merge', 'remove',
    ]);
    service.list.and.returnValue(of([juan, juanP]));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
    dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [DispatchCouriersModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { currencyDecimals: () => 2, currencyFormatStyle: () => 'comma_dot', currencySymbol: () => '$', format: String },
        },
        { provide: DispatchCouriersService, useValue: service },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
  });

  it('muestra uso, último despacho y parecidos; solo el parecido se puede unir', async () => {
    const { root } = await open();
    const rows = [...root.querySelectorAll('[data-testid="courier-row"]')].map((r) => r.textContent!);
    expect(rows[0]).toContain('86 despachos · hoy');
    expect(rows[0]).not.toContain('Unir');
    expect(rows[1]).toContain('1 despacho · Parecido a Juan');
    expect(rows[1]).toContain('Unir');
  });

  it('unir pide confirmación diciendo cuál nombre queda; luego suma el repetido y recarga', async () => {
    service.merge.and.returnValue(of(juan));
    const { click } = await open();
    await click('Unir');
    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    expect(dialog.confirm.calls.mostRecent().args[0].message).toBe(
      '«Juan P» se une a «Juan». Queda «Juan».',
    );
    expect(service.merge).toHaveBeenCalledOnceWith(2, 1);
    expect(service.list).toHaveBeenCalledTimes(2);
  });

  it('si no confirma, no une nada', async () => {
    dialog.confirm.and.resolveTo(false);
    const { click } = await open();
    await click('Unir');
    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    expect(service.merge).not.toHaveBeenCalled();
    expect(service.list).toHaveBeenCalledTimes(1);
  });

  it('agrega, edita y borra', async () => {
    service.create.and.returnValue(of(juan));
    service.rename.and.returnValue(of(juan));
    service.remove.and.returnValue(of(undefined));
    const { cmp, click } = await open();
    await click('Agregar');
    expect(cmp.canSave()).toBeFalse();
    cmp.name.setValue(' Ana ');
    await click('Guardar');
    expect(service.create).toHaveBeenCalledOnceWith('Ana');
    expect(cmp.formOpen()).toBeFalse();

    await click('Editar', 1);
    expect(cmp.name.value).toBe('Juan P');
    cmp.name.setValue('Juan Pérez');
    await click('Guardar');
    expect(service.rename).toHaveBeenCalledOnceWith(2, 'Juan Pérez');

    await click('Editar', 0);
    await click('Borrar');
    expect(service.remove).toHaveBeenCalledOnceWith(1);
  });

  it('editar hacia un nombre que ya existe ofrece unir y dice cuál queda', async () => {
    const perez = { ...juan, name: 'Juan Pérez' };
    const peres = { ...juanP, name: 'Juan Peres', similar_to: null };
    service.list.and.returnValue(of([perez, peres]));
    service.merge.and.returnValue(of(perez));
    const { cmp, click } = await open();
    await click('Editar', 1);
    cmp.name.setValue(' juan  perez ');
    await click('Guardar');
    expect(dialog.confirm.calls.mostRecent().args[0].message).toBe(
      '«Juan Peres» se une a «Juan Pérez». Queda «Juan Pérez».',
    );
    expect(service.merge).toHaveBeenCalledOnceWith(2, 1);
    expect(service.rename).not.toHaveBeenCalled();
    expect(cmp.formOpen()).toBeFalse();
  });

  it('si no confirma la unión desde «Editar», no cambia nada y el formulario sigue', async () => {
    dialog.confirm.and.resolveTo(false);
    const { cmp, click } = await open();
    await click('Editar', 1);
    cmp.name.setValue('juan');
    await click('Guardar');
    expect(service.merge).not.toHaveBeenCalled();
    expect(service.rename).not.toHaveBeenCalled();
    expect(cmp.formOpen()).toBeTrue();
  });

  it('un nombre repetido dice por qué y no cierra la ventana', async () => {
    service.create.and.returnValue(
      throwError(() => ({
        error: { success: false, error_code: 'DSP_COURIER_DUP_001', message: 'x' },
      })),
    );
    const { cmp, click } = await open();
    await click('Agregar');
    cmp.name.setValue('juan');
    await click('Guardar');
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(cmp.formOpen()).toBeTrue();
    expect(cmp.name.value).toBe('juan');
  });

  it('si otra caja acaba de crear ese nombre, volver a guardar ofrece unir', async () => {
    const ana = { ...juan, id: 3, name: 'Ana' };
    service.rename.and.callFake(() => {
      service.list.and.returnValue(of([juan, juanP, ana]));
      return throwError(() => ({
        error: { success: false, error_code: 'DSP_COURIER_DUP_001', message: 'x' },
      }));
    });
    service.merge.and.returnValue(of(ana));
    const { cmp, click } = await open();
    await click('Editar', 1);
    cmp.name.setValue('ana');
    await click('Guardar');
    expect(cmp.formOpen()).toBeTrue();
    await click('Guardar');
    expect(service.rename).toHaveBeenCalledTimes(1);
    expect(service.merge).toHaveBeenCalledOnceWith(2, 3);
  });

  it('compara nombres como el servidor', () => {
    expect(courierNameKey('  JUÁN ')).toBe(courierNameKey('Juan'));
    expect(courierNameKey('Juan   Pérez')).toBe('juan perez');
    expect(courierNameKey('Peña')).not.toBe(courierNameKey('Pena'));
    expect(courierNameKey(null)).toBe('');
  });
});
