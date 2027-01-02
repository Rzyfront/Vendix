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
  const rowsEl = () => Array.from(el().querySelectorAll<HTMLElement>('[data-testid="ai-tool-row"]'));
  const modeButtons = (row: HTMLElement) =>
    Array.from(row.querySelectorAll<HTMLButtonElement>('[data-testid="ai-tool-mode"] button'));
  async function toggle(row: HTMLElement) {
    row.querySelector<HTMLButtonElement>('[data-testid="ai-tool-toggle"]')!.click();
    await fixture.whenStable();
  }

  it('without tools says the AI only reads and writes fields, and offers to add one', async () => {
    await render(BASE);
    expect(el().querySelector('[data-testid="ai-tools-empty"]')?.textContent).toContain('Sin herramientas');
    expect(el().querySelector('[data-testid="ai-tools-add"]')?.textContent).toContain('Buscar una función del catálogo…');
    expect(el().querySelector('button[aria-label="Agregar herramienta"]')?.textContent).toContain('Agregar');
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
    const rows = rowsEl();
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('Crear gasto');
    expect(rows[0].querySelector('[data-testid="ai-tool-blocked-flag"]')).toBeNull();
    expect(rows[1].querySelector('[data-testid="ai-tool-blocked-flag"]')?.textContent).toContain('Revisar');
    await toggle(rows[1]);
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

  it('QUI-1557 · the mode is in sight and changes from the row without opening it', async () => {
    await render({ ...BASE, tools: [{ capability: 'vendix.expense.create', mode: 'ask' }] });
    const buttons = modeButtons(rowsEl()[0]);
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['Pide permiso', 'La usa sola', 'No la usa']);
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
    buttons[1].click();
    expect(emitted.at(-1)?.tools).toEqual([{ capability: 'vendix.expense.create', mode: 'auto' }]);
    fixture.componentRef.setInput('ai', emitted.at(-1));
    await fixture.whenStable();
    expect(modeButtons(rowsEl()[0]).map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    expect(el().querySelector('[data-testid="ai-tool-detail"]')).toBeNull();
  });

  it('QUI-1557 · touching a row opens its detail, one at a time, and touching it again closes it', async () => {
    await render({
      ...BASE,
      max_tool_calls: 7,
      tools: [
        { capability: 'vendix.expense.create', mode: 'ask' },
        { capability: 'vendix.catalog.search_products', mode: 'auto' },
      ],
    });
    const details = () => el().querySelectorAll('[data-testid="ai-tool-detail"]');
    expect(details().length).toBe(0);
    await toggle(rowsEl()[0]);
    expect(details()[0].textContent).toContain('una persona la aprueba');
    expect(details()[0].querySelector('[data-testid="ai-tool-calls"]')?.textContent).toContain(
      'Tope de llamadas por ejecución: 7',
    );
    await toggle(rowsEl()[1]);
    expect(details().length).toBe(1);
    expect(rowsEl()[1].querySelector('[data-testid="ai-tool-read-only"]')?.textContent).toContain('Solo consulta');
    await toggle(rowsEl()[1]);
    expect(details().length).toBe(0);
  });

  it('QUI-1557 · «Agregar» opens the catalog and the trash removes the tool', async () => {
    await render({ ...BASE, tools: [{ capability: 'vendix.expense.create', mode: 'ask' }] });
    // Attached, so the click also reaches the document (where the selector closes itself).
    document.body.appendChild(el());
    Array.from(el().querySelectorAll<HTMLButtonElement>('button[aria-label="Agregar herramienta"]')).at(-1)!.click();
    await fixture.whenStable();
    expect(el().querySelector('input[placeholder="Buscar por nombre o categoría"]')).not.toBeNull();
    el().querySelector<HTMLButtonElement>('[data-testid="ai-tool-remove"]')!.click();
    expect(emitted.at(-1)).toEqual(BASE);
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
