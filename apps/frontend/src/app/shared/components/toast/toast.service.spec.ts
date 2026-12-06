import { TestBed } from '@angular/core/testing';

import { ToastService } from './toast.service';

describe('ToastService — duraciones y opciones (FQ2 · RQ2.6)', () => {
  let service: ToastService;

  beforeEach(() => {
    jasmine.clock().install();
    TestBed.configureTestingModule({});
    service = TestBed.inject(ToastService);
  });

  afterEach(() => jasmine.clock().uninstall());

  it('el error dura al menos 6000 ms', () => {
    service.error('No se pudo guardar.');
    expect(service.toasts()[0].duration).toBe(6000);

    jasmine.clock().tick(5999);
    expect(service.toasts().length).toBe(1);
    jasmine.clock().tick(1);
    expect(service.toasts()[0].leaving).toBeTrue();
  });

  it('un error con duración explícita menor se sube a 6000 ms', () => {
    service.error('No se pudo guardar.', 'Error', 3000);
    expect(service.toasts()[0].duration).toBe(6000);
    expect(service.toasts()[0].title).toBe('Error');
  });

  it('la advertencia dura 4500 ms', () => {
    service.warning('Revisa los datos.');
    expect(service.toasts()[0].duration).toBe(4500);
  });

  it('una advertencia con duración explícita la respeta', () => {
    service.warning('Sesión cerrada', 'Aviso', 8000);
    expect(service.toasts()[0].duration).toBe(8000);
  });

  it('un error con acción no se cierra solo y trae el botón', () => {
    const onClick = jasmine.createSpy('onClick');
    service.error('No se pudo cargar.', { action: { label: 'Reintentar', onClick } });

    const toast = service.toasts()[0];
    expect(toast.duration).toBe(0);
    expect(toast.action?.label).toBe('Reintentar');
    toast.action?.onClick();
    expect(onClick).toHaveBeenCalled();

    jasmine.clock().tick(60000);
    expect(service.toasts().length).toBe(1);
    expect(service.toasts()[0].leaving).toBeFalse();
  });

  it('un error con número de soporte no se cierra solo y lo muestra', () => {
    service.error('Ocurrió un error inesperado.', { requestId: 'req-123' });

    const toast = service.toasts()[0];
    expect(toast.duration).toBe(0);
    expect(toast.description).toContain('Ocurrió un error inesperado.');
    expect(toast.description).toContain('req-123');
  });

  it('una advertencia con acción tampoco se cierra sola', () => {
    service.warning('Falta configurar.', {
      action: { label: 'Configurar', onClick: () => undefined },
    });
    expect(service.toasts()[0].duration).toBe(0);
  });

  it('mantiene la firma anterior (mensaje, título, duración)', () => {
    service.warning('Texto', 'Título', 9000);
    const toast = service.toasts()[0];
    expect(toast.title).toBe('Título');
    expect(toast.description).toBe('Texto');
    expect(toast.duration).toBe(9000);
  });

  it('el error no repite el aviso de aprobación recién mostrado', () => {
    service.approvalWarning('Pendiente de aprobación');
    service.error('Pendiente de aprobación: espera la decisión.');
    expect(service.toasts().length).toBe(1);
    expect(service.toasts()[0].variant).toBe('warning');
  });

  // F2-R15: guided warning of a data block; the screen's same error is dropped.
  it('guidedWarning shows one warning with its action and drops the same error right after', () => {
    const onClick = jasmine.createSpy('onClick');
    service.guidedWarning('Así no va a funcionar la emisión: falta X.', {
      action: { label: 'Completar configuración', onClick },
    });
    service.error('Así no va a funcionar la emisión: falta X.');
    expect(service.toasts().length).toBe(1);
    expect(service.toasts()[0].variant).toBe('warning');
    expect(service.toasts()[0].action?.label).toBe('Completar configuración');
  });

  it('guidedWarning with suffix shows it but still drops the plain error', () => {
    service.guidedWarning('Falta X.', { suffix: 'Pídele al administrador que complete la configuración fiscal.' });
    service.error('Falta X.');
    expect(service.toasts().length).toBe(1);
    expect(service.toasts()[0].description).toBe(
      'Falta X. Pídele al administrador que complete la configuración fiscal.',
    );
  });
});
