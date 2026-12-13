import { ChangeDetectionStrategy, Component, provideZonelessChangeDetection, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';

import { NotificationFlowFinderBarComponent } from './notification-flow-finder-bar.component';
import { FlowCriteria } from './notification-flow-finder';

@Component({
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NotificationFlowFinderBarComponent],
  template: `<app-notification-flow-finder-bar [(criteria)]="criteria" audience="admin" />`,
})
class HostComponent {
  readonly criteria = signal<FlowCriteria>({});
  readonly bar = viewChild.required(NotificationFlowFinderBarComponent);
}

const DEBOUNCE_WAIT_MS = 250;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('NotificationFlowFinderBarComponent', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    await fixture.whenStable();
  });

  afterEach(() => TestBed.resetTestingModule());

  function searchInput(): HTMLInputElement {
    return fixture.debugElement.query(By.css('app-inputsearch input')).nativeElement as HTMLInputElement;
  }

  async function type(text: string): Promise<void> {
    const input = searchInput();
    input.value = text;
    input.dispatchEvent(new Event('input'));
    await wait(DEBOUNCE_WAIT_MS);
    await fixture.whenStable();
  }

  it('filters again after «Limpiar» when the same search is typed', async () => {
    await type('cancel');
    expect(host.criteria().search).toBe('cancel');

    host.bar().clear();
    await wait(DEBOUNCE_WAIT_MS);
    await fixture.whenStable();
    expect(host.criteria().search ?? '').toBe('');
    expect(searchInput().value).toBe('');

    await type('cancel');
    expect(host.criteria().search).toBe('cancel');
  });

  it('the visible text «Mostrar también módulos no activos» also switches it', async () => {
    const text = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('span')).find(
      (el) => el.textContent?.trim() === 'Mostrar también módulos no activos',
    ) as HTMLElement;
    expect(host.bar().showInactive()).toBeFalse();
    text.click();
    await fixture.whenStable();
    expect(host.bar().showInactive()).toBeTrue();
  });
});
