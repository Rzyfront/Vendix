import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileHeaderComponent } from './profile-header.component';

type HeaderState = {
  documentLine: () => string;
  availableTagOptions: () => { value: number; label: string }[];
  onStageChange(value: string | number | null): void;
  onTagPick(value: string | number | null): Promise<void>;
  createTag(): Promise<void>;
  newTag: { set(v: string): void; (): string };
  onTagsChanged(catalog: unknown[]): void;
  onManagerOpenChange(open: boolean): void;
};

/** QUI-1219 S1 · Header: document line, tag catalog and stage/tag actions go through the store. */
describe('CustomerProfileHeaderComponent', () => {
  function setup() {
    const customer = signal<Record<string, unknown> | null>({
      document_type: 'NIT',
      document_number: '900123',
      verification_digit: '7',
    });
    const store = {
      customer,
      profile: signal({ stage: { id: 3 }, tags: [{ id: 1, name: 'VIP' }] }),
      tagCatalog: signal([
        { id: 1, name: 'VIP', group_name: null },
        { id: 2, name: 'Mayorista', group_name: 'Tipo' },
      ]),
      setStage: jasmine.createSpy('setStage').and.resolveTo(),
      addTag: jasmine.createSpy('addTag').and.resolveTo(),
      createTag: jasmine.createSpy('createTag').and.resolveTo(true),
      applyTagCatalog: jasmine.createSpy('applyTagCatalog'),
      afterTagsManaged: jasmine.createSpy('afterTagsManaged'),
    };
    TestBed.configureTestingModule({
      imports: [CustomerProfileHeaderComponent],
      providers: [provideZonelessChangeDetection(), { provide: CustomerProfileStore, useValue: store }],
    });
    TestBed.overrideComponent(CustomerProfileHeaderComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(CustomerProfileHeaderComponent);
    return { store, state: fixture.componentInstance as unknown as HeaderState };
  }

  it('builds the document line with type, number and verification digit', () => {
    const { state } = setup();
    expect(state.documentLine()).toContain('900123-7');
  });

  it('lists only tags the customer does not have, labeled group · name', () => {
    const { state } = setup();
    expect(state.availableTagOptions()).toEqual([{ value: 2, label: 'Tipo · Mayorista' }]);
  });

  it('sets and clears the stage through the store', () => {
    const { store, state } = setup();
    state.onStageChange('10');
    state.onStageChange('');
    expect(store.setStage.calls.allArgs()).toEqual([[10], [null]]);
  });

  it('adds an existing tag and creates a new one, clearing the input', async () => {
    const { store, state } = setup();
    await state.onTagPick('2');
    state.newTag.set('  Nuevo ');
    await state.createTag();
    expect(store.addTag).toHaveBeenCalledOnceWith(2);
    expect(store.createTag).toHaveBeenCalledOnceWith('Nuevo');
    expect(state.newTag()).toBe('');
  });

  it('applies the manager catalog and refreshes the profile once it closes after changes', () => {
    const { store, state } = setup();
    state.onManagerOpenChange(false);
    expect(store.afterTagsManaged).not.toHaveBeenCalled();
    state.onTagsChanged([]);
    state.onManagerOpenChange(false);
    expect(store.applyTagCatalog).toHaveBeenCalledOnceWith([]);
    expect(store.afterTagsManaged).toHaveBeenCalledTimes(1);
  });
});
