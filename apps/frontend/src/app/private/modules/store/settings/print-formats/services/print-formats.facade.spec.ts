import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { HttpErrorResponse } from '@angular/common/http';
import { PrintGatewayClientService } from '../../../../../../shared/services/print/print-gateway-client.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { StorePrintFormatDetail, StorePrintFormatSummary } from '../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade } from './print-formats.facade';

describe('PrintFormatsFacade POS legacy draft preparation', () => {
  let facade: PrintFormatsFacade;
  let client: jasmine.SpyObj<PrintGatewayClientService>;
  let toast: jasmine.SpyObj<ToastService>;

  const detail = (): StorePrintFormatDetail => ({
    format_type: 'pos_sale_ticket', name: 'Ticket POS', category: 'Ventas POS', is_active: true,
    gateway_enabled: true, is_customized: true, template_id: null, template_name: 'Legacy',
    definition: {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [{ id: 'sec_footer', type: 'footer', title: 'Mi pie', enabled: true, order: 8,
        custom_content: 'texto preservado', fields: [{ id: 'f_msg', key: 'receipts.receipt_footer', label: 'Mi despedida', enabled: true, position: 'left' }] }],
      columns: [{ id: 'col_desc', key: 'description', label: 'Detalle propio', enabled: true, width_percent: 100, align: 'left' }],
      styles: { font_family: 'Courier New', primary_color: '#123456' },
    },
    overrides: null, available_tokens: [],
  });

  beforeEach(() => {
    client = jasmine.createSpyObj<PrintGatewayClientService>('PrintGatewayClientService', [
      'getFormatDetail', 'previewFormat', 'previewFormatPdf', 'cloneLibraryTemplate', 'listFormats', 'updateFormat',
      'activateGateway', 'deactivateGateway',
    ]);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['info', 'error', 'success']);
    client.previewFormat.and.returnValue(of({ html: '<p>preview</p>', width_mm: 80, is_roll: true, definition: detail().definition }));
    client.listFormats.and.returnValue(of([]));
    TestBed.configureTestingModule({ providers: [
      PrintFormatsFacade,
      { provide: PrintGatewayClientService, useValue: client },
      { provide: ToastService, useValue: toast },
    ] });
    facade = TestBed.inject(PrintFormatsFacade);
  });

  it('repairs on load while retaining styles, custom fields, and sections without mutating the API detail', async () => {
    const response = detail();
    client.getFormatDetail.and.returnValue(of(response));
    await facade.selectFormat('pos_sale_ticket');

    const draft = facade.draftDefinition()!;
    expect(draft.sections[0].fields).toEqual([
      jasmine.objectContaining({ id: 'f_msg', label: 'Mi despedida', position: 'left' }),
      jasmine.objectContaining({ id: 'f_disclaimer', enabled: true, position: 'center' }),
    ]);
    expect(draft.sections[0].custom_content).toBe('texto preservado');
    expect(draft.styles).toEqual({ font_family: 'Courier New', primary_color: '#123456' });
    expect(draft.columns).toEqual(response.definition.columns);
    expect(response.definition.sections[0].fields).toHaveSize(1);
    expect(toast.info).toHaveBeenCalled();
  });

  it('repairs a cloned POS template and preserves its customizations', async () => {
    const response = detail();
    client.cloneLibraryTemplate.and.returnValue(of(response));
    await facade.cloneTemplate(42);

    expect(facade.draftDefinition()?.sections[0].fields?.map((field) => field.id)).toEqual(['f_msg', 'f_disclaimer']);
    expect(facade.draftDefinition()?.styles?.font_family).toBe('Courier New');
    expect(facade.draftDefinition()?.sections[0].custom_content).toBe('texto preservado');
    expect(toast.info).toHaveBeenCalled();
  });

  // QUI-1199 P16 (B5): la vista previa sigue al borrador mientras se edita, sin pedir una por tecla.
  it('cada cambio del borrador pide una vista previa nueva con el último borrador, agrupando los cambios seguidos', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    client.previewFormat.calls.reset();
    client.previewFormat.and.returnValue(
      of({ html: '<p>editado</p>', width_mm: 80, is_roll: true, definition: detail().definition }),
    );

    jasmine.clock().install();
    try {
      facade.updateDraftDefinition((def) => {
        def.sections[0].title = 'Gracias';
        return def;
      });
      facade.updateDraftDefinition((def) => {
        def.sections[0].title = 'Gracias por tu compra';
        return def;
      });
      jasmine.clock().tick(299);
      expect(client.previewFormat).not.toHaveBeenCalled();
      jasmine.clock().tick(1);
    } finally {
      jasmine.clock().uninstall();
    }
    await Promise.resolve();

    expect(client.previewFormat).toHaveBeenCalledTimes(1);
    const [formatType, draft] = client.previewFormat.calls.mostRecent().args;
    expect(formatType).toBe('pos_sale_ticket');
    expect((draft as { sections: Array<{ title?: string }> }).sections[0].title).toBe('Gracias por tu compra');
    expect(facade.previewHtml()).toBe('<p>editado</p>');
  });

  // QUI-1199 E-P8: el ticket POS no deja ocultar la leyenda no fiscal y lo explica.
  it('bloquea ocultar la leyenda no fiscal del ticket POS con explicación y no cambia el borrador', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    const before = JSON.stringify(facade.draftDefinition());
    toast.info.calls.reset();

    facade.updateField('sec_footer', 'f_disclaimer', { enabled: false });
    facade.updateDraftDefinition((def) => {
      def.sections[0].enabled = false;
      return def;
    });

    expect(JSON.stringify(facade.draftDefinition())).toBe(before);
    expect(toast.info).toHaveBeenCalledTimes(2);
    expect(toast.info.calls.mostRecent().args[0]).toContain('Leyenda No Fiscal');
    expect(facade.saveBlockers()).toEqual([]);
  });

  // QUI-1199 E-P6: guardar con columnas que no suman 100 no llama al API.
  it('no envía el guardado cuando hay bloqueos y muestra el motivo', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    facade.updateDraftDefinition((def) => {
      def.columns![0].width_percent = 80;
      return def;
    });

    expect(facade.saveBlockers().length).toBe(1);
    const saved = await facade.saveCurrentFormat();

    expect(saved).toBeFalse();
    expect(client.updateFormat).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(jasmine.stringContaining('hoy suman 80 %'));
  });

  // QUI-1199 E-P4: un error de sintaxis de la plantilla se explica en la vista previa.
  it('muestra en línea el error de sintaxis de la plantilla personalizada', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    client.previewFormat.and.returnValue(
      throwError(() => new HttpErrorResponse({
        status: 422,
        error: {
          success: false,
          error_code: 'PRINT_TOKEN_SYNTAX_001',
          message: 'Errores de sintaxis en plantilla: Etiqueta "{{" abierta no fue cerrada correctamente con "}}"',
        },
      })),
    );

    await facade.refreshPreview(undefined, true);

    expect(facade.previewConfigError()).toContain('Errores de sintaxis en plantilla');
  });

  // QUI-1199 (P7): «Activar Print Gateway en la lista» of Configuración → Plantillas.
  it('cambia el Print Gateway solo de los formatos listados que lo necesitan, uno tras otro', async () => {
    const summary = (format_type: string, extra: Partial<StorePrintFormatSummary>) =>
      ({ format_type, name: format_type, category: 'Ventas', is_active: true, gateway_enabled: false,
        always_active: false, ...extra }) as StorePrintFormatSummary;
    client.activateGateway.and.returnValue(of({ format_type: 'quotation', gateway_enabled: true }));

    await facade.bulkToggleGateway([
      summary('quotation', {}),
      summary('pos_sale_ticket', { gateway_enabled: true }),
      summary('withholding_practiced', { always_active: true }),
    ], true);

    expect(client.activateGateway).toHaveBeenCalledOnceWith('quotation');
    expect(client.deactivateGateway).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Print Gateway activado en 1 formato.');
  });

  it('si nada cambia lo dice y no llama al backend', async () => {
    await facade.bulkToggleGateway([], false);
    expect(client.deactivateGateway).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith('Los formatos de la lista ya tienen el Print Gateway inactivo.');
  });

  // QUI-1199 r1 H25: the print test and the paper use the same markup, without the click-bridge script.
  it('printableHtml quita el <script> del puente de clics del HTML del backend', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    client.previewFormat.and.returnValue(
      of({
        html: '<html><body><p>ticket</p><script>window.parent.postMessage({a:1}, "*")</script></body></html>',
        width_mm: 80,
        is_roll: true,
        definition: detail().definition,
      }),
    );
    await facade.selectFormat('pos_sale_ticket');

    expect(facade.previewHtml()).toContain('<script>');
    expect(facade.printableHtml()).toBe('<html><body><p>ticket</p></body></html>');
  });

  // QUI-1199 r1 H6 (D92): the PDF is asked for the same draft, document and template the paper shows.
  it('previewPdf pide el PDF del mismo borrador, documento de ejemplo y modo que la vista previa', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    const pdf = new Blob(['%PDF-1.3'], { type: 'application/pdf' });
    client.previewFormatPdf.and.returnValue(of(pdf));
    await facade.selectFormat('pos_sale_ticket');
    await facade.pickPreviewDocument(55);
    facade.setPreviewMode('tokenized');

    await expectAsync(facade.previewPdf()).toBeResolvedTo(pdf);

    const [formatType, draft, documentId, mode, templateId] = client.previewFormatPdf.calls.mostRecent().args;
    expect(formatType).toBe('pos_sale_ticket');
    expect(draft).toEqual(facade.draftDefinition()!);
    expect(documentId).toBe(55);
    expect(mode).toBe('tokenized');
    expect(templateId).toBeUndefined();
  });

  it('previewPdf sin plantilla abierta se rechaza (no hay nada que descargar)', async () => {
    await expectAsync(facade.previewPdf()).toBeRejected();
    expect(client.previewFormatPdf).not.toHaveBeenCalled();
  });
});
