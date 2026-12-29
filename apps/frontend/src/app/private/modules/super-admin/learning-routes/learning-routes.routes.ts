import { inject } from '@angular/core';
import type { CanDeactivateFn, Routes } from '@angular/router';
import { DialogService, UNSAVED_CHANGES_DIALOG } from '../../../../shared/components/dialog/dialog.service';
import type { LearningRouteEditorPage } from './pages/learning-route-editor.page';

/** Salir guarda lo pendiente; solo pregunta si no se pudo. */
export const leaveLearningEditorGuard: CanDeactivateFn<LearningRouteEditorPage> = async (page) => {
  const dialog = inject(DialogService);
  if (await page.saveBeforeLeaving()) return true;
  return dialog.confirm(
    {
      title: 'No pudimos guardar',
      message:
        'Los últimos cambios de la ruta no llegaron a Vendix. Si sales, quedan en este equipo y podrás recuperarlos al volver a abrirla.',
      confirmText: 'Salir',
      cancelText: 'Seguir editando',
      confirmVariant: 'danger',
    },
    UNSAVED_CHANGES_DIALOG,
  );
};

/**
 * QUI-1503 · Rutas de aprendizaje de Súper Admin. Las piezas de IA se registran aquí,
 * con `providers: [{ provide: LEARNING_EDITOR_AI, useValue: … }]` en la ruta del editor.
 */
export const LEARNING_ROUTES_ADMIN_ROUTES: Routes = [
  {
    path: '',
    loadComponent: () => import('./pages/learning-routes-list.page').then((m) => m.LearningRoutesListPage),
  },
  {
    path: ':id',
    canDeactivate: [leaveLearningEditorGuard],
    loadComponent: () => import('./pages/learning-route-editor.page').then((m) => m.LearningRouteEditorPage),
  },
];
