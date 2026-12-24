import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CARD_HOLD_MS, CardPressDirective } from './card-press.directive';

@Component({
  standalone: true,
  imports: [CardPressDirective],
  template: `
    <div class="page">
      <article appCrmCardPress [cardPressDisabled]="disabled()" (click)="clicks.set(clicks() + 1)">
        <button type="button" class="title" (click)="titleClicks.set(titleClicks() + 1)">Cotización X</button>
      </article>
    </div>
  `,
})
class HostComponent {
  readonly disabled = signal(false);
  readonly clicks = signal(0);
  readonly titleClicks = signal(0);
}

describe('CardPressDirective', () => {
  let fixture: ComponentFixture<HostComponent>;
  const card = () => fixture.nativeElement.querySelector('article') as HTMLElement;
  const title = () => fixture.nativeElement.querySelector('.title') as HTMLElement;
  const pointer = (type: string, target: Element, init: PointerEventInit = {}) =>
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerType: 'touch', clientX: 10, clientY: 10, ...init }),
    );
  /** Pointer events after `pointerdown` are followed at the document, like a real press that leaves the card. */
  const release = (init: PointerEventInit = {}) => pointer('pointerup', document.body, init);
  const armed = () => {
    fixture.detectChanges();
    return card().classList.contains('is-armed');
  };
  const touch = (type: string, target: Element) => {
    const point = new Touch({ identifier: 1, target, clientX: 10, clientY: 40 });
    const event = new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches: type === 'touchend' ? [] : [point],
      targetTouches: type === 'touchend' ? [] : [point],
      changedTouches: [point],
    });
    target.dispatchEvent(event);
  };

  beforeEach(async () => {
    jasmine.clock().install();
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
    fixture.nativeElement.remove();
    jasmine.clock().uninstall();
  });

  it('holds for 350 ms, the same delay CDK waits before picking the card up', () => {
    expect(CARD_HOLD_MS).toBe(350);
  });

  it('lifts the card once the press is held still for the hold time', () => {
    pointer('pointerdown', title());
    jasmine.clock().tick(CARD_HOLD_MS - 1);
    expect(armed()).toBeFalse();
    jasmine.clock().tick(1);
    expect(armed()).toBeTrue();
    release();
    expect(armed()).toBeFalse();
  });

  it('a short tap or click opens: the click goes through to the card and its title', () => {
    pointer('pointerdown', title(), { pointerType: 'mouse', button: 0 });
    jasmine.clock().tick(120);
    release({ pointerType: 'mouse' });
    title().click();
    expect(fixture.componentInstance.titleClicks()).toBe(1);
    expect(fixture.componentInstance.clicks()).toBe(1);
  });

  it('the click that ends a long press opens nothing', () => {
    pointer('pointerdown', title());
    jasmine.clock().tick(CARD_HOLD_MS);
    release();
    title().click();
    expect(fixture.componentInstance.titleClicks()).toBe(0);
    expect(fixture.componentInstance.clicks()).toBe(0);
  });

  it('moving before the hold is a swipe: nothing lifts and its trailing click opens nothing', () => {
    pointer('pointerdown', card(), { pointerType: 'mouse', button: 0 });
    pointer('pointermove', document.body, { pointerType: 'mouse', clientX: 13, clientY: 12 });
    jasmine.clock().tick(CARD_HOLD_MS * 2);
    expect(armed()).toBeFalse();
    release({ pointerType: 'mouse' });
    card().click();
    expect(fixture.componentInstance.clicks()).toBe(0);
  });

  it('a jitter under the slop still lifts the card', () => {
    pointer('pointerdown', card());
    pointer('pointermove', document.body, { clientX: 12, clientY: 11 });
    jasmine.clock().tick(CARD_HOLD_MS);
    expect(armed()).toBeTrue();
  });

  it('does not keep swallowing clicks long after the press (keyboard Enter on the title still opens)', () => {
    pointer('pointerdown', card());
    jasmine.clock().tick(CARD_HOLD_MS);
    release();
    jasmine.clock().tick(1000);
    title().click();
    expect(fixture.componentInstance.titleClicks()).toBe(1);
  });

  it('keeps the touch moves of a held card from the page pull-to-refresh, not those of a swipe', () => {
    const page = fixture.nativeElement.querySelector('.page') as HTMLElement;
    const reached: string[] = [];
    page.addEventListener('touchmove', (event) => reached.push(event.type));
    page.addEventListener('touchend', (event) => reached.push(event.type));
    pointer('pointerdown', card());
    touch('touchmove', card());
    expect(reached).toEqual(['touchmove']);
    jasmine.clock().tick(CARD_HOLD_MS);
    touch('touchmove', card());
    release();
    touch('touchend', card());
    expect(reached).toEqual(['touchmove']);
  });

  it('holds back the touch long-press menu while the card is lifted, not a right click', () => {
    const menu = () => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      card().dispatchEvent(event);
      return event.defaultPrevented;
    };
    pointer('pointerdown', card());
    jasmine.clock().tick(CARD_HOLD_MS);
    expect(menu()).toBeTrue();
    release();
    pointer('pointerdown', card(), { pointerType: 'mouse', button: 2 });
    expect(menu()).toBeFalse();
    jasmine.clock().tick(CARD_HOLD_MS);
    expect(armed()).toBeFalse();
  });

  it('does nothing when the card cannot move', () => {
    fixture.componentInstance.disabled.set(true);
    fixture.detectChanges();
    pointer('pointerdown', title());
    jasmine.clock().tick(CARD_HOLD_MS);
    expect(armed()).toBeFalse();
    release();
    title().click();
    expect(fixture.componentInstance.titleClicks()).toBe(1);
  });
});
