import {
  CUSTOM_ELEMENTS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { ImageUploadService } from '../../../../../../shared/services/image-upload.service';
import { EmailTemplatesService } from '../email-templates.service';
import { EmailTemplateEditorPageComponent } from './email-template-editor-page.component';

describe('EmailTemplateEditorPageComponent (QUI-1131)', () => {
  let fixture: ComponentFixture<EmailTemplateEditorPageComponent>;
  let service: jasmine.SpyObj<EmailTemplatesService>;
  let dialog: jasmine.SpyObj<DialogService>;

  const component = () => fixture.componentInstance as any;
  const host = () => fixture.nativeElement as HTMLElement;
  const designDoc = () =>
    (host().querySelector('iframe[title="Diseño del correo"]') as HTMLIFrameElement)
      .contentDocument as Document;

  async function settle(ms = 0): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, ms));
    fixture.detectChanges();
  }

  async function setup(id: string | null = null): Promise<void> {
    service = jasmine.createSpyObj<EmailTemplatesService>('EmailTemplatesService', [
      'get',
      'create',
      'update',
      'variables',
      'preview',
    ]);
    service.variables.and.returnValue(
      of({
        success: true,
        data: [
          {
            key: 'customer',
            label: 'Cliente',
            variables: [
              { key: 'customer.first_name', label: 'Nombre', fallback: 'cliente', sample: 'María' },
            ],
          },
        ],
      }),
    );
    service.get.and.returnValue(
      of({
        success: true,
        data: {
          id: 5,
          name: 'Navidad',
          subject: 'Hola',
          body_html: '<!DOCTYPE html><html><head></head><body><p id="p">Hola</p></body></html>',
          body_text: null,
          is_active: true,
          variables: [],
          created_at: '',
          updated_at: '',
        },
      }),
    );
    service.preview.and.callFake((payload) =>
      of({ success: true, data: { subject: `R:${payload.subject}`, body_html: '<p>ok</p>' } }),
    );
    service.create.and.returnValue(of({ success: true, data: { id: 9 } as any }));

    dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(false);

    await TestBed.configureTestingModule({
      imports: [EmailTemplateEditorPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: EmailTemplatesService, useValue: service },
        { provide: ImageUploadService, useValue: jasmine.createSpyObj('ImageUploadService', ['uploadFile']) },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: DialogService, useValue: dialog },
        { provide: Router, useValue: jasmine.createSpyObj('Router', ['navigate']) },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap(id ? { id } : {}) } },
        },
      ],
    })
      .overrideComponent(EmailTemplateEditorPageComponent, {
        set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(EmailTemplateEditorPageComponent);
    await settle();
    await settle();
  }

  it('starts a new template from the email-safe starter in the design view', async () => {
    await setup();
    expect(component().html()).toContain('data-vx-content="true"');
    expect(designDoc().designMode).toBe('on');
    expect(designDoc().querySelector('[data-vx-content]')).not.toBeNull();
  });

  it('editing the HTML code updates the design', async () => {
    await setup('5');
    component().setView('code');
    component().onCode('<html><body><h1 id="t">Nuevo</h1></body></html>');
    await settle();
    expect(designDoc().getElementById('t')?.textContent).toBe('Nuevo');
    expect(component().dirty()).toBeTrue();
  });

  it('editing the design updates the HTML code', async () => {
    await setup('5');
    const doc = designDoc();
    doc.getElementById('p')!.textContent = 'Editado en diseño';
    doc.dispatchEvent(new Event('input'));
    await settle();
    expect(component().html()).toContain('Editado en diseño');
    const area = host().querySelector('textarea') as HTMLTextAreaElement;
    expect(area.value).toContain('Editado en diseño');
  });

  it('inserts a variable in the subject at the caret', async () => {
    await setup('5');
    component().insertTarget.set('subject');
    component().insertVariable('customer.first_name');
    expect(component().subject()).toBe('Hola{{customer.first_name}}');
  });

  it('renders the preview with sample data, following the edits', async () => {
    await setup('5');
    component().setView('preview');
    await settle(450);
    expect(service.preview).toHaveBeenCalledWith({
      subject: 'Hola',
      body_html: jasmine.stringContaining('id="p"'),
    });
    expect(component().preview().subject).toBe('R:Hola');

    component().onSubject('Otro');
    await settle(450);
    expect(service.preview.calls.mostRecent().args[0].subject).toBe('Otro');
  });

  it('creates the template on first save', async () => {
    await setup();
    component().onName('Promo');
    await component().save();
    expect(service.create).toHaveBeenCalledWith(
      jasmine.objectContaining({ name: 'Promo' }),
    );
    expect(component().templateId()).toBe(9);
  });

  it('never runs code pasted in the HTML: the design frame is sandboxed and sanitized', async () => {
    await setup('5');
    const win = window as unknown as { __qui1131Xss?: number };
    delete win.__qui1131Xss;
    const frame = host().querySelector(
      'iframe[title="Diseño del correo"]',
    ) as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');

    component().setView('code');
    component().onCode(
      '<html><body><p id="ok">x</p><svg/onload=parent.__qui1131Xss=1>' +
        '<img src="x"/onerror=parent.__qui1131Xss=1>' +
        '<a id="l" href="jav&#x61;script:parent.__qui1131Xss=1">l</a></body></html>',
    );
    await settle(100);

    const doc = designDoc();
    expect(doc.getElementById('ok')).not.toBeNull();
    expect(doc.querySelector('svg')).toBeNull();
    expect(doc.querySelector('[onerror],[onload]')).toBeNull();
    expect(doc.getElementById('l')?.getAttribute('href')).toBe('#');
    expect(win.__qui1131Xss).toBeUndefined();
  });

  it('asks before leaving with unsaved changes', async () => {
    await setup('5');
    expect(await component().canLeave()).toBeTrue();
    expect(dialog.confirm).not.toHaveBeenCalled();

    component().onName('Cambio');
    expect(await component().canLeave()).toBeFalse();
    expect(dialog.confirm).toHaveBeenCalled();
  });
});
