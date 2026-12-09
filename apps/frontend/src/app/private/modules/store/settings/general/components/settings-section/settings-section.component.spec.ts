import { ChangeDetectionStrategy, Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { SettingsSectionComponent } from './settings-section.component';

@Component({
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SettingsSectionComponent],
  template: `
    <app-settings-section anchorId="plegable" icon="bell" title="Preferencias generales" [collapsible]="true" [expanded]="false">
      <p class="contenido">Cuerpo</p>
    </app-settings-section>
    <app-settings-section anchorId="fija" icon="bell" title="Fija">
      <p class="contenido">Siempre visible</p>
    </app-settings-section>
  `,
})
class HostComponent {}

describe('SettingsSectionComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
  });

  afterEach(() => TestBed.resetTestingModule());

  it('folded by default, the header unfolds it; the body stays mounted while folded', async () => {
    const fixture = TestBed.createComponent(HostComponent);
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    const body = root.querySelector('#plegable-body') as HTMLElement;
    const toggle = root.querySelector('#plegable button.section-header') as HTMLButtonElement;

    expect(body.hidden).toBeTrue();
    expect(body.querySelector('.contenido')).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe('plegable-body');
    // Valid HTML: the heading holds the button, never a heading or a paragraph inside it.
    expect(toggle.parentElement?.tagName).toBe('H2');
    expect(toggle.querySelector('h1, h2, h3, h4, h5, h6, p, div')).toBeNull();

    toggle.click();
    await fixture.whenStable();
    expect(body.hidden).toBeFalse();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('a section that is not collapsible keeps its header as before and is always open', async () => {
    const fixture = TestBed.createComponent(HostComponent);
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('#fija button')).toBeNull();
    expect((root.querySelector('#fija-body') as HTMLElement).hidden).toBeFalse();
  });
});
