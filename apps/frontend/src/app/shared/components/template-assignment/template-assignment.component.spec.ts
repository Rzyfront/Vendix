import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { TemplateAssignmentComponent } from './template-assignment.component';
import {
  TemplateAssignmentService,
  TemplateChannelSource,
} from './template-assignment.service';
import { ToastService } from '../toast/toast.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../core/services/menu-filter.service';

describe('TemplateAssignmentComponent (QUI-1131)', () => {
  let fixture: ComponentFixture<TemplateAssignmentComponent>;
  let component: TemplateAssignmentComponent;
  let service: jasmine.SpyObj<TemplateAssignmentService>;
  let toast: jasmine.SpyObj<ToastService>;
  let permissions: string[];
  let panelVisible: boolean;
  const emailSource: TemplateChannelSource = {
    toggleLabel: 'Enviar este correo',
    selectorLabel: 'Plantilla de correo',
    manageRoute: '/admin/settings/templates/email',
    list: () => of([
      { id: 9, name: 'Gracias por tu compra' },
      { id: 10, name: 'Promo' },
    ]),
  };

  beforeEach(() => {
    permissions = ['store:templates:read'];
    panelVisible = true;
  });

  async function setup(scopeRef: string | number | null, assignments: unknown[] = []) {
    service = jasmine.createSpyObj<TemplateAssignmentService>('TemplateAssignmentService', [
      'source',
      'list',
      'upsert',
    ]);
    service.source.and.callFake((channel) => (channel === 'email' ? emailSource : undefined));
    service.list.and.returnValue(of(assignments) as never);
    service.upsert.and.returnValue(of(null) as never);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'success']);

    await TestBed.configureTestingModule({
      imports: [TemplateAssignmentComponent],
      providers: [
        provideRouter([]),
        { provide: TemplateAssignmentService, useValue: service },
        { provide: ToastService, useValue: toast },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => permissions.includes(p) },
        },
        { provide: MenuFilterService, useValue: { isPanelPathVisible: () => panelVisible } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(TemplateAssignmentComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('scope', 'product');
    fixture.componentRef.setInput('scopeRef', scopeRef);
    fixture.componentRef.setInput('channels', ['email', 'whatsapp']);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('shows the switch «Enviar este correo» OFF by default and skips channels without source', async () => {
    await setup(15);
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Enviar este correo');
    expect(text).toContain('Apagado: no se envía nada.');
    expect(component.value()).toEqual([{ channel: 'email', template_id: null, enabled: false }]);
  });

  it('loads the saved assignment of the record', async () => {
    await setup(15, [
      { id: 1, scope: 'product', scope_ref: '15', channel: 'email', template_id: 9, enabled: true },
    ]);
    expect(service.list).toHaveBeenCalledWith('product', '15');
    expect(component.value()).toEqual([{ channel: 'email', template_id: 9, enabled: true }]);
    expect(fixture.nativeElement.textContent).toContain(
      'Se enviará con los datos reales del destinatario.',
    );
  });

  it('QUI-1199: links «Editar plantilla» to the chosen template in Configuración → Plantillas', async () => {
    permissions = ['store:templates:manage'];
    await setup(15, [
      { id: 1, scope: 'product', scope_ref: '15', channel: 'email', template_id: 9, enabled: true },
    ]);
    const link = fixture.nativeElement.querySelector(
      '[data-testid="template-assignment-edit"]',
    ) as HTMLAnchorElement | null;
    expect(link?.textContent?.trim()).toBe('Editar plantilla');
    expect(link?.getAttribute('href')).toBe('/admin/settings/templates/email/9');
    // r8 H4 · it lives inside the campaign wizard, the product form and the
    // flow editor: a new tab keeps the work in progress there.
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener');
  });

  it('H21: hides «Editar plantilla» and «Crear una plantilla» when the role cannot open the channel tab', async () => {
    permissions = ['store:other:read'];
    await setup(15, [
      { id: 1, scope: 'product', scope_ref: '15', channel: 'email', template_id: 9, enabled: true },
    ]);
    expect(fixture.nativeElement.querySelector('[data-testid="template-assignment-edit"]')).toBeNull();
  });

  it('H21: hides the link when the sidebar entry the tab replaces is hidden for the store', async () => {
    panelVisible = false;
    await setup(15, [
      { id: 1, scope: 'product', scope_ref: '15', channel: 'email', template_id: 9, enabled: true },
    ]);
    expect(fixture.nativeElement.querySelector('[data-testid="template-assignment-edit"]')).toBeNull();
  });

  it('r11 H9: con solo lectura el enlace dice «Ver plantilla»', async () => {
    await setup(15, [
      { id: 1, scope: 'product', scope_ref: '15', channel: 'email', template_id: 9, enabled: true },
    ]);
    const link = fixture.nativeElement.querySelector('[data-testid="template-assignment-edit"]') as HTMLAnchorElement | null;
    expect(link?.textContent?.trim()).toBe('Ver plantilla');
    expect(link?.getAttribute('href')).toBe('/admin/settings/templates/email/9');
  });

  it('r11 H9: con solo lectura no se ofrece «Crear una plantilla»', async () => {
    const original = emailSource.list;
    emailSource.list = () => of([]);
    try {
      await setup(15);
    } finally {
      emailSource.list = original;
    }
    expect(fixture.nativeElement.querySelector('[data-testid="template-assignment-create"]')).toBeNull();
  });

  it('r9 H24: «Crear una plantilla» abre el editor nuevo en una pestaña nueva', async () => {
    permissions = ['store:templates:manage'];
    const original = emailSource.list;
    emailSource.list = () => of([]);
    try {
      await setup(15);
    } finally {
      emailSource.list = original;
    }
    const link = fixture.nativeElement.querySelector('[data-testid="template-assignment-create"]') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('/admin/settings/templates/email/new');
    expect(link!.getAttribute('target')).toBe('_blank');
    expect(link!.getAttribute('rel')).toBe('noopener');
  });

  it('QUI-1199: offers no «Editar plantilla» while no template is chosen', async () => {
    await setup(15);
    expect(fixture.nativeElement.querySelector('[data-testid="template-assignment-edit"]')).toBeNull();
  });

  it('saves at once when the record exists', async () => {
    await setup(15);
    component.onTemplate('email', 9);
    component.onToggle('email', true);
    expect(service.upsert).toHaveBeenCalledWith('product', '15', {
      channel: 'email',
      template_id: 9,
      enabled: false,
    });
    expect(service.upsert).toHaveBeenCalledWith('product', '15', {
      channel: 'email',
      template_id: 9,
      enabled: true,
    });
  });

  it('turns the switch off when the template is cleared', async () => {
    await setup(15, [
      { id: 1, scope: 'product', scope_ref: '15', channel: 'email', template_id: 9, enabled: true },
    ]);
    component.onTemplate('email', null);
    expect(component.value()).toEqual([{ channel: 'email', template_id: null, enabled: false }]);
  });

  it('keeps the choice local without a record and saves it with saveFor', async () => {
    await setup(null);
    expect(service.list).not.toHaveBeenCalled();
    const emitted: unknown[] = [];
    component.valueChange.subscribe((value) => emitted.push(value));
    component.onTemplate('email', 10);
    component.onToggle('email', true);
    expect(service.upsert).not.toHaveBeenCalled();
    expect(emitted.length).toBe(2);

    await component.saveFor(42);
    expect(service.upsert).toHaveBeenCalledOnceWith('product', '42', {
      channel: 'email',
      template_id: 10,
      enabled: true,
    });
  });

  it('rolls back and warns when saving fails', async () => {
    await setup(15);
    service.upsert.and.returnValue(throwError(() => new Error('500')) as never);
    component.onTemplate('email', 9);
    expect(component.value()).toEqual([{ channel: 'email', template_id: null, enabled: false }]);
    expect(toast.error).toHaveBeenCalled();
  });
});
