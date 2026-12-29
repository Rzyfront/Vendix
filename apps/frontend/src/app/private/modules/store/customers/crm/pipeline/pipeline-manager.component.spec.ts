import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { By } from '@angular/platform-browser';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { EmptyStateComponent, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { CrmService } from '../shared/crm.service';
import { CrmManagedPipeline, CrmStage } from '../shared/crm.interface';
import { PipelineManagerComponent } from './pipeline-manager.component';
import { StageSegmentRuleModalComponent } from './stage-segment-rule-modal.component';
import { SegmentFormModalComponent } from '../segments/segment-form-modal.component';
import { StageTemplatesModalComponent } from './stage-templates-modal.component';

const stage = (id: number, name: string, kind: CrmStage['kind'] = 'open', active = true): CrmStage => ({
  id,
  pipeline_id: 1,
  name,
  kind,
  probability: null,
  color: null,
  sort_order: id,
  is_active: active,
});

const pipeline = (id: number, name: string, extra: Partial<CrmManagedPipeline> = {}): CrmManagedPipeline => ({
  id,
  name,
  is_default: false,
  stages: [stage(id * 10 + 1, 'Nuevo'), stage(id * 10 + 2, 'Propuesta'), stage(id * 10 + 3, 'Ganado', 'won')],
  sort_order: id,
  is_archived: false,
  lost_reasons: [],
  open_count: 0,
  ...extra,
});

describe('PipelineManagerComponent', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<PipelineManagerComponent>;
  let owner = true;
  let rows: CrmManagedPipeline[];

  const component = () => fixture.componentInstance as any;

  async function setup(): Promise<void> {
    crm = jasmine.createSpyObj<CrmService>('CrmService', [
      'managedPipelines',
      'updatePipeline',
      'reorderPipelines',
      'reorderStages',
      'updateStage',
      'createStage',
    ]);
    const anyStage = stage(1, 'Nuevo');
    crm.updateStage.and.returnValue(of(anyStage));
    crm.createStage.and.returnValue(of(anyStage));
    crm.managedPipelines.and.callFake(() => of(rows));
    crm.updatePipeline.and.returnValue(of(rows[0]));
    crm.reorderPipelines.and.returnValue(of(rows));
    crm.reorderStages.and.returnValue(of(rows[0]));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    await TestBed.configureTestingModule({
      imports: [PipelineManagerComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (value: number) => String(value) } },
        { provide: AuthFacade, useValue: { isOwner: () => owner, hasPermission: () => owner } },
      ],
    })
      .overrideComponent(PipelineManagerComponent, {
        remove: { imports: [StageTemplatesModalComponent, StageSegmentRuleModalComponent, SegmentFormModalComponent] },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(PipelineManagerComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(() => {
    owner = true;
    rows = [pipeline(1, 'Ventas', { is_default: true, open_count: 3 }), pipeline(2, 'Proyectos')];
  });

  it('loads the managed pipelines and selects the default one', async () => {
    await setup();
    expect(crm.managedPipelines).toHaveBeenCalledTimes(1);
    expect(component().pipelines().map((p: CrmManagedPipeline) => p.name)).toEqual(['Ventas', 'Proyectos']);
    expect(component().selectedId()).toBe(1);
  });

  it('QUI-1480: «Crear segmento» opens the form with the condition and a suggested name', async () => {
    await setup();
    const buttons = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('[aria-label="Crear segmento"]'),
    ];
    // The selected pipeline and its three stages.
    expect(buttons.length).toBe(4);
    buttons[0].click();
    expect(component().segmentOpen()).toBeTrue();
    expect(component().segmentPreset()).toEqual({
      name: 'Pipeline Ventas',
      filter: { op: 'and', rules: [{ field: 'pipeline', cmp: 'eq', value: 1 }] },
    });
    buttons[1].click();
    expect(component().segmentPreset().name).toBe('Ventas · Nuevo');
    expect(component().segmentPreset().filter.rules).toEqual([{ field: 'stage', cmp: 'eq', value: 11 }]);
  });

  it('sends every pipeline id when reordering', async () => {
    await setup();
    await component().dropPipeline({ previousIndex: 0, currentIndex: 1 });
    expect(crm.reorderPipelines).toHaveBeenCalledOnceWith([2, 1]);
  });

  it('sends every stage id (inactive included) when reordering stages', async () => {
    rows[0].stages.push(stage(14, 'Vieja', 'open', false));
    await setup();
    await component().dropStage({ previousIndex: 0, currentIndex: 1 });
    expect(crm.reorderStages).toHaveBeenCalledOnceWith(1, [12, 11, 13, 14]);
  });

  it('blocks archiving the default pipeline and one with open opportunities', async () => {
    rows[1].open_count = 2;
    await setup();
    expect(component().archiveBlockedReason(rows[0])).toBeTruthy();
    expect(component().archiveBlockedReason(rows[1])).toBeTruthy();
    expect(component().archiveBlockedReason(pipeline(3, 'Libre'))).toBeNull();
  });

  it('filters stages by name', async () => {
    await setup();
    component().stageSearch.set('prop');
    expect(component().visibleStages().map((s: CrmStage) => s.name)).toEqual(['Propuesta']);
    expect(component().canReorderStages()).toBeFalse();
  });

  it('marks a pipeline as default through updatePipeline', async () => {
    await setup();
    await component().setDefault(rows[1]);
    expect(crm.updatePipeline).toHaveBeenCalledOnceWith(2, { is_default: true });
    expect(toast.success).toHaveBeenCalled();
  });

  it('is read-only without configure permission', async () => {
    owner = false;
    await setup();
    expect(component().canConfigure()).toBeFalse();
    expect(component().headerActions()).toEqual([]);
  });

  it('editing a stage without color does not send one unless the user picks it', async () => {
    await setup();
    const s = rows[0].stages[0];
    component().openEditStage(s);
    expect(component().stageColor()).toBeNull();
    expect(component().stagePreviewColor()).toBe('var(--color-primary)');
    // The picker echoes the color it displays on init: not a user pick.
    component().onStageColor('#3b82f6');
    expect(component().stageColor()).toBeNull();
    component().stageStaleDays.set(5);
    await component().saveStage();
    const body = crm.updateStage.calls.mostRecent().args[1] as Record<string, unknown>;
    expect('color' in body).toBeFalse();
    expect(body['stale_after_days']).toBe(5);

    component().openEditStage(s);
    component().onStageColor('#FF0000');
    await component().saveStage();
    expect(crm.updateStage.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ color: '#FF0000' }));
  });

  it('rejects a decimal stage probability before calling the API', async () => {
    await setup();
    component().openEditStage(rows[0].stages[0]);
    component().stageProbability.set('12.5');
    expect(component().stageError()).toContain('entero entre 0 y 100');
    await component().saveStage();
    expect(crm.updateStage).not.toHaveBeenCalled();
    component().stageProbability.set('40');
    expect(component().stageError()).toBeNull();
  });

  it('previews the color of the kind for a won stage without color', async () => {
    await setup();
    component().openEditStage(rows[0].stages[2]);
    expect(component().stagePreviewColor()).toBe('var(--color-success)');
  });

  it('reloads from the error state and creates from the empty state', async () => {
    await setup();
    crm.managedPipelines.and.returnValue(throwError(() => new Error('boom')));
    await component().load();
    fixture.detectChanges();
    const callsBefore = crm.managedPipelines.calls.count();
    const empty = fixture.debugElement.query(By.directive(EmptyStateComponent));
    empty.componentInstance.retry.emit();
    expect(crm.managedPipelines.calls.count()).toBe(callsBefore + 1);
    // Let the retried (still failing) load settle before the next answer.
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));

    crm.managedPipelines.and.returnValue(of([]));
    await component().load();
    fixture.detectChanges();
    const emptyList = fixture.debugElement.query(By.directive(EmptyStateComponent));
    expect(emptyList.componentInstance.mode()).toBe('empty');
    expect(emptyList.componentInstance.showActionButton()).toBeTrue();
    emptyList.componentInstance.actionClick.emit();
    expect(component().templatesOpen()).toBeTrue();
  });

  it('hides the create action of the empty state in read-only mode', async () => {
    owner = false;
    rows = [];
    await setup();
    const empty = fixture.debugElement.query(By.directive(EmptyStateComponent));
    expect(empty.componentInstance.showActionButton()).toBeFalse();
  });
});
