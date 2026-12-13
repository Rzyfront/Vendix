import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CrmQuickRepliesService } from '../crm-inbox.service';
import { CrmQuickReply, CrmQuickReplyInput } from '../crm-inbox.interface';
import { QuickRepliesManagerModalComponent } from './quick-replies-manager-modal.component';

type ManagerState = {
  replies: () => CrmQuickReply[];
  editing: () => CrmQuickReplyInput | null;
  canSave: () => boolean;
  shortcutError: () => string | null;
  toDelete: { set(v: CrmQuickReply | null): void };
  startNew(): void;
  edit(reply: CrmQuickReply): void;
  patch(change: Partial<CrmQuickReplyInput>): void;
  save(): Promise<void>;
  confirmDelete(): Promise<void>;
};

const SALUDO: CrmQuickReply = {
  id: 1,
  title: 'Saludo',
  shortcut: 'hola',
  body: 'Hola {{cliente}}',
  category: null,
  is_active: true,
};

/** QUI-1218 · Manager of the store's quick replies (template stubbed). */
describe('QuickRepliesManagerModalComponent', () => {
  function setup() {
    const api = {
      list: jasmine.createSpy('list').and.returnValue(of([SALUDO])),
      create: jasmine.createSpy('create').and.returnValue(of({ ...SALUDO, id: 2 })),
      update: jasmine.createSpy('update').and.returnValue(of(SALUDO)),
      remove: jasmine.createSpy('remove').and.returnValue(of({ id: 1 })),
    };
    const toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    TestBed.configureTestingModule({
      imports: [QuickRepliesManagerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmQuickRepliesService, useValue: api },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.overrideComponent(QuickRepliesManagerModalComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(QuickRepliesManagerModalComponent);
    const state = fixture.componentInstance as unknown as ManagerState;
    return { fixture, api, toast, state };
  }

  async function open(fixture: ReturnType<typeof setup>['fixture']) {
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
  }

  it('opening loads every reply of the store (active or not)', async () => {
    const { fixture, api, state } = setup();
    await open(fixture);
    expect(api.list).toHaveBeenCalledOnceWith();
    expect(state.replies()).toEqual([SALUDO]);
  });

  it('creates a reply with trimmed fields and an empty category as null', async () => {
    const { fixture, api, toast, state } = setup();
    await open(fixture);
    state.startNew();
    expect(state.canSave()).toBeFalse();
    state.patch({ title: ' Envío ', shortcut: ' envio ', body: 'Llega en 2 días', category: '  ' });
    expect(state.canSave()).toBeTrue();

    await state.save();
    expect(api.create).toHaveBeenCalledOnceWith({
      title: 'Envío',
      shortcut: 'envio',
      body: 'Llega en 2 días',
      category: null,
      is_active: true,
    });
    expect(toast.success).toHaveBeenCalledOnceWith('Respuesta rápida creada');
    expect(state.editing()).toBeNull();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('a shortcut with spaces is rejected with its reason', async () => {
    const { fixture, api, state } = setup();
    await open(fixture);
    state.startNew();
    state.patch({ title: 'X', shortcut: 'mi atajo', body: 'Y' });
    expect(state.shortcutError()).toBe('Solo letras, números, guion y guion bajo, sin espacios.');
    expect(state.canSave()).toBeFalse();
    await state.save();
    expect(api.create).not.toHaveBeenCalled();
  });

  it('edits an existing reply through update', async () => {
    const { fixture, api, toast, state } = setup();
    await open(fixture);
    state.edit(SALUDO);
    state.patch({ is_active: false });
    await state.save();
    expect(api.update).toHaveBeenCalledOnceWith(1, jasmine.objectContaining({ shortcut: 'hola', is_active: false }));
    expect(api.create).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledOnceWith('Respuesta rápida actualizada');
  });

  it('deletes the confirmed reply and reloads', async () => {
    const { fixture, api, toast, state } = setup();
    await open(fixture);
    state.toDelete.set(SALUDO);
    await state.confirmDelete();
    expect(api.remove).toHaveBeenCalledOnceWith(1);
    expect(toast.success).toHaveBeenCalledOnceWith('Respuesta rápida eliminada');
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});
