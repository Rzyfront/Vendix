import { Component, input, output } from '@angular/core';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Router, convertToParamMap, provideRouter, type ParamMap } from '@angular/router';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import type {
  PrintFormatDefinition,
  PrintLibraryTemplateDetail,
  StorePrintFormatDetail,
} from '../../../../../../core/models/print-formats.model';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DocumentPrintService } from '../../../../../../shared/services/print/document-print.service';
import {
  PRINT_DIALOG_HINT_DISMISSED_KEY,
  PRINT_DIALOG_MODE_KEY,
  PrintDialogDetectorService,
} from '../../../../../../shared/services/print/print-dialog-detector.service';
import { PrintGatewayClientService } from '../../../../../../shared/services/print/print-gateway-client.service';
import { VexDesignChatPanelComponent } from '../../../apps/page-builder/vex-design-chat-panel.component';
import { TemplateVexHostComponent } from '../shared/template-vex-host.component';
import { PrintFormatsFacade } from '../../print-formats/services/print-formats.facade';
import { PrintLibraryModalComponent } from '../../print-formats/components/print-library-modal/print-library-modal.component';
import { PrintSectionsEditorComponent } from '../../print-formats/components/print-sections-editor/print-sections-editor.component';
import { TemplateEditorLayoutComponent } from '../shared/template-editor-layout.component';
import { TemplateHistoryDrawerComponent } from '../shared/template-history-drawer.component';
import { TemplatesApiService } from '../shared/templates-api.service';
import { TemplateVariablesService } from '../shared/template-variables.service';
import { TemplateVariablesPanelComponent } from '../shared/template-variables-panel.component';
import { PrintPaperPreviewComponent } from './print-paper-preview.component';
import { PrintTemplateEditorPage } from './print-template-editor.page';

/**
 * QUI-1199 (P9) · Editor de impresión.
 *
 * Como dueño de una tienda en Configuración → Plantillas → Formatos de
 * impresión, quiero abrir un formato o una plantilla, cambiar sus bloques y
 * ver en el papel real lo que va a imprimir, para guardar sin errores y que
 * lo impreso sea igual a la vista previa.
 *
 * Pasos en pantalla: «Editar» en la tarjeta de Cotización → mover un bloque,
 * ver «Sin guardar» → Guardar; «Prueba de impresión» abre el diálogo con el mismo
 * documento de la vista previa y «Guardar como PDF» imprime ese mismo HTML por el mismo diálogo.
 */
function definition(): PrintFormatDefinition {
  return {
    paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 12, copies: 2 },
    sections: [
      { id: 'sec_header', type: 'header', title: 'Encabezado', enabled: true, order: 1, fields: [] },
      { id: 'sec_notes', type: 'custom_text', title: 'Notas', enabled: true, order: 2, custom_content: 'Gracias' },
    ],
    columns: [],
  } as unknown as PrintFormatDefinition;
}

function detail(): StorePrintFormatDetail {
  return {
    format_type: 'quotation',
    name: 'Cotización',
    category: 'Comercial',
    is_active: true,
    gateway_enabled: false,
    is_customized: true,
    template_id: null,
    template_name: null,
    definition: definition(),
    overrides: null,
    available_tokens: [{ token: 'store.name', path: 'store.name', description: 'Nombre', example: 'Tienda' }],
  };
}

