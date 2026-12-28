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

  const setup = async (concepts: WithholdingConcept[], table = [official]) => {
    const api = {
      list: () => of(table),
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

  it('dice qué concepto rige en las compras de servicios', async () => {
    const of_type = (applies_to: OfficialWithholdingConcept['applies_to'], name: string) => ({
      ...own,
      applies_to,
      name,
    });
    const fees = of_type('fees', 'Mis honorarios');
    const rent = of_type('rent', 'Mi arriendo');
    const service = of_type('service', 'Mis servicios');
    const cases = [
      ['purchase', [service, fees], ''],
      ['service', [service], ''],
      ['service', [fees], 'no «Mis honorarios»'],
      ['fees', [], 'mientras no tengas un concepto de servicios'],
      ['fees', [fees], 'mientras no tengas un concepto de servicios'],
      ['fees', [service], 'usan «Mis servicios», no este valor'],
      ['rent', [service, fees], 'usan «Mis servicios», no este valor'],
      ['rent', [fees], 'También tienes «Mis honorarios»'],
      ['other', [rent], 'usan «Mi arriendo», no este valor'],
      ['fees', [{ ...service, is_active: false }], 'mientras no tengas un concepto de servicios'],
    ] as const;
    for (const [applies_to, concepts, expected] of cases) {
      TestBed.resetTestingModule();
      const { cmp, host } = await setup([...concepts], [{ ...official, applies_to }]);
      const notice = cmp.rows()[0].purchaseNotice;
      if (expected) {
        expect(notice).toContain(expected);
        expect(host.textContent).toContain(notice);
      } else {
        expect(notice).toBe('');
      }
    }
  });

  it('autorretenedora: avisa antes de aceptar que puede cambiar la autorretención de sus ventas', async () => {
    const purchase = { ...official, may_change_self_withholding: true };
    const rent = { ...purchase, code: 'ARRIENDO', name: 'Arrendamiento de inmuebles', rate: 0.035, applies_to: 'rent' };
    const compras = { ...own, name: 'Compras', official_code: 'COMPRAS', official: { ...official } };

    // Ya sigue «Compras» (2,5 % desde 10 UVT) y va a crear «Arrendamiento» con la misma base.
    const { cmp, api, host } = await setup([compras], [purchase, rent]);
    expect(api.follow).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Eres autorretenedor');
    expect(host.textContent).toContain('«Compras» (2,5 % desde 10 UVT)');
    const [purchase_row, rent_row] = Array.from(host.querySelectorAll('section'));
    expect(rent_row.textContent).toContain(cmp.selfWithholdingNotice);
    // En «Compras» no hay nada por aceptar.
    expect(purchase_row.textContent).not.toContain(cmp.selfWithholdingNotice);

    // «Compras» propio desde 27 UVT que va a seguir la tabla, con arriendo desde 10.
    TestBed.resetTestingModule();
    const other = await setup(
      [
        { ...own, name: 'Compras', rate: 0.025 },
        { ...own, id: 6, name: 'Arriendo', rate: 0.035, min_uvt_threshold: 10, applies_to: 'rent' },
      ],
      [purchase],
    );
    expect(other.host.textContent).toContain(
      '«Compras» (2,5 % desde 27 UVT), «Arriendo» (3,5 % desde 10 UVT)',
    );
    expect(other.host.querySelector('section')?.textContent).toContain(cmp.selfWithholdingNotice);
  });

  it('si no es autorretenedora no habla de autorretención', async () => {
    const { cmp, host } = await setup([own], [{ ...official, may_change_self_withholding: false }]);
    expect(host.textContent).not.toContain('autorretenedor');
    expect(host.textContent).not.toContain(cmp.selfWithholdingNotice);
  });

  it('no ofrece el concepto de salarios para una compra', async () => {
    const labor = { ...own, id: 7, code: 'RTE_SALARIOS', name: 'Salarios y pagos laborales' };
    const { cmp, api } = await setup([labor, own]);
    expect(cmp.rows()[0].candidates.map((option) => option.value)).toEqual([5]);
    cmp.follow(cmp.rows()[0]);
    expect(api.follow).toHaveBeenCalledOnceWith('COMPRAS', 5);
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

  it('si el valor oficial ya no rige, lo avisa y deja soltarlo', async () => {
    const lapsed = { ...own, official_code: 'COMPRAS', official: null };
    const { cmp, api, host } = await setup([lapsed], []);
    expect(host.textContent).toContain('«Mi concepto» sigue un valor oficial que ya no está vigente');
    expect(host.textContent).toContain('3,5 %');
    cmp.unfollow(cmp.lapsed()[0]);
    expect(api.unfollow).toHaveBeenCalledOnceWith(5);

    for (const concept of [
      { ...lapsed, is_active: false },
      { ...lapsed, official_code: null },
      { ...lapsed, official: { ...official } },
    ]) {
      TestBed.resetTestingModule();
      const { host: other } = await setup([concept], []);
      expect(other.textContent).not.toContain('ya no está vigente');
    }
  });

  it('avisa si otro concepto activo compite con el que sigue la tabla', async () => {
    const follower = { ...own, id: 6, name: 'Compras', official_code: 'COMPRAS' };
    const agro = { ...own, id: 7, name: 'Compras agrícolas' };
    for (const [concepts, warns] of [
      [[follower, agro], true],
      [[follower], false],
      [[agro], false],
      [[follower, { ...agro, supplier_type_filter: 'persona_natural' }], false],
      [[follower, { ...agro, is_active: false }], false],
    ] as Array<[WithholdingConcept[], boolean]>) {
      const { cmp, host } = await setup(concepts);
      expect(cmp.rows()[0].duplicateNotice.includes('«Compras agrícolas»')).toBe(warns);
      expect(!!host.textContent?.includes('solo se aplica uno')).toBe(warns);
      TestBed.resetTestingModule();
    }
  });
});
