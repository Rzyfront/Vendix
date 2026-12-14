import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { CdkDrag, CdkDragHandle } from '@angular/cdk/drag-drop';
import { CdkScrollable, ScrollDispatcher } from '@angular/cdk/scrolling';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { OptionsDropdownComponent, SelectorComponent, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { CrmService } from '../shared/crm.service';
import { CRM_DEFAULT_LOST_REASONS, CrmBoard, CrmOpportunity, CrmTag } from '../shared/crm.interface';
import { TaskFormModalComponent } from '../shared/task-form-modal.component';
import { OpportunityDetailModalComponent } from './opportunity-detail-modal.component';
import { OpportunityFormModalComponent } from './opportunity-form-modal.component';
import { OpportunityQuickActionsComponent } from './opportunity-quick-actions.component';
import { OpportunityTagsModalComponent } from './opportunity-tags-modal.component';
import { PipelineComponent } from './pipeline.component';
import { StageSegmentRuleModalComponent } from './stage-segment-rule-modal.component';
import { CrmCustomerSegmentsComponent } from '../shared/crm-customer-segments.component';

const STUBBED_MODALS = [
  OpportunityFormModalComponent,
  OpportunityDetailModalComponent,
  OpportunityQuickActionsComponent,
  OpportunityTagsModalComponent,
  TaskFormModalComponent,
  CrmCustomerSegmentsComponent,
  StageSegmentRuleModalComponent,
];

const CRM_METHODS = ['board', 'tags', 'pinPipeline', 'moveOpportunity', 'updateOpportunity', 'loseOpportunity'] as const;

const board = (pipelines = 2): CrmBoard => ({
  pipeline: { id: 1, name: 'Ventas', is_default: true },
  pipelines: Array.from({ length: pipelines }, (_, index) => ({
    id: index + 1,
    name: index === 0 ? 'Ventas' : `Pipeline ${index + 1}`,
    is_default: index === 0,
  })),
  pinned_pipeline_id: null,
  stages: [],
  truncated: false,
});

describe('PipelineComponent — header selector, filters and pin', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<PipelineComponent>;
  let owner = true;

  async function setup(pipelines = 2, tags: CrmTag[] = []): Promise<OptionsDropdownComponent> {
    // Desktop viewport whatever the headless window size: the dropdown holds the filters.
    if (!jasmine.isSpy(window.matchMedia)) {
      spyOn(window, 'matchMedia').and.returnValue({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as unknown as MediaQueryList);
    }
    crm = jasmine.createSpyObj<CrmService>('CrmService', [...CRM_METHODS]);
    crm.board.and.returnValue(of(board(pipelines)));
    crm.tags.and.returnValue(of(tags));
    crm.pinPipeline.and.returnValue(of({ pipeline_id: 1 }));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
    await TestBed.configureTestingModule({
      imports: [PipelineComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) } },
        { provide: AuthFacade, useValue: { isOwner: () => owner, hasPermission: () => owner } },
      ],
    })
      .overrideComponent(PipelineComponent, {
        remove: { imports: STUBBED_MODALS },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(PipelineComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.debugElement.query(By.directive(OptionsDropdownComponent)).componentInstance;
  }

  const component = () => fixture.componentInstance as any;

  beforeEach(() => (owner = true));

  it('puts the pipeline selector in the header (marking the default) and the filters in the dropdown', async () => {
    const dropdown = await setup(2, [{ id: 3, name: 'VIP', color: null, group_name: null, description: null }]);
    expect(dropdown.filters().map((filter) => filter.key)).toEqual([
      'owner',
      'tag_id',
      'source',
      'close_from',
      'close_to',
      'stale',
    ]);
    expect(dropdown.filters()[0].options?.map((option) => option.value)).toEqual(['', 'me']);
    const selector = fixture.debugElement.query(By.directive(SelectorComponent)).componentInstance as SelectorComponent;
    expect(selector.options().map((option) => option.label)).toEqual(['Ventas · Predeterminado', 'Pipeline 2']);
    expect(selector.value()).toBe(1);
    const header: HTMLElement = fixture.nativeElement.querySelector('[slot="header"]');
    expect(header.textContent).toContain('Predeterminado');
    expect(header.textContent).not.toContain('Plantillas de etapas');
    expect(dropdown.actions()).toEqual([]);
  });

  it('omits the owner filter without see-all and the tag filter without store tags', async () => {
    owner = false;
    const dropdown = await setup(1);
    expect(dropdown.filters().map((filter) => filter.key)).toEqual(['source', 'close_from', 'close_to', 'stale']);
  });

  it('reloads the board with tag_id, source, close_from, close_to and stale when filters change', async () => {
    const dropdown = await setup(2);
    expect(dropdown.filterValues()).toEqual({
      owner: null,
      tag_id: null,
      source: null,
      close_from: null,
      close_to: null,
      stale: null,
    });
    dropdown.filterChange.emit({
      owner: 'me',
      tag_id: '3',
      source: 'whatsapp',
      close_from: '2026-12-01',
      close_to: '2026-12-31',
      stale: 'true',
    });
    await fixture.whenStable();
    expect(crm.board).toHaveBeenCalledWith({
      pipeline_id: undefined,
      owner: 'me',
      q: undefined,
      tag_id: 3,
      source: 'whatsapp',
      close_from: '2026-12-01',
      close_to: '2026-12-31',
      stale: 'true',
    });
    dropdown.clearAllFilters.emit();
    expect(component().owner()).toBe('');
    expect(component().tagId()).toBeNull();
    expect(component().staleOnly()).toBeFalse();
  });

  it('switches pipeline from the header selector', async () => {
    await setup(2);
    fixture.debugElement.query(By.directive(SelectorComponent)).triggerEventHandler('valueChange', 2);
    await fixture.whenStable();
    expect(component().pipelineId()).toBe(2);
    expect(crm.board).toHaveBeenCalledWith(jasmine.objectContaining({ pipeline_id: 2 }));
  });

  it('pins the shown pipeline with pinPipeline and unpins it on a second click', async () => {
    await setup(2);
    const pin = () => fixture.nativeElement.querySelector('[aria-label="Fijar este pipeline"], [aria-label="Quitar pipeline fijado"]') as HTMLButtonElement;
    expect(pin().getAttribute('aria-pressed')).toBe('false');
    pin().click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(crm.pinPipeline).toHaveBeenCalledWith(1);
    expect(toast.success).toHaveBeenCalled();
    expect(pin().getAttribute('aria-pressed')).toBe('true');
    pin().click();
    await fixture.whenStable();
    expect(crm.pinPipeline).toHaveBeenCalledWith(null);
  });

  it('links «Gestionar pipelines» to the manager only for who can configure', async () => {
    await setup(2);
    const link = fixture.nativeElement.querySelector('[slot="header"] a') as HTMLAnchorElement;
    expect(link.textContent).toContain('Gestionar');
    expect(link.getAttribute('href')).toBe('/admin/customers/pipeline/manage');
    fixture.destroy();
    TestBed.resetTestingModule();
    owner = false;
    await setup(2);
    expect(fixture.nativeElement.querySelector('[slot="header"] a')).toBeNull();
  });

  it('gives the board air under the card header', async () => {
    await setup(2);
    const row: HTMLElement = fixture.nativeElement.querySelector('[cdkDropListGroup]');
    expect(row.parentElement!.classList).toContain('pt-6');
  });
});

const card = (overrides: Partial<CrmOpportunity> = {}): CrmOpportunity => ({
  id: 50,
  title: 'Cotización X',
  amount: '1000',
  currency: 'COP',
  status: 'open',
  probability: 20,
  pipeline_id: 1,
  stage_id: 10,
  stage: null,
  customer: { id: 7, first_name: 'Carla', last_name: 'Ruiz' },
  owner: null,
  quotation: null,
  order_id: null,
  expected_close_date: null,
  won_at: null,
  lost_at: null,
  lost_reason: null,
  sort_order: 0,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
  ...overrides,
});

const boardWithCard = (cardOverrides: Partial<CrmOpportunity> = {}, extra: Partial<CrmBoard> = {}): CrmBoard => ({
  ...board(1),
  stages: [
    {
      id: 10,
      pipeline_id: 1,
      name: 'Prospecto',
      kind: 'open',
      probability: 20,
      color: null,
      count: 1,
      total_amount: '1000',
      weighted_amount: '200',
      stale_count: 1,
      opportunities: [card(cardOverrides)],
    },
    {
      id: 11,
      pipeline_id: 1,
      name: 'Perdido',
      kind: 'lost',
      probability: 0,
      color: null,
      count: 0,
      total_amount: '0',
      opportunities: [],
    },
  ],
  ...extra,
});

describe('PipelineComponent — board cards', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let fixture: ComponentFixture<PipelineComponent>;
  let pageScroller: HTMLElement;
  let permissions: string[];

  const component = () => fixture.componentInstance as any;
  const host = () => fixture.nativeElement as HTMLElement;

  async function setup(
    options: { mobile?: boolean; board?: CrmBoard } = {},
  ): Promise<void> {
    crm = jasmine.createSpyObj<CrmService>('CrmService', [...CRM_METHODS]);
    crm.board.and.returnValue(of(options.board ?? boardWithCard()));
    crm.tags.and.returnValue(of([]));
    crm.moveOpportunity.and.returnValue(of(card()));
    crm.updateOpportunity.and.returnValue(of(card()));
    await TestBed.configureTestingModule({
      imports: [PipelineComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            hasPermission: (permission: string) => permissions.includes(permission),
          },
        },
      ],
    })
      .overrideComponent(PipelineComponent, {
        remove: { imports: STUBBED_MODALS },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    // The admin layout scrolls a <main>, not the window.
    pageScroller = document.createElement('main');
    pageScroller.style.cssText = 'display:block;height:200px;overflow-y:auto';
    document.body.appendChild(pageScroller);
    fixture = TestBed.createComponent(PipelineComponent);
    pageScroller.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await fixture.whenStable();
    component().isMobile.set(!!options.mobile);
    fixture.detectChanges();
  }

  beforeEach(() => {
    permissions = ['store:crm_pipeline:manage', 'store:crm_tasks:manage'];
  });

  afterEach(() => {
    fixture?.destroy();
    pageScroller?.remove();
  });

  it('desktop: drags from the whole card with no handle, and shows the «…» button', async () => {
    await setup();
    expect(fixture.debugElement.queryAll(By.directive(CdkDragHandle)).length).toBe(0);
    expect(fixture.debugElement.queryAll(By.directive(CdkDrag)).length).toBe(1);
    expect(host().querySelector('[aria-label="Más acciones"]')).toBeTruthy();
  });

  it('desktop: «…» opens the quick actions without opening the detail', async () => {
    await setup();
    (host().querySelector('[aria-label="Más acciones"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component().quickOpen()).toBeTrue();
    expect(component().quickCard().id).toBe(50);
    expect(component().detailOpen()).toBeFalse();
    const sheet = host().querySelector('app-crm-opportunity-quick-actions') as any;
    expect(sheet.canTask).toBeTrue();
    expect(sheet.canManage).toBeTrue();
    expect(sheet.canAssign).toBeFalse(); // not see-all
    expect(sheet.canTags).toBeFalse(); // no store:customers:update
  });

  it('mobile: only a slim tab on top of the card is the drag handle, a full-height strip is gone', async () => {
    await setup({ mobile: true });
    const handles = fixture.debugElement.queryAll(By.directive(CdkDragHandle));
    expect(handles.length).toBe(1);
    const handle = handles[0].nativeElement as HTMLElement;
    expect(handle.getAttribute('aria-label')).toBe('Acciones de Cotización X');
    expect(handle.classList).toContain('touch-none');
    expect(handle.classList).toContain('w-full');
    expect(handle.classList).not.toContain('w-11');
    expect(handles[0].injector.get(CdkDrag)).toBe(
      fixture.debugElement.query(By.directive(CdkDrag)).injector.get(CdkDrag),
    );
    expect(host().querySelector('[aria-label="Más acciones"]')).toBeNull();
    expect(host().querySelector('select[aria-label="Mover a"]')).toBeNull();
  });

  it('mobile: tapping the tab (no drag) opens the quick actions, not the detail', async () => {
    await setup({ mobile: true });
    (host().querySelector('[cdkDragHandle]') as HTMLElement).click();
    expect(component().quickOpen()).toBeTrue();
    expect(component().detailOpen()).toBeFalse();
  });

  it('keeps a touch on the tab from the page pull-to-refresh, but not a touch elsewhere', async () => {
    await setup({ mobile: true });
    const reached: EventTarget[] = [];
    pageScroller.addEventListener('touchstart', (event) => reached.push(event.target!));
    const touch = (target: Element) => {
      const point = new Touch({ identifier: 1, target, clientX: 10, clientY: 10 });
      target.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          touches: [point],
          targetTouches: [point],
          changedTouches: [point],
        }),
      );
    };
    touch(host().querySelector('[cdkDragHandle]')!);
    expect(reached.length).toBe(0);
    touch(host().querySelector('article a')!);
    expect(reached.length).toBe(1);
  });

  it('shows neither tab nor «…» without any permission to act on a card', async () => {
    permissions = [];
    await setup({ mobile: true });
    expect(fixture.debugElement.queryAll(By.directive(CdkDragHandle)).length).toBe(0);
    component().isMobile.set(false);
    fixture.detectChanges();
    expect(host().querySelector('[aria-label="Más acciones"]')).toBeNull();
  });

  it('auto-scrolls the stages row, every column and the page while dragging', async () => {
    await setup();
    const row = host().querySelector('[cdkDropListGroup]') as HTMLElement;
    expect(fixture.debugElement.query(By.css('[cdkDropListGroup]')).injector.get(CdkScrollable)).toBeTruthy();
    const list = host().querySelector('[cdkDropList]') as HTMLElement;
    expect(list.classList).toContain('overflow-y-auto');
    const ancestors = TestBed.inject(ScrollDispatcher)
      .getAncestorScrollContainers(list)
      .map((scrollable) => scrollable.getElementRef().nativeElement);
    expect(ancestors).toContain(row);
    expect(ancestors).toContain(pageScroller);
  });

  it('stops registering the page scroller when the board is destroyed', async () => {
    await setup();
    const dispatcher = TestBed.inject(ScrollDispatcher);
    const isPage = () =>
      Array.from(dispatcher.scrollContainers.keys()).some(
        (scrollable) => scrollable.getElementRef().nativeElement === pageScroller,
      );
    expect(isPage()).toBeTrue();
    fixture.destroy();
    expect(isPage()).toBeFalse();
  });

  it('the column header shows count, total, weighted value and stale count', async () => {
    await setup();
    const column = host().querySelector('.board-column') as HTMLElement;
    expect(column.textContent).toContain('Prospecto');
    expect(column.querySelector('[data-test="stage-totals"]')!.textContent).toContain('1000');
    expect(column.querySelector('[data-test="stage-totals"]')!.textContent).toContain('pond. 200');
    expect(column.querySelector('[data-test="stale-count"]')!.textContent).toContain('1');
  });

  it('the card shows days in stage with warning style when stale, indicators and next task', async () => {
    await setup({
      board: boardWithCard({
        is_stale: true,
        days_in_stage: 12,
        pending_tasks: 2,
        attachments_count: 3,
        products: [{ id: 1, name: 'Mesa', sku: null }],
        source: 'whatsapp',
        owner: { id: 4, first_name: 'Ana', last_name: 'Gómez' },
        next_task: { id: 9, title: 'Llamar', due_at: '2026-12-20T10:00:00Z' },
      }),
    });
    const days = host().querySelector('[data-test="days-in-stage"]') as HTMLElement;
    expect(days.textContent).toContain('12 d');
    expect(days.style.color).toContain('var(--color-warning)');
    expect(host().querySelector('[data-test="pending-tasks"]')!.textContent).toContain('2');
    expect(host().querySelector('[data-test="attachments"]')!.textContent).toContain('3');
    expect(host().querySelector('[data-test="products"]')!.textContent).toContain('1');
    expect(host().querySelector('[data-test="next-task"]')!.textContent).toContain('Llamar');
    expect(host().querySelector('[data-test="card-people"]')!.textContent).toContain('AG');
    expect(host().querySelector('article')!.textContent).toContain('WhatsApp');
  });

  it('uses the server totals for the stats when present', async () => {
    await setup({
      board: boardWithCard({}, { totals: { open_count: 7, open_amount: '5000', weighted_amount: '900' } }),
    });
    expect(component().totals()).toEqual({ openCount: 7, openAmount: 5000, weighted: 900, wonCount: 0 });
  });

  it('quick action «Crear tarea» opens the task form for the card customer and opportunity', async () => {
    await setup();
    component().openQuickActions(card());
    component().onQuickAction('task');
    fixture.detectChanges();
    expect(component().quickOpen()).toBeFalse();
    expect(component().detailOpen()).toBeFalse();
    expect(component().taskFormOpen()).toBeTrue();
    const modal = host().querySelector('app-crm-task-form-modal') as any;
    expect(modal.fixedCustomer).toEqual({ id: 7, first_name: 'Carla', last_name: 'Ruiz' });
    expect(modal.presetOpportunityId).toBe(50);
  });

  it('reloads the board after a task is saved', async () => {
    await setup();
    crm.board.calls.reset();
    fixture.debugElement.query(By.css('app-crm-task-form-modal')).triggerEventHandler('saved', {});
    expect(crm.board).toHaveBeenCalledTimes(1);
  });

  it('reloads the board when the detail modal reports a change', async () => {
    await setup();
    crm.board.calls.reset();
    fixture.debugElement.query(By.css('app-crm-opportunity-detail-modal')).triggerEventHandler('changed', undefined);
    expect(crm.board).toHaveBeenCalledTimes(1);
  });

  it('hides task creation in the sheet without the tasks permission', async () => {
    permissions = ['store:crm_pipeline:manage'];
    await setup();
    component().openQuickActions(card());
    fixture.detectChanges();
    expect((host().querySelector('app-crm-opportunity-quick-actions') as any).canTask).toBeFalse();
  });

  it('quick action «Agregar a segmento» opens the customer segments of that opportunity (QUI-1135)', async () => {
    permissions = ['store:crm_pipeline:read', 'store:customers:update'];
    await setup();
    component().openQuickActions(card());
    fixture.detectChanges();
    const sheet = host().querySelector('app-crm-opportunity-quick-actions') as any;
    expect(sheet.canSegment).toBeTrue();
    expect(sheet.canTags).toBeTrue();
    component().onQuickAction('segment');
    fixture.detectChanges();
    expect(component().segmentsCard()?.id).toBe(card().id);
    expect(component().segmentsOrigin()).toEqual({ source: 'pipeline', opportunity_id: card().id });
  });

  it('quick action «Etiquetas» opens the tags modal for the card customer', async () => {
    permissions = ['store:crm_pipeline:read', 'store:customers:update'];
    await setup();
    component().openQuickActions(card());
    component().onQuickAction('tags');
    fixture.detectChanges();
    expect((host().querySelector('app-crm-opportunity-tags-modal') as any).customer.id).toBe(7);
  });

  it('quick action «Asignar responsable» updates the owner and only for see-all', async () => {
    await setup();
    component().openQuickActions(card());
    expect(component().canConfigure()).toBeFalse();
    component().onQuickOwner(9);
    await fixture.whenStable();
    expect(crm.updateOpportunity).toHaveBeenCalledWith(50, { owner_user_id: 9 });
  });

  it('quick action «Cambiar etapa» moves the card, and a lost stage asks the reason first', async () => {
    await setup();
    component().openQuickActions(card());
    component().onQuickStage(11);
    expect(component().loseOpen()).toBeTrue();
    expect(crm.moveOpportunity).not.toHaveBeenCalled();
  });

  it('the lost modal offers the pipeline reasons and requires one before moving', async () => {
    await setup({
      board: boardWithCard({}, { pipeline: { id: 1, name: 'Ventas', is_default: true, lost_reasons: ['Sin stock', 'Muy caro'] } }),
    });
    component().moveTo(card(), 11);
    fixture.detectChanges();
    expect(component().lostReasons()).toEqual(['Sin stock', 'Muy caro']);
    await component().confirmLose();
    expect(crm.moveOpportunity).not.toHaveBeenCalled();
    component().lostReason.set('Sin stock');
    await component().confirmLose();
    expect(crm.moveOpportunity).toHaveBeenCalledWith(50, { stage_id: 11, lost_reason: 'Sin stock' });
  });

  it('falls back to the default lost reasons when the pipeline has none', async () => {
    await setup();
    expect(component().lostReasons()).toEqual(CRM_DEFAULT_LOST_REASONS);
  });

  it('the list view adds Origen and Días en etapa columns', async () => {
    await setup();
    component().view.set('list');
    fixture.detectChanges();
    const headers = Array.from(host().querySelectorAll('th')).map((th) => th.textContent!.trim());
    expect(headers).toContain('Origen');
    expect(headers).toContain('Días en etapa');
  });
});
