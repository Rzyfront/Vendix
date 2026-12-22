import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PrintGatewayClientService } from '../../../../../../shared/services/print/print-gateway-client.service';
import { PrintFormatsFacade } from '../../print-formats/services/print-formats.facade';
import { TemplatesApiService } from '../shared/templates-api.service';
import type {
  TemplatesListResponse,
  TemplatesPrintFormatRow,
  TemplatesPrintTemplateRow,
} from '../shared/templates.model';
import { PrintTemplatesListPage } from './print-templates-list.page';

function format(overrides: Partial<TemplatesPrintFormatRow>): TemplatesPrintFormatRow {
  return {
    format_type: 'pos_sale_ticket',
    ref: 'pos_sale_ticket',
    name: 'Ticket de Venta POS',
    category: 'Ventas POS',
    icon: 'receipt',
    is_active: true,
    gateway_enabled: false,
    always_active: false,
    template_id: null,
    template_name: 'Por defecto del sistema',
    is_customized: false,
    availability: 'editable',
    updated_at: '2026-12-01T10:00:00.000Z',
    ...overrides,
  } as TemplatesPrintFormatRow;
}

function libraryTemplate(overrides: Partial<TemplatesPrintTemplateRow>): TemplatesPrintTemplateRow {
  return {
    id: 3,
    ref: 'lib:3',
    format_type: 'pos_sale_ticket',
    format_name: 'Ticket de Venta POS',
    name: 'Ticket minimalista',
    description: null,
    origin: 'store',
    is_shared: false,
    editable: true,
    in_use: false,
    use_kinds: [],
    author: 'Ana Pérez',
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-02T10:00:00.000Z',
    ...overrides,
  };
}

const RESPONSE: TemplatesListResponse = {
  channels: ['print'],
  print: {
    formats: [
      format({}),
      format({
        format_type: 'quotation',
        ref: 'quotation',
        name: 'Cotización',
        category: 'Comercial',
        is_active: false,
        is_customized: true,
        template_name: 'Cotización de la tienda',
      }),
      format({
        format_type: 'withholding_practiced',
        ref: 'withholding_practiced',
        name: 'Certificado de retención',
        category: 'Facturación',
        availability: 'not_editable_here',
      }),
    ],
    templates: [
      libraryTemplate({}),
      libraryTemplate({
        id: 4,
        ref: 'lib:4',
        name: 'Ticket de la organización',
        origin: 'organization',
        is_shared: true,
        editable: false,
        in_use: true,
        use_kinds: ['print_format'],
      }),
    ],
  },
};

