import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CdkDrag, CdkDropList } from '@angular/cdk/drag-drop';

import { ModuleCardComponent, type ModuleCardMove } from './module-card.component';

@Component({
  imports: [CdkDrag, CdkDropList, ModuleCardComponent],
  template: `
    <div cdkDropList>
      @for (name of names(); track name) {
        <app-module-card
          cdkDrag
          draggable
          expandable
          icon="package"
          description="Lista y precios"
          pill="8 de 9"
          [label]="name"
          (moved)="move(name, $event)"
        >
          <input slot="control" type="checkbox" />
          <p class="content">Contenido</p>
        </app-module-card>
      }
    </div>
    <app-module-card class="plain" label="Panel Principal" variant="permissions" />
  `,
})
class HostComponent {
  readonly names = signal(['Órdenes', 'Productos']);
  readonly moves: ModuleCardMove[] = [];

  move(name: string, move: ModuleCardMove): void {
    this.moves.push(move);
    this.names.update((names) => [name, ...names.filter((other) => other !== name)]);
  }
}

describe('ModuleCardComponent (QUI-1392)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let root: HTMLElement;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(HostComponent);
    await fixture.whenStable();
    root = fixture.nativeElement;
    document.body.appendChild(root);
  });

  afterEach(() => root.remove());

  it('abre y cierra desde el nombre; el control no la abre', async () => {
    const main = root.querySelector<HTMLButtonElement>('button.main')!;
    root.querySelector<HTMLInputElement>('input')!.click();
    await fixture.whenStable();
    expect(main.getAttribute('aria-expanded')).toBe('false');
    expect(root.querySelector('.content')).toBeNull();

    main.click();
    await fixture.whenStable();
    expect(main.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('.content')).not.toBeNull();
  });

  it('el agarre mueve con el teclado y conserva el foco', async () => {
    const grip = root.querySelectorAll<HTMLButtonElement>('.grip')[1];
    grip.focus();
    grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.moves).toEqual(['up']);
    expect(root.querySelector('.name')?.textContent).toBe('Productos');
    expect(document.activeElement).toBe(grip);

    grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(fixture.componentInstance.moves.length).toBe(1);
  });

  it('sin opciones es una tarjeta fija: sin agarre, sin botón y con el color de permisos', () => {
    const plain = root.querySelector('.plain')!;
    expect(plain.querySelector('button')).toBeNull();
    expect(plain.classList).toContain('is-permissions');
  });
});
