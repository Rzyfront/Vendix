import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { ToastService } from '../../../../../shared/components';
import { OfficialWithholdingConcept, WithholdingConcept } from '../interfaces/withholding.interface';
import { OfficialConceptsModalComponent } from './official-concepts-modal.component';

describe('OfficialConceptsModalComponent (QUI-1208)', () => {
  const official: OfficialWithholdingConcept = {
    code: 'COMPRAS',
    name: 'Compras generales',
    rate: 0.025,
    min_uvt_threshold: 10,
    applies_to: 'purchase',
    supplier_type_filter: 'any',
    withholding_type: 'retefuente',
    effective_from: '2025-06-01',
    source_ref: 'Decreto 572 de 2025',
    source_url: 'https://dian',
  };
  const own: WithholdingConcept = {
    id: 5,
    code: 'RTE',
    name: 'Mi concepto',
    rate: 0.035,
    min_uvt_threshold: 27,
    applies_to: 'purchase',
    supplier_type_filter: 'any',
    withholding_type: 'retefuente',
    is_active: true,
    created_at: '2026-01-01',
  };

  const setup = async (concepts: WithholdingConcept[]) => {
    const api = {
      list: () => of([official]),
      follow: jasmine.createSpy('follow').and.returnValue(of({})),
      unfollow: jasmine.createSpy('unfollow').and.returnValue(of({})),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, f: string) => f } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    const fixture = TestBed.createComponent(OfficialConceptsModalComponent);
    fixture.componentRef.setInput('concepts', concepts);
    fixture.componentRef.setInput('api', api);
    await fixture.whenStable();
    return { cmp: fixture.componentInstance, api, host: fixture.nativeElement as HTMLElement };
  };

  it('abrirla no aplica nada; aceptar enlaza el concepto propio', async () => {
    const { cmp, api } = await setup([own]);
    expect(api.follow).not.toHaveBeenCalled();
    const [row] = cmp.rows();
    expect(row.value).toBe('2,5 % desde 10 UVT');
    expect(row.candidates[0].label).toBe('Mi concepto (hoy 3,5 % desde 27 UVT)');
    cmp.follow(row);
    expect(api.follow).toHaveBeenCalledOnceWith('COMPRAS', 5);
  });

  it('avisa de las compras pendientes solo a quien ya sigue un valor oficial', async () => {
    for (const [official_code, warns] of [[null, false], ['COMPRAS', true], ['OTRO', true]] as const) {
      TestBed.resetTestingModule();
      const { cmp, host } = await setup([{ ...own, official_code }]);
      expect((host.textContent ?? '').includes(cmp.pendingNotice)).toBe(warns);
    }
  });

  it('con dos conceptos posibles la persona debe elegir', async () => {
    const { cmp, api } = await setup([own, { ...own, id: 6 }]);
    cmp.follow(cmp.rows()[0]);
    expect(api.follow).not.toHaveBeenCalled();
    cmp.select('COMPRAS', 6);
    cmp.follow(cmp.rows()[0]);
    expect(api.follow).toHaveBeenCalledOnceWith('COMPRAS', 6);
  });

  it('sin concepto propio ofrece crearlo; quien lo sigue puede volver a su valor', async () => {
    const { cmp, api } = await setup([{ ...own, official_code: 'COMPRAS' }]);
    const [row] = cmp.rows();
    expect(row.followers.length).toBe(1);
    expect(row.candidates).toEqual([]);
    cmp.unfollow(row.followers[0]);
    expect(api.unfollow).toHaveBeenCalledOnceWith(5);
  });
});
