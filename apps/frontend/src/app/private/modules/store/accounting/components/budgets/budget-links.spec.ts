import { Type, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Route, Router, convertToParamMap } from '@angular/router';
import { EMPTY, of } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';
import { accountingRoutes } from '../../accounting.routes';
import { AccountingService } from '../../services/accounting.service';
import { BudgetCreateModalComponent } from './budget-create-modal/budget-create-modal.component';
import { BudgetEditorComponent } from './budget-editor/budget-editor.component';
import { BudgetListComponent } from './budget-list/budget-list.component';
import { BudgetVarianceComponent } from './budget-variance/budget-variance.component';

/** Los enlaces de Presupuestos salían a `/store/accounting/…`, que no existe. */
describe('Presupuestos: cada enlace abre una pantalla que existe', () => {
  let navigate: jasmine.Spy;

  const open = <T>(component: Type<T>, params: Record<string, string> = {}): T => {
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    const budget = of({ data: { id: 5, lines: [] } });
    TestBed.overrideComponent(component, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Router, useValue: { navigate } },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap(params), params } } },
        { provide: ToastService, useValue: { show: () => undefined, success: () => undefined, error: () => undefined } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
        { provide: PanelHistoryService, useValue: {} },
        {
          provide: AccountingService,
          useValue: new Proxy({}, { get: (_t, name) => () => (name === 'createBudget' ? budget : EMPTY) }),
        },
      ],
    });
    return TestBed.createComponent(component).componentInstance;
  };

  /** La ruta interna de Contabilidad que atiende el enlace. */
  const target = (): Route | undefined => {
    const [, app, module, ...rest] = navigate.calls.mostRecent().args[0].join('/').split('/');
    expect([app, module]).toEqual(['admin', 'accounting']);
    const find = (routes: Route[], parts: string[]): Route | undefined => {
      for (const route of routes) {
        const own = (route.path ?? '').split('/').filter(Boolean);
        if (own.length > parts.length || !own.every((p, i) => p.startsWith(':') || p === parts[i])) continue;
        const left = parts.slice(own.length);
        const child = route.children ? find(route.children, left) : undefined;
        if (child || (!left.length && !route.children)) return child ?? route;
      }
      return undefined;
    };
    return find(accountingRoutes, rest);
  };

  it('la lista abre el editor y la comparación', () => {
    const page = open(BudgetListComponent);
    page.onEdit({ id: 5 } as Parameters<typeof page.onEdit>[0]);
    expect(target()?.path).toBe(':budgetId/editor');
    page.onVariance({ id: 5 } as Parameters<typeof page.onVariance>[0]);
    expect(target()?.path).toBe(':budgetId/variance');
  });

  it('el editor y la comparación se enlazan entre sí', () => {
    open(BudgetEditorComponent, { budgetId: '5' }).goToVariance();
    expect(target()?.path).toBe(':budgetId/variance');
    TestBed.resetTestingModule();
    open(BudgetVarianceComponent, { budgetId: '5' }).goToEditor();
    expect(target()?.path).toBe(':budgetId/editor');
  });

  it('crear un presupuesto abre su editor', () => {
    const page = open(BudgetCreateModalComponent);
    spyOnProperty(page.form, 'invalid').and.returnValue(false);
    page.onSubmit();
    expect(target()?.path).toBe(':budgetId/editor');
  });
});
