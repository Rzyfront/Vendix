import { Component, NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, Routes, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { ModuleTabsShellComponent } from '../../../../../shared/components/module-tabs-shell/module-tabs-shell.component';
import { moduleTabPermissionGuard } from '../../../../../shared/components/module-tabs-shell/module-tab-permission.guard';
import { TEMPLATES_ROUTES, TEMPLATES_TABS } from './templates.routes';
import { PrintTemplatesListPage } from './print/print-templates-list.page';
import { EmailTemplatesListPage } from './email/email-templates-list.page';
import { WhatsappTemplatesListPage } from './whatsapp/whatsapp-templates-list.page';
import { WhatsappTemplateEditorPage } from './whatsapp/whatsapp-template-editor.page';
import {
  LEGACY_EMAIL_TEMPLATES_REDIRECTS,
  LEGACY_PRINT_FORMATS_REDIRECTS,
  LEGACY_WHATSAPP_TEMPLATES_REDIRECTS,
} from './templates-legacy-redirects';

@Component({ standalone: true, template: '' })
class BlankPage {}

/** QUI-1199 · S4.1: Configuración → Plantillas, its tabs and the old URLs. */
describe('Configuración → Plantillas — rutas (QUI-1199)', () => {
  let owner: boolean;
  let permissions: string[];
  let hiddenEntries: string[];

  const authStub = () => ({
    isOwner: () => owner,
    hasPermission: (permission: string) => permissions.includes(permission),
  });
  /** Hides a tab whose sidebar path holds one of `hiddenEntries` (keys). */
  const menuFilterStub = () => ({
    isPanelPathVisible: (path: readonly (readonly string[])[]) =>
      !path.some((level) => level.some((key) => hiddenEntries.includes(key))),
  });

  beforeEach(() => {
    owner = false;
    permissions = [];
    hiddenEntries = [];
  });

  describe('configuración de rutas', () => {
    const shell = TEMPLATES_ROUTES.find((route) => route.component === ModuleTabsShellComponent)!;

    it('las tres pestañas van en orden: impresión, correo y WhatsApp, con sus iconos', () => {
      expect(TEMPLATES_TABS.map((tab) => [tab.id, tab.label, tab.icon, tab.route])).toEqual([
        ['print', 'Formatos de impresión', 'printer', '/admin/settings/templates/print'],
        ['email', 'Correo', 'mail', '/admin/settings/templates/email'],
        ['whatsapp', 'WhatsApp', 'message-circle', '/admin/settings/templates/whatsapp'],
      ]);
    });

    it('cada pestaña acepta el permiso del módulo o el viejo de su canal y hereda el panel de su entrada vieja (grupo y entrada)', () => {
      expect(TEMPLATES_TABS.map((tab) => [tab.id, tab.permissionAnyOf, tab.panelUiPath])).toEqual([
        ['print', ['store:templates:read', 'store:settings:read'], [['settings_print_formats', 'settings_general', 'settings']]],
        ['email', ['store:templates:read', 'store:email_templates:read'], [['marketing'], ['marketing_email_templates']]],
        ['whatsapp', ['store:templates:read', 'store:social_sales:read'], [['customers'], ['customers_segments']]],
      ]);
    });

    it('el shell vuelve a Configuración, cierra por URL las pestañas y abre impresión por defecto', () => {
      expect(shell.data).toEqual(
        jasmine.objectContaining({
          moduleTitle: 'Plantillas',
          moduleIcon: 'file-text',
          moduleBackRoute: '/admin/settings',
          moduleTabs: TEMPLATES_TABS,
        }),
      );
      expect(shell.canActivateChild).toEqual([moduleTabPermissionGuard]);
      const children = shell.children!;
      expect(children.find((child) => child.path === '')?.redirectTo).toBe('print');
      expect(children.find((child) => child.path === '**')?.redirectTo).toBe('print');
      expect(children.map((child) => child.path)).toEqual(
        jasmine.arrayContaining(['print', 'email', 'whatsapp']),
      );
      expect(children.map((child) => child.path)).not.toContain('whatsapp/:id');
    });

    it('cada pestaña carga su listado del módulo (P7)', async () => {
      const pageOf = async (path: string) => {
        const child = shell.children!.find((candidate) => candidate.path === path)!;
        return (child.loadComponent as () => Promise<unknown>)();
      };
      expect(await pageOf('print')).toBe(PrintTemplatesListPage);
      expect(await pageOf('email')).toBe(EmailTemplatesListPage);
      expect(await pageOf('whatsapp')).toBe(WhatsappTemplatesListPage);
    });

    it('P11 · el editor de WhatsApp es una página fuera del shell, con guard de pestaña y de cambios sin guardar', async () => {
      for (const path of ['whatsapp/new', 'whatsapp/:id']) {
        const route = TEMPLATES_ROUTES.find((candidate) => candidate.path === path)!;
        expect(route.component).withContext(path).toBeUndefined();
        expect(route.canActivateChild).withContext(path).toEqual([moduleTabPermissionGuard]);
        expect(route.data?.['moduleTabs']).withContext(path).toBe(TEMPLATES_TABS);
        const page = route.children![0];
        expect(page.canDeactivate?.length).withContext(path).toBe(1);
        expect(await (page.loadComponent as () => Promise<unknown>)()).withContext(path).toBe(WhatsappTemplateEditorPage);
      }
      const order = TEMPLATES_ROUTES.map((route) => route.path);
      expect(order.indexOf('whatsapp/new')).toBeLessThan(order.indexOf(''));
      expect(order.indexOf('whatsapp/:id')).toBeLessThan(order.indexOf(''));
    });

    it('el editor de correo vive fuera del shell (una sola cabecera), con su guard y aviso de cambios sin guardar', () => {
      for (const path of ['email/new', 'email/:id']) {
        const route = TEMPLATES_ROUTES.find((candidate) => candidate.path === path)!;
        expect(route.component).withContext(path).toBeUndefined();
        expect(route.canActivateChild).withContext(path).toEqual([moduleTabPermissionGuard]);
        expect(route.data?.['moduleTabs']).withContext(path).toBe(TEMPLATES_TABS);
        expect(route.children?.[0].canDeactivate?.length).withContext(path).toBe(1);
      }
      // Literal `email/new` and `email/:id` must win over the shell route.
      const order = TEMPLATES_ROUTES.map((route) => route.path);
      expect(order.indexOf('email/new')).toBeLessThan(order.indexOf(''));
      expect(order.indexOf('email/:id')).toBeLessThan(order.indexOf(''));
    });
  });

  describe('redirecciones de las rutas viejas', () => {
    async function navigate(url: string): Promise<string> {
      const routes: Routes = [
        {
          path: 'admin',
          children: [
            {
              path: 'settings',
              children: [
                { path: 'print-formats', children: LEGACY_PRINT_FORMATS_REDIRECTS },
                { path: 'templates', children: [{ path: '**', component: BlankPage }] },
              ],
            },
            {
              path: 'marketing',
              children: [{ path: 'email-templates', children: LEGACY_EMAIL_TEMPLATES_REDIRECTS }],
            },
            {
              path: 'customers',
              children: [{ path: 'whatsapp-templates', children: LEGACY_WHATSAPP_TEMPLATES_REDIRECTS }],
            },
          ],
        },
      ];
      TestBed.configureTestingModule({
        providers: [provideZonelessChangeDetection(), provideRouter(routes)],
      });
      const router = TestBed.inject(Router);
      await router.navigateByUrl(url);
      return router.url;
    }

    const cases: [string, string][] = [
      ['/admin/settings/print-formats', '/admin/settings/templates/print'],
      ['/admin/settings/print-formats?origen=pos', '/admin/settings/templates/print?origen=pos'],
      ['/admin/marketing/email-templates', '/admin/settings/templates/email'],
      ['/admin/marketing/email-templates/new', '/admin/settings/templates/email/new'],
      ['/admin/marketing/email-templates/42', '/admin/settings/templates/email/42'],
      ['/admin/marketing/email-templates/42?vista=codigo#asunto', '/admin/settings/templates/email/42?vista=codigo#asunto'],
      ['/admin/customers/whatsapp-templates', '/admin/settings/templates/whatsapp'],
      ['/admin/customers/whatsapp-templates?estado=PENDING', '/admin/settings/templates/whatsapp?estado=PENDING'],
    ];
    for (const [from, to] of cases) {
      it(`${from} → ${to}`, async () => {
        expect(await navigate(from)).toBe(to);
      });
    }
  });

  describe('guard de pestañas', () => {
    async function navigate(url: string): Promise<string> {
      const routes: Routes = [
        { path: 'admin/no-access', component: BlankPage },
        {
          path: 'admin/settings/templates',
          component: BlankPage,
          canActivateChild: [moduleTabPermissionGuard],
          data: { moduleTitle: 'Plantillas', moduleTabs: TEMPLATES_TABS },
          children: [
            { path: 'print', component: BlankPage },
            { path: 'email', component: BlankPage },
            { path: 'whatsapp', component: BlankPage },
            { path: 'whatsapp/:id', component: BlankPage },
          ],
        },
      ];
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          provideRouter(routes),
          { provide: AuthFacade, useValue: authStub() },
          { provide: MenuFilterService, useValue: menuFilterStub() },
        ],
      });
      const router = TestBed.inject(Router);
      await router.navigateByUrl(url);
      // The guard's «no access» redirect is a second navigation.
      await new Promise((resolve) => setTimeout(resolve));
      return router.url;
    }

    it('el owner abre cualquier pestaña', async () => {
      owner = true;
      expect(await navigate('/admin/settings/templates/whatsapp/7')).toBe('/admin/settings/templates/whatsapp/7');
    });

    it('con el permiso nuevo se abren las tres', async () => {
      permissions = ['store:templates:read'];
      expect(await navigate('/admin/settings/templates/email')).toBe('/admin/settings/templates/email');
    });

    it('un rol con solo el permiso viejo de correo cae en Correo si pide Impresión', async () => {
      permissions = ['store:email_templates:read'];
      expect(await navigate('/admin/settings/templates/print')).toBe('/admin/settings/templates/email');
    });

    it('una pestaña cuya entrada vieja está oculta no abre ni para el owner', async () => {
      owner = true;
      hiddenEntries = ['marketing'];
      expect(await navigate('/admin/settings/templates/email')).toBe('/admin/settings/templates/print');
    });

    it('sin ninguna pestaña abierta va a «No tienes acceso a esta sección»', async () => {
      permissions = ['store:orders:read'];
      expect(await navigate('/admin/settings/templates/print')).toBe('/admin/no-access');
    });
  });

  describe('shell del módulo', () => {
    function render(): ModuleTabsShellComponent {
      const data = TEMPLATES_ROUTES.find((route) => route.component === ModuleTabsShellComponent)!.data!;
      TestBed.configureTestingModule({
        imports: [ModuleTabsShellComponent],
        providers: [
          provideZonelessChangeDetection(),
          provideRouter([{ path: '**', component: BlankPage }]),
          { provide: ActivatedRoute, useValue: { data: of(data), snapshot: { data } } },
          { provide: AuthFacade, useValue: authStub() },
          { provide: MenuFilterService, useValue: menuFilterStub() },
        ],
      });
      // The header and the routed page are out of this test.
      TestBed.overrideComponent(ModuleTabsShellComponent, {
        set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
      });
      const fixture = TestBed.createComponent(ModuleTabsShellComponent);
      fixture.detectChanges();
      return fixture.componentInstance;
    }

    it('pinta «Plantillas» con las tres pestañas en orden y vuelve a Configuración', () => {
      owner = true;
      const shell = render();
      expect(shell.title()).toBe('Plantillas');
      expect(shell.icon()).toBe('file-text');
      expect(shell.backRoute()).toBe('/admin/settings');
      expect(shell.tabs().map((tab) => tab.label)).toEqual(['Formatos de impresión', 'Correo', 'WhatsApp']);
    });

    it('solo muestra las pestañas que el rol puede abrir', () => {
      permissions = ['store:social_sales:read', 'store:settings:read'];
      hiddenEntries = ['settings_print_formats'];
      expect(render().tabs().map((tab) => tab.id)).toEqual(['whatsapp']);
    });
  });
});
