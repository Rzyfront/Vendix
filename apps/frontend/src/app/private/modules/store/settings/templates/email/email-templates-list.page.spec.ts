import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { Router, provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ModuleShellActionsService } from '../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { TemplateAssignmentService } from '../../../../../../shared/components/template-assignment/template-assignment.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { TemplatesApiService } from '../shared/templates-api.service';
import type { TemplatesEmailRow, TemplatesListResponse } from '../shared/templates.model';
import { EmailTemplatesListPage } from './email-templates-list.page';

function emailRow(overrides: Partial<TemplatesEmailRow>): TemplatesEmailRow {
  return {
    id: 5,
    ref: '5',
    name: 'Recordatorio de cita',
    subject: 'Tu cita es mañana',
    is_active: true,
    variables: [],
    has_design: true,
    active_uses: 0,
    in_use: false,
    use_kinds: [],
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-02T10:00:00.000Z',
    ...overrides,
  };
}

const RESPONSE: TemplatesListResponse = {
  channels: ['email'],
  email: [
    emailRow({ active_uses: 2, in_use: true, use_kinds: ['automatic_email'] }),
    emailRow({ id: 6, ref: '6', name: 'Promoción de diciembre', subject: 'Ofertas', use_kinds: ['campaign'], in_use: true }),
    emailRow({ id: 7, ref: '7', name: 'Bienvenida', subject: 'Hola', is_active: false, has_design: false }),
  ],
};

