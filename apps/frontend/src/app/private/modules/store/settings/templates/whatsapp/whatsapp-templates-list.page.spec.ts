import { Component, input, model, output } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { TemplateAssignmentService } from '../../../../../../shared/components/template-assignment/template-assignment.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type { WaTemplateDesign } from '../../../../../../shared/constants/whatsapp-templates';
import { WhatsappTemplateEditorModalComponent } from '../../../customers/crm/whatsapp-templates/whatsapp-template-editor-modal.component';
import type { WaTemplateRow } from '../../../customers/crm/whatsapp-templates/whatsapp-templates.interface';
import { WhatsappTemplatesService } from '../../../customers/crm/whatsapp-templates/whatsapp-templates.service';
import { TemplatesApiService } from '../shared/templates-api.service';
import type { TemplatesListResponse, TemplatesWhatsappRow } from '../shared/templates.model';
import { WhatsappTemplatesListPage } from './whatsapp-templates-list.page';

/** The real editor (P11 makes it a page) is out of scope: only its inputs matter here. */
@Component({ selector: 'app-wa-template-editor-modal', standalone: true, template: '' })
class EditorModalStub {
  readonly isOpen = model(false);
  readonly template = input<WaTemplateRow | null>(null);
  readonly saved = output<WaTemplateRow>();
}

function design(name: string): WaTemplateDesign {
  return {
    name,
    language: 'es_CO',
    category: 'UTILITY',
    header: null,
    body: { text: 'Hola, tu pedido está listo.', examples: [] },
    footer: null,
    buttons: [],
  };
}

function waRow(overrides: Partial<TemplatesWhatsappRow>): TemplatesWhatsappRow {
  const name = overrides.name ?? 'pedido_listo';
  return {
    id: 9,
    ref: '9',
    name,
    language: 'es_CO',
    category: 'UTILITY',
    status: 'APPROVED',
    design: design(name),
    variable_bindings: { header: '', body: [], buttons: [] },
    rejection_reason: null,
    send_blocker: null,
    editable_in_vendix: true,
    is_active: true,
    meta_template_id: 'meta-9',
    submitted_at: null,
    synced_at: null,
    in_use: false,
    use_kinds: [],
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-02T10:00:00.000Z',
    ...overrides,
  };
}

const RESPONSE: TemplatesListResponse = {
  channels: ['whatsapp'],
  whatsapp: [
    waRow({ in_use: true, use_kinds: ['campaign'] }),
    waRow({
      id: 10,
      ref: '10',
      name: 'promo_navidad',
      category: 'MARKETING',
      status: 'REJECTED',
      rejection_reason: 'INVALID_FORMAT',
      language: 'en_US',
    }),
    waRow({ id: 11, ref: '11', name: 'borrador_nuevo', status: 'DRAFT', meta_template_id: null, is_active: false }),
  ],
};

