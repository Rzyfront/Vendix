import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter, map, startWith } from 'rxjs';

import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { ScrollableTabsComponent } from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { EMBEDDED_FRAME } from '../../../../../../shared/components/sticky-header/embedded-frame.token';
import { StickyHeaderComponent } from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { SettingLinkComponent } from '../components/setting-link.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import { SETTINGS_CENTER_ROUTE } from '../settings-center.constant';
import { SettingsCenterService } from '../settings-center.service';
import {
  GROUP_QUERY_PARAM,
  SETTING_QUERY_PARAM,
  requestedTab,
  settingsTabRoute,
  settingsTabs,
} from '../settings-link';

/**
 * A section: its tabs and, under them, the page of the open tab
 * (`settings-hosted.routes.ts`) or, while its settings are still edited in
 * their own screen, one row per setting with the way to it.
 */
@Component({
  selector: 'app-settings-section-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterOutlet,
    ScrollableTabsComponent,
    SettingLinkComponent,
    SettingRowComponent,
    SettingsGroupComponent,
    StickyHeaderComponent,
  ],
  // The pages shown here keep their tabs and actions, not their header.
  providers: [{ provide: EMBEDDED_FRAME, useValue: true }],
  template: `
    <div class="flex flex-col gap-4">
      @if (tabs().length > 1) {
        <app-scrollable-tabs
          [tabs]="tabs()"
          [activeTab]="tab()?.id ?? ''"
          panelId="settings-group-panel"
          ariaLabel="Ajustes de la sección"
          (tabChange)="openTab($event)"
        />
      }
      <div
        id="settings-group-panel"
        class="embedded-frame flex flex-col gap-4"
        [attr.role]="tabs().length > 1 ? 'tabpanel' : null"
        [attr.aria-labelledby]="tabs().length > 1 ? 'settings-group-panel-tab-' + tab()?.id : null"
      >
        @if (page()) {
          @if (shellActions.buttons().length) {
            <app-sticky-header
              title=""
              [actions]="shellActions.buttons()"
              (actionClicked)="shellActions.run($event)"
            />
          }
        } @else {
          @if (tab(); as tab) {
            <app-settings-group [label]="tab.label" [titled]="tabs().length === 1 && rows().length > 1">
              @for (row of rows(); track row.setting.id) {
                <app-setting-row
                  [settingId]="row.setting.id"
                  [name]="row.setting.name"
                  [hint]="row.setting.hint"
                >
                  <app-setting-link
                    [name]="row.setting.name"
                    [route]="row.group.route"
                    [queryParams]="row.group.queryParams"
                    [fragment]="row.group.fragment"
                  />
                </app-setting-row>
              }
            </app-settings-group>
          }
        }
        <div [class.hidden]="!page()"><router-outlet /></div>
      </div>
    </div>
  `,
})
export class SettingsSectionPage {
  protected readonly shellActions = inject(ModuleShellActionsService);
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
  /** Path of the open page; `null` while the tab only has rows. */
  protected readonly page = toSignal(
    this.router.events.pipe(
      filter((event) => event instanceof NavigationEnd),
      startWith(null),
      map(() => this.route.snapshot.firstChild?.routeConfig?.path || null),
    ),
    { initialValue: null },
  );

  protected readonly groups = computed(
    () => this.center.sections().find((section) => section.id === this.sectionId())?.groups ?? [],
  );
  protected readonly tabs = computed(() => settingsTabs(this.groups()));
  protected readonly tab = computed(() =>
    requestedTab(
      this.tabs(),
      this.page() ?? this.query()?.get(GROUP_QUERY_PARAM),
      this.query()?.get(SETTING_QUERY_PARAM),
    ),
  );

  protected readonly rows = computed(() =>
    (this.tab()?.groups ?? []).flatMap((group) => group.settings.map((setting) => ({ group, setting }))),
  );

  protected openTab(id: string): void {
    const sectionId = this.sectionId();
    if (!sectionId) return;
    const hosted = this.tabs().find((tab) => tab.id === id)?.hosted;
    void this.router.navigate(
      [hosted ? settingsTabRoute(sectionId, id) : this.sectionRoute(sectionId)],
      { queryParams: hosted ? {} : { [GROUP_QUERY_PARAM]: id }, replaceUrl: true },
    );
  }

  private sectionRoute(sectionId: string): string {
    return `${SETTINGS_CENTER_ROUTE}/${sectionId}`;
  }
}