function libraryTemplate(overrides: Partial<PrintLibraryTemplateDetail> = {}): PrintLibraryTemplateDetail {
  return {
    id: 7,
    format_type: 'quotation',
    name: 'Cotización elegante',
    definition: definition(),
    is_system: false,
    is_shared: false,
    store_id: 10,
    editable: true,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

/** The shared Vex panel (P13) is covered by its own spec; here it only has to mount. */
@Component({ selector: 'app-vex-design-chat-panel', standalone: true, template: '' })
class FakeVexPanelComponent {
  readonly kind = input('');
  readonly draft = input<unknown>(null);
  readonly open = input(false);
  readonly transport = input<unknown>(null);
  readonly copy = input<unknown>(null);
  readonly allowPhotos = input(true);
  readonly close = output<void>();
  readonly previewDraft = output<unknown>();
  readonly applyDraft = output<unknown>();
  readonly discardDraft = output<unknown>();
}

const PREVIEW = { html: '<html><body><p>cotización</p></body></html>', width_mm: 216, is_roll: false, definition: {} };

describe('PrintTemplateEditorPage (QUI-1199 P9)', () => {
  let fixture: ComponentFixture<PrintTemplateEditorPage>;
  let client: jasmine.SpyObj<PrintGatewayClientService>;
  let api: jasmine.SpyObj<TemplatesApiService>;
  let printer: jasmine.SpyObj<DocumentPrintService>;
  let toast: jasmine.SpyObj<ToastService>;
  let validate: jasmine.Spy;
  let navigate: jasmine.Spy;
  let params: BehaviorSubject<ParamMap>;
  let permissions: string[];
  let vexEnabled: boolean;
  let isAdmin: boolean;
  let requireFeature: jasmine.Spy;

  async function setup(route: Record<string, string>, configure?: () => void): Promise<void> {
    params = new BehaviorSubject(convertToParamMap(route));
    client = jasmine.createSpyObj<PrintGatewayClientService>('PrintGatewayClientService', [
      'getFormatDetail',
      'getLibraryTemplate',
      'previewFormat',
      'updateFormat',
      'useNewKitchenDesign',
      'updateLibraryTemplate',
      'listFormats',
      'getRecentDocuments',
      'listLibraryTemplates',
      'applyTicketLogoSize',
    ]);
    client.getFormatDetail.and.callFake(() => of(detail()));
    client.getLibraryTemplate.and.callFake(() => of(libraryTemplate()));
    client.previewFormat.and.returnValue(of(PREVIEW) as never);
    client.updateFormat.and.callFake(() => of(detail()));
    client.updateLibraryTemplate.and.callFake(() => of(libraryTemplate()));
    client.listFormats.and.returnValue(of([]));
    client.getRecentDocuments.and.returnValue(of([]));
    client.listLibraryTemplates.and.returnValue(of([]));
    // A test's own answers of the backend, set once the defaults exist.
    configure?.();
    api = jasmine.createSpyObj<TemplatesApiService>('TemplatesApiService', ['duplicate', 'versions']);
    api.duplicate.and.returnValue(of({ id: 30 }));
    api.versions.and.returnValue(of([]));
    printer = jasmine.createSpyObj<DocumentPrintService>('DocumentPrintService', ['printGatewayHtml']);
    printer.printGatewayHtml.and.resolveTo();
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);
    requireFeature = jasmine.createSpy('requireFeature').and.returnValue(true);
    validate = jasmine.createSpy('validate').and.returnValue(of({ valid: true, issues: [] }));

    await TestBed.configureTestingModule({
      imports: [PrintTemplateEditorPage],
      providers: [
        provideRouter([]),
        // The Vex transport is created with the page; no request leaves in these tests.
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } },
        { provide: PrintGatewayClientService, useValue: client },
        { provide: TemplatesApiService, useValue: api },
        { provide: DocumentPrintService, useValue: printer },
        { provide: ToastService, useValue: toast },
        {
          provide: TemplateVariablesService,
          useValue: { validate, catalog: () => of({ channel: 'print', groups: [] }) },
        },
        { provide: StoreSettingsFacade, useValue: { vexEnabled: () => vexEnabled } },
        { provide: CurrencyFormatService, useValue: { currencyCode: () => 'COP' } },
        { provide: PlanPaywallService, useValue: { requireFeature } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            isAdmin: () => isAdmin,
            hasPermission: (p: string) => permissions.includes(p),
          },
        },
      ],
    })
      .overrideComponent(TemplateVexHostComponent, {
        remove: { imports: [VexDesignChatPanelComponent] },
        add: { imports: [FakeVexPanelComponent] },
      })
      .compileComponents();

    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    fixture = TestBed.createComponent(PrintTemplateEditorPage);
    await settle();
  }

  /** Renders and lets the facade's promise chain (open, preview, save) finish. */
  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  /** The disabled-Guardar reason is the tooltip (`title`) of its header slot. */
  const tooltip = (reason: string) => root().querySelector(`[title="${reason}"]`);

  /** Lets the variable check (400 ms debounce) answer. */
  async function afterValidation(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 450));
    await settle();
  }

  const facade = () => TestBed.inject(PrintFormatsFacade);
  const page = () => fixture.componentInstance;
  const root = () => fixture.nativeElement as HTMLElement;
  const text = () => root().textContent ?? '';

  function button(label: string): HTMLButtonElement {
    const found = Array.from(root().querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    expect(found).withContext(label).toBeDefined();
    return found as HTMLButtonElement;
  }

  async function menu(action: string): Promise<void> {
    (root().querySelector('[data-testid="template-editor-menu"]') as HTMLElement).click();
    await settle();
    (root().querySelector(`[data-testid="template-editor-action-${action}"]`) as HTMLElement).click();
    await settle();
  }

  async function changeFontSize(): Promise<void> {
    facade().updateDraftDefinition((draft) => ({ ...draft, styles: { ...draft.styles, font_size_base_pt: 11 } }));
    await settle();
  }

  /** Lets the 300 ms preview debounce fire and its response land. */
  async function afterDebounce(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 350));
    await settle();
  }

  const isDisabled = (label: string) => button(label).disabled;

  beforeEach(() => {
    permissions = ['store:templates:read', 'store:templates:manage'];
    vexEnabled = true;
    isAdmin = true;
  });

  afterEach(() => fixture?.destroy());

  it('abre el formato de la ruta y pinta la vista previa del backend al tamaño del papel', async () => {
    await setup({ formatType: 'quotation' });

    expect(client.getFormatDetail).toHaveBeenCalledWith('quotation');
    expect(client.previewFormat).toHaveBeenCalledWith('quotation', definition(), undefined, 'dummy', undefined);
    expect(text()).toContain('Cotización');
    expect(text()).toContain('Formato personalizado');
    expect(root().querySelector('[data-testid="print-preview-iframe"]')).not.toBeNull();
    expect(root().querySelector('[data-testid="print-preview-paper"]')?.textContent).toContain('Hoja de 216 mm');
    const margins = root().querySelector('[data-testid="print-preview-margins"]') as HTMLElement;
    expect(margins.style.top).toBe('12mm');
    expect(button('Guardar').disabled).toBeTrue();
    expect(page().hasUnsavedChanges()).toBeFalse();
  });

  it('un cambio marca «Sin guardar»; Guardar envía el borrador como overrides y deja el editor limpio', async () => {
    await setup({ formatType: 'quotation' });
    await changeFontSize();
    await afterValidation();

    expect(text()).toContain('Sin guardar');
    expect(page().hasUnsavedChanges()).toBeTrue();
    button('Guardar').click();
    await settle();

    expect(client.updateFormat).toHaveBeenCalledWith(
      'quotation',
      jasmine.objectContaining({ overrides: jasmine.objectContaining({ styles: { font_size_base_pt: 11 } }) }),
      {},
    );
    expect(page().hasUnsavedChanges()).toBeFalse();
    expect(text()).not.toContain('Sin guardar');
  });

  it('r11 H3 · el 422 de variables del guardado marca las variables en el editor', async () => {
    await setup({ formatType: 'quotation' });
    await changeFontSize();
    await afterValidation();
    const issue = { key: 'orden.numero_malo', field: 'custom_template', index: 3, line: 1, column: 4, message: 'No existe' };
    client.updateFormat.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 422,
            error: { error_code: 'TEMPLATE_VARIABLE_INVALID_001', message: 'No existe', details: { issues: [issue], issues_total: 1 } },
          }),
      ),
    );
    button('Guardar').click();
    await settle();

    expect(page()['validation'].blockingIssues()).toEqual([issue]);
    expect(root().querySelector('[data-testid="template-editor-variable-issues"]')?.textContent).toContain('orden.numero_malo');
    expect(page().hasUnsavedChanges()).toBeTrue();
  });

  it('arrastrar un bloque cambia el orden que se imprime', async () => {
    await setup({ formatType: 'quotation' });
    const sections = fixture.debugElement.query(By.directive(PrintSectionsEditorComponent))
      .componentInstance as PrintSectionsEditorComponent;

    sections.dropSection({ previousIndex: 1, currentIndex: 0 } as never);
    await settle();

    expect(facade().draftDefinition()!.sections.map((s) => [s.id, s.order])).toEqual([
      ['sec_notes', 1],
      ['sec_header', 2],
    ]);
    expect(page().hasUnsavedChanges()).toBeTrue();
  });

  it('una plantilla de la biblioteca se previsualiza con su id y se guarda completa (PATCH)', async () => {
    await setup({ id: '7' });
    expect(client.getLibraryTemplate).toHaveBeenCalledWith(7);
    expect(client.previewFormat).toHaveBeenCalledWith('quotation', definition(), undefined, 'dummy', 7);
    expect(text()).toContain('Plantilla de la tienda');

    await changeFontSize();
    await afterValidation();
    button('Guardar').click();
    await settle();

    expect(client.updateLibraryTemplate).toHaveBeenCalledWith(
      7,
      { definition: jasmine.objectContaining({ styles: { font_size_base_pt: 11 } }) },
      {},
    );
    expect(client.updateFormat).not.toHaveBeenCalled();
    expect(page().hasUnsavedChanges()).toBeFalse();
  });

  it('una plantilla de Vendix es de solo lectura: lo explica, no deja guardar y «Duplicar» abre la copia', async () => {
    await setup({ id: '7' });
    client.getLibraryTemplate.and.returnValue(
      of(libraryTemplate({ is_system: true, store_id: null, editable: false })),
    );
    params.next(convertToParamMap({ id: '7' }));
    await settle();
    await changeFontSize();
    await afterValidation();

    expect(root().querySelector('[data-testid="print-editor-read-only"]')?.textContent).toContain(
      'Las plantillas de Vendix no se editan',
    );
    expect(button('Guardar').disabled).toBeTrue();
    expect(tooltip('Esta plantilla es de solo lectura: duplícala para editarla.')).not.toBeNull();

    button('Duplicar en la tienda').click();
    await settle();
    expect(api.duplicate).toHaveBeenCalledWith('print', 'lib:7');
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/print/library/30');
  });

  it('sin permiso de gestión solo se mira: aviso, sin Guardar ni acciones de escritura en «Más»', async () => {
    permissions = ['store:templates:read'];
    await setup({ formatType: 'quotation' });

    expect(text()).toContain('no tienes permiso para cambiarla');
    (root().querySelector('[data-testid="template-editor-menu"]') as HTMLElement).click();
    await settle();
    const items = Array.from(root().querySelectorAll('[data-testid^="template-editor-action-"]')).map((item) =>
      item.getAttribute('data-testid'),
    );
    expect(items).toEqual(['template-editor-action-history']);
  });

  it('si el formato no existe muestra el error y «Reintentar» lo vuelve a pedir', async () => {
    await setup({ formatType: 'quotation' });
    client.getFormatDetail.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 404,
            error: { error_code: 'PRINT_FORMAT_NOT_FOUND_001', message: 'Formato de impresión no encontrado.' },
          }),
      ),
    );
    params.next(convertToParamMap({ formatType: 'no_existe' }));
    await settle();

    expect(text()).toContain('No pudimos abrir la plantilla');
    client.getFormatDetail.and.callFake(() => of(detail()));
    button('Reintentar').click();
    await settle();
    expect(client.getFormatDetail).toHaveBeenCalledTimes(3);
    expect(text()).not.toContain('No pudimos abrir la plantilla');
  });

  it('una variable que no existe bloquea Guardar con el motivo y lleva a su bloque', async () => {
    await setup({ formatType: 'quotation' });
    validate.and.returnValue(
      of({
        valid: false,
        issues: [
          { key: 'tienda.nombre', field: 'sections[1].custom_content', index: 0, line: 1, column: 1, message: 'No existe' },
        ],
      }),
    );
    await changeFontSize();
    await afterValidation();

    expect(validate).toHaveBeenCalledWith(
      jasmine.objectContaining({ channel: 'print', formatType: 'quotation' }),
    );
    expect(button('Guardar').disabled).toBeTrue();
    expect(tooltip('Corrige la variable que no existe antes de guardar.')).not.toBeNull();
    expect(page()['fieldLabels']()['sections[1].custom_content']).toBe('Bloque «Notas»');

    page()['onIssueSelected'](page()['validation'].issues()[0]);
    await settle();
    expect(facade().selectedRegionId()).toBe('sec-sec_notes');
    expect(page()['editTab']()).toBe('design');
  });

  it('un clic en un bloque del papel abre sus propiedades; en celular vuelve a la pestaña Editar', async () => {
    await setup({ formatType: 'quotation' });
    page()['mobileView'].set('preview');

    fixture.debugElement.query(By.directive(PrintPaperPreviewComponent)).triggerEventHandler('blockSelected');
    await settle();

    expect(page()['editTab']()).toBe('design');
    expect(page()['mobileView']()).toBe('edit');
  });

  // r7 H14: the minimum is 25 % so a letter sheet fits a 360 px phone.
  it('el zoom va de 25 % a 200 %', async () => {
    await setup({ formatType: 'quotation' });
    facade().setZoom(10);
    expect(facade().zoomLevel()).toBe(25);
    (root().querySelector('[data-testid="print-preview-zoom-in"] button') as HTMLButtonElement).click();
    await settle();
    expect(facade().zoomLevel()).toBe(35);
    facade().setZoom(500);
    expect(facade().zoomLevel()).toBe(200);
  });

  it('«Prueba de impresión» manda al diálogo el mismo HTML de la vista previa, sin el puente de clics', async () => {
    await setup({ formatType: 'quotation' });
    client.previewFormat.and.returnValue(
      of({ ...PREVIEW, html: '<html><body><p>cotización</p><script>window.parent.postMessage(1,"*")</script></body></html>' }) as never,
    );
    await changeFontSize();
    await afterDebounce();

    button('Prueba de impresión').click();
    await settle();

    // r9 H7: only the editor's own prints ask for the sandboxed frame.
    expect(printer.printGatewayHtml).toHaveBeenCalledOnceWith('<html><body><p>cotización</p></body></html>', 2, {
      detectDialog: false,
      sandbox: true,
    });
  });

  it('r6 H4 · si el documento de impresión no se puede preparar, «Prueba de impresión» y «Guardar como PDF» lo dicen', async () => {
    await setup({ formatType: 'quotation' });
    printer.printGatewayHtml.and.rejectWith(new Error('No se pudo preparar el documento de impresión.'));
    await changeFontSize();
    await afterDebounce();

    button('Prueba de impresión').click();
    await settle();
    expect(toast.error).toHaveBeenCalledOnceWith('No se pudo preparar el documento de impresión.');

    toast.error.calls.reset();
    button('Guardar como PDF').click();
    await settle();
    expect(toast.error).toHaveBeenCalledOnceWith('No se pudo preparar el documento de impresión.');
  });

  it('«Guardar como PDF» manda al mismo diálogo el mismo HTML y papel que la prueba de impresión, y avisa del destino (r2 H2)', async () => {
    await setup({ formatType: 'quotation' });
    await changeFontSize();
    await afterDebounce();

    button('Prueba de impresión').click();
    await settle();
    const [testHtml, testCopies, testOptions] = printer.printGatewayHtml.calls.mostRecent().args;
    printer.printGatewayHtml.calls.reset();

    button('Guardar como PDF').click();
    await settle();

    expect(printer.printGatewayHtml).toHaveBeenCalledOnceWith(testHtml, testCopies, testOptions);
    // An editor print says nothing about how this device prints (r3 H1).
    expect(testOptions).toEqual({ detectDialog: false, sandbox: true });
    expect(toast.info).toHaveBeenCalledWith(
      'En el diálogo de impresión elige «Guardar como PDF» como destino.',
      undefined,
      4000,
    );
    expect(root().textContent).not.toContain('Descargar PDF');
  });

  it('r2 H7: con la vista previa desfasada no se imprime ni se guarda como PDF, y cada motivo está en el title', async () => {
    await setup({ formatType: 'quotation' });
    // The sticky header puts the action's `title` on its `app-button` host.
    const title = (label: string) => button(label).closest('app-button')?.getAttribute('title') ?? '';
    expect(isDisabled('Prueba de impresión')).toBeFalse();
    expect(isDisabled('Guardar como PDF')).toBeFalse();

    // 1. A change waits out the debounce: the paper still shows the previous render.
    facade().updateDraftDefinition((draft) => ({ ...draft, styles: { ...draft.styles, font_size_base_pt: 12 } }));
    await settle();
    for (const label of ['Prueba de impresión', 'Guardar como PDF']) {
      expect(isDisabled(label)).withContext(label).toBeTrue();
      expect(title(label)).toContain('Espera a que la vista previa se actualice');
    }
    // r7 H19: the brief wait stays in the tooltip, it does not flash a note.
    expect(root().querySelector('[data-testid="print-editor-print-blocked"]')).toBeNull();
    page()['onAction']('print-test');
    page()['onAction']('pdf');
    await settle();
    expect(printer.printGatewayHtml).not.toHaveBeenCalled();
    await afterDebounce();
    expect(isDisabled('Prueba de impresión')).toBeFalse();

    // 2. The last preview was rejected: the facade keeps the previous good HTML.
    facade().previewConfigError.set('El ancho imprimible no cabe en el papel.');
    await settle();
    for (const label of ['Prueba de impresión', 'Guardar como PDF']) {
      expect(isDisabled(label)).withContext(label).toBeTrue();
      expect(title(label)).toContain('La vista previa no se pudo actualizar');
    }
    // r7 H19: a lasting reason is visible text, not only a tooltip.
    expect(root().querySelector('[data-testid="print-editor-print-blocked"]')?.textContent).toContain(
      'La vista previa no se pudo actualizar',
    );
    facade().previewConfigError.set(null);
    await settle();
    expect(root().querySelector('[data-testid="print-editor-print-blocked"]')).toBeNull();

    // 3. Variables mode shows labels, not values.
    client.previewFormat.and.returnValue(of({ ...PREVIEW, html: '<html><body>{{customer.name}}</body></html>' }) as never);
    facade().setPreviewMode('tokenized');
    await settle();
    for (const label of ['Prueba de impresión', 'Guardar como PDF']) {
      expect(isDisabled(label)).withContext(label).toBeTrue();
      expect(title(label)).toContain('se imprimirían las etiquetas');
    }
    facade().setPreviewMode('dummy');
    await settle();
    expect(isDisabled('Prueba de impresión')).toBeFalse();
    expect(isDisabled('Guardar como PDF')).toBeFalse();
  });

  it('r2 H6: al previsualizar una factura con plantilla congelada en su perfil lo avisa; sin ella no hay aviso', async () => {
    await setup({ formatType: 'quotation' });
    expect(root().querySelector('[data-testid="print-editor-profile-template"]')).toBeNull();

    client.previewFormat.and.returnValue(
      of({ ...PREVIEW, template_source: 'document_profile', template_name: 'Factura clásica' }) as never,
    );
    await facade().refreshPreview(undefined, true);
    await settle();

    const note = root().querySelector('[data-testid="print-editor-profile-template"]');
    expect(note?.textContent?.replace(/\s+/g, ' ')).toContain(
      'Esta factura se reimprime con la plantilla de su perfil: Factura clásica. La vista previa muestra esa plantilla.',
    );

    client.previewFormat.and.returnValue(of(PREVIEW) as never);
    await facade().refreshPreview(undefined, true);
    await settle();
    expect(root().querySelector('[data-testid="print-editor-profile-template"]')).toBeNull();
  });

  it('r9 H15: el selector de datos de ejemplo vive en la columna de la vista previa, no en el encabezado fijo', async () => {
    await setup({ formatType: 'quotation' });
    const picker = root().querySelector('[data-testid="template-sample-data-picker"]');
    expect(picker).toBeTruthy();
    expect(picker!.closest('[data-testid="template-editor-preview"]')).toBeTruthy();
    expect(picker!.closest('[data-testid="template-editor-toolbar"]')).toBeNull();
  });

  it('r9 H17: «Usar otra plantilla» reinicia la sesión de Vex: no queda una propuesta del diseño anterior', async () => {
    await setup({ formatType: 'quotation' });
    page()['vex'].proposal.set('Cambio de Vex pendiente');
    const modal = fixture.debugElement.query(By.directive(PrintLibraryModalComponent));
    expect(modal).toBeTruthy();
    (modal.componentInstance as PrintLibraryModalComponent).applied.emit();
    await settle();
    expect(page()['vex'].proposal()).toBeNull();
  });

  it('r6 H6: si el documento elegido no se pudo leer, la vista previa avisa que muestra datos de ejemplo', async () => {
    await setup({ formatType: 'quotation' });
    expect(root().querySelector('[data-testid="print-editor-sample-fallback"]')).toBeNull();

    client.previewFormat.and.returnValue(of({ ...PREVIEW, sample_fallback: true }) as never);
    await facade().refreshPreview(77, true);
    await settle();
    expect(root().querySelector('[data-testid="print-editor-sample-fallback"]')?.textContent?.replace(/\s+/g, ' ')).toContain(
      'No se pudo cargar el documento elegido. La vista previa muestra datos de ejemplo',
    );

    client.previewFormat.and.returnValue(of(PREVIEW) as never);
    await facade().refreshPreview(undefined, true);
    await settle();
    expect(root().querySelector('[data-testid="print-editor-sample-fallback"]')).toBeNull();
  });

  it('r1 H5: sin permiso de gestión los editores de bloques y columnas son de solo lectura y no hay «Sin guardar»', async () => {
    permissions = ['store:templates:read'];
    await setup({ formatType: 'quotation' });
    const sections = fixture.debugElement.query(By.directive(PrintSectionsEditorComponent))
      .componentInstance as PrintSectionsEditorComponent;

    expect(sections.readOnly()).toBeTrue();
    sections.moveSectionTo(1, 0);
    sections.toggleSection('sec_header', false);
    page()['onDefinitionChanged']({ ...definition(), styles: { font_size_base_pt: 11 } });
    await settle();

    expect(facade().draftDefinition()).toEqual(definition());
    expect(page().hasUnsavedChanges()).toBeFalse();
    expect(text()).not.toContain('Sin guardar');
    expect(root().querySelector('fieldset[data-testid^="print-section-body-"][disabled]')).not.toBeNull();
  });

  it('r1 H5: una plantilla de Vendix (solo lectura) tampoco se puede cambiar desde los editores', async () => {
    await setup({ id: '7' });
    client.getLibraryTemplate.and.returnValue(of(libraryTemplate({ is_system: true, store_id: null, editable: false })));
    params.next(convertToParamMap({ id: '7' }));
    await settle();
    const sections = fixture.debugElement.query(By.directive(PrintSectionsEditorComponent))
      .componentInstance as PrintSectionsEditorComponent;

    sections.moveSectionTo(1, 0);
    await settle();

    expect(sections.readOnly()).toBeTrue();
    expect(page().hasUnsavedChanges()).toBeFalse();
  });

  it('r1 H7: las variables que no existen se avisan en la columna de edición, fuera del panel Variables', async () => {
    await setup({ formatType: 'quotation' });
    validate.and.returnValue(
      of({
        valid: false,
        issues: [{ key: 'tienda.nombre', field: 'custom_template', index: 0, line: 1, column: 1, message: 'No existe' }],
      }),
    );
    await changeFontSize();
    await afterValidation();

    const notice = root().querySelector('[data-testid="template-editor-variable-issues"]');
    expect(notice?.textContent).toContain('Hay 1 variable que no existe.');
    expect(notice?.textContent).toContain('tienda.nombre');
  });

  it('r6 H17: el panel Variables dice en qué bloques se escriben las variables de impresión', async () => {
    await setup({ formatType: 'quotation' });
    (fixture.componentInstance as unknown as { sidePanel: { set(v: string): void } }).sidePanel.set('variables');
    await settle();
    const panel = fixture.debugElement.query(By.directive(TemplateVariablesPanelComponent))
      .componentInstance as TemplateVariablesPanelComponent;
    expect(panel.noTargetHint()).toContain('«Texto personalizado»');
    expect(panel.noTargetHint()).toContain('«Plantilla personalizada»');
  });

  it('r1 H22: Guardar no se apaga mientras se revisan las variables; guardar espera la respuesta y la respeta', async () => {
    await setup({ formatType: 'quotation' });
    const answer = new Subject<{ valid: boolean; issues: unknown[] }>();
    validate.and.returnValue(answer.asObservable());
    await changeFontSize();
    await new Promise((resolve) => setTimeout(resolve, 450));
    await settle();

    // The check is still pending: Guardar is not disabled by it.
    expect(page()['validation'].status()).toBe('checking');
    expect(button('Guardar').disabled).toBeFalse();

    button('Guardar').click();
    await settle();
    expect(client.updateFormat).not.toHaveBeenCalled();

    answer.next({
      valid: false,
      issues: [{ key: 'tienda.nombre', field: 'custom_template', index: 0, line: 1, column: 1, message: 'No existe' }],
    });
    await settle();
    expect(client.updateFormat).not.toHaveBeenCalled();
    expect(button('Guardar').disabled).toBeTrue();
  });

  it('r1 H22: si la revisión pendiente sale bien, el guardado sigue y guarda', async () => {
    await setup({ formatType: 'quotation' });
    const answer = new Subject<{ valid: boolean; issues: unknown[] }>();
    validate.and.returnValue(answer.asObservable());
    await changeFontSize();
    await new Promise((resolve) => setTimeout(resolve, 450));
    await settle();

    button('Guardar').click();
    await settle();
    answer.next({ valid: true, issues: [] });
    await settle();

    expect(client.updateFormat).toHaveBeenCalledTimes(1);
  });

  it('r1 H20: con una propuesta de Vex pendiente el marco lo sabe (la barra se repite en celular)', async () => {
    await setup({ formatType: 'quotation' });
    const layout = fixture.debugElement.query(By.directive(TemplateEditorLayoutComponent))
      .componentInstance as TemplateEditorLayoutComponent;
    expect(layout.vexProposalPending()).toBeFalse();

    page()['vex'].preview({
      document: { definition: { ...definition(), styles: { font_size_base_pt: 13 } } as PrintFormatDefinition },
      summary: 'Letra más grande',
      touchedBlockId: null,
    } as never);
    await settle();

    expect(layout.vexProposalPending()).toBeTrue();
    // r4 H2 · saving now would store the proposal without «Aplicar».
    expect(page()['canSave']()).toBeFalse();
    expect(page()['saveBlockedReason']()).toBe('Aplica o descarta la propuesta de Vex primero.');
  });

  it('«Más» abre el historial y «Restaurar de fábrica» pasa por su confirmación; al restaurar recarga', async () => {
    await setup({ formatType: 'quotation' });
    const drawer = fixture.debugElement.query(By.directive(TemplateHistoryDrawerComponent))
      .componentInstance as TemplateHistoryDrawerComponent;
    const restoreFactory = spyOn(drawer, 'restoreFactory').and.resolveTo();

    await menu('history');
    expect(api.versions).toHaveBeenCalledWith('print', 'quotation');

    await menu('factory');
    expect(restoreFactory).toHaveBeenCalled();

    fixture.debugElement.query(By.directive(TemplateHistoryDrawerComponent)).triggerEventHandler('restored', {
      kind: 'factory',
    });
    await settle();
    expect(client.getFormatDetail).toHaveBeenCalledTimes(2);
  });

  it('al restaurar una versión el historial sigue abierto y es el mismo, no se cierra y se vuelve a abrir', async () => {
    await setup({ formatType: 'quotation' });
    await menu('history');
    const drawerElement = () => fixture.debugElement.query(By.directive(TemplateHistoryDrawerComponent));
    const before = drawerElement().componentInstance as TemplateHistoryDrawerComponent;
    expect(before.isOpen()).toBeTrue();

    drawerElement().triggerEventHandler('restored', { kind: 'version', version: 2 });
    fixture.detectChanges();
    expect(drawerElement()?.componentInstance).toBe(before);
    await settle();

    expect(drawerElement().componentInstance).toBe(before);
    expect(before.isOpen()).toBeTrue();
    expect(client.getFormatDetail).toHaveBeenCalledTimes(2);
  });

  it('al salir del editor limpia el borrador para el siguiente', async () => {
    await setup({ formatType: 'quotation' });
    fixture.destroy();
    expect(facade().draftDefinition()).toBeNull();
    expect(facade().selectedFormatDetail()).toBeNull();
  });

  describe('QUI-1442 · «Aplicar a todos mis tickets»', () => {
    const ticketDetail = (): StorePrintFormatDetail => ({
      ...detail(),
      format_type: 'dispatch_ticket',
      name: 'Tiquete de despacho',
      definition: {
        ...definition(),
        paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      } as unknown as PrintFormatDefinition,
    });

    async function openTicket(): Promise<void> {
      await setup({ formatType: 'dispatch_ticket' }, () => {
        client.getFormatDetail.and.callFake(() => of(ticketDetail()));
        client.updateFormat.and.callFake(() => of(ticketDetail()));
        client.applyTicketLogoSize.and.returnValue(
          of({ updated: [{ format_type: 'dispatch_ticket', name: 'Tiquete de despacho' }], skipped: [], failed: [] }),
        );
      });
      client.getFormatDetail.calls.reset();
    }

    async function chooseLargeForAll(): Promise<void> {
      (root().querySelector('[data-testid="ticket-logo-large"]') as HTMLElement).click();
      await settle();
      button('Aplicar a todos mis tickets').click();
      await afterValidation();
    }

    it('pide confirmar; guarda lo pendiente, aplica el tamaño y reabre el ticket', async () => {
      await openTicket();
      await chooseLargeForAll();
      expect(client.applyTicketLogoSize).not.toHaveBeenCalled();
      expect(page()['applyLogoMessage']()).toContain('También se guardan los cambios de esta plantilla');

      await page()['confirmApplyLogo']();
      await settle();

      expect(client.updateFormat).toHaveBeenCalledBefore(client.applyTicketLogoSize);
      expect(client.applyTicketLogoSize).toHaveBeenCalledOnceWith({ preset: 'large' });
      expect(client.getFormatDetail).toHaveBeenCalledOnceWith('dispatch_ticket');
      expect(page()['logoSizeToApply']()).toBeNull();
    });

    it('si lo pendiente no se pudo guardar, no cambia los demás tickets', async () => {
      await openTicket();
      client.updateFormat.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
      await chooseLargeForAll();

      await page()['confirmApplyLogo']();
      await settle();

      expect(client.updateFormat).toHaveBeenCalledTimes(1);
      expect(client.applyTicketLogoSize).not.toHaveBeenCalled();
      expect(page().hasUnsavedChanges()).toBeTrue();
    });

    it('cerrar la confirmación no cambia nada', async () => {
      await openTicket();
      await chooseLargeForAll();
      page()['onApplyLogoOpenChange'](false);
      await page()['confirmApplyLogo']();

      expect(client.updateFormat).not.toHaveBeenCalled();
      expect(client.applyTicketLogoSize).not.toHaveBeenCalled();
    });
  });

  describe('Diseñar con Vex (QUI-1199 P13)', () => {
    /** What Vex proposes: the same format with a bigger base font. */
    const proposal = () => ({
      document: { definition: { ...definition(), styles: { font_size_base_pt: 13 } } as PrintFormatDefinition },
      summary: 'Letra más grande',
      touchedBlockId: null,
    });
    const vexPage = () => fixture.componentInstance as unknown as {
      sidePanels(): { id: string }[];
      sidePanel(): string | null;
      onSidePanel(id: string | null): void;
      onVexPreview(event: ReturnType<typeof proposal> | null): void;
      onVexApply(event: ReturnType<typeof proposal>): Promise<void>;
    };

    it('aparece con Vex activo y permiso; abrirlo pasa por el plan y monta el panel', async () => {
      await setup({ formatType: 'quotation' });
      expect(vexPage().sidePanels().map((panel) => panel.id)).toEqual(['variables', 'vex']);
      requireFeature.and.returnValue(false);
      vexPage().onSidePanel('vex');
      expect(vexPage().sidePanel()).toBeNull();
      requireFeature.and.returnValue(true);
      vexPage().onSidePanel('vex');
      await settle();
      expect(requireFeature).toHaveBeenCalledWith('vex_editor');
      expect(root().querySelector('app-vex-design-chat-panel')).not.toBeNull();
    });

    it('no se ofrece sin Vex activo ni en una plantilla de Vendix de solo lectura', async () => {
      vexEnabled = false;
      await setup({ formatType: 'quotation' });
      expect(vexPage().sidePanels().map((panel) => panel.id)).toEqual(['variables']);

      fixture.destroy();
      TestBed.resetTestingModule();
      vexEnabled = true;
      await setup({ id: '7' });
      client.getLibraryTemplate.and.returnValue(of(libraryTemplate({ is_system: true, store_id: null, editable: false })));
      params.next(convertToParamMap({ id: '7' }));
      await settle();
      expect(vexPage().sidePanels().map((panel) => panel.id)).toEqual(['variables']);
    });

    it('con «Gestionar plantillas» pero sin rol dueño o administrador no se ofrece (Vex responde 403 a otros roles)', async () => {
      isAdmin = false;
      await setup({ formatType: 'quotation' });
      expect(vexPage().sidePanels().map((panel) => panel.id)).toEqual(['variables']);
    });

    it('la propuesta se ve primero en el papel con la barra Aplicar/Descartar, y Descartar deja todo como estaba', async () => {
      await setup({ formatType: 'quotation' });
      vexPage().onVexPreview(proposal());
      await settle();
      expect(facade().draftDefinition()?.styles).toEqual(jasmine.objectContaining({ font_size_base_pt: 13 }));
      const bar = root().querySelector('[data-testid="template-vex-proposal-bar"]');
      expect(bar?.textContent).toContain('Letra más grande');
      expect(bar?.textContent).toContain('Al aplicarla se guarda como una versión nueva.');

      vexPage().onVexPreview(null);
      await settle();
      expect(facade().draftDefinition()).toEqual(definition());
      expect(page().hasUnsavedChanges()).toBeFalse();
      expect(root().querySelector('[data-testid="template-vex-proposal-bar"]')).toBeNull();
      expect(client.updateFormat).not.toHaveBeenCalled();
    });

    it('Aplicar espera la revisión de variables y guarda como versión de Vex', async () => {
      await setup({ formatType: 'quotation' });
      vexPage().onVexPreview(proposal());
      await settle();
      await vexPage().onVexApply(proposal());
      await settle();
      expect(client.updateFormat).toHaveBeenCalledWith(
        'quotation',
        jasmine.objectContaining({ overrides: jasmine.objectContaining({ styles: { font_size_base_pt: 13 } }) }),
        { versionSource: 'vex' },
      );
    });

    it('si la propuesta deja una variable que no existe, Aplicar no guarda y explica por qué', async () => {
      await setup({ formatType: 'quotation' });
      validate.and.returnValue(
        of({ valid: false, issues: [{ field: 'sections', key: 'store.nombre', message: 'No existe.' }] }),
      );
      vexPage().onVexPreview(proposal());
      await vexPage().onVexApply(proposal());
      expect(client.updateFormat).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledWith(
        'Propuesta aplicada, pero aún no se puede guardar: Corrige la variable que no existe antes de guardar.',
      );
    });
  });

  describe('QUI-1199 r3', () => {
    // The detector remembers per device in localStorage: leave none behind.
    afterEach(() => {
      localStorage.removeItem(PRINT_DIALOG_MODE_KEY);
      localStorage.removeItem(PRINT_DIALOG_HINT_DISMISSED_KEY);
    });

    /** The POS ticket as the facade repairs it: a footer with the non-fiscal legend. */
    function posDetail(): StorePrintFormatDetail {
      return {
        ...detail(),
        format_type: 'pos_sale_ticket',
        name: 'Ticket de venta POS',
        definition: {
          ...definition(),
          sections: [
            {
              id: 'sec_footer',
              type: 'footer',
              title: 'Pie',
              enabled: true,
              order: 1,
              fields: [{ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda', enabled: true }],
            },
          ],
        } as unknown as PrintFormatDefinition,
      };
    }

    it('H1: con impresión directa «Guardar como PDF» queda desactivado, lo explica y no envía nada a la impresora', async () => {
      await setup({ formatType: 'quotation' });
      TestBed.inject(PrintDialogDetectorService).recordPrintDuration(100);
      await settle();

      expect(isDisabled('Guardar como PDF')).toBeTrue();
      expect(isDisabled('Prueba de impresión')).toBeFalse();
      expect(button('Guardar como PDF').closest('app-button')?.getAttribute('title')).toContain('imprime sin diálogo');
      expect(root().querySelector('[data-testid="print-editor-direct-print"]')?.textContent).toContain(
        'Guardar como PDF',
      );

      page()['onAction']('pdf');
      await settle();
      expect(printer.printGatewayHtml).not.toHaveBeenCalled();
    });

    it('H5: una propuesta de Vex que quita la leyenda se descarta con aviso y Aplicar no guarda una versión idéntica', async () => {
      await setup({ formatType: 'pos_sale_ticket' }, () => client.getFormatDetail.and.callFake(() => of(posDetail())));
      // The proposal comes from the Vex panel, so it is open when it is refused.
      page()['sidePanel'].set('vex');
      await settle();
      const vexPage = fixture.componentInstance as unknown as {
        onVexPreview(event: unknown): void;
        onVexApply(event: unknown): Promise<void>;
      };
      const withoutLegend = {
        document: {
          definition: {
            ...posDetail().definition,
            sections: [{ id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 1, fields: [] }],
          },
        },
        summary: 'Sin leyenda',
        touchedBlockId: null,
      };

      vexPage.onVexPreview(withoutLegend);
      await settle();

      expect(page()['vex'].proposal()).toBeNull();
      expect(root().querySelector('[data-testid="print-editor-vex-rejected"]')?.textContent).toContain(
        'Leyenda No Fiscal',
      );
      expect(root().querySelector('[data-testid="template-vex-proposal-bar"]')).toBeNull();
      expect(facade().draftDefinition()?.sections[0].fields?.[0].enabled).toBeTrue();

      await vexPage.onVexApply(withoutLegend);
      await settle();
      expect(client.updateFormat).not.toHaveBeenCalled();
    });

    it('H14: un ticket reparado al abrir no avisa de cambios sin guardar a quien no puede editarlo', async () => {
      permissions = ['store:templates:read'];
      await setup({ formatType: 'pos_sale_ticket' }, () =>
        client.getFormatDetail.and.callFake(() =>
          of({
            ...posDetail(),
            definition: {
              ...posDetail().definition,
              sections: [{ id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 1, fields: [] }],
            },
          }),
        ),
      );

      expect(facade().isDirty()).toBeTrue();
      expect(page().hasUnsavedChanges()).toBeFalse();
    });

    it('H17: un formato «No editable aquí» abierto por URL es de solo lectura y muestra el aviso de D17', async () => {
      await setup({ formatType: 'quotation' }, () =>
        client.listFormats.and.returnValue(
          of([{ format_type: 'quotation', name: 'Cotización', availability: 'not_editable_here' } as never]),
        ),
      );

      expect(root().querySelector('[data-testid="print-editor-read-only"]')?.textContent).toContain(
        'se imprime desde su propio módulo',
      );
      expect(tooltip('Esta plantilla es de solo lectura: duplícala para editarla.')).not.toBeNull();
      await page()['save']();
      expect(client.updateFormat).not.toHaveBeenCalled();
    });

    it('H10: la revisión de variables manda lo guardado como baseline', async () => {
      await setup({ formatType: 'quotation' });
      await afterValidation();

      const request = validate.calls.mostRecent().args[0] as { baseline?: { definition?: unknown } };
      expect(request.baseline?.definition).toEqual(definition());
    });

    it('r11 H16: sin permiso de gestión no se muestran bloqueos de guardado', async () => {
      permissions = ['store:templates:read'];
      await setup({ formatType: 'pos_sale_ticket' }, () => client.getFormatDetail.and.callFake(() => of(posDetail())));
      facade().draftDefinition.update((draft) => ({ ...draft!, columns: [{ id: 'c', key: 'a', label: 'A', enabled: true, width_percent: 50, align: 'left' }] }));
      await settle();

      expect(facade().saveBlockers().length).toBeGreaterThan(0);
      expect(text()).not.toContain('Corrige esto para poder guardar');
    });

    it('guardar con un bloqueo avisa del primer motivo y no guarda', async () => {
      await setup({ formatType: 'pos_sale_ticket' }, () => client.getFormatDetail.and.callFake(() => of(posDetail())));
      facade().draftDefinition.update((draft) => ({ ...draft!, columns: [{ id: 'c', key: 'a', label: 'A', enabled: true, width_percent: 50, align: 'left' }] }));
      await settle();
      const reason = facade().saveBlockers()[0];
      expect(reason).toBeTruthy();

      await page()['save']();

      expect(client.updateFormat).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledOnceWith(reason);
    });

    it('H25: el aviso de bloqueos es un estado cortés, no una alerta', async () => {
      await setup({ formatType: 'pos_sale_ticket' }, () => client.getFormatDetail.and.callFake(() => of(posDetail())));
      facade().draftDefinition.update((draft) => ({ ...draft!, columns: [{ id: 'c', key: 'a', label: 'A', enabled: true, width_percent: 50, align: 'left' }] }));
      await settle();

      const blockers = root().querySelector('[data-testid="print-editor-blockers"]');
      expect(blockers?.getAttribute('role')).toBe('status');
      expect(blockers?.getAttribute('aria-live')).toBe('polite');
    });
  });

  describe('QUI-1199 r5', () => {
    const serverError = () => throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'Error interno' } }));

    it('H4: si la vista previa falla con un 500 el papel lo dice con «Reintentar» y no se imprime lo anterior', async () => {
      await setup({ formatType: 'quotation' });
      client.previewFormat.and.callFake(() => serverError());
      facade().updateDraftDefinition((draft) => ({ ...draft, styles: { ...draft.styles, font_size_base_pt: 12 } }));
      await afterDebounce();

      expect(root().querySelector('[data-testid="print-preview-error"]')).not.toBeNull();
      for (const label of ['Prueba de impresión', 'Guardar como PDF']) {
        expect(isDisabled(label)).withContext(label).toBeTrue();
      }
      page()['onAction']('print-test');
      await settle();
      expect(printer.printGatewayHtml).not.toHaveBeenCalled();

      client.previewFormat.and.returnValue(of(PREVIEW) as never);
      (root().querySelector('[data-testid="print-preview-retry"] button') as HTMLButtonElement).click();
      await settle();
      expect(root().querySelector('[data-testid="print-preview-error"]')).toBeNull();
      expect(isDisabled('Prueba de impresión')).toBeFalse();
    });

    it('H4: si falla la primera carga no queda «Generando…» para siempre', async () => {
      await setup({ formatType: 'quotation' }, () => client.previewFormat.and.callFake(() => serverError()));

      expect(text()).not.toContain('Generando la vista previa');
      expect(root().querySelector('[data-testid="print-preview-error"]')).not.toBeNull();
    });

    it('H19: sin plantilla «Más» solo ofrece volver a plantillas', async () => {
      await setup({ formatType: 'quotation' });
      client.getFormatDetail.and.returnValue(throwError(() => new HttpErrorResponse({ status: 404, error: { message: 'No existe' } })));
      params.next(convertToParamMap({ formatType: 'no_existe' }));
      await settle();

      expect(page()['menuActions']().map((action) => action.id)).toEqual(['back']);
      page()['onAction']('back');
      expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/print');
    });

    it('H19: una dirección inválida vuelve a la lista en vez de ofrecer «Reintentar»', async () => {
      await setup({ formatType: 'quotation' });
      params.next(convertToParamMap({ id: 'abc' }));
      await settle();

      expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/print', { replaceUrl: true });
      expect(toast.error).toHaveBeenCalled();
    });

    it('H20: si la lista falla el editor no se abre editable: muestra el error', async () => {
      await setup({ formatType: 'quotation' }, () => client.listFormats.and.callFake(() => serverError()));

      expect(text()).toContain('No pudimos abrir la plantilla');
      expect(page()['canEdit']()).toBeFalse();
    });

    it('H8: «Usar otra plantilla» solo se ofrece a quien puede editar el formato', async () => {
      await setup({ formatType: 'quotation' });
      expect(page()['menuActions']().map((action) => action.id)).toContain('library');
    });

    it('H8: sin permiso de edición «Usar otra plantilla» no aparece', async () => {
      permissions = ['store:templates:read'];
      await setup({ formatType: 'quotation' });
      expect(page()['menuActions']().map((action) => action.id)).not.toContain('library');
    });

    it('H27: en una plantilla de la biblioteca el menú dice lo mismo que la confirmación', async () => {
      await setup({ id: '7' });
      const factory = page()['menuActions']().find((action) => action.id === 'factory');
      expect(factory?.label).toBe('Volver a la primera versión');
    });
  });

  /**
   * QUI-1443 · Como dueño de un restaurante que ya había personalizado su
   * comanda, quiero ver que hay una nueva y pasarme con un botón, para no
   * perder la mía hasta que yo decida.
   */
  describe('QUI-1443: usar la nueva comanda', () => {
    const kitchen = (available: boolean): StorePrintFormatDetail => ({
      ...detail(),
      format_type: 'kitchen_ticket',
      name: 'Comanda de cocina',
      new_design_available: available,
    });
    const banner = () => fixture.debugElement.query(By.css('[data-testid="print-editor-new-kitchen-design"]'));

    it('la tienda con su comanda anterior ve el botón; al usarlo queda con la nueva y el aviso desaparece', async () => {
      await setup({ formatType: 'kitchen_ticket' }, () => {
        client.getFormatDetail.and.returnValue(of(kitchen(true)));
        client.useNewKitchenDesign.and.returnValue(of(kitchen(false)));
      });
      expect(banner().nativeElement.textContent).toContain('Usar la nueva comanda');

      banner().query(By.css('button')).nativeElement.click();
      await settle();

      expect(client.useNewKitchenDesign).toHaveBeenCalledTimes(1);
      expect(banner()).toBeNull();
    });

    it('con la comanda nueva no hay pestaña «Columnas»: ahí no cambiaría nada', async () => {
      const columnsTab = () => fixture.debugElement.query(By.css('[data-testid="print-editor-tab-columns"]'));
      const sheet = kitchen(false);
      sheet.definition.sections[0].layout = 'sheet';
      await setup({ formatType: 'kitchen_ticket' }, () => {
        client.getFormatDetail.and.returnValue(of(kitchen(true)));
        client.useNewKitchenDesign.and.returnValue(of(sheet));
      });
      page()['editTab'].set('columns');
      await settle();
      expect(columnsTab()).not.toBeNull();

      banner().query(By.css('button')).nativeElement.click();
      await settle();
      expect(columnsTab()).toBeNull();
      expect(page()['activeEditTab']()).toBe('blocks');
    });

    it('sin comanda anterior no hay aviso', async () => {
      await setup({ formatType: 'kitchen_ticket' }, () => client.getFormatDetail.and.returnValue(of(kitchen(false))));
      expect(banner()).toBeNull();
    });

    it('quien no puede cambiar plantillas no ve el aviso', async () => {
      permissions = ['store:templates:read'];
      await setup({ formatType: 'kitchen_ticket' }, () => client.getFormatDetail.and.returnValue(of(kitchen(true))));
      expect(banner()).toBeNull();
    });
  });

  /**
   * QUI-1506 · Como dueño de un restaurante, quiero encender «Valor de los
   * productos» en la plantilla de la comanda, para que el papel diga cuánto
   * cuesta cada plato.
   */
  describe('QUI-1506: valor de los productos en la comanda', () => {
    const card = () => fixture.debugElement.query(By.css('[data-testid="print-editor-item-values"]'));
    const button = () => card().query(By.css('button')).nativeElement as HTMLButtonElement;
    const kitchen = (): StorePrintFormatDetail => ({ ...detail(), format_type: 'kitchen_ticket', name: 'Comanda de cocina' });

    it('sale apagado y al encenderlo queda en el borrador', async () => {
      await setup({ formatType: 'kitchen_ticket' }, () => client.getFormatDetail.and.returnValue(of(kitchen())));
      expect(button().getAttribute('aria-pressed')).toBe('false');

      button().click();
      await settle();

      expect(button().getAttribute('aria-pressed')).toBe('true');
      expect(page()['facade'].draftDefinition()?.show_item_values).toBeTrue();
      expect(page().hasUnsavedChanges()).toBeTrue();
    });

    it('otro documento no lo ofrece', async () => {
      await setup({ formatType: 'pos_sale_ticket' });
      expect(card()).toBeNull();
    });
  });
});
