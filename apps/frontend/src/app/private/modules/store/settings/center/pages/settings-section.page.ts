import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import { SettingsCenterService } from '../settings-center.service';

/**
 * A section whose settings are still edited in their own screen: the common
 * template with one row per setting and the way to it.
 */
@Component({
  selector: 'app-settings-section-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, IconComponent, SettingRowComponent, SettingsGroupComponent],
  template: `
    <div class="flex flex-col gap-4">
      @for (group of groups(); track group.id) {
        <app-settings-group
          [label]="group.label"
          [titled]="group.settings.length > 1 || group.settings[0].name !== group.label"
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
  private readonly sectionId = toSignal(
    inject(ActivatedRoute).paramMap.pipe(map((params) => params.get('section'))),
    { initialValue: null },
  );

  protected readonly groups = computed(
    () => this.center.sections().find((section) => section.id === this.sectionId())?.groups ?? [],
  );
}
