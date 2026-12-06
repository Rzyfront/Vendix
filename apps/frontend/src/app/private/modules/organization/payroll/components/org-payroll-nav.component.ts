import { Component, computed, inject } from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';

/**
 * F7b · F7-R17: tabs of the organization payroll area. A tab shows only when
 * the user can read what it lists (the permissions mimic the store ones).
 */
@Component({
  selector: 'app-org-payroll-nav',
  standalone: true,
  imports: [RouterLink, RouterLinkActive],
  template: `
    <nav class="mb-2 flex flex-wrap gap-2 px-2 md:px-4" aria-label="Secciones de nómina">
      @for (tab of tabs(); track tab.path) {
        <a
          [routerLink]="tab.path"
          routerLinkActive="bg-primary text-white"
          [routerLinkActiveOptions]="{ exact: true }"
          class="min-h-11 rounded-md border border-border px-3 py-2 text-sm text-text-primary"
        >
          {{ tab.label }}
        </a>
      }
    </nav>
  `,
})
export class OrgPayrollNavComponent {
  private readonly auth = inject(AuthFacade);

  readonly tabs = computed(() => {
    const tabs = [{ path: '/admin/payroll', label: 'Resumen' }];
    if (this.auth.hasPermission('organization:payroll:employees:read')) {
      tabs.push({ path: '/admin/payroll/empleados', label: 'Empleados' });
    }
    if (this.auth.hasPermission('organization:payroll:runs:read')) {
      tabs.push({ path: '/admin/payroll/nominas', label: 'Nóminas' });
    }
    return tabs;
  });
}
