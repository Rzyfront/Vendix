import { propertiesPanelClassFor } from './editor-panels';

describe('propertiesPanelClassFor (QUI-1557)', () => {
  const open = { vexOpen: false, collapsed: false, triggerOpen: false };

  it('gives the 600 px panel to the two AI stages', () => {
    expect(propertiesPanelClassFor({ ...open, stageType: 'ai' })).toContain('xl:w-panel-wide');
    expect(propertiesPanelClassFor({ ...open, stageType: 'ai_agent' })).toContain('xl:w-panel-wide');
  });

  it('keeps 384 px for any other stage, no stage, or a trigger opened over an AI stage', () => {
    const narrow = 'lg:w-96 lg:shrink-0';
    expect(propertiesPanelClassFor({ ...open, stageType: 'form' })).toBe(narrow);
    expect(propertiesPanelClassFor({ ...open, stageType: 'approval' })).toBe(narrow);
    expect(propertiesPanelClassFor({ ...open, stageType: undefined })).toBe(narrow);
    expect(propertiesPanelClassFor({ ...open, triggerOpen: true, stageType: 'ai' })).toBe(narrow);
  });

  it('still hides with Vex and folds to the rail', () => {
    expect(propertiesPanelClassFor({ ...open, vexOpen: true, stageType: 'ai' })).toBe('hidden');
    expect(propertiesPanelClassFor({ ...open, collapsed: true, stageType: 'ai' })).toBe('lg:hidden');
  });
});
