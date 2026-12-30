import { TestBed } from '@angular/core/testing';
import { NO_AUDIO } from '../state/learning-route-doc';
import { LearningAudioBarComponent, stopLearningAudio } from './learning-audio-bar.component';

describe('LearningAudioBarComponent (QUI-1503)', () => {
  const bar = () => {
    const fixture = TestBed.createComponent(LearningAudioBarComponent);
    fixture.componentRef.setInput('audio', { ...NO_AUDIO, url: 'data:audio/wav;base64,', seconds: 5 });
    fixture.detectChanges();
    const audio = (fixture.nativeElement as HTMLElement).querySelector('audio')!;
    return { audio, pause: spyOn(audio, 'pause') };
  };

  it('la voz se oye en un solo lugar a la vez, y se calla al salir', () => {
    const canvas = bar();
    const panel = bar();
    canvas.audio.dispatchEvent(new Event('play'));
    expect(canvas.pause).not.toHaveBeenCalled();
    panel.audio.dispatchEvent(new Event('play'));
    expect(canvas.pause).toHaveBeenCalledTimes(1);
    expect(panel.pause).not.toHaveBeenCalled();
    stopLearningAudio();
    expect(panel.pause).toHaveBeenCalledTimes(1);
  });
});
