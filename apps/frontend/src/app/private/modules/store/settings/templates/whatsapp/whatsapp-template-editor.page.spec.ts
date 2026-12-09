import { Component, input, output } from '@angular/core';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideMockStore } from '@ngrx/store/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter, type ParamMap } from '@angular/router';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { VexDesignChatPanelComponent } from '../../../apps/page-builder/vex-design-chat-panel.component';
import { TemplateVexHostComponent } from '../shared/template-vex-host.component';
import { WhatsappTemplateDesignChatService } from './lib/whatsapp-template-design-chat.service';
import type { WaTemplateRow } from './lib/whatsapp-templates.interface';
import { WhatsappTemplatesService } from './lib/whatsapp-templates.service';
import { TemplateEditorLayoutComponent } from '../shared/template-editor-layout.component';
import type { TemplateVariable } from '../shared/template-variables.model';
import { TemplateVariablesService } from '../shared/template-variables.service';
import { TemplatesApiService } from '../shared/templates-api.service';
import { WA_ONLY_APPROVED_NOTICE, WhatsappTemplateEditorPage, waTemplateBindingFields } from './whatsapp-template-editor.page';

/**
 * QUI-1199 (P11) · Editor de WhatsApp.
 *
 * Como dueño de una tienda en Configuración → Plantillas → WhatsApp, quiero
 * crear y editar mis plantillas en una página con la vista previa del chat,
 * ver su estado de Meta y el motivo si la rechazó, e insertar datos de mi
 * negocio con un clic, para enviarlas a aprobación sin errores y saber cuáles
 * puedo usar en envíos.
 *
 * Pasos en pantalla: «Nueva plantilla» → nombre, categoría e idioma → escribir
 * el cuerpo y elegir «Nombre del cliente» en Variables → Guardar → «Enviar a
 * Meta». Abrir una aprobada: se ve, no se edita, y el aviso «Solo las
 * aprobadas se pueden usar en envíos» sigue a la vista.
 */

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

