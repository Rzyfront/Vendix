import { CanDeactivateFn, Routes } from '@angular/router';
import type { EmailTemplateEditorPageComponent } from './pages/email-template-editor-page.component';

/** Leaving the editor with unsaved changes asks for confirmation. */
const confirmUnsavedChanges: CanDeactivateFn<EmailTemplateEditorPageComponent> = (
  editor,
) => editor.canLeave();

export const emailTemplatesRoutes: Routes = [
  {
    path: 'new',
    loadComponent: () =>
      import('./pages/email-template-editor-page.component').then(
        (c) => c.EmailTemplateEditorPageComponent,
      ),
    canDeactivate: [confirmUnsavedChanges],
  },
  {
    path: ':id',
    loadComponent: () =>
      import('./pages/email-template-editor-page.component').then(
        (c) => c.EmailTemplateEditorPageComponent,
      ),
    canDeactivate: [confirmUnsavedChanges],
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
