import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { CrmAdsService } from '../shared/crm-ads.service';
import { CrmSegment } from '../shared/crm-segments.interface';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmService } from '../shared/crm.service';
import { pipelineSegmentPreset } from './segment-conditions.utils';
import { SegmentFormModalComponent } from './segment-form-modal.component';

/**
 * QUI-1480. Como dueño de una tienda con varios pipelines, quiero crear un
 * segmento desde el pipeline con la condición ya puesta, y revisarlo antes de
 * guardarlo.
 */
describe('SegmentFormModalComponent desde un pipeline', () => {
  let fixture: ComponentFixture<SegmentFormModalComponent>;
  let api: jasmine.SpyObj<CrmSegmentsService>;
  const text = () => document.body.textContent ?? '';
  const button = (label: string) =>
    [...document.body.querySelectorAll('button')].find((item) => item.textContent?.includes(label))!;

  beforeEach(async () => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', [
      'segmentCities',
      'previewSegment',
      'createSegment',
    ]);
    api.segmentCities.and.returnValue(of([]));
    api.previewSegment.and.callFake((filter) => of({ count: 2, sample: [], filter }));
    api.createSegment.and.returnValue(of({ id: 9 } as CrmSegment));
    await TestBed.configureTestingModule({
      imports: [SegmentFormModalComponent],
      providers: [
        { provide: AccessGateService, useValue: { loyaltyAvailable: signal(false) } },
        provideZonelessChangeDetection(),
        { provide: CrmSegmentsService, useValue: api },
        {
          provide: CrmService,
          useValue: {
            tags: () => of([]),
            pipelines: () =>
              of([
                { id: 1, name: 'Ventas', stages: [{ id: 11, name: 'Nuevo' }] },
                { id: 2, name: 'Postventa', stages: [{ id: 21, name: 'Nuevo' }] },
              ]),
          },
        },
        { provide: CrmAdsService, useValue: { ads: () => of([]), campaigns: () => of([]) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('comma_dot'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: String,
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SegmentFormModalComponent);
    fixture.componentRef.setInput('preset', pipelineSegmentPreset({ id: 1, name: 'Ventas' }));
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
  });

  afterEach(() => fixture.destroy());

  it('abre en las condiciones, con el pipeline puesto y sin crear nada', () => {
    expect(text()).toContain('Clientes que tienen una oportunidad abierta en el pipeline «Ventas».');
    expect(document.body.querySelector('[aria-label^="Pipeline: Ventas"]')).not.toBeNull();
    expect(api.createSegment).not.toHaveBeenCalled();
  });

  it('deja sumar las ganadas y guarda con el nombre sugerido', async () => {
    const won = [...document.body.querySelectorAll('label')].find((item) => item.textContent?.includes('Ganadas'))!;
    won.querySelector('input')!.click();
    await fixture.whenStable();
    expect(text()).toContain('una oportunidad abierta o ganada');
    button('Siguiente').click();
    await fixture.whenStable();
    expect(text()).toContain('Pipeline Ventas');
    button('Guardar segmento').click();
    await fixture.whenStable();
    expect(api.createSegment).toHaveBeenCalledOnceWith({
      name: 'Pipeline Ventas',
      description: null,
      filter: {
        op: 'and',
        rules: [{ field: 'pipeline', cmp: 'eq', value: 1, statuses: ['open', 'won'] }],
      },
    });
  });

  it('muestra a qué pipeline pertenece cada etapa', async () => {
    (document.body.querySelector('[aria-label^="Condición 1"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    [...document.body.querySelectorAll('button')]
      .find((item) => item.textContent?.trim() === 'Está en una etapa del pipeline')!
      .click();
    await fixture.whenStable();
    (document.body.querySelector('[aria-label^="Etapa del pipeline"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    const details = [...document.body.querySelectorAll('[data-testid="multi-selector-option-detail"]')];
    expect(details.map((item) => item.textContent?.trim())).toEqual(['Ventas', 'Postventa']);
  });
});
