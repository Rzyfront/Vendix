import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of, throwError } from 'rxjs';
import { provideMockStore } from '@ngrx/store/testing';
import { AICostReportPanelComponent } from './ai-cost-report-panel.component';
import {
  applyPricingPerMillion,
  pricingPerMillion,
} from './ai-engine-config-modal.component';
import { AIEngineService } from '../services/ai-engine.service';
import { ToastService } from '../../../../../shared/components/index';
import { AICostReport, AICostRow } from '../interfaces';

const row = (label: string, cost: number, extra: Partial<AICostRow> = {}): AICostRow => ({
  key: label,
  label,
  detail: null,
  calls: 2,
  total_tokens: 1500,
  cost_usd: cost,
  unpriced_calls: 0,
  ...extra,
});

const REPORT: AICostReport = {
  date_from: '2026-11-01T05:00:00.000Z',
  date_to: '2026-12-01T04:59:59.999Z',
  totals: {
    calls: 12,
    prompt_tokens: 9000,
    completion_tokens: 1000,
    cache_tokens: 500,
    total_tokens: 10500,
    cost_usd: 0.04,
    unpriced_calls: 1,
  },
  by_store: [row('Tienda Centro', 0.03, { detail: 'Tech Solutions' }), row('Plataforma (sin tienda)', 0.01)],
  by_model: [row('deepseek/deepseek-v4-flash', 0.04)],
  by_tool: [row('generate_product_description', 0.002, { unpriced_calls: 1 })],
  by_agent: [row('Vex', 0.03, { detail: 'vex_agent' })],
  by_flow: [row('Clasificar pedidos', 0.001, { detail: 'Tienda Centro' })],
};

/** T5 (R21, R27): reporte de costos interno en Súper Admin → AI Engine. */
describe('AICostReportPanelComponent (T5)', () => {
  let service: jasmine.SpyObj<AIEngineService>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(async () => {
    service = jasmine.createSpyObj<AIEngineService>('AIEngineService', ['getCostReport']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning', 'info']);
    await TestBed.configureTestingModule({
      imports: [AICostReportPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore(),
        { provide: AIEngineService, useValue: service },
        { provide: ToastService, useValue: toast },
      ],
    }).compileComponents();
  });

  async function render() {
    const fixture = TestBed.createComponent(AICostReportPanelComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }

  const tableRows = (el: HTMLElement) =>
    Array.from(el.querySelectorAll('[data-testid="cost-table"] tbody tr')).map((tr) =>
      (tr.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );

  it('carga los últimos 30 días y muestra totales y el desglose por tienda', async () => {
    service.getCostReport.and.returnValue(of(REPORT));
    const fixture = await render();
    const el: HTMLElement = fixture.nativeElement;

    const query = service.getCostReport.calls.mostRecent().args[0]!;
    const days = (new Date(query.date_to!).getTime() - new Date(query.date_from!).getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(31); // 30 días atrás + el día de hoy completo

    expect(el.querySelector('[data-testid="total-cost"]')?.textContent).toContain('US$');
    expect(el.querySelector('[data-testid="total-tokens"]')?.textContent).toMatch(/10.500/);
    const rows = tableRows(el);
    expect(rows.length).toBe(2);
    expect(rows[0]).toContain('Tienda Centro');
    expect(rows[0]).toContain('Tech Solutions');
    expect(rows[0]).toContain('75 %');
  });

  it('cambia entre tienda, modelo, herramienta, agente o app y flujo', async () => {
    service.getCostReport.and.returnValue(of(REPORT));
    const fixture = await render();
    const el: HTMLElement = fixture.nativeElement;
    const cases: Array<[string, string]> = [
      ['model', 'deepseek/deepseek-v4-flash'],
      ['tool', 'generate_product_description'],
      ['agent', 'Vex'],
      ['flow', 'Clasificar pedidos'],
    ];
    for (const [key, label] of cases) {
      fixture.componentInstance.breakdown.set(key as any);
      fixture.detectChanges();
      expect(tableRows(el)[0]).toContain(label);
    }
    // La herramienta con llamadas sin precio lo avisa.
    fixture.componentInstance.breakdown.set('tool');
    fixture.detectChanges();
    expect(tableRows(el)[0]).toContain('1 sin precio');
  });

  it('si falla la carga avisa con un toast', async () => {
    service.getCostReport.and.returnValue(throwError(() => new Error('500')));
    const fixture = await render();
    expect(toast.error).toHaveBeenCalledWith('No se pudo cargar el reporte de costos');
    expect(fixture.componentInstance.report()).toBeNull();
  });
});

describe('Precio por modelo en la config del motor (T5, R21)', () => {
  it('muestra settings.pricing por millón de tokens', () => {
    expect(
      pricingPerMillion({ pricing: { input_per_1k: 0.00027, output_per_1k: 0.0011, speech_per_1k_chars: 0.06 } }),
    ).toEqual({
      price_input_per_m: 0.27,
      price_output_per_m: 1.1,
      price_speech_per_m: 60,
    });
    expect(pricingPerMillion({})).toEqual({ price_input_per_m: null, price_output_per_m: null, price_speech_per_m: null });
    expect(pricingPerMillion(undefined)).toEqual({ price_input_per_m: null, price_output_per_m: null, price_speech_per_m: null });
  });

  it('guarda por 1k tokens y conserva las tarifas de caché', () => {
    const settings: Record<string, any> = { thinking: false, pricing: { cache_read_per_1k: 0.00007 } };
    applyPricingPerMillion(settings, 0.27, '1.1');
    expect(settings['pricing']).toEqual({
      cache_read_per_1k: 0.00007,
      input_per_1k: 0.00027,
      output_per_1k: 0.0011,
    });
    expect(settings['thinking']).toBe(false);
  });

  it('la tarifa de la voz se guarda por 1k caracteres y solo cambia si el campo se muestra', () => {
    const settings: Record<string, any> = {};
    applyPricingPerMillion(settings, null, null, '60');
    expect(settings['pricing']).toEqual({ speech_per_1k_chars: 0.06 });
    applyPricingPerMillion(settings, null, null);
    expect(settings['pricing']).toEqual({ speech_per_1k_chars: 0.06 });
    applyPricingPerMillion(settings, null, null, null);
    expect(settings['pricing']).toBeUndefined();
  });

  it('campos vacíos quitan la tarifa y un pricing vacío se elimina', () => {
    const settings: Record<string, any> = { pricing: { input_per_1k: 1, output_per_1k: 2 } };
    applyPricingPerMillion(settings, null, '');
    expect(settings['pricing']).toBeUndefined();
  });
});
