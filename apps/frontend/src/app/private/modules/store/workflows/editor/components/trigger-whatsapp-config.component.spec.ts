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
});
