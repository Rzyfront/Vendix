import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { of, throwError } from 'rxjs';

import type { ApiResponse, StoreSettings } from '../../../../../core/models/store-settings.interface';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import type { EcommerceSettings } from '../../ecommerce/interfaces';
import { EcommerceService } from '../../ecommerce/services/ecommerce.service';
import { CategoriesService } from '../../products/services/categories.service';
import { ProductService } from '../../products/services/product.service';
import { StoreSettingsService } from '../general/services/store-settings.service';
import { SettingsCenterShellComponent } from './components/settings-center-shell.component';
import { EcommerceRulesPage } from './pages/ecommerce-rules.page';
import { SETTINGS_ENTRIES, SETTINGS_SECTIONS } from './settings-catalog';
import { VendixWhatsappService } from '../../my-notifications/vendix-whatsapp.service';
import { SettingsCenterService } from './settings-center.service';

const SECTION = SETTINGS_SECTIONS.find((section) => section.id === 'comercio')!;
const TABS = SECTION.groups.filter((group) => !group.searchOnly);

/** QUI-1228 · Comercio electrónico: the same data as Tienda en línea, with the common save bar. */
describe('Configuración · Comercio electrónico', () => {
  let harness: RouterTestingHarness;
  let ecommerce: jasmine.SpyObj<EcommerceService>;
  let storeSettings: jasmine.SpyObj<StoreSettingsService>;
  let toast: jasmine.SpyObj<ToastService>;
  const sections = signal([{ ...SECTION, groups: TABS }]);

  const root = (): HTMLElement => harness.fixture.nativeElement;
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      harness.detectChanges();
      await harness.fixture.whenStable();
    }
  };
  const row = (id: string): HTMLElement | undefined =>
    root().querySelector(`[id="${id}-nombre"]`)?.closest<HTMLElement>('app-setting-row') ?? undefined;
  const toggle = (id: string): HTMLButtonElement => row(id)!.querySelector('app-toggle button')!;
  const type = async (id: string, value: string): Promise<void> => {
    const input = row(id)!.querySelector('input')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  };
  const button = (text: string): HTMLButtonElement | undefined =>
    Array.from(root().querySelectorAll('button')).find((el) => el.textContent?.trim() === text);

  async function open(
    config: EcommerceSettings,
    url = '',
    additions = { enabled: true, allow_online: true },
    groups = TABS,
  ) {
    sections.set([{ ...SECTION, groups }]);
    ecommerce = jasmine.createSpyObj<EcommerceService>('EcommerceService', ['getSettings', 'updateRules', 'updateSettings']);
    ecommerce.getSettings.and.returnValue(of({ exists: true, config }));
    ecommerce.updateRules.and.returnValue(of({}));
    storeSettings = jasmine.createSpyObj<StoreSettingsService>('StoreSettingsService', ['getSettings', 'saveSettingsNow']);
    const response = { success: true, data: { product_options: additions } } as unknown as ApiResponse<StoreSettings>;
    storeSettings.getSettings.and.returnValue(of(response));
    storeSettings.saveSettingsNow.and.returnValue(of(response));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          {
            path: 'admin/configuracion',
            component: SettingsCenterShellComponent,
            children: [{ path: 'comercio', component: EcommerceRulesPage, data: { section: 'comercio' } }],
          },
        ]),
        { provide: SettingsCenterService, useValue: { sections, entries: signal(SETTINGS_ENTRIES) } },
        { provide: EcommerceService, useValue: ecommerce },
        { provide: StoreSettingsService, useValue: storeSettings },
        { provide: ProductService, useValue: { getProducts: () => of({ data: [{ id: 7, name: 'Salsa' }] }) } },
        { provide: CategoriesService, useValue: { getAllCategories: () => of([{ id: 2, name: 'Bebidas' }]) } },
        { provide: VendixWhatsappService, useValue: { store: () => of({ available: false, enabled: false }) } },
        { provide: DialogService, useValue: {} },
        { provide: CurrencyFormatService, useValue: { currencyFormatStyle: () => 'comma_dot', currencyDecimals: () => 0 } },
        { provide: ToastService, useValue: toast },
      ],
    });
    harness = await RouterTestingHarness.create();
    await harness.navigateByUrl(`/admin/configuracion/comercio${url}`);
    await settle();
  }

  it('cada ajuste de la lista tiene su control, sin salir de la pantalla', async () => {
    await open({});
    expect(TABS.map((group) => group.label)).not.toContain('Diseño');
    for (const group of TABS.filter((tab) => tab.id !== 'envios')) {
      await harness.navigateByUrl(`/admin/configuracion/comercio?grupo=${group.id}`);
      await settle();
      for (const setting of group.settings) {
        expect(row(setting.id)?.querySelector('app-toggle, app-input, app-selector'))
          .withContext(setting.id).toBeTruthy();
      }
    }
    expect(button('Guardar cambios')).toBeUndefined();
  });

  it('guarda solo lo que cambió y la barra desaparece', async () => {
    await open({ checkout: { require_registration: true }, cart: { max_quantity_per_item: 4 } }, '?grupo=carrito-pago');
    expect(toggle('compra-registro').getAttribute('aria-pressed')).toBe('true');
    expect(row('maximo-producto')!.querySelector('input')!.value).toBe('4');

    toggle('soporte-pago').click();
    await type('maximo-producto', '6');
    button('Guardar cambios')!.click();
    await settle();

    expect(ecommerce.updateRules).toHaveBeenCalledOnceWith({
      checkout: { require_payment_receipt: true },
      cart: { max_quantity_per_item: 6 },
    });
    expect(ecommerce.updateSettings).not.toHaveBeenCalled();
    expect(storeSettings.saveSettingsNow).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(button('Guardar cambios')).toBeUndefined();
  });

  it('descartar devuelve lo guardado', async () => {
    await open({ checkout: { require_registration: true } }, '?grupo=carrito-pago');
    toggle('compra-registro').click();
    await type('maximo-producto', '9');
    button('Descartar')!.click();
    await settle();
    expect(toggle('compra-registro').getAttribute('aria-pressed')).toBe('true');
    expect(row('maximo-producto')!.querySelector('input')!.value).toBe('0');
    expect(ecommerce.updateRules).not.toHaveBeenCalled();
  });

  it('un valor inválido se marca y no deja guardar', async () => {
    await open({}, '?grupo=catalogo');
    await type('productos-pagina', '');
    expect(row('productos-pagina')!.textContent).toContain('De 1 a 100');
    expect(button('Guardar cambios')!.disabled).toBeTrue();
  });

  it('los detalles salen solo con su interruptor', async () => {
    await open({ checkout: { whatsapp_checkout: true, whatsapp_number: '+573001234567' } }, '?grupo=carrito-pago');
    expect(row('numero-whatsapp')).toBeDefined();
    expect(row('confirmar-whatsapp')).toBeUndefined();
    await type('numero-whatsapp', '+573009999999');
    expect(row('confirmar-whatsapp')).toBeDefined();

    expect(row('sugerencias-productos')).toBeUndefined();
    toggle('sugerencias').click();
    await settle();
    expect(row('sugerencias-productos')).toBeDefined();
  });

  it('adiciones usa el dato de General › Venta; apagadas, lleva a encenderlas', async () => {
    await open({}, '?grupo=adiciones');
    toggle('adiciones-linea').click();
    await settle();
    button('Guardar cambios')!.click();
    await settle();
    expect(storeSettings.saveSettingsNow).toHaveBeenCalledOnceWith({
      product_options: { enabled: true, allow_online: false },
    });
    expect(ecommerce.updateRules).not.toHaveBeenCalled();

    TestBed.resetTestingModule();
    await open({}, '?grupo=adiciones', { enabled: false, allow_online: true });
    expect(row('adiciones-linea')!.querySelector('a')!.getAttribute('href')).toBe('/admin/configuracion/ventas/pedidos-programados');
  });

  it('si el servidor falla, el cambio sigue en pantalla', async () => {
    await open({}, '?grupo=carrito-pago');
    ecommerce.updateRules.and.returnValue(throwError(() => new Error('sin conexión')));
    toggle('soporte-pago').click();
    await settle();
    button('Guardar cambios')!.click();
    await settle();
    expect(toast.error).toHaveBeenCalled();
    expect(toggle('soporte-pago').getAttribute('aria-pressed')).toBe('true');
    expect(button('Guardar cambios')!.disabled).toBeFalse();
  });

  it('un menú que se refresca no pisa lo que se está cambiando', async () => {
    await open({}, '?grupo=carrito-pago');
    toggle('soporte-pago').click();
    sections.set([{ ...SECTION, groups: [...TABS] }]);
    await settle();
    expect(ecommerce.getSettings).toHaveBeenCalledTimes(1);
    expect(toggle('soporte-pago').getAttribute('aria-pressed')).toBe('true');
  });

  it('sin acceso a Tienda en línea no pide sus datos', async () => {
    await open({}, '', undefined, TABS.filter((group) => group.id === 'adiciones'));
    expect(ecommerce.getSettings).not.toHaveBeenCalled();
    expect(toggle('adiciones-linea')).toBeTruthy();
  });

  it('un error al cargar deja reintentar', async () => {
    await open({}, '', undefined, []);
    ecommerce.getSettings.and.returnValue(throwError(() => new Error('caído')));
    sections.set([{ ...SECTION, groups: TABS }]);
    await settle();
    expect(row('tienda-publicada')).toBeUndefined();

    ecommerce.getSettings.and.returnValue(of({ exists: true, config: { general: { store_available: false } } }));
    button('Reintentar')!.click();
    await settle();
    expect(toggle('tienda-publicada').getAttribute('aria-pressed')).toBe('false');
    expect(row('mensaje-cierre')).toBeDefined();
  });

  it('el buscador abre la fila del ajuste', async () => {
    await open({}, '?ajuste=filtros-rapidos');
    expect(row('filtros-rapidos')!.querySelector('[data-highlighted]')).not.toBeNull();
  });
});
