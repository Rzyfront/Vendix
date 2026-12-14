import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { WorkflowWhatsappTriggerDef } from '../../../../../../shared/workflows/contract';
import { CrmSegmentsService } from '../../../customers/crm/shared/crm-segments.service';
import { CrmService } from '../../../customers/crm/shared/crm.service';
import { TriggerWhatsappConfigComponent } from './trigger-whatsapp-config.component';

describe('TriggerWhatsappConfigComponent', () => {
  let fixture: ComponentFixture<TriggerWhatsappConfigComponent>;
  let component: TriggerWhatsappConfigComponent;
  let emitted: (WorkflowWhatsappTriggerDef | undefined)[];

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [TriggerWhatsappConfigComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        {
          provide: CrmService,
          useValue: { tags: () => of([{ id: 1, name: 'VIP', group_name: null }]) },
        },
        { provide: CrmSegmentsService, useValue: { segments: () => of([{ id: 2, name: 'Frecuentes' }]) } },
      ],
    });
    fixture = TestBed.createComponent(TriggerWhatsappConfigComponent);
    component = fixture.componentInstance;
    emitted = [];
    component.valueChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
  });

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('shows the two sections in Spanish', () => {
    expect(text()).toContain('Chats en los que actúa');
    expect(text()).toContain('Solo chats sin asignar');
    expect(text()).toContain('Cuándo calla la IA');
  });

  it('«Solo chats sin asignar» emits only_unassigned', () => {
    component.set({ only_unassigned: true });
    expect(emitted).toEqual([{ only_unassigned: true }]);
  });

  it('turning «Solo chats sin asignar» off removes the whole block', () => {
    fixture.componentRef.setInput('value', { only_unassigned: true });
    fixture.detectChanges();
    component.set({ only_unassigned: false });
    expect(emitted).toEqual([undefined]);
  });

  it('«Calla hasta que una persona la retome» and «No calla» emit the silence mode', () => {
    component.setMode('until_resumed');
    component.setMode('off');
    expect(emitted).toEqual([
      { silence: { after_human_reply: 'until_resumed' } },
      { silence: { after_human_reply: 'off' } },
    ]);
  });

  it('«Calla N minutos» asks for the minutes and emits them', () => {
    expect(component.mode()).toBe('minutes');
    expect(component.minutes()).toBe(120);
    component.setMinutes('45');
    expect(emitted).toEqual([{ silence: { after_human_reply: 'minutes', after_human_minutes: 45 } }]);
  });

  it('the debounce is clamped to the contract limit and 0 is dropped', () => {
    component.setDebounce('999');
    component.setDebounce('0');
    expect(emitted).toEqual([{ debounce_seconds: 120 }, undefined]);
  });

  describe('r2 H12 · emptying «Minutos de silencio»', () => {
    const minutesInput = (): HTMLInputElement => {
      const field = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('app-input'),
      ).find((el) => el.textContent?.includes('Minutos de silencio'))!;
      return field.querySelector('input')!;
    };

    it('does not save 1 while the field is empty and restores the saved value on blur', async () => {
      fixture.componentRef.setInput('value', {
        silence: { after_human_reply: 'minutes', after_human_minutes: 45 },
      });
      fixture.detectChanges();
      await fixture.whenStable();
      const input = minutesInput();
      input.value = '';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      expect(emitted).toEqual([]);
      input.dispatchEvent(new Event('blur'));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(emitted).toEqual([]);
      expect(minutesInput().value).toBe('45');
    });

    it('setMinutes ignores an empty or blank value', () => {
      component.setMinutes('');
      component.setMinutes('  ');
      component.setMinutes(null);
      expect(emitted).toEqual([]);
    });
  });

  describe('r2 H13 · Soft UI of chips and days', () => {
    const host = () => fixture.nativeElement as HTMLElement;

    it('keyword chips use theme tokens and the remove button has a 24px hit area with visible focus', async () => {
      fixture.componentRef.setInput('value', { keywords: ['precio'] });
      fixture.detectChanges();
      await fixture.whenStable();
      const chip = host().querySelector('[data-testid="keyword-chip"]') as HTMLElement;
      expect(chip.className).toContain('bg-primary/10');
      expect(chip.className).toContain('text-primary-on-tint');
      expect(chip.className).not.toContain('primary-50');
      const remove = chip.querySelector('button') as HTMLButtonElement;
      expect(remove.getAttribute('aria-label')).toBe('Quitar precio');
      expect(remove.className).toContain('h-6');
      expect(remove.className).toContain('w-6');
      expect(remove.className).toContain('focus-visible:ring-2');
    });

    it('day toggles expose aria-pressed and a check icon on the selected days, never a solid primary', async () => {
      fixture.componentRef.setInput('value', {
        hours: { mode: 'inside', days: [1], from: '08:00', to: '18:00' },
      });
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const days = Array.from(
        host().querySelectorAll('[aria-label="Días del horario"] button'),
      ) as HTMLButtonElement[];
      expect(days.length).toBe(7);
      const monday = days.find((b) => b.textContent?.includes('Lun'))!;
      const tuesday = days.find((b) => b.textContent?.includes('Mar'))!;
      expect(monday.getAttribute('aria-pressed')).toBe('true');
      expect(tuesday.getAttribute('aria-pressed')).toBe('false');
      expect(monday.querySelector('[data-testid="day-check"]')).not.toBeNull();
      expect(tuesday.querySelector('[data-testid="day-check"]')).toBeNull();
      expect(monday.className).not.toContain('bg-[var(--color-primary)]');
      tuesday.click();
      expect(emitted.length).toBe(1);
      expect(emitted[0]?.hours?.days).toContain(2);
    });
  });
});
