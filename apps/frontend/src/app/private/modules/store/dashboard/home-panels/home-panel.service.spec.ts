import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { industryAllowsKey } from '../../../../../shared/constants/module-industries';
import {
  HomePanelService,
  normalizeHomePanelSettings,
} from './home-panel.service';
import { HOME_PANEL_REGISTRY } from './home-panel.registry';
import { SchedulingAgendaPageComponent } from '../../scheduling/pages/scheduling-agenda-page/scheduling-agenda-page.component';
import { DashboardAccessExtension } from '../../../../../core/services/dashboard-access-extension.service';

/**
 * QUI-967 — resolution of the store "Panel Principal": store eligibility by
 * industry/module/plan, saved config or "Resumen", user permissions and the
 * fallback that never leaves a blank screen.
 */
describe('HomePanelService (QUI-967)', () => {
  const settings = signal<any>(null);
  const industries = signal<string[]>(['retail']);
  let owner = false;
  let permissions: string[] = [];
  let userHidden: string[] = [];

  const ids = (service: HomePanelService) =>
    service.visibleTabs().map((panel) => panel.id);

  function setup(): HomePanelService {
    const auth = {
      storeSettings: settings,
      storeIndustries: industries,
      isOwner: () => owner,
      isAdmin: () => false,
      hasAnyRole: () => false,
      hasAnyPermission: (wanted: string[]) =>
        wanted.some((p) => permissions.includes(p)),
    };
    const menuFilter = {
      // Mirrors canSeeKey: user panel_ui ∧ industry (store already tested by
      // the store eligibility layer; QUI-1092: no plan layer).
      canSeeKey: (key: string) => ({
        allowed:
          !userHidden.includes(key) &&
          industryAllowsKey(key, industries()),
        layer: null,
        industries: industries(),
      }),
    };
    TestBed.configureTestingModule({
      providers: [
        HomePanelService,
        { provide: AuthFacade, useValue: auth },
        { provide: MenuFilterService, useValue: menuFilter },
      ],
    });
    return TestBed.inject(HomePanelService);
  }

  beforeEach(() => {
    TestBed.resetTestingModule();
    settings.set({});
    industries.set(['retail']);
    owner = true;
    permissions = [];
    userHidden = [];
  });

  it('a store without home_panel keeps the current "Resumen"', () => {
    industries.set(['hospitality']);
    const service = setup();
    expect(ids(service)).toEqual(['summary']);
  });

  it('a retail store is not offered "Ocupación"; a hotel is', () => {
    const service = setup();
    expect(service.eligiblePanels().map((p) => p.id)).not.toContain('occupancy');
    industries.set(['hospitality']);
    expect(service.eligiblePanels().map((p) => p.id)).toContain('occupancy');
  });

  it('the suggestion follows the industry when eligible', () => {
    const service = setup();
    expect(service.suggestedPanel()).toBe('summary');
    industries.set(['service']);
    expect(service.suggestedPanel()).toBe('scheduling_agenda');
    industries.set(['hospitality']);
    expect(service.suggestedSettings()).toEqual({
      default_panel: 'occupancy',
      enabled_panels: ['occupancy', 'summary'],
    });
  });

  it('a restaurant is suggested the unified Agenda, with or without scheduled orders', () => {
    industries.set(['restaurant']);
    const service = setup();
    expect(service.suggestedPanel()).toBe('scheduling_agenda');
    settings.set({ scheduled_orders: { enabled: true } });
    expect(service.suggestedPanel()).toBe('scheduling_agenda');
  });

  it('offers the unified Agenda and never the old agenda ids', () => {
    industries.set(['service', 'restaurant']);
    settings.set({ scheduled_orders: { enabled: true } });
    const service = setup();
    const offered = service.eligiblePanels().map((p) => p.id);
    expect(offered).toContain('scheduling_agenda');
    expect(offered).not.toContain('reservations_agenda');
    expect(offered).not.toContain('scheduled_orders_agenda');
  });

  it('a store saved on the old agenda ids opens the unified Agenda once', () => {
    industries.set(['service']);
    settings.set({
      home_panel: {
        default_panel: 'reservations_agenda',
        enabled_panels: ['reservations_agenda', 'scheduled_orders_agenda', 'summary'],
      },
    });
    const service = setup();
    expect(ids(service)).toEqual(['scheduling_agenda', 'summary']);
  });

  it('a user who only manages tasks sees the Agenda tab', () => {
    owner = false;
    permissions = ['store:crm_tasks:manage'];
    settings.set({
      home_panel: {
        default_panel: 'scheduling_agenda',
        enabled_panels: ['scheduling_agenda'],
      },
    });
    const service = setup();
    expect(ids(service)).toEqual(['scheduling_agenda']);

    permissions = [];
    settings.set({ ...settings() });
    expect(ids(service)).toEqual([]);
  });

  it('a hotel configured on the rack opens there, Resumen as second tab', () => {
    industries.set(['hospitality']);
    settings.set({
      home_panel: {
        default_panel: 'occupancy',
        enabled_panels: ['summary', 'occupancy'],
      },
    });
    const service = setup();
    expect(ids(service)).toEqual(['occupancy', 'summary']);
  });

  it('every user of the store enters the saved CRM pipeline', () => {
    settings.set({
      home_panel: {
        default_panel: 'crm_pipeline',
        enabled_panels: ['crm_pipeline', 'summary'],
      },
    });
    const service = setup();
    expect(ids(service)[0]).toBe('crm_pipeline');
  });

  it('a cashier without CRM permission sees the next enabled panel', () => {
    owner = false;
    permissions = ['store:scheduled_orders:read'];
    industries.set(['restaurant']);
    settings.set({
      scheduled_orders: { enabled: true },
      home_panel: {
        default_panel: 'crm_pipeline',
        enabled_panels: ['crm_pipeline', 'scheduled_orders_agenda'],
      },
    });
    const service = setup();
    expect(ids(service)).toEqual(['scheduling_agenda']);
  });

  it('falls back to the Resumen, then to empty (guard rule)', () => {
    owner = false;
    permissions = ['store:dashboard:view'];
    settings.set({
      home_panel: { default_panel: 'crm_pipeline', enabled_panels: ['crm_pipeline'] },
    });
    const service = setup();
    expect(ids(service)).toEqual(['summary']);
    expect(service.canEnterDashboard()).toBeTrue();

    permissions = [];
    settings.set({ ...settings() });
    expect(ids(service)).toEqual([]);
    expect(service.canEnterDashboard()).toBeFalse();
  });

  it('a lost industry or a store panel_ui switch-off drops the panel without error', () => {
    industries.set(['hospitality']);
    settings.set({
      home_panel: {
        default_panel: 'occupancy',
        enabled_panels: ['occupancy', 'crm_pipeline'],
      },
    });
    const service = setup();
    expect(ids(service)).toEqual(['occupancy', 'crm_pipeline']);

    industries.set(['retail']);
    expect(ids(service)).toEqual(['crm_pipeline']);

    settings.set({
      ...settings(),
      panel_ui: { STORE_ADMIN: { customers_pipeline: false } },
    });
    expect(ids(service)).toEqual(['summary']);
  });

  describe('«Mi restaurante» (QUI-1328)', () => {
    const enable = () =>
      settings.set({
        home_panel: {
          default_panel: 'my_restaurant',
          enabled_panels: ['my_restaurant', 'summary'],
        },
      });

    it('is offered only to stores with the Mesas module, never suggested', () => {
      const service = setup();
      const offered = () => service.eligiblePanels().map((p) => p.id);
      expect(offered()).not.toContain('my_restaurant');
      industries.set(['restaurant']);
      expect(offered()).toContain('my_restaurant');
      expect(service.suggestedSettings().enabled_panels).not.toContain('my_restaurant');
      expect(ids(service)).toEqual(['summary']);
      settings.set({ panel_ui: { STORE_ADMIN: { restaurant_ops_tables: false } } });
      expect(offered()).not.toContain('my_restaurant');
    });

    it('shows each user only the halves they may use', () => {
      industries.set(['restaurant']);
      enable();
      const service = setup();
      expect(service.visibleSectionIds('my_restaurant')).toEqual(['tables', 'orders']);

      owner = false;
      for (const [granted, halves] of [
        [['store:tables:read', 'store:orders:read'], ['tables', 'orders']],
        [['store:tables:read'], ['tables']],
        [['store:orders:read'], ['orders']],
      ]) {
        permissions = granted;
        settings.set({ ...settings() });
        expect(service.visibleSectionIds('my_restaurant')).toEqual(halves);
        expect(ids(service)).toEqual(['my_restaurant']);
      }

      permissions = ['store:dashboard:view'];
      settings.set({ ...settings() });
      expect(ids(service)).toEqual(['summary']);
    });

    it('a user without the Mesas module keeps the orders half', () => {
      industries.set(['restaurant']);
      userHidden = ['restaurant_ops_tables'];
      enable();
      const service = setup();
      expect(ids(service)).toEqual(['my_restaurant', 'summary']);
      expect(service.visibleSectionIds('my_restaurant')).toEqual(['orders']);
    });
  });

  it('registers its entry rule for the sidebar and the guards', () => {
    owner = false;
    permissions = ['store:crm_pipeline:read'];
    settings.set({
      home_panel: { default_panel: 'crm_pipeline', enabled_panels: ['crm_pipeline'] },
    });
    setup();
    const access = TestBed.inject(DashboardAccessExtension);
    expect(access.canEnter()).toBeTrue();
    permissions = [];
    settings.set({ ...settings() });
    expect(access.canEnter()).toBeFalse();
  });

  it('every registry entry declares a lazy component and its catalog id', () => {
    for (const [id, panel] of Object.entries(HOME_PANEL_REGISTRY)) {
      expect(panel.id).toBe(id as any);
      expect(typeof panel.loadComponent).toBe('function');
      // «Mi restaurante» une dos módulos: cada mitad enlaza al suyo.
      expect(panel.id === 'summary' || !!panel.route || !!panel.sections).toBeTrue();
    }
  });

  it('the Agenda and the old agenda ids all load the unified agenda page', async () => {
    const agenda = HOME_PANEL_REGISTRY.scheduling_agenda;
    expect(agenda.title).toBe('Agenda');
    expect(agenda.route).toBe('/admin/orders/agenda');
    expect(agenda.moduleKeys).toEqual([]);
    expect([...agenda.permissions]).toEqual([
      'store:reservations:read',
      'store:scheduled_orders:read',
      'store:crm_tasks:manage',
    ]);
    for (const id of [
      'scheduling_agenda',
      'reservations_agenda',
      'scheduled_orders_agenda',
    ] as const) {
      expect(await HOME_PANEL_REGISTRY[id].loadComponent()).toBe(
        SchedulingAgendaPageComponent,
      );
    }
  });
});

