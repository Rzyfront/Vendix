import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { importAuthStub } from '../../pages/run/review/review.testing';
import { ImportCreatedBadgeComponent } from './import-created-badge.component';

/**
 * Como encargado del catálogo, en la ficha de un producto, quiero saber qué
 * importación lo creó, para abrirla y revisar de dónde salió (ODD §16.5).
 */
describe('ImportCreatedBadgeComponent (e2-11)', () => {
  let fixture: ComponentFixture<ImportCreatedBadgeComponent>;
  let http: HttpTestingController;

  function render(id: number | null, permissions: readonly string[] = ['store:imports:read']): void {
    TestBed.configureTestingModule({
      imports: [ImportCreatedBadgeComponent],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting(), importAuthStub(() => permissions)],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(ImportCreatedBadgeComponent);
    fixture.componentRef.setInput('entity', 'products');
    fixture.componentRef.setInput('entityId', id);
    fixture.detectChanges();
  }
  const asked = () => http.expectOne((r) => r.url.endsWith('/store/imports/origin'));
  const link = () => (fixture.nativeElement as HTMLElement).querySelector('a');
  afterEach(() => http.verify());

  it('dice qué importación lo creó y lleva a ella', () => {
    render(501);
    const request = asked();
    expect(request.request.params.toString()).toBe('entity=products&entity_id=501');
    request.flush({ success: true, data: { public_id: 'run-12', number: 12 } });
    fixture.detectChanges();
    expect(link()!.textContent!.trim()).toBe('Creado por la importación #12');
    expect(link()!.getAttribute('href')).toBe('/admin/settings/imports/run-12');
  });

  it('creado a mano, o ya deshecho: no pinta nada', () => {
    render(501);
    asked().flush({ success: true, data: null });
    fixture.detectChanges();
    expect(link()).toBeNull();
  });

  it('si la consulta falla, la ficha sigue sin insignia', () => {
    render(501);
    asked().flush(null, { status: 500, statusText: 'error' });
    fixture.detectChanges();
    expect(link()).toBeNull();
  });

  it('al pasar a otra ficha no deja la insignia de la anterior', () => {
    render(501);
    asked().flush({ success: true, data: { public_id: 'run-12', number: 12 } });
    fixture.componentRef.setInput('entityId', 502);
    fixture.detectChanges();
    fixture.detectChanges();
    expect(link()).toBeNull();
    asked().flush({ success: true, data: null });
  });

  it('sin permiso de ver importaciones, o sin registro todavía, no pregunta', () => {
    render(501, ['store:products:read']);
    http.expectNone(() => true);
    TestBed.resetTestingModule();
    render(null);
    http.expectNone(() => true);
    expect(link()).toBeNull();
  });
});
