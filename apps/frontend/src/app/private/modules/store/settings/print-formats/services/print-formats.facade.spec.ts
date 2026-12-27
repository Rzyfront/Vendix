import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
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
      'getFormatDetail', 'previewFormat', 'cloneLibraryTemplate', 'listFormats', 'updateFormat',
      'activateGateway', 'deactivateGateway', 'applyTicketLogoSize',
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

  it('lists blocks in paper order when an override left them out of order, and opens clean', async () => {
    const response = detail();
    response.format_type = 'fiscal_electronic_invoice' as typeof response.format_type;
    response.definition.sections = [
      { id: 'sec_totals', type: 'totals_summary', title: 'Totales', enabled: true, order: 3, fields: [] },
      { id: 'sec_header', type: 'header', title: 'Cabecera', enabled: true, order: 1, fields: [] },
      { id: 'sec_customer', type: 'customer_info', title: 'Cliente', enabled: true, order: 2, fields: [] },
    ];
    client.getFormatDetail.and.returnValue(of(response));
    await facade.selectFormat('fiscal_electronic_invoice');

    expect(facade.draftDefinition()!.sections.map((section) => section.id)).toEqual(['sec_header', 'sec_customer', 'sec_totals']);
    expect(facade.draftDefinition()!.sections.map((section) => section.order)).toEqual([1, 2, 3]);
    expect(facade.isDirty()).toBeFalse();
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

  it('toggleGateway toma el estado de la respuesta y no vuelve a pedir la lista de formatos', async () => {
    const row = { format_type: 'quotation', name: 'Cotizacion', category: 'Ventas', is_active: true,
      gateway_enabled: false, always_active: false } as StorePrintFormatSummary;
    facade.formats.set([row]);
    client.activateGateway.and.returnValue(of({ format_type: 'quotation', gateway_enabled: true }));
    client.listFormats.calls.reset();

    await facade.toggleGateway('quotation', false);

    expect(client.listFormats).not.toHaveBeenCalled();
    expect(facade.formats()[0].gateway_enabled).toBeTrue();
    expect(toast.success).toHaveBeenCalled();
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

  // QUI-1199 r3 H3: the caller needs to know a change was refused.
  it('updateDraftDefinition devuelve false cuando rechaza ocultar la leyenda y true cuando aplica', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');

    const hidden = facade.updateDraftDefinition((def) => {
      def.sections[0].enabled = false;
      return def;
    });
    const renamed = facade.updateDraftDefinition((def) => {
      def.sections[0].title = 'Otro pie';
      return def;
    });

    expect(hidden).toBeFalse();
    expect(renamed).toBeTrue();
    expect(facade.draftDefinition()?.sections[0].enabled).toBeTrue();
  });

  // QUI-1199 r3 H11: a response that arrives after another template opened is ignored.
  it('la respuesta tardía de un formato anterior no pisa al que se abrió después', async () => {
    const slow = new Subject<StorePrintFormatDetail>();
    client.getFormatDetail.and.callFake((type) =>
      type === 'quotation' ? slow.asObservable() : of(detail()),
    );

    const first = facade.selectFormat('quotation');
    await facade.selectFormat('pos_sale_ticket');
    slow.next({ ...detail(), format_type: 'quotation', name: 'Cotización' });
    slow.complete();
    await first;

    expect(facade.selectedFormatDetail()?.format_type).toBe('pos_sale_ticket');
    expect(facade.isLoading()).toBeFalse();
  });

  it('una vista previa que termina tarde, después de cerrar el editor, no pinta nada', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    const late = new Subject<{ html: string; width_mm: number; is_roll: boolean; definition: unknown }>();
    client.previewFormat.and.returnValue(late.asObservable() as never);

    const pending = facade.refreshPreview(undefined, true);
    facade.clearSelection();
    late.next({ html: '<p>viejo</p>', width_mm: 80, is_roll: true, definition: {} });
    late.complete();
    await pending;

    expect(facade.previewHtml()).toBe('');
    expect(facade.isPreviewLoading()).toBeFalse();
  });

  // QUI-1199 r7 H18: a stale preview is cancelled, not just ignored when it lands.
  it('una vista previa nueva cancela la que sigue en vuelo y solo pinta la última', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    const stale = new Subject<{ html: string; width_mm: number; is_roll: boolean; definition: unknown }>();
    const fresh = new Subject<{ html: string; width_mm: number; is_roll: boolean; definition: unknown }>();
    client.previewFormat.and.returnValues(stale.asObservable() as never, fresh.asObservable() as never);

    const first = facade.refreshPreview(undefined, true);
    expect(stale.observed).toBeTrue();
    const second = facade.refreshPreview(undefined, true);

    expect(stale.observed).withContext('the stale HTTP request is unsubscribed (aborted)').toBeFalse();
    await first;
    fresh.next({ html: '<p>nuevo</p>', width_mm: 80, is_roll: true, definition: {} });
    fresh.complete();
    await second;

    expect(String(facade.previewHtml())).toContain('nuevo');
    expect(facade.isPreviewLoading()).toBeFalse();
  });

  it('un cambio del borrador cancela la vista previa en vuelo aunque la nueva espere su pausa', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    const stale = new Subject<{ html: string; width_mm: number; is_roll: boolean; definition: unknown }>();
    client.previewFormat.and.returnValue(stale.asObservable() as never);

    const pending = facade.refreshPreview(undefined, true);
    jasmine.clock().install();
    try {
      facade.updateDraftDefinition((d) => ({ ...d, styles: { ...d.styles, font_family: 'Arial' } }));
      expect(stale.observed).toBeFalse();
      await pending;
    } finally {
      jasmine.clock().uninstall();
    }
  });

  // QUI-1199 r3 H15: nothing of the previous editor stays on the next one.
  it('abrir un editor reinicia el modo «Ver variables» y el zoom del anterior', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    facade.setPreviewMode('tokenized');
    facade.setZoom(150);

    await facade.selectFormat('pos_sale_ticket');

    expect(facade.previewMode()).toBe('dummy');
    expect(facade.zoomLevel()).toBe(100);
  });

  // QUI-1199 r3 H10: the editor asks the variable check with what it opened as baseline.
  it('baselineDefinition es lo guardado: no cambia al editar y sigue al guardar', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    client.updateFormat.and.returnValue(of(detail()));

    facade.updateDraftDefinition((def) => {
      def.sections[0].title = 'Editado';
      return def;
    });
    expect(facade.baselineDefinition()?.sections[0].title).toBe('Mi pie');

    await facade.saveCurrentFormat();
    expect(facade.baselineDefinition()?.sections[0].title).toBe('Editado');
  });


  it('r11 H17: el guardado queda marcado antes de refrescar la lista, y un fallo del refresco no avisa error', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    client.updateFormat.and.returnValue(of(detail()));
    const list = new Subject<never[]>();
    client.listFormats.and.returnValue(list.asObservable());
    facade.updateDraftDefinition((def) => {
      def.sections[0].title = 'Editado';
      return def;
    });

    expect(await facade.saveCurrentFormat()).toBeTrue();
    expect(facade.isDirty()).toBeFalse();
    expect(facade.isLoading()).toBeFalse();

    list.error(new HttpErrorResponse({ status: 500 }));
    await Promise.resolve();
    expect(toast.error).not.toHaveBeenCalled();
    expect(facade.lastSaveError()).toBeNull();
  });

  it('r11 H3: un guardado que falla deja su error para marcar las variables del 422', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    const error = new HttpErrorResponse({ status: 422, error: { error_code: 'TEMPLATE_VARIABLE_INVALID_001' } });
    client.updateFormat.and.returnValue(throwError(() => error));
    facade.updateDraftDefinition((def) => {
      def.sections[0].title = 'Editado';
      return def;
    });

    expect(await facade.saveCurrentFormat()).toBeFalse();
    expect(facade.lastSaveError()).toBe(error);
  });

  // QUI-1199 r6 H5: one save at a time, and a save that ends after leaving the editor writes nothing back.
  it('r6 H5: un segundo guardado mientras corre el primero no sale y uno que termina tras salir no restaura la selección', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    await facade.selectFormat('pos_sale_ticket');
    const reply = new Subject<StorePrintFormatDetail>();
    client.updateFormat.and.returnValue(reply);
    facade.updateDraftDefinition((def) => {
      def.sections[0].title = 'Editado';
      return def;
    });

    const first = facade.saveCurrentFormat();
    expect(await facade.saveCurrentFormat({ versionSource: 'vex' })).toBeFalse();
    expect(client.updateFormat).toHaveBeenCalledTimes(1);

    facade.clearSelection();
    reply.next(detail());
    reply.complete();
    expect(await first).toBeTrue();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(facade.selectedFormatDetail()).toBeNull();
    expect(facade.isSaving()).toBeFalse();
  });

  // QUI-1199 r5 H4: any failure of the current preview is kept, not swallowed.
  it('r5 H4: un 500 en la vista previa queda en previewError y se limpia al volver a generar', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    client.previewFormat.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'Error interno' } })),
    );
    await facade.selectFormat('pos_sale_ticket');
    expect(facade.previewError()).toBeTruthy();
    expect(facade.previewHtml()).toBe('');
    expect(facade.isPreviewLoading()).toBeFalse();

    client.previewFormat.and.returnValue(
      of({ html: '<p>ok</p>', width_mm: 80, is_roll: true, definition: detail().definition }),
    );
    await facade.refreshPreview(undefined, true);
    expect(facade.previewError()).toBeNull();
    expect(facade.previewHtml()).toBe('<p>ok</p>');
  });

  // QUI-1199 r5 H8: a late answer of «Usar otra plantilla» must not step on what is open now.
  it('QUI-1442 · aplicar el logo a todos dice cuántos cambiaron y nombra los que no', async () => {
    const row = (format_type: string, name: string) => ({ format_type: format_type as StorePrintFormatDetail['format_type'], name });
    client.applyTicketLogoSize.and.returnValue(
      of({
        updated: [row('pos_sale_ticket', 'Ticket POS'), row('dispatch_ticket', 'Tiquete de despacho')],
        skipped: [row('cash_session_close', 'Cierre de caja')],
        failed: [{ ...row('pos_electronic_invoice', 'Factura POS'), message: 'No se pudo guardar.' }],
      }),
    );

    expect(await facade.applyTicketLogoSize({ preset: 'large' })).toBeTrue();
    expect(client.applyTicketLogoSize).toHaveBeenCalledOnceWith({ preset: 'large' });
    expect(toast.success).toHaveBeenCalledOnceWith('Listo: 2 tickets usan este tamaño de logo.');
    expect(toast.info).toHaveBeenCalledOnceWith('No cambiaron porque usan una plantilla de texto libre: Cierre de caja.');
    expect(toast.error).toHaveBeenCalledOnceWith('Factura POS: No se pudo guardar.');
    expect(facade.isSaving()).toBeFalse();
  });

  it('QUI-1442 · si aplicar el logo falla avisa, no dice que cambió y deja volver a intentar', async () => {
    client.applyTicketLogoSize.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));

    expect(await facade.applyTicketLogoSize({ size_mm: 33 })).toBeFalse();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(facade.isSaving()).toBeFalse();
  });

  it('r5 H8: la respuesta tardía de cloneTemplate se ignora si el editor abrió otra cosa', async () => {
    const late = new Subject<StorePrintFormatDetail>();
    client.cloneLibraryTemplate.and.returnValue(late);
    client.getFormatDetail.and.returnValue(of(detail()));
    const applying = facade.cloneTemplate(42);
    await facade.selectFormat('pos_sale_ticket');
    late.next({ ...detail(), name: 'Otra' });
    late.complete();

    expect(await applying).toBeFalse();
    expect(facade.selectedFormatDetail()?.name).toBe('Ticket POS');
    expect(toast.success).not.toHaveBeenCalled();
  });

  // QUI-1199 r5 H20: the editor opens knowing which formats are not editable here.
  it('r5 H20: si la lista de formatos falla el formato no se abre', async () => {
    client.getFormatDetail.and.returnValue(of(detail()));
    client.listFormats.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    await facade.selectFormat('pos_sale_ticket');

    expect(facade.editorError()).toBeTruthy();
    expect(facade.draftDefinition()).toBeNull();
  });
});
