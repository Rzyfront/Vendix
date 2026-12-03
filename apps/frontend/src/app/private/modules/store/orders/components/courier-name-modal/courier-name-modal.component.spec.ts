import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CourierNameModalComponent } from './courier-name-modal.component';

/** QUI-1023 — modo opcional del modal (corrección desde la remisión). */
describe('CourierNameModalComponent', () => {
  function setup(inputs: Record<string, unknown> = {}) {
    TestBed.configureTestingModule({
      imports: [CourierNameModalComponent],
      providers: [provideZonelessChangeDetection()],
    });
    TestBed.overrideComponent(CourierNameModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(CourierNameModalComponent);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
    const emitted: string[] = [];
    fixture.componentInstance.confirmed.subscribe((n) => emitted.push(n));
    return { fixture, cmp: fixture.componentInstance, emitted };
  }

  it('por defecto (entrega rápida) exige el nombre', () => {
    const { cmp, emitted } = setup({ isOpen: true });
    cmp.form.controls.courier_name.setValue('   ');
    cmp.onConfirm();
    expect(emitted).toEqual([]);
  });

  it('opcional: confirmar vacío emite cadena vacía', () => {
    const { cmp, emitted } = setup({ isOpen: true, required: false });
    cmp.onConfirm();
    expect(emitted).toEqual(['']);
  });

  it('precarga el nombre actual al abrir y emite el recortado', () => {
    const { cmp, emitted } = setup({ isOpen: true, required: false, initialName: 'Ana' });
    expect(cmp.form.controls.courier_name.value).toBe('Ana');
    cmp.form.controls.courier_name.setValue('  Ana Gómez ');
    cmp.onConfirm();
    expect(emitted).toEqual(['Ana Gómez']);
  });
});
