import { Component, afterNextRender, forwardRef, input, output } from '@angular/core';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideMockStore } from '@ngrx/store/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter, type ParamMap } from '@angular/router';
import { BehaviorSubject, Observable, Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  EmailDesignerChange,
  EmailDesignerComponent,
} from './lib/components/email-designer.component';
import type {
  ApiResponse,
  EmailTemplateDetail,
} from './lib/email-templates.interface';
import { EmailTemplatesService } from './lib/email-templates.service';
import { EMAIL_BASE_TEMPLATES } from './lib/utils/email-base-templates';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { VexDesignChatPanelComponent } from '../../../apps/page-builder/vex-design-chat-panel.component';
import { TemplateVexHostComponent } from '../shared/template-vex-host.component';
import { TemplateHistoryDrawerComponent } from '../shared/template-history-drawer.component';
import { TemplateEditorLayoutComponent } from '../shared/template-editor-layout.component';
import { TemplateVariableTargetRegistry } from '../shared/template-variable-target';
import { TemplateVariablesService } from '../shared/template-variables.service';
import { TemplatesApiService } from '../shared/templates-api.service';
import { EmailTemplateEditorPage } from './email-template-editor.page';
import { EmailPreviewPaneComponent, emailPreviewScale } from './email-preview-pane.component';

/**
 * QUI-1199 (P10) · Editor de correo.
 *
 * Como dueño de una tienda en Configuración → Plantillas → Correo, quiero
 * diseñar el correo, escribir su asunto y la prevista que se lee en la
 * bandeja, verlo como en un computador (600 px) o un celular (375 px) y
 * enviarme una prueba, para mandar a mis clientes exactamente lo que veo.
 *
 * Pasos en pantalla: «Nueva plantilla» → elegir «Promoción» → escribir
 * nombre, asunto y prevista → ver la bandeja y el correo en Escritorio y en
 * Celular → Guardar → «Enviarme una prueba».
 */

/** GrapesJS is never booted in karma: this stub plays the designer's contract. */
@Component({
  selector: 'app-email-designer',
  standalone: true,
  template: '',
  providers: [{ provide: EmailDesignerComponent, useExisting: forwardRef(() => FakeDesignerComponent) }],
})
class FakeDesignerComponent {
  static last: FakeDesignerComponent | null = null;
  readonly mjml = input('');
  readonly readOnly = input(false);
  readonly brandColor = input<string | null>(null);
  readonly brandFont = input<string | null>(null);
  readonly brandLogo = input<string | null>(null);
  readonly focused = output<void>();
  readonly changed = output<EmailDesignerChange>();
  readonly compiled = output<EmailDesignerChange>();
  readonly inserted: string[] = [];
  readonly loaded: string[] = [];
  readonly loadedOptions: Array<{ keepHistory?: boolean } | undefined> = [];

