import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { WorkflowAiDef } from '../../../../../../../../shared/workflows/contract/workflow-contract';
import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import { StageAiToolsComponent } from './stage-ai-tools.component';
import { AiToolsHolder } from './stage-ai-tools.utils';

const BASE: WorkflowAiDef = { task: 'draft', instructions: 'Responde', inputs: ['asunto'], outputs: ['respuesta'] };

describe('StageAiToolsComponent (QUI-1225)', () => {
  let fixture: ComponentFixture<StageAiToolsComponent>;
  let emitted: AiToolsHolder[];

  async function render(ai: WorkflowAiDef) {
    await TestBed.configureTestingModule({
      imports: [StageAiToolsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => p === 'store:expenses:create' },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(StageAiToolsComponent);
    fixture.componentRef.setInput('ai', ai);
    emitted = [];
    fixture.componentInstance.aiChange.subscribe((next) => emitted.push(next));
    await fixture.whenStable();
  }
  const el = () => fixture.nativeElement as HTMLElement;

  it('without tools says the AI only reads and writes fields, and offers to add one', async () => {
    await render(BASE);
    expect(el().querySelector('[data-testid="ai-tools-empty"]')?.textContent).toContain('Sin herramientas');
    expect(el().textContent).toContain('Agregar herramienta');
    expect(el().textContent).not.toContain('Tope de llamadas');
  });

  it('shows each tool with its mode and warns when the publisher would lack its permission', async () => {
    await render({
      ...BASE,
      tools: [
        { capability: 'vendix.expense.create', mode: 'auto' },
        { capability: 'vendix.crm_task.create', mode: 'ask' },
      ],
    });
    const rows = el().querySelectorAll('[data-testid="ai-tool-row"]');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('Crear gasto');
    expect(rows[0].querySelector('[data-testid="ai-tool-blocked"]')).toBeNull();
    expect(rows[1].querySelector('[data-testid="ai-tool-blocked"]')?.textContent).toContain('store:crm_tasks:manage');
    expect(el().textContent).toContain('Tope de llamadas por ejecución');
  });

  it('adds a tool in «Pide permiso», changes its mode and removes it', async () => {
    await render(BASE);
    const cmp = fixture.componentInstance;
    cmp.add('vendix.expense.create');
    expect(emitted.at(-1)?.tools).toEqual([{ capability: 'vendix.expense.create', mode: 'ask' }]);

    fixture.componentRef.setInput('ai', emitted.at(-1));
    cmp.setMode('vendix.expense.create', 'auto');
    expect(emitted.at(-1)?.tools).toEqual([{ capability: 'vendix.expense.create', mode: 'auto' }]);
    cmp.setMode('vendix.expense.create', 'siempre');
    expect(emitted.length).toBe(2);

    cmp.remove('vendix.expense.create');
    expect(emitted.at(-1)).toEqual(BASE);
  });

  it('H10 · in «Responder con IA» a read saved in «Pide permiso» asks to pick another mode', async () => {
    await render({ ...BASE, tools: [{ capability: 'vendix.catalog.search_products', mode: 'ask' }] });
    expect(el().querySelector('[data-testid="ai-tool-mode-invalid"]')).toBeNull();
    fixture.componentRef.setInput('conversation', true);
    await fixture.whenStable();
    expect(el().querySelector('[data-testid="ai-tool-mode-invalid"]')?.textContent).toContain(
      'Las consultas no piden permiso',
    );
    fixture.componentInstance.setMode('vendix.catalog.search_products', 'ask');
    expect(emitted.length).toBe(0);
    fixture.componentInstance.setMode('vendix.catalog.search_products', 'auto');
    expect(emitted.at(-1)?.tools).toEqual([{ capability: 'vendix.catalog.search_products', mode: 'auto' }]);
  });

  it('H2 · only «Responder con IA» offers the reads «del cliente del chat»', async () => {
    await render(BASE);
    const offered = () => fixture.componentInstance.addOptions().map((o) => o.value);
    expect(offered()).not.toContain('vendix.customer.balance');
    expect(offered()).toContain('vendix.order.create');
    fixture.componentRef.setInput('conversation', true);
    expect(offered()).toContain('vendix.customer.balance');
  });
});
