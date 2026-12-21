import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { HOME_PANEL_ID, rememberInHomePanel } from './home-panel-memory.service';

@Component({ selector: 'app-remembering-view', standalone: true, template: '{{ tab() }}' })
class RememberingViewComponent {
  readonly tab = signal('all');
  readonly search = signal('');

  constructor() {
    rememberInHomePanel('filters', { tab: this.tab, search: this.search });
  }
}

describe('HomePanelMemoryService', () => {
  const store = signal<{ id: number } | null>({ id: 5 });
  const user = signal<number | null>(1);

  function setup(inPanel = true): void {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { userStore: store, userId: user } },
        ...(inPanel ? [{ provide: HOME_PANEL_ID, useValue: 'my_restaurant' }] : []),
      ],
    });
  }

  /** Entra a la vista; con `tab` elige filtros. Al salir se destruye. */
  async function visit(tab?: string): Promise<string[]> {
    const fixture = TestBed.createComponent(RememberingViewComponent);
    const view = fixture.componentInstance;
    const found = [view.tab(), view.search()];
    if (tab) {
      view.tab.set(tab);
      view.search.set('ana');
    }
    await fixture.whenStable();
    fixture.destroy();
    return found;
  }

  beforeEach(() => {
    store.set({ id: 5 });
    user.set(1);
  });

  it('la primera vez deja los valores por defecto y al volver restaura lo elegido', async () => {
    setup();
    expect(await visit('occupied')).toEqual(['all', '']);
    expect(await visit()).toEqual(['occupied', 'ana']);
  });

  it('fuera del Panel principal no recuerda nada', async () => {
    setup(false);
    await visit('occupied');
    expect(await visit()).toEqual(['all', '']);
  });

  it('otra tienda empieza limpia, y volver a la primera también', async () => {
    setup();
    await visit('occupied');
    store.set({ id: 6 });
    expect(await visit()).toEqual(['all', '']);
    store.set({ id: 5 });
    expect(await visit()).toEqual(['all', '']);
  });

  it('cerrar sesión vacía todo aunque vuelva a entrar el mismo usuario', async () => {
    setup();
    await visit('occupied');
    store.set(null);
    user.set(null);
    TestBed.tick(); // nadie abre el panel mientras no hay sesión
    store.set({ id: 5 });
    user.set(1);
    expect(await visit()).toEqual(['all', '']);
  });

  it('una vista abierta al cambiar de tienda no escribe en la nueva', async () => {
    setup();
    const fixture = TestBed.createComponent(RememberingViewComponent);
    await fixture.whenStable();
    store.set({ id: 6 });
    fixture.componentInstance.tab.set('occupied');
    await fixture.whenStable();
    fixture.destroy();
    expect(await visit()).toEqual(['all', '']);
  });
});
