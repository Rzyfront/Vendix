import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { map } from 'rxjs';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  ScrollableTab,
  ScrollableTabsComponent,
} from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { NotificationsSettingsForm } from '../components/notifications-settings-form/notifications-settings-form.component';
import { NotificationFlowsComponent } from '../components/notification-flows/notification-flows.component';
import { NotificationFlowAudience } from '../components/notification-flows/notification-flows.interface';
import { SettingsSectionComponent } from '../components/settings-section/settings-section.component';
import { GeneralSettingsStore } from '../services/general-settings.store';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

const TABS: ScrollableTab[] = [
  { id: 'admin', label: 'Notificaciones administrativas', icon: 'bell' },
  { id: 'customer', label: 'Notificaciones a clientes', icon: 'users' },
];

/**
 * Pestaña «Notificaciones» (QUI-1196): avisos al equipo de la tienda y avisos
 * a sus clientes, configurables uno por uno. Cada sección se monta la primera
 * vez que se abre y conserva su búsqueda al cambiar de sección.
 * `?seccion=clientes` abre la de clientes (aviso «Requiere atención»).
 */
@Component({
  selector: 'app-notifications-settings-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: true,
  imports: [
    IconComponent,
    ScrollableTabsComponent,
    SettingsSectionComponent,
    NotificationsSettingsForm,
    NotificationFlowsComponent,
  ],
  template: `
    <div class="settings-page">
      <div class="page-intro">
        <div class="page-intro__icon">
          <app-icon name="bell" size="16"></app-icon>
        </div>
        <p class="page-intro__text">
          <span class="page-intro__lead">Elige qué avisa la tienda y por dónde.</span>
          Cada aviso se configura por separado y sus cambios se guardan al instante.
          Apagar un aviso deja de avisar a todo el equipo, no solo a ti. Solo los
          ajustes de toda la tienda en «Preferencias generales» esperan a «Guardar Cambios».
        </p>
      </div>

      <app-scrollable-tabs
        [tabs]="tabs"
        [activeTab]="active()"
        ariaLabel="Secciones de notificaciones"
        (tabChange)="open($event)"
      />

      <div [hidden]="active() !== 'admin'">
        <!-- Folded by default: the search and filters of the notices stay at the top (ticket §1.2). -->
        <app-settings-section
          anchorId="section-notifications"
          icon="sliders-horizontal"
          iconTone="purple"
          title="Preferencias generales"
          [collapsible]="true"
          [expanded]="false"
          hint="Sonido por defecto, silencio y volumen, correo al personal y tus preferencias personales. Tus preferencias personales se guardan al instante; los ajustes de toda la tienda, con «Guardar Cambios».">
          <app-notifications-settings-form
            [settings]="store.settings().notifications"
            [readOnly]="!canEditStoreSettings()"
            (settingsChange)="store.onSectionChange('notifications', $event)" />
        </app-settings-section>

        <app-settings-section
          anchorId="avisos-administrativos"
          icon="bell"
          iconTone="purple"
          title="Notificaciones administrativas"
          hint="Avisos para ti y tu equipo, agrupados por módulo.">
          <app-notification-flows audience="admin" />
        </app-settings-section>
      </div>

      @if (visited().has('customer')) {
        <div [hidden]="active() !== 'customer'">
          <app-settings-section
            anchorId="avisos-a-clientes"
            icon="users"
            title="Notificaciones a clientes"
            hint="Lo que la tienda envía a sus clientes por correo y por WhatsApp, con tus propias plantillas.">
            <app-notification-flows audience="customer" />
          </app-settings-section>
        </div>
      }
    </div>
  `,
  styleUrls: ['./_settings-page.scss'],
})
export class NotificationsSettingsPage {
  protected readonly store = inject(GeneralSettingsStore);
  private readonly auth = inject(AuthFacade);
  /** Same rule as the notice flows: the store-wide preferences need `store:settings:update`. */
  protected readonly canEditStoreSettings = computed(
    () => this.auth.isOwner() || this.auth.hasAnyPermission(['store:settings:update']),
  );
  protected readonly tabs = TABS;
  protected readonly active = signal<NotificationFlowAudience>('admin');
  protected readonly visited = signal<ReadonlySet<NotificationFlowAudience>>(new Set(['admin']));

  private readonly section = toSignal(
    inject(ActivatedRoute).queryParamMap.pipe(map((params) => params.get('seccion'))),
    { initialValue: null },
  );

  constructor() {
    effect(() => {
      if (this.section() === 'clientes') this.open('customer');
    });
  }

  protected open(id: string): void {
    if (id !== 'admin' && id !== 'customer') return;
    this.active.set(id);
    this.visited.update((set) => new Set(set).add(id));
  }
}
