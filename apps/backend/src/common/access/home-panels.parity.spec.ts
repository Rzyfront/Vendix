import { readFileSync } from 'fs';
import { join } from 'path';
import {
  HOME_PANEL_EDITOR_ROLES,
  HOME_PANEL_IDS,
  LEGACY_HOME_PANEL_ALIASES,
  isHomePanelId,
  isHomePanelSettings,
  suggestHomePanel,
  suggestHomePanelSettings,
} from './home-panels';

// Two byte-identical copies (no executable shared package between runtimes).
const REPO_ROOT = join(__dirname, '../../../../..');

describe('home-panels (QUI-967) — parity and suggestion', () => {
  it('the frontend mirror is byte-identical', () => {
    const canonical = readFileSync(
      join(REPO_ROOT, 'apps/backend/src/common/access/home-panels.ts'),
    );
    const mirror = readFileSync(
      join(REPO_ROOT, 'apps/frontend/src/app/shared/constants/home-panels.ts'),
    );
    expect(mirror.equals(canonical)).toBe(true);
  });

  it('closed catalog', () => {
    expect([...HOME_PANEL_IDS]).toEqual([
      'summary',
      'occupancy',
      'scheduling_agenda',
      'reservations_agenda',
      'scheduled_orders_agenda',
      'production',
      'workflows_board',
      'crm_pipeline',
      'my_restaurant',
    ]);
    expect(isHomePanelId('crm_pipeline')).toBe(true);
    expect(isHomePanelId('widgets')).toBe(false);
    expect(isHomePanelId(undefined)).toBe(false);
  });

  it('old agenda ids stay valid and alias the unified Agenda', () => {
    expect(LEGACY_HOME_PANEL_ALIASES).toEqual({
      reservations_agenda: 'scheduling_agenda',
      scheduled_orders_agenda: 'scheduling_agenda',
    });
    // Saved settings with the old ids keep validating (no data migration).
    for (const id of Object.keys(LEGACY_HOME_PANEL_ALIASES)) {
      expect(isHomePanelId(id)).toBe(true);
    }
    expect(
      isHomePanelSettings({
        default_panel: 'reservations_agenda',
        enabled_panels: ['reservations_agenda', 'summary'],
      }),
    ).toBe(true);
  });

  it.each([
    [['hospitality'], 'occupancy'],
    [['service'], 'scheduling_agenda'],
    [['restaurant'], 'scheduling_agenda'],
    [['administration'], 'workflows_board'],
    [['retail'], 'summary'],
    [['gym'], 'summary'],
    [[], 'summary'],
  ])('suggests by industry %j → %s', (industries, panel) => {
    expect(suggestHomePanel(industries)).toBe(panel);
  });

  it('multi-industry priority: Hotelería > Servicios / Restaurante > Administración', () => {
    expect(suggestHomePanel(['retail', 'service', 'hospitality'])).toBe('occupancy');
    expect(suggestHomePanel(['administration', 'restaurant', 'service'])).toBe(
      'scheduling_agenda',
    );
    expect(suggestHomePanel(['administration', 'restaurant'])).toBe(
      'scheduling_agenda',
    );
    expect(suggestHomePanel(null)).toBe('summary');
  });

  it('suggested settings keep the Resumen as second tab', () => {
    expect(suggestHomePanelSettings(['hospitality'])).toEqual({
      default_panel: 'occupancy',
      enabled_panels: ['occupancy', 'summary'],
    });
    expect(suggestHomePanelSettings(['service'])).toEqual({
      default_panel: 'scheduling_agenda',
      enabled_panels: ['scheduling_agenda', 'summary'],
    });
    expect(suggestHomePanelSettings(['retail'])).toEqual({
      default_panel: 'summary',
      enabled_panels: ['summary'],
    });
  });

  it('isHomePanelSettings applies the same rule as the settings DTO', () => {
    expect(
      isHomePanelSettings({
        default_panel: 'occupancy',
        enabled_panels: ['occupancy', 'summary'],
      }),
    ).toBe(true);
    for (const bad of [
      null,
      'summary',
      { default_panel: 'widgets', enabled_panels: ['widgets'] },
      { default_panel: 'summary', enabled_panels: [] },
      { default_panel: 'summary', enabled_panels: ['summary', 'summary'] },
      { default_panel: 'crm_pipeline', enabled_panels: ['summary'] },
      { default_panel: 'summary', enabled_panels: ['summary', 'nope'] },
    ]) {
      expect(isHomePanelSettings(bad)).toBe(false);
    }
  });

  it('only owner/admin roles edit the panel (manager excluded)', () => {
    expect(HOME_PANEL_EDITOR_ROLES).toContain('owner');
    expect(HOME_PANEL_EDITOR_ROLES).toContain('admin');
    expect(HOME_PANEL_EDITOR_ROLES).not.toContain('manager');
  });
});
