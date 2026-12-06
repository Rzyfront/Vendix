import { Routes } from '@angular/router';

export const emailTemplatesRoutes: Routes = [
  {
    path: 'new',
    loadComponent: () =>
      import('./pages/email-template-editor-page.component').then(
        (c) => c.EmailTemplateEditorPageComponent,
      ),
  },
  {
    path: ':id',
    loadComponent: () =>
      import('./pages/email-template-editor-page.component').then(
        (c) => c.EmailTemplateEditorPageComponent,
      ),
  },
  {
    path: '',
    pathMatch: 'full',
    loadComponent: () =>
      import('./email-templates.component').then(
        (c) => c.EmailTemplatesComponent,
      ),
  },
];
