import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileNoteModalComponent } from './profile-note-modal.component';

type NoteState = {
  body: { set(v: string): void; (): string };
  pinned: { set(v: boolean): void };
  kind: { set(v: string): void };
  save(): Promise<void>;
};

/** QUI-1219 S2 · «Nota» and «Llamada o actividad» both save a CRM note through the store. */
describe('CustomerProfileNoteModalComponent', () => {
  function setup(mode: 'note' | 'activity', result = true) {
    const store = {
      customerId: signal<number | null>(5),
      savingNote: signal(false),
      addNote: jasmine.createSpy('addNote').and.resolveTo(result),
    };
    TestBed.configureTestingModule({
      imports: [CustomerProfileNoteModalComponent],
      providers: [provideZonelessChangeDetection(), { provide: CustomerProfileStore, useValue: store }],
    });
    TestBed.overrideComponent(CustomerProfileNoteModalComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(CustomerProfileNoteModalComponent);
    fixture.componentRef.setInput('mode', mode);
    fixture.componentRef.setInput('isOpen', true);
    return { fixture, store, state: fixture.componentInstance as unknown as NoteState };
  }

  it('saves a pinned note and closes', async () => {
    const { fixture, store, state } = setup('note');
    state.body.set(' Llamó para cotizar ');
    state.pinned.set(true);
    await state.save();
    expect(store.addNote).toHaveBeenCalledOnceWith({ body: 'Llamó para cotizar', is_pinned: true, kind: 'note' });
    expect(fixture.componentInstance.isOpen()).toBeFalse();
    expect(state.body()).toBe('');
  });

  it('saves an activity with its kind', async () => {
    const { store, state } = setup('activity');
    state.kind.set('meeting');
    state.body.set('Reunión en la tienda');
    await state.save();
    expect(store.addNote).toHaveBeenCalledOnceWith({ body: 'Reunión en la tienda', is_pinned: false, kind: 'meeting' });
  });

  it('keeps the modal open and the text when saving fails', async () => {
    const { fixture, state } = setup('note', false);
    state.body.set('Texto');
    await state.save();
    expect(fixture.componentInstance.isOpen()).toBeTrue();
    expect(state.body()).toBe('Texto');
  });

  it('does not save an empty body', async () => {
    const { store, state } = setup('activity');
    state.body.set('   ');
    await state.save();
    expect(store.addNote).not.toHaveBeenCalled();
  });

  it('r5 H5 · switching customer closes the modal and drops the draft', async () => {
    const { fixture, store, state } = setup('note');
    fixture.detectChanges();
    await fixture.whenStable();
    state.body.set('Nota para Ana');
    store.customerId.set(6);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.isOpen()).toBeFalse();
    expect(state.body()).toBe('');
  });
});
