import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { TemplatesApiService } from '../../../../settings/templates/shared/templates-api.service';
import type { TemplateEmailPreview } from '../../../../settings/templates/shared/templates.model';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmSegmentsService } from '../../../crm/shared/crm-segments.service';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileEmailModalComponent } from './profile-email-modal.component';

type EmailState = {
  templates: () => unknown[];
  canSend: () => boolean;
  emailOptedOut: () => boolean;
  selectedId: { set(v: number | null): void; (): number | null };
  load(): Promise<void>;
  select(template: { id: number }): void;
  preview: () => TemplateEmailPreview | null;
  previewError: () => string | null;
  send(): Promise<void>;
};

/** QUI-1219 S2 · «Correo»: sends a library template to the customer's email. */
describe('CustomerProfileEmailModalComponent', () => {
  function setup(consent: string = 'opted_in', email = 'ana@x.co', options: { render?: boolean; canManage?: boolean } = {}) {
    const crm = { sendTemplateEmail: jasmine.createSpy('sendTemplateEmail').and.returnValue(of({ sent_to: email })) };
    const segments = {
      emailTemplates: jasmine
        .createSpy('emailTemplates')
        .and.returnValue(of([{ id: 3, name: 'Bienvenida', subject: 'Hola', is_active: true }])),
    };
    const templatesApi = {
      emailPreview: jasmine
        .createSpy('emailPreview')
        .and.callFake((id: number) => of({ subject: `Asunto ${id}`, body_html: `<p>${id}</p>` })),
    };
    const toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    const store = {
      customerId: signal(5),
      customer: signal({ email }),
      profile: signal({ consents: { email: consent } }),
      afterEmailSent: jasmine.createSpy('afterEmailSent'),
      canManageEmailTemplates: signal(options.canManage ?? true),
    };
    TestBed.configureTestingModule({
      imports: [CustomerProfileEmailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        { provide: CrmService, useValue: crm },
        { provide: CrmSegmentsService, useValue: segments },
        { provide: ToastService, useValue: toast },
        { provide: TemplatesApiService, useValue: templatesApi },
        provideRouter([]),
      ],
    });
    if (!options.render) {
      TestBed.overrideComponent(CustomerProfileEmailModalComponent, { set: { imports: [], template: '' } });
    }
    const fixture = TestBed.createComponent(CustomerProfileEmailModalComponent);
    return { fixture, crm, toast, store, templatesApi, state: fixture.componentInstance as unknown as EmailState };
  }

  it('loads the library templates', async () => {
    const { state } = setup();
    await state.load();
    expect(state.templates().length).toBe(1);
  });

  it('cannot send until a template is chosen', async () => {
    const { state } = setup();
    await state.load();
    expect(state.canSend()).toBeFalse();
    state.selectedId.set(3);
    expect(state.canSend()).toBeTrue();
  });

  it('sends the template (its own subject), toasts, refreshes and closes', async () => {
    const { fixture, crm, toast, store, state } = setup();
    fixture.componentRef.setInput('isOpen', true);
    await state.load();
    state.selectedId.set(3);
    await state.send();
    expect(crm.sendTemplateEmail).toHaveBeenCalledOnceWith(5, { email_template_id: 3 });
    expect(toast.success).toHaveBeenCalledOnceWith('Correo enviado a ana@x.co');
    // r2 H8: the store reloads again once the outbound queue logged it.
    expect(store.afterEmailSent).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('flags a customer who opted out of email', () => {
    expect(setup('opted_out').state.emailOptedOut()).toBeTrue();
  });

  it('cannot send when the customer has no email', async () => {
    const { state } = setup('unknown', '');
    await state.load();
    state.selectedId.set(3);
    expect(state.canSend()).toBeFalse();
  });

  describe('r1 H7 · preview', () => {
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

    it('picking a template renders its preview (same render as Plantillas)', async () => {
      const { state, templatesApi } = setup();
      await state.load();
      state.select({ id: 3 });
      await flush();
      expect(templatesApi.emailPreview).toHaveBeenCalledOnceWith(3);
      expect(state.preview()?.subject).toBe('Asunto 3');
    });

    it('the last template picked wins over a preview still loading', async () => {
      const { state, templatesApi } = setup();
      const slow = new Subject<TemplateEmailPreview>();
      templatesApi.emailPreview.and.returnValues(slow.asObservable(), of({ subject: 'Asunto 4', body_html: '' }));
      await state.load();
      state.select({ id: 3 });
      state.select({ id: 4 });
      await flush();
      slow.next({ subject: 'Asunto 3', body_html: '' });
      slow.complete();
      await flush();
      expect(state.preview()?.subject).toBe('Asunto 4');
    });

    it('shows the error when the preview fails', async () => {
      const { state, templatesApi } = setup();
      templatesApi.emailPreview.and.returnValue(throwError(() => new Error('boom')));
      await state.load();
      state.select({ id: 3 });
      await flush();
      expect(state.previewError()).toBeTruthy();
      expect(state.preview()).toBeNull();
    });
  });

  describe('r2 H2 · template management links need write permission', () => {
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve));
    const find = (testId: string) => document.querySelector(`[data-testid="${testId}"]`);

    async function open(canManage: boolean, templates: unknown[]) {
      const ctx = setup('opted_in', 'ana@x.co', { render: true, canManage });
      const segments = TestBed.inject(CrmSegmentsService) as unknown as { emailTemplates: jasmine.Spy };
      segments.emailTemplates.and.returnValue(of(templates));
      ctx.fixture.componentRef.setInput('isOpen', true);
      ctx.fixture.detectChanges();
      await flush();
      ctx.fixture.detectChanges();
      await ctx.fixture.whenStable();
      return ctx;
    }

    afterEach(() => TestBed.resetTestingModule());

    it('a seller without write permission picks templates but sees no management links', async () => {
      await open(false, [{ id: 3, name: 'Bienvenida', subject: 'Hola', is_active: true }]);
      expect(document.body.textContent).toContain('Bienvenida');
      expect(find('manage-templates')).toBeNull();
    });

    it('with no templates, a seller without write permission is told to ask an admin', async () => {
      await open(false, []);
      expect(find('no-templates')?.textContent).toContain('Pide a un administrador que cree una.');
      expect(find('create-template')).toBeNull();
    });

    it('with write permission the links are offered', async () => {
      await open(true, [{ id: 3, name: 'Bienvenida', subject: 'Hola', is_active: true }]);
      expect(find('manage-templates')).not.toBeNull();
    });
  });

  it('r5 H5 · switching customer closes the modal and forgets the template picked', async () => {
    const { fixture, store, state } = setup();
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    state.selectedId.set(3);
    store.customerId.set(6);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.isOpen()).toBeFalse();
    expect(state.selectedId()).toBeNull();
  });
});
