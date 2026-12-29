import { provideZonelessChangeDetection, signal, Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { LearningSlideInput } from '../../../../../shared/learning-routes/learning-routes.contract';
import { EMPTY_MEDIA, newTextSlide, type RouteMedia } from '../state/learning-route-doc';
import type { BlockChange } from './learning-slide-block.component';
import { LearningSlideCanvasComponent } from './learning-slide-canvas.component';

@Component({
  standalone: true,
  imports: [LearningSlideCanvasComponent],
  template: `
    <app-learning-slide-canvas
      [mode]="mode()"
      [slide]="slide()"
      [media]="media()"
      (blockChanged)="changes.push($event)"
      (blockMoved)="moves.push($event)"
      (blockSelected)="selected = $event"
      (next)="next = next + 1"
    />
  `,
})
class HostComponent {
  readonly mode = signal<'edit' | 'play' | 'thumb'>('edit');
  readonly slide = signal<LearningSlideInput>(
    newTextSlide({
      content: {
        version: 1,
        theme: 'brand_dark',
        blocks: [
          { id: 'e', type: 'eyebrow', text: 'Ruta' },
          { id: 't', type: 'title', text: 'Hola' },
          { id: 'l', type: 'list', items: ['uno', ''] },
          { id: 'b', type: 'button', label: 'Seguir', action: 'next' },
        ],
      },
    }),
  );
  readonly media = signal<RouteMedia>(EMPTY_MEDIA);
  readonly changes: BlockChange[] = [];
  readonly moves: { from: number; to: number }[] = [];
  selected: string | null = null;
  next = 0;
}

describe('LearningSlideCanvasComponent (QUI-1503)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    await fixture.whenStable();
  });

  const query = <T extends HTMLElement>(selector: string) =>
    (fixture.nativeElement as HTMLElement).querySelector<T>(selector)!;

  it('escribe sobre el lienzo y guarda el texto como está, sin mayúsculas del estilo', () => {
    const eyebrow = query('.ls-eyebrow');
    expect(eyebrow.getAttribute('contenteditable')).not.toBeNull();
    eyebrow.textContent = 'Ruta para meseros';
    eyebrow.dispatchEvent(new Event('input'));
    expect(host.changes).toEqual([
      { block: { id: 'e', type: 'eyebrow', text: 'Ruta para meseros' }, field: 'text' },
    ]);
  });

  it('lo escrito como HTML se queda como texto', async () => {
    host.slide.update((slide) => ({
      ...slide,
      content: { ...slide.content, blocks: [{ id: 't', type: 'title', text: '<img src=x>' }] },
    }));
    await fixture.whenStable();
    expect(query('.ls-title').textContent).toBe('<img src=x>');
    expect(query('.ls-title img')).toBeNull();
  });

  it('no reescribe el campo cuando vuelve el mismo texto: el cursor no salta', async () => {
    const title = query('.ls-title');
    const node = title.firstChild;
    host.slide.update((slide) => ({ ...slide, title: 'Otro nombre' }));
    await fixture.whenStable();
    expect(query('.ls-title').firstChild).toBe(node);
  });

  it('borrar en un punto vacío lo quita y Enter agrega otro', () => {
    const entries = fixture.nativeElement.querySelectorAll('.ls-entry') as NodeListOf<HTMLElement>;
    entries[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace' }));
    entries[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(host.changes.map((change) => change.block.type === 'list' && change.block.items)).toEqual([
      ['uno'],
      ['uno', '', ''],
    ]);
  });

  it('mueve un bloque con el teclado', () => {
    const handles = fixture.nativeElement.querySelectorAll('.ls-handle') as NodeListOf<HTMLElement>;
    handles[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(host.moves).toEqual([{ from: 1, to: 2 }]);
  });

  it('quien edita ve el espacio de la imagen; quien mira, solo el texto', async () => {
    expect(query('.ls-media')).not.toBeNull();
    host.mode.set('play');
    await fixture.whenStable();
    expect(query('.ls-media')).toBeNull();
    expect(query('[contenteditable]')).toBeNull();
    query<HTMLButtonElement>('button.ls-button').click();
    expect(host.next).toBe(1);
  });

  it('el efecto de entrada corre en la vista previa, no al editar', async () => {
    expect(query('.ls-slide').getAttribute('data-effect')).toBeNull();
    host.mode.set('play');
    await fixture.whenStable();
    expect(query('.ls-slide').getAttribute('data-effect')).toBe('fade');
  });
});
