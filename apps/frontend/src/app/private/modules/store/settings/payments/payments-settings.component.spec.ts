import { signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import {
  DialogService,
  TableAction,
  ToastService,
} from '../../../../../shared/components/index';
import { ImageUploadService } from '../../../../../shared/services/image-upload.service';
import { type PaymentConnector, PaymentConnectorsService } from '../../integrations/payments/payment-connectors.service';
import { CombinedPaymentMethod } from './interfaces/payment-methods.interface';
import { PaymentsSettingsComponent } from './payments-settings.component';
import { PaymentMethodsService } from './services/payment-methods.service';

const CASH = { id: 1, display_name: 'Efectivo', type: 'cash', provider: 'internal', is_active: true, requires_config: false, config_schema: null };
const WOMPI = { id: 4, display_name: 'Wompi', type: 'wompi', provider: 'wompi', is_active: true, requires_config: true, is_gateway: true, config_schema: {} };
const STRIPE = {
  id: 2, display_name: 'Stripe', type: 'card', provider: 'stripe', is_active: true, requires_config: true,
  config_schema: {
    required: ['public_key', 'private_key'],
    properties: { public_key: { type: 'string' }, private_key: { type: 'string' } },
  },
};
const BANK = { id: 3, display_name: 'Transferencia', type: 'bank_transfer', provider: 'internal', is_active: true, requires_config: true, config_schema: { properties: {} } };

/** QUI-1415: activar un método desde su fila, igual que con «+». */
describe('PaymentsSettingsComponent · activar desde la tabla', () => {
  let fixture: ComponentFixture<PaymentsSettingsComponent>;
  let component: PaymentsSettingsComponent;
  let api: jasmine.SpyObj<PaymentMethodsService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let connectors: jasmine.SpyObj<PaymentConnectorsService>;
  let router: jasmine.SpyObj<Router>;
  let connectorsVisible = true;
  const allowed = signal(true);

  function setup(store: unknown[] = [], available: unknown[] = [CASH, STRIPE, BANK, WOMPI]): void {
    allowed.set(true);
    api = jasmine.createSpyObj<PaymentMethodsService>('PaymentMethodsService', [
      'getStorePaymentMethods', 'getAvailablePaymentMethods', 'getPaymentMethodStats',
      'enablePaymentMethod', 'enableStorePaymentMethod',
    ]);
    api.getStorePaymentMethods.and.returnValue(of(store) as never);
    api.getAvailablePaymentMethods.and.returnValue(of(available) as never);
    api.getPaymentMethodStats.and.returnValue(of({}) as never);
    api.enablePaymentMethod.and.returnValue(of({}) as never);
    api.enableStorePaymentMethod.and.returnValue(of({}) as never);
    connectors = jasmine.createSpyObj<PaymentConnectorsService>('PaymentConnectorsService', ['list']);
    connectors.list.and.returnValue(of([{ gateway: 'wompi', label: 'Wompi' } as PaymentConnector]));
    router = jasmine.createSpyObj<Router>('Router', ['navigate']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirmChoice']);
    dialog.confirmChoice.and.resolveTo('confirm');
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);
    TestBed.configureTestingModule({
      imports: [PaymentsSettingsComponent],
      providers: [
        { provide: PaymentMethodsService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: ImageUploadService, useValue: {} },
        { provide: PaymentConnectorsService, useValue: connectors },
        { provide: Router, useValue: router },
        { provide: MenuFilterService, useValue: { diagnoseModule: () => ({ visible: connectorsVisible }) } },
        { provide: HttpClient, useValue: { get: () => of({ data: [] }) } },
        { provide: AuthFacade, useValue: { isOwner: () => false, hasPermission: () => allowed() } },
      ],
    }).overrideComponent(PaymentsSettingsComponent, { set: { template: '', imports: [] } });
    fixture = TestBed.createComponent(PaymentsSettingsComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  const row = (name: string): CombinedPaymentMethod =>
    component.all_methods().find((m) => m.display_name === name)!;

  const visible = (item: CombinedPaymentMethod): TableAction[] =>
    component.table_actions.filter((a) => a.show?.(item) ?? true);

  const labels = (item: CombinedPaymentMethod): string[] =>
    visible(item).map((a) => (typeof a.label === 'function' ? a.label(item) : a.label));

  const activate = (item: CombinedPaymentMethod): void => visible(item)[0].action(item);

  it('muestra «Activar» en las filas disponibles solo a quien puede configurar pagos', () => {
    setup();
    expect(labels(row('Efectivo'))).toEqual(['Activar']);
    allowed.set(false);
    expect(labels(row('Efectivo'))).toEqual([]);
  });

  it('los métodos ya agregados conservan sus acciones', () => {
    setup([{ id: 10, display_name: 'Efectivo', state: 'enabled', system_payment_method_id: 1, system_payment_method: CASH }]);
    expect(labels(row('Efectivo'))).toEqual(['Desactivar', 'Editar']);
  });

  it('activa efectivo tras confirmar y actualiza la fila sin recargar', async () => {
    setup();
    api.getStorePaymentMethods.and.returnValue(
      of([{ id: 10, display_name: 'Efectivo', state: 'enabled', system_payment_method_id: 1, system_payment_method: CASH }]) as never,
    );
    activate(row('Efectivo'));
    await fixture.whenStable();
    expect(api.enablePaymentMethod).toHaveBeenCalledOnceWith(1 as never, { display_name: 'Efectivo' });
    expect(row('Efectivo').state).toBe('enabled');
  });

  it('dos toques seguidos lo agregan una sola vez', async () => {
    setup();
    const pending = new Subject<never>();
    api.enablePaymentMethod.and.returnValue(pending);
    activate(row('Efectivo'));
    activate(row('Efectivo'));
    await fixture.whenStable();
    activate(row('Efectivo'));
    expect(dialog.confirmChoice).toHaveBeenCalledTimes(1);
    expect(api.enablePaymentMethod).toHaveBeenCalledTimes(1);
    expect(visible(row('Efectivo'))[0].disabled?.(row('Efectivo'))).toBeTrue();
  });

  for (const outcome of ['cancel', 'dismiss'] as const) {
    it(`si no confirma (${outcome}), sigue disponible y se puede volver a intentar`, async () => {
      setup();
      dialog.confirmChoice.and.resolveTo(outcome);
      activate(row('Efectivo'));
      await fixture.whenStable();
      expect(api.enablePaymentMethod).not.toHaveBeenCalled();
      expect(row('Efectivo').state).toBe('available');
      expect(component.enabling_method_id()).toBeNull();
    });
  }

  it('si falla, sigue disponible y explica el motivo', async () => {
    setup();
    api.enablePaymentMethod.and.returnValue(throwError(() => new Error('Sin conexión')));
    activate(row('Efectivo'));
    await fixture.whenStable();
    expect(toast.error).toHaveBeenCalledWith(jasmine.stringContaining('Sin conexión'));
    expect(row('Efectivo').state).toBe('available');
    expect(component.enabling_method_id()).toBeNull();
  });

  for (const name of ['Stripe', 'Transferencia']) {
    it(`${name} abre su formulario y no se activa hasta guardar`, () => {
      setup();
      activate(row(name));
      expect(component.show_config_modal()).toBeTrue();
      expect(component.edit_mode()).toBeFalse();
      expect(component.config_method?.display_name).toBe(name);
      expect(api.enablePaymentMethod).not.toHaveBeenCalled();
    });
  }

  it('«Config. Requerida» abre su formulario, sin los secretos enmascarados, y al guardar queda activo', async () => {
    setup([{
      id: 20, display_name: 'Stripe', state: 'requires_configuration', system_payment_method_id: 2,
      system_payment_method: STRIPE, custom_config: { public_key: 'pub_test_1', private_key: '****abcd' },
    }]);
    expect(labels(row('Stripe'))).toEqual(['Activar', 'Editar']);
    activate(row('Stripe'));
    expect(component.config_form.value).toEqual({ public_key: 'pub_test_1', private_key: '' });

    component.config_form.patchValue({ private_key: 'prv_test_1' });
    component.saveConfigAndEnable();
    component.saveConfigAndEnable();
    await fixture.whenStable();
    expect(api.enableStorePaymentMethod).not.toHaveBeenCalled();
    expect(api.enablePaymentMethod).toHaveBeenCalledOnceWith(2 as never, {
      display_name: 'Stripe',
      custom_config: { public_key: 'pub_test_1', private_key: 'prv_test_1' },
    });
  });

  // QUI-1405: Wompi se conecta en Conectores; aquí solo se activa.
  describe('pasarelas', () => {
    const wompiRow = (state: string, gateway_connected: boolean) => [{
      id: 40, display_name: 'Wompi', state, system_payment_method_id: 4, system_payment_method: WOMPI, gateway_connected,
    }];
    const goesToConnectors = () =>
      expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/integrations/connectors'], { queryParams: { tipo: 'pagos' } });

    beforeEach(() => (connectorsVisible = true));

    it('sin conectar lleva a Conectores y no pide llaves aquí', () => {
      setup();
      activate(row('Wompi'));
      goesToConnectors();
      expect(component.show_config_modal()).toBeFalse();
      expect(api.enablePaymentMethod).not.toHaveBeenCalled();
    });

    for (const state of ['requires_configuration', 'disabled']) {
      it(`agregada sin conexión (${state}) también lleva a Conectores`, () => {
        setup(wompiRow(state, false));
        activate(row('Wompi'));
        goesToConnectors();
        expect(api.enableStorePaymentMethod).not.toHaveBeenCalled();
      });

      it(`conectada y apagada (${state}) se activa de una vez`, () => {
        setup(wompiRow(state, true));
        activate(row('Wompi'));
        expect(api.enableStorePaymentMethod).toHaveBeenCalledOnceWith(40 as never);
        expect(router.navigate).not.toHaveBeenCalled();
      });
    }

    it('dos toques seguidos la activan una sola vez y, si falla, se puede reintentar', () => {
      setup(wompiRow('disabled', true));
      const pending = new Subject<never>();
      api.enableStorePaymentMethod.and.returnValue(pending);
      activate(row('Wompi'));
      activate(row('Wompi'));
      expect(api.enableStorePaymentMethod).toHaveBeenCalledTimes(1);
      expect(visible(row('Wompi'))[0].disabled?.(row('Wompi'))).toBeTrue();
      pending.error(new Error('Sin conexión'));
      expect(component.enabling_method_id()).toBeNull();
    });

    it('si la persona no puede abrir Conectores, la conecta aquí mismo', () => {
      connectorsVisible = false;
      setup();
      activate(row('Wompi'));
      expect(router.navigate).not.toHaveBeenCalled();
      expect(component.gateway()?.gateway).toBe('wompi');
      expect(component.show_gateway_modal()).toBeTrue();
    });

    it('«Editar» abre la misma ventana, solo para quien configura pagos', () => {
      setup(wompiRow('enabled', true));
      expect(labels(row('Wompi'))).toEqual(['Desactivar', 'Editar']);
      visible(row('Wompi'))[1].action(row('Wompi'));
      expect(component.show_gateway_modal()).toBeTrue();
      expect(component.show_config_modal()).toBeFalse();
      allowed.set(false);
      expect(labels(row('Wompi'))).toEqual([]);
    });
  });
});

/** QUI-1461: corregir el banco llega a la cuenta real, que es la que usa la validación. */
describe('PaymentsSettingsComponent · banco de las cuentas de transferencia', () => {
  const SAVED = { id: 7, name: 'Persona de Ejemplo', bank_name: 'Persona de Ejemplo', bank_code: null, account_number: '000-001' };
  let component: PaymentsSettingsComponent;
  let api: jasmine.SpyObj<PaymentMethodsService>;
  let toast: jasmine.SpyObj<ToastService>;
  let http: { get: jasmine.Spy; post: jasmine.Spy; patch: jasmine.Spy };

  function edit(accounts: unknown[], real: unknown[] = [SAVED]): void {
    api = jasmine.createSpyObj<PaymentMethodsService>('PaymentMethodsService', [
      'getStorePaymentMethods', 'getAvailablePaymentMethods', 'getPaymentMethodStats', 'updateStorePaymentMethod',
    ]);
    api.getStorePaymentMethods.and.returnValue(of([]) as never);
    api.getAvailablePaymentMethods.and.returnValue(of([]) as never);
    api.getPaymentMethodStats.and.returnValue(of({}) as never);
    api.updateStorePaymentMethod.and.returnValue(of({}) as never);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);
    http = {
      get: jasmine.createSpy('get').and.returnValue(of({ data: real })),
      post: jasmine.createSpy('post').and.returnValue(of({ data: SAVED })),
      patch: jasmine.createSpy('patch').and.returnValue(of({ data: {} })),
    };
    TestBed.configureTestingModule({
      imports: [PaymentsSettingsComponent],
      providers: [
        { provide: PaymentMethodsService, useValue: api },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: ImageUploadService, useValue: {} },
        { provide: PaymentConnectorsService, useValue: { list: () => of([]) } },
        { provide: Router, useValue: {} },
        { provide: MenuFilterService, useValue: { diagnoseModule: () => ({ visible: true }) } },
        { provide: HttpClient, useValue: http },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
      ],
    }).overrideComponent(PaymentsSettingsComponent, { set: { template: '', imports: [] } });
    component = TestBed.createComponent(PaymentsSettingsComponent).componentInstance;
    component.config_method = BANK as never;
    component.editing_store_method = { id: 20 } as never;
    component.seedBankConfigAccounts({ accounts });
  }

  /** Las altas y correcciones van en promesas antes de guardar el método. */
  const save = async (): Promise<void> => {
    component.saveEdit();
    await new Promise((resolve) => setTimeout(resolve));
  };

  it('corrige la misma cuenta: ni crea otra ni toca su número o su titular', async () => {
    edit([SAVED]);
    component.chooseBankConfigAccountBank(0, { bank_name: 'Bancolombia', bank_code: null });
    await save();
    expect(http.post).not.toHaveBeenCalled();
    expect(http.patch).toHaveBeenCalledTimes(1);
    const [url, body] = http.patch.calls.mostRecent().args;
    expect(url).toMatch(/bank-accounts\/7$/);
    expect(body).toEqual({ bank_name: 'Bancolombia', bank_code: null });
    expect(api.updateStorePaymentMethod).toHaveBeenCalledTimes(1);
  });

  it('sin cambios no toca la cuenta, y muestra la real aunque la copia esté vieja', async () => {
    edit([SAVED], [{ ...SAVED, bank_name: 'Nequi' }]);
    expect(component.bankConfigAccounts()[0].bank_name).toBe('Nequi');
    await save();
    expect(http.patch).not.toHaveBeenCalled();
  });

  it('no guarda una cuenta nueva sin banco', async () => {
    edit([]);
    component.addBankConfigAccount();
    await save();
    expect(toast.error).toHaveBeenCalledOnceWith('Elige el banco de cada cuenta.');
    expect(http.post).not.toHaveBeenCalled();
    expect(api.updateStorePaymentMethod).not.toHaveBeenCalled();
  });

  it('si el número ya existía, la cuenta queda con el banco recién elegido', async () => {
    edit([], []);
    component.addBankConfigAccount();
    component.chooseBankConfigAccountBank(0, { bank_name: 'Nequi', bank_code: null });
    await save();
    expect(http.patch.calls.mostRecent().args[1]).toEqual({ bank_name: 'Nequi', bank_code: null });
    const [, dto] = api.updateStorePaymentMethod.calls.mostRecent().args;
    expect((dto as { custom_config: { accounts: { id: number; bank_name: string }[] } }).custom_config.accounts[0]).toEqual(
      jasmine.objectContaining({ id: 7, bank_name: 'Nequi' }),
    );
  });

  it('si el número ya existía, también queda con el titular y la llave recién escritos; lo vacío no borra', async () => {
    edit([], []);
    http.post.and.returnValue(of({ data: { ...SAVED, bank_name: 'Nequi', bre_b_key: '@vieja' } }));
    component.addBankConfigAccount();
    component.chooseBankConfigAccountBank(0, { bank_name: 'Nequi', bank_code: null });
    component.setBankConfigAccountField(0, 'name', 'Tienda de Ejemplo');
    await save();
    expect(http.patch).toHaveBeenCalledTimes(1);
    expect(http.patch.calls.mostRecent().args[1]).toEqual({ name: 'Tienda de Ejemplo' });
  });

  it('si ya existía y la administra la organización, queda como estaba y se avisa', async () => {
    edit([], []);
    http.patch.and.returnValue(throwError(() => ({ status: 403, error: { error_code: 'BANK_ACCOUNT_ORG_MANAGED' } })));
    component.addBankConfigAccount();
    component.chooseBankConfigAccountBank(0, { bank_name: 'Nequi', bank_code: null });
    await save();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(api.updateStorePaymentMethod).toHaveBeenCalledTimes(1);
  });

  it('la llave Bre-B se lee de la cuenta real y se guarda en ella, sin tocar el número', async () => {
    edit([SAVED], [{ ...SAVED, bre_b_key: '@vieja', can_edit: true }]);
    expect(component.bankConfigAccounts()[0].bre_b_key).toBe('@vieja');
    component.setBankConfigAccountField(0, 'bre_b_key', ' @nueva ');
    await save();
    expect(http.patch.calls.mostRecent().args[1]).toEqual({ bre_b_key: '@nueva' });
  });

  it('la cuenta que administra la organización no se corrige ni bloquea el guardado', async () => {
    edit([{ ...SAVED, name: 'Copia vieja' }], [{ ...SAVED, bank_name: 'Nequi', can_edit: false }]);
    expect(component.bankConfigAccounts()[0]).toEqual(jasmine.objectContaining({ can_edit: false, bank_name: 'Nequi' }));
    await save();
    expect(http.patch).not.toHaveBeenCalled();
    const [, dto] = api.updateStorePaymentMethod.calls.mostRecent().args;
    const [ref] = (dto as { custom_config: { accounts: object[] } }).custom_config.accounts;
    expect('can_edit' in ref || 'previous_bank_name' in ref).toBeFalse();
  });

  it('al elegir el banco recuerda el texto anterior para ofrecerlo como titular, sin cambiarlo', () => {
    edit([{ ...SAVED, name: 'Cuenta principal' }], []);
    component.chooseBankConfigAccountBank(0, { bank_name: 'Bancolombia', bank_code: null });
    component.chooseBankConfigAccountBank(0, { bank_name: 'Nequi', bank_code: null });
    expect(component.bankConfigAccounts()[0]).toEqual(
      jasmine.objectContaining({ name: 'Cuenta principal', bank_name: 'Nequi', previous_bank_name: 'Persona de Ejemplo' }),
    );
  });
});