describe('EmailTemplatesListPage (QUI-1199 P7)', () => {
  let fixture: ComponentFixture<EmailTemplatesListPage>;
  let api: jasmine.SpyObj<TemplatesApiService>;
  let assignments: jasmine.SpyObj<TemplateAssignmentService>;
  let toast: jasmine.SpyObj<ToastService>;
  let permissions: string[];
  const storeSettings = signal<Record<string, unknown> | null>(null);

  async function setup(listResult: unknown = of(RESPONSE)) {
    api = jasmine.createSpyObj<TemplatesApiService>('TemplatesApiService', [
      'list',
      'usage',
      'setActive',
      'duplicate',
      'remove',
      'emailPreview',
    ]);
    api.list.and.returnValue(listResult as never);
    api.duplicate.and.returnValue(of({}) as never);
    api.setActive.and.returnValue(of({}) as never);
    api.remove.and.returnValue(of({}) as never);
    api.emailPreview.and.returnValue(of({ subject: 'Hola Ana', body_html: '<p>Ana</p>' }) as never);
    assignments = jasmine.createSpyObj<TemplateAssignmentService>('TemplateAssignmentService', ['upsert', 'list', 'source']);
    assignments.upsert.and.returnValue(of({}) as never);
    assignments.list.and.returnValue(
      of([{ id: 1, scope: 'order_event', scope_ref: 'shipped', channel: 'email', template_id: 3, enabled: true }]) as never,
    );
    assignments.source.and.returnValue(undefined);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info']);

    await TestBed.configureTestingModule({
      imports: [EmailTemplatesListPage],
      providers: [
        provideRouter([]),
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota', settings: storeSettings } },
        { provide: TemplatesApiService, useValue: api },
        { provide: TemplateAssignmentService, useValue: assignments },
        { provide: ToastService, useValue: toast },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => permissions.includes(p) },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(EmailTemplatesListPage);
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
    const trigger = card.querySelector('app-dropdown button') as HTMLButtonElement | null;
    if (!trigger) return [];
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

  it('lista las plantillas con su uso, estado y tipo de diseño', async () => {
    await setup();
    expect(api.list).toHaveBeenCalledWith('email');
    expect(cardRefs()).toEqual(['5', '6', '7']);
    expect(
      fixture.nativeElement.querySelector('app-list-search-bar').getAttribute('aria-label'),
    ).toBe('Plantillas de correo');
    expect(text()).toContain('En uso: Notificación');
    expect(text()).toContain('No está asignada a ningún envío.');
    expect(text()).toContain('Inactiva');
    expect(text()).toContain('Diseño visual');
  });

  it('busca por nombre o asunto sin distinguir tildes', async () => {
    await setup();
    page()['search'].set('promocion');
    await settle();
    expect(cardRefs()).toEqual(['6']);
    page()['search'].set('ofertas');
    await settle();
    expect(cardRefs()).toEqual(['6']);
  });

  it('filtra por uso (incluido «Sin asignar») y por estado', async () => {
    await setup();
    page()['filterValues'].set({ use: 'campaign' });
    await settle();
    expect(cardRefs()).toEqual(['6']);
    page()['filterValues'].set({ use: 'none' });
    await settle();
    expect(cardRefs()).toEqual(['7']);
    page()['filterValues'].set({ status: 'inactive' });
    await settle();
    expect(cardRefs()).toEqual(['7']);
  });

  it('sin resultados ofrece limpiar los filtros', async () => {
    await setup();
    page()['filterValues'].set({ use: 'workflow_node' });
    await settle();
    expect(text()).toContain('Sin resultados');
    clickButton('Limpiar filtros');
    await settle();
    expect(cardRefs().length).toBe(3);
  });

  it('sin plantillas muestra el estado vacío con «Crear plantilla» que abre el editor', async () => {
    await setup(of({ channels: ['email'], email: [] }));
    expect(text()).toContain('Aún no tienes plantillas de correo');
    const navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    clickButton('Crear plantilla');
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/email/new');
  });

  it('un error de carga se muestra con «Reintentar»', async () => {
    await setup(throwError(() => ({ status: 500, error: { message: 'Falló el servidor' } })));
    expect(text()).toContain('No pudimos cargar las plantillas de correo');
    api.list.and.returnValue(of(RESPONSE) as never);
    clickButton('Reintentar');
    await settle();
    expect(cardRefs().length).toBe(3);
  });

  it('«Editar» abre el editor de esa plantilla dentro del módulo', async () => {
    await setup();
    const navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    (fixture.nativeElement.querySelector('[aria-label="Editar: Bienvenida"]') as HTMLElement).click();
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/email/7');
  });

  it('«Vista previa» pinta lo que renderiza el backend con datos de ejemplo', async () => {
    await setup();
    await menuAction('7', 'preview');
    await settle();
    expect(api.emailPreview).toHaveBeenCalledOnceWith(7);
    expect(document.body.textContent).toContain('Hola Ana');
    expect(document.body.querySelector('[data-testid="template-preview"] iframe')).not.toBeNull();
  });

  it('H30 · la vista previa muestra el asunto y la prevista (preheader) renderizados', async () => {
    await setup();
    api.emailPreview.and.returnValue(
      of({ subject: 'Hola Ana', preheader: 'Tu pedido va en camino', body_html: '<p>Ana</p>' }) as never,
    );
    await menuAction('7', 'preview');
    await settle();
    const preheader = document.body.querySelector('[data-testid="template-preview-preheader"]');
    expect(preheader?.textContent).toContain('Tu pedido va en camino');
    expect(document.body.textContent).toContain('Hola Ana');
  });

  it('P16 · la miniatura de la tarjeta es el correo que renderiza el backend, a 600 px', async () => {
    await setup();
    const row = RESPONSE.email!.find((item) => item.ref === '7')!;
    api.emailPreview.calls.reset();
    const thumbnail = await page()['thumbnailOf'](row)();
    // H16: one request per card, not the detail plus the preview.
    expect(api.emailPreview).toHaveBeenCalledOnceWith(7);
    expect(thumbnail).toEqual({ html: '<p>Ana</p>', widthPx: 600 });
    expect(fixture.nativeElement.querySelector('[data-testid="template-card-7"] app-template-thumbnail')).not.toBeNull();
  });

  it('la clave de la miniatura cambia con la marca de la tienda y la insignia de diseño no usa un color fijo', async () => {
    storeSettings.set({ branding: { logo_url: 'a.png' } });
    await setup();
    const row = RESPONSE.email!.find((item) => item.ref === '7')!;
    const before = page()['thumbnailKey'](row);
    storeSettings.set({ branding: { logo_url: 'b.png' } });
    expect(page()['thumbnailKey'](row)).not.toBe(before);
    expect(page()['badgesOf']({ ...row, has_design: true }).map((badge: { variant: string }) => badge.variant)).not.toContain('service');
  });

  it('duplica una plantilla', async () => {
    await setup();
    await menuAction('6', 'duplicate');
    expect(api.duplicate).toHaveBeenCalledWith('email', '6');
    expect(toast.success).toHaveBeenCalledWith('Plantilla duplicada.');
  });

  it('desactivar una plantilla que usan envíos avisa antes (E-C2); sin usos desactiva directo', async () => {
    await setup();
    await menuAction('5', 'deactivate');
    expect(api.setActive).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('2 envíos la usan');
    clickButton('Desactivar');
    await settle();
    expect(api.setActive).toHaveBeenCalledWith('email', '5', false);

    api.setActive.calls.reset();
    await menuAction('6', 'deactivate');
    expect(api.setActive).toHaveBeenCalledWith('email', '6', false);
  });

  it('activa una plantilla inactiva (que no ofrece «Marcar como predeterminada»)', async () => {
    await setup();
    expect(menuIds('7')).not.toContain('default');
    await menuAction('7', 'activate');
    expect(api.setActive).toHaveBeenCalledWith('email', '7', true);
    expect(toast.success).toHaveBeenCalledWith('Plantilla activada.');
  });

  it('«Marcar como predeterminada» asigna la plantilla al envío elegido con template-assignments, sin cambiar si envía (r7 H2)', async () => {
    await setup();
    await menuAction('6', 'default');
    expect(document.body.textContent).toContain('Marcar como predeterminada');
    const dialog = fixture.debugElement.query(
      (element) => element.name === 'app-template-default-dialog',
    ).componentInstance;
    dialog.onSelect('order_event:shipped');
    await settle();
    await dialog.save();
    expect(assignments.upsert).toHaveBeenCalledWith('order_event', 'shipped', {
      channel: 'email',
      template_id: 6,
      enabled: true,
    });
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('eliminar una plantilla en uso no borra: muestra dónde se usa', async () => {
    await setup();
    api.usage.and.returnValue(
      of({
        in_use: true,
        uses: [{ kind: 'automatic_email', ref: 'service_reminder', label: 'Recordatorio de servicio', active: true }],
      }) as never,
    );
    await menuAction('5', 'delete');
    await settle();
    expect(api.usage).toHaveBeenCalledWith('email', '5');
    expect(document.body.textContent).toContain('Esta plantilla está en uso');
    expect(document.body.textContent).toContain('Recordatorio de servicio');
    expect(api.remove).not.toHaveBeenCalled();
  });

  it('H30 · en uso sin usos activos que listar, el aviso lo explica en vez de dejar la lista vacia', async () => {
    await setup();
    api.usage.and.returnValue(
      of({
        in_use: true,
        uses: [{ kind: 'automatic_email', ref: 'x', label: 'Apagado', active: false }],
      }) as never,
    );
    await menuAction('5', 'delete');
    await settle();
    expect(document.body.querySelector('[data-testid="template-in-use-unlisted"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="template-in-use"] ul')).toBeNull();
    expect(api.remove).not.toHaveBeenCalled();
  });

  it('eliminar una plantilla sin uso pide confirmación y borra', async () => {
    await setup();
    api.usage.and.returnValue(of({ in_use: false, uses: [] }) as never);
    await menuAction('7', 'delete');
    await settle();
    clickButton('Eliminar');
    await settle();
    expect(api.remove).toHaveBeenCalledWith('email', '7');
    expect(toast.success).toHaveBeenCalledWith('Plantilla eliminada.');
  });

  it('sin permiso de gestión solo previsualiza y no publica «Nueva plantilla»', async () => {
    permissions = ['store:templates:read'];
    await setup();
    expect(fixture.nativeElement.querySelector('[aria-label="Editar: Bienvenida"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[aria-label="Vista previa: Bienvenida"]')).not.toBeNull();
    expect(menuIds('7')).toEqual([]);
    expect(TestBed.inject(ModuleShellActionsService).buttons()).toEqual([]);
  });

  it('con permiso publica «Nueva plantilla» en la cabecera del módulo', async () => {
    await setup();
    expect(TestBed.inject(ModuleShellActionsService).buttons().map((button) => button.id)).toEqual(['new']);
  });
});
