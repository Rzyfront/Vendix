import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ServiceConfigBlockComponent } from './service-config-block.component';

describe('ServiceConfigBlockComponent (S11)', () => {
  it('renders as a block element so the parent spacing separates the blocks', async () => {
    TestBed.configureTestingModule({
      imports: [ServiceConfigBlockComponent],
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(ServiceConfigBlockComponent);
    fixture.componentRef.setInput('title', 'Duración');
    fixture.detectChanges();
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).classList.contains('block')).toBeTrue();
  });
});
