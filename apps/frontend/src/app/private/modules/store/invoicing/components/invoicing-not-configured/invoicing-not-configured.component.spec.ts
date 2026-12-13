import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { InvoicingNotConfiguredComponent } from './invoicing-not-configured.component';

describe('InvoicingNotConfiguredComponent — razón del bloqueo', () => {
  const NO_PERMISSION_MESSAGE =
    'Tu rol no tiene permiso para facturar electrónicamente. Pídele al administrador que te lo asigne. Si ya te lo asignó, cierra sesión y vuelve a entrar.';

  const create = (reason: 'missing' | 'no_permission', isOpen = false) => {
    TestBed.configureTestingModule({
      imports: [InvoicingNotConfiguredComponent],
      providers: [{ provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } }],
    });
    const fixture = TestBed.createComponent(InvoicingNotConfiguredComponent);
    fixture.componentRef.setInput('isOpen', isOpen);
    fixture.componentRef.setInput('reason', reason);
    fixture.detectChanges();
    return fixture;
  };

  const buttonLabels = (root: HTMLElement): string[] =>
    Array.from(root.querySelectorAll('app-button')).map((b) =>
      (b.textContent ?? '').trim(),
    );

  it('no_permission: avisa del permiso faltante y de volver a entrar, sin mandar a configuración', () => {
    const c = create('no_permission').componentInstance;
    expect(c.isPermissionIssue()).toBe(true);
    expect(c.title()).toBe('Permiso requerido');
    expect(c.message()).toBe(NO_PERMISSION_MESSAGE);
  });

  it('missing: sigue diciendo que no hay configuración DIAN activa', () => {
    const c = create('missing').componentInstance;
    expect(c.isPermissionIssue()).toBe(false);
    expect(c.title()).toBe('Configuración DIAN requerida');
    expect(c.message()).toBe('No hay configuración DIAN activa. Configura una antes de facturar.');
  });

  it('no_permission con el modal abierto: el DOM muestra el aviso y solo «Entendido», sin «Ir a configuración»', () => {
    const root: HTMLElement = create('no_permission', true).nativeElement;
    const text = root.textContent ?? '';

    expect(text).toContain('Permiso requerido');
    expect(text).toContain(NO_PERMISSION_MESSAGE);
    expect(text).not.toContain('Ir a configuración');
    expect(buttonLabels(root)).toEqual(['Entendido']);
  });

  it('missing con el modal abierto: el DOM ofrece «Ir a configuración»', () => {
    const root: HTMLElement = create('missing', true).nativeElement;

    expect(root.textContent ?? '').toContain('Configuración DIAN requerida');
    expect(buttonLabels(root)).toContain('Ir a configuración');
  });
});
