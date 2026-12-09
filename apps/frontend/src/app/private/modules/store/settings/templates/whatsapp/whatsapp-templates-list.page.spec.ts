import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { TemplateAssignmentService } from '../../../../../../shared/components/template-assignment/template-assignment.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type { WaTemplateDesign } from '../../../../../../shared/constants/whatsapp-templates';
import { WhatsappTemplatesService } from './lib/whatsapp-templates.service';
import { TemplatesApiService } from '../shared/templates-api.service';
import type { TemplatesListResponse, TemplatesWhatsappRow } from '../shared/templates.model';
import { WhatsappTemplatesListPage } from './whatsapp-templates-list.page';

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
  let timezone: string;
  let navigate: jasmine.Spy;

  /** Callbacks the page registered with `setInterval` for its Meta polling. */
  let pollTicks: Array<() => void>;

  async function setup(listResult: unknown = of(RESPONSE)) {
    pollTicks = [];
    spyOn(window, 'setInterval').and.callFake(((fn: () => void, delay?: number) => {
      if (delay === 60_000) pollTicks.push(fn);
      return 1;
    }) as never);
    spyOn(window, 'clearInterval');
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
        provideRouter([{ path: '**', children: [] }]),
        { provide: TemplatesApiService, useValue: api },
        { provide: WhatsappTemplatesService, useValue: whatsapp },
        { provide: TemplateAssignmentService, useValue: jasmine.createSpyObj('TemplateAssignmentService', ['upsert', 'list', 'source']) },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { timezone: () => timezone } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => permissions.includes(p) },
        },
      ],
    });
    await TestBed.compileComponents();
    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);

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
    timezone = 'America/Bogota';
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

  it('H28 · muestra la fecha de actualizacion en la zona horaria de la tienda, no la del navegador', async () => {
    timezone = 'Asia/Tokyo';
    await setup(of({ channels: ['whatsapp'], whatsapp: [waRow({ updated_at: '2026-12-02T23:30:00.000Z' })] }));
    expect(text()).toMatch(/Actualizada 3(\/12\/| dic )2026/);
  });

  it('H24 · el aviso del listado dice que una aprobada se duplica, no que se edita', async () => {
    await setup();
    expect(text()).toContain('duplícala');
    expect(text()).not.toContain('Al editar una');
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
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp/new');
  });

  it('un error de carga se muestra con «Reintentar»', async () => {
    await setup(throwError(() => ({ status: 500, error: { message: 'Falló' } })));
    expect(text()).toContain('No pudimos cargar');
    api.list.and.returnValue(of(RESPONSE) as never);
    clickButton('Reintentar');
    await settle();
    expect(cardRefs().length).toBe(3);
  });

  it('r9 H16 · un refresco silencioso que falla conserva la lista y avisa con un toast', async () => {
    await setup();
    api.list.and.returnValue(throwError(() => ({ status: 0, error: { message: 'Sin red' } })));
    await page().load(true);
    await settle();
    expect(cardRefs()).toEqual(['9', '10', '11']);
    expect(text()).not.toContain('No pudimos cargar');
    expect(toast.error).toHaveBeenCalled();
  });

  it('P11 · «Editar» y «Ver» abren la página del editor de esa plantilla; una aprobada solo se ve', async () => {
    await setup();
    (fixture.nativeElement.querySelector('[aria-label="Editar: borrador_nuevo"]') as HTMLElement).click();
    await settle();
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp/11');
    (fixture.nativeElement.querySelector('[aria-label="Ver: pedido_listo"]') as HTMLElement).click();
    await settle();
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp/9');
    expect(fixture.nativeElement.querySelector('app-wa-template-editor-modal')).toBeNull();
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

  it('P16 · «Marcar como predeterminada» asigna la aprobada al envío elegido y recarga', async () => {
    await setup();
    const assignments = TestBed.inject(TemplateAssignmentService) as jasmine.SpyObj<TemplateAssignmentService>;
    assignments.upsert.and.returnValue(of({}) as never);
    assignments.list.and.returnValue(
      of([{ id: 1, scope: 'order_event', scope_ref: 'shipped', channel: 'whatsapp', template_id: 3, enabled: true }]) as never,
    );
    assignments.source.and.returnValue(undefined);
    await menuAction('9', 'default');
    expect(document.body.textContent).toContain('Marcar como predeterminada');
    const dialog = fixture.debugElement.query((element) => element.name === 'app-template-default-dialog')
      .componentInstance;
    dialog.onSelect('order_event:shipped');
    await settle();
    await dialog.save();
    expect(assignments.upsert).toHaveBeenCalledWith('order_event', 'shipped', {
      channel: 'whatsapp',
      template_id: 9,
      enabled: true,
    });
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('P16 · un borrador en uso no se elimina: muestra dónde se usa', async () => {
    await setup();
    api.usage.and.returnValue(
      of({ in_use: true, uses: [{ kind: 'campaign', ref: '4', label: 'Campaña de bienvenida', active: true }] }) as never,
    );
    await menuAction('11', 'delete');
    await settle();
    expect(api.usage).toHaveBeenCalledWith('whatsapp', '11');
    expect(document.body.textContent).toContain('Esta plantilla está en uso');
    expect(document.body.textContent).toContain('Campaña de bienvenida');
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

  /** The listing with one template under review at Meta, which is what starts the polling. */
  const withPending = (): TemplatesListResponse => ({
    ...RESPONSE,
    whatsapp: [...(RESPONSE.whatsapp ?? []), waRow({ id: 12, ref: '12', name: 'en_revision', status: 'PENDING' })],
  });

  // QUI-1199 (H29): the polling that asks Meta for new states is a manage action.
  it('H29 · con plantillas en revisión, quien gestiona consulta a Meta cada minuto', async () => {
    permissions = ['store:templates:read', 'store:templates:manage'];
    await setup(of(withPending()));
    expect(pollTicks.length).toBe(1);
    whatsapp.sync.calls.reset();
    pollTicks[0]();
    await settle();
    expect(whatsapp.sync).toHaveBeenCalledTimes(1);
  });

  it('H30 · el sondeo a Meta se pausa con la pestaña oculta y se reanuda al volver', async () => {
    permissions = ['store:templates:read', 'store:templates:manage'];
    await setup(of(withPending()));
    expect(pollTicks.length).toBe(1);
    const hidden = spyOnProperty(document, 'hidden', 'get');
    hidden.and.returnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(window.clearInterval).toHaveBeenCalled();
    expect(pollTicks.length).toBe(1);
    hidden.and.returnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(pollTicks.length).toBe(2);
  });

  it('H29 · quien solo puede ver no sondea ni consulta a Meta', async () => {
    permissions = ['store:templates:read'];
    await setup(of(withPending()));
    expect(pollTicks).toEqual([]);
    expect(whatsapp.sync).not.toHaveBeenCalled();
  });
});
