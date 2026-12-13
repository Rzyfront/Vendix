import { TestBed } from '@angular/core/testing';
import { Router, NavigationEnd, Event } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { BreadcrumbService } from './breadcrumb.service';

/**
 * A2 (impuestos-venta): the accounting super-tab `/admin/accounting/taxes` is
 * «Retenciones y declaraciones». Its children look their parent up by title,
 * so renaming the parent must keep every child chain resolving to it.
 */
describe('BreadcrumbService · Retenciones y declaraciones', () => {
  let service: BreadcrumbService;
  let routerEvents$: Subject<Event>;

  beforeEach(() => {
    routerEvents$ = new Subject<Event>();
    const routerStub: Partial<Router> = {
      url: '/dashboard',
      events: routerEvents$.asObservable(),
    };
    spyOn(Title.prototype, 'setTitle');

    TestBed.configureTestingModule({
      providers: [{ provide: Router, useValue: routerStub }, BreadcrumbService],
    });

    service = TestBed.inject(BreadcrumbService);
  });

  function navigate(url: string) {
    routerEvents$.next(new NavigationEnd(1, url, url));
    return service.breadcrumb();
  }

  it('titles /admin/accounting/taxes «Retenciones y declaraciones» under Contabilidad', () => {
    const crumb = navigate('/admin/accounting/taxes');

    expect(crumb.title).toBe('Retenciones y declaraciones');
    expect(crumb.current.label).toBe('Retenciones y declaraciones');
    expect(crumb.parent?.label).toBe('Contabilidad');
  });

  for (const [url, title] of [
    ['/admin/accounting/taxes/withholding', 'Retención en la fuente'],
    ['/admin/accounting/taxes/withholding/concepts', 'Conceptos de retención'],
    ['/admin/accounting/taxes/withholding/calculations', 'Retenciones calculadas'],
    ['/admin/accounting/taxes/exogenous', 'Info Exógena'],
    ['/admin/accounting/taxes/ica', 'ICA Municipal'],
  ] as const) {
    it(`resolves the parent of ${url} to «Retenciones y declaraciones»`, () => {
      const crumb = navigate(url);

      expect(crumb.current.label).toBe(title);
      expect(crumb.parent?.label).toBe('Retenciones y declaraciones');
      const labels = (crumb.parents ?? []).map((p) => p.label);
      expect(labels).toContain('Contabilidad');
      expect(labels).not.toContain('Impuestos');
    });
  }

  it('never shows «Retenciones › Retenciones» on the withholding page', () => {
    const crumb = navigate('/admin/accounting/taxes/withholding');

    expect(crumb.current.label).not.toBe('Retenciones');
  });
});
