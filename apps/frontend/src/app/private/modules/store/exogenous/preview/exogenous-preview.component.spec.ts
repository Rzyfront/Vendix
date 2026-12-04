import { TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import { ExogenousPreviewComponent } from './exogenous-preview.component';
import { ExogenousPreviewApiService } from './exogenous-preview-api.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { ExogenousCellDetail, ExogenousPreview } from './exogenous-preview.interface';
import { EXOGENOUS_PREVIEW_TEXTS } from './exogenous-preview.texts';

/**
 * FF2 · TF2.3 (RF3.1, RF3.2, RF3.3; R9 · DT-68): la vista previa muestra
 * terceros × columnas, los bloqueantes con su razón, baja por celda a sus
 * líneas y, sin permiso, queda en solo lectura.
 */
describe('ExogenousPreviewComponent (FF2)', () => {
  const PREVIEW: ExogenousPreview = {
    fiscal_year: 2026,
    format: {
      code: '1001',
      name: 'Pagos o abonos en cuenta y retenciones practicadas',
      format_version: '10',
      dian_resolution: 'Resolución DIAN 000162 del 31 de octubre de 2023',
      config_version: 3,
    },
    notice: 'No garantizado para presentar: Vendix no promete la exógena de este año gravable.',
    columns: [
      { code: 'pago_deducible', name: 'Pago o abono en cuenta deducible' },
      { code: 'ret_renta', name: 'Retención en la fuente practicada en renta' },
    ],
    rows: [
      {
        concept_code: '5002',
        concept_name: 'Honorarios',
        third_party: { document_type: '31', nit: '900123456', dv: '8', name: 'Asesores Andinos SAS', is_generic: false },
        cells: { pago_deducible: 1000000, ret_renta: 110000 },
        total: 1110000,
      },
    ],
    totals: { pago_deducible: 1000000, ret_renta: 110000 },
    grand_total: 1110000,
    validations: {
      blocking: [
        {
          code: 'UNASSIGNED_ACCOUNT',
          severity: 'blocking',
          message: 'La cuenta 5115 Impuestos tiene movimiento en 2026 ($250.000,00) y no está asignada a ningún formato.',
          fix: { kind: 'account', ref: '5115', label: 'Asignar la cuenta a un formato' },
        },
      ],
      warnings: [],
    },
    review_clean: false,
    can_generate: false,
    generate_blocked_reason:
      'No se puede generar: La cuenta 5115 Impuestos tiene movimiento en 2026 ($250.000,00) y no está asignada a ningún formato.',
  };
  const CELL: ExogenousCellDetail = {
    concept_code: '5002',
    concept_name: 'Honorarios',
    column_code: 'pago_deducible',
    column_name: 'Pago o abono en cuenta deducible',
    third_party: PREVIEW.rows[0].third_party,
    amount: 1000000,
    lines: [
      {
        origin: 'Contabilidad',
        third_party_nit: '900123456',
        third_party_name: 'Asesores Andinos SAS',
        date: '2026-03-01',
        document: 'GA-1001',
        document_type: 'Gasto',
        entry_number: 'CE-0001',
        account_code: '511025',
        account_name: 'Honorarios asesoría jurídica',
        description: 'Asesoría marzo',
        debit: 1000000,
        credit: 0,
        amount: 1000000,
      },
    ],
  };

  let api: jasmine.SpyObj<ExogenousPreviewApiService>;
  let permissions: string[];

  const setup = () => {
    api = jasmine.createSpyObj<ExogenousPreviewApiService>('ExogenousPreviewApiService', [
      'listTemplates',
      'listConfigs',
      'preview',
      'cell',
      'export',
      'createFromTemplate',
      'updateMinorAmountBasis',
    ]);
    api.listTemplates.and.returnValue(
      of({ success: true, data: [
        { format_code: '1001', name: 'Pagos o abonos en cuenta' },
        { format_code: '1005', name: 'IVA descontable' },
      ] }),
    );
    api.listConfigs.and.returnValue(of({ success: true, data: [{ format_code: '1001', version: 3 }] }));
    api.preview.and.returnValue(of({ success: true, data: PREVIEW }));
    api.cell.and.returnValue(of({ success: true, data: CELL }));
    api.updateMinorAmountBasis.and.returnValue(of({ success: true, data: {} }));

    TestBed.configureTestingModule({
      imports: [ExogenousPreviewComponent],
      providers: [
        { provide: ExogenousPreviewApiService, useValue: api },
        { provide: AuthFacade, useValue: { hasPermission: (p: string) => permissions.includes(p) } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
      ],
    });
    const fixture = TestBed.createComponent(ExogenousPreviewComponent);
    fixture.componentRef.setInput('scope', 'store');
    fixture.detectChanges();
    fixture.detectChanges();
    return fixture;
  };

  const text = (el: HTMLElement, id: string) =>
    (el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null)?.textContent?.trim() ?? null;

  it('sin permiso de vista previa: aviso de solo lectura y no calcula', () => {
    permissions = ['store:exogenous:config:read'];
    const fixture = setup();
    const el: HTMLElement = fixture.nativeElement;

    expect(text(el, 'preview-no-permission')).toContain(EXOGENOUS_PREVIEW_TEXTS.noPermission);
    fixture.componentInstance.loadPreview();
    expect(api.preview).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="preview-create"]')).toBeNull();
  });

  it('muestra la tabla, la banda de 2026 y los bloqueantes con la razón de «Generar»', async () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:preview'];
    const fixture = setup();
    await fixture.whenStable();
    fixture.componentInstance.loadPreview();
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;

    expect(api.preview).toHaveBeenCalledWith('store', new Date().getFullYear(), '1001', null);
    expect(text(el, 'preview-notice')).toContain('No garantizado para presentar');
    expect(text(el, 'preview-blocking')).toContain('La cuenta 5115 Impuestos tiene movimiento');
    expect(text(el, 'preview-blocking')).toContain('Asignar la cuenta a un formato');
    expect(text(el, 'preview-generate-status')).toBe(PREVIEW.generate_blocked_reason);
    const table = text(el, 'preview-table')!;
    expect(table).toContain('Asesores Andinos SAS');
    expect(table).toContain('31 900123456-8');
    expect(table).toContain('$1110000');
  });

  it('2026 sin bloqueantes dice «Sin bloqueantes en la revisión», nunca «lista para generar» (P2-4)', async () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:preview'];
    const fixture = setup();
    // Después de setup(): setup() crea el doble de la API.
    api.preview.and.returnValue(
      of({
        success: true,
        data: {
          ...PREVIEW,
          validations: { blocking: [], warnings: [] },
          review_clean: true,
          can_generate: false,
          generate_blocked_reason:
            'Sin bloqueantes en la revisión. El archivo oficial de este año gravable no está garantizado: Vendix no lo genera para presentar.',
        },
      }),
    );
    await fixture.whenStable();
    fixture.componentInstance.loadPreview();
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;

    expect(text(el, 'preview-notice')).toContain('No garantizado para presentar');
    expect(text(el, 'preview-generate-status')).toBe('Sin bloqueantes en la revisión.');
    expect(el.textContent).not.toContain('lista para generar');
  });

  it('los formatos bloqueados no se pueden elegir', () => {
    permissions = ['store:exogenous:preview'];
    const fixture = setup();
    const option = fixture.nativeElement.querySelector('option[value="1005"]') as HTMLOptionElement;
    expect(option.disabled).toBeTrue();
    expect(option.textContent).toContain('(bloqueado)');
  });

  it('clic en una celda muestra sus líneas con el documento origen, sin ids', async () => {
    permissions = ['store:exogenous:preview'];
    const fixture = setup();
    await fixture.whenStable();
    fixture.componentInstance.loadPreview();
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;

    (el.querySelector('[data-testid="cell-900123456-pago_deducible"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(api.cell).toHaveBeenCalledWith(
      'store',
      new Date().getFullYear(),
      '1001',
      { concept_code: '5002', nit: '900123456', column_code: 'pago_deducible' },
      null,
    );
    const lines = document.querySelector('[data-testid="cell-lines"]')?.textContent ?? '';
    expect(lines).toContain('Gasto GA-1001');
    expect(lines).toContain('CE-0001');
    expect(lines).toContain('511025 Honorarios asesoría jurídica');
  });

  describe('tope de cuantías menores (EXO-T0)', () => {
    const radio = (el: HTMLElement, basis: string) =>
      el.querySelector(`[data-testid="minor-basis-${basis}"] input`) as HTMLInputElement;

    it('muestra las dos opciones con texto claro y marca «sobre el total del tercero» por defecto', () => {
      permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
      const fixture = setup();
      const el: HTMLElement = fixture.nativeElement;
      const block = text(el, 'minor-basis') ?? '';

      expect(block).toContain('Tope de cuantías menores');
      expect(block).toContain('Sobre el total del tercero');
      expect(block).toContain('Por columna');
      expect(text(el, 'minor-basis-total_tercero')).toContain('(predeterminado)');
      expect(text(el, 'minor-basis-por_columna')).not.toContain('(predeterminado)');
      expect(radio(el, 'total_tercero').checked).toBeTrue();
      expect(radio(el, 'por_columna').checked).toBeFalse();
      // Sin ids ni códigos internos a la vista.
      expect(block).not.toContain('total_tercero');
      expect(block).not.toContain('por_columna');
    });

    it('elegir «por columna» lo guarda y se queda marcado', () => {
      permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
      const fixture = setup();
      const el: HTMLElement = fixture.nativeElement;

      radio(el, 'por_columna').click();
      fixture.detectChanges();

      expect(api.updateMinorAmountBasis).toHaveBeenCalledWith('store', new Date().getFullYear(), '1001', 'por_columna', null);
      expect(radio(el, 'por_columna').checked).toBeTrue();
      expect(fixture.componentInstance.selectedBasis()).toBe('por_columna');
    });

    it('si el guardado falla, vuelve al valor guardado y avisa', () => {
      permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
      const fixture = setup();
      const response = new Subject<never>();
      api.updateMinorAmountBasis.and.returnValue(response);
      const el: HTMLElement = fixture.nativeElement;

      radio(el, 'por_columna').click();
      fixture.detectChanges();
      expect(radio(el, 'por_columna').disabled).toBeTrue();
      response.error({ error: {} });
      fixture.detectChanges();

      expect(radio(el, 'total_tercero').checked).toBeTrue();
      expect(text(el, 'preview-error')).toBeTruthy();
    });

    it('trae el valor guardado y sin permiso de escritura no se puede cambiar', () => {
      permissions = ['store:exogenous:config:read'];
      const fixture = (() => {
        const f = setup();
        api.listConfigs.and.returnValue(
          of({ success: true, data: [{ format_code: '1001', version: 3, minor_amount_basis: 'por_columna' as const }] }),
        );
        f.componentInstance.loadFormats();
        f.detectChanges();
        return f;
      })();
      const el: HTMLElement = fixture.nativeElement;

      expect(radio(el, 'por_columna').checked).toBeTrue();
      expect(radio(el, 'por_columna').disabled).toBeTrue();
      expect(radio(el, 'total_tercero').disabled).toBeTrue();
    });
  });
});
