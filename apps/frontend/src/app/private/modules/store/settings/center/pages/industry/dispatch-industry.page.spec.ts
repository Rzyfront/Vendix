import { provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import type { ApiResponse, StoreSettings } from '../../../../../../../core/models/store-settings.interface';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { PrintGatewayClientService } from '../../../../../../../shared/services/print/print-gateway-client.service';
import { DispatchCouriersService } from '../../../../dispatch-notes/services/dispatch-couriers.service';
import { StoreSettingsService } from '../../../general/services/store-settings.service';
import { DispatchSettingsForm } from '../../../general/components/dispatch-settings-form/dispatch-settings-form.component';
import { SETTINGS_SECTIONS } from '../../settings-catalog';
import { SettingsCenterService } from '../../settings-center.service';
import { SettingsDraftService } from '../../settings-draft.service';
import { DispatchIndustryPage } from './dispatch-industry.page';

describe('Industria › Despachos — despacho rápido', () => {
  let api: jasmine.SpyObj<StoreSettingsService>;
  let fixture: ComponentFixture<DispatchIndustryPage>;
  let format: { is_active: boolean; definition: { paper: { auto_print?: boolean } } };

  async function open(stored: object = {}, restaurant = true): Promise<void> {
    const answer = () => ({ success: true, data: stored }) as unknown as ApiResponse<StoreSettings>;
    api = jasmine.createSpyObj<StoreSettingsService>('StoreSettingsService', ['getSettings', 'saveSettingsNow']);
    api.getSettings.and.callFake(() => of(answer()));
    api.saveSettingsNow.and.callFake(() => of(answer()));
    const sections = SETTINGS_SECTIONS.filter((section) => section.id === 'industria').map((section) => ({
      ...section,
      groups: section.groups.filter((group) => restaurant || group.industry !== 'restaurant'),
    }));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { currencyDecimals: () => 2, currencyFormatStyle: () => 'comma_dot', currencySymbol: () => '$', format: String },
        },
        provideRouter([]),
        { provide: StoreSettingsService, useValue: api },
        { provide: SettingsCenterService, useValue: { sections: signal(sections) } },
        { provide: AuthFacade, useValue: { hasPermission: () => true } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        { provide: PrintGatewayClientService, useValue: { getFormatDetail: () => of(format) } },
        {
          provide: DispatchCouriersService,
          useValue: {
            list: () =>
              of([{ id: 1, name: 'Juan', uses_count: 3, last_used_at: null, similar_to: null }]),
          },
        },
      ],
    });
    fixture = TestBed.createComponent(DispatchIndustryPage);
    await fixture.whenStable();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const options = (group: string) => [
    ...root().querySelectorAll<HTMLElement>(
      `[aria-label="${group}"] button, [aria-label="${group}"] [role="radio"]`,
    ),
  ];
  const labels = (group: string) => options(group).map((o) => o.textContent!.trim());
  const picked = (group: string) =>
    options(group)
      .filter((o) => o.getAttribute('aria-checked') === 'true' || o.getAttribute('aria-pressed') === 'true')
      .map((o) => o.textContent!.trim());
  const choose = async (group: string, label: string) => {
    options(group).find((o) => o.textContent!.trim() === label)!.click();
    await fixture.whenStable();
  };
  const METHOD = 'Método predeterminado';
  const TICKET = 'Imprimir tiquete de despacho';
  const DISHES = 'Entregar los platos al despachar';

  beforeEach(() => {
    format = { is_active: true, definition: { paper: { auto_print: false } } };
  });

  it('muestra lo vigente sin elección y guarda solo lo que se toca', async () => {
    await open({ restaurant: { kitchen_mode: 'physical' } });
    expect(labels(METHOD)).toEqual([
      'Preguntar siempre', 'Entrega completa', 'Remisión con ruta', 'Enviar a despacho',
    ]);
    expect(picked(METHOD)).toEqual(['Preguntar siempre']);
    expect(labels(TICKET)).toEqual(['Nunca', 'Al vender', 'Al despachar', 'Ambos']);
    // Cocina física: al despachar viene encendido; al vender manda el formato (apagado).
    expect(picked(TICKET)).toEqual(['Al despachar']);
    expect(root().textContent).toContain('1 nombre guardado');

    await choose(TICKET, 'Ambos');
    expect(picked(TICKET)).toEqual(['Ambos']);
    expect(await TestBed.inject(SettingsDraftService).save()).toBeTrue();
    const saved = api.saveSettingsNow.calls.mostRecent().args[0] as unknown as {
      dispatch: Record<string, unknown>;
    };
    expect(saved.dispatch['ticket_print']).toBe('both');
    expect('deliver_dishes_on_dispatch' in saved.dispatch).toBeFalse();
    expect('default_method' in saved.dispatch).toBeFalse();
  });

  it('el método que se apagó deja de ofrecerse y vuelve a preguntar', async () => {
    await open({ dispatch: { default_method: 'direct', enable_dispatch_direct_delivery: false } });
    expect(labels(METHOD)).not.toContain('Entrega completa');
    expect(picked(METHOD)).toEqual(['Preguntar siempre']);
  });

  it('apagar el método predeterminado lo olvida: encenderlo después no lo revive', async () => {
    await open({ dispatch: { default_method: 'direct' } });
    const form = fixture.debugElement.query(By.directive(DispatchSettingsForm))
      .componentInstance as DispatchSettingsForm;
    form.settingsChange.emit({ ...form.settings(), enable_dispatch_to_pool: false });
    await fixture.whenStable();
    expect(picked(METHOD)).toEqual(['Entrega completa']);
    form.settingsChange.emit({ ...form.settings(), enable_dispatch_direct_delivery: false });
    await fixture.whenStable();
    form.settingsChange.emit({ ...form.settings(), enable_dispatch_direct_delivery: true });
    await fixture.whenStable();
    expect(picked(METHOD)).toEqual(['Preguntar siempre']);
    expect(await TestBed.inject(SettingsDraftService).save()).toBeTrue();
    const saved = api.saveSettingsNow.calls.mostRecent().args[0] as unknown as {
      dispatch: Record<string, unknown>;
    };
    expect(saved.dispatch['default_method']).toBe('ask');
  });

  const savedDispatch = async () => {
    expect(await TestBed.inject(SettingsDraftService).save()).toBeTrue();
    return (api.saveSettingsNow.calls.mostRecent().args[0] as unknown as { dispatch: Record<string, unknown> }).dispatch;
  };
  const dishes = () =>
    fixture.debugElement
      .queryAll(By.directive(ToggleComponent))
      .find((toggle) => toggle.componentInstance.ariaLabel() === DISHES)!.componentInstance as ToggleComponent;
  const setDishes = async (value: boolean) => {
    dishes().changed.emit(value);
    await fixture.whenStable();
  };

  it('apagar y volver a encender los platos sin elección previa no guarda ninguna', async () => {
    await open({ restaurant: { kitchen_mode: 'physical' } });
    await setDishes(false);
    await setDishes(true);
    expect(TestBed.inject(SettingsDraftService).dirty()).toBeFalse();
  });

  it('si el apagado ya se guardó, volver a encender lo deja sin elegir (null)', async () => {
    await open({ restaurant: { kitchen_mode: 'physical' } });
    await setDishes(false);
    api.saveSettingsNow.and.callFake(
      () =>
        of({
          success: true,
          data: { restaurant: { kitchen_mode: 'physical' }, dispatch: { deliver_dishes_on_dispatch: false } },
        }) as never,
    );
    api.getSettings.and.callFake(
      () =>
        of({
          success: true,
          data: { restaurant: { kitchen_mode: 'physical' }, dispatch: { deliver_dishes_on_dispatch: false } },
        }) as never,
    );
    expect((await savedDispatch())['deliver_dishes_on_dispatch']).toBeFalse();
    await setDishes(true);
    expect((await savedDispatch())['deliver_dishes_on_dispatch']).toBeNull();
  });

  it('con elección guardada, encender la deja explícita', async () => {
    await open({ restaurant: { kitchen_mode: 'physical' }, dispatch: { deliver_dishes_on_dispatch: false } });
    await setDishes(true);
    expect((await savedDispatch())['deliver_dishes_on_dispatch']).toBeTrue();
  });

  it('volver a la opción inicial del tiquete sin elección previa no guarda ninguna', async () => {
    format = { is_active: true, definition: { paper: { auto_print: true } } };
    await open({ restaurant: { kitchen_mode: 'physical' } });
    expect(picked(TICKET)).toEqual(['Ambos']);
    await choose(TICKET, 'Nunca');
    await choose(TICKET, 'Ambos');
    expect(picked(TICKET)).toEqual(['Ambos']);
    expect(TestBed.inject(SettingsDraftService).dirty()).toBeFalse();
  });

  it('con elección de tiquete guardada, volver a ella la conserva', async () => {
    format = { is_active: true, definition: { paper: { auto_print: true } } };
    await open({ restaurant: { kitchen_mode: 'physical' }, dispatch: { ticket_print: 'both' } });
    await choose(TICKET, 'Nunca');
    await choose(TICKET, 'Ambos');
    expect(TestBed.inject(SettingsDraftService).dirty()).toBeFalse();
    await choose(TICKET, 'Nunca');
    expect((await savedDispatch())['ticket_print']).toBe('never');
  });

  it('los platos solo salen en restaurantes', async () => {
    await open({}, false);
    expect(root().textContent).not.toContain(DISHES);
    expect(root().textContent).toContain(TICKET);
  });

  it('avisa si el formato del tiquete está apagado', async () => {
    format = { is_active: false, definition: { paper: {} } };
    await open({ dispatch: { ticket_print: 'both' } });
    expect(root().textContent).toContain('El formato del tiquete está apagado');
  });

  it('«Gestionar» abre la misma ventana de domiciliarios', async () => {
    await open();
    [...root().querySelectorAll('button')]
      .find((b) => b.textContent?.trim() === 'Gestionar')!
      .click();
    await fixture.whenStable();
    expect(root().querySelectorAll('[data-testid="courier-row"]').length).toBe(1);
  });
});
