import { Component, computed, inject } from '@angular/core';

import { ModalComponent } from '../modal/modal.component';
import {
  ScrollableTab,
  ScrollableTabsComponent,
} from '../scrollable-tabs/scrollable-tabs.component';
import { ProfileModalComponent } from '../profile-modal/profile-modal.component';
import { SettingsModalComponent } from '../settings-modal/settings-modal.component';
import { MyNotificationsComponent } from '../../../private/modules/store/my-notifications/my-notifications.component';
import { MyAttendanceComponent } from '../../../private/modules/store/attendance/components/my-attendance.component';
import { MyProfileStartMenuComponent } from './my-profile-start-menu.component';
import { UserUiService } from '../../services/user-ui.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  MyProfileSectionId,
  resolveMyProfileSection,
  visibleMyProfileSections,
} from './my-profile-sections';

/**
 * «Mi perfil»: one view with a tab per user section (Perfil, Notificaciones,
 * Preferencias; «Mis módulos» is declared but hidden). The active tab lives in
 * `?mi-perfil=` (see `UserUiService`), so each section can be linked directly.
 *
 * Each tab embeds the existing component of that screen, with its own loading
 * and saving logic untouched.
 */
@Component({
  selector: 'app-my-profile-modal',
  standalone: true,
  imports: [
    ModalComponent,
    ScrollableTabsComponent,
    ProfileModalComponent,
    SettingsModalComponent,
    MyNotificationsComponent,
    MyAttendanceComponent,
    MyProfileStartMenuComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      title="Mi perfil"
      subtitle="Tu información, tus avisos y tus preferencias"
      size="lg"
      [fullScreenOnMobile]="true"
      (closed)="close()"
    >
      <app-scrollable-tabs
        [tabs]="tabs()"
        [activeTab]="activeSection()"
        size="sm"
        ariaLabel="Secciones de Mi perfil"
        panelId="my-profile-panel"
        tabTestIdPrefix="my-profile-tab-"
        (tabChange)="onTabChange($event)"
      ></app-scrollable-tabs>

      <div
        id="my-profile-panel"
        role="tabpanel"
        class="pt-4"
        [attr.data-section]="activeSection()"
      >
        @switch (activeSection()) {
          @case ('perfil') {
            <app-profile-modal (closeRequested)="close()"></app-profile-modal>
          }
          @case ('asistencia') {
            @defer (on immediate) {
              <app-my-attendance></app-my-attendance>
            } @placeholder {
              <div class="flex items-center justify-center py-12">
                <div
                  class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"
                ></div>
              </div>
            }
          }
          @case ('notificaciones') {
            <!-- Store module code: loaded only when this tab opens. -->
            @defer (on immediate) {
              <app-my-notifications></app-my-notifications>
            } @placeholder {
              <div class="flex items-center justify-center py-12">
                <div
                  class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"
                ></div>
              </div>
            }
          }
          @case ('preferencias') {
            <app-my-profile-start-menu class="mb-6 block"></app-my-profile-start-menu>
            <app-settings-modal
              (closeRequested)="close()"
            ></app-settings-modal>
          }
        }
      </div>
    </app-modal>
  `,
})
export class MyProfileModalComponent {
  private readonly userUi = inject(UserUiService);
  private readonly authFacade = inject(AuthFacade);

  readonly sections = computed(() =>
    visibleMyProfileSections(
      this.authFacade.getUserSettings()?.app_type,
      undefined,
      this.authFacade.storeSettings?.()?.attendance?.enabled === true,
    ),
  );

  readonly tabs = computed<ScrollableTab[]>(() =>
    this.sections().map(({ id, label, icon }) => ({ id, label, icon })),
  );

  readonly activeSection = computed<MyProfileSectionId>(() =>
    resolveMyProfileSection(this.userUi.requestedSection(), this.sections()),
  );

  onTabChange(id: string): void {
    const section = this.sections().find((s) => s.id === id);
    if (section) this.userUi.selectSection(section.id);
  }

  close(): void {
    this.userUi.closeProfile();
  }
}
