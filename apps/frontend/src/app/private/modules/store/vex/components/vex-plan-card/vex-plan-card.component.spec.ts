import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import type {
  VexFiscalResponsibility,
  VexPlanProposal,
  VexPlanStep,
} from '../../models/vex.models';
import { VEX_COPY } from '../../vex-copy';
import { VexResponsibilityNoticeComponent } from '../vex-responsibility-notice/vex-responsibility-notice.component';
import { VexPlanCardComponent } from './vex-plan-card.component';

/**
 * FV0 · TV0.2 (R1, R8 · RV0.2): the confirmation card of a fiscal or
 * accounting change shows the responsibility notice (reinforced on `strict`);
 * any other change shows nothing.
 */
function step(
  level?: VexFiscalResponsibility,
  partial: Partial<VexPlanStep> = {},
): VexPlanStep {
  return {
    step_id: 's1',
    tool: 'void_journal_entry',
    summary: 'Anular el asiento AS-000123',
    preview: {
      status: 'ok',
      target: 'Asiento AS-000123',
      changes: [{ field: 'status', label: 'Estado', from: 'Contabilizado', to: 'Anulado' }],
      ...(level ? { fiscalResponsibility: level } : {}),
    },
    irreversible: false,
    status: 'pending',
    ...partial,
  };
}

function plan(steps: VexPlanStep[]): VexPlanProposal {
  return { plan_id: 'p-1', title: 'Plan', steps, status: 'proposed' };
}

describe('VexPlanCardComponent · aviso de responsabilidad (TV0.2)', () => {
  let fixture: ComponentFixture<VexPlanCardComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [VexPlanCardComponent],
      providers: [provideZonelessChangeDetection()],
    })
      .overrideComponent(VexPlanCardComponent, {
        set: {
          imports: [IconComponent, ButtonComponent, VexResponsibilityNoticeComponent],
          schemas: [NO_ERRORS_SCHEMA],
        },
      })
      .compileComponents();
    fixture = TestBed.createComponent(VexPlanCardComponent);
  });

  async function render(p: VexPlanProposal): Promise<HTMLElement> {
    fixture.componentRef.setInput('plan', p);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  const notice = (el: HTMLElement) =>
    el.querySelector<HTMLElement>(
      `[role="note"][aria-label="${VEX_COPY.responsibility.label}"]`,
    );

  it('cambio contable: muestra el aviso base', async () => {
    const el = await render(plan([step('standard')]));
    expect(notice(el)?.textContent).toContain(VEX_COPY.responsibility.standard);
    expect(notice(el)?.dataset['level']).toBe('standard');
  });

  it('cambio fiscal: muestra el aviso reforzado', async () => {
    const el = await render(plan([step('strict')]));
    expect(notice(el)?.textContent).toContain(VEX_COPY.responsibility.strict);
    expect(notice(el)?.dataset['level']).toBe('strict');
    expect(notice(el)?.className).toContain('text-error');
  });

  it('cambio no fiscal (o consulta): no muestra aviso', async () => {
    const el = await render(plan([step(undefined, { tool: 'update_product_price' })]));
    expect(notice(el)).toBeNull();
    expect(el.textContent).not.toContain(VEX_COPY.responsibility.standard);
    expect(el.textContent).not.toContain(VEX_COPY.responsibility.strict);
  });

  it('plan con varios pasos: gana el aviso reforzado', async () => {
    const el = await render(
      plan([step('standard'), step('strict', { step_id: 's2' })]),
    );
    expect(notice(el)?.dataset['level']).toBe('strict');
  });

  it('el aviso no nombra a Vexi ni muestra ids internos', () => {
    for (const text of [VEX_COPY.responsibility.standard, VEX_COPY.responsibility.strict]) {
      expect(text).not.toMatch(/vexi/i);
      expect(text).not.toMatch(/#\d|\bid\b/i);
    }
  });
});
