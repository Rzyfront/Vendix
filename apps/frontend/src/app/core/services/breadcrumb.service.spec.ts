import { TestBed } from '@angular/core/testing';
import { Router, NavigationEnd, Event } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { BreadcrumbService } from './breadcrumb.service';

describe('BreadcrumbService', () => {
  let service: BreadcrumbService;
  let titleSetSpy: jasmine.Spy;
  let routerEvents$: Subject<Event>;
  let routerStub: Partial<Router>;

  beforeEach(() => {
    routerEvents$ = new Subject<Event>();
    routerStub = {
      url: '/dashboard',
      events: routerEvents$.asObservable(),
    };
    titleSetSpy = spyOn(Title.prototype, 'setTitle');

    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: routerStub },
        BreadcrumbService,
      ],
    });

    service = TestBed.inject(BreadcrumbService);
  });

  describe('analytics 8 shells + sub-tabs (ISSUE-08)', () => {
    const analyticsExpectations: Array<{
      url: string;
      expectedTitle: string;
      expectedParent?: string;
      /** Cadena completa de padres esperada (de externo a cercano). */
      expectedParents?: string[];
    }> = [
      // Overview shell
      { url: '/admin/analytics/overview', expectedTitle: 'Resumen General' },

      // Sales shell (6 sub-tabs)
      { url: '/admin/analytics/sales', expectedTitle: 'Ventas', expectedParent: 'Analíticas', expectedParents: ['Analíticas'] },
      { url: '/admin/analytics/sales/summary', expectedTitle: 'Resumen de Ventas', expectedParent: 'Ventas', expectedParents: ['Analíticas', 'Ventas'] },
      { url: '/admin/analytics/sales/by-product', expectedTitle: 'Por Producto', expectedParent: 'Ventas', expectedParents: ['Analíticas', 'Ventas'] },
      { url: '/admin/analytics/sales/by-category', expectedTitle: 'Por Categoría', expectedParent: 'Ventas', expectedParents: ['Analíticas', 'Ventas'] },
      { url: '/admin/analytics/sales/trends', expectedTitle: 'Tendencias', expectedParent: 'Ventas', expectedParents: ['Analíticas', 'Ventas'] },
      { url: '/admin/analytics/sales/by-customer', expectedTitle: 'Por Cliente', expectedParent: 'Ventas', expectedParents: ['Analíticas', 'Ventas'] },
      { url: '/admin/analytics/sales/by-payment', expectedTitle: 'Por Método de Pago', expectedParent: 'Ventas', expectedParents: ['Analíticas', 'Ventas'] },

      // Inventory shell (5 sub-tabs)
      { url: '/admin/analytics/inventory', expectedTitle: 'Inventario', expectedParent: 'Analíticas', expectedParents: ['Analíticas'] },
      { url: '/admin/analytics/inventory/overview', expectedTitle: 'Resumen de Inventario', expectedParent: 'Analíticas', expectedParents: ['Analíticas'] },
      { url: '/admin/analytics/inventory/stock-info', expectedTitle: 'Info de Stock', expectedParent: 'Inventario', expectedParents: ['Analíticas', 'Inventario'] },
      { url: '/admin/analytics/inventory/movements', expectedTitle: 'Movimientos de Inventario', expectedParent: 'Inventario', expectedParents: ['Analíticas', 'Inventario'] },
      { url: '/admin/analytics/inventory/valuation', expectedTitle: 'Valoración', expectedParent: 'Inventario', expectedParents: ['Analíticas', 'Inventario'] },
      { url: '/admin/analytics/inventory/movement-analysis', expectedTitle: 'Análisis de Movimientos', expectedParent: 'Inventario', expectedParents: ['Analíticas', 'Inventario'] },

      // Products shell (3 sub-tabs)
      { url: '/admin/analytics/products', expectedTitle: 'Productos', expectedParent: 'Analíticas', expectedParents: ['Analíticas'] },
      { url: '/admin/analytics/products/performance', expectedTitle: 'Rendimiento', expectedParent: 'Productos', expectedParents: ['Analíticas', 'Productos'] },
      { url: '/admin/analytics/products/top-sellers', expectedTitle: 'Top Ventas', expectedParent: 'Productos', expectedParents: ['Analíticas', 'Productos'] },
      { url: '/admin/analytics/products/profitability', expectedTitle: 'Rentabilidad', expectedParent: 'Productos', expectedParents: ['Analíticas', 'Productos'] },

      // Purchases shell (2 sub-tabs)
      { url: '/admin/analytics/purchases', expectedTitle: 'Compras', expectedParent: 'Analíticas', expectedParents: ['Analíticas'] },
      { url: '/admin/analytics/purchases/summary', expectedTitle: 'Resumen de Compras', expectedParent: 'Compras', expectedParents: ['Analíticas', 'Compras'] },
      { url: '/admin/analytics/purchases/by-supplier', expectedTitle: 'Compras por Proveedor', expectedParent: 'Compras', expectedParents: ['Analíticas', 'Compras'] },

      // Customers shell (3 sub-tabs)
      { url: '/admin/analytics/customers', expectedTitle: 'Clientes', expectedParent: 'Analíticas', expectedParents: ['Analíticas'] },
      { url: '/admin/analytics/customers/summary', expectedTitle: 'Resumen de Clientes', expectedParent: 'Clientes', expectedParents: ['Analíticas', 'Clientes'] },
      { url: '/admin/analytics/customers/acquisition', expectedTitle: 'Adquisición de Clientes', expectedParent: 'Clientes', expectedParents: ['Analíticas', 'Clientes'] },
      { url: '/admin/analytics/customers/abandoned-carts', expectedTitle: 'Carritos Abandonados', expectedParent: 'Clientes', expectedParents: ['Analíticas', 'Clientes'] },

      // Reviews shell (1 sub-tab)
      { url: '/admin/analytics/reviews', expectedTitle: 'Reseñas', expectedParent: 'Analíticas', expectedParents: ['Analíticas'] },
      { url: '/admin/analytics/reviews/summary', expectedTitle: 'Resumen de Reseñas', expectedParent: 'Reseñas', expectedParents: ['Analíticas', 'Reseñas'] },

      // Financial shell (3 sub-tabs)
      { url: '/admin/analytics/financial', expectedTitle: 'Financiero', expectedParent: 'Analíticas', expectedParents: ['Analíticas'] },
      { url: '/admin/analytics/financial/profit-loss', expectedTitle: 'Ganancias y Pérdidas', expectedParent: 'Financiero', expectedParents: ['Analíticas', 'Financiero'] },
      { url: '/admin/analytics/financial/tax-summary', expectedTitle: 'Resumen de Impuestos', expectedParent: 'Financiero', expectedParents: ['Analíticas', 'Financiero'] },
      { url: '/admin/analytics/financial/refunds', expectedTitle: 'Reembolsos', expectedParent: 'Financiero', expectedParents: ['Analíticas', 'Financiero'] },
    ];

    analyticsExpectations.forEach(({ url, expectedTitle, expectedParent, expectedParents }) => {
      it(`resolves ${url} → title="${expectedTitle}"`, () => {
        // Re-create the service so the static table is populated for this test
        // (the seeded registry entries are async; the static table has the same paths)
        routerEvents$.next(new NavigationEnd(1, url, url));
        const crumb = service.breadcrumb();
        expect(crumb.current.label).toBe(expectedTitle);
        if (expectedParent) {
          expect(crumb.parent?.label).toBe(expectedParent);
        }
        if (expectedParents) {
          expect(
            crumb.parents?.map((p: { label: string }) => p.label),
          ).toEqual(expectedParents);
        }
      });
    });
  });

  describe('CRM inbox (QUI-1198)', () => {
    it('resolves /admin/customers/inbox/emails → "Clientes / Bandeja / Correos enviados"', () => {
      const url = '/admin/customers/inbox/emails';
      routerEvents$.next(new NavigationEnd(1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Correos enviados');
      expect(crumb.parent?.label).toBe('Bandeja');
      // `parent` is resolved by title and 'Clientes' also names the reports and
      // analytics entries, so the outer ancestors are not asserted here.
      expect(crumb.parents?.map((p: { label: string }) => p.label).slice(-2)).toEqual([
        'Clientes',
        'Bandeja',
      ]);
    });

    it('keeps /admin/customers/inbox → "Bandeja"', () => {
      const url = '/admin/customers/inbox';
      routerEvents$.next(new NavigationEnd(1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Bandeja');
      expect(crumb.parent?.label).toBe('Clientes');
    });
  });

  describe('CRM pipeline manager (QUI-1220)', () => {
    it('resolves /admin/customers/pipeline/manage → "Pipeline / Gestionar pipelines"', () => {
      const url = '/admin/customers/pipeline/manage';
      routerEvents$.next(new NavigationEnd(1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Gestionar pipelines');
      expect(crumb.parent?.label).toBe('Pipeline');
    });
  });

  describe('restaurant tables', () => {
    for (const [url, label] of [
      ['/admin/restaurant-ops/tables/session/42', 'Cuenta de mesa'],
      ['/admin/restaurant-ops/tables/manage', 'Gestión de mesas'],
    ]) {
      it(`resolves ${url} → "Mesas / ${label}" instead of the default`, () => {
        routerEvents$.next(new NavigationEnd(1, url, url));
        const crumb = service.breadcrumb();
        expect(crumb.current.label).toBe(label);
        expect(crumb.parent?.label).toBe('Mesas');
      });
    }

    it('keeps /admin/restaurant-ops/tables → "Restaurante / Mesas"', () => {
      const url = '/admin/restaurant-ops/tables';
      routerEvents$.next(new NavigationEnd(1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Mesas');
      expect(crumb.parent?.label).toBe('Restaurante');
    });
  });

  describe('settings de tienda (QUI-1049 P2)', () => {
    it('resolves /admin/settings/bulk-uploads → "Configuración / Historial de cargas" instead of the default', () => {
      const url = '/admin/settings/bulk-uploads';
      routerEvents$.next(new NavigationEnd(1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Historial de cargas');
      expect(crumb.parent?.label).toBe('Configuración');
    });

    it('resolves /admin/settings/imports/new → "Configuración / Importación inteligente" (u5-05)', () => {
      const url = '/admin/settings/imports/new';
      routerEvents$.next(new NavigationEnd(1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Importación inteligente');
      expect(crumb.parent?.label).toBe('Configuración');
    });

    it('resolves /admin/settings/imports/history instead of the default', () => {
      const url = '/admin/settings/imports/history';
      routerEvents$.next(new NavigationEnd(1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Historial de importaciones');
      expect(crumb.parent?.label).toBe('Configuración');
    });

    it('resolves an open import → "Configuración / Importación inteligente", without taking its two tabs (u5-03a)', () => {
      const labels = ['3f1c0e7a-9d52-4c7b-8a11-5b0d6f2e9c10', 'new', 'history'].map((child) => {
        const url = `/admin/settings/imports/${child}`;
        routerEvents$.next(new NavigationEnd(1, url, url));
        const crumb = service.breadcrumb();
        return `${crumb.parent?.label} / ${crumb.current.label}`;
      });
      expect(labels).toEqual([
        'Configuración / Importación inteligente',
        'Configuración / Importación inteligente',
        'Configuración / Historial de importaciones',
      ]);
    });

    it('keeps /admin/settings/users → "Configuración / Usuarios"', () => {
      const url = '/admin/settings/users';
      routerEvents$.next(new NavigationEnd(1, url, url));
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Usuarios');
      expect(crumb.parent?.label).toBe('Configuración');
    });
  });

  describe('Flujos children', () => {
    it('resolves /admin/workflows/insights → "Flujos / Analítica IA"', () => {
      routerEvents$.next(
        new NavigationEnd(1, '/admin/workflows/insights', '/admin/workflows/insights'),
      );
      const crumb = service.breadcrumb();
      expect(crumb.current.label).toBe('Analítica IA');
      expect(crumb.parent?.label).toBe('Flujos');
    });

    for (const [url, label] of [
      ['/admin/workflows/usage', 'Uso del plan'],
      ['/admin/workflows/audit', 'Auditoría'],
      ['/admin/workflows/exports', 'Exportación'],
      ['/admin/workflows/help', 'Ayuda'],
    ]) {
      it(`P7: resolves ${url} → "Flujos / ${label}"`, () => {
        routerEvents$.next(new NavigationEnd(1, url, url));
        const crumb = service.breadcrumb();
        expect(crumb.current.label).toBe(label);
        expect(crumb.parent?.label).toBe('Flujos');
      });
    }

    it('P7: names the tab of /super-admin/workflows-ops "Super Admin > Operación de Flujos"', () => {
      titleSetSpy.calls.reset();
      routerEvents$.next(
        new NavigationEnd(5, '/super-admin/workflows-ops', '/super-admin/workflows-ops'),
      );
      TestBed.tick();
      expect(service.breadcrumb().current.label).toBe('Operación de Flujos');
      expect(titleSetSpy).toHaveBeenCalledWith('Super Admin > Operación de Flujos | Vendix');
    });
  });

  describe('document.title sync (effect)', () => {
    it('sets title with "Padre > Hijo | Vendix" format on admin route', () => {
      // Reset spy (constructor's effect ran once at boot for the default url)
      titleSetSpy.calls.reset();

      routerEvents$.next(
        new NavigationEnd(
          2,
          '/admin/analytics/sales/by-product',
          '/admin/analytics/sales/by-product',
        ),
      );
      TestBed.tick();

      expect(titleSetSpy).toHaveBeenCalledWith(
        'Analíticas > Ventas > Por Producto | Vendix',
      );
    });

    it('uses just the tab name when there is no parent', () => {
      titleSetSpy.calls.reset();

      routerEvents$.next(new NavigationEnd(3, '/dashboard', '/dashboard'));
      TestBed.tick();

      // /dashboard has no parent in the table → "Dashboard | Vendix"
      expect(titleSetSpy).toHaveBeenCalledWith('Dashboard | Vendix');
    });

    it('does NOT call setTitle when the breadcrumb is the default fallback (no match)', () => {
      titleSetSpy.calls.reset();

      routerEvents$.next(new NavigationEnd(4, '/unknown/route', '/unknown/route'));
      TestBed.tick();

      // Guard: avoids clobbering the public store-ecommerce layout's title
      expect(titleSetSpy).not.toHaveBeenCalled();
    });
  });
});
