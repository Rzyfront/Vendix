import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { Router } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type { WaTemplateRow } from './lib/whatsapp-templates.interface';
import { WhatsappTemplatesService } from './lib/whatsapp-templates.service';
import { TemplateVariablesService } from '../shared/template-variables.service';
import { WhatsappTemplateDraftStore } from './whatsapp-template-draft.store';

/**
 * QUI-1199 (H14) · Draft store of the WhatsApp editor.
 *
 * Como dueño de una tienda que escribe una plantilla de WhatsApp, quiero que lo
 * que escribo se convierta en el diseño que Meta recibe, que Guardar solo la
 * guarde como borrador en Vendix y que enviarla a Meta sea una acción aparte,
 * para no mandar a revisión algo a medias.
 */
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
      body: { text: 'Hola {{1}}, tu pedido', examples: ['Laura'] },
      footer: null,
      buttons: [],
    },
    variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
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

describe('WhatsappTemplateDraftStore (QUI-1199 H14)', () => {
  let store: WhatsappTemplateDraftStore;
  let api: jasmine.SpyObj<WhatsappTemplatesService>;
  let toast: jasmine.SpyObj<ToastService>;
  let navigate: jasmine.Spy;
  let permissions: string[];

  function setup(): void {
    api = jasmine.createSpyObj<WhatsappTemplatesService>('WhatsappTemplatesService', [
      'get',
      'create',
      'update',
      'submit',
      'uploadMedia',
    ]);
    api.get.and.returnValue(of(row()));
    api.create.and.callFake((payload) => of({ ...row({ id: 9 }), design: payload.design }));
    api.update.and.callFake((id, payload) => of({ ...row({ id }), design: payload.design }));
    api.submit.and.callFake((id) => of({ ...row({ id }), status: 'PENDING', meta_template_id: 'm1' }));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        WhatsappTemplateDraftStore,
        { provide: WhatsappTemplatesService, useValue: api },
        { provide: ToastService, useValue: toast },
        {
          provide: TemplateVariablesService,
          useValue: { validate: () => of({ valid: true, issues: [] }) },
        },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => permissions.includes(p) },
        },
      ],
    });
    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    store = TestBed.inject(WhatsappTemplateDraftStore);
  }

  beforeEach(() => {
    permissions = ['store:templates:manage'];
  });

  /** A blank template with a name and a body that binds its only variable. */
  function fillNew(): void {
    store.reset(null);
    store.loading.set(false);
    store.setName('Aviso Pedido');
    store.setBodyText('Hola {{1}}, tu pedido');
    store.setBinding(0, 'customer.first_name');
    store.setExample(0, 'Laura');
  }

  it('builds the design and the bindings Meta receives from what was typed', () => {
    setup();
    fillNew();
    expect(store.design()).toEqual(
      jasmine.objectContaining({
        name: 'aviso_pedido',
        category: 'MARKETING',
        body: { text: 'Hola {{1}}, tu pedido', examples: ['Laura'] },
      }),
    );
    expect(store.bindingsPayload()).toEqual({ header: '', body: ['customer.first_name'], buttons: [] });
    expect(store.issues()).toEqual([]);
  });

  it('a loaded template is clean; any change makes it dirty and saving makes it clean again', async () => {
    setup();
    store.routeId = '7';
    await store.load();
    expect(store.template()?.id).toBe(7);
    expect(store.dirty()).toBeFalse();

    store.setBodyText('Hola {{1}}, gracias');
    expect(store.dirty()).toBeTrue();
    expect(await store.saveDraft()).toBeTrue();
    expect(store.dirty()).toBeFalse();
  });

  it('Guardar creates a new template as a draft, takes its address in place and never goes to Meta', async () => {
    setup();
    fillNew();
    expect(await store.saveDraft()).toBeTrue();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.update).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/admin/settings/templates/whatsapp/9', { replaceUrl: true });
    expect(store.routeId).toBe('9');
    expect(toast.success).toHaveBeenCalledWith('Plantilla guardada como borrador.');
  });

  it('a manual save of a saved template sends no extra option; «Aplicar» of Vex tags the version', async () => {
    setup();
    store.routeId = '7';
    await store.load();
    store.setBodyText('Hola {{1}}, uno');
    await store.saveDraft();
    expect(api.update.calls.mostRecent().args.length).toBe(2);

    store.setBodyText('Hola {{1}}, dos');
    await store.saveDraft({ versionSource: 'vex' });
    expect(api.update.calls.mostRecent().args[2]).toEqual({ versionSource: 'vex' });
    expect(toast.success).toHaveBeenCalledWith('Propuesta de Vex aplicada y guardada como borrador.');
  });

  it('«Enviar a Meta» saves the changes first and then submits that row; Guardar alone never submits', async () => {
    setup();
    store.routeId = '7';
    await store.load();
    store.setBodyText('Hola {{1}}, cambio');
    await store.submitToMeta();
    expect(api.update).toHaveBeenCalledBefore(api.submit);
    expect(api.submit).toHaveBeenCalledWith(7);
    expect(store.template()?.status).toBe('PENDING');
    expect(store.readOnly()).toBeTrue();
  });

  it('r6 H2 · lo que se escribe mientras se guarda sigue sin guardar y el aviso al salir se mantiene', async () => {
    setup();
    store.routeId = '7';
    await store.load();
    const reply = new Subject<WaTemplateRow>();
    api.update.and.returnValue(reply);
    store.setBodyText('Hola {{1}}, enviado');
    const saving = store.saveDraft();
    // Guardar first waits for the variable check (next render); then the PUT leaves.
    for (let waited = 0; waited < 3000 && !api.update.calls.count(); waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(api.update).toHaveBeenCalledTimes(1);
    store.setBodyText('Hola {{1}}, escrito durante el guardado');
    reply.next({ ...row(), design: api.update.calls.mostRecent().args[1].design });
    reply.complete();
    expect(await saving).toBeTrue();
    expect(api.update.calls.mostRecent().args[1].design.body?.text).toBe('Hola {{1}}, enviado');
    expect(store.dirty()).toBeTrue();
  });

  it('a failed save keeps the draft, writes the reason and leaves it dirty', async () => {
    setup();
    store.routeId = '7';
    await store.load();
    api.update.and.returnValue(throwError(() => new Error('boom')));
    store.setBodyText('Hola {{1}}, falla');
    expect(await store.saveDraft()).toBeFalse();
    expect(store.saveError()).toBeTruthy();
    expect(store.dirty()).toBeTrue();
    expect(store.busy()).toBeNull();
  });

  it('says what stops Guardar, in the order the person can fix it', async () => {
    setup();
    store.reset(null);
    store.loading.set(false);
    expect(store.saveBlockedReason()).toBe('Escribe un nombre para la plantilla.');
    store.setName('oferta');
    expect(store.saveBlockedReason()).toBe('');
    expect(store.canSave()).toBeTrue();

    permissions = [];
    TestBed.resetTestingModule();
    setup();
    expect(store.saveBlockedReason()).toBe('No tienes permiso para cambiar plantillas de WhatsApp.');
  });

  it('an approved template is read-only and cannot be saved', async () => {
    setup();
    api.get.and.returnValue(of(row({ status: 'APPROVED', meta_template_id: 'm1' })));
    store.routeId = '7';
    await store.load();
    expect(store.readOnly()).toBeTrue();
    expect(store.nameLocked()).toBeTrue();
    expect(store.canSave()).toBeFalse();
    expect(await store.saveDraft()).toBeFalse();
    expect(api.update).not.toHaveBeenCalled();
  });

  it('a template that does not load shows the error and is not dirty', async () => {
    setup();
    api.get.and.returnValue(throwError(() => new Error('nope')));
    store.routeId = '7';
    await store.load();
    expect(store.loadError()).toBeTruthy();
    expect(store.loading()).toBeFalse();
    expect(store.dirty()).toBeFalse();
  });

  it('H30 · setName devuelve el nombre normalizado que se guarda', () => {
    setup();
    store.reset(null);
    expect(store.setName('Oferta-Nov')).toBe('ofertanov');
    expect(store.name()).toBe('ofertanov');
  });

  it('H24 · una rechazada que se guarda no dice que quedo como borrador', async () => {
    setup();
    api.update.and.callFake((id, payload) => of({ ...row({ id, status: 'REJECTED' }), design: payload.design }));
    store.routeId = '7';
    api.get.and.returnValue(of(row({ status: 'REJECTED' })));
    await store.load();
    store.setBodyText('Hola {{1}}, gracias');
    expect(await store.saveDraft()).toBeTrue();
    expect(toast.success).toHaveBeenCalledWith('Plantilla guardada.');
  });

  it('H29 · guardar justo despues de un cambio espera la validacion que ese cambio dispara', async () => {
    setup();
    const validate = jasmine.createSpy('validate').and.callFake((req: unknown) =>
      of({
        valid: !JSON.stringify(req).includes('x.y'),
        issues: JSON.stringify(req).includes('x.y')
          ? [{ key: 'x.y', field: 'body.1', index: 0, line: 1, column: 1, message: 'No existe' }]
          : [],
      }),
    );
    TestBed.inject(TemplateVariablesService).validate = validate;
    store.routeId = '7';
    await store.load();
    store.applyDocument({
      design: { ...row().design, body: { text: 'Hola {{1}}', examples: ['Ana'] } },
      variable_bindings: { header: '', body: ['x.y'], buttons: [] },
    });
    expect(await store.saveDraft()).toBeFalse();
    expect(api.update).not.toHaveBeenCalled();
  });

  it('a Vex proposal loads into the form without saving it', async () => {
    setup();
    store.routeId = '7';
    await store.load();
    store.applyDocument({
      design: { ...row().design, body: { text: 'Hola {{1}}, propuesta', examples: ['Ana'] } },
      variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
    });
    expect(store.bodyText()).toBe('Hola {{1}}, propuesta');
    expect(store.dirty()).toBeTrue();
    expect(api.update).not.toHaveBeenCalled();
  });
});
