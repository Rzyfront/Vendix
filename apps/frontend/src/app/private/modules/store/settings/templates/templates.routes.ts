import { Routes } from '@angular/router';
import { ModuleTabsShellComponent } from '../../../../../shared/components/module-tabs-shell/module-tabs-shell.component';
import { moduleTabPermissionGuard } from '../../../../../shared/components/module-tabs-shell/module-tab-permission.guard';
import type { ModuleTab } from '../../../../../shared/components/module-tabs-shell/module-tab.model';
import {
  TEMPLATES_LEGACY_PANEL_PATHS,
  TEMPLATES_READ_PERMISSIONS,
  templatesUrl,
} from '../../../../../shared/constants/templates-module.constant';
import { unsavedChangesGuard } from './shared/unsaved-changes.guard';

/**
 * QUI-1199 (S4.1): the three tabs, in this order. Each one opens with the
 * module permission or the old one of its channel (D3) and shows only where
 * the sidebar entry it replaces would show (D4).
 */
export const TEMPLATES_TABS: ModuleTab[] = [
  {
    id: 'print',
    label: 'Formatos de impresión',
    shortLabel: 'Impresión',
    description: 'Tickets, facturas, comandas y demás documentos que imprime la tienda.',
    icon: 'printer',
    route: templatesUrl('print'),
    permissionAnyOf: TEMPLATES_READ_PERMISSIONS.print,
    panelUiPath: TEMPLATES_LEGACY_PANEL_PATHS.print,
  },
  {
    id: 'email',
    label: 'Correo',
    description: 'Correos que la tienda envía a sus clientes en notificaciones, campañas y flujos.',
    icon: 'mail',
    route: templatesUrl('email'),
    permissionAnyOf: TEMPLATES_READ_PERMISSIONS.email,
    panelUiPath: TEMPLATES_LEGACY_PANEL_PATHS.email,
  },
  {
    id: 'whatsapp',
    label: 'WhatsApp',
    description: 'Mensajes aprobados por Meta para escribir a tus clientes por WhatsApp.',
    icon: 'message-circle',
    route: templatesUrl('whatsapp'),
    permissionAnyOf: TEMPLATES_READ_PERMISSIONS.whatsapp,
    panelUiPath: TEMPLATES_LEGACY_PANEL_PATHS.whatsapp,
  },
];

const loadEmailEditor = () =>
  import('./email/email-template-editor.page').then((c) => c.EmailTemplateEditorPage);

const loadPrintEditor = () =>
  import('./print/print-template-editor.page').then((c) => c.PrintTemplateEditorPage);

const loadWhatsappEditor = () =>
  import('./whatsapp/whatsapp-template-editor.page').then((c) => c.WhatsappTemplateEditorPage);

export const TEMPLATES_ROUTES: Routes = [
  // The editors paint their own sticky header: they are SIBLINGS of the
  // shell (inside it two sticky headers would stack, see invoicing.routes).
  // The tab guard still closes them to a role that cannot open the tab.
  {
    path: 'print/library/:id',
    title: 'Plantilla de impresión - Vendix',
    data: { moduleTitle: 'Plantillas', moduleTabs: TEMPLATES_TABS },
    canActivateChild: [moduleTabPermissionGuard],
    children: [{ path: '', loadComponent: loadPrintEditor, canDeactivate: [unsavedChangesGuard] }],
  },
  {
    path: 'print/:formatType',
    title: 'Formato de impresión - Vendix',
    data: { moduleTitle: 'Plantillas', moduleTabs: TEMPLATES_TABS },
    canActivateChild: [moduleTabPermissionGuard],
    children: [{ path: '', loadComponent: loadPrintEditor, canDeactivate: [unsavedChangesGuard] }],
  },
  {
    path: 'email/new',
    title: 'Nueva plantilla de correo - Vendix',
    data: { moduleTitle: 'Plantillas', moduleTabs: TEMPLATES_TABS },
    canActivateChild: [moduleTabPermissionGuard],
    children: [{ path: '', loadComponent: loadEmailEditor, canDeactivate: [unsavedChangesGuard] }],
  },
  {
    path: 'email/:id',
    title: 'Plantilla de correo - Vendix',
    data: { moduleTitle: 'Plantillas', moduleTabs: TEMPLATES_TABS },
    canActivateChild: [moduleTabPermissionGuard],
    children: [{ path: '', loadComponent: loadEmailEditor, canDeactivate: [unsavedChangesGuard] }],
  },
  {
    path: 'whatsapp/new',
    title: 'Nueva plantilla de WhatsApp - Vendix',
    data: { moduleTitle: 'Plantillas', moduleTabs: TEMPLATES_TABS },
    canActivateChild: [moduleTabPermissionGuard],
    children: [{ path: '', loadComponent: loadWhatsappEditor, canDeactivate: [unsavedChangesGuard] }],
  },
  {
    path: 'whatsapp/:id',
    title: 'Plantilla de WhatsApp - Vendix',
    data: { moduleTitle: 'Plantillas', moduleTabs: TEMPLATES_TABS },
    canActivateChild: [moduleTabPermissionGuard],
    children: [{ path: '', loadComponent: loadWhatsappEditor, canDeactivate: [unsavedChangesGuard] }],
  },
  {
    path: '',
    component: ModuleTabsShellComponent,
    canActivateChild: [moduleTabPermissionGuard],
    data: {
      moduleTitle: 'Plantillas',
      moduleIcon: 'file-text',
      moduleBackRoute: '/admin/settings',
      moduleTabs: TEMPLATES_TABS,
    },
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'print' },
      {
        path: 'print',
        title: 'Plantillas de impresión - Vendix',
        loadComponent: () =>
          import('./print/print-templates-list.page').then((c) => c.PrintTemplatesListPage),
      },
      {
        path: 'email',
        title: 'Plantillas de correo - Vendix',
        loadComponent: () =>
          import('./email/email-templates-list.page').then((c) => c.EmailTemplatesListPage),
      },
      {
        path: 'whatsapp',
        title: 'Plantillas de WhatsApp - Vendix',
        loadComponent: () =>
          import('./whatsapp/whatsapp-templates-list.page').then((c) => c.WhatsappTemplatesListPage),
      },
      { path: '**', redirectTo: 'print' },
    ],
  },
];
