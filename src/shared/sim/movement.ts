import { TICK_DT } from '../constants';
import { MOVE } from '../config/movement';
import { WEAPONS } from '../config/weapons';
import { clamp, type Vec3 } from '../math';
import { bodyHeight, Btn, type InputCmd, type PlayerSim, type SimEvent } from '../types';
import type { MoveResult, PhysicsWorld } from './physics';

const accelerate = (s: PlayerSim, wx: number, wz: number, wishSpeed: number, cap: number, accel: number): void => {
  const current = s.vx * wx + s.vz * wz;
  const room = Math.min(wishSpeed, cap) - current;
  if (room <= 0) return;
  const gain = Math.min(accel * wishSpeed * TICK_DT, room);
  s.vx += gain * wx;
  s.vz += gain * wz;
};

const applyFriction = (s: PlayerSim): void => {
  const speed = Math.hypot(s.vx, s.vz);
  if (speed < 0.02) {
    s.vx = s.vz = 0;
    return;
  }
  const drop = Math.max(speed, MOVE.stopSpeed) * MOVE.friction * TICK_DT;
  const k = Math.max(0, speed - drop) / speed;
  s.vx *= k;
  s.vz *= k;
};

/** Smoothly changes stance and resizes the hull; in the air the feet tuck up instead (crouch-jump). */
const updateDuck = (s: PlayerSim, want: boolean, phys: PhysicsWorld): void => {
  const target = want ? 1 : 0;
  if (s.duck === target) return;
  const next = clamp(s.duck + Math.sign(target - s.duck) * (TICK_DT / MOVE.duckTime), 0, 1);
  const grow = bodyHeight(next) - bodyHeight(s.duck);
  const y = s.grounded || s.onLadder ? s.y : s.y - grow;
  if (grow > 0) {
    if (phys.playerFits({ x: s.x, y, z: s.z }, bodyHeight(next), MOVE.radius - 0.02)) s.y = y;
    else if (!phys.playerFits({ x: s.x, y: s.y, z: s.z }, bodyHeight(next), MOVE.radius - 0.02)) return;
  } else {
    s.y = y;
  }
  s.duck = next;
};

const findLadder = (s: PlayerSim, phys: PhysicsWorld) => {
  const pad = MOVE.radius + 0.06;
  for (const l of phys.map.ladders) {
    if (s.x > l.min.x - 0.15 && s.x < l.max.x + 0.15 && s.z > l.min.z - pad && s.z < l.max.z + pad && s.y > l.min.y - 0.1 && s.y < l.max.y) return l;
  }
  return null;
};

/**
 * Explicit stair handling. Rapier's autostep needs more forward motion than one 64 Hz tick provides, so we
 * look just ahead of the capsule for a walkable ledge within step height and lift the player onto it.
 */
const tryStepUp = (s: PlayerSim, delta: Vec3, phys: PhysicsWorld): MoveResult | null => {
  const want = Math.hypot(delta.x, delta.z);
  if (want < 0.004) return null;
  const nx = delta.x / want;
  const nz = delta.z / want;
  if (!phys.blocked({ x: s.x, y: s.y + 0.06, z: s.z }, { x: nx, y: 0, z: nz }, MOVE.radius + want + 0.03)) return null;
  const ahead = MOVE.radius + want + 0.04;
  const probe = { x: s.x + nx * ahead, y: s.y + MOVE.stepHeight + 0.02, z: s.z + nz * ahead };
  const hit = phys.raycast(probe, { x: 0, y: -1, z: 0 }, MOVE.stepHeight);
  if (!hit || hit.t < 0.005 || hit.normal.y < 0.99) return null;
  const lift = hit.point.y + 0.02 - s.y;
  if (lift < 0.03) return null;
  const height = bodyHeight(s.duck);
  const raised = { x: s.x, y: s.y + lift, z: s.z };
  if (!phys.playerFits(raised, height, MOVE.radius - 0.02)) return null;
  const res = phys.movePlayer(raised, height, { x: delta.x, y: 0, z: delta.z }, false);
  if (res.dx * nx + res.dz * nz < want * 0.5) return null;
  return { ...res, dy: res.dy + lift, grounded: true, normals: [] };
};