describe('PrintTemplatesListPage (QUI-1199 P7)', () => {
  let fixture: ComponentFixture<PrintTemplatesListPage>;
  let api: jasmine.SpyObj<TemplatesApiService>;
  let printClient: jasmine.SpyObj<PrintGatewayClientService>;
  let toast: jasmine.SpyObj<ToastService>;
  let facade: {
    toggleGateway: jasmine.Spy;
    bulkToggleGateway: jasmine.Spy;
  };
  let navigate: jasmine.Spy;
  let permissions: string[];
  const storeSettings = signal<Record<string, unknown> | null>(null);

  afterEach(() => storeSettings.set(null));

  async function setup(listResult: unknown = of(RESPONSE)) {
    api = jasmine.createSpyObj<TemplatesApiService>('TemplatesApiService', [
      'list',
      'usage',
      'setActive',
      'duplicate',
      'remove',
    ]);
    api.list.and.returnValue(listResult as never);
    api.duplicate.and.returnValue(of({ id: 30 }));
    api.setActive.and.returnValue(of({}) as never);
    api.remove.and.returnValue(of({}) as never);
    printClient = jasmine.createSpyObj<PrintGatewayClientService>('PrintGatewayClientService', [
      'previewFormat',
      'cloneLibraryTemplate',
    ]);
    printClient.previewFormat.and.returnValue(
      of({ html: '<p>ticket</p>', width_mm: 80, is_roll: true, definition: {} }) as never,
    );
    printClient.cloneLibraryTemplate.and.returnValue(of({}) as never);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info']);
    facade = {
      toggleGateway: jasmine.createSpy('toggleGateway').and.resolveTo(),
      bulkToggleGateway: jasmine.createSpy('bulkToggleGateway').and.resolveTo(),
    };

    await TestBed.configureTestingModule({
      imports: [PrintTemplatesListPage],
      providers: [
        provideRouter([]),
        { provide: TemplatesApiService, useValue: api },
        { provide: PrintGatewayClientService, useValue: printClient },
        { provide: ToastService, useValue: toast },
        { provide: PrintFormatsFacade, useValue: facade },
        { provide: StoreSettingsFacade, useValue: { settings: storeSettings } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => permissions.includes(p) },
        },
        {
          provide: MenuFilterService,
          useValue: { isPanelPathVisible: () => false, diagnose: () => ({ visible: false }) },
        },
      ],
    }).compileComponents();

    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    fixture = TestBed.createComponent(PrintTemplatesListPage);
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const page = () => fixture.componentInstance;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const cardRefs = () =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid^="template-card-"]'))
      .map((card) => card.getAttribute('data-testid')!.replace('template-card-', ''))
      .filter((ref) => ref !== 'open');

  /** Opens the «Más acciones» menu of a card and clicks one item. */
  async function menuAction(ref: string, action: string): Promise<void> {
    const card = fixture.nativeElement.querySelector(`[data-testid="template-card-${ref}"]`) as HTMLElement;
    (card.querySelector('app-dropdown button') as HTMLButtonElement).click();
    await settle();
    const item = card.querySelector(`[data-testid="template-action-${action}"]`) as HTMLButtonElement | null;
    expect(item).withContext(`${ref}: ${action}`).not.toBeNull();
    item!.click();
    await settle();
  }

  function menuIds(ref: string): string[] {
    const card = fixture.nativeElement.querySelector(`[data-testid="template-card-${ref}"]`) as HTMLElement;
    (card.querySelector('app-dropdown button') as HTMLButtonElement).click();
    fixture.detectChanges();
    const ids = Array.from(card.querySelectorAll('[data-testid^="template-action-"]')).map((item) =>
      item.getAttribute('data-testid')!.replace('template-action-', ''),
    );
    (card.querySelector('app-dropdown button') as HTMLButtonElement).click();
    fixture.detectChanges();
    return ids;
  }

  function clickButton(label: string): void {
    const button = Array.from(document.body.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    expect(button).withContext(label).toBeDefined();
    button!.click();
  }

  /** The confirmation modal comes after the cards: its button is the last one with that label. */
  function clickModalButton(label: string): void {
    const matches = Array.from(document.body.querySelectorAll('button')).filter(
      (candidate) => candidate.textContent?.trim() === label,
    );
    expect(matches.length).withContext(label).toBeGreaterThan(0);
    matches[matches.length - 1].click();
  }

  beforeEach(() => {
    permissions = ['store:templates:read', 'store:templates:manage'];
  });

  afterEach(() => {
    TestBed.inject(ModuleShellActionsService).clear();
  });

  it('muestra un esqueleto de tarjetas mientras carga', async () => {
    await setup(new Subject());
    expect(fixture.nativeElement.querySelector('[data-testid="template-cards-skeleton"]')).not.toBeNull();
  });

  it('lista una tarjeta por formato y por plantilla guardada, con sus estadísticas', async () => {
    await setup();
    expect(api.list).toHaveBeenCalledWith('print');
    expect(cardRefs()).toEqual(['pos_sale_ticket', 'quotation', 'withholding_practiced', 'lib:3', 'lib:4']);
    expect(
      fixture.nativeElement.querySelector('app-list-search-bar').getAttribute('aria-label'),
    ).toBe('Formatos y plantillas');
    expect(text()).toContain('No editable aquí');
    expect(text()).toContain('En uso: Formato de impresión');
  });

  it('la miniatura es el render real del backend al ancho del papel (la de biblioteca, con su id)', async () => {
    await setup();
    printClient.previewFormat.calls.reset();
    const thumbnail = await page()['thumbnailOf']({
      kind: 'template',
      ref: 'lib:3',
      row: RESPONSE.print!.templates[0],
    })();
    expect(printClient.previewFormat).toHaveBeenCalledOnceWith('pos_sale_ticket', undefined, undefined, undefined, 3);
    expect(thumbnail.html).toBe('<p>ticket</p>');
    expect(Math.round(thumbnail.widthPx)).toBe(302); // 80 mm a 96 ppp
  });

  it('la clave de la miniatura cambia con el logo o los datos fiscales de la tienda, aunque updated_at sea null', async () => {
    storeSettings.set({ branding: { logo_url: 'a.png' } });
    await setup();
    const card = { kind: 'format', ref: 'quotation', row: { ...RESPONSE.print!.formats[1], updated_at: null } } as never;
    const before = page()['thumbnailKey'](card);
    expect(before).toContain('sin-version');

    storeSettings.set({ branding: { logo_url: 'b.png' } });
    expect(page()['thumbnailKey'](card)).not.toBe(before);

    storeSettings.set({ branding: { logo_url: 'a.png' } });
    expect(page()['thumbnailKey'](card)).toBe(before);
  });

  it('busca sin distinguir tildes ni mayúsculas', async () => {
    await setup();
    page()['search'].set('cotizacion');
    await settle();
    expect(cardRefs()).toEqual(['quotation']);
  });

  it('filtra por uso, estado y origen', async () => {
    await setup();
    page()['filterValues'].set({ use: 'Comercial' });
    await settle();
    expect(cardRefs()).toEqual(['quotation']);

    page()['filterValues'].set({ status: 'inactive' });
    await settle();
    expect(cardRefs()).toEqual(['quotation', 'lib:3']);

    page()['filterValues'].set({ origin: 'organization' });
    await settle();
    expect(cardRefs()).toEqual(['lib:4']);

    page()['filterValues'].set({ origin: 'factory' });
    await settle();
    expect(cardRefs()).toEqual(['pos_sale_ticket', 'withholding_practiced']);
  });

  it('sin resultados ofrece limpiar los filtros y vuelve a mostrar todo', async () => {
    await setup();
    page()['search'].set('nada que coincida');
    await settle();
    expect(text()).toContain('Sin resultados');
    clickButton('Limpiar filtros');
    await settle();
    expect(cardRefs().length).toBe(5);
  });

  it('P15 · sin formatos muestra el estado vacío con «Actualizar», que vuelve a pedir el listado', async () => {
    await setup(of({ channels: ['print'], print: { formats: [], templates: [] } }));
    expect(text()).toContain('Aún no hay formatos de impresión');
    expect(fixture.nativeElement.querySelector('[data-testid="template-cards-skeleton"]')).toBeNull();
    api.list.and.returnValue(of(RESPONSE) as never);
    clickButton('Actualizar');
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(cardRefs().length).toBe(5);
  });

  it('un error de carga se muestra con «Reintentar» y vuelve a pedir el listado', async () => {
    await setup(throwError(() => ({ status: 500, error: { message: 'Falló el servidor' } })));
    expect(text()).toContain('No pudimos cargar las plantillas de impresión');
    api.list.and.returnValue(of(RESPONSE) as never);
    clickButton('Reintentar');
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(cardRefs().length).toBe(5);
  });

  it('«Editar» abre el editor del formato en su ruta; un formato que no se edita aquí solo se previsualiza', async () => {
    await setup();
    const edit = fixture.nativeElement.querySelector('[aria-label="Editar: Ticket de Venta POS"]') as HTMLElement;
    edit.click();
    await settle();
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/print/pos_sale_ticket');
    expect(fixture.nativeElement.querySelector('[aria-label="Editar: Certificado de retención"]')).toBeNull();
    expect(menuIds('withholding_practiced')).toEqual(['module', 'deactivate', 'gateway']);
  });

  it('un formato que se imprime desde otro módulo no dice «Así se imprime hoy» y ofrece «Ir al módulo»', async () => {
    await setup();
    (fixture.nativeElement.querySelector('[aria-label="Vista previa: Certificado de retención"]') as HTMLElement).click();
    await settle();
    const subtitle = page()['previewRequest']()!.subtitle;
    expect(subtitle).not.toContain('Así se imprime hoy');
    expect(subtitle).toContain('desde su propio módulo');

    await menuAction('withholding_practiced', 'module');
    expect(navigate).toHaveBeenCalledWith('/admin/accounting/taxes/withholding/certificates');
  });

  it('las insignias usan solo variantes sobrias y el género del filtro y de la insignia coincide', async () => {
    await setup();
    const organization = { kind: 'template', ref: 'lib:4', row: RESPONSE.print!.templates[1] } as never;
    expect(page()['badgesOf'](organization).map((badge: { variant: string }) => badge.variant)).not.toContain('service');
    const labels = page()['filterConfigs']().find((filter) => filter.key === 'origin')!.options!.map((option) => option.label);
    expect(labels).toContain('Personalizado');
    expect(labels).not.toContain('Personalizada');
  });

  it('una plantilla editable de la biblioteca se edita en su ruta; la de la organización ajena solo se previsualiza', async () => {
    await setup();
    (fixture.nativeElement.querySelector('[aria-label="Editar: Ticket minimalista"]') as HTMLElement).click();
    await settle();
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/print/library/3');
    expect(fixture.nativeElement.querySelector('[aria-label="Editar: Ticket de la organización"]')).toBeNull();
    expect(
      fixture.nativeElement.querySelector('[aria-label="Vista previa: Ticket de la organización"]'),
    ).not.toBeNull();
  });

  it('duplicar un formato lo guarda como plantilla de la tienda', async () => {
    await setup();
    await menuAction('pos_sale_ticket', 'duplicate');
    expect(api.duplicate).toHaveBeenCalledWith('print', 'pos_sale_ticket');
    expect(toast.success).toHaveBeenCalledWith('Plantilla guardada en la tienda.');
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('activa y desactiva un formato', async () => {
    await setup();
    await menuAction('quotation', 'activate');
    expect(api.setActive).toHaveBeenCalledWith('print', 'quotation', true);
    await menuAction('pos_sale_ticket', 'deactivate');
    clickModalButton('Desactivar');
    await settle();
    expect(api.setActive).toHaveBeenCalledWith('print', 'pos_sale_ticket', false);
  });

  it('r2 H17: desactivar un formato (el ticket POS incluido) no hace nada hasta confirmar, y cancelar lo deja activo', async () => {
    await setup();
    api.setActive.calls.reset();

    await menuAction('pos_sale_ticket', 'deactivate');
    expect(text()).toContain('La caja dejará de imprimir con');
    expect(api.setActive).not.toHaveBeenCalled();

    clickModalButton('Cancelar');
    await settle();
    expect(api.setActive).not.toHaveBeenCalled();
    expect(text()).not.toContain('La caja dejará de imprimir con');
  });

  it('r2 H17: apagar el Print Gateway (de uno o de la lista) también pide confirmación', async () => {
    const withGateway = {
      ...RESPONSE,
      print: {
        ...RESPONSE.print!,
        formats: RESPONSE.print!.formats.map((row) =>
          row.format_type === 'quotation' ? { ...row, gateway_enabled: true } : row,
        ),
      },
    };
    await setup(of(withGateway));
    facade.toggleGateway.calls.reset();
    facade.bulkToggleGateway.calls.reset();

    page()['filterValues'].set({ use: 'Comercial' });
    await settle();
    await page()['runBulkAction']('gateway-off');
    await settle();
    expect(facade.bulkToggleGateway).not.toHaveBeenCalled();
    expect(text()).toContain('dejará de imprimir con el Print Gateway');

    clickModalButton('Cancelar');
    await settle();
    expect(facade.bulkToggleGateway).not.toHaveBeenCalled();

    await page()['runBulkAction']('gateway-off');
    await settle();
    clickModalButton('Desactivar Print Gateway');
    await settle();
    expect(facade.bulkToggleGateway).toHaveBeenCalledWith([withGateway.print.formats[1]], false);
  });

  it('«Usar en el formato» confirma y asigna la plantilla con el mecanismo de siempre', async () => {
    await setup();
    await menuAction('lib:3', 'assign');
    expect(text()).toContain('«Ticket minimalista» pasará a ser lo que la tienda imprime en Ticket de Venta POS');
    clickButton('Usar plantilla');
    await settle();
    expect(printClient.cloneLibraryTemplate).toHaveBeenCalledWith(3);
    expect(toast.success).toHaveBeenCalledWith('Ahora Ticket de Venta POS usa «Ticket minimalista».');
  });

  it('eliminar una plantilla en uso no borra: muestra dónde se usa', async () => {
    await setup();
    api.usage.and.returnValue(
      of({
        in_use: true,
        uses: [{ kind: 'print_format', ref: '11:pos_sale_ticket', label: 'Ticket de Venta POS (Centro)', active: true }],
      }) as never,
    );
    await menuAction('lib:3', 'delete');
    await settle();
    expect(api.usage).toHaveBeenCalledWith('print', 'lib:3');
    expect(document.body.textContent).toContain('Esta plantilla está en uso');
    expect(document.body.textContent).toContain('Ticket de Venta POS (Centro)');
    expect(api.remove).not.toHaveBeenCalled();
  });

  it('eliminar una plantilla sin uso pide confirmación y borra', async () => {
    await setup();
    api.usage.and.returnValue(of({ in_use: false, uses: [] }) as never);
    await menuAction('lib:3', 'delete');
    await settle();
    clickButton('Eliminar');
    await settle();
    expect(api.remove).toHaveBeenCalledWith('print', 'lib:3');
    expect(toast.success).toHaveBeenCalledWith('Plantilla eliminada.');
  });

  it('una plantilla de la organización no editable no ofrece eliminar', async () => {
    await setup();
    expect(menuIds('lib:4')).toEqual(['assign', 'duplicate']);
  });

  it('«Vista previa» de una plantilla de biblioteca pinta lo que imprimiría el formato con ella', async () => {
    await setup();
    printClient.previewFormat.calls.reset();
    // A template the store cannot edit has «Vista previa» as its primary action.
    (fixture.nativeElement.querySelector('[aria-label="Vista previa: Ticket de la organización"]') as HTMLElement).click();
    await settle();
    await settle(); // the modal loads on open, then paints the frame
    expect(printClient.previewFormat).toHaveBeenCalledWith('pos_sale_ticket', undefined, undefined, undefined, 4);
    expect(document.body.querySelector('[data-testid="template-preview"] iframe')).not.toBeNull();
  });

  it('Print Gateway en lote actúa sobre los formatos de la lista filtrada', async () => {
    await setup();
    page()['filterValues'].set({ use: 'Comercial' });
    await settle();
    await page()['runBulkAction']('gateway-on');
    expect(facade.bulkToggleGateway).toHaveBeenCalledWith([RESPONSE.print!.formats[1]], true);
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('publica «Nueva plantilla» en la cabecera y crea desde lo que imprime un documento', async () => {
    await setup();
    const actions = TestBed.inject(ModuleShellActionsService).buttons().map((button) => button.id);
    expect(actions).toEqual(['direct-print', 'new']);
    page()['onCreateFormatChange']('quotation');
    await page()['confirmCreate']();
    expect(api.duplicate).toHaveBeenCalledWith('print', 'quotation');
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/print/library/30');
  });

  it('sin permiso de gestión solo se previsualiza: ni editar, ni acciones de escritura, ni «Nueva plantilla»', async () => {
    permissions = ['store:templates:read'];
    await setup();
    expect(fixture.nativeElement.querySelector('[aria-label="Editar: Ticket de Venta POS"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[aria-label="Vista previa: Ticket de Venta POS"]')).not.toBeNull();
    const libraryCard = fixture.nativeElement.querySelector('[data-testid="template-card-lib:3"]') as HTMLElement;
    expect(libraryCard.querySelector('app-dropdown')).toBeNull();
    expect(TestBed.inject(ModuleShellActionsService).buttons().map((button) => button.id)).toEqual(['direct-print']);
    expect(page()['bulkActions']()).toEqual([]);
  });
});
