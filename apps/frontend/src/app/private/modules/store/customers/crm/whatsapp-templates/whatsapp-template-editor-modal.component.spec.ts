import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { WhatsappTemplateEditorModalComponent } from './whatsapp-template-editor-modal.component';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import { WhatsappTemplateDesignChatService } from './whatsapp-template-design-chat.service';
import { WaTemplateRow } from './whatsapp-templates.interface';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';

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
    meta_template_id: null,
    submitted_at: null,
    synced_at: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

describe('WhatsappTemplateEditorModalComponent', () => {
  const api = {
    create: jasmine.createSpy('create'),
    update: jasmine.createSpy('update'),
    submit: jasmine.createSpy('submit'),
    uploadMedia: jasmine.createSpy('uploadMedia'),
  };

  function setup(template: WaTemplateRow | null) {
    TestBed.configureTestingModule({
      imports: [WhatsappTemplateEditorModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: {} }),
        { provide: WhatsappTemplatesService, useValue: api },
        { provide: WhatsappTemplateDesignChatService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { vexEnabled: () => false } },
        { provide: AuthFacade, useValue: { isOwner: () => true, isAdmin: () => false } },
        { provide: PlanPaywallService, useValue: { requireFeature: () => true } },
      ],
    });
    const fixture = TestBed.createComponent(WhatsappTemplateEditorModalComponent);
    fixture.componentRef.setInput('template', template);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture.componentInstance as unknown as Record<string, any>;
  }

  beforeEach(() => {
    Object.values(api).forEach((spy) => spy.calls.reset());
    api.create.and.callFake((payload: unknown) => of({ ...row(), payload }));
    api.update.and.callFake((_id: number, payload: unknown) => of({ ...row(), payload }));
  });

  it('loads the bindings object and saves it as an object', async () => {
    const cmp = setup(row());
    expect(cmp['bindingAt'](0)).toBe('customer.first_name');
    cmp['setBinding'](1, 'store.name');
    await cmp['saveDraft']();
    const payload = api.update.calls.mostRecent().args[1];
    expect(payload.variable_bindings).toEqual({
      header: '',
      body: ['customer.first_name', 'store.name'],
      buttons: [],
    });
  });

  it('accepts the old string[] shape', () => {
    const cmp = setup(row({ variable_bindings: ['{first_name}'] as any }));
    expect(cmp['bindingAt'](0)).toBe('customer.first_name');
  });

  it('authentication hides the body and sends the authentication design', async () => {
    const cmp = setup(row());
    cmp['setCategory']('AUTHENTICATION');
    cmp['authExpiry'].set('10');
    expect(cmp['isAuth']()).toBeTrue();
    await cmp['saveDraft']();
    const design = api.update.calls.mostRecent().args[1].design;
    expect(design.category).toBe('AUTHENTICATION');
    expect(design.authentication).toEqual({
      security_recommendation: true,
      code_expiration_minutes: 10,
      button_text: 'Copiar código',
    });
    expect(design.buttons).toEqual([]);
    expect(api.update.calls.mostRecent().args[1].variable_bindings).toEqual({
      header: '',
      body: [],
      buttons: [],
    });
  });

  it('uploading media fills the header and saves it without the signed URL', async () => {
    api.uploadMedia.and.returnValue(
      of({ format: 'IMAGE', media_handle: 'h1', media_key: 'k1', media_url: 'https://s/x', filename: 'a.png' }),
    );
    const cmp = setup(row());
    cmp['setHeaderKind']('IMAGE');
    const file = new File(['x'], 'a.png', { type: 'image/png' });
    await cmp['onMediaPicked']({ target: { files: [file], value: '' } } as unknown as Event);
    expect(api.uploadMedia).toHaveBeenCalledWith(file, 'IMAGE');
    expect(cmp['design']().header).toEqual(
      jasmine.objectContaining({ format: 'IMAGE', media_handle: 'h1', media_key: 'k1' }),
    );
    await cmp['saveDraft']();
    const header = api.update.calls.mostRecent().args[1].design.header;
    expect(header).toEqual({ format: 'IMAGE', media_handle: 'h1', media_key: 'k1', filename: 'a.png' });
  });

  it('rejects a file of the wrong type before uploading', async () => {
    const cmp = setup(row());
    cmp['setHeaderKind']('IMAGE');
    const file = new File(['x'], 'a.gif', { type: 'image/gif' });
    await cmp['onMediaPicked']({ target: { files: [file], value: '' } } as unknown as Event);
    expect(api.uploadMedia).not.toHaveBeenCalled();
    expect(cmp['mediaError']()).toContain('JPG o PNG');
  });
});
