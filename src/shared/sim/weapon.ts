import { secs, TICK_DT } from '../constants';
import { MOVE } from '../config/movement';
import { gunIndex, nadeIndex, recoilOffset, WeaponId, WEAPONS } from '../config/weapons';
import { clamp, hash2, mulberry32, viewDir } from '../math';
import { Btn, eyePos, owns, type InputCmd, type PlayerSim, type SimEvent } from '../types';

export const bestWeapon = (s: PlayerSim): WeaponId => {
  for (const id of [WeaponId.Rifle, WeaponId.Smg, WeaponId.Pistol]) if (owns(s, id)) return id;
  return WeaponId.Knife;
};

/** Current cone half-angle in radians: stance + motion + accumulated shots. */
export const currentSpread = (s: PlayerSim): number => {
  const def = WEAPONS[s.active];
  const sp = def.spread;
  let v = sp.base * (s.duck > 0.5 && s.grounded ? sp.duck : 1) * (1 - 0.45 * s.ads);
  if (!s.grounded) v += sp.air;
  else {
    // Below a third of max speed counts as stationary, which is what makes counter-strafing pay off.
    const m = clamp(Math.hypot(s.vx, s.vz) / def.speed, 0, 1);
    v += sp.move * clamp((m - 0.34) / 0.66, 0, 1);
  }
  return v + s.bloom;
};

export const switchTo = (s: PlayerSim, id: WeaponId, out?: SimEvent[]): void => {
  s.active = id;
  s.drawEnd = s.clock + secs(WEAPONS[id].draw);
  s.reloadEnd = 0;
  s.primed = false;
  s.recoil = 0;
  s.bloom = 0;
  s.ads = 0;
  out?.push({ k: 'draw', weapon: id });
};

/** One tick of the weapon state machine: switch, reload, fire, recoil and spread recovery. */
export const stepWeapon = (s: PlayerSim, cmd: InputCmd, playerId: number, out: SimEvent[]): void => {
  if (cmd.select !== WeaponId.None && cmd.select !== s.active && owns(s, cmd.select)) switchTo(s, cmd.select, out);

  const def = WEAPONS[s.active];
  const gi = gunIndex(s.active);
  const fire = (cmd.buttons & Btn.Fire) !== 0 && !s.frozen;
  const pressed = fire && !s.fireHeld;
  s.fireHeld = fire;

  if (s.reloadEnd && s.clock >= s.reloadEnd && gi >= 0) {
    const take = Math.min(def.mag - s.mag[gi], s.reserve[gi]);
    s.mag[gi] += take;
    s.reserve[gi] -= take;
    s.reloadEnd = 0;
  }

  const wantAds = (cmd.buttons & Btn.Ads) !== 0 && def.adsFov < 1 && !s.reloadEnd && s.clock >= s.drawEnd;
  s.ads = clamp(s.ads + (wantAds ? 1 : -1) * TICK_DT * 6.5, 0, 1);

  const idle = s.clock - s.lastShot > secs(def.interval) + 2;
  if (idle) s.recoil = Math.max(0, s.recoil - s.recoil * TICK_DT * 9 - TICK_DT * 4);
  s.bloom *= Math.exp(-TICK_DT / (def.spread.recover * 0.45));

  if (s.clock < s.drawEnd) return;

  if (def.cls === 'grenade') {
    const ni = nadeIndex(s.active);
    if (s.nades[ni] > 0) {
      if (fire) s.primed = true;
      else if (s.primed && !s.frozen) {
        s.nades[ni]--;
        out.push({ k: 'throw', weapon: s.active, dir: viewDir(cmd.yaw, cmd.pitch), origin: eyePos(s) });
        if (s.nades[ni] === 0) s.owned &= ~(1 << s.active);
        switchTo(s, bestWeapon(s), out);
      }
    }
    return;
  }

  if (def.cls === 'melee') {
    if (fire && s.clock >= s.nextFire) {
      s.nextFire = s.clock + secs(def.interval);
      s.lastShot = s.clock;
      out.push({ k: 'melee', dir: viewDir(cmd.yaw, cmd.pitch), origin: eyePos(s) });
    }
    return;
  }
  if (gi < 0 || s.reloadEnd) return;

  const startReload = (): void => {
    s.reloadEnd = s.clock + secs(def.reload);
    out.push({ k: 'reload', weapon: s.active });
  };
  if (cmd.buttons & Btn.Reload && s.mag[gi] < def.mag && s.reserve[gi] > 0) {
    startReload();
    return;
  }
  if (!(def.auto ? fire : pressed) || s.clock < s.nextFire) return;
  if (s.mag[gi] === 0) {
    if (s.reserve[gi] > 0) startReload();
    else if (pressed) out.push({ k: 'dry' });
    return;
  }

  s.mag[gi]--;
  s.nextFire = s.clock + secs(def.interval);
  s.lastShot = s.clock;
  const [up, right] = recoilOffset(def, s.recoil);
  const k = 1 - 0.25 * s.ads;
  const rnd = mulberry32(hash2(cmd.seq, playerId));
  const radius = currentSpread(s) * Math.sqrt(rnd());
  const theta = rnd() * Math.PI * 2;
  const yaw = cmd.yaw - right * k + Math.cos(theta) * radius;
  const pitch = clamp(cmd.pitch + up * k + Math.sin(theta) * radius, -1.55, 1.55);
  out.push({ k: 'shot', weapon: s.active, dir: viewDir(yaw, pitch), origin: eyePos(s) });
  s.recoil = Math.min(s.recoil + 1, def.pattern.length - 1);
  s.bloom = Math.min(s.bloom + def.spread.perShot, def.spread.max);
};

/** Muzzle speed of a thrown grenade, m/s. */
export const THROW_SPEED = MOVE.jumpSpeed * 2.2;
