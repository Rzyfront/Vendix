import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { RowClickDirective } from './row-click.directive';

@Component({
  standalone: true,
  imports: [RowClickDirective],
  template: `
    <table>
      <tbody>
        <tr [appRowClickable]="clickable()" (appRowClick)="opened = opened + 1">
          <td><span data-t="text">Ana</span></td>
          <td><input type="checkbox" data-t="checkbox" /></td>
          <td><label data-t="label">Activo</label></td>
          <td><a data-t="link"><span data-t="link-text">Orden</span></a></td>
          <td><button type="button" data-t="button"><span data-t="icon">⋯</span></button></td>
          <td><div role="switch" aria-checked="false" data-t="switch"></div></td>
        </tr>
      </tbody>
    </table>
  `,
})
class HostComponent {
  readonly clickable = signal(true);
  opened = 0;
}

describe('RowClickDirective · QUI-1556', () => {
  let fixture: ComponentFixture<HostComponent>;
  let row: HTMLTableRowElement;
  const at = (name: string) =>
    fixture.nativeElement.querySelector(`[data-t="${name}"]`) as HTMLElement;
  const click = (el: HTMLElement) =>
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  const press = (el: HTMLElement, key: string) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event;
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    row = fixture.nativeElement.querySelector('tr');
  });

  afterEach(() => window.getSelection()?.removeAllRanges());

  it('abre con un clic en cualquier parte de la fila', () => {
    click(at('text'));
    click(row.cells[0]);
    expect(fixture.componentInstance.opened).toBe(2);
  });

  for (const control of ['checkbox', 'label', 'link', 'link-text', 'button', 'icon', 'switch']) {
    it(`no abre al usar un control de la fila: ${control}`, () => {
      click(at(control));
      expect(fixture.componentInstance.opened).toBe(0);
    });
  }

  it('recibe foco, y Enter y Espacio abren sin desplazar la página', () => {
    expect(row.tabIndex).toBe(0);
    expect(row.getAttribute('role')).toBeNull();
    expect(press(row, 'Enter').defaultPrevented).toBeTrue();
    expect(press(row, ' ').defaultPrevented).toBeTrue();
    expect(fixture.componentInstance.opened).toBe(2);
  });

  it('el teclado dentro de un control es del control', () => {
    press(at('checkbox'), ' ');
    press(at('button'), 'Enter');
    expect(fixture.componentInstance.opened).toBe(0);
  });

  it('seleccionar texto para copiarlo no abre', () => {
    window.getSelection()!.selectAllChildren(at('text'));
    click(at('text'));
    expect(fixture.componentInstance.opened).toBe(0);
  });

  it('una fila sin detalle no recibe foco ni cursor de enlace', () => {
    fixture.componentInstance.clickable.set(false);
    fixture.detectChanges();
    expect(row.hasAttribute('tabindex')).toBeFalse();
    expect(row.classList).not.toContain('cursor-pointer');
    press(row, 'Enter');
    expect(fixture.componentInstance.opened).toBe(0);
  });
});
