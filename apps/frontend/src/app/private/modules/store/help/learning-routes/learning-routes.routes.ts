import type { Routes } from '@angular/router';
import { LearningCommunityPanelComponent } from '../../../../../shared/learning-routes/community/learning-community-panel.component';
import { LEARNING_VIEWER_PANEL } from '../../../../../shared/learning-routes/learning-viewer-panel';

const viewer = () => import('./pages/learning-viewer.page').then((c) => c.LearningViewerPage);

/**
 * QUI-1503 · Ayuda › Rutas de aprendizaje. Va en su propio archivo de carga diferida para
 * que el panel de comentarios no se descargue al abrir el resto del panel de la tienda.
 */
export const LEARNING_ROUTES_STORE_ROUTES: Routes = [
  {
    path: '',
    pathMatch: 'full',
    loadComponent: () => import('./pages/learning-routes.page').then((c) => c.LearningRoutesPage),
  },
  // Series anteriores de solo video, en el mismo visor.
  { path: 'videos/:id', data: { source: 'videos' }, loadComponent: viewer },
  // Aquí llega el aviso «Respondimos tu pregunta».
  {
    path: ':id/community',
    loadComponent: () => import('./learning-community.page').then((c) => c.LearningCommunityPage),
  },
  {
    path: ':id',
    providers: [{ provide: LEARNING_VIEWER_PANEL, useValue: LearningCommunityPanelComponent }],
    loadComponent: viewer,
  },
];
