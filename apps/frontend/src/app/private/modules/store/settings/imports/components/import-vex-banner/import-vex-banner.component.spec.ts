import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { environment } from '../../../../../../../../environments/environment';
import { ImportVexBannerComponent } from './import-vex-banner.component';

/** u5-13 (§10.4). Como dueño de tienda que llega desde Vex, quiero saberlo y poder volver a mi conversación. */
const CONVERSATION = `${environment.apiUrl}/store/ai-chat/conversations/77`;

describe('ImportVexBannerComponent (u5-13)', () => {
  let http: HttpTestingController;
  const navigate = jasmine.createSpy('navigate');

  beforeEach(() => {
    navigate.calls.reset();
    TestBed.configureTestingModule({
      imports: [ImportVexBannerComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), { provide: Router, useValue: { navigate } }],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const paint = (inputs: { from?: string; conversation?: string; origin?: string }): ComponentFixture<ImportVexBannerComponent> => {
    const fixture = TestBed.createComponent(ImportVexBannerComponent);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    return fixture;
  };
  const text = (fixture: ComponentFixture<unknown>): string => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('con el enlace de Vex y su conversación: el aviso y «Volver a Vex» la abre', () => {
    const fixture = paint({ from: 'vex', conversation: '77', origin: 'vex' });
    // Nothing is claimed until the server answers.
    expect(text(fixture).trim()).toBe('');
    http.expectOne(CONVERSATION).flush({ success: true, data: { id: 77 } });
    fixture.detectChanges();
    expect(text(fixture)).toContain('Viene de tu conversación con Vex');
    (fixture.nativeElement as HTMLElement).querySelector('button')!.click();
    expect(navigate).toHaveBeenCalledOnceWith(['/admin/vex/c', '77']);
  });

  it('una conversación que no es suya: texto neutro, sin «Volver a Vex» (u5-42)', () => {
    const fixture = paint({ from: 'vex', conversation: '77' });
    http.expectOne(CONVERSATION).flush({ message: 'x' }, { status: 404, statusText: 'Not Found' });
    fixture.detectChanges();
    expect(text(fixture)).toContain('Viene de una conversación del chat');
    expect(text(fixture)).not.toContain('tu conversación');
    expect(text(fixture)).not.toContain('Volver a Vex');
  });

  it('una conversación mal escrita ni se consulta', () => {
    for (const conversation of ['77/../1', 'abc', '0', '-1', '']) {
      expect(text(paint({ from: 'vex', conversation }))).not.toContain('Volver a Vex');
    }
  });

  it('abierta desde el historial: no se sabe si fue Vexi ni de quién, y el texto no lo afirma (u5-42)', () => {
    const said = text(paint({ origin: 'vex' }));
    expect(said).toContain('Viene de una conversación del chat');
    expect(said).not.toMatch(/tu conversación|Vex/);
  });

  it('hecha en pantalla o traída por Vexi: nada', () => {
    expect(text(paint({ origin: 'importer' })).trim()).toBe('');
    expect(text(paint({ from: 'vexi', conversation: '77', origin: 'vex' })).trim()).toBe('');
    expect(text(paint({ from: 'otro', conversation: '77' })).trim()).toBe('');
  });
});