/** One tick of player movement. Pure function of (state, command, static world). */
export const stepMovement = (s: PlayerSim, cmd: InputCmd, phys: PhysicsWorld, out: SimEvent[]): void => {
  const b = s.frozen ? cmd.buttons & Btn.Duck : cmd.buttons;
  const wasGrounded = s.grounded;
  updateDuck(s, (b & Btn.Duck) !== 0, phys);

  const f = (b & Btn.Forward ? 1 : 0) - (b & Btn.Back ? 1 : 0);
  const r = (b & Btn.Right ? 1 : 0) - (b & Btn.Left ? 1 : 0);
  const sy = Math.sin(cmd.yaw);
  const cy = Math.cos(cmd.yaw);
  let wx = -sy * f + cy * r;
  let wz = -cy * f - sy * r;
  const wl = Math.hypot(wx, wz);
  if (wl > 0) {
    wx /= wl;
    wz /= wl;
  }

  let maxSpeed = WEAPONS[s.active].speed * (1 - 0.3 * s.ads);
  if (s.duck > 0.5) maxSpeed *= MOVE.duckMul;
  else if (b & Btn.Walk) maxSpeed *= MOVE.walkMul;
  maxSpeed *= 1 - 0.45 * s.landSlow;
  s.landSlow = Math.max(0, s.landSlow - TICK_DT * 2.4);
  const wish = wl > 0 ? maxSpeed : 0;

  const jump = (b & Btn.Jump) !== 0;
  const jumpPressed = jump && !s.jumpHeld;
  s.jumpHeld = jump;

  const ladder = s.clock >= s.ladderLock ? findLadder(s, phys) : null;
  const intoLadder = ladder ? -(wx * ladder.normal.x + wz * ladder.normal.z) : 0;
  s.onLadder = ladder !== null && (s.onLadder || !s.grounded || intoLadder > 0.3) && !(s.grounded && intoLadder < -0.1);
  let snap = false;

  if (s.onLadder && ladder) {
    if (jumpPressed) {
      s.vx = ladder.normal.x * 3.8;
      s.vz = ladder.normal.z * 3.8;
      s.vy = 2.5;
      s.onLadder = false;
      s.ladderLock = s.clock + 24;
      out.push({ k: 'jump' });
    } else {
      const speed = MOVE.ladderSpeed * (b & (Btn.Walk | Btn.Duck) ? 0.45 : 1);
      // Look up + forward climbs; look down + forward descends.
      const climb = f * (cmd.pitch > -0.45 ? 1 : -1);
      s.vy = climb * speed;
      s.vx = wx * speed * 0.6;
      s.vz = wz * speed * 0.6;
      if (climb > 0) {
        s.vx -= ladder.normal.x * 1.2;
        s.vz -= ladder.normal.z * 1.2;
      }
    }
  } else if (s.grounded) {
    applyFriction(s);
    accelerate(s, wx, wz, wish, wish, MOVE.accelerate);
    if (jumpPressed) {
      s.vy = MOVE.jumpSpeed * (1 - 0.15 * s.landSlow);
      s.grounded = false;
      out.push({ k: 'jump' });
    } else {
      s.vy = 0;
      snap = true;
    }
  } else {
    accelerate(s, wx, wz, wish, MOVE.airSpeedCap, MOVE.airAccelerate);
    s.vy = Math.max(s.vy - MOVE.gravity * TICK_DT, -MOVE.maxFall);
  }

  // A grounded player always probes slightly downward so the controller reports ground contact.
  const delta = { x: s.vx * TICK_DT, y: snap ? -0.03 : s.vy * TICK_DT, z: s.vz * TICK_DT };
  const res = (snap && tryStepUp(s, delta, phys)) || phys.movePlayer(s, bodyHeight(s.duck), delta, snap);
  const fall = -s.vy;
  s.x += res.dx;
  s.y += res.dy;
  s.z += res.dz;

  for (const nrm of res.normals) {
    // Walls clip horizontal velocity, ceilings clip vertical velocity. Walkable ground clips nothing.
    if (nrm.y > 0.69) continue;
    if (nrm.y < -0.5) {
      if (s.vy > 0) s.vy = 0;
      continue;
    }
    const nl = Math.hypot(nrm.x, nrm.z);
    if (nl < 0.1) continue;
    const into = (s.vx * nrm.x + s.vz * nrm.z) / nl;
    // Stepping over a kerb registers a wall contact; only clip if we really lost the motion.
    const kept = (res.dx * nrm.x + res.dz * nrm.z) / nl;
    if (into < 0 && kept > into * TICK_DT * 0.5) {
      s.vx -= (into * nrm.x) / nl;
      s.vz -= (into * nrm.z) / nl;
    }
  }

  s.grounded = !s.onLadder && res.grounded && s.vy <= 0.01;
  if (s.grounded) {
    if (!wasGrounded && fall > 2) {
      out.push({ k: 'land', speed: fall });
      s.landSlow = clamp(fall / 14, 0.2, 1);
    }
    s.vy = 0;
  }

  // Stride accumulates distance; each full stride is an audible step unless walking or crouched.
  const speed = Math.hypot(s.vx, s.vz);
  if ((s.grounded && speed > MOVE.audibleSpeed) || (s.onLadder && Math.abs(s.vy) > 2)) {
    s.stride += (s.onLadder ? Math.abs(s.vy) : speed) * TICK_DT;
    if (s.stride >= MOVE.strideLength) {
      s.stride -= MOVE.strideLength;
      out.push({ k: 'step' });
    }
  }
};
