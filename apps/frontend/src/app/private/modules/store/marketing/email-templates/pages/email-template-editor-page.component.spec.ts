import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  afterNextRender,
  forwardRef,
  input,
  output,
  provideZonelessChangeDetection,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { EmailTemplatesService } from '../email-templates.service';
import {
  EmailDesignerChange,
  EmailDesignerComponent,
} from '../components/email-designer.component';
import { VexEmailChatPanelComponent } from '../vex/vex-email-chat-panel.component';
import { EMAIL_BASE_TEMPLATES } from '../utils/email-base-templates';
import { EmailTemplateEditorPageComponent } from './email-template-editor-page.component';

/** GrapesJS is never booted in karma: this stub plays the designer's contract. */
@Component({
  selector: 'app-email-designer',
  standalone: true,
  template: '',
  providers: [
    {
      provide: EmailDesignerComponent,
      useExisting: forwardRef(() => FakeDesignerComponent),
    },
  ],
})
class FakeDesignerComponent {
  static last: FakeDesignerComponent | null = null;
  readonly mjml = input('');
  readonly changed = output<EmailDesignerChange>();
  readonly compiled = output<EmailDesignerChange>();
  readonly inserted: string[] = [];
  readonly loaded: string[] = [];

  constructor() {
    FakeDesignerComponent.last = this;
    afterNextRender(() =>
      this.compiled.emit({
        mjml: this.mjml(),
        html: `<html><body>compilado</body></html>`,
        projectData: {},
      }),
    );
  }
  insertText(token: string): void {
    this.inserted.push(token);
  }
  setMjml(mjml: string): void {
    this.loaded.push(mjml);
  }
  getMjml(): string {
    return this.mjml();
  }
  refresh(): void {}
}

@Component({ selector: 'app-vex-email-chat-panel', standalone: true, template: '' })
class FakeVexPanelComponent {
  readonly templateId = input<number | 'new' | null>(null);
  readonly draft = input<{ subject: string; mjml: string }>({ subject: '', mjml: '' });
  readonly open = input(false);
  readonly applyDraft = output<{ subject: string; mjml: string; summary: string }>();
  readonly discardDraft = output<{ subject: string; mjml: string }>();
  readonly close = output<void>();
}

