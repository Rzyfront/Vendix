import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components';
import { CrmService } from '../shared/crm.service';
import { CrmManagedPipeline, CrmStage } from '../shared/crm.interface';
import { PipelineManagerComponent } from './pipeline-manager.component';
import { StageSegmentRuleModalComponent } from './stage-segment-rule-modal.component';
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
    ]);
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
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: toast },
        { provide: AuthFacade, useValue: { isOwner: () => owner, hasPermission: () => owner } },
      ],
    })
      .overrideComponent(PipelineManagerComponent, {
        remove: { imports: [StageTemplatesModalComponent, StageSegmentRuleModalComponent] },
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
});
