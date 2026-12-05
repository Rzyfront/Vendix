import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type {
  VexFiscalResponsibility,
  VexUiBlock,
  VexWriteBatch,
  VexWriteBatchStep,
} from '../../models/vex.models';
import { VexApiService } from '../../services/vex-api.service';
import { VEX_COPY } from '../../vex-copy';
import { VexResponsibilityNoticeComponent } from '../vex-responsibility-notice/vex-responsibility-notice.component';
import { VexBatchCardComponent } from './vex-batch-card.component';

/** FV0 · TV0.2: the batch card shows the notice only for fiscal/accounting steps. */
function batchStep(
  order: number,
  level?: VexFiscalResponsibility,
): VexWriteBatchStep {
  return {
    step_id: `s${order}`,
    order,
    tool: 'update_puc_account',
    label: `Cuenta ${order}`,
    preview: {
      status: 'ok',
      target: `Cuenta 1305${order}`,
      changes: [{ field: 'name', label: 'Nombre', from: 'A', to: 'B' }],
      domain: 'accounting',
      ...(level ? { fiscalResponsibility: level } : {}),
    },
    compensable: true,
    can_undo: false,
    status: 'pending',
  };
}

function batch(steps: VexWriteBatchStep[], status: VexWriteBatch['status'] = 'proposed'): VexWriteBatch {
  return {
    id: 'b-1',
    goal: 'Ajustar cuentas',
    status,
    part_index: 1,
    part_total: 1,
    step_count: steps.length,
    steps,
    summary: null,
    undo_until: null,
    expires_at: '2099-01-01T00:00:00Z',
  };
}

describe('VexBatchCardComponent · aviso de responsabilidad (TV0.2)', () => {
  let fixture: ComponentFixture<VexBatchCardComponent>;
  let current: VexWriteBatch;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [VexBatchCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VexApiService, useValue: { getBatch: () => of(current) } },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
      ],
    })
      .overrideComponent(VexBatchCardComponent, {
        set: {
          imports: [IconComponent, ButtonComponent, VexResponsibilityNoticeComponent],
          schemas: [NO_ERRORS_SCHEMA],
        },
      })
      .compileComponents();
  });

  async function render(b: VexWriteBatch): Promise<HTMLElement> {
    current = b;
    fixture = TestBed.createComponent(VexBatchCardComponent);
    fixture.componentRef.setInput('block', {
      block_id: 'blk-1',
      kind: 'write_batch',
      spec: {},
      data: { batch_id: 'b-1', goal: b.goal, part_index: 1, part_total: 1, step_count: b.steps.length },
    } as unknown as VexUiBlock);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const notice = (el: HTMLElement) =>
    el.querySelector<HTMLElement>(
      `[role="note"][aria-label="${VEX_COPY.responsibility.label}"]`,
    );

  it('lote contable: aviso base antes de aprobar', async () => {
    const el = await render(batch([batchStep(1, 'standard'), batchStep(2, 'standard')]));
    expect(notice(el)?.textContent).toContain(VEX_COPY.responsibility.standard);
  });

  it('lote con un paso fiscal: aviso reforzado', async () => {
    const el = await render(batch([batchStep(1, 'standard'), batchStep(2, 'strict')]));
    expect(notice(el)?.dataset['level']).toBe('strict');
    expect(notice(el)?.textContent).toContain(VEX_COPY.responsibility.strict);
  });

  it('lote sin escrituras fiscales: sin aviso', async () => {
    const el = await render(batch([batchStep(1), batchStep(2)]));
    expect(notice(el)).toBeNull();
  });

  it('lote ya aplicado: el aviso no se repite', async () => {
    const el = await render(batch([batchStep(1, 'strict')], 'applied'));
    expect(notice(el)).toBeNull();
  });
});