function row(overrides: Partial<WaTemplateRow> = {}): WaTemplateRow {
  return {
    id: 7,
    name: 'oferta',
    language: 'es',
    category: 'MARKETING',
    status: 'DRAFT',
    design: {
      name: 'oferta',
      language: 'es',
      category: 'MARKETING',
      header: null,
      body: { text: 'Hola {{1}}, en {{2}} hay oferta.', examples: ['Laura', 'Tienda'] },
      footer: null,
      buttons: [],
    },
    variable_bindings: { header: '', body: ['customer.first_name', ''], buttons: [] },
    rejection_reason: null,
    send_blocker: null,
    editable_in_vendix: true,
    is_active: true,
    meta_template_id: null,
    submitted_at: null,
    synced_at: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

const VARIABLE: TemplateVariable = {
  key: 'order.number',
  label: 'Número de la orden',
  description: '',
  group: 'order',
  sample: 'ORD-001245',
};

describe('WhatsappTemplateEditorPage (QUI-1199 P11)', () => {
  let fixture: ComponentFixture<WhatsappTemplateEditorPage>;
  let api: jasmine.SpyObj<WhatsappTemplatesService>;
  let templatesApi: jasmine.SpyObj<TemplatesApiService>;
  let toast: jasmine.SpyObj<ToastService>;
  let validate: jasmine.Spy;
  let sample: jasmine.Spy;
  let navigate: jasmine.Spy;
  let requireFeature: jasmine.Spy;
  let params: BehaviorSubject<ParamMap>;
  let permissions: string[];
  let vexEnabled: boolean;
  let isAdmin: boolean;

  // Protected members are read through this view, as the old editor spec did.
  // The form state and its save logic live in the draft store the page provides
  // (QUI-1199 H14): a member the page does not have is looked up there.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = (): any =>
    new Proxy(fixture.componentInstance as unknown as Record<string, unknown>, {
      get: (component, key: string) => {
        const owner = key in component ? component : (component['draft'] as Record<string, unknown>);
        const value = owner[key];
        // Signals keep their `set`/`update`; only plain methods are bound to their owner.
        return typeof value === 'function' && !('set' in value)
          ? (value as (...args: unknown[]) => unknown).bind(owner)
          : value;
      },
    });
  const root = () => fixture.nativeElement as HTMLElement;
  const text = () => root().textContent ?? '';
  const byTestId = (id: string) => root().querySelector<HTMLElement>(`[data-testid="${id}"]`);

  async function settle(ms = 0): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, ms));
    fixture.detectChanges();
  }

  /** The variable check answers after its 400 ms debounce. */
  const afterDebounce = () => settle(450);

  async function setup(route: Record<string, string> = { id: '7' }, template = row()): Promise<void> {
    params = new BehaviorSubject(convertToParamMap(route));
    api = jasmine.createSpyObj<WhatsappTemplatesService>('WhatsappTemplatesService', [
      'get',
      'create',
      'update',
      'submit',
      'uploadMedia',
    ]);
    api.get.and.returnValue(of(template));
    api.create.and.callFake((payload) => of({ ...row({ id: 9 }), design: payload.design }));
    api.update.and.callFake((_id, payload) => of({ ...template, design: payload.design }));
    api.submit.and.callFake((id) => of({ ...template, id, status: 'PENDING', meta_template_id: 'm1' }));
    templatesApi = jasmine.createSpyObj<TemplatesApiService>('TemplatesApiService', [
      'duplicate',
      'versions',
      'restoreFactory',
    ]);
    templatesApi.duplicate.and.returnValue(of({ id: 30 }));
    templatesApi.versions.and.returnValue(of([]));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);
    validate = jasmine.createSpy('validate').and.returnValue(of({ valid: true, issues: [] }));
    sample = jasmine.createSpy('sample').and.returnValue(of({ values: {} }));
    requireFeature = jasmine.createSpy('requireFeature').and.returnValue(true);

    await TestBed.configureTestingModule({
      imports: [WhatsappTemplateEditorPage],
      providers: [
        provideRouter([]),
        // The chat preview formats prices with the store currency (API + tenant store).
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: {} }),
        { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } },
        { provide: WhatsappTemplatesService, useValue: api },
        { provide: TemplatesApiService, useValue: templatesApi },
        { provide: ToastService, useValue: toast },
        { provide: WhatsappTemplateDesignChatService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { vexEnabled: () => vexEnabled } },
        { provide: PlanPaywallService, useValue: { requireFeature } },
        {
          provide: TemplateVariablesService,
          useValue: { validate, sample, catalog: () => of({ channel: 'whatsapp', groups: [] }) },
        },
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
    fixture = TestBed.createComponent(WhatsappTemplateEditorPage);
    await settle();
    await settle();
  }

  beforeEach(() => {
    permissions = ['store:templates:manage'];
    vexEnabled = false;
    isAdmin = true;
  });

  describe('estado de Meta', () => {
    it('una aprobada muestra su estado, se ve sin editar, propone duplicarla y deja a la vista el aviso de envíos', async () => {
      await setup({ id: '7' }, row({ status: 'APPROVED', meta_template_id: 'm1' }));
      expect(text()).toContain('Aprobada');
      expect(byTestId('wa-read-only')?.textContent).toContain('duplícala');
      expect(byTestId('wa-only-approved')?.textContent).toContain(WA_ONLY_APPROVED_NOTICE);
      expect(page().readOnly()).toBeTrue();
      expect(page().canSave()).toBeFalse();
      expect(page().headerActions()).toEqual([]);
      expect(page().menuActions().map((a: { id: string }) => a.id)).toEqual(['history', 'duplicate']);
      expect(byTestId('wa-insert-variable')).toBeNull();
      expect(page().sidePanels().map((p: { id: string }) => p.id)).toEqual(['variables']);
    });

    it('una rechazada muestra el motivo de Meta en español y se puede corregir y reenviar', async () => {
      await setup({ id: '7' }, row({ status: 'REJECTED', rejection_reason: 'INCORRECT_CATEGORY', meta_template_id: 'm1' }));
      await afterDebounce();
      expect(text()).toContain('Rechazada');
      expect(byTestId('wa-rejection')?.textContent).toContain('La categoría elegida no corresponde al contenido.');
      expect(page().readOnly()).toBeFalse();
      expect(page().nameLocked()).toBeTrue();
      const submit = page().headerActions()[0];
      expect(submit).toEqual(jasmine.objectContaining({ id: 'submit', label: 'Enviar a Meta', disabled: false }));
    });

    it('una desactivada y una con bloqueo de envío lo dicen, y el aviso de solo aprobadas sigue en un borrador', async () => {
      await setup({ id: '7' }, row({ is_active: false, send_blocker: 'Falta conectar el número.' }));
      expect(byTestId('wa-inactive')?.textContent).toContain('no se usa en envíos');
      expect(byTestId('wa-send-blocker')?.textContent).toContain('Falta conectar el número.');
      expect(byTestId('wa-only-approved')).not.toBeNull();
    });
  });

  describe('tope de variables (E-W4)', () => {
    it('con 10 variables no inserta la 11, lo avisa y no guarda un borrador que lo supera', async () => {
      await setup();
      const ten = Array.from({ length: 10 }, (_, i) => `dato {{${i + 1}}}`).join(', ');
      page().setBodyText(`Hola ${ten} fin.`);
      await settle();
      expect(page().variableRows().length).toBe(10);
      expect(byTestId('wa-body-count')?.textContent).toContain('10 / 10 variables');
      expect(byTestId('wa-variables-full')?.textContent).toContain('Máximo 10 variables en el cuerpo');
      page().insertVariable();
      expect(page().bodyText()).not.toContain('{{11}}');
      page().onVariablePicked({ variable: VARIABLE, token: '{{order.number}}' });
      expect(page().bodyText()).not.toContain('{{11}}');
      expect(toast.warning).toHaveBeenCalledWith('El cuerpo admite hasta 10 variables (límite de Meta).');

      page().setBodyText(`Hola ${ten}, y {{11}} fin.`);
      await afterDebounce();
      expect(page().saveBlockedReason()).toBe('El cuerpo admite hasta 10 variables; tiene 11.');
      expect(await page().saveDraft()).toBeFalse();
      expect(api.update).not.toHaveBeenCalled();
      expect(page().variableRows().length).toBe(10);
    });
  });

  describe('variables del catálogo', () => {
    it('un clic en el panel pone el siguiente {{n}} en el cursor del cuerpo y le asigna ese dato y su ejemplo', async () => {
      await setup();
      const textarea = root().querySelector('[data-testid="wa-body-field"] textarea') as HTMLTextAreaElement;
      textarea.setSelectionRange(11, 11); // «Hola {{1}},| en {{2}}…»
      textarea.dispatchEvent(new Event('click', { bubbles: true }));
      page().onVariablePicked({ variable: VARIABLE, token: '{{order.number}}' });
      await settle();
      expect(page().bodyText()).toBe('Hola {{1}}, {{3}} en {{2}} hay oferta.');
      expect(textarea.selectionStart).toBe(17);
      expect(page().bindingsPayload().body).toEqual(['customer.first_name', '', 'order.number']);
      expect(page().design().body.examples[2]).toBe('ORD-001245');
      expect(page().issues()).toEqual([]);
    });

    it('sin un campo elegido va al final del cuerpo; en el encabezado usa su única variable {{1}}', async () => {
      await setup();
      page().onVariablePicked({ variable: VARIABLE, token: '{{order.number}}' });
      expect(page().bodyText()).toBe('Hola {{1}}, en {{2}} hay oferta. {{3}}');

      page().setHeaderKind('TEXT');
      page().setHeaderText('Tu pedido');
      await settle();
      const input = root().querySelector('[data-testid="wa-header-field"] input') as HTMLInputElement;
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      page().onVariablePicked({ variable: VARIABLE, token: '{{order.number}}' });
      expect(page().headerText()).toBe('Tu pedido {{1}}');
      expect(page().bindingsPayload().header).toBe('order.number');
      page().onVariablePicked({ variable: { ...VARIABLE, key: 'store.name' }, token: '{{store.name}}' });
      expect(page().headerText()).toBe('Tu pedido {{1}}');
      expect(page().bindingsPayload().header).toBe('store.name');
    });

    it('un dato que no está en el catálogo se marca en su selector y bloquea Guardar, con la misma validación del backend', async () => {
      await setup();
      validate.and.returnValue(
        of({
          valid: false,
          issues: [
            {
              key: 'customer.apodo',
              field: 'variable_bindings.body.1',
              index: 0,
              line: 1,
              column: 1,
              message: 'La variable customer.apodo no existe en las plantillas de WhatsApp.',
            },
          ],
        }),
      );
      page().setBinding(1, 'customer.apodo');
      await afterDebounce();
      expect(validate).toHaveBeenCalledWith({
        channel: 'whatsapp',
        bindings: [
          { field: 'variable_bindings.body.0', token: 'customer.first_name' },
          { field: 'variable_bindings.body.1', token: 'customer.apodo' },
        ],
        // H10: what the editor opened (the saved row) is the baseline.
        baseline: { bindings: [{ field: 'variable_bindings.body.0', token: 'customer.first_name' }] },
      });
      expect(page().fieldError('variable_bindings.body.1')).toContain('customer.apodo no existe');
      expect(page().canSave()).toBeFalse();
      expect(page().saveBlockedReason()).toBe('Corrige la variable que no existe antes de guardar.');
      expect(page().fieldLabels()['variable_bindings.body.1']).toBe('Dato de {{2}} del cuerpo');
    });

    it('waTemplateBindingFields nombra los campos como la API y omite el texto fijo', () => {
      expect(
        waTemplateBindingFields({
          header: 'store.name',
          body: ['', 'customer.first_name'],
          buttons: ['order.number'],
          cards: [{ body: ['order.total'], buttons: [''] }],
        }),
      ).toEqual([
        { field: 'variable_bindings.header', token: 'store.name' },
        { field: 'variable_bindings.body.1', token: 'customer.first_name' },
        { field: 'variable_bindings.buttons.0', token: 'order.number' },
        { field: 'variable_bindings.cards.0.body.0', token: 'order.total' },
      ]);
    });
  });

  describe('guardar y enviar', () => {
    it('una nueva se guarda como borrador, abre su dirección sin recargar y deja de tener cambios sin guardar', async () => {
      await setup({ id: 'new' });
      expect(page().title()).toBe('Nueva plantilla de WhatsApp');
      expect(page().saveBlockedReason()).toBe('Escribe un nombre para la plantilla.');
      page().setName('Aviso Pedido');
      page().setBodyText('Hola {{1}}');
      page().setBinding(0, 'customer.first_name');
      page().setExample(0, 'Laura');
      await afterDebounce();
      expect(page().name()).toBe('aviso_pedido');
      expect(page().dirty()).toBeTrue();
      expect(page().hasUnsavedChanges()).toBeTrue();

      expect(await page().saveDraft()).toBeTrue();
      expect(api.create).toHaveBeenCalledWith({
        design: jasmine.objectContaining({ name: 'aviso_pedido', body: { text: 'Hola {{1}}', examples: ['Laura'] } }),
        variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
      });
      // D100/H18: the address is replaced (same route config, the editor is reused).
      expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp/9', { replaceUrl: true });
      expect(toast.success).toHaveBeenCalledWith('Plantilla guardada como borrador.');
      params.next(convertToParamMap({ id: '9' }));
      await settle();
      expect(api.get).not.toHaveBeenCalled();
      expect(page().dirty()).toBeFalse();
      expect(page().name()).toBe('aviso_pedido');
      expect(page().template().id).toBe(9);
      // The next save updates the same template instead of creating another one.
      page().setBodyText('Hola {{1}}, gracias');
      await afterDebounce();
      expect(await page().saveDraft()).toBeTrue();
      expect(api.create).toHaveBeenCalledTimes(1);
      expect(api.update).toHaveBeenCalledWith(9, jasmine.anything());
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('Guardar espera la revisión de variables en curso y no guarda si resulta inválida (H22)', async () => {
      await setup();
      validate.and.returnValue(
        of({
          valid: false,
          issues: [
            { key: 'customer.apodo', field: 'variable_bindings.body.1', index: 0, line: 1, column: 1, message: 'No existe.' },
          ],
        }),
      );
      page().setBinding(1, 'customer.apodo');
      await settle();
      // Checking does not disable Guardar (it would flicker on every keystroke)...
      expect(page().validation.status()).toBe('checking');
      expect(page().canSave()).toBeTrue();
      // ...but saving waits for the answer and re-checks before persisting.
      expect(await page().saveDraft()).toBeFalse();
      expect(api.update).not.toHaveBeenCalled();
      expect(page().validation.status()).toBe('invalid');
      expect(page().busy()).toBeNull();
    });

    it('Guardar y «Enviar a Meta» siguen cuando la revisión en curso resulta válida (H22)', async () => {
      await setup();
      page().setBinding(1, 'store.name');
      await settle();
      expect(page().validation.status()).toBe('checking');
      expect(await page().saveDraft()).toBeTrue();
      expect(api.update).toHaveBeenCalledTimes(1);

      page().setBinding(1, 'customer.last_name');
      await settle();
      await page().submitToMeta();
      expect(api.submit).toHaveBeenCalledWith(7);
    });

    it('«Enviar a Meta» guarda los cambios, la envía y la deja en revisión sin poder editarla', async () => {
      await setup();
      page().setBinding(1, 'store.name');
      await afterDebounce();
      page().onAction('submit');
      await settle();
      expect(api.update).toHaveBeenCalledBefore(api.submit);
      expect(api.update.calls.mostRecent().args[1].variable_bindings).toEqual({
        header: '',
        body: ['customer.first_name', 'store.name'],
        buttons: [],
      });
      expect(api.submit).toHaveBeenCalledWith(7);
      expect(toast.success).toHaveBeenCalledWith('Plantilla enviada a Meta. Queda en revisión.');
      expect(text()).toContain('En revisión');
      expect(page().readOnly()).toBeTrue();
    });

    it('sin cambios «Enviar a Meta» no vuelve a guardar; un error de Meta queda escrito y el borrador se conserva', async () => {
      await setup();
      api.submit.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 422, error: { message: 'Meta no aceptó la plantilla.' } })),
      );
      await afterDebounce();
      await page().submitToMeta();
      await settle();
      expect(api.update).not.toHaveBeenCalled();
      expect(byTestId('wa-save-error')?.textContent).toContain('Meta no aceptó la plantilla.');
      expect(page().readOnly()).toBeFalse();
    });

    it('una aprobada ofrece «Crear copia en borrador» en el panel de Vex y abre la copia', async () => {
      permissions = ['store:social_sales:manage'];
      vexEnabled = true;
      await setup({ id: '7' }, row({ status: 'APPROVED', meta_template_id: 'm1' }));
      expect(page().sidePanels().map((p: { id: string }) => p.id)).toEqual(['variables', 'vex']);
      expect(root().querySelector('app-vex-design-chat-panel')).toBeNull();

      page().onSidePanel('vex');
      await settle();
      expect(byTestId('wa-vex-copy-offer')?.textContent).toContain('Meta ya aprobó esta plantilla');
      (byTestId('wa-vex-copy') as HTMLElement).querySelector('button')!.click();
      await settle();

      expect(templatesApi.duplicate).toHaveBeenCalledWith('whatsapp', '7');
      expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp/30');
    });

    it('«Duplicar» abre la copia', async () => {
      await setup();
      page().onAction('duplicate');
      await settle();
      expect(templatesApi.duplicate).toHaveBeenCalledWith('whatsapp', '7');
      expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp/30');
    });
  });

  describe('variables inválidas, datos reales y menú (r1)', () => {
    const layout = () => fixture.debugElement.query(By.directive(TemplateEditorLayoutComponent)).componentInstance;

    it('H7: una variable inválida se lista una sola vez, arriba del formulario, y queda marcada en su campo', async () => {
      await setup();
      validate.and.returnValue(
        of({
          valid: false,
          issues: [
            { key: 'customer.apodo', field: 'variable_bindings.body.1', index: 0, line: 1, column: 1, message: 'No existe.' },
          ],
        }),
      );
      page().setBinding(1, 'customer.apodo');
      await afterDebounce();
      const notices = root().querySelectorAll('[data-testid="template-editor-variable-issues"]');
      expect(notices.length).toBe(1);
      expect(notices[0].textContent).toContain('Hay 1 variable que no existe.');
      expect(notices[0].textContent).toContain('customer.apodo');
      expect(page().fieldError('variable_bindings.body.1')).toBe('No existe.');
    });

    it('H20: la propuesta pendiente de Vex se le avisa al marco para mostrarla también en celular', async () => {
      permissions = ['store:social_sales:manage'];
      vexEnabled = true;
      await setup();
      expect(layout().vexProposalPending()).toBeFalse();
      page().onVexPreview({
        document: {
          design: { ...row().design, body: { text: 'Hola {{1}}, te esperamos.', examples: ['Ana'] } },
          variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
        },
        summary: 'Texto más cálido',
        touchedBlockId: null,
      });
      await settle();
      expect(layout().vexProposalPending()).toBeTrue();
    });

    it('H8: con datos reales la burbuja usa los valores del cliente y, donde faltan, el ejemplo; sin datos vuelve a los ejemplos', async () => {
      await setup();
      expect(sample).not.toHaveBeenCalled();
      sample.and.returnValue(of({ values: { 'customer.first_name': 'Ana' } }));
      page().sample.set({ kind: 'real', customer: { id: 4, name: 'Ana Pérez' } as never, order: null });
      await settle();
      expect(sample).toHaveBeenCalledWith({ channel: 'whatsapp', customerId: 4, orderId: null });
      expect(text()).toContain('Hola Ana, en Tienda hay oferta.');
      expect(text()).toContain('datos reales elegidos');
      // The saved design keeps the person's own examples.
      expect(page().design().body.examples).toEqual(['Laura', 'Tienda']);
      expect(page().dirty()).toBeFalse();

      page().sample.set({ kind: 'demo' });
      await settle();
      expect(page().sampleValues()).toBeNull();
      expect(text()).not.toContain('Hola Ana');
    });

    it('H8: una orden sola también pide los datos y un error deja los ejemplos con un aviso corto', async () => {
      await setup();
      sample.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
      page().sample.set({ kind: 'real', customer: null, order: { id: 12 } as never });
      await settle();
      expect(sample).toHaveBeenCalledWith({ channel: 'whatsapp', customerId: null, orderId: 12 });
      expect(byTestId('wa-sample-error')?.textContent).toContain('No pudimos cargar los datos reales');
      expect(page().sampleValues()).toBeNull();
      expect(text()).not.toContain('Hola Ana');
    });

    it('H8: «Más» no ofrece «fábrica» ni la primera versión: eso vive en Historial, que la oculta sin versiones', async () => {
      await setup();
      expect(page().menuActions().map((a: { id: string }) => a.id)).toEqual(['history', 'duplicate']);
    });
  });

  describe('permisos, Vex y errores', () => {
    it('sin permiso de escritura se ve en solo lectura, sin Vex; y no puede crear una nueva', async () => {
      permissions = ['store:templates:read'];
      vexEnabled = true;
      await setup();
      expect(byTestId('wa-read-only')?.textContent).toContain('no tienes permiso');
      expect(page().saveBlockedReason()).toBe('No tienes permiso para cambiar plantillas de WhatsApp.');
      expect(page().sidePanels().map((p: { id: string }) => p.id)).toEqual(['variables']);

      TestBed.resetTestingModule();
      permissions = ['store:templates:read'];
      await setup({ id: 'new' });
      expect(text()).toContain('No tienes permiso para crear plantillas de WhatsApp.');
    });

    it('con permiso de escritura pero sin rol dueño o administrador Vex no aparece', async () => {
      permissions = ['store:social_sales:manage'];
      vexEnabled = true;
      isAdmin = false;
      await setup();
      expect(page().sidePanels().map((p: { id: string }) => p.id)).toEqual(['variables']);
    });

    it('Vex aparece con Vex activo y permiso; abrirlo pasa por el plan, y su propuesta llega al formulario', async () => {
      permissions = ['store:social_sales:manage'];
      vexEnabled = true;
      await setup();
      expect(page().sidePanels().map((p: { id: string }) => p.id)).toEqual(['variables', 'vex']);
      requireFeature.and.returnValue(false);
      page().onSidePanel('vex');
      expect(page().sidePanel()).toBeNull();
      requireFeature.and.returnValue(true);
      page().onSidePanel('vex');
      await settle();
      expect(requireFeature).toHaveBeenCalledWith('vex_editor');
      expect(root().querySelector('app-vex-design-chat-panel')).not.toBeNull();

      await page().onVexApply({
        document: {
          design: { ...row().design, body: { text: 'Hola {{1}}, gracias.', examples: ['Ana'] } },
          variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
        },
      });
      expect(page().bodyText()).toBe('Hola {{1}}, gracias.');
      // D109: «Aplicar» saves in Vendix as a Vex version, never to Meta.
      expect(api.update).toHaveBeenCalledTimes(1);
      expect(api.update.calls.mostRecent().args[0]).toBe(7);
      expect(api.update.calls.mostRecent().args[2]).toEqual({ versionSource: 'vex' });
      expect(page().dirty()).toBeFalse();
      expect(api.submit).not.toHaveBeenCalled();
    });

    it('H5 · el primer guardado de una nueva no vuelve a montar el panel de Vex (su chat sobrevive)', async () => {
      permissions = ['store:social_sales:manage'];
      vexEnabled = true;
      await setup({ id: 'new' });
      requireFeature.and.returnValue(true);
      page().onSidePanel('vex');
      await settle();
      const panel = root().querySelector('app-vex-design-chat-panel');
      expect(panel).not.toBeNull();
      const kind = page().vexKind();

      page().setName('Aviso Pedido');
      page().setBodyText('Hola {{1}}');
      page().setBinding(0, 'customer.first_name');
      page().setExample(0, 'Laura');
      await afterDebounce();
      expect(await page().saveDraft()).toBeTrue();
      await settle();

      expect(page().template().id).toBe(9);
      expect(page().vexKind()).toBe(kind);
      expect(root().querySelector('app-vex-design-chat-panel')).toBe(panel);
    });

    it('H30 · el campo de nombre muestra el nombre normalizado que se guarda', async () => {
      await setup({ id: 'new' });
      const field = () => byTestId('wa-name')!.querySelector('input') as HTMLInputElement;
      field().value = 'oferta';
      field().dispatchEvent(new Event('input'));
      await settle();
      field().value = 'oferta-';
      field().dispatchEvent(new Event('input'));
      await settle();
      expect(page().name()).toBe('oferta');
      expect(field().value).toBe('oferta');
    });

    describe('«Aplicar» de Vex guarda el borrador (H20 · D109)', () => {
      const proposal = (body: string, bindings: string[] = ['customer.first_name'], name = 'oferta') => ({
        document: {
          design: { ...row().design, name, body: { text: body, examples: ['Ana'] } },
          variable_bindings: { header: '', body: bindings, buttons: [] },
        },
      });

      beforeEach(() => {
        permissions = ['store:social_sales:manage'];
        vexEnabled = true;
      });

      it('en una plantilla nueva la crea y le da su dirección sin recrear el editor', async () => {
        await setup({ id: 'new' });
        await page().onVexApply(proposal('Hola {{1}}, gracias.', ['customer.first_name'], 'promo_vex'));
        expect(api.create).toHaveBeenCalledTimes(1);
        expect(api.update).not.toHaveBeenCalled();
        expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp/9', { replaceUrl: true });
        expect(page().dirty()).toBeFalse();
        expect(api.submit).not.toHaveBeenCalled();
      });

      it('si Guardar no podría, avisa el mismo motivo y la propuesta queda en el formulario', async () => {
        await setup({ id: 'new' });
        expect(page().saveBlockedReason()).toBe('Escribe un nombre para la plantilla.');
        await page().onVexApply(proposal('Hola {{1}}, gracias.', ['customer.first_name'], ''));
        expect(toast.warning).toHaveBeenCalledWith(
          'Propuesta aplicada, pero aún no se puede guardar: Escribe un nombre para la plantilla.',
        );
        expect(api.create).not.toHaveBeenCalled();
        expect(api.update).not.toHaveBeenCalled();
        expect(page().bodyText()).toBe('Hola {{1}}, gracias.');
        expect(page().dirty()).toBeTrue();
      });

      it('un dato inválido en la propuesta no se guarda: queda en el formulario con el motivo de Guardar', async () => {
        await setup();
        validate.and.returnValue(
          of({
            valid: false,
            issues: [{ field: 'variable_bindings.body.0', message: 'Ese dato no existe en el catálogo.' }],
          }),
        );
        await page().onVexApply(proposal('Hola {{1}}, gracias.', ['customer.nope']));
        expect(api.update).not.toHaveBeenCalled();
        expect(toast.warning).toHaveBeenCalledWith(
          jasmine.stringContaining('Propuesta aplicada, pero aún no se puede guardar:'),
        );
        expect(page().bodyText()).toBe('Hola {{1}}, gracias.');
      });
    });

    it('la propuesta de Vex se ve primero en la vista previa; Descartar devuelve el borrador sin cambios (P13)', async () => {
      permissions = ['store:social_sales:manage'];
      vexEnabled = true;
      await setup();
      const before = page().bodyText();
      page().onVexPreview({
        document: {
          design: { ...row().design, body: { text: 'Hola {{1}}, te esperamos.', examples: ['Ana'] } },
          variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
        },
        summary: 'Texto más cálido',
        touchedBlockId: null,
      });
      await settle();
      expect(page().bodyText()).toBe('Hola {{1}}, te esperamos.');
      const bar = root().querySelector('[data-testid="template-vex-proposal-bar"]');
      expect(bar?.textContent).toContain('Texto más cálido');
      expect(bar?.textContent).toContain('Al aplicarla se guarda como borrador con su versión en el historial');
      expect(page().vexCopy().notice).toBe(
        'Esta plantilla deberá pasar por la aprobación de Meta antes de usarse en envíos.',
      );
      // r4 H2 · Guardar and «Enviar a Meta» wait for Aplicar / Descartar.
      const layout = fixture.debugElement.query(By.directive(TemplateEditorLayoutComponent))
        .componentInstance as TemplateEditorLayoutComponent;
      expect(layout.vexProposalPending()).toBeTrue();
      const submit = page().headerActions().find((action: { id: string }) => action.id === 'submit');
      expect(submit?.disabled).toBeTrue();
      expect(submit?.title).toBe('Aplica o descarta la propuesta de Vex primero.');

      page().onVexPreview(null);
      await settle();
      expect(page().bodyText()).toBe(before);
      expect(page().dirty()).toBeFalse();
      expect(root().querySelector('[data-testid="template-vex-proposal-bar"]')).toBeNull();
      expect(api.update).not.toHaveBeenCalled();
    });

    it('r7 H5 · restaurar o abrir otra plantilla con una propuesta en pantalla la descarta; Descartar después no deshace nada', async () => {
      permissions = ['store:social_sales:manage'];
      vexEnabled = true;
      await setup();
      page().onVexPreview({
        document: {
          design: { ...row().design, body: { text: 'Hola {{1}}, te esperamos.', examples: ['Ana'] } },
          variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
        },
        summary: 'Texto más cálido',
        touchedBlockId: null,
      });
      await settle();

      const restored = row({ design: { ...row().design, body: { text: 'Texto restaurado {{1}}', examples: ['Ana'] } } });
      api.get.and.returnValue(of(restored));
      await page().load();
      await settle();
      expect(page().vex.proposal()).toBeNull();
      expect(root().querySelector('[data-testid="template-vex-proposal-bar"]')).toBeNull();
      const submit = page().headerActions().find((action: { id: string }) => action.id === 'submit');
      expect(submit?.title).not.toBe('Aplica o descarta la propuesta de Vex primero.');

      page().onVexPreview(null);
      await settle();
      expect(page().bodyText()).toBe('Texto restaurado {{1}}');
    });

    it('una dirección inválida y un error de carga se muestran con Reintentar', async () => {
      await setup({ id: 'abc' });
      expect(text()).toContain('La dirección no corresponde a ninguna plantilla de WhatsApp.');

      TestBed.resetTestingModule();
      await setup();
      api.get.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 404, error: { message: 'La plantilla no existe.' } })),
      );
      await page().load();
      await settle();
      expect(text()).toContain('La plantilla no existe.');
      api.get.and.returnValue(of(row()));
      await page().load();
      await settle();
      expect(page().bodyText()).toContain('Hola {{1}}');
      expect(page().dirty()).toBeFalse();
    });
  });

  describe('formatos (paridad con el editor anterior)', () => {
    it('acepta la forma vieja string[] de los datos', async () => {
      await setup({ id: '7' }, row({ variable_bindings: ['{first_name}'] as never }));
      expect(page().bindingAt(0)).toBe('customer.first_name');
    });

    it('autenticación guarda su diseño sin cuerpo ni datos, y no admite variables del panel', async () => {
      await setup();
      page().setCategory('AUTHENTICATION');
      page().authExpiry.set('10');
      page().onVariablePicked({ variable: VARIABLE, token: '{{order.number}}' });
      expect(toast.warning).toHaveBeenCalledWith('Las plantillas de autenticación no llevan variables: Meta fija su texto.');
      await afterDebounce();
      await page().saveDraft();
      const payload = api.update.calls.mostRecent().args[1];
      expect(payload.design.authentication).toEqual({
        security_recommendation: true,
        code_expiration_minutes: 10,
        button_text: 'Copiar código',
      });
      expect(payload.design.buttons).toEqual([]);
      expect(payload.variable_bindings).toEqual({ header: '', body: [], buttons: [] });
    });

    it('subir un archivo llena el encabezado y se guarda sin la URL firmada; un tipo no admitido no se sube', async () => {
      await setup();
      api.uploadMedia.and.returnValue(
        of({ format: 'IMAGE', media_handle: 'h1', media_key: 'k1', media_url: 'https://s/x', filename: 'a.png' }),
      );
      page().setHeaderKind('IMAGE');
      const gif = new File(['x'], 'a.gif', { type: 'image/gif' });
      await page().onMediaPicked({ target: { files: [gif], value: '' } } as unknown as Event);
      expect(api.uploadMedia).not.toHaveBeenCalled();
      expect(page().mediaError()).toContain('JPG o PNG');

      const file = new File(['x'], 'a.png', { type: 'image/png' });
      await page().onMediaPicked({ target: { files: [file], value: '' } } as unknown as Event);
      expect(api.uploadMedia).toHaveBeenCalledWith(file, 'IMAGE');
      await afterDebounce();
      await page().saveDraft();
      expect(api.update.calls.mostRecent().args[1].design.header).toEqual({
        format: 'IMAGE',
        media_handle: 'h1',
        media_key: 'k1',
        filename: 'a.png',
      });
    });

    it('el carrusel arranca con dos tarjetas y la oferta propone código y enlace con su cuenta regresiva', async () => {
      await setup();
      page().setFormat('CAROUSEL');
      await settle();
      expect(page().cards().length).toBe(2);
      expect(root().querySelectorAll('[data-testid^="wa-carousel-card-"]').length).toBe(2);
      expect(byTestId('wa-media-section')).toBeNull();

      page().setFormat('LIMITED_TIME_OFFER');
      await settle();
      expect(byTestId('wa-offer-section')).not.toBeNull();
      expect(page().buttons().map((b: { type: string }) => b.type)).toEqual(['COPY_CODE', 'URL']);
      page().setOfferText('Solo hoy');
      page().patchButton(0, 'example', 'NAVIDAD20');
      page().patchButton(1, 'text', 'Comprar');
      page().patchButton(1, 'url', 'https://tienda.co');
      page().setOfferHours(48);
      expect(page().issues()).toEqual([]);
      page().setOfferHours(0);
      expect(page().issues().map((i: { field: string }) => i.field)).toContain('variable_bindings.offer_expiration_hours');

      page().setCategory('UTILITY');
      expect(page().format()).toBe('STANDARD');
    });
  });
});
