import { CUSTOM_ELEMENTS_SCHEMA, WritableSignal, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { CdkDrag, CdkDragDrop, CdkDragHandle, CdkDropList } from '@angular/cdk/drag-drop';
import { CdkScrollable, ScrollDispatcher } from '@angular/cdk/scrolling';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ConfirmationModalComponent, ModalComponent, OptionsDropdownComponent, SelectorComponent, ToastService } from '../../../../../../shared/components';
import { StoreUserLookupService } from '../../../../../../shared/services/store-user-lookup.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { CrmService } from '../shared/crm.service';
import { CRM_DEFAULT_LOST_REASONS, CrmBoard, CrmBoardStage, CrmOpportunity, CrmTag } from '../shared/crm.interface';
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

const CRM_METHODS = [
  'board',
  'tags',
  'pinPipeline',
  'moveOpportunity',
  'updateOpportunity',
  'loseOpportunity',
  'deleteOpportunity',
] as const;

/** Protected members of the board the specs need to read or drive (no public path). */
interface PipelineInternals {
  isMobile: WritableSignal<boolean>;
  isTouch: WritableSignal<boolean>;
  view: WritableSignal<string>;
  lostReason: WritableSignal<string>;
  owner(): string;
  pipelineId(): number | null;
  tagId(): number | null;
  staleOnly(): boolean;
  quickOpen(): boolean;
  quickCard(): CrmOpportunity | null;
  detailOpen(): boolean;
  segmentsCard(): CrmOpportunity | null;
  segmentsOrigin(): unknown;
  taskFormOpen(): boolean;
  loseOpen(): boolean;
  lostReasons(): string[];
  canConfigure(): boolean;
  totals(): { openCount: number; openAmount: number; weighted: number; wonCount: number };
  openQuickActions(card: CrmOpportunity): void;
  onQuickAction(action: string): void;
  onQuickStage(stageId: number): void;
  onQuickOwner(ownerId: number | null): void;
  moveTo(card: CrmOpportunity, stageId: number): void;
  confirmLose(): Promise<void>;
  load(): Promise<void>;
}

