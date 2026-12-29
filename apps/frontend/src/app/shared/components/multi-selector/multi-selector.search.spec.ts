import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SelectorComponent } from '../selector/selector.component';
import { MultiSelectorComponent } from './multi-selector.component';

const options = [
  { value: 1, label: 'Café molido' },
  { value: 2, label: 'Panela' },
  ...Array.from({ length: 300 }, (_, i) => ({ value: i + 10, label: `Producto ${i}` })),
];

/** QUI-1354: búsqueda sin tildes ni mayúsculas y listas largas por tandas. */
describe('Búsqueda en selectores', () => {
  for (const type of [MultiSelectorComponent, SelectorComponent]) {
    it(`${type.name}: ignora tildes y mayúsculas, y pinta por tandas`, async () => {
      await TestBed.configureTestingModule({
        imports: [type],
        providers: [provideZonelessChangeDetection()],
      }).compileComponents();
      const fixture = TestBed.createComponent(
        type as typeof MultiSelectorComponent,
      ) as ComponentFixture<MultiSelectorComponent>;
      fixture.componentRef.setInput('options', options);
      const component = fixture.componentInstance;
      component.searchTerm.set('CAFE');
      expect(component.renderedOptions().map((o) => o.label)).toEqual(['Café molido']);
      component.searchTerm.set('');
      expect(component.renderedOptions().length).toBe(100);
      component.onListScroll({
        target: { scrollTop: 900, clientHeight: 100, scrollHeight: 1000 },
      } as unknown as Event);
      expect(component.renderedOptions().length).toBe(200);
      fixture.destroy();
    });
  }

  it('MultiSelector: muestra el nombre aunque el valor llegue como texto', () => {
    TestBed.configureTestingModule({
      imports: [MultiSelectorComponent],
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(MultiSelectorComponent);
    fixture.componentRef.setInput('options', options);
    expect(fixture.componentInstance.getOptionLabel('2')).toBe('Panela');
    fixture.destroy();
  });

  describe('MultiSelector con teclado (QUI-1480)', () => {
    let fixture: ComponentFixture<MultiSelectorComponent>;
    const host = () => fixture.nativeElement as HTMLElement;
    const search = () => host().querySelector<HTMLInputElement>('input[role="combobox"]')!;
    const press = async (key: string) => {
      search().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await fixture.whenStable();
    };

    beforeEach(async () => {
      await TestBed.configureTestingModule({
        imports: [MultiSelectorComponent],
        providers: [provideZonelessChangeDetection()],
      }).compileComponents();
      fixture = TestBed.createComponent(MultiSelectorComponent);
      fixture.componentRef.setInput('options', [
        ...options,
        { value: 'e1', label: 'Nuevo', detail: 'Postventa', chipLabel: 'Postventa · Nuevo' },
      ]);
      document.body.appendChild(host());
      await fixture.whenStable();
      host().querySelector('button')!.click();
      await fixture.whenStable();
    });

    afterEach(() => fixture.destroy());

    it('busca, elige varios con Enter y se cierra con Esc sin que el modal se entere', async () => {
      const component = fixture.componentInstance;
      expect(document.activeElement).toBe(search());
      component.onSearch('cafe');
      await press('Enter');
      component.onSearch('');
      await press('ArrowDown');
      await press('ArrowDown');
      await press('Enter');
      expect(component.selectedValues()).toEqual([1, 2]);
      expect(component.isOpen()).toBeTrue();

      const outside = jasmine.createSpy('escape del modal');
      document.addEventListener('keydown', outside);
      await press('Escape');
      document.removeEventListener('keydown', outside);
      expect(component.isOpen()).toBeFalse();
      expect(outside).not.toHaveBeenCalled();
    });

    it('baja con el teclado más allá de las opciones pintadas', async () => {
      for (let i = 0; i < 101; i += 1) await press('ArrowDown');
      expect(fixture.componentInstance.activeIndex()).toBe(100);
      expect(host().querySelector('[data-active="true"]')?.textContent).toContain('Producto 98');
    });

    it('busca también por el detalle y nombra el chip con él', async () => {
      const component = fixture.componentInstance;
      component.onSearch('POSTVENTA');
      await press('Enter');
      expect(component.selectedValues()).toEqual(['e1']);
      expect(component.getOptionLabel('e1')).toBe('Postventa · Nuevo');
    });

    it('al llegar al tope solo deja quitar', async () => {
      const component = fixture.componentInstance;
      fixture.componentRef.setInput('maxSelected', 1);
      component.toggleOption(options[0]);
      component.toggleOption(options[1]);
      expect(component.selectedValues()).toEqual([1]);
      component.toggleOption(options[0]);
      expect(component.selectedValues()).toEqual([]);
    });
  });
});