describe('EmailTemplateEditorPageComponent (QUI-1131)', () => {
  let fixture: ComponentFixture<EmailTemplateEditorPageComponent>;
  let service: jasmine.SpyObj<EmailTemplatesService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;

  const component = () => fixture.componentInstance as any;
  const host = () => fixture.nativeElement as HTMLElement;

  async function settle(ms = 0): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, ms));
    fixture.detectChanges();
  }

  const detail = (overrides: Record<string, unknown> = {}) => ({
    success: true,
    data: {
      id: 5,
      name: 'Navidad',
      subject: 'Hola',
      body_html: '<html><body><p>Hola</p></body></html>',
      body_text: null,
      is_active: true,
      variables: [],
      created_at: '',
      updated_at: '',
      design_json: { mjml: '<mjml><mj-body></mj-body></mjml>' },
      ...overrides,
    } as any,
  });

  async function setup(id: string | null = null, template = detail()): Promise<void> {
    service = jasmine.createSpyObj<EmailTemplatesService>('EmailTemplatesService', [
      'get',
      'create',
      'update',
      'variables',
      'preview',
      'testSend',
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
              { key: 'customer.email', label: 'Correo', fallback: '', sample: 'maria@x.co' },
            ],
          },
          {
            key: 'store',
            label: 'Tienda',
            variables: [{ key: 'store.name', label: 'Nombre de la tienda', fallback: '', sample: 'Mi tienda' }],
          },
        ],
      }),
    );
    service.get.and.returnValue(of(template));
    service.update.and.returnValue(of(template));
    service.create.and.returnValue(of({ success: true, data: { id: 9 } as any }));
    service.preview.and.callFake((payload) =>
      of({ success: true, data: { subject: `R:${payload.subject}`, body_html: '<p>ok</p>' } }),
    );
    service.testSend.and.returnValue(of({ success: true, data: { sent_to: 'yo@tienda.co' } }));

    dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(false);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error']);

    await TestBed.configureTestingModule({
      imports: [EmailTemplateEditorPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: EmailTemplatesService, useValue: service },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: Router, useValue: jasmine.createSpyObj('Router', ['navigate']) },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap(id ? { id } : {}) } },
        },
      ],
    })
      .overrideComponent(EmailTemplateEditorPageComponent, {
        set: {
          imports: [FakeDesignerComponent, FakeVexPanelComponent],
          schemas: [CUSTOM_ELEMENTS_SCHEMA],
        },
      })
      .compileComponents();

    FakeDesignerComponent.last = null;
    fixture = TestBed.createComponent(EmailTemplateEditorPageComponent);
    await settle();
    await settle();
  }

  it('offers the base templates when creating and starts the design from the chosen one', async () => {
    await setup();
    expect(host().textContent).toContain('Elige un punto de partida');
    expect(host().querySelectorAll('[data-testid^="base-"]').length).toBeGreaterThanOrEqual(5);

    const promo = EMAIL_BASE_TEMPLATES.find((t) => t.id === 'promotion')!;
    host().querySelector<HTMLElement>('[data-testid="base-promotion"]')!.click();
    await settle();
    await settle();

    expect(component().galleryOpen()).toBeFalse();
    expect(component().hasDesign()).toBeTrue();
    expect(component().subject()).toBe(promo.subject);
    expect(FakeDesignerComponent.last?.mjml()).toBe(promo.mjml);
    // The designer compiles the MJML: the HTML is ready to save.
    expect(component().html()).toContain('compilado');
    expect(component().dirty()).toBeTrue();
  });

  it('saves a visual design with its MJML and the compiled HTML', async () => {
    await setup();
    host().querySelector<HTMLElement>('[data-testid="base-blank"]')!.click();
    await settle();
    await settle();
    component().onName('Promo');
    await component().save();
    expect(service.create).toHaveBeenCalledWith(
      jasmine.objectContaining({
        name: 'Promo',
        body_html: jasmine.stringContaining('compilado'),
        design_json: { mjml: jasmine.stringContaining('<mjml>') },
      }),
    );
    expect(component().templateId()).toBe(9);
    expect(component().dirty()).toBeFalse();
  });

  it('opens templates without a design in Código HTML with a notice and keeps the code editable', async () => {
    await setup('5', detail({ design_json: null }));
    expect(component().view()).toBe('code');
    expect(component().hasDesign()).toBeFalse();
    expect(host().querySelector('[data-testid="html-mode-notice"]')?.textContent).toContain(
      'Esta plantilla se creó con HTML. Puedes seguir editándola en Código HTML o empezar un diseño visual desde una plantilla base.',
    );
    expect((host().querySelector('textarea') as HTMLTextAreaElement).readOnly).toBeFalse();
    component().onCode('<p>nuevo</p>');
    expect(component().html()).toBe('<p>nuevo</p>');
    expect(component().viewTabs().map((t: any) => t.id)).toEqual(['code', 'preview']);
  });

  it('shows the code of a visual design as read-only', async () => {
    await setup('5');
    expect(component().view()).toBe('design');
    expect((host().querySelector('textarea') as HTMLTextAreaElement).readOnly).toBeTrue();
    component().onCode('<p>no debe cambiar</p>');
    expect(component().html()).not.toContain('no debe cambiar');
  });

  it('marks edits made in the designer as unsaved and keeps the HTML in sync', async () => {
    await setup('5');
    expect(component().dirty()).toBeFalse();
    component().onDesignChanged({ mjml: '<mjml>x</mjml>', html: '<p>nuevo</p>', projectData: {} });
    expect(component().html()).toBe('<p>nuevo</p>');
    expect(component().dirty()).toBeTrue();
    await component().save();
    expect(service.update).toHaveBeenCalledWith(
      5,
      jasmine.objectContaining({ body_html: '<p>nuevo</p>', design_json: { mjml: '<mjml>x</mjml>' } }),
    );
  });

  it('inserts a variable in the subject at the caret', async () => {
    await setup('5');
    component().insertTarget.set('subject');
    component().insertVariable('customer.first_name');
    expect(component().subject()).toBe('Hola{{customer.first_name}}');
  });

  it('inserts a variable in the designer when the subject is not focused', async () => {
    await setup('5');
    component().insertTarget.set('body');
    component().insertVariable('store.name');
    expect(FakeDesignerComponent.last?.inserted).toEqual(['{{store.name}}']);
  });

  it('filters the variable panel by label or key', async () => {
    await setup('5');
    expect(component().filteredGroups().length).toBe(2);
    component().variableSearch.set('correo');
    expect(component().filteredGroups().map((g: any) => g.key)).toEqual(['customer']);
    expect(component().filteredGroups()[0].variables.length).toBe(1);
    component().variableSearch.set('zzz');
    expect(component().filteredGroups().length).toBe(0);
  });

  it('renders the preview with sample data and then with a real customer', async () => {
    await setup('5');
    component().setView('preview');
    await settle(450);
    expect(service.preview.calls.mostRecent().args[0]).toEqual({
      subject: 'Hola',
      body_html: jasmine.any(String),
    });
    expect(component().preview().subject).toBe('R:Hola');

    component().viewer.set('customer');
    component().customer.set({ id: 31, name: 'Laura' });
    await settle(450);
    expect(service.preview.calls.mostRecent().args[0].customer_id).toBe(31);
  });

  it('sends a test to the current user, saving first when there are unsaved changes', async () => {
    await setup('5');
    component().onName('Cambio');
    component().onHeaderAction('test');
    await settle();
    await settle();
    expect(service.update).toHaveBeenCalled();
    expect(service.testSend).toHaveBeenCalledWith(5, undefined);
    expect(toast.success).toHaveBeenCalledWith('Te enviamos la prueba a yo@tienda.co');
  });

  it('does not save again to send the test when nothing changed, and uses the chosen customer', async () => {
    await setup('5');
    component().viewer.set('customer');
    component().customer.set({ id: 31, name: 'Laura' });
    component().onHeaderAction('test');
    await settle();
    await settle();
    expect(service.update).not.toHaveBeenCalled();
    expect(service.testSend).toHaveBeenCalledWith(5, 31);
  });

  it('applies and discards a Vex proposal on the designer and the subject', async () => {
    await setup('5');
    component().onVexApply({ subject: 'Nuevo asunto', mjml: '<mjml>vex</mjml>', summary: 's' });
    expect(FakeDesignerComponent.last?.loaded).toEqual(['<mjml>vex</mjml>']);
    expect(component().subject()).toBe('Nuevo asunto');

    component().onVexDiscard({ subject: 'Hola', mjml: '<mjml>previo</mjml>' });
    expect(FakeDesignerComponent.last?.loaded).toEqual(['<mjml>vex</mjml>', '<mjml>previo</mjml>']);
    expect(component().subject()).toBe('Hola');
  });

  it('asks before leaving with unsaved changes', async () => {
    await setup('5');
    expect(await component().canLeave()).toBeTrue();
    expect(dialog.confirm).not.toHaveBeenCalled();

    component().onName('Cambio');
    expect(await component().canLeave()).toBeFalse();
    expect(dialog.confirm).toHaveBeenCalled();
  });

  it('keeps VexEmailChatPanelComponent importable by the editor', () => {
    expect(VexEmailChatPanelComponent).toBeDefined();
  });
});