describe('WhatsappTemplatesListPage (QUI-1199 P7)', () => {
  let fixture: ComponentFixture<WhatsappTemplatesListPage>;
  let api: jasmine.SpyObj<TemplatesApiService>;
  let whatsapp: jasmine.SpyObj<WhatsappTemplatesService>;
  let toast: jasmine.SpyObj<ToastService>;
  let permissions: string[];
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  async function setup(listResult: unknown = of(RESPONSE), routeId: string | null = null) {
    params = new BehaviorSubject(convertToParamMap(routeId ? { id: routeId } : {}));
    api = jasmine.createSpyObj<TemplatesApiService>('TemplatesApiService', [
      'list',
      'usage',
      'setActive',
      'duplicate',
      'remove',
    ]);
    api.list.and.returnValue(listResult as never);
    api.duplicate.and.returnValue(of({}) as never);
    api.setActive.and.returnValue(of({}) as never);
    api.remove.and.returnValue(of({}) as never);
    whatsapp = jasmine.createSpyObj<WhatsappTemplatesService>('WhatsappTemplatesService', ['sync', 'submit']);
    whatsapp.sync.and.returnValue(of({ created: 0, updated: 1 }) as never);
    whatsapp.submit.and.returnValue(of({}) as never);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info']);

    TestBed.configureTestingModule({
      imports: [WhatsappTemplatesListPage],
      providers: [
        // Any URL resolves: the page navigates back to the list on its own.
        provideRouter([{ path: '**', children: [] }]),
        { provide: ActivatedRoute, useValue: { paramMap: params } },
        { provide: TemplatesApiService, useValue: api },
        { provide: WhatsappTemplatesService, useValue: whatsapp },
        { provide: TemplateAssignmentService, useValue: jasmine.createSpyObj('TemplateAssignmentService', ['upsert']) },
        { provide: ToastService, useValue: toast },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => permissions.includes(p) },
        },
      ],
    });
    TestBed.overrideComponent(WhatsappTemplatesListPage, {
      remove: { imports: [WhatsappTemplateEditorModalComponent] },
      add: { imports: [EditorModalStub] },
    });
    await TestBed.compileComponents();

    fixture = TestBed.createComponent(WhatsappTemplatesListPage);
    await settle();
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const page = () => fixture.componentInstance;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const editor = () =>
    fixture.debugElement.query((element) => element.name === 'app-wa-template-editor-modal')
      .componentInstance as EditorModalStub;
  const cardRefs = () =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid^="template-card-"]'))
      .map((card) => card.getAttribute('data-testid')!.replace('template-card-', ''))
      .filter((ref) => ref !== 'open');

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
    const trigger = card.querySelector('app-dropdown button') as HTMLButtonElement;
    trigger.click();
    fixture.detectChanges();
    const ids = Array.from(card.querySelectorAll('[data-testid^="template-action-"]')).map((item) =>
      item.getAttribute('data-testid')!.replace('template-action-', ''),
    );
    trigger.click();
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

  it('lista las plantillas con su estado en Meta, el motivo de rechazo y la burbuja de chat', async () => {
    await setup();
    expect(api.list).toHaveBeenCalledWith('whatsapp');
    expect(cardRefs()).toEqual(['9', '10', '11']);
    expect(text()).toContain('Aprobada');
    expect(text()).toContain('Rechazada');
    expect(text()).toContain('Motivo de Meta:');
    expect(text()).toContain('En uso: Campaña');
    expect(fixture.nativeElement.querySelectorAll('app-wa-template-preview').length).toBe(3);
  });

  it('filtra por categoría, estado en Meta, idioma y activación', async () => {
    await setup();
    page()['filterValues'].set({ category: 'MARKETING' });
    await settle();
    expect(cardRefs()).toEqual(['10']);
    page()['filterValues'].set({ status: 'APPROVED' });
    await settle();
    expect(cardRefs()).toEqual(['9']);
    page()['filterValues'].set({ language: 'es' });
    await settle();
    expect(cardRefs()).toEqual(['9', '11']);
    page()['filterValues'].set({ active: 'inactive' });
    await settle();
    expect(cardRefs()).toEqual(['11']);
  });

  it('el filtro de idioma agrupa las variantes («Español», «Inglés»)', async () => {
    await setup();
    const language = page()['filterConfigs']().find((filter) => filter.key === 'language')!;
    expect(language.options).toEqual([
      { value: 'es', label: 'Español' },
      { value: 'en', label: 'Inglés' },
    ]);
  });

  it('busca por nombre y, sin resultados, ofrece limpiar', async () => {
    await setup();
    page()['search'].set('navidad');
    await settle();
    expect(cardRefs()).toEqual(['10']);
    page()['search'].set('no existe');
    await settle();
    expect(text()).toContain('Sin resultados');
    clickButton('Limpiar filtros');
    await settle();
    expect(cardRefs().length).toBe(3);
  });

  it('sin plantillas muestra el estado vacío con «Nueva plantilla»', async () => {
    await setup(of({ channels: ['whatsapp'], whatsapp: [] }));
    expect(text()).toContain('Aún no tienes plantillas de WhatsApp');
    clickButton('Nueva plantilla');
    await settle();
    expect(editor().isOpen()).toBeTrue();
    expect(editor().template()).toBeNull();
  });

  it('un error de carga se muestra con «Reintentar»', async () => {
    await setup(throwError(() => ({ status: 500, error: { message: 'Falló' } })));
    expect(text()).toContain('No pudimos cargar');
    api.list.and.returnValue(of(RESPONSE) as never);
    clickButton('Reintentar');
    await settle();
    expect(cardRefs().length).toBe(3);
  });

  it('«Editar» abre el editor con la plantilla; una aprobada solo se ve', async () => {
    await setup();
    expect(fixture.nativeElement.querySelector('[aria-label="Ver: pedido_listo"]')).not.toBeNull();
    (fixture.nativeElement.querySelector('[aria-label="Editar: borrador_nuevo"]') as HTMLElement).click();
    await settle();
    expect(editor().isOpen()).toBeTrue();
    expect(editor().template()?.id).toBe(11);
  });

  it('whatsapp/:id abre el editor de esa plantilla y al cerrarlo vuelve al listado', async () => {
    await setup(of(RESPONSE), '10');
    expect(editor().isOpen()).toBeTrue();
    expect(editor().template()?.id).toBe(10);
    const navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    editor().isOpen.set(false);
    page()['onEditorOpenChange'](false);
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp', { replaceUrl: true });
  });

  it('whatsapp/:id de una plantilla que no existe avisa y vuelve al listado', async () => {
    await setup(of(RESPONSE), '999');
    expect(toast.error).toHaveBeenCalledWith('No encontramos esa plantilla de WhatsApp. Puede que se haya eliminado.');
    expect(editor().isOpen()).toBeFalse();
  });

  it('acciones por estado: solo las aprobadas se marcan como predeterminadas; borradores y rechazadas se envían a Meta', async () => {
    await setup();
    expect(menuIds('9')).toEqual(['preview', 'duplicate', 'default', 'deactivate', 'delete']);
    expect(menuIds('10')).toEqual(['preview', 'duplicate', 'submit', 'deactivate', 'delete']);
    expect(menuIds('11')).toEqual(['preview', 'duplicate', 'submit', 'activate', 'delete']);
  });

  it('«Vista previa» muestra la burbuja y el motivo de rechazo', async () => {
    await setup();
    await menuAction('10', 'preview');
    await settle();
    const preview = document.body.querySelector('[data-testid="template-preview"]') as HTMLElement;
    expect(preview.querySelector('app-wa-template-preview')).not.toBeNull();
    expect(preview.textContent).toContain('Rechazada por Meta');
  });

  it('duplica y envía a Meta', async () => {
    await setup();
    await menuAction('9', 'duplicate');
    expect(api.duplicate).toHaveBeenCalledWith('whatsapp', '9');
    await menuAction('11', 'submit');
    expect(whatsapp.submit).toHaveBeenCalledWith(11);
    expect(toast.success).toHaveBeenCalledWith('Plantilla enviada a Meta. Queda en revisión.');
  });

  it('desactivar una plantilla en uso avisa antes; activar va directo', async () => {
    await setup();
    await menuAction('9', 'deactivate');
    expect(api.setActive).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('está en uso en: Campaña');
    clickButton('Desactivar');
    await settle();
    expect(api.setActive).toHaveBeenCalledWith('whatsapp', '9', false);
    await menuAction('11', 'activate');
    expect(api.setActive).toHaveBeenCalledWith('whatsapp', '11', true);
  });

  it('una plantilla ya enviada a Meta no se elimina: ofrece desactivarla', async () => {
    await setup();
    await menuAction('9', 'delete');
    expect(api.usage).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Meta no permite borrar desde Vendix');
    clickButton('Desactivar');
    await settle();
    expect(api.setActive).toHaveBeenCalledWith('whatsapp', '9', false);
    expect(api.remove).not.toHaveBeenCalled();
  });

  it('un borrador sin uso se elimina tras confirmar', async () => {
    await setup();
    api.usage.and.returnValue(of({ in_use: false, uses: [] }) as never);
    await menuAction('11', 'delete');
    await settle();
    clickButton('Eliminar');
    await settle();
    expect(api.remove).toHaveBeenCalledWith('whatsapp', '11');
  });

  it('publica «Actualizar estados» y «Nueva plantilla»; actualizar consulta a Meta y recarga', async () => {
    await setup();
    const buttons = TestBed.inject(ModuleShellActionsService).buttons();
    expect(buttons.map((button) => button.id)).toEqual(['sync', 'new']);
    TestBed.inject(ModuleShellActionsService).run('sync');
    await settle();
    expect(whatsapp.sync).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Estados actualizados.');
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('sin permiso de gestión solo ve y previsualiza', async () => {
    permissions = ['store:templates:read'];
    await setup();
    expect(fixture.nativeElement.querySelector('[aria-label="Editar: borrador_nuevo"]')).toBeNull();
    expect(menuIds('11')).toEqual(['preview']);
    expect(TestBed.inject(ModuleShellActionsService).buttons()).toEqual([]);
  });
});
