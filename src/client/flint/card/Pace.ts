import type { QualitySetting } from '../../render/Display';
import type { Level } from './CardDisplay';

const ORDER: Level[] = ['minimum', 'low', 'medium', 'high', 'ultra'];
/** Sizes of the picture relative to full, tried in turn when a level cannot keep up. */
const SCALES = [1, 0.95, 0.9, 0.84, 0.78, 0.7, 0.6];
/** How many of them automatic quality uses before it drops a whole level. */
const AUTO_STEPS = 3;
const MEASURED = 45;
/** Just over the time of a frame at 60 a second, so a steady 60 counts as fast enough. */
const SLOW = 17.1;
/** The worst few of each stretch are ignored: a lone hitch says nothing about the picture's size. */
const IGNORED = 3;
/** Good stretches needed before trying something heavier again. Doubles each time that turns out to be too much. */
const PATIENCE = 10;

/**
 * Keeps play smooth. A level the player chose is kept, and only the sharpness of the picture gives way. On automatic
 * the level itself changes too. Now and then it tries to go back up, less and less often if that keeps failing.
 */
export class Pace {
  scale = 1;
  /** How long the graphics card takes per picture, as it says itself. Zero when it does not say. */
  cardMs = 0;
  private auto = false;
  private level: Level = 'medium';
  private step = 0;
  private slowRun = 0;
  private calm = 0;
  private patience = PATIENCE;
  /** Set while trying something heavier, until it has proved itself. */
  private trial = 0;
  private readonly times: number[] = [];

  constructor(private readonly apply: (level: Level) => void, private readonly tooSlow: () => void) {}

  set(q: QualitySetting): void {
    this.auto = q === 'auto';
    this.patience = PATIENCE;
    this.trial = 0;
    this.change(q === 'auto' ? 'high' : q === 'fastest' ? 'minimum' : q, 0);
  }
  private change(level: Level, step: number): void {
    this.level = level;
    this.step = step;
    this.scale = SCALES[step];
    this.times.length = this.calm = this.slowRun = 0;
    this.cardMs = 0;
    this.apply(level);
  }

  card(ms: number): void {
    this.cardMs += (ms - this.cardMs) * (this.cardMs ? 0.1 : 1);
  }
  add(frameMs: number): void {
    // Browsers throttle background tabs and covered windows to about 1 fps. That says nothing about the graphics card.
    if (document.hidden || frameMs > 400) {
      this.times.length = 0;
      return;
    }
    this.times.push(frameMs);
    if (this.times.length < MEASURED) return;
    // The average, not the middle one: on a 60 Hz screen a missed frame takes twice as long, and those must count.
    const usual = this.times.sort((a, b) => a - b).slice(0, MEASURED - IGNORED).reduce((a, b) => a + b, 0) / (MEASURED - IGNORED);
    this.times.length = 0;
    // When the card had time to spare, the wait was for something else and a smaller picture would not help.
    if (usual > SLOW && !(this.cardMs > 0 && this.cardMs < usual * 0.5)) this.slow(usual);
    else this.fine();
  }

  private slow(usual: number): void {
    this.calm = 0;
    // One bad stretch may be the browser fetching something. Two in a row are not.
    if (++this.slowRun < 2 && usual < 30) return;
    if (this.trial > 0) {
      this.trial = 0;
      this.patience *= 2;
    }
    const i = ORDER.indexOf(this.level);
    if (this.step < (this.auto ? AUTO_STEPS : SCALES.length - 1)) this.change(this.level, this.step + 1);
    else if (this.auto && i > 0) this.change(ORDER[i - 1], 0);
    else if (this.auto && usual > 36) this.tooSlow();
  }
  private fine(): void {
    this.slowRun = 0;
    if (this.trial > 0) this.trial--;
    if (++this.calm < this.patience) return;
    const i = ORDER.indexOf(this.level);
    if (this.step === 0 && !(this.auto && i < ORDER.length - 1)) return;
    this.trial = 4;
    if (this.step > 0) this.change(this.level, this.step - 1);
    else this.change(ORDER[i + 1], AUTO_STEPS);
  }
}
