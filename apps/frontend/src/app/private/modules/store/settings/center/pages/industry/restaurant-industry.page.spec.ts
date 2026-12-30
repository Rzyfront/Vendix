import { provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';

import type { ApiResponse, KitchenMode, StoreSettings } from '../../../../../../../core/models/store-settings.interface';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { KitchenPrintLiveService } from '../../../../../../../shared/services/kitchen-print/kitchen-print-live.service';
import { KdsStationsService } from '../../../../restaurant-ops/kds/services/kds-stations.service';
import { StoreSettingsService } from '../../../general/services/store-settings.service';
import { SETTINGS_SECTIONS } from '../../settings-catalog';
import { SettingsCenterService } from '../../settings-center.service';
import { SettingsDraftService } from '../../settings-draft.service';
import { RestaurantIndustryPage } from './restaurant-industry.page';

/** QUI-1518 · Qué incluir en la comanda va en «Cocina»; qué va al KDS, en «Pantallas de cocina». */
describe('Industria › Restaurante', () => {
  const PAPER = 'Incluir en la comanda productos que no se preparan';
  const SCREEN = 'Enviar al KDS productos que no se preparan';
  let api: jasmine.SpyObj<StoreSettingsService>;
  let fixture: ComponentFixture<RestaurantIndustryPage>;

  async function open(
    mode: KitchenMode,
    canUpdate = true,
    extra: Partial<NonNullable<StoreSettings['restaurant']>> = {},
  ): Promise<void> {
    let stored = { restaurant: { kitchen_mode: mode, ...extra } } as StoreSettings;
    const answer = () => ({ success: true, data: stored }) as ApiResponse<StoreSettings>;
    api = jasmine.createSpyObj<StoreSettingsService>('StoreSettingsService', ['getSettings', 'saveSettingsNow']);
    api.getSettings.and.callFake(() => of(answer()));
    api.saveSettingsNow.and.callFake((patch) => {
      stored = { restaurant: { ...stored.restaurant, ...patch.restaurant } } as StoreSettings;
      return of(answer());
    });
    // What the center opens in each mode is checked in `settings-center.service.spec.ts`.
    const closed = { physical: 'pantallas-cocina', virtual: 'comanda-en-papel', hybrid: '' }[mode];
    const sections = SETTINGS_SECTIONS.filter((section) => section.id === 'industria').map((section) => ({
      ...section,
      groups: section.groups.filter((group) => group.industry !== 'hospitality' && group.id !== closed),
    }));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: StoreSettingsService, useValue: api },
        { provide: SettingsCenterService, useValue: { sections: signal(sections) } },
        { provide: AuthFacade, useValue: { hasPermission: () => canUpdate } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: KitchenPrintLiveService, useValue: { fetchStatus: () => Promise.resolve(null) } },
        { provide: KdsStationsService, useValue: { listStations: () => of([]) } },
      ],
    });
    fixture = TestBed.createComponent(RestaurantIndustryPage);
    await fixture.whenStable();
  }

  const card = (label: string): HTMLElement | null =>
    (fixture.nativeElement as HTMLElement).querySelector(`section[aria-label="${label}"]`);
  const text = (): string => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const choose = async (label: string, within: HTMLElement = fixture.nativeElement as HTMLElement): Promise<void> => {
    const option = [...within.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === label,
    );
    option!.click();
    await fixture.whenStable();
  };

  it('en Física está en «Cocina» con sus tres opciones, sin voz ni «Esta pantalla», y se guarda', async () => {
    await open('physical');
    const kitchen = card('Cocina')!.textContent!;
    for (const shown of [PAPER, 'No', 'Los que yo elija', 'Todos los físicos']) expect(kitchen).toContain(shown);
    expect(card('Pantallas de cocina')).toBeNull();
    for (const hidden of [SCREEN, 'Usar voz', 'Esta pantalla']) expect(text()).not.toContain(hidden);

    await choose('Los que yo elija');
    expect(await TestBed.inject(SettingsDraftService).save()).toBeTrue();
    expect(api.saveSettingsNow.calls.mostRecent().args[0]).toEqual({
      restaurant: { paper_delivery_mode: 'selected' },
    } as never);
  });

  it('en Virtual solo está la del KDS, en «Pantallas de cocina», con la voz y «Esta pantalla»', async () => {
    await open('virtual');
    const screens = card('Pantallas de cocina')!.textContent!;
    for (const shown of [SCREEN, 'Usar voz en el KDS de esta tienda', 'Esta pantalla']) expect(screens).toContain(shown);
    expect(card('Cocina')!.textContent).not.toContain('no se preparan');
    expect(text()).not.toContain(PAPER);
  });

  it('en Híbrida están las dos, y elegir una no cambia la otra', async () => {
    await open('hybrid');
    expect(card('Cocina')!.textContent).toContain(PAPER);
    expect(card('Cocina')!.textContent).not.toContain(SCREEN);
    expect(card('Pantallas de cocina')!.textContent).toContain(SCREEN);
    expect(card('Pantallas de cocina')!.textContent).not.toContain(PAPER);

    await choose('Todos los físicos', card('Cocina')!);
    expect(await TestBed.inject(SettingsDraftService).save()).toBeTrue();
    expect(api.saveSettingsNow.calls.mostRecent().args[0]).toEqual({
      restaurant: { paper_delivery_mode: 'all' },
    } as never);

    await choose('Los que yo elija', card('Pantallas de cocina')!);
    expect(await TestBed.inject(SettingsDraftService).save()).toBeTrue();
    expect(api.saveSettingsNow.calls.mostRecent().args[0]).toEqual({
      restaurant: { kds_delivery_mode: 'selected' },
    } as never);
  });

  it('en Híbrida avisa que con «Al preparar» una comanda sin platos no sale sola', async () => {
    const LOOSE = 'si su comanda no lleva platos no sale sola';
    await open('hybrid', true, { hybrid_printing: { print_trigger: 'on_preparation' } });
    expect(text()).not.toContain(LOOSE);
    await choose('Todos los físicos', card('Cocina')!);
    expect(card('Cocina')!.textContent).toContain(LOOSE);
    await choose('Al enviar', card('Cocina')!);
    expect(text()).not.toContain(LOOSE);
  });

  it('al pasar a Física sin guardar aún, la opción sale una sola vez, en «Cocina»', async () => {
    await open('virtual');
    await choose('Físico');
    expect(card('Cocina')!.textContent).toContain(PAPER);
    expect(card('Pantallas de cocina')!.textContent).not.toContain('no se preparan');
  });

  it('quien no puede cambiar los ajustes no la ve', async () => {
    await open('physical', false);
    expect(text()).not.toContain('no se preparan');
  });
});
