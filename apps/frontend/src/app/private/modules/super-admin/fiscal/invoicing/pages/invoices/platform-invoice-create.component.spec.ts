import { FormControl } from '@angular/forms';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';

import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { PlatformInvoicingStore } from '../../platform-invoicing.store';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';

import {
  PLATFORM_EXTERNAL_EMAIL_VALIDATORS,
  PlatformInvoiceCreateComponent,
  calculateDianDv,
} from './platform-invoice-create.component';
import { platformAcquirerMissing } from '../../utils/platform-invoice-draft-mapping';

/**
 * Humo de compilación: importar la página obliga a Karma a compilarla en AOT
 * con chequeo de plantillas (chip de perfil con su ayuda en popover, resumen
 * lateral pegajoso, resumen del adquiriente, búsqueda por NIT, faltantes para
 * emitir y escáner IA).
 */
describe('PlatformInvoiceCreateComponent', () => {
  it('compila la página', () => {
    expect(PlatformInvoiceCreateComponent).toBeTruthy();
  });

  it('calcula el DV DIAN (módulo 11)', () => {
    expect(calculateDianDv('900123456')).toBe('8');
    expect(calculateDianDv('')).toBe('');
  });

  describe('correo del adquiriente (external_email)', () => {
    const control = (value: string) => new FormControl(value, PLATFORM_EXTERNAL_EMAIL_VALIDATORS);

    it('es obligatorio', () => {
      expect(control('').hasError('required')).toBeTrue();
    });

    it('exige formato', () => {
      expect(control('compras@').hasError('email')).toBeTrue();
      expect(control('compras@andina').hasError('email')).toBeTrue();
      expect(control('compras@andina.co').valid).toBeTrue();
      // El payload viaja recortado: los espacios alrededor no lo invalidan.
      expect(control('  compras@andina.co ').valid).toBeTrue();
    });

    it('no exime al consumidor final: la plataforma siempre factura a un adquiriente identificado', () => {
      // Con el genérico 222222222222 el correo sigue siendo obligatorio.
      expect(control('').invalid).toBeTrue();
      expect(
        platformAcquirerMissing({ external_tax_id: '222222222222', external_email: '' }).some(
          (m) => m.field === 'external_email',
        ),
      ).toBeTrue();
    });

    it('control inválido ⇔ faltante para emitir (Emitir nunca cae en el error genérico)', () => {
      for (const email of ['', 'compras@', 'a@b..co', 'compras@andina', 'compras@andina.co']) {
        const listed = platformAcquirerMissing({ external_email: email }).some(
          (m) => m.field === 'external_email',
        );
        expect(control(email).invalid).withContext(`«${email}»`).toBe(listed);
      }
    });
  });
});

/**
 * Render real de la página (dependencias de red con HttpTestingController sin
 * responder): sección de acciones sólida con sus variantes y la entrada de
 * FacturIA sin «borrador».
 */