  constructor() {
    FakeDesignerComponent.last = this;
    afterNextRender(() =>
      this.compiled.emit({ mjml: this.mjml(), html: '<html><body>compilado</body></html>' }),
    );
  }
  insertText(token: string): void {
    this.inserted.push(token);
  }
  setMjml(mjml: string, options?: { keepHistory?: boolean }): void {
    this.loaded.push(mjml);
    this.loadedOptions.push(options);
  }
  refresh(): void {}
  readonly viewCalls: string[] = [];
  captureView(): void {
    this.viewCalls.push('capture');
  }
  restoreView(): void {
    this.viewCalls.push('restore');
  }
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

const MJML = '<mjml><mj-body></mj-body></mjml>';

function detail(overrides: Partial<EmailTemplateDetail> = {}): ApiResponse<EmailTemplateDetail> {
  return {
    success: true,
    data: {
      id: 5,
      name: 'Navidad',
      subject: 'Hola',
      preheader: 'Solo hoy',
      body_html: '<html><body><p>Hola</p></body></html>',
      body_text: null,
      is_active: true,
      variables: [],
      active_uses: 0,
      created_at: '',
      updated_at: '',
      design_json: { mjml: MJML },
      ...overrides,
    },
  };
}

describe('EmailTemplateEditorPage (QUI-1199 P10)', () => {
  let fixture: ComponentFixture<EmailTemplateEditorPage>;
  let service: jasmine.SpyObj<EmailTemplatesService>;
  let api: jasmine.SpyObj<TemplatesApiService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let validate: jasmine.Spy;
  let navigate: jasmine.Spy;
  let params: BehaviorSubject<ParamMap>;
  let permissions: string[];
  let vexEnabled: boolean;
  let isAdmin: boolean;
  let requireFeature: jasmine.Spy;
  let branding: Record<string, unknown> | null;
  let fonts: { primary?: string } | null;
  let userStore: { id: number; logo_url?: string | null };

  // Protected members are read through this view, as the old editor spec did.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = () => fixture.componentInstance as any;
  const pane = () => fixture.debugElement.query(By.directive(EmailPreviewPaneComponent)).componentInstance as EmailPreviewPaneComponent;
  const root = () => fixture.nativeElement as HTMLElement;
  const byTestId = (id: string) => root().querySelector<HTMLElement>(`[data-testid="${id}"]`);
  /** The text field inside a shared `app-input`. */
  const field = (id: string) => byTestId(id)!.querySelector('input') as HTMLInputElement;

  async function settle(ms = 0): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, ms));
    fixture.detectChanges();
  }

  /** Preview and variable check answer after their 400 ms debounce. */
  const afterDebounce = () => settle(450);

  async function setup(route: Record<string, string> = { id: '5' }, template = detail()): Promise<void> {
    params = new BehaviorSubject(convertToParamMap(route));
    service = jasmine.createSpyObj<EmailTemplatesService>('EmailTemplatesService', [
      'get',
      'create',
      'update',
      'preview',
      'testSend',
    ]);
    service.get.and.returnValue(of(template));
    service.update.and.returnValue(of(template));
    service.create.and.returnValue(of(detail({ id: 9 })));
    service.preview.and.callFake((payload) =>
      of({
        success: true,
        data: {
          subject: `R:${payload.subject}`,
          preheader: payload.preheader ? `R:${payload.preheader}` : '',
          body_html: '<p>ok</p>',
          customer_found: payload.customer_id ? payload.customer_id !== 404 : false,
        },
      }),
    );
    service.testSend.and.returnValue(of({ success: true, data: { sent_to: 'yo@tienda.co' } }));
    api = jasmine.createSpyObj<TemplatesApiService>('TemplatesApiService', ['duplicate', 'versions', 'restoreFactory']);
    api.duplicate.and.returnValue(of({ id: 30 }));
    api.versions.and.returnValue(of([]));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    requireFeature = jasmine.createSpy('requireFeature').and.returnValue(true);
    validate = jasmine.createSpy('validate').and.returnValue(of({ valid: true, issues: [] }));

    await TestBed.configureTestingModule({
      imports: [EmailTemplateEditorPage],
      providers: [
        provideRouter([]),
        // `app-input` reads the tenant currency through the store.
        provideMockStore({ initialState: {} }),
        // «Cliente real» mounts the customer search, which asks the API.
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } },
        { provide: EmailTemplatesService, useValue: service },
        { provide: TemplatesApiService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        {
          provide: TemplateVariablesService,
          useValue: { validate, catalog: () => of({ channel: 'email', groups: [] }) },
        },
        { provide: StoreSettingsFacade, useValue: { vexEnabled: () => vexEnabled, branding: () => branding, fonts: () => fonts } },
        { provide: PlanPaywallService, useValue: { requireFeature } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            userStore: () => userStore,
            userId: () => 3,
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
      .overrideComponent(EmailTemplateEditorPage, {
        remove: { imports: [EmailDesignerComponent] },
        add: { imports: [FakeDesignerComponent] },
      })
      .compileComponents();

    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    FakeDesignerComponent.last = null;
    fixture = TestBed.createComponent(EmailTemplateEditorPage);
    await settle();
    await settle();
  }

  beforeEach(() => {
    permissions = ['store:templates:read', 'store:templates:manage'];
    vexEnabled = true;
    isAdmin = true;
    branding = null;
    fonts = null;
    userStore = { id: 7 };
  });

  afterEach(() => fixture?.destroy());

  /** QUI-1222 · Drafts live in localStorage: every test starts and ends without them. */
  const DRAFT_KEY_5 = 'vx:email-template-draft:7:3:5';
  function clearDrafts(): void {
    Object.keys(localStorage)
      .filter((key) => key.startsWith('vx:email-template-draft'))
      .forEach((key) => localStorage.removeItem(key));
  }
  beforeEach(clearDrafts);
  afterEach(clearDrafts);

  it('abre la plantilla con su nombre, asunto, prevista y estado, sin cambios por guardar', async () => {
    await setup();
    expect(service.get).toHaveBeenCalledWith(5);
    expect(field('email-editor-name').value).toBe('Navidad');
    expect(field('email-editor-subject').value).toBe('Hola');
    expect(field('email-editor-preheader').value).toBe('Solo hoy');
    expect(root().textContent).toContain('Activa');
    expect(page().hasUnsavedChanges()).toBeFalse();
    expect(page().editView()).toBe('design');
  });

  it('pinta la bandeja (asunto y prevista con datos) y el correo a 600 px en Escritorio y 375 px en Celular', async () => {
    await setup();
    await afterDebounce();
    expect(service.preview.calls.mostRecent().args[0]).toEqual({
      subject: 'Hola',
      preheader: 'Solo hoy',
      body_html: '<html><body>compilado</body></html>',
    });
    expect(byTestId('email-preview-subject')?.textContent?.trim()).toBe('R:Hola');
    expect(byTestId('email-preview-preheader')?.textContent?.trim()).toBe('R:Solo hoy');
    const frame = () => byTestId('email-preview-frame') as HTMLIFrameElement;
    expect(frame().style.width).toBe('600px');

    byTestId('email-preview-mobile')!.querySelector('button')!.click();
    await settle();
    expect(frame().style.width).toBe('375px');
    byTestId('email-preview-desktop')!.querySelector('button')!.click();
    await settle();
    expect(frame().style.width).toBe('600px');
  });

  it('al escribir la prevista la vista previa se actualiza y queda «Sin guardar»', async () => {
    await setup();
    await afterDebounce();
    const input = field('email-editor-preheader');
    input.value = 'Envío gratis {{customer.first_name}}';
    input.dispatchEvent(new Event('input'));
    await afterDebounce();
    expect(service.preview.calls.mostRecent().args[0].preheader).toBe('Envío gratis {{customer.first_name}}');
    expect(page().hasUnsavedChanges()).toBeTrue();
    expect(root().textContent).toContain('Sin guardar');
    // The same validator the save uses checks the preheader too.
    expect(validate.calls.mostRecent().args[0].texts).toContain({
      field: 'preheader',
      text: 'Envío gratis {{customer.first_name}}',
    });
  });

  describe('H4 · vista previa a escala (D104)', () => {
    const widthOf = () => pane().previewWidth();

    it('emailPreviewScale: cabe = 1, no cabe = ancho disponible entre ancho real, redondeado hacia abajo', () => {
      expect(emailPreviewScale(800, 600)).toBe(1);
      expect(emailPreviewScale(600, 600)).toBe(1);
      expect(emailPreviewScale(480, 600)).toBe(0.8);
      expect(emailPreviewScale(450, 600)).toBe(0.75);
      expect(emailPreviewScale(200, 375)).toBe(0.53);
      // Not measured yet: no scale, never a collapsed frame.
      expect(emailPreviewScale(0, 600)).toBe(1);
    });

    async function narrowColumn(px: number): Promise<void> {
      // The column is hidden (display: none, width 0) on the phone layout until «Vista previa» is chosen.
      page().mobileView.set('preview');
      await settle();
      const box = byTestId('email-preview-box')!;
      box.style.boxSizing = 'border-box';
      box.style.width = `${px}px`;
      // ResizeObserver reports on the next frame.
      await settle(100);
      await settle(0);
    }

    it('en una columna angosta «Escritorio» se escala, no se desplaza, y dice «600 px al N %»', async () => {
      await setup();
      await afterDebounce();
      expect(byTestId('email-preview-size')?.textContent).toContain('600 px');
      expect(byTestId('email-preview-size')?.textContent).not.toContain('al ');

      await narrowColumn(400);
      const scale = pane().previewScale() as number;
      expect(scale).toBeLessThan(1);
      const frame = byTestId('email-preview-frame') as HTMLIFrameElement;
      expect(frame.style.width).toBe('600px');
      expect(frame.style.transform).toBe(`scale(${scale})`);
      expect(byTestId('email-preview-size')?.textContent).toContain(`600 px al ${Math.round(scale * 100)} %`);
      // The wrapper takes the scaled size, so there is no horizontal overflow.
      const scaled = byTestId('email-preview-scaled')!;
      expect(scaled.style.width).toBe(`${Math.round(widthOf() * scale)}px`);
      expect(byTestId('email-preview-box')!.scrollWidth).toBeLessThanOrEqual(byTestId('email-preview-box')!.clientWidth);
    });

    it('«Celular» (375 px) cabe donde «Escritorio» se escala, y vuelve a 600 px al ensanchar la columna', async () => {
      await setup();
      await afterDebounce();
      await narrowColumn(450);
      expect(pane().previewScale()).toBeLessThan(1);

      byTestId('email-preview-mobile')!.querySelector('button')!.click();
      await settle();
      expect(byTestId('email-preview-size')?.textContent).toContain('375 px');
      expect(byTestId('email-preview-size')?.textContent).not.toContain('al ');

      await narrowColumn(1000);
      byTestId('email-preview-desktop')!.querySelector('button')!.click();
      await settle();
      expect(pane().previewScale()).toBe(1);
      expect((byTestId('email-preview-frame') as HTMLIFrameElement).style.transform).toBe('scale(1)');
    });

    it('al destruir la página suelta el observador', async () => {
      await setup();
      await afterDebounce();
      const disconnect = spyOn(ResizeObserver.prototype, 'disconnect').and.callThrough();
      fixture.destroy();
      expect(disconnect).toHaveBeenCalled();
    });
  });

  it('r9 H15: el selector de datos de ejemplo vive en la columna de la vista previa, no en el encabezado fijo', async () => {
    await setup();
    const picker = byTestId('template-sample-data-picker');
    expect(picker).toBeTruthy();
    expect(picker!.closest('[data-testid="template-editor-preview"]')).toBeTruthy();
    expect(picker!.closest('[data-testid="template-editor-toolbar"]')).toBeNull();
  });

  it('H12: los avisos de cliente y orden no encontrados usan texto legible, no el color de aviso', async () => {
    await setup();
    page().sampleData.set({ kind: 'real', customer: { id: 404, name: 'Otro' }, order: null });
    await afterDebounce();
    const note = byTestId('customer-not-found')!;
    expect(note.classList).toContain('text-text-primary');
    expect(note.classList).not.toContain('text-warning');
  });

  it('sin prevista la bandeja lo explica', async () => {
    await setup({ id: '5' }, detail({ preheader: null }));
    await afterDebounce();
    expect(byTestId('email-preview-preheader')?.textContent).toContain(
      'Sin prevista: la bandeja mostrará el comienzo del correo.',
    );
  });

  it('con un cliente real la vista previa y la prueba usan sus datos; si no es de la tienda lo avisa', async () => {
    await setup();
    page().sampleData.set({ kind: 'real', customer: { id: 31, name: 'Laura' }, order: null });
    await afterDebounce();
    expect(service.preview.calls.mostRecent().args[0].customer_id).toBe(31);

    page().onAction('test');
    await settle();
    expect(service.update).not.toHaveBeenCalled();
    expect(service.testSend).toHaveBeenCalledWith(5, { customer_id: 31 }, undefined);

    page().sampleData.set({ kind: 'real', customer: { id: 404, name: 'Otro' }, order: null });
    await afterDebounce();
    expect(byTestId('customer-not-found')?.textContent).toContain(
      'No encontramos a este cliente en tu tienda; se muestran datos de ejemplo.',
    );
  });

  it('guarda el diseño, el HTML y la prevista', async () => {
    await setup();
    page().onDesignChanged({ mjml: '<mjml>x</mjml>', html: '<p>nuevo</p>' });
    page().onPreheader('  Solo hasta el domingo ');
    await afterDebounce();
    await page().save();
    expect(service.update).toHaveBeenCalledWith(5, {
      name: 'Navidad',
      subject: 'Hola',
      preheader: 'Solo hasta el domingo',
      body_html: '<p>nuevo</p>',
      design_json: { mjml: '<mjml>x</mjml>' },
    }, {});
    expect(page().hasUnsavedChanges()).toBeFalse();
    expect(toast.success).toHaveBeenCalledWith('Plantilla guardada.');
  });

  it('r11 H3 · el 422 de variables del guardado marca las variables en el editor', async () => {
    await setup();
    page().onSubject('Hola {{orden.numero_malo}}');
    await afterDebounce();
    const issue = { key: 'orden.numero_malo', field: 'subject', index: 5, line: 1, column: 6, message: 'No existe' };
    service.update.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 422,
            error: { error_code: 'TEMPLATE_VARIABLE_INVALID_001', message: 'No existe', details: { issues: [issue], issues_total: 1 } },
          }),
      ),
    );
    expect(await page().save()).toBeFalse();
    expect(page()['validation'].blockingIssues()).toEqual([issue]);
    expect(page().hasUnsavedChanges()).toBeTrue();
  });

  it('r4 H6 · lo que se escribe mientras se guarda queda «Sin guardar»', async () => {
    await setup();
    page().onPreheader('Primera');
    await afterDebounce();
    const response = new Subject<ReturnType<typeof detail>>();
    service.update.and.returnValue(response.asObservable() as never);

    const saving = page().save();
    await afterDebounce();
    page().onSubject('Escrito durante el guardado');
    response.next(detail());
    response.complete();
    expect(await saving).toBeTrue();

    expect(page().hasUnsavedChanges()).toBeTrue();
    expect(service.update.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ subject: 'Hola' }));
  });

  it('r11 H7 · con cambios, la prueba envía el borrador sin guardarlo ni confirmar y avisa a qué correo llegó', async () => {
    await setup();
    page().onSubject('Asunto nuevo');
    page().onPreheader(' Solo hoy ');
    page().onDesignChanged({ mjml: '<mjml>x</mjml>', html: '<p>nuevo</p>' });
    await afterDebounce();
    page().onAction('test');
    await settle();
    await settle();
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(service.update).not.toHaveBeenCalled();
    expect(service.testSend).toHaveBeenCalledWith(5, {}, { subject: 'Asunto nuevo', preheader: 'Solo hoy', body_html: '<p>nuevo</p>' });
    expect(toast.success).toHaveBeenCalledWith('Te enviamos la prueba a yo@tienda.co');
    expect(page().hasUnsavedChanges()).toBeTrue();
  });

  it('r6 H20 · sin cambios la prueba envía lo guardado sin confirmar', async () => {
    await setup();
    page().onAction('test');
    await settle();
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(service.testSend).toHaveBeenCalledWith(5, {}, undefined);
  });

  it('r11 H7 · con cambios el botón dice que la prueba no guarda ni publica', async () => {
    await setup();
    const action = () =>
      page()
        .headerActions()
        .find((item: { id: string }) => item.id === 'test') as { label: string; title: string };
    expect(action().label).toBe('Enviarme una prueba');
    expect(action().title).toBe('');

    page().onName('Cambio');
    await afterDebounce();
    expect(action().label).toBe('Enviarme una prueba');
    expect(action().title).toBe('Te envía lo que ves, sin guardarlo: tus cambios no se publican.');
  });

  it('la prueba se deshabilita con su motivo en una plantilla inactiva', async () => {
    await setup({ id: '5' }, detail({ is_active: false }));
    expect(root().textContent).toContain('Inactiva');
    const test = root().querySelector('[title="Activa la plantilla para enviarte una prueba."]');
    expect(test).not.toBeNull();
  });

  it('nueva plantilla: elige un punto de partida, y Guardar explica qué falta hasta poder crear', async () => {
    await setup({});
    expect(service.get).not.toHaveBeenCalled();
    expect(byTestId('email-editor-gallery')?.textContent).toContain('Elige un punto de partida');
    expect(byTestId('email-preview-empty')?.textContent).toContain(
      'Elige un punto de partida para ver cómo se verá el correo.',
    );
    expect(page().saveBlockedReason()).toBe('Escribe un nombre para la plantilla.');

    const promo = EMAIL_BASE_TEMPLATES.find((base) => base.id === 'promotion')!;
    byTestId('base-promotion')!.click();
    await settle();
    await settle();
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(page().subject()).toBe(promo.subject);
    expect(FakeDesignerComponent.last?.mjml()).toBe(promo.mjml);
    expect(page().html()).toContain('compilado');

    page().onName('Promo');
    await afterDebounce();
    expect(page().canSave()).toBeTrue();
    await page().save();
    expect(service.create).toHaveBeenCalledWith(
      jasmine.objectContaining({ name: 'Promo', preheader: '', design_json: { mjml: promo.mjml } }),
    );
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/email/9', { replaceUrl: true });
  });

  it('r9 H19 · el primer guardado marca la navegación a su dirección como interna, para que el aviso de salir no la intercepte', async () => {
    await setup({});
    byTestId('base-promotion')!.click();
    await settle();
    await settle();
    let internalDuringNavigation: boolean | null = null;
    navigate.and.callFake((() => {
      internalDuringNavigation = page().isNavigatingInternally();
      return Promise.resolve(true);
    }) as never);
    page().onName('Promo');
    await afterDebounce();
    await page().save();
    expect(internalDuringNavigation as boolean | null).toBeTrue();
    await Promise.resolve();
    expect(page().isNavigatingInternally()).toBeFalse();
  });

  it('H10 · la validacion lleva como baseline el contenido guardado que abrio el editor', async () => {
    await setup({ id: '5' });
    page().onSubject('Hola {{customer.apodo}}');
    await afterDebounce();
    const request = validate.calls.mostRecent().args[0];
    expect(request.texts[0]).toEqual({ field: 'subject', text: 'Hola {{customer.apodo}}' });
    expect(request.baseline).toEqual({
      texts: [
        { field: 'subject', text: 'Hola' },
        { field: 'preheader', text: 'Solo hoy' },
        { field: 'body_html', text: '<html><body><p>Hola</p></body></html>' },
      ],
    });
  });

  it('H10 · una plantilla nueva no tiene baseline', async () => {
    await setup({ id: 'new' });
    page().onName('Promo');
    page().onSubject('Hola');
    await afterDebounce();
    const request = validate.calls.mostRecent()?.args[0];
    expect(request?.baseline).toBeUndefined();
  });

  it('H19 · /email/new sin permiso de gestionar muestra el mismo aviso que WhatsApp y no abre la galería', async () => {
    permissions = ['store:templates:read'];
    await setup({ id: 'new' });
    expect(service.get).not.toHaveBeenCalled();
    expect(page().error()).toBe('No tienes permiso para crear plantillas de correo.');
    expect(page().galleryOpen()).toBeFalse();
  });

  it('H18 · la ruta new es la ruta :id: abre la galeria como una plantilla nueva', async () => {
    await setup({ id: 'new' });
    expect(service.get).not.toHaveBeenCalled();
    expect(page().galleryOpen()).toBeTrue();
  });

  it('H23 (D100): el primer guardado pone la URL con el id sin recrear el diseñador ni la conversación con Vex', async () => {
    await setup({});
    byTestId('base-promotion')!.click();
    await settle();
    await settle();
    page().onSidePanel('vex');
    await settle();
    const designer = FakeDesignerComponent.last;
    const vexPanel = root().querySelector('app-vex-design-chat-panel');
    expect(vexPanel).not.toBeNull();
    expect(page().vexKind()).toBe('new');

    page().onName('Promo');
    await afterDebounce();
    await page().save();
    await settle();

    expect(page().templateId()).toBe(9);
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/email/9', { replaceUrl: true });
    expect(FakeDesignerComponent.last).toBe(designer);
    expect(root().querySelector('app-vex-design-chat-panel')).toBe(vexPanel);
    expect(page().vexKind()).toBe('new');

    // The id it already has is not a navigation to follow.
    params.next(convertToParamMap({ id: '9' }));
    await settle();
    expect(service.get).not.toHaveBeenCalled();
    expect(page().hasUnsavedChanges()).toBeFalse();
  });

  it('H22: Guardar no se bloquea mientras se revisan las variables; guardar espera el resultado', async () => {
    await setup();
    await afterDebounce();
    page().onPreheader('Hola {{customer.first_name}}');
    fixture.detectChanges();
    expect(page().validation.status()).toBe('checking');
    expect(page().canSave()).toBeTrue();
    const saving = page().save();
    expect(service.update).not.toHaveBeenCalled();
    await afterDebounce();
    await saving;
    expect(service.update).toHaveBeenCalled();
  });

  it('H22: si la revisión encuentra variables inválidas, guardar no envía nada y lo dice', async () => {
    await setup();
    await afterDebounce();
    validate.and.returnValue(
      of({ valid: false, issues: [{ key: 'cliente.nombre', field: 'preheader', index: 0, line: 1, column: 1, message: 'x' }] }),
    );
    page().onPreheader('{{cliente.nombre}}');
    fixture.detectChanges();
    const saved = await page().save();
    expect(saved).toBeFalse();
    expect(service.update).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith('Corrige la variable que no existe antes de guardar.');
    expect(page().saving()).toBeFalse();
  });

  it('H7/H20: el marco recibe las variables inválidas y si hay una propuesta de Vex pendiente', async () => {
    await setup();
    const layout = () =>
      fixture.debugElement.query(By.directive(TemplateEditorLayoutComponent)).componentInstance as TemplateEditorLayoutComponent;
    expect(layout().variableIssues()).toEqual([]);
    expect(layout().vexProposalPending()).toBeFalse();

    const issue = { key: 'cliente.nombre', field: 'preheader', index: 0, line: 1, column: 1, message: 'x' };
    validate.and.returnValue(of({ valid: false, issues: [issue] }));
    page().onPreheader('{{cliente.nombre}}');
    page().onVexPreview({ document: { subject: 'Nuevo', mjml: '<mjml>vex</mjml>' }, summary: 'Colores', touchedBlockId: null });
    await afterDebounce();
    expect(layout().variableIssues()).toEqual([issue]);
    expect(layout().vexProposalPending()).toBeTrue();
  });

  it('H5: sin permiso el diseñador es de solo lectura y nada marca «Sin guardar»', async () => {
    permissions = ['store:templates:read'];
    await setup();
    expect(FakeDesignerComponent.last?.readOnly()).toBeTrue();
    page().onDesignChanged({ mjml: '<mjml>x</mjml>', html: '<p>x</p>' });
    page().onName('Otro');
    page().onSubject('Otro');
    page().onPreheader('Otro');
    expect(page().hasUnsavedChanges()).toBeFalse();
    expect(page().name()).toBe('Navidad');
    expect(page().html()).not.toContain('<p>x</p>');
    expect(await page().save()).toBeFalse();
    expect(service.update).not.toHaveBeenCalled();
  });

  it('H5: con permiso el diseñador se puede editar', async () => {
    await setup();
    expect(FakeDesignerComponent.last?.readOnly()).toBeFalse();
    page().onDesignChanged({ mjml: '<mjml>x</mjml>', html: '<p>x</p>' });
    expect(page().hasUnsavedChanges()).toBeTrue();
  });

  it('H9 (D94): la galería usa el color y la tipografía de la tienda, y el verde fijo solo sin configuración', async () => {
    // Real shape: the typography is `settings.fonts`, a sibling of `branding` (r2 H1).
    branding = { primary_color: '#7C3AED' };
    fonts = { primary: 'Poppins, sans-serif' };
    await setup({});
    byTestId('base-promotion')!.click();
    await settle();
    expect(page().mjml()).toContain('background-color="#7c3aed"');
    expect(page().mjml()).toContain('font-family="Poppins, Arial, Helvetica, sans-serif"');
    expect(page().mjml()).not.toContain('#1e8e4e');
    fixture.destroy();
    TestBed.resetTestingModule();

    branding = null;
    fonts = null;
    await setup({});
    byTestId('base-promotion')!.click();
    await settle();
    expect(page().mjml()).toContain('#1e8e4e');
    expect(page().mjml()).not.toContain('font-family=');
  });

  it('H8: con una orden real la vista previa y la prueba la usan; si no es de la tienda lo avisa', async () => {
    await setup();
    page().sampleData.set({
      kind: 'real',
      customer: { id: 31, name: 'Laura' },
      order: { id: 905, label: 'Orden 905 · Laura' },
    });
    await afterDebounce();
    expect(service.preview.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ customer_id: 31, order_id: 905 }),
    );

    page().onAction('test');
    await settle();
    expect(service.testSend).toHaveBeenCalledWith(5, { customer_id: 31, order_id: 905 }, undefined);

    service.preview.and.returnValue(
      of({ success: true, data: { subject: 's', preheader: '', body_html: '<p>ok</p>', order_found: false } }),
    );
    page().sampleData.set({ kind: 'real', customer: null, order: { id: 404, label: 'Orden 404' } });
    await afterDebounce();
    expect(byTestId('order-not-found')?.textContent).toContain(
      'No encontramos esta orden en tu tienda; se muestran datos de ejemplo.',
    );
  });

  it('una variable inexistente deshabilita Guardar con el motivo', async () => {
    await setup();
    validate.and.returnValue(
      of({ valid: false, issues: [{ key: 'cliente.nombre', field: 'preheader', index: 0, line: 1, column: 1, message: 'x' }] }),
    );
    page().onPreheader('{{cliente.nombre}}');
    await afterDebounce();
    expect(page().canSave()).toBeFalse();
    expect(page().saveBlockedReason()).toBe('Corrige la variable que no existe antes de guardar.');
  });

  it('una plantilla creada con HTML se edita en Código HTML con aviso', async () => {
    await setup({ id: '5' }, detail({ design_json: null }));
    expect(page().editView()).toBe('code');
    expect(byTestId('html-mode-notice')?.textContent).toContain(
      'Esta plantilla se creó con HTML. Puedes seguir editándola en Código HTML o empezar un diseño visual desde una plantilla base.',
    );
    const code = byTestId('email-editor-code') as HTMLTextAreaElement;
    expect(code.readOnly).toBeFalse();
    code.value = '<p>nuevo</p>';
    code.dispatchEvent(new Event('input'));
    expect(page().html()).toBe('<p>nuevo</p>');
    expect(page().editTabs().map((tab: { id: string }) => tab.id)).toEqual(['code']);
  });

  it('el código de un diseño visual es de solo lectura', async () => {
    await setup();
    page().setEditView('code');
    await settle();
    expect((byTestId('email-editor-code') as HTMLTextAreaElement).readOnly).toBeTrue();
    page().onCode('<p>no debe cambiar</p>');
    expect(page().html()).not.toContain('no debe cambiar');
  });

  it('r4 H21 · volver al diseño refresca el lienzo después del render (afterNextRender, sin setTimeout)', async () => {
    await setup();
    page().setEditView('code');
    await settle();
    page().setEditView('design');
    const designer = FakeDesignerComponent.last!;
    const refresh = spyOn(designer, 'refresh');
    expect(refresh).not.toHaveBeenCalled();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('las variables del panel van al campo enfocado o al cursor del diseñador', async () => {
    await setup();
    const registry = fixture.debugElement.injector.get(TemplateVariableTargetRegistry);
    const subject = field('email-editor-subject');
    subject.focus();
    subject.setSelectionRange(4, 4);
    expect(registry.insert({ text: '{{customer.first_name}}', caret: 23 })).toBeTrue();
    expect(page().subject()).toBe('Hola{{customer.first_name}}');

    // r5 H6 · el lienzo es un iframe: el diseñador avisa el foco con su output, no un clic en el contenedor.
    byTestId('email-editor-designer')!.dispatchEvent(new Event('pointerdown'));
    expect(registry.insert({ text: '{{store.name}}', caret: 14 })).toBeTrue();
    expect(FakeDesignerComponent.last?.inserted).toEqual([]);
    expect(page().subject()).toBe('Hola{{customer.first_name}}{{store.name}}');

    FakeDesignerComponent.last!.focused.emit();
    expect(registry.insert({ text: '{{store.name}}', caret: 14 })).toBeTrue();
    expect(FakeDesignerComponent.last?.inserted).toEqual(['{{store.name}}']);
    expect(page().subject()).toBe('Hola{{customer.first_name}}{{store.name}}');
  });

  describe('r5 H1 · restaurar una versión', () => {
    const restoredDetail = () => detail({ design_json: { mjml: '<mjml>restaurado</mjml>' }, subject: 'Restaurado' });
    const drawer = () =>
      fixture.debugElement.query(By.directive(TemplateHistoryDrawerComponent)).componentInstance as TemplateHistoryDrawerComponent;

    it('el lienzo recibe el MJML restaurado, sin desmontar el diseñador ni mostrar la carga', async () => {
      await setup();
      const designer = FakeDesignerComponent.last!;
      service.get.and.returnValue(of(restoredDetail()));
      drawer().restored.emit({ kind: 'version', version: 2 });
      expect(page().loading()).toBeFalse();
      await settle();
      expect(FakeDesignerComponent.last).toBe(designer);
      expect(designer.loaded).toEqual(['<mjml>restaurado</mjml>']);
      expect(page().subject()).toBe('Restaurado');
      expect(page().dirty()).toBeFalse();
      expect(byTestId('email-editor-designer')).not.toBeNull();
    });

    it('«Volver a la primera versión» también pone ese diseño en el lienzo', async () => {
      await setup();
      service.get.and.returnValue(of(restoredDetail()));
      drawer().restored.emit({ kind: 'factory' });
      await settle();
      expect(FakeDesignerComponent.last?.loaded).toEqual(['<mjml>restaurado</mjml>']);
    });

    it('si recargar falla, avisa y deja el editor como estaba', async () => {
      await setup();
      service.get.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
      drawer().restored.emit({ kind: 'version', version: 2 });
      await settle();
      expect(toast.error).toHaveBeenCalled();
      expect(page().error()).toBeNull();
      expect(byTestId('email-editor-designer')).not.toBeNull();
    });
  });

  describe('r5 H15 · diseñador en celular', () => {
    // QUI-1222: on touch the designer is edited with «Agregar bloque» and Subir / Bajar.
    it('hay un aviso bajo lg que remite a «Agregar bloque», Subir y Bajar, y a Diseñar con Vex', async () => {
      await setup();
      const notice = byTestId('email-designer-touch-notice')!;
      expect(notice.classList).toContain('lg:hidden');
      expect(notice.textContent).toContain('con el dedo');
      expect(notice.textContent).toContain('Agregar bloque');
      expect(notice.textContent).toContain('Subir y Bajar');
      expect(notice.textContent).toContain('Diseñar con Vex');
    });

    it('sin Vex en la tienda no lo menciona, y sin permiso o en Código HTML no aparece', async () => {
      vexEnabled = false;
      await setup();
      expect(byTestId('email-designer-touch-notice')!.textContent).not.toContain('Diseñar con Vex');
      page().setEditView('code');
      await settle();
      expect(byTestId('email-designer-touch-notice')).toBeNull();
    });

    it('sin permiso de escritura no se ofrece', async () => {
      permissions = ['store:templates:read'];
      await setup();
      expect(byTestId('email-designer-touch-notice')).toBeNull();
    });

    it('con permiso de escritura pero sin rol dueño o administrador no se ofrece', async () => {
      isAdmin = false;
      await setup();
      expect(byTestId('email-designer-touch-notice')!.textContent).not.toContain('Diseñar con Vex');
      expect(page().sidePanels().map((panel: { id: string }) => panel.id)).toEqual(['variables']);
    });
  });

  it('r5 H18 · el diseñador recibe el color de marca de la tienda', async () => {
    branding = { primary_color: '#0044aa' };
    await setup();
    const designer = fixture.debugElement.query(By.directive(FakeDesignerComponent)).componentInstance as FakeDesignerComponent;
    expect(designer.brandColor()).toBe('#0044aa');
  });

  /**
   * r7 H3 · Historia: como dueño, duplico una plantilla, edito la copia y con
   * «Atrás» vuelvo a la original: el lienzo muestra la original, no la copia,
   * y guardar no pisa la original con el diseño de la copia.
   */
  describe('r7 H3 · otra plantilla en la misma ruta', () => {
    const copy = () => detail({ id: 30, name: 'Navidad (copia)', subject: 'Copia', design_json: { mjml: '<mjml>copia</mjml>' } });
    const original = () => detail({ design_json: { mjml: '<mjml>original</mjml>' } });

    it('el diseñador abierto recibe el diseño de cada plantilla, sin cargar de nuevo ni recrearse', async () => {
      await setup({ id: '5' }, original());
      const designer = FakeDesignerComponent.last!;

      service.get.and.returnValue(of(copy()));
      params.next(convertToParamMap({ id: '30' }));
      expect(page().loading()).toBeFalse();
      await settle();
      expect(FakeDesignerComponent.last).toBe(designer);
      expect(designer.loaded).toEqual(['<mjml>copia</mjml>']);
      expect(page().subject()).toBe('Copia');

      service.get.and.returnValue(of(original()));
      params.next(convertToParamMap({ id: '5' }));
      await settle();
      expect(designer.loaded).toEqual(['<mjml>copia</mjml>', '<mjml>original</mjml>']);
      expect(page().subject()).toBe('Hola');
      expect(page().templateId()).toBe(5);
      expect(page().dirty()).toBeFalse();
    });

    it('si la otra plantilla no se puede abrir muestra el error, no la anterior con otra dirección', async () => {
      await setup();
      service.get.and.returnValue(throwError(() => new HttpErrorResponse({ status: 404, error: { message: 'No existe' } })));
      params.next(convertToParamMap({ id: '31' }));
      await settle();
      expect(page().error()).toBeTruthy();
      expect(toast.error).not.toHaveBeenCalled();

      service.get.and.returnValue(of(copy()));
      params.next(convertToParamMap({ id: '30' }));
      await settle();
      expect(page().error()).toBeNull();
      expect(page().subject()).toBe('Copia');
    });
  });

  describe('Diseñar con Vex (QUI-1199 P13)', () => {
    const proposal = (subject: string, mjml: string) => ({
      document: { subject, mjml },
      summary: 'Colores de la marca',
      touchedBlockId: null,
    });

    it('aparece con Vex activo y permiso; abrirlo pasa por el plan y monta el panel', async () => {
      await setup();
      expect(page().sidePanels().map((panel: { id: string }) => panel.id)).toEqual(['variables', 'vex']);
      requireFeature.and.returnValue(false);
      page().onSidePanel('vex');
      expect(page().sidePanel()).toBeNull();
      requireFeature.and.returnValue(true);
      page().onSidePanel('vex');
      await settle();
      expect(requireFeature).toHaveBeenCalledWith('vex_editor');
      expect(root().querySelector('app-vex-design-chat-panel')).not.toBeNull();
    });

    it('sin Vex activo en la tienda no se ofrece', async () => {
      vexEnabled = false;
      await setup();
      expect(page().sidePanels().map((panel: { id: string }) => panel.id)).toEqual(['variables']);
    });

    // r7 H16: a template created with HTML still offers Vex, with the way in.
    it('en una plantilla creada con HTML se ofrece y explica cómo empezar el diseño visual; al elegirlo Vex queda listo', async () => {
      await setup({ id: '5' }, detail({ design_json: null }));
      expect(page().sidePanels().map((panel: { id: string }) => panel.id)).toEqual(['variables', 'vex']);
      page().onSidePanel('vex');
      await settle();

      const note = byTestId('email-vex-needs-design')!;
      expect(note.textContent).toContain('Vex diseña sobre el diseño visual del correo.');
      expect(note.textContent).toContain('El HTML actual se sigue enviando hasta que guardes el diseño nuevo.');
      expect(root().querySelector('app-vex-design-chat-panel')).toBeNull();

      (note.querySelector('app-button button') as HTMLButtonElement).click();
      await settle();
      expect(page().galleryOpen()).toBeTrue();
      expect(byTestId('email-vex-needs-design')!.textContent).toContain('Elige un punto de partida');

      await page().pickBase(EMAIL_BASE_TEMPLATES[1]);
      await settle();
      expect(byTestId('email-vex-needs-design')).toBeNull();
      expect(root().querySelector('app-vex-design-chat-panel')).not.toBeNull();
    });

    it('la propuesta se ve primero en el diseñador con la barra Aplicar/Descartar, y Descartar deja todo como estaba', async () => {
      await setup();
      page().onVexPreview(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      await settle();
      expect(FakeDesignerComponent.last?.loaded).toEqual(['<mjml>vex</mjml>']);
      expect(page().subject()).toBe('Nuevo asunto');
      expect(byTestId('template-vex-proposal-bar')?.textContent).toContain('Colores de la marca');
      expect(byTestId('template-vex-proposal-hint')?.textContent).toContain(
        'Al aplicarla se guarda como una versión nueva.',
      );

      page().onVexPreview(null);
      await settle();
      expect(FakeDesignerComponent.last?.loaded).toEqual(['<mjml>vex</mjml>', MJML]);
      expect(page().subject()).toBe('Hola');
      expect(page().dirty()).toBeFalse();
      expect(byTestId('template-vex-proposal-bar')).toBeNull();
      expect(service.update).not.toHaveBeenCalled();
    });

    it('r5 H31 · proponer y descartar no borran el historial de deshacer de lo editado a mano', async () => {
      await setup();
      page().onVexPreview(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      page().onVexPreview(null);
      await settle();
      expect(FakeDesignerComponent.last?.loadedOptions).toEqual([{ keepHistory: true }, { keepHistory: true }]);
      page().onVexDiscard({ document: { subject: 'Hola', mjml: '<mjml>previo</mjml>' }, touchedBlockId: null });
      expect(FakeDesignerComponent.last?.loadedOptions.at(-1)).toEqual({ keepHistory: true });
    });

    it('r5 H9 · el nombre o la prevista cambiados mientras se ve la propuesta siguen «Sin guardar» al descartarla', async () => {
      await setup();
      page().onVexPreview(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      await settle();
      page().onPreheader('Otra prevista');
      page().onVexPreview(null);
      await settle();
      expect(page().preheader()).toBe('Otra prevista');
      expect(page().dirty()).toBeTrue();
    });

    it('r5 H9 · sin cambios durante la propuesta, descartarla deja la plantilla limpia', async () => {
      await setup();
      page().onVexPreview(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      page().onSubject('Asunto tocado');
      page().onVexPreview(null);
      await settle();
      expect(page().subject()).toBe('Hola');
      expect(page().dirty()).toBeFalse();
    });

    it('r4 H2 · con la propuesta en pantalla Guardar y la prueba esperan a Aplicar o Descartar', async () => {
      await setup();
      page().onVexPreview(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      await settle();
      expect(page().canSave()).toBeFalse();
      expect(page().saveBlockedReason()).toBe('Aplica o descarta la propuesta de Vex primero.');
      expect(page().headerActions()[0].disabled).toBeTrue();
      expect(await page().save()).toBeFalse();
      expect(service.update).not.toHaveBeenCalled();

      page().onVexPreview(null);
      await settle();
      expect(page().saveBlockedReason()).not.toBe('Aplica o descarta la propuesta de Vex primero.');
    });

    it('r7 H5 · duplicar con una propuesta en pantalla abre la copia sin propuesta ni Guardar bloqueado', async () => {
      await setup();
      page().onVexPreview(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      await settle();
      expect(page().vex.proposal()).not.toBeNull();
      service.get.and.returnValue(of(detail({ id: 30, subject: 'Copia', design_json: { mjml: '<mjml>copia</mjml>' } })));
      params.next(convertToParamMap({ id: '30' }));
      await settle();
      expect(page().vex.proposal()).toBeNull();
      expect(page().saveBlockedReason()).not.toBe('Aplica o descarta la propuesta de Vex primero.');
      expect(byTestId('template-vex-proposal-bar')).toBeNull();
    });

    it('r7 H5 · restaurar con una propuesta en pantalla la descarta; Descartar después no deshace lo restaurado', async () => {
      await setup();
      page().onVexPreview(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      await settle();
      service.get.and.returnValue(of(detail({ subject: 'Restaurado', design_json: { mjml: '<mjml>restaurado</mjml>' } })));
      await page().reloadRestored();
      await settle();
      expect(page().vex.proposal()).toBeNull();
      page().onVexPreview(null);
      await settle();
      expect(page().subject()).toBe('Restaurado');
      expect(FakeDesignerComponent.last?.loaded.at(-1)).toBe('<mjml>restaurado</mjml>');
    });

    it('Aplicar en una plantilla guardada la guarda como versión de Vex', async () => {
      await setup();
      page().onVexPreview(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      await page().onVexApply(proposal('Nuevo asunto', '<mjml>vex</mjml>'));
      await settle();
      expect(service.update).toHaveBeenCalledWith(
        5,
        jasmine.objectContaining({ subject: 'Nuevo asunto' }),
        { versionSource: 'vex' },
      );
      expect(page().vex.proposal()).toBeNull();
    });

    it('Aplicar en una plantilla nueva no guarda y pide guardarla', async () => {
      await setup({});
      byTestId('base-promotion')!.click();
      await settle();
      await settle();
      expect(page().vexApplyHint()).not.toBe('Al aplicarla se guarda como una versión nueva.');
      await page().onVexApply(proposal('Bienvenida', '<mjml>vex</mjml>'));
      expect(service.update).not.toHaveBeenCalled();
      expect(service.create).not.toHaveBeenCalled();
      expect(toast.info).toHaveBeenCalledWith('Propuesta aplicada. Guarda la plantilla para conservarla.');
    });

    it('revertir un cambio aplicado devuelve el diseño anterior sin guardar', async () => {
      await setup();
      page().onVexDiscard({ document: { subject: 'Hola', mjml: '<mjml>previo</mjml>' }, touchedBlockId: null });
      expect(FakeDesignerComponent.last?.loaded).toEqual(['<mjml>previo</mjml>']);
      expect(page().subject()).toBe('Hola');
      expect(page().dirty()).toBeTrue();
      expect(service.update).not.toHaveBeenCalled();
    });
  });

  it('«Más» ofrece historial, punto de partida y duplicar (volver a la primera versión vive en Historial); duplicar abre la copia', async () => {
    await setup();
    expect(page().menuActions().map((action: { id: string }) => action.id)).toEqual([
      'history',
      'gallery',
      'duplicate',
    ]);
    page().onAction('duplicate');
    await settle();
    expect(api.duplicate).toHaveBeenCalledWith('email', '5');
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/email/30');

    params.next(convertToParamMap({ id: '30' }));
    await settle();
    expect(service.get).toHaveBeenCalledWith(30);
  });

  it('sin permiso de escritura se ve en solo lectura, sin Vex ni Guardar', async () => {
    permissions = ['store:templates:read'];
    await setup();
    expect(byTestId('email-editor-read-only')?.textContent).toContain(
      'Puedes ver esta plantilla, pero no tienes permiso para cambiarla.',
    );
    expect(field('email-editor-subject').disabled).toBeTrue();
    expect(page().canSave()).toBeFalse();
    expect(page().saveBlockedReason()).toBe('No tienes permiso para cambiar plantillas de correo.');
    expect(page().sidePanels().map((panel: { id: string }) => panel.id)).toEqual(['variables']);
    expect(page().menuActions().map((action: { id: string }) => action.id)).toEqual(['history']);
  });

  it('si no se puede abrir muestra el error con Reintentar, y una dirección inválida lo dice', async () => {
    await setup({ id: '5' }, detail());
    service.get.and.returnValue(throwError(() => new HttpErrorResponse({ status: 404, error: { message: 'No existe' } })));
    await page().load();
    await settle();
    expect(page().error()).toBeTruthy();
    expect(root().textContent).toContain('No pudimos abrir la plantilla');

    params.next(convertToParamMap({ id: 'abc' }));
    await settle();
    expect(page().error()).toBe('La dirección no corresponde a ninguna plantilla de correo.');
  });

  it('un error de la vista previa se muestra con Reintentar', async () => {
    await setup();
    service.preview.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    page().onSubject('Otro');
    await afterDebounce();
    expect(byTestId('email-preview-error')).not.toBeNull();
    service.preview.and.returnValue(of({ success: true, data: { subject: 'ok', preheader: '', body_html: '<p>ok</p>' } }));
    page().refreshPreview();
    await settle();
    expect(byTestId('email-preview-error')).toBeNull();
  });

  it('una vista previa nueva cancela la petición anterior que sigue en vuelo y pinta solo la última', async () => {
    await setup();
    await afterDebounce();
    const cancelled: string[] = [];
    const pending = new Map<string, Subject<unknown>>();
    service.preview.and.callFake((payload) => {
      const reply = new Subject<unknown>();
      pending.set(payload.subject, reply);
      return new Observable((subscriber) => {
        const inner = reply.subscribe(subscriber);
        return () => {
          inner.unsubscribe();
          cancelled.push(payload.subject);
        };
      }) as never;
    });
    page().onSubject('Uno');
    await afterDebounce();
    page().onSubject('Dos');
    await afterDebounce();

    expect(cancelled).toEqual(['Uno']);
    pending.get('Dos')!.next({ success: true, data: { subject: 'R:Dos', preheader: '', body_html: '<p>ok</p>' } });
    pending.get('Dos')!.complete();
    await settle();
    expect(byTestId('email-preview-subject')?.textContent?.trim()).toBe('R:Dos');
  });

  /**
   * QUI-1222 · Como dueño o encargado de marketing, quiero el editor a todo el
   * ancho y cambiar entre «Editar» y «Vista previa», sin perder dónde estaba,
   * y que mis cambios sin guardar no se pierdan si cierro la pestaña.
   *
   * Pasos: abrir una plantilla → ver solo el editor → «Vista previa» → ver el
   * correo con datos de ejemplo → «Editar» → el mismo bloque sigue elegido.
   * Cambiar el asunto → cerrar sin guardar → abrir de nuevo → «Recuperar borrador».
   */
  describe('editor a todo el ancho, borrador automático (QUI-1222)', () => {
    it('el interruptor muestra solo un panel y al volver a Editar se recupera la posición del diseño', async () => {
      await setup();
      const main = byTestId('template-editor-main')!;
      const preview = byTestId('template-editor-preview')!;
      expect(main.className).not.toContain('hidden');
      expect(preview.className).toContain('hidden');
      expect(preview.className).not.toContain('lg:block');

      byTestId('template-editor-view-preview')!.querySelector('button')!.click();
      await settle();
      expect(page().mobileView()).toBe('preview');
      expect(byTestId('template-editor-main')!.className).toContain('hidden');
      expect(byTestId('template-editor-preview')!.className).not.toContain('hidden');
      expect(byTestId('email-preview-hint')?.textContent).toContain('datos de ejemplo');
      expect(FakeDesignerComponent.last!.viewCalls).toEqual(['capture']);

      byTestId('template-editor-view-edit')!.querySelector('button')!.click();
      await settle();
      expect(page().mobileView()).toBe('edit');
      expect(FakeDesignerComponent.last!.viewCalls).toEqual(['capture', 'restore']);
    });

    it('«Enviarme una prueba» sigue disponible en la vista previa', async () => {
      await setup();
      byTestId('template-editor-view-preview')!.querySelector('button')!.click();
      await settle();
      const test = Array.from(root().querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Enviarme una prueba'),
      ) as HTMLButtonElement;
      expect(test).toBeTruthy();
      test.click();
      await settle();
      expect(service.testSend).toHaveBeenCalled();
    });

    it('el diseñador recibe la tipografía de la tienda', async () => {
      branding = { primary_color: '#0044aa' };
      fonts = { primary: 'Montserrat, sans-serif' };
      await setup();
      expect(FakeDesignerComponent.last!.brandFont()).toBe('Montserrat, sans-serif');
    });

    it('r2 H3: el diseñador recibe el logo firmado de la tienda y no una clave S3 suelta', async () => {
      userStore = { id: 7, logo_url: 'https://s3.example.com/logo.png?sig=1' };
      branding = { logo_url: 'stores/7/logo.png' };
      await setup();
      expect(FakeDesignerComponent.last!.brandLogo()).toBe('https://s3.example.com/logo.png?sig=1');
      fixture.destroy();
      TestBed.resetTestingModule();

      userStore = { id: 7 };
      await setup();
      expect(FakeDesignerComponent.last!.brandLogo()).toBeNull();
    });

    it('r2 H1: una tipografía dentro de branding no es la de la tienda (solo cuenta settings.fonts)', async () => {
      branding = { primary_color: '#0044aa', font_primary: 'Montserrat' };
      fonts = null;
      await setup();
      expect(FakeDesignerComponent.last!.brandFont()).toBeNull();
    });

    it('guarda un borrador mientras hay cambios y lo ofrece al volver a abrir la plantilla', async () => {
      await setup();
      page().onSubject('Asunto sin guardar');
      await settle(1600);
      const stored = JSON.parse(localStorage.getItem(DRAFT_KEY_5)!);
      expect(stored.subject).toBe('Asunto sin guardar');
      expect(byTestId('email-editor-draft-saved')?.textContent).toContain('Borrador guardado');

      fixture.destroy();
      TestBed.resetTestingModule();
      await setup();
      expect(byTestId('email-editor-draft-offer')).toBeTruthy();
      expect(field('email-editor-subject').value).toBe('Hola');

      byTestId('email-editor-draft-recover')!.querySelector('button')!.click();
      await settle();
      expect(field('email-editor-subject').value).toBe('Asunto sin guardar');
      expect(page().hasUnsavedChanges()).toBeTrue();
      expect(byTestId('email-editor-draft-offer')).toBeNull();
    });

    it('«Descartar» borra el borrador y guardar la plantilla también', async () => {
      localStorage.setItem(
        DRAFT_KEY_5,
        JSON.stringify({ v: 1, name: 'Navidad', subject: 'Otro', preheader: 'Solo hoy', mjml: MJML, html: '', saved_at: new Date().toISOString() }),
      );
      await setup();
      byTestId('email-editor-draft-discard')!.querySelector('button')!.click();
      await settle();
      expect(localStorage.getItem(DRAFT_KEY_5)).toBeNull();
      expect(byTestId('email-editor-draft-offer')).toBeNull();

      page().onSubject('Asunto nuevo');
      await settle(1600);
      expect(localStorage.getItem(DRAFT_KEY_5)).not.toBeNull();
      await page().save();
      await settle();
      expect(localStorage.getItem(DRAFT_KEY_5)).toBeNull();
    });

    /**
     * Revisión r1 H3 · Como dueño de tienda que sigue editando con el aviso de
     * borrador a la vista, quiero que «Descartar» quite solo el borrador viejo,
     * para no perder como borrador lo que estoy escribiendo ahora.
     */
    it('«Descartar» después de seguir editando conserva el borrador del trabajo actual (r1 H3)', async () => {
      localStorage.setItem(
        DRAFT_KEY_5,
        JSON.stringify({ v: 1, name: 'Navidad', subject: 'Viejo', preheader: 'Solo hoy', mjml: MJML, html: '', saved_at: '2026-12-12T10:00:00.000Z' }),
      );
      await setup();
      expect(byTestId('email-editor-draft-offer')).toBeTruthy();
      page().onSubject('Lo que escribo ahora');
      await settle(1600);
      expect(JSON.parse(localStorage.getItem(DRAFT_KEY_5)!).subject).toBe('Lo que escribo ahora');

      byTestId('email-editor-draft-discard')!.querySelector('button')!.click();
      await settle();
      expect(byTestId('email-editor-draft-offer')).toBeNull();
      expect(JSON.parse(localStorage.getItem(DRAFT_KEY_5)!).subject).toBe('Lo que escribo ahora');
      expect(byTestId('email-editor-draft-saved')?.textContent).toContain('Borrador guardado');
    });

    /**
     * Revisión r2 H2 · Como encargado de marketing que crea una plantilla y
     * sigue escribiendo mientras corre el primer guardado, quiero que «Nueva
     * plantilla» no me ofrezca después ese trabajo como borrador, para no
     * duplicar una plantilla que ya existe.
     */
    it('el primer guardado borra el borrador «nueva» aunque se siga escribiendo mientras guarda (r2 H2)', async () => {
      const NEW_KEY = 'vx:email-template-draft:7:3:new';
      await setup({});
      byTestId('base-promotion')!.click();
      await settle();
      await settle();
      page().onName('Promo');
      await settle(1600);
      expect(localStorage.getItem(NEW_KEY)).not.toBeNull();

      const response = new Subject<ReturnType<typeof detail>>();
      service.create.and.returnValue(response.asObservable() as never);
      const saving = page().save();
      await afterDebounce();
      page().onSubject('Escrito durante el guardado');
      response.next(detail({ id: 9 }));
      response.complete();
      expect(await saving).toBeTrue();
      await settle(1600);

      expect(page().hasUnsavedChanges()).toBeTrue();
      expect(localStorage.getItem(NEW_KEY)).toBeNull();
      expect(JSON.parse(localStorage.getItem('vx:email-template-draft:7:3:9')!).subject).toBe('Escrito durante el guardado');
    });

    it('un borrador igual a lo guardado no se ofrece', async () => {
      localStorage.setItem(
        DRAFT_KEY_5,
        JSON.stringify({ v: 1, name: 'Navidad', subject: 'Hola', preheader: 'Solo hoy', mjml: MJML, html: '', saved_at: new Date().toISOString() }),
      );
      await setup();
      expect(byTestId('email-editor-draft-offer')).toBeNull();
      expect(localStorage.getItem(DRAFT_KEY_5)).toBeNull();
    });
  });
});
