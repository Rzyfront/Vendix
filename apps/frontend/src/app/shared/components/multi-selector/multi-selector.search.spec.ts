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
});
