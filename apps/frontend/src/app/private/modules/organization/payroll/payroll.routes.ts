import { Routes } from '@angular/router';

export const orgPayrollRoutes: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('./payroll.component').then((c) => c.OrgPayrollComponent),
  },
  // F7b · F7-R17: operate employees and payroll runs from the organization.
  {
    path: 'empleados',
    loadComponent: () =>
      import('./pages/org-payroll-employees.component').then(
        (c) => c.OrgPayrollEmployeesComponent,
      ),
  },
  {
    path: 'nominas',
    loadComponent: () =>
      import('./pages/org-payroll-runs.component').then(
        (c) => c.OrgPayrollRunsComponent,
      ),
  },
];
