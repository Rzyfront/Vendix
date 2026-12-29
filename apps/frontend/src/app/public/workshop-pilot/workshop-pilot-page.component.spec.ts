import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import {
  WORKSHOP_PILOT_METADATA,
  WORKSHOP_PILOT_WHATSAPP_URL,
  WorkshopPilotPageComponent,
} from './workshop-pilot-page.component';

/** SEO-OPS-33: página piloto de talleres; no presenta el módulo como producto disponible. */
describe('WorkshopPilotPageComponent (SEO-OPS-33)', () => {
  let fixture: ComponentFixture<WorkshopPilotPageComponent>;
  let el: HTMLElement;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [WorkshopPilotPageComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([{ path: '**', children: [] }])],
    }).compileComponents();
    fixture = TestBed.createComponent(WorkshopPilotPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    el = fixture.nativeElement as HTMLElement;
  });

  afterEach(() => fixture.destroy());

  it('invites to the pilot through WhatsApp, without a form', () => {
    expect(el.querySelector('h1')?.textContent).toContain('súmate al piloto');
    const cta = el.querySelector<HTMLAnchorElement>('.workshop-cta--primary');
    expect(cta?.getAttribute('href')).toBe(WORKSHOP_PILOT_WHATSAPP_URL);
    expect(decodeURIComponent(WORKSHOP_PILOT_WHATSAPP_URL)).toContain('piloto de Vendix para talleres');
    expect(el.querySelector('form, input, textarea')).toBeNull();
  });

  it('says the module is not available and promises no date, signup or trial', () => {
    const text = el.textContent ?? '';
    expect(text).toContain('Todavía no está disponible en Vendix');
    expect(text).toContain('sin fecha de lanzamiento comprometida');
    expect(text).not.toMatch(/14 días|gratis|prueba gratis|ya disponible|órdenes de trabajo/i);
    expect(el.querySelector('a[href*="/auth/register"]')).toBeNull();
  });

  it('is not indexed', () => {
    expect(WORKSHOP_PILOT_METADATA.robots).toBe('noindex, follow');
  });
});
