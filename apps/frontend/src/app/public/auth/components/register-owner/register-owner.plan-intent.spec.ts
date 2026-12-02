import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter, convertToParamMap } from '@angular/router';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { RegisterOwnerComponent } from './register-owner.component';
import { AuthService } from '../../../../core/services/auth.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { ConfigFacade } from '../../../../core/store/config';
import { AppConfigService } from '../../../../core/services/app-config.service';
import { NavigationService } from '../../../../core/services/navigation.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import {
  PLAN_INTENT_STORAGE_KEY,
  PlanIntentService,
} from '../../../../core/services/plan-intent.service';

describe('RegisterOwnerComponent — plan intent', () => {
  let auth: jasmine.SpyObj<AuthService>;

  function configure(query: Record<string, string>): void {
    auth = jasmine.createSpyObj('AuthService', ['registerOwner']);
    auth.registerOwner.and.returnValue(of({ success: false, message: 'stop', data: null } as any));
    TestBed.configureTestingModule({
      imports: [RegisterOwnerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap(query) } } },
        { provide: AuthService, useValue: auth },
        { provide: AuthFacade, useValue: { isAuthenticated: () => false } },
        { provide: ConfigFacade, useValue: { getCurrentConfig: () => null } },
        { provide: AppConfigService, useValue: {} },
        { provide: NavigationService, useValue: {} },
        { provide: Store, useValue: { dispatch: () => undefined, select: () => of(null) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error', 'warning']) },
      ],
    });
  }

  function fillAndSubmit(): void {
    const fixture = TestBed.createComponent(RegisterOwnerComponent);
    fixture.detectChanges();
    fixture.componentInstance.registerForm.patchValue({
      organization_name: 'Acme',
      first_name: 'Ana',
      last_name: 'Gómez',
      email: 'ana@acme.co',
      password: 'Abcdef1!x',
    });
    fixture.componentInstance.onSubmit();
  }

  beforeEach(() => localStorage.removeItem(PLAN_INTENT_STORAGE_KEY));
  afterEach(() => localStorage.removeItem(PLAN_INTENT_STORAGE_KEY));

  it('reads ?plan&cycle, stores the intent and sends intended_plan on register', () => {
    configure({ plan: 'emp-a', cycle: 'annual' });
    fillAndSubmit();
    const intent = TestBed.inject(PlanIntentService).read();
    expect(intent).toEqual(jasmine.objectContaining({ plan: 'emp-a', cycle: 'annual', source: 'pricing' }));
    const payload = auth.registerOwner.calls.mostRecent().args[0] as any;
    expect(payload.intended_plan).toEqual({ plan: 'emp-a', billing_cycle: 'annual', source: 'pricing' });
  });

  it('without ?plan: stores a trial intent and sends no intended_plan', () => {
    configure({});
    fillAndSubmit();
    expect(TestBed.inject(PlanIntentService).read()?.source).toBe('trial');
    const payload = auth.registerOwner.calls.mostRecent().args[0] as any;
    expect('intended_plan' in payload).toBeFalse();
  });

  it('the «Inicia sesión» link carries the same plan and cycle', () => {
    configure({ plan: 'emp-a', cycle: 'annual' });
    const fixture = TestBed.createComponent(RegisterOwnerComponent);
    fixture.detectChanges();
    const link = (fixture.nativeElement as HTMLElement).querySelector(
      'a[href*="/auth/login"]',
    ) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toContain('plan=emp-a');
    expect(link.getAttribute('href')).toContain('cycle=annual');
  });
});
