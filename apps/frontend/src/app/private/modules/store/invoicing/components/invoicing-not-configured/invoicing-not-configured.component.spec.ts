import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { InvoicingNotConfiguredComponent } from './invoicing-not-configured.component';

describe('InvoicingNotConfiguredComponent — razón del bloqueo', () => {
  const create = (reason: 'missing' | 'no_permission') => {
    TestBed.configureTestingModule({
      imports: [InvoicingNotConfiguredComponent],
      providers: [{ provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } }],
    });
    const fixture = TestBed.createComponent(InvoicingNotConfiguredComponent);
    fixture.componentRef.setInput('isOpen', false);
    fixture.componentRef.setInput('reason', reason);
    return fixture.componentInstance;
  };

  it('no_permission: avisa del permiso faltante, sin mandar a configuración', () => {
    const c = create('no_permission');
    expect(c.isPermissionIssue()).toBe(true);
    expect(c.title()).toBe('Permiso requerido');
    expect(c.message()).toBe(
      'Tu rol no tiene permiso para facturar electrónicamente. Pídele al administrador que te lo asigne.',
    );
  });

  it('missing: sigue diciendo que no hay configuración DIAN activa', () => {
    const c = create('missing');
    expect(c.isPermissionIssue()).toBe(false);
    expect(c.title()).toBe('Configuración DIAN requerida');
    expect(c.message()).toBe('No hay configuración DIAN activa. Configura una antes de facturar.');
  });
});