const staffLookup = (people: { id: number; name: string }[] = []) => ({
  search: jasmine.createSpy('search').and.returnValue(of(people)),
  getById: () => of(null),
});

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
  let staff: ReturnType<typeof staffLookup>;

  async function setup(pipelines = 2, tags: CrmTag[] = []): Promise<OptionsDropdownComponent> {
    staff = staffLookup([
      { id: 4, name: 'Ana Gómez' },
      { id: 5, name: 'Luis Peña' },
    ]);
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
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);
    await TestBed.configureTestingModule({
      imports: [PipelineComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: toast },
        { provide: StoreUserLookupService, useValue: staff },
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

  const component = () => fixture.componentInstance as unknown as PipelineInternals;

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
    expect(dropdown.filters()[0].options?.map((option) => option.value)).toEqual(['', 'me', '4', '5']);
    expect(dropdown.filters()[0].options?.map((option) => option.label)).toEqual([
      'Todo el equipo',
      'Mías',
      'Ana Gómez',
      'Luis Peña',
    ]);
    expect(staff.search).toHaveBeenCalledWith('', { mode: 'staff', limit: 20 });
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
    expect(staff.search).not.toHaveBeenCalled();
  });

  it('filters by the chosen team member, sending owner=<id>', async () => {
    const dropdown = await setup(2);
    dropdown.filterChange.emit({ owner: '5' });
    await fixture.whenStable();
    expect(crm.board).toHaveBeenCalledWith(jasmine.objectContaining({ owner: '5' }));
    expect(dropdown.filterValues()['owner']).toBe('5');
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
      pipeline_id: 1,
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

  it('stays on the shown pipeline after unpinning it and filtering (no jump to the default)', async () => {
    const pinnedBoard: CrmBoard = { ...board(2), pipeline: { id: 2, name: 'Pipeline 2', is_default: false }, pinned_pipeline_id: 2 };
    await setup(2);
    // Entry without pipeline_id: the backend answered with the pinned pipeline 2.
    crm.board.and.returnValue(of(pinnedBoard));
    await component().load();
    fixture.detectChanges();
    const pin = fixture.nativeElement.querySelector('[aria-label="Quitar pipeline fijado"]') as HTMLButtonElement;
    pin.click();
    await fixture.whenStable();
    expect(crm.pinPipeline).toHaveBeenCalledWith(null);
    crm.board.calls.reset();
    const dropdown = fixture.debugElement.query(By.directive(OptionsDropdownComponent)).componentInstance as OptionsDropdownComponent;
    dropdown.filterChange.emit({ stale: 'true' });
    await fixture.whenStable();
    expect(crm.board).toHaveBeenCalledWith(jasmine.objectContaining({ pipeline_id: 2, stale: 'true' }));
  });

  it('paints only the latest board answer when an older one arrives late', async () => {
    await setup(2);
    const slow = new Subject<CrmBoard>();
    const fresh: CrmBoard = { ...board(2), pipeline: { id: 2, name: 'Pipeline 2', is_default: false } };
    crm.board.and.returnValues(slow.asObservable(), of(fresh));
    const first = component().load();
    await component().load();
    slow.next(board(2));
    slow.complete();
    await first;
    expect((component() as unknown as { board(): CrmBoard }).board().pipeline.id).toBe(2);
  });

  it('disables the pin button while the request is in flight, so a double click sends one request', async () => {
    await setup(2);
    const pending = new Subject<{ pipeline_id: number | null }>();
    crm.pinPipeline.and.returnValue(pending);
    const pin = () => fixture.nativeElement.querySelector('[aria-label="Fijar este pipeline"]') as HTMLButtonElement;
    pin().click();
    fixture.detectChanges();
    expect(pin().disabled).toBeTrue();
    pin().click();
    expect(crm.pinPipeline).toHaveBeenCalledTimes(1);
    pending.next({ pipeline_id: 1 });
    pending.complete();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(
      (fixture.nativeElement.querySelector('[aria-label="Quitar pipeline fijado"]') as HTMLButtonElement).disabled,
    ).toBeFalse();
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
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<PipelineComponent>;
  let pageScroller: HTMLElement;
  let permissions: string[];

  const component = () => fixture.componentInstance as unknown as PipelineInternals;
  const host = () => fixture.nativeElement as HTMLElement;
  /** A stubbed child element, read through the inputs bound to it. */
  const stub = <T>(selector: string) => host().querySelector(selector) as unknown as HTMLElement & T;
  const stubDebug = (selector: string) => fixture.debugElement.query(By.css(selector));
  const columnTitles = (index: number) =>
    Array.from(host().querySelectorAll('.board-column')[index].querySelectorAll('[data-test="card-title"]')).map(
      (title) => title.textContent!.trim(),
    );
  const dropStages = () =>
    fixture.debugElement
      .queryAll(By.directive(CdkDropList))
      .map((list) => list.injector.get(CdkDropList).data as CrmBoardStage);
  const dropEvent = (from: CrmBoardStage, to: CrmBoardStage, currentIndex = 0) => {
    const container = { data: to };
    return {
      item: { data: from.opportunities[0] },
      container,
      previousContainer: from === to ? container : { data: from },
      previousIndex: 0,
      currentIndex,
    } as unknown as CdkDragDrop<CrmBoardStage>;
  };
  const dropOn = (stageIndex: number, event: CdkDragDrop<CrmBoardStage>) =>
    fixture.debugElement.queryAll(By.directive(CdkDropList))[stageIndex].triggerEventHandler('cdkDropListDropped', event);

  async function setup(
    options: { mobile?: boolean; board?: CrmBoard } = {},
  ): Promise<void> {
    crm = jasmine.createSpyObj<CrmService>('CrmService', [...CRM_METHODS]);
    crm.board.and.returnValue(of(options.board ?? boardWithCard()));
    crm.tags.and.returnValue(of([]));
    crm.moveOpportunity.and.returnValue(of(card()));
    crm.updateOpportunity.and.returnValue(of(card()));
    crm.deleteOpportunity.and.returnValue(of({ id: 50 }));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);
    await TestBed.configureTestingModule({
      imports: [PipelineComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: toast },
        { provide: StoreUserLookupService, useValue: staffLookup() },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            hasPermission: (permission: string) => permissions.includes(permission),
            userId: () => 7,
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
    const more = host().querySelector('[aria-label="Más acciones"]') as HTMLButtonElement;
    more.click();
    fixture.detectChanges();
    expect(component().quickOpen()).toBeTrue();
    expect(component().quickCard()?.id).toBe(50);
    expect(component().detailOpen()).toBeFalse();
    const sheet = stub<{ canTask: boolean; canManage: boolean; canAssign: boolean; canTags: boolean; anchor: HTMLElement }>(
      'app-crm-opportunity-quick-actions',
    );
    // The dropdown hangs from the «…» that was clicked.
    expect(sheet.anchor).toBe(more);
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
    expect(handle.classList).toContain('h-11');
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
    const modal = stub<{ fixedCustomer: unknown; presetOpportunityId: number }>('app-crm-task-form-modal');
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
    expect(stub<{ canTask: boolean }>('app-crm-opportunity-quick-actions').canTask).toBeFalse();
  });

  it('quick action «Agregar a segmento» opens the customer segments of that opportunity (QUI-1135)', async () => {
    permissions = ['store:crm_pipeline:read', 'store:customers:update'];
    await setup();
    component().openQuickActions(card());
    fixture.detectChanges();
    const sheet = stub<{ canSegment: boolean; canTags: boolean }>('app-crm-opportunity-quick-actions');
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
    expect(stub<{ customer: { id: number } }>('app-crm-opportunity-tags-modal').customer.id).toBe(7);
  });

  it('quick action «Asignar responsable» is offered only to see-all and updates the owner', async () => {
    await setup();
    expect(stub<{ canAssign: boolean }>('app-crm-opportunity-quick-actions').canAssign).toBeFalse();
    fixture.destroy();
    TestBed.resetTestingModule();
    permissions = ['store:crm_pipeline:manage', 'store:crm_inbox:assign'];
    await setup();
    expect(stub<{ canAssign: boolean }>('app-crm-opportunity-quick-actions').canAssign).toBeTrue();
    component().openQuickActions(card());
    stubDebug('app-crm-opportunity-quick-actions').triggerEventHandler('ownerSelected', 9);
    await fixture.whenStable();
    expect(crm.updateOpportunity).toHaveBeenCalledWith(50, { owner_user_id: 9 });
    expect(component().quickOpen()).toBeFalse();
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

  it('the lost modal uses the shared input and marks the picked reason', async () => {
    await setup({
      board: boardWithCard({}, { pipeline: { id: 1, name: 'Ventas', is_default: true, lost_reasons: ['Sin stock', 'Muy caro'] } }),
    });
    component().moveTo(card(), 11);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host().querySelector('app-input[label="Motivo de pérdida"]')).not.toBeNull();
    const chips = Array.from(host().querySelectorAll('[aria-label="Motivos sugeridos"] button')) as HTMLButtonElement[];
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual(['Sin stock', 'Muy caro']);
    chips[1].click();
    fixture.detectChanges();
    expect(component().lostReason()).toBe('Muy caro');
    expect(chips[1].getAttribute('aria-pressed')).toBe('true');
    expect(chips[0].getAttribute('aria-pressed')).toBe('false');
  });

  it('falls back to the default lost reasons when the pipeline has none', async () => {
    await setup();
    expect(component().lostReasons()).toEqual(CRM_DEFAULT_LOST_REASONS);
  });

  it('the card shows the last activity with the activity icon and a relative date', async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await setup({ board: boardWithCard({ last_activity_at: twoDaysAgo }) });
    const activity = host().querySelector('[data-test="last-activity"]') as HTMLElement;
    expect(activity.title).toBe('Última actividad');
    expect(activity.textContent).toContain('hace 2 d');
  });

  it('omits the last activity when the card has none', async () => {
    await setup();
    expect(host().querySelector('[data-test="last-activity"]')).toBeNull();
  });

  it('the card title is a keyboard-reachable button that opens the detail once', async () => {
    await setup();
    const title = host().querySelector('[data-test="card-title"]') as HTMLButtonElement;
    expect(title.tagName).toBe('BUTTON');
    expect(title.type).toBe('button');
    title.click();
    expect(component().detailOpen()).toBeTrue();
    expect(component().quickOpen()).toBeFalse();
  });

  it('the card uses the rounded-xl radius of the scale', async () => {
    await setup();
    const article = host().querySelector('article') as HTMLElement;
    expect(article.classList).toContain('rounded-xl');
    expect(article.classList).not.toContain('rounded-lg');
    expect(article.innerHTML).not.toContain('text-[10px]');
  });

  it('touch devices wider than a phone also get the drag tab instead of dragging by the whole card', async () => {
    await setup();
    expect(fixture.debugElement.queryAll(By.directive(CdkDragHandle)).length).toBe(0);
    component().isTouch.set(true);
    fixture.detectChanges();
    expect(component().isMobile()).toBeFalse();
    expect(fixture.debugElement.queryAll(By.directive(CdkDragHandle)).length).toBe(1);
    expect(host().querySelector('[aria-label="Más acciones"]')).toBeNull();
  });

  it('reloads the board when the tags modal saves', async () => {
    await setup();
    crm.board.calls.reset();
    stubDebug('app-crm-opportunity-tags-modal').triggerEventHandler('saved', undefined);
    expect(crm.board).toHaveBeenCalledTimes(1);
  });

  it('deleting a card reloads the board so the totals and the weighted value stay right', async () => {
    await setup();
    component().openQuickActions(card({ owner: { id: 7, first_name: 'Yo', last_name: null } }));
    stubDebug('app-crm-opportunity-quick-actions').triggerEventHandler('action', 'delete');
    fixture.detectChanges();
    crm.board.calls.reset();
    fixture.debugElement.query(By.directive(ConfirmationModalComponent)).triggerEventHandler('confirm', undefined);
    await fixture.whenStable();
    expect(crm.deleteOpportunity).toHaveBeenCalledWith(50);
    expect(toast.success).toHaveBeenCalledWith('Oportunidad eliminada');
    expect(crm.board).toHaveBeenCalledTimes(1);
  });

  it('an auxiliary owner cannot delete: warned, no confirmation, no request (H1)', async () => {
    await setup();
    component().openQuickActions(
      card({
        owner: { id: 4, first_name: 'Ana', last_name: null },
        assignees: [{ id: 7, first_name: 'Yo', last_name: null }],
      }),
    );
    stubDebug('app-crm-opportunity-quick-actions').triggerEventHandler('action', 'delete');
    fixture.detectChanges();
    expect(toast.warning).toHaveBeenCalledWith('Solo el responsable principal puede eliminar esta oportunidad');
    expect(fixture.debugElement.query(By.directive(ConfirmationModalComponent)).componentInstance.isOpen()).toBeFalse();
    expect(crm.deleteOpportunity).not.toHaveBeenCalled();
  });

  describe('onDrop', () => {
    const threeStages = (): CrmBoard => {
      const base = boardWithCard();
      return {
        ...base,
        stages: [
          ...base.stages,
          { ...base.stages[0], id: 12, name: 'Propuesta', opportunities: [], count: 0, total_amount: '0' },
        ],
      };
    };

    it('moves the card to the dropped stage and position', async () => {
      await setup({ board: threeStages() });
      const [from, , to] = dropStages();
      dropOn(2, dropEvent(from, to, 0));
      await fixture.whenStable();
      expect(crm.moveOpportunity).toHaveBeenCalledWith(50, { stage_id: 12, sort_order: 0 });
    });

    it('does nothing when the card is dropped where it was', async () => {
      await setup();
      const [from] = dropStages();
      dropOn(0, dropEvent(from, from, 0));
      expect(crm.moveOpportunity).not.toHaveBeenCalled();
      expect(component().loseOpen()).toBeFalse();
    });

    it('dropping on «Perdido» asks the reason first and does not move yet', async () => {
      await setup();
      const [from, lost] = dropStages();
      dropOn(1, dropEvent(from, lost));
      fixture.detectChanges();
      expect(component().loseOpen()).toBeTrue();
      expect(crm.moveOpportunity).not.toHaveBeenCalled();
    });

    it('cancelling the reason never calls moveOpportunity and leaves the card where it was', async () => {
      await setup();
      const [from, lost] = dropStages();
      dropOn(1, dropEvent(from, lost));
      fixture.detectChanges();
      fixture.debugElement
        .queryAll(By.directive(ModalComponent))
        .find((modal) => modal.componentInstance.title() === '¿Por qué se perdió?')!
        .triggerEventHandler('isOpenChange', false);
      fixture.detectChanges();
      await component().confirmLose();
      expect(component().loseOpen()).toBeFalse();
      expect(crm.moveOpportunity).not.toHaveBeenCalled();
      expect(columnTitles(0)).toEqual(['Cotización X']);
      expect(columnTitles(1)).toEqual([]);
    });

    it('a failed move puts the card back in its stage and tells the user', async () => {
      await setup({ board: threeStages() });
      crm.moveOpportunity.and.returnValue(throwError(() => new Error('falló')));
      const [from, , to] = dropStages();
      crm.board.calls.reset();
      dropOn(2, dropEvent(from, to, 0));
      await fixture.whenStable();
      fixture.detectChanges();
      expect(crm.moveOpportunity).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalled();
      expect(crm.board).toHaveBeenCalledTimes(1);
      expect(columnTitles(0)).toEqual(['Cotización X']);
      expect(columnTitles(2)).toEqual([]);
    });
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
