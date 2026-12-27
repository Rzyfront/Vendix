import { TestBed } from '@angular/core/testing';

import { ImportStatusBadgeComponent } from './import-status-badge.component';
import { importStatusBadge } from './import-status-badge';
import type { BadgeVariant } from '../../../../../../../shared/components/badge/badge.component';
import {
  IMPORT_NEEDS_INPUT_REASONS,
  IMPORT_RUN_STATUSES,
} from '../../../../../../../shared/constants/imports-contract';

describe('ImportStatusBadge (u5-01, §14.3)', () => {
  it('mapa único de texto, variante e icono', () => {
    const cases: [Parameters<typeof importStatusBadge>[0], string, BadgeVariant, string][] = [
      [{ status: 'uploaded', needs_input_reason: null }, 'Borrador', 'neutral', 'upload-cloud'],
      [{ status: 'analyzing', needs_input_reason: null }, 'Analizando', 'info', 'loader-2'],
      [{ status: 'needs_input', needs_input_reason: 'ai_consent' }, 'Esperando tu permiso para usar IA', 'warning', 'sparkles'],
      [{ status: 'needs_input', needs_input_reason: 'ai_quota' }, 'IA en pausa', 'warning', 'pause'],
      [{ status: 'needs_input', needs_input_reason: 'decisions' }, 'Requiere tu decisión', 'warning', 'help-circle'],
      [{ status: 'ready', needs_input_reason: null }, 'Lista para cargar', 'success', 'check'],
      [{ status: 'needs_input', needs_input_reason: 'ai_unavailable' }, 'Sin saldo de IA', 'neutral', 'sparkles'],
      [{ status: 'needs_input', needs_input_reason: 'subscription_state' }, 'Suscripción inactiva', 'error', 'lock'],
      [{ status: 'queued', needs_input_reason: null }, 'Esperando turno', 'info', 'hourglass'],
      [{ status: 'applying', needs_input_reason: null }, 'Cargando', 'info', 'loader-2'],
      [{ status: 'needs_input', needs_input_reason: 'approval' }, 'Esperando aprobación', 'warning', 'shield-alert'],
      [{ status: 'completed', needs_input_reason: null }, 'Completada', 'success', 'check-circle'],
      [{ status: 'completed', needs_input_reason: null, close_reason: 'auto_closed' }, 'Cargada en parte', 'warning', 'alert-triangle'],
      [{ status: 'partial', needs_input_reason: null }, 'Cargada en parte', 'warning', 'alert-triangle'],
      [{ status: 'reverting', needs_input_reason: null }, 'Deshaciendo', 'info', 'loader-2'],
      [{ status: 'partially_reverted', needs_input_reason: null }, 'Deshecha en parte', 'warning', 'rotate-ccw'],
      [{ status: 'reverted', needs_input_reason: null }, 'Deshecha', 'neutral', 'rotate-ccw'],
      [{ status: 'failed', needs_input_reason: null }, 'Falló', 'error', 'x-circle'],
      [{ status: 'cancelled', needs_input_reason: null }, 'Descartada', 'neutral', 'ban'],
      [{ status: 'expired', needs_input_reason: null }, 'Vencida', 'neutral', 'clock'],
    ];
    for (const [state, label, variant, icon] of cases) {
      expect(importStatusBadge(state)).withContext(JSON.stringify(state)).toEqual({ label, variant, icon });
    }
  });

  it('ningún estado queda sin texto ni usa la variante de marca', () => {
    for (const status of IMPORT_RUN_STATUSES) {
      const reasons = status === 'needs_input' ? IMPORT_NEEDS_INPUT_REASONS : [null];
      for (const reason of reasons) {
        const badge = importStatusBadge({ status, needs_input_reason: reason });
        expect(badge.label.length).toBeGreaterThan(0);
        expect(badge.icon.length).toBeGreaterThan(0);
        expect(badge.variant).not.toBe('primary');
      }
    }
  });

  it('pinta icono y texto, no solo color', () => {
    const fixture = TestBed.createComponent(ImportStatusBadgeComponent);
    fixture.componentRef.setInput('state', { status: 'failed', needs_input_reason: null });
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent?.trim()).toBe('Falló');
    expect(el.querySelector('app-icon')).not.toBeNull();
  });
});
