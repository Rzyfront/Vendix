import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { MenuItem, SidebarComponent } from '../../../shared/components/sidebar/sidebar.component';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { SETTINGS_SECTIONS_MENU_ENABLED, applySettingsSectionsMenu } from './settings-menu.util';
import { STORE_ADMIN_MENU_ITEMS } from './store-admin-menu-items';

const tree = (): MenuItem[] => [...STORE_ADMIN_MENU_ITEMS];
const settingsOf = (items: MenuItem[]): MenuItem => items.find((item) => item.label === 'Configuración')!;

describe('Menú lateral · Configuración como modal de secciones (QUI-1228)', () => {
  it('sigue apagado: el menú es exactamente el de hoy', () => {
    const items = tree();
    expect(SETTINGS_SECTIONS_MENU_ENABLED).toBeFalse();
    expect(applySettingsSectionsMenu(items, SETTINGS_SECTIONS_MENU_ENABLED)).toBe(items);
  });

  it('encendido solo cambia Configuración, que conserva sus opciones y no gana ruta propia', () => {
    const before = tree();
    const after = applySettingsSectionsMenu(before, true);
    after.forEach((item, index) => {
      if (item.label !== 'Configuración') expect(item).toBe(before[index]);
    });
    expect(settingsOf(after).children).toBe(settingsOf(before).children);
    expect(settingsOf(after).route).toBeUndefined();
  });

  describe('en el sidebar', () => {
    const render = async (enabled: boolean) => {
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          provideRouter([{ path: '**', children: [] }]),
          { provide: ToastService, useValue: {} },
          { provide: MenuFilterService, useValue: {} },
        ],
      });
      const fixture = TestBed.createComponent(SidebarComponent);
      fixture.componentRef.setInput('menuItems', applySettingsSectionsMenu(tree(), enabled));
      const mobile = signal(false);
      (fixture.componentInstance as { isMobile: unknown }).isMobile = mobile;
      await fixture.whenStable();
      const requested = jasmine.createSpy('sectionsRequested');
      fixture.componentInstance.sectionsRequested.subscribe(requested);
      const entry = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button.menu-item'),
      ).find((el) => el.textContent?.includes('Configuración'))!;
      return { fixture, mobile, requested, entry };
    };

    it('apagado, se despliega como siempre', async () => {
      const { entry, requested } = await render(false);
      expect(entry.nextElementSibling?.classList).toContain('submenu');
      entry.click();
      expect(requested).not.toHaveBeenCalled();
    });

    it('encendido, pide abrir el modal sin navegar ni desplegar', async () => {
      const { entry, requested } = await render(true);
      expect(entry.nextElementSibling).toBeNull();
      const url = TestBed.inject(Router).url;
      entry.click();
      expect(requested).toHaveBeenCalledTimes(1);
      expect(TestBed.inject(Router).url).toBe(url);
    });

    it('en celular va a la lista de secciones a pantalla completa', async () => {
      const { fixture, entry, mobile, requested } = await render(true);
      mobile.set(true);
      entry.click();
      await fixture.whenStable();
      expect(requested).not.toHaveBeenCalled();
      expect(TestBed.inject(Router).url).toBe('/admin/configuracion');
    });

    it('queda marcada en sus secciones y en las pantallas de siempre', async () => {
      const { fixture, entry } = await render(true);
      const router = TestBed.inject(Router);
      for (const [url, active] of [
        ['/admin/configuracion/ventas', true],
        ['/admin/settings/roles', true],
        ['/admin/pos', false],
      ] as const) {
        await router.navigateByUrl(url);
        await fixture.whenStable();
        expect(entry.classList.contains('active')).withContext(url).toBe(active);
      }
    });
  });
});
