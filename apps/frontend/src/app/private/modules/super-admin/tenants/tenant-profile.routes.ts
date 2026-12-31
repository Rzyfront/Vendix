import type { Routes } from '@angular/router';

import { seedTenantContextGuard } from './guards/seed-tenant-context.guard';
import { provideSuperadminDianApi } from './services/superadmin-dian-context.factory';
import type { TenantScopeSegment } from './interfaces/tenant-profile.interface';
import { SuperadminTenantApiService } from './services/superadmin-tenant-api.service';
import {
  TENANT_PROFILE_SCOPE,
  TenantContextStore,
  createTenantProfileScopeConfig,
} from './state/tenant-context.store';

// ---------------------------------------------------------------------------
// Árbol de rutas
// ---------------------------------------------------------------------------

/**
 * Rutas del perfil de tenant, parametrizadas por alcance.
 *
 * Se llama desde `loadChildren` de la ruta que porta el id
 * (`stores/:storeId`, `organizations/:organizationId`). Cada punto de llamada
 * produce su propio array de rutas y, por tanto, su propio
 * `EnvironmentInjector`: la ficha de tiendas y la de organizaciones jamás
 * comparten `TenantContextStore`.
 *
 * **Los providers van aquí, nunca en raíz.** No porque el router los destruya
 * —no lo hace: `routeConfig._injector` se cachea y sobrevive a la navegación—
 * sino porque así ninguna otra pantalla del panel puede inyectar el cliente ni
 * el estado del tenant. La garantía de que no se filtren datos entre tenants la
 * da `TenantContextStore.seed()`, que limpia antes de pedir y descarta las
 * respuestas rezagadas por token de secuencia.
 */
export function tenantProfileRoutes(
  scope: TenantScopeSegment,
  idParam: string,
): Routes {
  return [
    {
      path: '',
      loadComponent: () =>
        import('./tenant-profile-shell.component').then(
          (c) => c.TenantProfileShellComponent,
        ),
      providers: [
        {
          provide: TENANT_PROFILE_SCOPE,
          useValue: createTenantProfileScopeConfig(scope, idParam),
        },
        SuperadminTenantApiService,
        TenantContextStore,
      ],
      // El guard siembra el contexto leyendo `:storeId` del snapshot ya
      // resuelto. Un factory en `providers` no podría: su injector se crea
      // antes de que exista el `ActivatedRoute`.
      canActivate: [seedTenantContextGuard],
      children: [
        {
          path: '',
          pathMatch: 'full',
          redirectTo: 'general',
        },
        {
          path: 'general',
          loadComponent: () =>
            import('./pages/general/tenant-general.component').then(
              (c) => c.TenantGeneralComponent,
            ),
        },
        {
          path: 'activity',
          loadComponent: () =>
            import('./pages/activity/tenant-activity.component').then(
              (c) => c.TenantActivityComponent,
            ),
        },
        // Documentos electrónicos vivía en `configuration/dian`, una capa por
        // debajo de las sub-pestañas de Configuración (capa 5). Se mantienen
        // los enlaces viejos: la sub-vista viaja tal cual a la ruta nueva.
        {
          path: 'configuration/dian/:view',
          redirectTo: 'dian/:view',
        },
        {
          path: 'configuration/dian',
          pathMatch: 'full',
          redirectTo: 'dian',
        },
        {
          // Configuración es una sección con sub-navegación propia (Ajustes ·
          // Módulos · Identidad fiscal · Dominios), así que entra por
          // `loadChildren` y no por `loadComponent`: su shell necesita su
          // propio `router-outlet` y sus providers de rama.
          path: 'configuration',
          loadChildren: () =>
            import('./config/tenant-config.routes').then(
              (m) => m.TENANT_CONFIG_ROUTES,
            ),
        },
        {
          // Documentos electrónicos es pestaña del header (capa 3) y sus cinco
          // vistas (Habilitaciones · Certificado · Numeración · Set de pruebas ·
          // Bitácora) son su capa 4.
          //
          // `provideSuperadminDianApi()` reapunta el `DIAN_API_CONTEXT` al rail
          // del tenant y crea un `DianConfigApiService` propio para ESTA rama,
          // así el panel de facturación del comerciante (singleton de raíz)
          // sigue apuntando a `/api/store/invoicing/*`. El router no destruye
          // estos providers al salir: el factory resuelve el tenant en cada
          // llamada, nunca al construirse.
          path: 'dian',
          providers: [...provideSuperadminDianApi()],
          loadChildren: () =>
            import('./config/pages/dian/tenant-dian.routes').then(
              (m) => m.TENANT_DIAN_ROUTES,
            ),
        },
        {
          path: 'subscription',
          loadComponent: () =>
            import('./pages/subscription/tenant-subscription.component').then(
              (c) => c.TenantSubscriptionComponent,
            ),
        },
        // Sólo las organizaciones agrupan tiendas. En una ficha de tienda la
        // ruta ni se registra: mejor un 404 honesto que una pestaña vacía a la
        // que se puede llegar por deep-link.
        ...(scope === 'organizations'
          ? [
              {
                path: 'stores',
                loadComponent: () =>
                  import('./pages/stores/tenant-stores.component').then(
                    (c) => c.TenantStoresComponent,
                  ),
              },
            ]
          : []),
        {
          path: '**',
          redirectTo: 'general',
        },
      ],
    },
  ];
}
