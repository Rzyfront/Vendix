import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { PaymentConnectorsPanelComponent } from './payment-connectors-panel.component';
import { type PaymentConnector, PaymentConnectorsService } from './payment-connectors.service';

const OFF: PaymentConnector = {
  gateway: 'wompi',
  label: 'Wompi',
  description: 'Nequi, PSE, tarjetas y Bancolombia.',
  status: 'disconnected',
  problem: null,
  environment: null,
  checked_at: null,
  method_enabled: false,
  keys_deleted_at: null,
  values: {},
  fields: [
    { key: 'public_key', label: 'Llave pública', secret: false, placeholder: '', help: '' },
    { key: 'private_key', label: 'Llave privada', secret: true, placeholder: '', help: '' },
  ],
  account_key: 'public_key',
  environments: [
    { value: 'SANDBOX', label: 'Pruebas', kind: 'test' },
    { value: 'PRODUCTION', label: 'Producción', kind: 'production' },
  ],
  webhook_path: '/store/webhooks/wompi',
  webhook_help: 'Pégala en Wompi.',
};
const ON: PaymentConnector = {
  ...OFF,
  status: 'connected',
  environment: OFF.environments[1],
  method_enabled: true,
  values: { public_key: 'pub_prod_1', private_key: '****abcd' },
};

describe('Conectores › Pagos (QUI-1405)', () => {
  let api: jasmine.SpyObj<PaymentConnectorsService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<PaymentConnectorsPanelComponent>;

  async function mount(connector: PaymentConnector): Promise<void> {
    api = jasmine.createSpyObj<PaymentConnectorsService>('PaymentConnectorsService', [
      'list', 'connect', 'test', 'disconnectImpact', 'disconnect',
    ]);
    api.list.and.returnValue(of([connector]));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [PaymentConnectorsPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: PaymentConnectorsService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (n: number) => `$${n}`, currencyFormatStyle: () => 'comma_dot', currencyDecimals: () => 0 },
        },
      ],
    });
    fixture = TestBed.createComponent(PaymentConnectorsPanelComponent);
    await fixture.whenStable();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const find = (id: string) => root().querySelector<HTMLElement>(`[data-testid="${id}"]`);
  async function press(id: string): Promise<void> {
    find(id)!.querySelector('button')!.click();
    await fixture.whenStable();
  }
  async function pressText(label: string): Promise<void> {
    const buttons = Array.from(root().querySelectorAll<HTMLButtonElement>('app-payment-gateway-modal button'));
    buttons.find((button) => button.textContent?.trim() === label)!.click();
    await fixture.whenStable();
  }
  async function type(index: number, value: string): Promise<void> {
    const field = root().querySelectorAll<HTMLInputElement>('app-payment-gateway-modal app-input input')[index];
    field.value = value;
    field.dispatchEvent(new Event('input'));
    await fixture.whenStable();
  }

  it('sin conectar solo ofrece conectar', async () => {
    await mount(OFF);
    expect(find('gateway-wompi')!.textContent).toContain('Sin conectar');
    expect(find('gateway-connect')).not.toBeNull();
    for (const id of ['gateway-test', 'gateway-edit', 'gateway-disconnect']) expect(find(id)).withContext(id).toBeNull();
  });

  it('conectada dice el ambiente y si cobra; con problema dice cuál', async () => {
    await mount({ ...ON, status: 'problem', problem: 'Wompi rechazó la llave privada.' });
    const text = find('gateway-wompi')!.textContent!;
    expect(text).toContain('Con problema');
    expect(text).toContain('Producción');
    expect(text).toContain('Activo para cobrar');
    expect(find('gateway-problem')!.textContent).toContain('Wompi rechazó la llave privada.');
    expect(fixture.componentInstance.connection()).toBe('problem');
  });

  it('conectar guarda lo escrito y manda a activarlo en Métodos de pago', async () => {
    await mount(OFF);
    api.connect.and.returnValue(of({ ...ON, method_enabled: false }));
    await press('gateway-connect');
    await type(0, 'pub_test_1');
    await type(1, 'prv_test_1');
    await pressText('Conectar');
    expect(api.connect).toHaveBeenCalledOnceWith('wompi', {
      public_key: 'pub_test_1', private_key: 'prv_test_1', environment: 'SANDBOX',
    });
    expect(toast.success).toHaveBeenCalledWith(jasmine.stringContaining('Actívalo en Métodos de pago'));
    expect(find('gateway-method')!.textContent).toContain('Activar en Métodos de pago');
  });

  it('al cambiar llaves nunca muestra la privada y vacía conserva la guardada', async () => {
    await mount(ON);
    api.test.and.returnValue(of({ ok: false, message: 'Wompi rechazó la llave privada.', connector: ON }));
    await press('gateway-edit');
    const inputs = root().querySelectorAll<HTMLInputElement>('app-payment-gateway-modal app-input input');
    expect(inputs[0].value).toBe('pub_prod_1');
    expect(inputs[1].value).toBe('');
    await pressText('Probar');
    expect(api.test).toHaveBeenCalledOnceWith('wompi', {
      public_key: 'pub_prod_1', private_key: '', environment: 'PRODUCTION',
    });
    expect(root().querySelector('app-payment-gateway-modal')!.textContent).toContain('Wompi rechazó la llave privada.');
  });

  it('con la llave pública de otra cuenta pide los secretos de nuevo y avisa qué se pierde', async () => {
    await mount(ON);
    api.connect.and.returnValue(of(ON));
    await press('gateway-edit');
    const modal = () => root().querySelector('app-payment-gateway-modal')!;
    expect(find('gateway-other-account')).toBeNull();
    await type(0, 'pub_prod_2');
    expect(find('gateway-other-account')!.textContent).toContain('No podrás devolver desde Vendix');
    expect(modal().textContent).not.toContain('Déjalo vacío para conservar el actual');
    await pressText('Guardar');
    expect(api.connect).not.toHaveBeenCalled();
    await type(1, 'prv_prod_2');
    await pressText('Guardar');
    expect(api.connect).toHaveBeenCalledOnceWith('wompi', {
      public_key: 'pub_prod_2', private_key: 'prv_prod_2', environment: 'PRODUCTION',
    });
  });

  it('desconectar avisa antes qué deja de funcionar y qué queda pendiente', async () => {
    await mount(ON);
    api.disconnectImpact.and.returnValue(
      of({ method_enabled: true, pending_payments: { count: 2, amount: 50000 }, open_refunds: 1, active_payment_links: 1 }),
    );
    api.disconnect.and.returnValue(of(OFF));
    await press('gateway-disconnect');
    const warning = find('disconnect-impact')!.textContent!;
    expect(warning).toContain('punto de venta');
    expect(warning).toContain('2 pagos pendientes');
    expect(warning).toContain('$50000');
    expect(warning).toContain('1 enlace de pago activo');
    expect(warning).toContain('1 devolución sin confirmar');
    expect(api.disconnect).not.toHaveBeenCalled();
    await press('disconnect-confirm');
    expect(api.disconnect).toHaveBeenCalledOnceWith('wompi');
    expect(find('gateway-connect')).not.toBeNull();
  });

  it('si no se pudo consultar, lo dice y permite reintentar', async () => {
    await mount(OFF);
    api.list.and.returnValue(throwError(() => new Error('x')));
    fixture.componentInstance.load();
    await fixture.whenStable();
    expect(root().textContent).toContain('Reintentar');
    expect(fixture.componentInstance.connection()).toBe('unknown');
  });
});