describe('normalizeHomePanelSettings (QUI-967)', () => {
  it('drops unknown ids and keeps default first among the enabled', () => {
    expect(
      normalizeHomePanelSettings({
        default_panel: 'occupancy',
        enabled_panels: ['summary', 'widgets' as any, 'summary'],
      }),
    ).toEqual({ default_panel: 'occupancy', enabled_panels: ['occupancy', 'summary'] });
  });

  it('maps the old agenda ids to the unified Agenda, without duplicates', () => {
    expect(
      normalizeHomePanelSettings({
        default_panel: 'summary',
        enabled_panels: [
          'summary',
          'reservations_agenda',
          'scheduled_orders_agenda',
          'scheduling_agenda',
        ],
      }),
    ).toEqual({
      default_panel: 'summary',
      enabled_panels: ['summary', 'scheduling_agenda'],
    });
  });

  it('normalizes the default too and puts it first when it was not enabled', () => {
    expect(
      normalizeHomePanelSettings({
        default_panel: 'reservations_agenda',
        enabled_panels: ['reservations_agenda', 'summary'],
      }),
    ).toEqual({
      default_panel: 'scheduling_agenda',
      enabled_panels: ['scheduling_agenda', 'summary'],
    });
    expect(
      normalizeHomePanelSettings({
        default_panel: 'scheduled_orders_agenda',
        enabled_panels: ['summary', 'crm_pipeline'],
      }),
    ).toEqual({
      default_panel: 'scheduling_agenda',
      enabled_panels: ['scheduling_agenda', 'summary', 'crm_pipeline'],
    });
  });

  it('missing or empty → Resumen', () => {
    expect(normalizeHomePanelSettings(undefined)).toEqual({
      default_panel: 'summary',
      enabled_panels: ['summary'],
    });
    expect(
      normalizeHomePanelSettings({ default_panel: 'nope' as any, enabled_panels: [] }),
    ).toEqual({ default_panel: 'summary', enabled_panels: ['summary'] });
  });
});
