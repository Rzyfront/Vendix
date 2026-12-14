import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { CrmService } from '../shared/crm.service';
import { CrmTag } from '../shared/crm.interface';
import { OpportunityTagsModalComponent } from './opportunity-tags-modal.component';

const tag = (id: number): CrmTag => ({ id, name: `Tag ${id}`, color: null, group_name: null, description: null });

describe('OpportunityTagsModalComponent', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let fixture: ComponentFixture<OpportunityTagsModalComponent>;
  const host = () => fixture.nativeElement as HTMLElement;
  const chips = () => Array.from(host().querySelectorAll('[aria-pressed]')) as HTMLButtonElement[];

  beforeEach(async () => {
    crm = jasmine.createSpyObj<CrmService>('CrmService', ['tags', 'memberships', 'setTags']);
    crm.tags.and.returnValue(of([tag(1), tag(2), tag(3)]));
    crm.memberships.and.returnValue(of([{ customer_id: 7, tags: [tag(2)], segments: [] }]));
    crm.setTags.and.returnValue(of([]));
    await TestBed.configureTestingModule({
      imports: [OpportunityTagsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(OpportunityTagsModalComponent);
    fixture.componentRef.setInput('customer', { id: 7, first_name: 'Carla', last_name: 'Ruiz' });
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  });

  it('starts from the customer tags and saves the toggled set with setTags', async () => {
    expect(chips().map((chip) => chip.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    const saved = jasmine.createSpy('saved');
    fixture.componentInstance.saved.subscribe(saved);
    chips()[0].click();
    chips()[1].click();
    fixture.detectChanges();
    const footerSave = Array.from(host().querySelectorAll('app-button')).find((button) =>
      button.textContent?.includes('Guardar'),
    ) as HTMLElement;
    footerSave.querySelector('button')!.click();
    await fixture.whenStable();
    expect(crm.setTags).toHaveBeenCalledWith(7, [1]);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('shows the active tags tinted, not as a solid fill', () => {
    const active = chips()[1];
    expect(active.className).toContain('bg-primary/15');
    expect(active.className).not.toContain('text-white');
  });
});
