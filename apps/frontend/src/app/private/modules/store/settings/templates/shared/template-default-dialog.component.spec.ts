/**
 * QUI-1199 r7 H2 · Historia: como dueño de una tienda en Configuración →
 * Plantillas, al marcar una plantilla de WhatsApp como predeterminada para
 * «Orden: enviada», veo qué plantilla usa hoy ese envío y si está activo; si
 * estaba apagado sigue apagado salvo que yo encienda «Enviar», y entonces me
 * avisa que se empezará a enviar a mis clientes.
 */
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  TemplateAssignmentService,
  type TemplateAssignment,
} from '../../../../../../shared/components/template-assignment/template-assignment.service';
import { TemplateDefaultDialogComponent } from './template-default-dialog.component';

const SHIPPED_OFF: TemplateAssignment = {
  id: 1,
  scope: 'order_event',
  scope_ref: 'shipped',
  channel: 'whatsapp',
  template_id: 3,
  enabled: false,
};

describe('TemplateDefaultDialogComponent (r7 H2)', () => {
  let fixture: ComponentFixture<TemplateDefaultDialogComponent>;
  let assignments: jasmine.SpyObj<TemplateAssignmentService>;
  let toast: jasmine.SpyObj<ToastService>;

  async function setup(rows: TemplateAssignment[] | Error = [SHIPPED_OFF]): Promise<void> {
    assignments = jasmine.createSpyObj<TemplateAssignmentService>('TemplateAssignmentService', ['list', 'upsert', 'source']);
    assignments.list.and.returnValue((rows instanceof Error ? throwError(() => rows) : of(rows)) as never);
    assignments.upsert.and.returnValue(of(null) as never);
    assignments.source.and.returnValue({
      toggleLabel: 'Enviar este WhatsApp',
      selectorLabel: 'Plantilla de WhatsApp',
      manageRoute: '/admin/settings/templates/whatsapp',
      list: () => of([{ id: 3, name: 'Envío clásico' }]),
    });
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    await TestBed.configureTestingModule({
      imports: [TemplateDefaultDialogComponent],
      providers: [
        { provide: TemplateAssignmentService, useValue: assignments },
        { provide: ToastService, useValue: toast },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TemplateDefaultDialogComponent);
    fixture.componentRef.setInput('channel', 'whatsapp');
    fixture.detectChanges();
    dialog().start({ id: 9, name: 'Envío nuevo' });
    await settle();
  }

  const dialog = () => fixture.componentInstance as unknown as {
    start(target: { id: number; name: string }): void;
    onSelect(value: string | null): void;
    save(): Promise<void>;
    send: { set(value: boolean): void };
  };

  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
  }

  const text = () => document.body.textContent ?? '';

  afterEach(() => fixture?.destroy());

  it('muestra qué usa hoy el envío y si está activo', async () => {
    await setup();
    dialog().onSelect('order_event:shipped');
    await settle();
    expect(assignments.list).toHaveBeenCalledWith('order_event', 'shipped');
    expect(text()).toContain('Hoy este envío usa «Envío clásico» y está apagado.');
  });

  it('un envío apagado sigue apagado: el pedido manda enabled false', async () => {
    await setup();
    dialog().onSelect('order_event:shipped');
    await settle();
    await dialog().save();
    expect(assignments.upsert).toHaveBeenCalledWith('order_event', 'shipped', {
      channel: 'whatsapp',
      template_id: 9,
      enabled: false,
    });
    expect(toast.success).toHaveBeenCalledWith('Listo: ese envío usará esta plantilla cuando lo actives.');
  });

  it('encenderlo es explícito y avisa que se empezará a enviar', async () => {
    await setup();
    dialog().onSelect('order_event:shipped');
    await settle();
    dialog().send.set(true);
    await settle();
    expect(text()).toContain('al guardar se empezará a enviar a tus clientes');
    await dialog().save();
    expect(assignments.upsert).toHaveBeenCalledWith('order_event', 'shipped', {
      channel: 'whatsapp',
      template_id: 9,
      enabled: true,
    });
  });

  it('un envío activo sigue activo, sin aviso', async () => {
    await setup([{ ...SHIPPED_OFF, enabled: true }]);
    dialog().onSelect('order_event:shipped');
    await settle();
    expect(text()).toContain('y está activo.');
    expect(text()).not.toContain('se empezará a enviar');
    await dialog().save();
    expect(assignments.upsert.calls.mostRecent().args[2].enabled).toBeTrue();
  });

  it('un envío sin plantilla lo dice y queda apagado salvo que lo enciendan', async () => {
    await setup([]);
    dialog().onSelect('order_event:delivered');
    await settle();
    expect(text()).toContain('Hoy este envío no tiene plantilla y está apagado.');
    await dialog().save();
    expect(assignments.upsert.calls.mostRecent().args[2].enabled).toBeFalse();
  });

  it('si no se puede leer el estado del envío no deja guardar a ciegas', async () => {
    await setup(new Error('500'));
    dialog().onSelect('order_event:shipped');
    await settle();
    expect(document.querySelector('[data-testid="template-default-error"]')).not.toBeNull();
    await dialog().save();
    expect(assignments.upsert).not.toHaveBeenCalled();
  });

  it('una respuesta vieja que llega tarde no pisa la del envío elegido después', async () => {
    await setup();
    const late = new Subject<TemplateAssignment[]>();
    assignments.list.and.returnValues(late as never, of([{ ...SHIPPED_OFF, scope_ref: 'delivered', enabled: true }]) as never);
    dialog().onSelect('order_event:shipped');
    dialog().onSelect('order_event:delivered');
    late.next([SHIPPED_OFF]);
    late.complete();
    await settle();
    expect(text()).toContain('y está activo.');
  });
});
