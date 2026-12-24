import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ScrollableTabsComponent } from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { SETTING_QUERY_PARAM, SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import { SettingsCenterService } from '../settings-center.service';

/** Query param with the open tab, so «Atrás» from a setting returns to it. */
const GROUP_QUERY_PARAM = 'grupo';

/**
 * A section whose settings are still edited in their own screen: one tab per
 * group, and one row per setting with the way to it.
 */
@Component({
  selector: 'app-settings-section-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, IconComponent, ScrollableTabsComponent, SettingRowComponent, SettingsGroupComponent],
  template: `
    <div class="flex flex-col gap-4">
      @if (groups().length > 1) {
        <app-scrollable-tabs
          [tabs]="groups()"
          [activeTab]="group()?.id ?? ''"
          panelId="settings-group-panel"
          ariaLabel="Ajustes de la sección"
          (tabChange)="openGroup($event)"
        />
      }
      @if (group(); as group) {
        <app-settings-group
          id="settings-group-panel"
          [attr.role]="groups().length > 1 ? 'tabpanel' : null"
          [attr.aria-labelledby]="groups().length > 1 ? 'settings-group-panel-tab-' + group.id : null"
          [label]="group.label"
          [titled]="groups().length === 1 && group.settings.length > 1"
        >
          @for (setting of group.settings; track setting.id) {
            <app-setting-row [settingId]="setting.id" [name]="setting.name" [hint]="setting.hint">
              <a
                class="inline-flex h-10 items-center gap-1 rounded-xl px-3 text-sm font-semibold text-primary-on-tint transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                [routerLink]="group.route"
                [queryParams]="group.queryParams"
                [fragment]="group.fragment"
                [attr.aria-label]="'Abrir ' + setting.name"
              >
                Abrir
                <app-icon name="chevron-right" [size]="16" />
              </a>
            </app-setting-row>
          }
        </app-settings-group>
      }
    </div>
  `,
})
export class SettingsSectionPage {
  private readonly center = inject(SettingsCenterService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly query = toSignal(this.route.queryParamMap, { initialValue: null });
  private readonly sectionId = toSignal(
    this.route.paramMap.pipe(
      map((params) => params.get('section') ?? (this.route.snapshot.data['section'] as string)),
    ),
    { initialValue: null },
  );

  protected readonly groups = computed(
    () => this.center.sections().find((section) => section.id === this.sectionId())?.groups ?? [],
  );

  /** The tab in the address, the one with the requested setting, or the first. */
  protected readonly group = computed(() => {
    const groups = this.groups();
    const groupId = this.query()?.get(GROUP_QUERY_PARAM);
    const settingId = this.query()?.get(SETTING_QUERY_PARAM);
    return (
      groups.find((group) => group.id === groupId) ??
      groups.find((group) => group.settings.some((setting) => setting.id === settingId)) ??
      groups[0]
    );
  });

  protected openGroup(id: string): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { [GROUP_QUERY_PARAM]: id },
      replaceUrl: true,
    });
  }
}
