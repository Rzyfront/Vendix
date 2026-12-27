import { Component, provideZonelessChangeDetection, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';

import { OptionsDropdownComponent } from '../options-dropdown/options-dropdown.component';
import { ListSearchBarComponent } from './list-search-bar.component';

@Component({
  standalone: true,
  imports: [ListSearchBarComponent],
  template: `
    <app-list-search-bar
      [label]="label()"
      [title]="title()"
      placeholder="Buscar receta..."
      [searchLabel]="searchLabel()"
      [total]="total()"
      [itemsName]="itemsName()"
      [searchValue]="term()"
      [showOptions]="showOptions()"
      [debounceTime]="0"
      (termChange)="typed.push($event)"
      (searchChange)="searched.push($event)"
      (searchClear)="cleared = cleared + 1"
    >
      <button type="button" class="middle">Filtro</button>
      <ng-container ngProjectAs="[barStart]"><button type="button" class="start">Volver</button></ng-container>
      <ng-container ngProjectAs="[barEnd]"><button type="button" class="end">Crear</button></ng-container>
      <ng-container ngProjectAs="[barBelow]"><p class="below">Ayuda</p></ng-container>
    </app-list-search-bar>
  `,
})
class HostComponent {
  readonly label = signal('Recetas');
  readonly title = signal('');
  readonly searchLabel = signal('');
  readonly total = signal<number | null>(null);
  readonly itemsName = signal('');
  readonly term = signal('');
  readonly showOptions = signal(true);
  readonly bar = viewChild.required(ListSearchBarComponent);
  readonly typed: string[] = [];
  readonly searched: string[] = [];
  cleared = 0;
}

describe('ListSearchBarComponent (QUI-1352)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;

  const root = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const box = (): HTMLInputElement => root().querySelector('app-inputsearch input')!;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('names the list for screen readers without repeating its title on screen', () => {
    const bar = root().querySelector('app-list-search-bar')!;
    expect(root().querySelector('h2')).toBeNull();
    expect(bar.getAttribute('role')).toBe('search');
    expect(bar.getAttribute('aria-label')).toBe('Recetas');
    expect(box().getAttribute('aria-label')).toBe('Recetas: Buscar receta...');
  });

  it('keeps the visible title where a page has several lists', async () => {
    host.label.set('');
    host.title.set('Cajas (2)');
    await fixture.whenStable();
    expect(root().querySelector('h2')?.textContent?.trim()).toBe('Cajas (2)');
    expect(box().getAttribute('aria-label')).toBe('Cajas (2): Buscar receta...');
  });

  it('puts the amount in the box text only when the page asks for it', async () => {
    host.total.set(12);
    await fixture.whenStable();
    expect(box().placeholder).toBe('Buscar receta...');

    host.itemsName.set('recetas');
    await fixture.whenStable();
    expect(box().placeholder).toBe('Buscar en 12 recetas…');
    expect(box().getAttribute('aria-label')).toBe('Recetas: Buscar receta...');

    host.total.set(1);
    await fixture.whenStable();
    expect(box().placeholder).toBe('Buscar receta...');
  });

  it('uses the page accessible name when given', async () => {
    host.searchLabel.set('Buscar recetas por nombre');
    await fixture.whenStable();
    expect(box().getAttribute('aria-label')).toBe('Buscar recetas por nombre');
  });

  it('emits the term at once, after the debounce, and when it is emptied', async () => {
    box().value = 'pan';
    box().dispatchEvent(new Event('input'));
    expect(host.typed).toEqual(['pan']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.searched).toEqual(['pan']);

    await fixture.whenStable();
    (root().querySelector('[aria-label="Limpiar búsqueda"]') as HTMLButtonElement).click();
    expect(host.cleared).toBe(1);
    expect(host.typed).toEqual(['pan', '']);
  });

  it('shows a term that changes outside the box', async () => {
    host.bar().setSearch('sopa');
    await fixture.whenStable();
    expect(box().value).toBe('sopa');
    host.bar().clearSearch();
    await fixture.whenStable();
    expect(box().value).toBe('');
  });

  it('orders the page content around the box and hides unused options', async () => {
    const order = Array.from(
      root().querySelectorAll('.start, app-inputsearch, .middle, app-options-dropdown, .end, .below'),
    ).map((el) => (el.tagName.startsWith('APP-') ? el.tagName.toLowerCase() : el.className));
    expect(order).toEqual([
      'start', 'app-inputsearch', 'middle', 'app-options-dropdown', 'end', 'below',
    ]);

    host.showOptions.set(false);
    await fixture.whenStable();
    expect(fixture.debugElement.query(By.directive(OptionsDropdownComponent))).toBeNull();
  });

  it('todas las listas usan el panel de filtros que se acomoda', () => {
    const options = fixture.debugElement.query(By.directive(OptionsDropdownComponent));
    expect((options.componentInstance as OptionsDropdownComponent).adaptive()).toBeTrue();
  });
});
