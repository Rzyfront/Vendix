import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CustomerProfileSideGroupComponent } from './profile-side-group.component';

@Component({
  standalone: true,
  imports: [CustomerProfileSideGroupComponent],
  template: `
    <app-customer-profile-side-group title="Contacto" icon="user" [(expanded)]="open">
      <button slot="actions" type="button" id="action">Editar</button>
      <p id="body">Contenido</p>
    </app-customer-profile-side-group>
  `,
})
class HostComponent {
  readonly open = signal(true);
}

describe('CustomerProfileSideGroupComponent', () => {
  let fixture: ComponentFixture<HostComponent>;
  let el: HTMLElement;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    el = fixture.nativeElement;
    fixture.detectChanges();
    await fixture.whenStable();
  });

  const header = () => el.querySelector('button[aria-expanded]') as HTMLButtonElement;
  const body = () => el.querySelector('#body')!.parentElement as HTMLElement;

  it('starts expanded and links the header to its body', () => {
    expect(header().getAttribute('aria-expanded')).toBe('true');
    expect(header().getAttribute('aria-controls')).toBe(body().id);
    expect(body().classList.contains('hidden')).toBeFalse();
  });

  it('collapses and expands when the header is clicked', async () => {
    header().click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.open()).toBeFalse();
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(body().classList.contains('hidden')).toBeTrue();

    header().click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.open()).toBeTrue();
  });

  it('projects the actions next to the title', () => {
    expect(el.querySelector('#action')).not.toBeNull();
    expect(header().contains(el.querySelector('#action'))).toBeFalse();
  });

  it('is a borderless section with a top hairline, not a card', () => {
    const section = el.querySelector('section')!;
    expect(section.classList).toContain('border-t');
    expect(section.classList).toContain('border-border');
    expect(section.classList).not.toContain('rounded-xl');
    expect(section.classList).not.toContain('bg-surface');
    expect(body().classList).not.toContain('border-t');
  });
});
