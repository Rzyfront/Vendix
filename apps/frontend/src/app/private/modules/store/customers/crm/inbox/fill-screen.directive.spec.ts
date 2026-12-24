import { Component, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { FillScreenDirective, coveredByKeyboard } from './fill-screen.directive';

describe('coveredByKeyboard (QUI-1338)', () => {
  it('is null while the keyboard is closed, also with a browser bar or pinch zoom', () => {
    expect(coveredByKeyboard(844, null)).toBeNull();
    expect(coveredByKeyboard(844, { height: 844, offsetTop: 0, scale: 1 })).toBeNull();
    expect(coveredByKeyboard(844, { height: 780, offsetTop: 0, scale: 1 })).toBeNull();
    expect(coveredByKeyboard(844, { height: 422, offsetTop: 0, scale: 2 })).toBeNull();
  });

  it('is what the keyboard hides, less what iOS already slid', () => {
    expect(coveredByKeyboard(844, { height: 508, offsetTop: 0, scale: 1 })).toBe(336);
    expect(coveredByKeyboard(844, { height: 508, offsetTop: 300, scale: 1 })).toBe(36);
    expect(coveredByKeyboard(844, { height: 508, offsetTop: 336, scale: 1 })).toBe(0);
  });
});

/** A 700 px layout with a 60 px banner over the page. */
@Component({
  standalone: true,
  imports: [FillScreenDirective],
  template: `
    <div style="position: fixed; top: 0; left: 0; width: 380px; height: 700px; display: flex; flex-direction: column">
      <div id="banner" style="flex: none; height: 60px"></div>
      <main style="flex: 1; min-height: 0; overflow-y: auto">
        <section appCrmFillScreen style="display: flex; flex-direction: column; overflow: hidden">
          <div style="flex: 1; min-height: 0"></div>
          <textarea style="flex: none; height: 50px"></textarea>
        </section>
      </main>
    </div>
  `,
})
class HostComponent {}

describe('FillScreenDirective (QUI-1338)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let root: HTMLElement;
  let viewport: EventTarget & { height: number; offsetTop: number; scale: number };

  beforeEach(async () => {
    viewport = Object.assign(new EventTarget(), { height: 700, offsetTop: 0, scale: 1 });
    spyOn(
      FillScreenDirective.prototype as unknown as { readViewport(): unknown },
      'readViewport',
    ).and.returnValue(viewport);
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(HostComponent);
    root = fixture.nativeElement as HTMLElement;
    document.body.appendChild(root);
    fixture.detectChanges();
    await fixture.whenStable();
  });
  afterEach(() => root.remove());

  const section = () => root.querySelector('section') as HTMLElement;
  const field = () => root.querySelector('textarea') as HTMLTextAreaElement;
  const main = () => root.querySelector('main') as HTMLElement;
  const bottom = (element: HTMLElement) => Math.round(element.getBoundingClientRect().bottom);
  const open = () =>
    fixture.debugElement
      .query(By.directive(FillScreenDirective))
      .injector.get(FillScreenDirective)
      .keyboardOpen();

  function keyboard(height: number, offsetTop = 0): void {
    Object.assign(viewport, { height, offsetTop });
    viewport.dispatchEvent(new Event('resize'));
  }

  it('reaches the bottom of the screen and the page does not scroll', () => {
    expect(bottom(section())).toBe(700);
    expect(main().scrollHeight).toBe(main().clientHeight);
    expect(open()).toBeFalse();
  });

  it('follows a banner that shows up later', async () => {
    (root.querySelector('#banner') as HTMLElement).style.height = '120px';
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(section().offsetHeight).toBe(580);
    expect(bottom(section())).toBe(700);
  });

  it('with the keyboard open the reply box sits right above it, and it comes back after', () => {
    field().focus();
    keyboard(420);
    expect(open()).toBeTrue();
    expect(bottom(field())).toBe(420);
    // iOS slides the screen: still right above.
    keyboard(420, 100);
    expect(bottom(field())).toBe(520);
    keyboard(700);
    expect(open()).toBeFalse();
    expect(bottom(section())).toBe(700);
  });

  it('on a very short screen the page scrolls the reply box above the keyboard', () => {
    field().focus();
    keyboard(250);
    expect(section().offsetHeight).toBe(320);
    expect(bottom(field())).toBeLessThanOrEqual(250);
  });
});
