import { Component, signal } from '@angular/core';

import {
  StickyHeaderComponent,
  StickyHeaderTab,
} from '../../../../../shared/components/sticky-header/sticky-header.component';
import { SecurityAccessComponent } from './components/security-access.component';
import { SecurityAuditComponent } from './components/security-audit.component';
import { SecuritySessionsComponent } from './components/security-sessions.component';

/** QUI-1228 — Configuración → Seguridad. */
@Component({
  selector: 'app-security-settings',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    SecuritySessionsComponent,
    SecurityAccessComponent,
    SecurityAuditComponent,
  ],
  template: `
    <div class="w-full">
      <app-sticky-header
        title="Seguridad"
        subtitle="Quién entra a tu tienda y qué cambia"
        icon="shield"
        [tabs]="tabs"
        [activeTab]="activeTab()"
        (tabChanged)="activeTab.set($event)"
      ></app-sticky-header>

      <div class="mt-4">
        @switch (activeTab()) {
          @case ('access') {
            <app-security-access></app-security-access>
          }
          @case ('audit') {
            <app-security-audit></app-security-audit>
          }
          @default {
            <app-security-sessions></app-security-sessions>
          }
        }
      </div>
    </div>
  `,
  styles: [`:host { display: block; width: 100%; }`],
})
export class SecuritySettingsComponent {
  readonly tabs: StickyHeaderTab[] = [
    { id: 'sessions', label: 'Sesiones', icon: 'monitor' },
    {
      id: 'access',
      label: 'Intentos de acceso',
      shortLabel: 'Accesos',
      icon: 'log-in',
    },
    { id: 'audit', label: 'Auditoría', icon: 'history' },
  ];
  readonly activeTab = signal('sessions');
}
