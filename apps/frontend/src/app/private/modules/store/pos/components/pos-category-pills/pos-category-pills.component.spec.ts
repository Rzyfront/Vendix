import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  PosCategoryPill,
  PosCategoryPillsComponent,
} from './pos-category-pills.component';

@Component({
  standalone: true,
  imports: [PosCategoryPillsComponent],
  template: `
    <app-pos-category-pills
      [categories]="categories()"
      [selectedId]="selectedId()"
      [totalCount]="42"
      [loading]="loading()"
      (categorySelected)="picked.push($event)"
    />
  `,
})
class HostComponent {
  readonly categories = signal<PosCategoryPill[]>([
    { id: '', name: 'Todos' },
    { id: '7', name: 'Bebidas' },
    { id: '3', name: 'Snacks' },
  ]);
  readonly selectedId = signal('');
  readonly loading = signal(false);
  readonly picked: string[] = [];
}

// QUI-1315 · Como cajero en el POS (celular o computador), quiero una fila
// compacta con las categorías que más vende la tienda para filtrar rápido.
describe('PosCategoryPillsComponent (QUI-1315)', () => {
  async function setup() {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
    }).compileComponents();
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    const pills = () =>
      Array.from(root.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    return { fixture, host: fixture.componentInstance, root, pills };
  }

  it('muestra «Todos (N)» y luego las categorías en el orden recibido', async () => {
    const { pills } = await setup();
    expect(pills().map((p) => p.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Todos (42)',
      'Bebidas',
      'Snacks',
    ]);
  });

  it('tocar una categoría emite su id para el filtro category_id', async () => {
    const { pills, host } = await setup();
    pills()[2].click();
    expect(host.picked).toEqual(['3']);
  });

  it('tocar otra vez la categoría elegida la quita (vuelve a «Todos»), como en Productos', async () => {
    const { fixture, pills, host } = await setup();
    host.selectedId.set('7');
    fixture.detectChanges();
    expect(pills()[1].getAttribute('aria-selected')).toBe('true');
    pills()[1].click();
    expect(host.picked).toEqual(['']);
  });

  it('tocar «Todos» cuando ya está elegido no vuelve a filtrar', async () => {
    const { pills, host } = await setup();
    pills()[0].click();
    expect(host.picked).toEqual([]);
  });

  it('corta los nombres largos con «…» y muestra el nombre completo al pasar el cursor', async () => {
    const { fixture, host, pills } = await setup();
    const longName =
      'Repuestos y accesorios para motocicletas de alto cilindraje';
    host.categories.set([
      { id: '', name: 'Todos' },
      { id: '5', name: longName },
    ]);
    fixture.detectChanges();
    const pill = pills()[1];
    const name = pill.querySelector('[data-testid="pill-name"]') as HTMLElement;
    expect(pill.getAttribute('title')).toBe(longName);
    expect(name.className).toContain('truncate');
    expect(name.className).toContain('max-w-[12rem]');
    expect(name.getBoundingClientRect().width).toBeLessThanOrEqual(12 * 16 + 1);
    expect(pills()[0].getAttribute('title')).toBeNull();
  });

  it('es compacta: píldoras de poca altura en una sola fila desplazable', async () => {
    const { root, pills } = await setup();
    const row = root.querySelector('[role="tablist"]') as HTMLElement;
    expect(row.className).toContain('overflow-x-auto');
    expect(row.className).not.toContain('flex-wrap');
    for (const pill of pills()) {
      expect(pill.className).toContain('py-1');
      expect(pill.className).toContain('whitespace-nowrap');
    }
  });

  it('mientras cargan las categorías muestra marcadores sin romper «Todos»', async () => {
    const { fixture, host, root, pills } = await setup();
    host.categories.set([{ id: '', name: 'Todos' }]);
    host.loading.set(true);
    fixture.detectChanges();
    const row = root.querySelector('[role="tablist"]') as HTMLElement;
    expect(row.getAttribute('aria-busy')).toBe('true');
    expect(root.querySelectorAll('[data-testid="pill-skeleton"]').length).toBeGreaterThan(0);
    expect(pills().length).toBe(1);

    host.loading.set(false);
    host.categories.set([
      { id: '', name: 'Todos' },
      { id: '9', name: 'Panadería' },
    ]);
    fixture.detectChanges();
    expect(row.getAttribute('aria-busy')).toBe('false');
    expect(root.querySelectorAll('[data-testid="pill-skeleton"]').length).toBe(0);
    expect(pills().length).toBe(2);
  });
});
