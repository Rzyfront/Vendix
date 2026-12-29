import { Routes } from '@angular/router';
import { ModuleTabsShellComponent } from '../../../../shared/components/module-tabs-shell/module-tabs-shell.component';
import { moduleTabPermissionGuard } from '../../../../shared/components/module-tabs-shell/module-tab-permission.guard';
import { ModuleTab } from '../../../../shared/components/module-tabs-shell/module-tab.model';
import { PAYMENTS_VIEW_PERMISSION } from './interfaces/payment-center.interface';

/** Pestañas del módulo Pagos (QUI-1197, ticket 2). */
export const PAYMENT_CENTER_TABS: ModuleTab[] = [
  {
    id: 'list',
    label: 'Pagos',
    description: 'Todos los pagos que recibiste de tus clientes',
    icon: 'wallet',
    route: '/admin/payments/list',
    permission: PAYMENTS_VIEW_PERMISSION,
  },
  {
    id: 'queue',
    label: 'Por validar',
    description: 'Transferencias pendientes de confirmar, las más antiguas primero',
    icon: 'list-checks',
    route: '/admin/payments/queue',
    permission: PAYMENTS_VIEW_PERMISSION,
  },
  {
    id: 'notices',
    label: 'Bandeja de avisos',
    shortLabel: 'Avisos',
    description: 'Avisos de transferencias que llegan de tu banco',
    icon: 'mail-check',
    route: '/admin/payments/notices',
    permission: PAYMENTS_VIEW_PERMISSION,
  },
  {
    id: 'assistant',
    label: 'Asistente de validación',
    shortLabel: 'Asistente',
    description: 'Cruza tus transferencias con los avisos de tu banco',
    icon: 'sparkles',
    route: '/admin/payments/assistant',
    permission: PAYMENTS_VIEW_PERMISSION,
  },
  {
    id: 'voice',
    label: 'Voz',
    description: 'La caja dice en voz alta cuando entra un pago',
    icon: 'volume-2',
    route: '/admin/payments/voice',
    permission: PAYMENTS_VIEW_PERMISSION,
  },
  {
    id: 'protected',
    label: 'Plata protegida',
    shortLabel: 'Protegida',
    description: 'Pagos por transferencia confirmados y frenados',
    icon: 'shield-check',
    route: '/admin/payments/protected',
    permission: PAYMENTS_VIEW_PERMISSION,
  },
];

export const PAYMENT_CENTER_ROUTES: Routes = [
  {
    // Detalle fuera del shell: página propia con su botón de volver.
    path: 'detail/:ref',
    loadComponent: () =>
      import('./pages/payment-detail-page/payment-detail-page.component').then(
        (c) => c.PaymentDetailPageComponent,
      ),
  },
  {
    // QUI-1447: paso a paso «Conectar mi banco», a pantalla completa.
    path: 'connect-bank',
    loadComponent: () =>
      import('./pages/bank-guide-page/bank-guide-page.component').then((c) => c.BankGuidePageComponent),
  },
  {
    path: '',
    component: ModuleTabsShellComponent,
    canActivateChild: [moduleTabPermissionGuard],
    data: {
      moduleTitle: 'Pagos',
      moduleIcon: 'wallet',
      moduleBackRoute: '/admin/orders/sales',
      moduleTabs: PAYMENT_CENTER_TABS,
    },
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'list' },
      {
        path: 'list',
        loadComponent: () =>
          import('./pages/payments-list-page/payments-list-page.component').then(
            (c) => c.PaymentsListPageComponent,
          ),
      },
      {
        path: 'queue',
        loadComponent: () =>
          import('./pages/payments-queue-page/payments-queue-page.component').then(
            (c) => c.PaymentsQueuePageComponent,
          ),
      },
      {
        path: 'notices',
        loadComponent: () =>
          import('./pages/payment-notices-page/payment-notices-page.component').then(
            (c) => c.PaymentNoticesPageComponent,
          ),
      },
      {
        path: 'assistant',
        loadComponent: () =>
          import('./pages/payment-assistant-page/payment-assistant-page.component').then(
            (c) => c.PaymentAssistantPageComponent,
          ),
      },
      {
        path: 'voice',
        loadComponent: () =>
          import('./pages/payment-voice-page/payment-voice-page.component').then(
            (c) => c.PaymentVoicePageComponent,
          ),
      },
      {
        path: 'protected',
        loadComponent: () =>
          import('./pages/payments-protected-page/payments-protected-page.component').then(
            (c) => c.PaymentsProtectedPageComponent,
          ),
      },
    ],
  },
];
