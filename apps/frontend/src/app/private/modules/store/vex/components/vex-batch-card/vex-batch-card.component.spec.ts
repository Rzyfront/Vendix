import { NgTemplateOutlet } from '@angular/common';
import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';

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
import { VexChatStore } from '../../state/vex-chat.store';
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
          imports: [
            IconComponent,
            ButtonComponent,
            NgTemplateOutlet,
            VexResponsibilityNoticeComponent,
          ],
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

  // QUI-1209: un paso con decenas de productos no puede tapar el resumen.
  it('hasta 6 cambios se ven de una; con más, el detalle queda plegado', async () => {
    const withChanges = (count: number) => {
      const step = batchStep(1);
      step.preview.changes = Array.from({ length: count }, (_, i) => ({
        field: `p${i}`,
        label: `Producto ${i}`,
        from: 'IVA 19 %',
        to: 'Exento',
      }));
      return batch([step]);
    };
    const short = await render(withChanges(6));
    expect(short.querySelector('details')).toBeNull();
    expect(short.textContent).toContain('Producto 5');

    const long = await render(withChanges(7));
    const details = long.querySelector('details');
    expect(details?.open).toBeFalse();
    expect(details?.querySelector('summary')?.textContent).toContain('Ver detalle (7)');
    expect(details?.querySelectorAll('strong').length).toBe(7);
  });

  it('lote ya aplicado: el aviso no se repite', async () => {
    const el = await render(batch([batchStep(1, 'strict')], 'applied'));
    expect(notice(el)).toBeNull();
  });
});

describe('VexBatchCardComponent · continuación automática (QUI-1295)', () => {
  function setup(overrides: {
    initial?: VexWriteBatch;
    approveResult?: { batch: VexWriteBatch; replayed: boolean };
    rejectResult?: { batch: VexWriteBatch; replayed: boolean };
  }) {
    const initial =
      overrides.initial ?? batch([batchStep(1), batchStep(2)], 'proposed');
    const api = {
      getBatch: jasmine.createSpy('getBatch').and.returnValue(of(initial)),
      approveBatch: jasmine
        .createSpy('approveBatch')
        .and.returnValue(
          of(
            overrides.approveResult ?? {
              batch: { ...initial, conversation_id: 445, status: 'applied' },
              replayed: false,
            },
          ),
        ),
      rejectBatch: jasmine
        .createSpy('rejectBatch')
        .and.returnValue(
          of(
            overrides.rejectResult ?? {
              batch: { ...initial, conversation_id: 445, status: 'rejected' },
              replayed: false,
            },
          ),
        ),
    };
    const toast = {
      error: jasmine.createSpy('error'),
      warning: jasmine.createSpy('warning'),
      info: jasmine.createSpy('info'),
    };
    const chatStore = {
      continueBatchDecision: jasmine.createSpy('continueBatchDecision'),
      decisionStarted: jasmine.createSpy('decisionStarted'),
      decisionEnded: jasmine.createSpy('decisionEnded'),
    };
    TestBed.configureTestingModule({
      imports: [VexBatchCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VexApiService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: VexChatStore, useValue: chatStore },
      ],
    })
      .overrideComponent(VexBatchCardComponent, {
        set: {
          imports: [IconComponent, ButtonComponent, VexResponsibilityNoticeComponent],
          schemas: [NO_ERRORS_SCHEMA],
        },
      });
    const fixture = TestBed.createComponent(VexBatchCardComponent);
    fixture.componentRef.setInput('block', {
      block_id: 'blk-1',
      kind: 'write_batch',
      spec: {},
      data: {
        batch_id: 'b-1',
        goal: initial.goal,
        part_index: 1,
        part_total: 1,
        step_count: initial.steps.length,
      },
    } as unknown as VexUiBlock);
    fixture.detectChanges();
    return { fixture, api, toast, chatStore };
  }

  it('al aprobar notifica a VexChatStore para continuar el turno', () => {
    const { fixture, chatStore } = setup({});
    (fixture.componentInstance as any).approve();
    expect(chatStore.continueBatchDecision).toHaveBeenCalledOnceWith(
      'b-1',
      'approved',
      445,
    );
  });

  it('mientras se aplica, el chat sabe que Vex sigue trabajando aunque se cierre', () => {
    const { fixture, api, chatStore } = setup({});
    const answer = new Subject<{ batch: VexWriteBatch; replayed: boolean }>();
    api.approveBatch.and.returnValue(answer);
    (fixture.componentInstance as any).approve();
    expect(chatStore.decisionStarted).toHaveBeenCalledOnceWith('b-1');
    fixture.destroy();
    expect(chatStore.decisionEnded).not.toHaveBeenCalled();
    expect(chatStore.continueBatchDecision).not.toHaveBeenCalled();
  });

  it('al cancelar notifica a VexChatStore con decisión rejected', () => {
    const { fixture, chatStore } = setup({});
    (fixture.componentInstance as any).reject();
    expect(chatStore.continueBatchDecision).toHaveBeenCalledOnceWith(
      'b-1',
      'rejected',
      445,
    );
  });

  it('si los datos cambiaron mientras esperaba, dice ese motivo y no que venció', () => {
    const message = 'Los datos cambiaron mientras esto esperaba.';
    const stale = {
      ...batch([batchStep(1)], 'expired'),
      summary: { applied: 0, failed: 0, unknown: 0, skipped: 0, message },
    } as unknown as VexWriteBatch;
    const { fixture, toast } = setup({
      approveResult: { batch: stale, replayed: true },
    });
    (fixture.componentInstance as any).approve();
    fixture.detectChanges();
    expect(toast.warning).toHaveBeenCalledWith(message);
    const shown = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(shown.split(message).length).toBe(2);
    expect(shown).not.toContain(VEX_COPY.blocks.write_batch.expired);
    expect(shown).not.toContain(VEX_COPY.blocks.write_batch.counts(0, 0, 0));
  });

  it('una tarjeta vencida o replayed informa y no reactiva la continuación', () => {
    const expired = batch([batchStep(1)], 'expired');
    const { fixture, chatStore, toast } = setup({
      approveResult: { batch: expired, replayed: true },
    });
    (fixture.componentInstance as any).approve();
    expect(chatStore.continueBatchDecision).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(VEX_COPY.blocks.write_batch.expired);
  });
});
