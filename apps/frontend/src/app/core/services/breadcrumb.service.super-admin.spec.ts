import { TestBed } from '@angular/core/testing';
import { Router, NavigationEnd, Event } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { BreadcrumbService } from './breadcrumb.service';

/**
 * Super Admin "Sistema" pages: the header and the browser tab read the
 * breadcrumb from this service, so a page missing from its table shows the
 * "Panel Principal" fallback. Kept apart from `breadcrumb.service.spec.ts`,
 * which is not in the CI Karma list.
 */
describe('BreadcrumbService · Super Admin system pages', () => {
  let service: BreadcrumbService;
  let titleSetSpy: jasmine.Spy;
  let routerEvents$: Subject<Event>;

  beforeEach(() => {
    routerEvents$ = new Subject<Event>();
    const routerStub: Partial<Router> = {
      url: '/dashboard',
      events: routerEvents$.asObservable(),
    };
    titleSetSpy = spyOn(Title.prototype, 'setTitle');

    TestBed.configureTestingModule({
      providers: [{ provide: Router, useValue: routerStub }, BreadcrumbService],
    });

    service = TestBed.inject(BreadcrumbService);
  });

  for (const [url, label] of [
    ['/super-admin/system/ai-engine', 'AI Engine'],
    ['/super-admin/system/integrations/meta-whatsapp', 'Meta / WhatsApp'],
    ['/super-admin/system/integrations/vendix-whatsapp', 'WhatsApp de Vendix'],
    ['/super-admin/system/integrations/messaging-prices', 'Precios de mensajería'],
    ['/super-admin/system/templates', 'Plantillas del sistema'],
    ['/super-admin/system/backups', 'Copias de Seguridad'],
    ['/super-admin/system/payroll-defaults', 'Parámetros de Nómina'],
    ['/super-admin/fiscal/uvt', 'UVT por año'],
    ['/super-admin/fiscal/official-table', 'Tabla oficial fiscal'],
    ['/super-admin/system/settings-sync', 'Sincronización de Settings'],
    ['/super-admin/system/notification-sounds', 'Sonidos de notificación'],
    ['/super-admin/legal-documents', 'Documentos Legales'],
    ['/super-admin/settings/shipping', 'Envíos del Sistema'],
  ]) {
    it(`names ${url} "Super Admin > ${label}" instead of "Panel Principal"`, () => {
      titleSetSpy.calls.reset();
      routerEvents$.next(new NavigationEnd(1, url, url));
      TestBed.tick();

      const crumb = service.breadcrumb();
      expect(crumb.title).toBe(label);
      expect(crumb.current.label).toBe(label);
      expect(crumb.parent?.label).toBe('Super Admin');
      expect(titleSetSpy).toHaveBeenCalledWith(`Super Admin > ${label} | Vendix`);
    });
  }

  it('keeps /admin/documents/templates/new under "Documentos > Plantillas de documentos", not Super Admin', () => {
    const url = '/admin/documents/templates/new';
    routerEvents$.next(new NavigationEnd(1, url, url));

    const crumb = service.breadcrumb();
    const labels = (crumb.parents ?? []).map((p) => p.label);
    expect(crumb.current.label).toBe('Nueva plantilla');
    expect(crumb.parent?.label).toBe('Plantillas de documentos');
    expect(labels).toContain('Documentos');
    expect(labels).not.toContain('Super Admin');
  });

  it('QUI-1199: hangs Configuración → Plantillas and its editors under «Configuración»', () => {
    const url = '/admin/settings/templates/email/12';
    routerEvents$.next(new NavigationEnd(1, url, url));
    const crumb = service.breadcrumb();
    const labels = (crumb.parents ?? []).map((p) => p.label);
    expect(crumb.current.label).toBe('Plantilla de correo');
    expect(crumb.parent?.label).toBe('Plantillas de correo');
    expect(labels).toContain('Plantillas');
    expect(labels).toContain('Configuración');

    const tab = '/admin/settings/templates/whatsapp';
    routerEvents$.next(new NavigationEnd(2, tab, tab));
    expect(service.breadcrumb().current.label).toBe('Plantillas de WhatsApp');
    expect(service.breadcrumb().parent?.label).toBe('Plantillas');
  });

  it('QUI-1199 r2 H5: the print editors (format, POS ticket, library) hang from «Formatos de impresión»', () => {
    const cases: Array<[string, string]> = [
      ['/admin/settings/templates/print/pos_sale_ticket', 'Formato de impresión'],
      ['/admin/settings/templates/print/quotation', 'Formato de impresión'],
      ['/admin/settings/templates/print/library/7', 'Plantilla de impresión'],
    ];
    cases.forEach(([url, label], index) => {
      routerEvents$.next(new NavigationEnd(index + 1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).withContext(url).toBe(label);
      expect(crumb.parent?.label).withContext(url).toBe('Formatos de impresión');
      // The super-admin table prefixes its own root; the chain that matters ends with the module.
      expect((crumb.parents ?? []).map((p) => p.label).slice(-3)).withContext(url).toEqual([
        'Configuración',
        'Plantillas',
        'Formatos de impresión',
      ]);
    });
  });

  it('QUI-1199 r2 H5: a new WhatsApp template reads «Nueva plantilla de WhatsApp», not the editor of an existing one', () => {
    const url = '/admin/settings/templates/whatsapp/new';
    routerEvents$.next(new NavigationEnd(1, url, url));
    expect(service.breadcrumb().current.label).toBe('Nueva plantilla de WhatsApp');
    expect(service.breadcrumb().parent?.label).toBe('Plantillas de WhatsApp');

    const existing = '/admin/settings/templates/whatsapp/5';
    routerEvents$.next(new NavigationEnd(2, existing, existing));
    expect(service.breadcrumb().current.label).toBe('Plantilla de WhatsApp');
  });

  it('keeps the existing /super-admin/domains entry', () => {
    const url = '/super-admin/domains';
    routerEvents$.next(new NavigationEnd(1, url, url));

    const crumb = service.breadcrumb();
    expect(crumb.current.label).toBe('Dominios');
    expect(crumb.parent?.label).toBe('Super Admin');
  });
});
