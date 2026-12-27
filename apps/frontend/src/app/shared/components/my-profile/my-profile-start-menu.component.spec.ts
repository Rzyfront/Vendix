import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of } from 'rxjs';

import { MenuCompactService } from '../../../core/services/menu-compact.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { StartMenuService } from '../../../core/services/start-menu.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import type { StartMenuPreference } from '../../../core/utils/start-menu.util';
import { DialogService } from '../dialog/dialog.service';
import { SelectorComponent } from '../selector/selector.component';
import type { MenuItem } from '../sidebar/sidebar.component';
import { MyProfileStartMenuComponent } from './my-profile-start-menu.component';

describe('«Inicio y menú» de Mi perfil (QUI-1395)', () => {
  const menu: MenuItem[] = [
    { label: 'Punto de Venta', icon: 'store', route: '/admin/pos' },
    { label: 'Restaurante', icon: 'store', children: [{ label: 'Mesas', icon: 'store', route: '/admin/restaurant-ops/tables' }] },
    { label: 'Impresoras', icon: 'store', route: '/admin/printers', permissionOnly: true },
  ];
  let fixture: ComponentFixture<MyProfileStartMenuComponent>;
  let preference: ReturnType<typeof signal<StartMenuPreference>>;
  let compact: ReturnType<typeof signal<boolean>>;
  let save: jasmine.Spy;
  let choose: jasmine.Spy;
  let confirm: jasmine.Spy;

  async function render(saved: Partial<StartMenuPreference> = {}, appType = 'STORE_ADMIN'): Promise<HTMLElement> {
    preference = signal<StartMenuPreference>({ home: null, favorites: [], ...saved });
    compact = signal(false);
    save = jasmine
      .createSpy('save')
      .and.callFake((change: Partial<StartMenuPreference>) => preference.update((p) => ({ ...p, ...change })));
    choose = jasmine.createSpy('choose').and.callFake((value: boolean) => compact.set(value));
    confirm = jasmine.createSpy('confirm').and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [MyProfileStartMenuComponent],
      providers: [
        { provide: StartMenuService, useValue: { preference, save } },
        { provide: MenuCompactService, useValue: { compact, choose } },
        { provide: MenuFilterService, useValue: { currentMenuTree: () => menu, filteredTree$: () => of(menu) } },
        { provide: AuthFacade, useValue: { userSettings: signal({ app_type: appType }) } },
        { provide: DialogService, useValue: { confirm } },
      ],
    });
    fixture = TestBed.createComponent(MyProfileStartMenuComponent);
    await stable();
    return fixture.nativeElement;
  }

  const stable = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const selector = (block: string): SelectorComponent =>
    fixture.debugElement.query(By.css(`[data-testid="${block}"] app-selector`)).componentInstance;
  const labels = (block: string) => selector(block).options().map((option) => option.label);
  const resetButton = (host: HTMLElement) =>
    host.querySelector<HTMLButtonElement>('[data-testid="start-menu-reset"] button')!;

  it('de fábrica: la de siempre, sin favoritos, amplio y nada que restablecer', async () => {
    const host = await render();
    expect(selector('start-menu-home').selectedLabel()).toBe('La de siempre');
    expect(host.querySelectorAll('[data-testid="start-menu-favorites"] li').length).toBe(0);
    expect(host.querySelector('[data-testid="start-menu-compact"] [aria-pressed="true"]')?.textContent).toContain('Amplio');
    expect(resetButton(host).disabled).toBeTrue();
  });

  it('solo ofrece pantallas de su menú; Impresoras no sirve de inicio', async () => {
    await render();
    expect(labels('start-menu-home')).toEqual(['La de siempre', 'Punto de Venta', 'Mesas']);
    expect(labels('start-menu-favorites')).toEqual(['Punto de Venta', 'Mesas', 'Impresoras']);
  });

  it('elige la pantalla de inicio y vuelve a la de siempre', async () => {
    await render();
    const home = selector('start-menu-home');
    home.selectOption(home.options()[2]);
    expect(save).toHaveBeenCalledWith({ home: '/admin/restaurant-ops/tables' });
    await stable();
    home.selectOption(home.options()[0]);
    expect(save).toHaveBeenCalledWith({ home: null });
  });

  it('una pantalla de inicio que ya no puede ver se muestra como la de siempre', async () => {
    await render({ home: '/admin/payroll' });
    expect(selector('start-menu-home').selectedLabel()).toBe('La de siempre');
  });

  it('agrega y quita favoritos, y el selector queda listo para otro', async () => {
    const host = await render({ favorites: ['/admin/payroll'] });
    const picker = selector('start-menu-favorites');
    picker.selectOption(picker.options()[1]);
    // El que hoy no puede ver se conserva, pero no se muestra.
    expect(save).toHaveBeenCalledWith({ favorites: ['/admin/payroll', '/admin/restaurant-ops/tables'] });
    await stable();
    expect(picker.selectedValue()).toBeNull();
    expect(labels('start-menu-favorites')).toEqual(['Punto de Venta', 'Impresoras']);
    expect(host.querySelectorAll('[data-testid="start-menu-favorites"] li').length).toBe(1);

    host.querySelector<HTMLButtonElement>('[aria-label="Quitar Mesas de favoritos"]')!.click();
    expect(save).toHaveBeenCalledWith({ favorites: ['/admin/payroll'] });
  });

  it('compacto se elige en este equipo', async () => {
    const host = await render();
    const buttons = host.querySelectorAll<HTMLButtonElement>('[data-testid="start-menu-compact"] button');
    buttons[1].click();
    await stable();
    expect(choose).toHaveBeenCalledWith(true);
    expect(buttons[1].getAttribute('aria-pressed')).toBe('true');
    expect(save).not.toHaveBeenCalled();
  });

  it('volver a fábrica restablece las tres cosas, solo si confirma', async () => {
    const host = await render({ home: '/admin/pos', favorites: ['/admin/pos'] });
    confirm.and.resolveTo(false);
    resetButton(host).click();
    await stable();
    expect(save).not.toHaveBeenCalled();

    confirm.and.resolveTo(true);
    resetButton(host).click();
    await stable();
    expect(save).toHaveBeenCalledWith({ home: null, favorites: [] });
    expect(choose).toHaveBeenCalledWith(false);
  });

  it('fuera de la tienda solo va el menú', async () => {
    const host = await render({ home: '/admin/pos' }, 'ORG_ADMIN');
    expect(host.querySelector('app-selector')).toBeNull();
    expect(host.querySelector('[data-testid="start-menu-compact"]')).not.toBeNull();
    expect(resetButton(host).disabled).toBeTrue();
  });
});
