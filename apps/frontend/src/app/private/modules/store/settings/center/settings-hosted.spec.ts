import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  type ActivatedRouteSnapshot,
  Router,
  type RouterStateSnapshot,
  convertToParamMap,
  provideRouter,
} from '@angular/router';

import { BreadcrumbService } from '../../../../../core/services/breadcrumb.service';
import { SETTINGS_ENTRIES, SETTINGS_SECTIONS } from './settings-catalog';
import { SettingsCenterService } from './settings-center.service';
import { SETTINGS_HOSTED_ROUTES } from './settings-hosted.routes';
import { settingLink, settingsTabOf, settingsTabRoute, settingsTabs } from './settings-link';
import { settingsTabGuard } from './settings-tab.guard';

describe('Ajustes que se editan en Configuración', () => {
  const allTabs = SETTINGS_SECTIONS.flatMap((section) => settingsTabs(section.groups));

  it('cada pestaña con página tiene su ruta, y ninguna ruta sobra', () => {
    const pages = SETTINGS_HOSTED_ROUTES.map((route) => route.path).filter((path) => path && path !== '**');
    const hosted = allTabs.filter((tab) => tab.hosted).map((tab) => tab.id);
    expect([...pages].sort()).toEqual([...hosted].sort());
  });

  it('los grupos de una pestaña tienen todos página o ninguno', () => {
    for (const tab of allTabs) {
      expect(new Set(tab.groups.map((group) => group.hosted === true)).size).withContext(tab.id).toBe(1);
    }
  });

  it('el buscador abre la página del ajuste, o la pantalla de su módulo', () => {
    const link = (id: string) => settingLink(SETTINGS_ENTRIES.find((entry) => entry.id === id)!);
    expect(link('modo-cocina')).toEqual({
      route: '/admin/configuracion/industria/restaurante',
      queryParams: { ajuste: 'modo-cocina' },
    });
    expect(link('numeraciones').route).toBe('/admin/invoicing/resolutions');
  });

  it('la cabecera dice «Configuración» en cada página, no «Panel Principal»', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
      ],
    });
    const crumbs = TestBed.inject(BreadcrumbService);
    const router = TestBed.inject(Router);
    for (const { sectionId, group } of SETTINGS_ENTRIES.filter((entry) => entry.group.hosted)) {
      const url = settingsTabRoute(sectionId, settingsTabOf(group).id);
      // From a page without a title, so a missing one is not hidden by the previous.
      await router.navigateByUrl('/sin-titulo');
      await router.navigateByUrl(url);
      expect(crumbs.breadcrumb().title).withContext(url).toBe('Configuración');
    }
  });

  describe('settingsTabGuard', () => {
    const run = async (section: string, page = '', query: Record<string, string> = {}) => {
      const route = {
        parent: { paramMap: convertToParamMap({ section }) },
        routeConfig: { path: page },
        queryParamMap: convertToParamMap(query),
      } as unknown as ActivatedRouteSnapshot;
      const result = await TestBed.runInInjectionContext(() =>
        settingsTabGuard(route, {} as RouterStateSnapshot),
      );
      return typeof result === 'boolean' ? result : TestBed.inject(Router).serializeUrl(result as never);
    };

    beforeEach(() => {
      const sections = SETTINGS_SECTIONS.map((section) => ({
        ...section,
        groups: section.groups.filter((group) => group.industry !== 'gym'),
      }));
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          provideRouter([]),
          { provide: SettingsCenterService, useValue: { loadAccess: async () => ({ sections, entries: [] }) } },
        ],
      });
    });

    it('sin página abre la primera, o la del ajuste pedido', async () => {
      expect(await run('industria')).toBe('/admin/configuracion/industria/restaurante');
      expect(await run('industria', '', { ajuste: 'reagendar' })).toBe(
        '/admin/configuracion/industria/reservas?ajuste=reagendar',
      );
    });

    it('una página de otra sección vuelve a la sección', async () => {
      expect(await run('industria', 'restaurante')).toBeTrue();
      expect(await run('equipo', 'restaurante')).toBe('/admin/configuracion/equipo');
    });
  });
});
