import { WeaponId } from '../../shared/config/weapons';
import { clamp, wrapAngle } from '../../shared/math';
import { Btn } from '../../shared/types';

const KEYS: Record<string, Btn> = {
  KeyW: Btn.Forward, KeyS: Btn.Back, KeyA: Btn.Left, KeyD: Btn.Right, Space: Btn.Jump, ControlLeft: Btn.Duck, KeyC: Btn.Duck,
  ShiftLeft: Btn.Walk, KeyR: Btn.Reload, KeyE: Btn.Use,
};
/** Counter-Strike's degrees per count at sensitivity 1. */
const RAD_PER_COUNT = (0.022 * Math.PI) / 180;

export type Action = 'buy' | 'inspect' | 'last' | 'grenade' | 'slot1' | 'slot2' | 'slot3' | 'slot5' | 'next' | 'prev' | 'digit6' | 'digit7' | 'digit8' | 'digit9';
const ACTIONS: Record<string, Action> = {
  KeyB: 'buy', KeyF: 'inspect', KeyQ: 'last', Digit4: 'grenade', Digit1: 'slot1', Digit2: 'slot2', Digit3: 'slot3', Digit5: 'slot5',
  Digit6: 'digit6', Digit7: 'digit7', Digit8: 'digit8', Digit9: 'digit9',
};

/** Keyboard, mouse and pointer lock. Presses shorter than a tick are latched so a quick click never gets lost. */
export class InputController {
  yaw = 0;
  pitch = 0;
  sensitivity = 1;
  /** Multiplier applied while zoomed. */
  zoom = 1;
  scoreboard = false;
  select = WeaponId.None;
  /** True while the game owns keyboard and mouse. */
  active = false;
  private unlocked = false;
  private held = 0;
  private latched = 0;
  onAction: (a: Action) => void = () => {};
  onLockChange: (locked: boolean) => void = () => {};

  constructor(private readonly target: HTMLElement) {
    document.addEventListener('keydown', (e) => {
      if (e.code === 'F3' || (e.code === 'Tab' && this.active)) e.preventDefault();
      if (!this.active) return;
      if (e.code === 'Escape' && this.unlocked) return this.setActive(false);
      if (e.code === 'Tab') this.scoreboard = true;
      // Stops Ctrl+S, Space scrolling and similar while playing. Ctrl+W cannot be blocked by a page, hence C as well.
      if (e.code in KEYS || e.code in ACTIONS) e.preventDefault();
      const b = KEYS[e.code];
      if (b) this.press(b);
      const a = ACTIONS[e.code];
      if (a && !e.repeat) this.onAction(a);
    });
    document.addEventListener('keyup', (e) => {
      if (e.code === 'Tab') this.scoreboard = false;
      const b = KEYS[e.code];
      if (b) this.held &= ~b;
    });
    document.addEventListener('mousedown', (e) => {
      if (!this.active) return;
      if (e.button === 0) this.press(Btn.Fire);
      if (e.button === 2) this.press(Btn.Ads);
    });
    document.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.held &= ~Btn.Fire;
      if (e.button === 2) this.held &= ~Btn.Ads;
    });
    document.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('wheel', (e) => {
      if (this.active) this.onAction(e.deltaY > 0 ? 'next' : 'prev');
    });
    document.addEventListener('mousemove', (e) => {
      if (!this.active) return;
      // Chrome occasionally reports a huge bogus delta right after locking.
      if (Math.abs(e.movementX) > 600 || Math.abs(e.movementY) > 600) return;
      const k = RAD_PER_COUNT * 2.2 * this.sensitivity * this.zoom;
      this.yaw = wrapAngle(this.yaw - e.movementX * k);
      this.pitch = clamp(this.pitch - e.movementY * k, -1.55, 1.55);
    });
    document.addEventListener('pointerlockchange', () => {
      if (document.pointerLockElement === this.target) this.setActive(true);
      else if (!this.unlocked) this.setActive(false);
    });
    // Crouch-walking with Ctrl+W would otherwise close the tab without asking.
    window.addEventListener('beforeunload', (e) => {
      if (this.active) e.preventDefault();
    });
    window.addEventListener('blur', () => this.release());
  }

  private setActive(on: boolean): void {
    if (this.active === on) return;
    this.active = on;
    this.release();
    this.onLockChange(on);
  }
  /** Takes control of the mouse. Where pointer lock is refused (some embedded views), falls back to plain mouse movement. */
  async lock(): Promise<void> {
    if (!(await this.requestLock())) {
      this.unlocked = true;
      this.setActive(true);
    } else this.unlocked = false;
  }
  private async requestLock(): Promise<boolean> {
    try {
      // Raw input avoids OS mouse acceleration. Not every browser supports the option.
      await (this.target.requestPointerLock as (o?: { unadjustedMovement: boolean }) => Promise<void> | undefined).call(this.target, { unadjustedMovement: true });
    } catch {
      try {
        await this.target.requestPointerLock();
      } catch {
        return false;
      }
    }
    return true;
  }
  unlock(): void {
    if (document.pointerLockElement) document.exitPointerLock();
    else this.setActive(false);
  }
  press(b: Btn): void {
    this.held |= b;
    this.latched |= b;
  }
  releaseButton(b: Btn): void {
    this.held &= ~b;
  }
  release(): void {
    this.held = this.latched = 0;
    this.scoreboard = false;
  }
  /** Buttons for one tick. */
  sample(): number {
    const b = this.held | this.latched;
    this.latched = 0;
    return b;
  }
}
