import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SegmentRowActionComponent } from './segment-row-action.component';

describe('SegmentRowActionComponent (QUI-1289)', () => {
  let fixture: ComponentFixture<SegmentRowActionComponent>;
  let pressed: number;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SegmentRowActionComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(SegmentRowActionComponent);
    fixture.componentRef.setInput('icon', 'pencil');
    fixture.componentRef.setInput('label', 'Editar VIP');
    fixture.componentRef.setInput('hint', 'Editar el nombre y las reglas');
    pressed = 0;
    fixture.componentInstance.pressed.subscribe(() => pressed++);
    fixture.detectChanges();
  });

  const button = () => (fixture.nativeElement as HTMLElement).querySelector('button')!;

  it('is an icon-only button whose accessible name is the label', () => {
    expect(button().textContent?.trim()).toBe('Editar VIP');
    expect(button().querySelector('.sr-only')?.textContent?.trim()).toBe('Editar VIP');
    expect(button().className).toContain('!w-11');
    expect(button().className).toContain('md:!w-9');
  });

  it('runs the action on a click', () => {
    button().click();
    expect(pressed).toBe(1);
  });

  it('shows the tooltip on a long press without running the action', () => {
    jasmine.clock().install();
    try {
      const component = fixture.componentInstance;
      component.onPointerDown({ pointerType: 'touch' } as PointerEvent);
      jasmine.clock().tick(600);
      component.onPointerEnd();
      component.onClick();
      expect(pressed).toBe(0);
      fixture.detectChanges();
      const tooltip = document.body.querySelector('[role="tooltip"].visible');
      expect(tooltip?.textContent).toContain('Editar el nombre y las reglas');
      jasmine.clock().tick(1600);
      component.onClick();
      expect(pressed).toBe(1);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('a short tap still runs the action', () => {
    jasmine.clock().install();
    try {
      const component = fixture.componentInstance;
      component.onPointerDown({ pointerType: 'touch' } as PointerEvent);
      jasmine.clock().tick(100);
      component.onPointerEnd();
      component.onClick();
      expect(pressed).toBe(1);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('a long press without its click does not swallow the next mouse click', () => {
    jasmine.clock().install();
    try {
      const component = fixture.componentInstance;
      component.onPointerDown({ pointerType: 'touch' } as PointerEvent);
      jasmine.clock().tick(600);
      component.onPointerEnd(); // the browser never fires the click (pointercancel / context menu)
      component.onPointerDown({ pointerType: 'mouse' } as PointerEvent);
      component.onClick();
      expect(pressed).toBe(1);
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
