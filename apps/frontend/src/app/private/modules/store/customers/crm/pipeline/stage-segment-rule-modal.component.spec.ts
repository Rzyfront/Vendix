import { CUSTOM_ELEMENTS_SCHEMA, Signal, WritableSignal, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { CrmService } from '../shared/crm.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmStage } from '../shared/crm.interface';
import { StageSegmentRuleModalComponent } from './stage-segment-rule-modal.component';

interface Internals {
  addId: WritableSignal<number | null>;
  removeId: WritableSignal<number | null>;
  addOptions: Signal<{ value: string | number; label: string }[]>;
  sameSegment: Signal<boolean>;
  save(): Promise<void>;
}

const STAGE: CrmStage = {
  id: 102,
  pipeline_id: 1,
  name: 'Negociación',
  kind: 'open',
  probability: 50,
  color: null,
  on_enter_add_segment_id: 3,
  on_enter_remove_segment_id: null,
};

describe('StageSegmentRuleModalComponent — automatic segmentation of a stage (QUI-1135)', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let fixture: ComponentFixture<StageSegmentRuleModalComponent>;
  const internals = () => fixture.componentInstance as unknown as Internals;

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    await fixture.whenStable();
  }

  beforeEach(async () => {
    crm = jasmine.createSpyObj<CrmService>('CrmService', ['updateStageSegmentRule']);
    crm.updateStageSegmentRule.and.callFake((id: number, body) => of({ ...STAGE, id, ...body }));
    await TestBed.configureTestingModule({
      imports: [StageSegmentRuleModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmService, useValue: crm },
        {
          provide: CrmSegmentsService,
          useValue: {
            segments: () =>
              of([
                { id: 3, name: 'Negociando', is_dynamic: false },
                { id: 4, name: 'Prospectos', is_dynamic: true },
              ]),
          },
        },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    })
      .overrideComponent(StageSegmentRuleModalComponent, {
        set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(StageSegmentRuleModalComponent);
    fixture.componentRef.setInput('stage', STAGE);
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    await settle();
  });

  it('opens with the saved rule and «Apagado» as the first choice', () => {
    expect(internals().addId()).toBe(3);
    expect(internals().removeId()).toBeNull();
    expect(internals().addOptions().map((option) => option.label)).toEqual([
      'Apagado',
      'Negociando (manual)',
      'Prospectos',
    ]);
  });

  it('saves add and remove, and closes', async () => {
    const saved: CrmStage[] = [];
    fixture.componentInstance.saved.subscribe((stage) => saved.push(stage));
    internals().removeId.set(4);
    await internals().save();
    expect(crm.updateStageSegmentRule).toHaveBeenCalledOnceWith(102, {
      on_enter_add_segment_id: 3,
      on_enter_remove_segment_id: 4,
    });
    expect(saved.length).toBe(1);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('«Apagado» in both turns the rule off', async () => {
    internals().addId.set(null);
    await internals().save();
    expect(crm.updateStageSegmentRule).toHaveBeenCalledOnceWith(102, {
      on_enter_add_segment_id: null,
      on_enter_remove_segment_id: null,
    });
  });

  it('the same segment to add and remove cannot be saved', async () => {
    internals().removeId.set(3);
    expect(internals().sameSegment()).toBeTrue();
    await internals().save();
    expect(crm.updateStageSegmentRule).not.toHaveBeenCalled();
  });
});
