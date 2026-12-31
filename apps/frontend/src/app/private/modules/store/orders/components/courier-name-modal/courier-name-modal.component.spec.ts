import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DispatchCouriersModalComponent } from '../../../dispatch-notes/components/dispatch-couriers-modal/dispatch-couriers-modal.component';
import {
  DispatchCouriersService,
  type DispatchCourier,
} from '../../../dispatch-notes/services/dispatch-couriers.service';
import { CourierNameModalComponent } from './courier-name-modal.component';

/** QUI-1023 — modo opcional del modal (corrección desde la remisión). */
describe('CourierNameModalComponent', () => {
  function setup(inputs: Record<string, unknown> = {}) {
    TestBed.configureTestingModule({
      imports: [CourierNameModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { hasPermission: () => false } },
        { provide: DispatchCouriersService, useValue: { list: () => of([]) } },
      ],
    });
    TestBed.overrideComponent(CourierNameModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(CourierNameModalComponent);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
    const emitted: string[] = [];
    fixture.componentInstance.confirmed.subscribe((n) => emitted.push(n));
    return { fixture, cmp: fixture.componentInstance, emitted };
  }

  it('por defecto (entrega rápida) exige el nombre', () => {
    const { cmp, emitted } = setup({ isOpen: true });
    cmp.form.controls.courier_name.setValue('   ');
    cmp.onConfirm();
    expect(emitted).toEqual([]);
  });

  it('opcional: confirmar vacío emite cadena vacía', () => {
    const { cmp, emitted } = setup({ isOpen: true, required: false });
    cmp.onConfirm();
    expect(emitted).toEqual(['']);
  });

  it('precarga el nombre actual al abrir y emite el recortado', () => {
    const { cmp, emitted } = setup({ isOpen: true, required: false, initialName: 'Ana' });
    expect(cmp.form.controls.courier_name.value).toBe('Ana');
    cmp.form.controls.courier_name.setValue('  Ana Gómez ');
    cmp.onConfirm();
    expect(emitted).toEqual(['Ana Gómez']);
  });
});

/** Domiciliarios rápidos: la misma ventana en el POS, el listado, el detalle y la remisión. */
describe('CourierNameModalComponent — nombres rápidos', () => {
  const courier = (id: number, name: string): DispatchCourier => ({
    id, name, uses_count: 10 - id, last_used_at: null, similar_to: null,
  });
  const permission = signal(true);
  let service: jasmine.SpyObj<DispatchCouriersService>;

  async function setup(inputs: Record<string, unknown> = {}) {
    TestBed.configureTestingModule({
      imports: [CourierNameModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { currencyDecimals: () => 2, currencyFormatStyle: () => 'comma_dot', currencySymbol: () => '$', format: String },
        },
        { provide: AuthFacade, useValue: { hasPermission: () => permission() } },
        { provide: DispatchCouriersService, useValue: service },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    const fixture = TestBed.createComponent(CourierNameModalComponent);
    for (const [k, v] of Object.entries({ isOpen: true, ...inputs })) fixture.componentRef.setInput(k, v);
    await fixture.whenStable();
    const emitted: string[] = [];
    fixture.componentInstance.confirmed.subscribe((name) => emitted.push(name));
    const root = fixture.nativeElement as HTMLElement;
    const names = () =>
      [...root.querySelectorAll<HTMLButtonElement>('[data-testid="courier-quick-name"]')];
    const button = (label: string) =>
      [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
    return { fixture, cmp: fixture.componentInstance, emitted, root, names, button };
  }

  beforeEach(() => {
    permission.set(true);
    service = jasmine.createSpyObj('DispatchCouriersService', ['list']);
    service.list.and.returnValue(of([courier(1, 'Juan'), courier(2, 'María')]));
  });

  it('tocar un nombre solo llena el campo; despacha el botón', async () => {
    const { fixture, cmp, emitted, names, button } = await setup();
    expect(names().map((b) => b.textContent?.trim())).toEqual(['Juan', 'María']);
    names()[1].click();
    await fixture.whenStable();
    expect(cmp.form.controls.courier_name.value).toBe('María');
    expect(names()[1].getAttribute('aria-pressed')).toBe('true');
    expect(emitted).toEqual([]);
    button('Despachar').click();
    expect(emitted).toEqual(['María']);
  });

  it('un nombre nuevo avisa que quedará guardado; «  JUÁN » es el mismo Juan', async () => {
    const { fixture, cmp, root } = await setup({ notice: 'Los platos quedarán como entregados.' });
    cmp.form.controls.courier_name.setValue('Pedro');
    await fixture.whenStable();
    expect(root.textContent).toContain(
      'Pedro quedará guardado para el próximo despacho. Los platos quedarán como entregados.',
    );
    cmp.form.controls.courier_name.setValue('  JUÁN ');
    await fixture.whenStable();
    expect(root.textContent).not.toContain('quedará guardado');
    expect(cmp.isPicked(courier(1, 'Juan'))).toBeTrue();
  });

  it('al corregir una remisión no promete guardar el nombre', async () => {
    const { fixture, cmp } = await setup({ savesName: false });
    cmp.form.controls.courier_name.setValue('Pedro');
    await fixture.whenStable();
    expect(cmp.dispatchNotice()).toBe('');
  });

  it('si la lista no carga se escribe el nombre como siempre', async () => {
    service.list.and.returnValue(throwError(() => new Error('sin red')));
    const { fixture, cmp, emitted, names } = await setup();
    expect(names()).toEqual([]);
    cmp.form.controls.courier_name.setValue('Pedro');
    await fixture.whenStable();
    expect(cmp.dispatchNotice()).toBe('');
    cmp.onConfirm();
    expect(emitted).toEqual(['Pedro']);
  });

  it('unir, borrar o renombrar el elegido no deja escrito el nombre viejo', async () => {
    const { fixture, cmp } = await setup();
    const manage = async (picked: string, after: DispatchCourier[]) => {
      service.list.and.returnValue(of([courier(1, 'Juan'), courier(2, 'Juan P.')]));
      cmp.managing.set(true);
      cmp.onManaged();
      cmp.form.controls.courier_name.setValue(picked);
      await fixture.whenStable();
      service.list.and.returnValue(of(after));
      cmp.managing.set(true);
      cmp.onManaged();
      return cmp.form.controls.courier_name.value;
    };
    expect(await manage('Juan P.', [courier(1, 'Juan')])).toBe('');
    expect(await manage('Juan P.', [courier(1, 'Juan'), courier(2, 'Juan Pérez')])).toBe('Juan Pérez');
    expect(await manage('Juan', [courier(1, 'Juan')])).toBe('Juan');
  });

  it('«Gestionar» pide permiso, y al cerrarla recarga los nombres sin perder lo escrito', async () => {
    const { fixture, cmp, root } = await setup();
    cmp.form.controls.courier_name.setValue('Pedro');
    root.querySelector<HTMLButtonElement>('[data-testid="manage-couriers"]')!.click();
    await fixture.whenStable();
    const manager = fixture.debugElement.query(By.directive(DispatchCouriersModalComponent))
      .componentInstance as DispatchCouriersModalComponent;
    expect(manager.isOpen()).toBeTrue();
    service.list.and.returnValue(of([courier(1, 'Juan')]));
    manager.closed.emit();
    await fixture.whenStable();
    expect(cmp.couriers().map((c) => c.name)).toEqual(['Juan']);
    expect(cmp.form.controls.courier_name.value).toBe('Pedro');

    permission.set(false);
    await fixture.whenStable();
    expect(root.querySelector('[data-testid="manage-couriers"]')).toBeNull();
  });
});