describe('PlatformInvoiceCreateComponent · resumen y FacturIA (render)', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PlatformInvoiceCreateComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({}),
        PlatformInvoicingStore,
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            format: (value: number) => `$${value}`,
          },
        },
      ],
    }).compileComponents();
  });

  const render = () => {
    const fixture = TestBed.createComponent(PlatformInvoiceCreateComponent);
    fixture.detectChanges();
    return fixture;
  };

  it('las acciones viven en una sección sólida con outline / outline-danger', () => {
    const fixture = render();
    const section = (fixture.nativeElement as HTMLElement).querySelector(
      'section[data-testid="platform-invoice-actions"]',
    );
    expect(section).not.toBeNull();
    expect(section!.className).toContain('rounded-2xl');
    expect(section!.className).toContain('bg-surface');

    const variantOf = (label: string) =>
      fixture.debugElement
        .queryAll(By.directive(ButtonComponent))
        .filter((de) => section!.contains(de.nativeElement))
        .find((de) => ((de.nativeElement as HTMLElement).textContent ?? '').includes(label))
        ?.componentInstance.variant();
    expect(variantOf('Emitir Factura Electrónica')).toBe('primary');
    expect(variantOf('Previsualizar totales')).toBe('outline');
    expect(variantOf('Cancelar')).toBe('outline-danger');
  });

  /** QUI-1490 — la pantalla enseña lo mismo que firma el servidor. */
  for (const [quantity, unit_price] of [
    [4, 40000],
    [2, 80000],
    [1, 160000],
  ]) {
    it(`${quantity} × $${unit_price} con IVA incluido suma $160.000 exactos`, () => {
      const page = render().componentInstance;
      if (page.itemsArray.length === 0) page.addBlankLine();
      page.itemsArray.at(0).patchValue({
        description: 'Horas de soporte',
        quantity,
        unit_price,
        taxes: [
          { tax_rate_id: 1, name: 'IVA 19%', rate: 19, tax_type: 'IVA', is_inclusive: true },
        ],
      });
      expect(page.totals().taxableBase).toBe(134453.78);
      expect(page.totals().totalIva).toBe(25546.22);
      expect(page.totals().total).toBe(160000);
      expect(page.taxBreakdown()[0].amount).toBe(25546.22);
    });
  }

  it('la entrada de FacturIA dice «FacturIA», resalta «IA» y no menciona «borrador»', () => {
    const fixture = render();
    const entry = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      '[data-testid="facturia-entry"]',
    );
    expect(entry).not.toBeNull();
    const text = (entry!.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('FacturIA');
    expect(text).toContain('Autocompleta la factura desde tus documentos');
    expect(entry!.querySelector('.vx-ai-text')?.textContent?.trim()).toBe('IA');
    expect(entry!.getAttribute('title')).toBe('Autocompleta la factura desde tus documentos');
    expect(text.toLowerCase()).not.toContain('borrador');
    expect(text).not.toContain('Cargar documentos');
  });

  it('la página no pinta «borrador» ni «Emitir directamente» (plataforma crea y emite siempre)', () => {
    const fixture = render();
    const text = ((fixture.nativeElement as HTMLElement).textContent ?? '').toLowerCase();
    expect(text).not.toContain('borrador');
    expect(text).not.toContain('emitir directamente');
  });

  it('el aviso de FacturIA usa el conteo de campos completados', () => {
    const fixture = render();
    const page = fixture.componentInstance;
    page.draftNotice.set({
      documents: 2,
      pending: [],
      noteApplied: null,
      extractionNotes: null,
      unresolved: [],
      totalsInconsistent: false,
      documentTotal: null,
      acquirer: null,
      filled: 7,
    });
    fixture.detectChanges();
    const headline = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="facturia-notice-headline"]',
    );
    expect(headline?.textContent?.trim()).toBe('FacturIA completó 7 campos · revisa los marcados');
    expect(
      ((fixture.nativeElement as HTMLElement).textContent ?? '').toLowerCase(),
    ).not.toContain('borrador');
  });

  /** QUI-1208 — 2,5 % hasta el 31-dic-2026 y 3 % desde el 1-ene-2027. */
  describe('retención que sigue la tabla oficial', () => {
    // La página pide al abrir las tarifas de hoy. Si hoy fuera una de las fechas
    // de la prueba, `reply` también respondería esa petición, ya cancelada.
    beforeEach(() => jasmine.clock().mockDate(new Date('2026-12-31T17:00:00Z')));
    afterEach(() => jasmine.clock().uninstall());

    const start = () => {
      const fixture = render();
      const page = fixture.componentInstance;
      const http = TestBed.inject(HttpTestingController);
      const reply = (date: string, rows?: unknown[]) =>
        http
          .match((r) => r.url.endsWith('/withholding-concepts') && r.params.get('on_date') === date)
          .forEach((req) =>
            req.flush({
              data: {
                data: rows ?? [
                  { id: 5, code: 'RTE', name: 'Compras', rate: date >= '2027-01-01' ? 0.03 : 0.025 },
                ],
              },
            }),
          );
      const setDate = (date: string, rows?: unknown[]) => {
        page.invoiceForm.get('issue_date')?.setValue(date);
        reply(date, rows);
      };
      const rate = (index: number) => page.withholdingsArray.at(index).get('rate')?.value;
      const pickConcept = () => {
        page.addWithholding();
        const index = page.withholdingsArray.length - 1;
        page.withholdingsArray.at(index).get('concept_id')?.setValue(5);
        page.onWithholdingConceptChange(index);
        return index;
      };
      setDate('2026-12-23');
      return { fixture, page, reply, setDate, rate, pickConcept };
    };

    it('cambiar la fecha de la factura trae la tarifa de esa fecha a la fila ya puesta', () => {
      const { setDate, rate, pickConcept } = start();
      const index = pickConcept();
      expect(rate(index)).toBe(2.5);
      setDate('2027-01-01');
      expect(rate(index)).toBe(3);
    });

    it('la tarifa escrita a mano y la de un perfil no se tocan', () => {
      const { page, setDate, rate, pickConcept } = start();
      const typed = pickConcept();
      page.withholdingsArray.at(typed).get('rate')?.setValue(1);
      page.addWithholding();
      page.withholdingsArray.at(1).patchValue({ concept_id: 5, rate: 2.5 });
      setDate('2027-01-01');
      expect(rate(typed)).toBe(1);
      expect(rate(1)).toBe(2.5);
    });

    it('si la recarga falla conserva los conceptos y avisa', () => {
      const { page, setDate, rate, pickConcept } = start();
      const warning = spyOn(TestBed.inject(ToastService), 'warning');
      const index = pickConcept();
      setDate('2027-01-01', []);
      expect(page.withholdingConcepts().length).toBe(1);
      expect(rate(index)).toBe(2.5);
      expect(warning).toHaveBeenCalledTimes(1);
    });

    it('no emite mientras llegan las tarifas de la nueva fecha', async () => {
      const { fixture, page, reply, rate, pickConcept } = start();
      const index = pickConcept();
      const missing = spyOn(
        page as unknown as { focusMissing: (item: unknown) => void },
        'focusMissing',
      );
      const emitButton = () => {
        fixture.detectChanges();
        return fixture.debugElement
          .queryAll(By.directive(ButtonComponent))
          .find((b) => b.nativeElement.textContent.includes('Emitir Factura'))!
          .componentInstance as ButtonComponent;
      };
      page.invoiceForm.get('issue_date')?.setValue('2027-01-01');
      expect(emitButton().disabled()).toBeTrue();
      await page.submit();
      expect(missing).not.toHaveBeenCalled();

      reply('2027-01-01');
      expect(rate(index)).toBe(3);
      expect(emitButton().disabled()).toBeFalse();
      await page.submit();
      expect(missing).toHaveBeenCalled();
    });

    it('avisa la tarifa de la fecha solo si la fila trae otra', () => {
      const { fixture, page, setDate } = start();
      const notice = () => {
        fixture.detectChanges();
        return /Tarifa a la fecha de la factura: [\d,]+ %/.exec(fixture.nativeElement.textContent)?.[0];
      };
      page.sectionExpanded.update((s) => ({ ...s, retenciones: true }));
      page.addWithholding();
      page.withholdingsArray.at(0).patchValue({ concept_id: 5, rate: 2.5 });
      expect(notice()).toBeUndefined();
      setDate('2027-01-01');
      expect(notice()).toBe('Tarifa a la fecha de la factura: 3 %');
      page.withholdingsArray.at(0).get('rate')?.setValue(3);
      expect(notice()).toBeUndefined();
    });

    it('el documento leído se cruza con los conceptos de su fecha', () => {
      const { page, reply } = start();
      const apply = spyOn(
        page as unknown as { applyScannedDraft: (...args: unknown[]) => void },
        'applyScannedDraft',
      );
      page.onDraftScanned({
        invoice: { issue_date: { value: '2027-01-02' } },
        withholdings: [{}],
      } as unknown as Parameters<typeof page.onDraftScanned>[0]);
      expect(apply).not.toHaveBeenCalled();
      reply('2027-01-02');
      expect(page.withholdingConcepts()[0].rate).toBe(0.03);
      expect(apply).toHaveBeenCalledTimes(1);
    });
  });
});
