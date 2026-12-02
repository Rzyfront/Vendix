import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import type { CrmContactPayload } from '../../services/crm-landing.service';
import { LandingLeadFormComponent } from './landing-lead-form.component';

/**
 * QUI-1091 S3 — regression: the lead form is a section now, but its model and
 * payload are the same as ever (`{ first_name, message, email?, phone? }`).
 */
describe('LandingLeadFormComponent (QUI-1091 S3 regression)', () => {
  let fixture: ComponentFixture<LandingLeadFormComponent>;
  let sent: CrmContactPayload[];

  beforeEach(async () => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    fixture = TestBed.createComponent(LandingLeadFormComponent);
    sent = [];
    fixture.componentInstance.send.subscribe((p) => sent.push(p));
    fixture.detectChanges();
    await fixture.whenStable();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const type = (selector: string, value: string) => {
    const field = el().querySelector(selector) as HTMLInputElement;
    field.value = value;
    field.dispatchEvent(new Event('input'));
  };
  const submit = () => {
    (el().querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();
  };

  it('keeps the same fields', () => {
    expect(el().querySelectorAll('input[type="text"]').length).toBe(1);
    expect(el().querySelectorAll('input[type="email"]').length).toBe(1);
    expect(el().querySelectorAll('input[type="tel"]').length).toBe(1);
    expect(el().querySelectorAll('textarea').length).toBe(1);
    expect(el().querySelector('section#contacto')).not.toBeNull();
  });

  it('requires name and message', () => {
    type('input[type="email"]', 'ana@correo.co');
    submit();
    expect(sent).toEqual([]);
    expect(el().textContent).toContain('Cuéntanos tu nombre y qué necesitas.');
  });

  it('requires an email or a phone', () => {
    type('input[type="text"]', 'Ana');
    type('textarea', 'Quiero información');
    submit();
    expect(sent).toEqual([]);
    expect(el().textContent).toContain('Déjanos tu correo o tu teléfono para responderte.');
  });

  it('emits { first_name, message, email } without the empty phone', () => {
    type('input[type="text"]', ' Ana ');
    type('input[type="email"]', 'ana@correo.co');
    type('textarea', ' Quiero información ');
    submit();
    expect(sent).toEqual([{ first_name: 'Ana', message: 'Quiero información', email: 'ana@correo.co' }]);
    expect(Object.keys(sent[0])).toEqual(['first_name', 'message', 'email']);
  });

  it('emits { first_name, message, phone } without the empty email', () => {
    type('input[type="text"]', 'Ana');
    type('input[type="tel"]', '3001234567');
    type('textarea', 'Hola');
    submit();
    expect(sent).toEqual([{ first_name: 'Ana', message: 'Hola', phone: '3001234567' }]);
  });

  it('emits both contact channels when given', () => {
    type('input[type="text"]', 'Ana');
    type('input[type="email"]', 'ana@correo.co');
    type('input[type="tel"]', '3001234567');
    type('textarea', 'Hola');
    submit();
    expect(sent).toEqual([{ first_name: 'Ana', message: 'Hola', email: 'ana@correo.co', phone: '3001234567' }]);
  });
});
