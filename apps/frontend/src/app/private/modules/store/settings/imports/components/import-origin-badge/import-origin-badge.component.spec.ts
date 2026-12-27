import { TestBed } from '@angular/core/testing';

import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import type { ImportHistoryVia } from '../../constants/copy/history';
import { IMPORT_VIA_ICONS, ImportOriginBadgeComponent } from './import-origin-badge.component';

describe('ImportOriginBadge (u5-05, §14.7)', () => {
  it('cada vía tiene su nombre y su icono registrado', () => {
    const cases: [ImportHistoryVia, string, string][] = [
      ['importer', 'Importación inteligente', 'upload-cloud'],
      ['template', 'Carga con plantilla', 'file-spreadsheet'],
      ['vex', 'Vex', 'bot'],
    ];
    expect(Object.keys(IMPORT_VIA_ICONS).sort()).toEqual(cases.map(([via]) => via).sort());
    for (const [via, label, icon] of cases) {
      const fixture = TestBed.createComponent(ImportOriginBadgeComponent);
      fixture.componentRef.setInput('via', via);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.textContent?.trim()).toBe(label);
      expect(fixture.componentInstance.icon()).toBe(icon);
      expect(Object.keys(ICON_REGISTRY)).toContain(icon);
      expect(el.querySelector('app-icon')).not.toBeNull();
    }
  });
});
