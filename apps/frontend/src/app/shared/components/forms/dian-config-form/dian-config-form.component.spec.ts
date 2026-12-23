import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';

import { DianConfigFormComponent } from './dian-config-form.component';

describe('DianConfigFormComponent identityLocked (C7)', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), provideMockStore({ initialState: {} })],
    });
  });

  function create(locked?: boolean) {
    const fixture = TestBed.createComponent(DianConfigFormComponent);
    if (locked !== undefined) fixture.componentRef.setInput('identityLocked', locked);
    fixture.componentRef.setInput('initialValue', { nit: '900123456', nit_dv: '7', nit_type: 'NIT' });
    fixture.detectChanges();
    return fixture;
  }

  function nitInputs(fixture: ReturnType<typeof create>): HTMLInputElement[] {
    const root = fixture.nativeElement as HTMLElement;
    return Array.from(root.querySelectorAll<HTMLInputElement>('input')).filter((el) => {
      const label = el.closest('app-input')?.textContent ?? '';
      return /NIT|DV/.test(label);
    });
  }

  it('con identityLocked deja NIT, DV y tipo en solo lectura y conserva el valor', () => {
    const fixture = create(true);
    const form = fixture.componentInstance.form;
    expect(form.controls.nit.disabled).toBe(true);
    expect(form.controls.nit_dv.disabled).toBe(true);
    expect(form.controls.nit_type.disabled).toBe(true);
    expect(form.controls.name.disabled).toBe(false);
    expect(fixture.componentInstance.getValue().nit).toBe('900123456');
    expect(fixture.componentInstance.getValue().nit_dv).toBe('7');
    expect(nitInputs(fixture).every((el) => el.disabled || el.readOnly)).toBe(true);
  });

  it('por defecto (sin el input) NIT, DV y tipo siguen editables', () => {
    const fixture = create();
    const form = fixture.componentInstance.form;
    expect(form.controls.nit.enabled).toBe(true);
    expect(form.controls.nit_dv.enabled).toBe(true);
    expect(form.controls.nit_type.enabled).toBe(true);
  });

  it('con disabled=true y luego false, identityLocked sigue bloqueando la identidad', () => {
    const fixture = create(true);
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    fixture.componentRef.setInput('disabled', false);
    fixture.detectChanges();
    const form = fixture.componentInstance.form;
    expect(form.controls.nit.disabled).toBe(true);
    expect(form.controls.software_id.enabled).toBe(true);
  });
});
