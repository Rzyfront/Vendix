import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ExogenousConfigEditorComponent } from './exogenous-config-editor.component';
import { ExogenousPreviewApiService } from '../preview/exogenous-preview-api.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../shared/components/index';
import { ExogenousConfigDetail, ExogenousHistoryEntry } from './exogenous-config.interface';
import { EXOGENOUS_CONFIG_TEXTS } from './exogenous-config.texts';

/**
 * FF3 (QUI-1110): el contador configura por año las reglas de cada formato y
 * concepto, copia de otro año, restaura por defecto y ve el historial. Sin
 * permiso de escritura queda en solo lectura.
 */
describe('ExogenousConfigEditorComponent (FF3)', () => {
  const YEAR = new Date().getFullYear();
  const CONFIG: ExogenousConfigDetail = {
    fiscal_year: YEAR,
    format_code: '1001',
    version: 3,
    template: {
      version: 1,
      format_version: '10',
      name: 'Pagos o abonos en cuenta y retenciones practicadas',
      dian_resolution: 'Resolución DIAN 000162 del 31 de octubre de 2023',
      columns: [
        { code: 'pago_deducible', name: 'Pago o abono en cuenta deducible' },
        { code: 'ret_renta', name: 'Retención en la fuente practicada en renta' },
      ],
      concepts: [
        { concept_code: '5001', name: 'Salarios', default_source: 'ACCOUNTING', alternative_source: 'PAYROLL', sort_order: 0 },
        { concept_code: '5002', name: 'Honorarios', default_source: 'ACCOUNTING', alternative_source: null, sort_order: 1 },
      ],
    },
    rules: [
      { concept_code: '5002', sort_order: 1, column_code: 'ret_renta', source: 'ACCOUNTING', account_pattern: '236515', match_type: 'PREFIX', exclude: false, movement: 'CREDIT', source_field: null },
      { concept_code: '5002', sort_order: 0, column_code: 'pago_deducible', source: 'ACCOUNTING', account_pattern: '5110', match_type: 'PREFIX', exclude: false, movement: 'NET_DEBIT_CREDIT', source_field: null },
    ],
  };
  const HISTORY: ExogenousHistoryEntry[] = [
    {
      config_version: 2,
      action: 'COPY_FROM_YEAR',
      concept_code: null,
      before: null,
      after: { source_year: YEAR - 1, rules: [{}, {}] },
      user_name: 'Laura Gómez',
      created_at: '2026-12-01T15:00:00.000Z',
    },
  ];

  let api: jasmine.SpyObj<ExogenousPreviewApiService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let permissions: string[];

  const setup = (configured = true, templates = true) => {
    api = jasmine.createSpyObj<ExogenousPreviewApiService>('ExogenousPreviewApiService', [
      'listTemplates',
      'listConfigs',
      'createFromTemplate',
      'getConfig',
      'history',
      'updateConcept',
      'restoreConcept',
      'restoreFormat',
      'copyFromYear',
    ]);
    api.listTemplates.and.returnValue(
      of({ success: true, data: templates ? [{ format_code: '1001', name: 'Pagos o abonos en cuenta' }] : [] }),
    );
    api.listConfigs.and.returnValue(
      of({ success: true, data: configured ? [{ format_code: '1001', version: 3 }] : [] }),
    );
    api.getConfig.and.returnValue(of({ success: true, data: CONFIG }));
    api.history.and.returnValue(of({ success: true, data: HISTORY }));
    api.updateConcept.and.returnValue(of({ success: true, data: {} }));
    api.restoreConcept.and.returnValue(of({ success: true, data: {} }));
    api.restoreFormat.and.returnValue(of({ success: true, data: {} }));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);

    TestBed.configureTestingModule({
      imports: [ExogenousConfigEditorComponent],
      providers: [
        { provide: ExogenousPreviewApiService, useValue: api },
        { provide: AuthFacade, useValue: { hasPermission: (p: string) => permissions.includes(p) } },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    const fixture = TestBed.createComponent(ExogenousConfigEditorComponent);
    fixture.componentRef.setInput('scope', 'store');
    fixture.detectChanges();
    fixture.detectChanges();
    return fixture;
  };

  const byId = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  it('muestra las reglas por concepto con su movimiento y el historial con quién y desde qué año', () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup();
    const el: HTMLElement = fixture.nativeElement;

    expect(api.getConfig).toHaveBeenCalledWith('store', YEAR, '1001', null);
    // Reglas en su orden guardado.
    const first = byId(el, 'rule-5002-0')!;
    expect((first.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('5110');
    const movement = first.querySelectorAll('select')[3] as HTMLSelectElement;
    expect(movement.value).toBe('NET_DEBIT_CREDIT');
    expect(movement.options.length).toBe(5);
    expect(byId(el, 'concept-5001')!.textContent).toContain(EXOGENOUS_CONFIG_TEXTS.concept.noRules);
    const history = byId(el, 'config-history')!.textContent!;
    expect(history).toContain('Copiada de otro año');
    expect(history).toContain(`desde ${YEAR - 1}`);
    expect(history).toContain('Laura Gómez');
  });

  it('editar y guardar un concepto envía solo sus reglas y recarga', () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup();
    const cmp = fixture.componentInstance;

    cmp.updateRule('5002', 0, { account_pattern: '511025', match_type: 'EXACT', exclude: true });
    cmp.addRule(CONFIG.template.concepts[1]);
    fixture.detectChanges();
    expect(byId(fixture.nativeElement, 'save-concept-5002')).not.toBeNull();
    cmp.saveConcept('5002');

    const [, year, format, concept, rules] = api.updateConcept.calls.mostRecent().args;
    expect([year, format, concept]).toEqual([YEAR, '1001', '5002']);
    expect(rules).toEqual([
      jasmine.objectContaining({ column_code: 'pago_deducible', account_pattern: '511025', match_type: 'EXACT', exclude: true, movement: 'NET_DEBIT_CREDIT' }),
      jasmine.objectContaining({ column_code: 'ret_renta', account_pattern: '236515', movement: 'CREDIT' }),
      jasmine.objectContaining({ column_code: 'pago_deducible', source: 'ACCOUNTING', account_pattern: null, movement: 'DEBIT' }),
    ]);
    expect(api.getConfig).toHaveBeenCalledTimes(2);
  });

  it('guardar un concepto conserva lo editado y sin guardar en los demás', () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup();
    const cmp = fixture.componentInstance;

    cmp.addRule(CONFIG.template.concepts[0]);
    cmp.updateRule('5001', 0, { account_pattern: '510506' });
    cmp.updateRule('5002', 0, { account_pattern: '511025' });
    cmp.saveConcept('5002');
    fixture.detectChanges();

    expect(api.getConfig).toHaveBeenCalledTimes(2);
    expect(cmp.isDirty('5002')).toBeFalse();
    expect(cmp.rulesOf('5002')[0].account_pattern).toBe('5110');
    expect(cmp.isDirty('5001')).toBeTrue();
    expect(cmp.rulesOf('5001')).toEqual([jasmine.objectContaining({ account_pattern: '510506' })]);
    expect(byId(fixture.nativeElement, 'save-concept-5001')).not.toBeNull();
  });

  it('cambiar la fuente a nómina limpia cuenta y movimiento', () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup();
    const cmp = fixture.componentInstance;
    cmp.addRule(CONFIG.template.concepts[0]);
    cmp.changeSource('5001', 0, 'PAYROLL');
    expect(cmp.rulesOf('5001')[0]).toEqual(
      jasmine.objectContaining({ source: 'PAYROLL', account_pattern: null, movement: null, source_field: null }),
    );
  });

  it('copiar de otro año llama al año destino con el origen, muestra lo omitido y avisa el cambio', () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup();
    const cmp = fixture.componentInstance;
    const changed = jasmine.createSpy('changed');
    cmp.changed.subscribe(changed);
    api.copyFromYear.and.returnValue(
      of({
        success: true,
        data: {
          source_year: YEAR - 1,
          target_year: YEAR,
          copied: [{ format_code: '1001', created: false, version: 4 }],
          skipped_formats: [],
          skipped_rules: [{ format_code: '1001', concept_code: '5002', column_code: 'ret_renta', reason: 'La columna «ret_renta» no existe.' }],
        },
      }),
    );

    cmp.openCopy();
    cmp.copyFromYear();
    fixture.detectChanges();

    expect(api.copyFromYear).toHaveBeenCalledWith('store', YEAR, YEAR - 1, null);
    expect(changed).toHaveBeenCalled();
    const result = byId(fixture.nativeElement, 'config-copy-result')!.textContent!;
    expect(result).toContain('Formatos copiados: 1001.');
    expect(result).toContain('La columna «ret_renta» no existe.');
  });

  it('copiar al mismo año no llama a la API', () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup();
    const cmp = fixture.componentInstance;
    cmp.copySourceYear.set(YEAR);
    cmp.copyFromYear();
    expect(api.copyFromYear).not.toHaveBeenCalled();
    expect(cmp.errorMessage()).toBe(EXOGENOUS_CONFIG_TEXTS.errors.sourceYear);
  });

  it('el error de la API (año sin plantilla) se muestra tal cual', () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup();
    api.copyFromYear.and.returnValue(
      throwError(() => ({ status: 404, error: { message: 'Vendix aún no publica las plantillas de exógena del año 2031.' } })),
    );
    fixture.componentInstance.copyFromYear();
    fixture.detectChanges();
    expect(byId(fixture.nativeElement, 'config-error')!.textContent).toContain('2031');
  });

  it('restaurar formato y concepto piden confirmación y luego llaman a la API', async () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup();
    const cmp = fixture.componentInstance;

    await cmp.restoreFormat();
    expect(dialog.confirm).toHaveBeenCalled();
    expect(api.restoreFormat).toHaveBeenCalledWith('store', YEAR, '1001', null);

    dialog.confirm.and.resolveTo(false);
    await cmp.restoreConcept(CONFIG.template.concepts[1]);
    expect(api.restoreConcept).not.toHaveBeenCalled();
  });

  it('año sin plantillas publicadas: aviso y sin acciones', () => {
    permissions = ['store:exogenous:config:read', 'store:exogenous:config:write'];
    const fixture = setup(false, false);
    const el: HTMLElement = fixture.nativeElement;
    expect(byId(el, 'config-no-templates')!.textContent).toContain(`${YEAR}`);
    expect(byId(el, 'config-copy')).toBeNull();
    expect(byId(el, 'config-create')).toBeNull();
  });

  it('sin permiso de escritura: solo lectura, sin botones de edición', () => {
    permissions = ['store:exogenous:config:read'];
    const fixture = setup();
    const el: HTMLElement = fixture.nativeElement;
    expect(byId(el, 'config-read-only')).not.toBeNull();
    expect(byId(el, 'config-copy')).toBeNull();
    expect(byId(el, 'config-restore-format')).toBeNull();
    expect(byId(el, 'restore-concept-5002')).toBeNull();
    expect((byId(el, 'rule-5002-0')!.querySelector('input[type="text"]') as HTMLInputElement).disabled).toBeTrue();
  });
});
