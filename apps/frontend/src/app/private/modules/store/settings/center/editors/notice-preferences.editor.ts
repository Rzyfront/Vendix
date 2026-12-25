import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';

import { NotificationSoundPlayerService } from '../../../../../../core/services/notification-sound-player.service';
import {
  type NotificationSoundCatalogItem,
  NotificationSoundsCatalogService,
} from '../../../../../../core/services/notification-sounds-catalog.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { MY_PROFILE_QUERY_PARAM } from '../../../../../../shared/components/my-profile/my-profile-sections';
import { SettingFieldsComponent } from '../components/setting-fields.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';
import type { FieldContext, SettingField } from '../settings-fields';
import { VendixWhatsappSetting } from './vendix-whatsapp.setting';

const MUTED = 'notifications.sound_muted';
const SOUND = 'notifications.sound_id';
const VOLUME = 'notifications.sound_volume';

/** How the notices of the whole store go out. What is personal lives in Mi perfil (P7). */
@Component({
  selector: 'app-notice-preferences-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [
    RouterLink,
    ButtonComponent,
    IconComponent,
    SettingFieldsComponent,
    SettingRowComponent,
    SettingsEditorComponent,
    VendixWhatsappSetting,
  ],
  template: `
    <app-settings-editor label="Preferencias">
      <ng-template #rows>
        <app-setting-fields [fields]="fields()" />
        <app-setting-row
          settingId="sonido-prueba"
          entry="sonido-avisos"
          name="Escuchar el sonido"
          hint="Con el volumen elegido"
        >
          <app-button variant="outline" size="sm" [disabled]="!sound() || muted()" (clicked)="play()">
            Escuchar
          </app-button>
        </app-setting-row>
        <app-setting-row settingId="avisos-dispositivo" name="Mis avisos" hint="Los que te llegan a ti">
          <a
            class="inline-flex h-10 items-center gap-1 rounded-xl px-3 text-sm font-semibold text-primary-on-tint transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            [routerLink]="[]"
            [queryParams]="myNotices"
            queryParamsHandling="merge"
          >
            Mi perfil
            <app-icon name="chevron-right" [size]="16" />
          </a>
        </app-setting-row>
      </ng-template>
    </app-settings-editor>
    <app-vendix-whatsapp-setting />
  `,
})
export class NoticePreferencesEditor {
  private readonly store = inject(SettingsEditorStore);
  private readonly auth = inject(AuthFacade);
  private readonly player = inject(NotificationSoundPlayerService);
  private readonly sounds = toSignal(inject(NotificationSoundsCatalogService).getCatalog(), {
    initialValue: [] as NotificationSoundCatalogItem[],
  });

  protected readonly myNotices = { [MY_PROFILE_QUERY_PARAM]: 'notificaciones' };
  /** Same rule as in General. */
  private readonly readOnly = computed(
    () => !this.auth.isOwner() && !this.auth.hasAnyPermission(['store:settings:update']),
  );
  protected readonly muted = computed(() => this.store.value(MUTED, false));
  protected readonly sound = computed(() => {
    const id = this.store.value<string | null>(SOUND, null);
    return this.sounds().find((sound) => sound.id === id);
  });

  protected readonly fields = computed<readonly SettingField[]>(() => {
    const readOnly = this.readOnly();
    const locked = ({ value }: FieldContext): boolean => readOnly || value(MUTED, false);
    return [
      {
        kind: 'toggle', setting: 'correos-personal', path: 'notifications.email_enabled', fallback: true,
        disabled: () => readOnly,
      },
      {
        kind: 'toggle', setting: 'sonido-avisos', path: MUTED, fallback: false,
        name: 'Silenciar sonidos', hint: 'En toda la tienda', disabled: () => readOnly,
      },
      {
        kind: 'select', setting: 'sonido-avisos', path: SOUND, name: 'Sonido', hint: 'El de cada aviso',
        placeholder: 'Elige un sonido', disabled: locked,
        options: this.sounds().map(({ id, name }) => ({ value: id, label: name })),
      },
      {
        kind: 'number', setting: 'sonido-avisos', path: VOLUME, fallback: 70, name: 'Volumen', hint: 'De 0 a 100',
        min: 0, max: 100, unit: '%', disabled: locked,
      },
    ];
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.player.stopPreview());
  }

  protected play(): void {
    const sound = this.sound();
    if (sound && !this.muted()) this.player.preview(sound.url, this.store.value(VOLUME, 70));
  }
}
