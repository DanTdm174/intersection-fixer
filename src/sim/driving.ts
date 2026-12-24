import type { Driver } from './demand'

/** Fixed timestep, s. */
export const DT = 0.1
export const COMFORT_BRAKE = 2.5
/** Braking a driver plans on in an emergency, and the most the car can do. */
export const HARD_BRAKE = 6
export const MAX_BRAKE = 8

/** Intelligent Driver Model acceleration. gap = Infinity means a clear road. */
export function idm(v: number, limit: number, gap: number, leadSpeed: number, d: Driver): number {
  const free = v <= limit ? 1 - (v / limit) ** 4 : -Math.min(1.5, (v / limit - 1) * 6)
  if (gap === Infinity) return d.accel * free
  const want = d.gap + Math.max(0, v * d.headway + (v * (v - leadSpeed)) / (2 * Math.sqrt(d.accel * d.brake)))
  return d.accel * (free - (want / Math.max(gap, 0.1)) ** 2)
}

/** Highest speed next step that still allows slowing to `end` within `room` metres at `brake`. */
export function speedFor(room: number, end: number, brake: number): number {
  if (room <= 0) return end
  const k = brake * DT
  return Math.max(end, -k + Math.sqrt(k * k + end * end + 2 * brake * room))
}

/** Speed that stops at a fixed point: gentle when possible, only as hard as needed otherwise. */
export function speedToStop(v: number, room: number): number {
  const need = (v * v) / (2 * Math.max(room - v * DT, 0.05))
  return speedFor(room, 0, Math.min(HARD_BRAKE + 1, Math.max(COMFORT_BRAKE, need)))
}

/** Speed that avoids the car ahead even if it brakes as hard as it can. */
export function speedBehind(gap: number, leadSpeed: number): number {
  const lead = Math.max(0, leadSpeed - MAX_BRAKE * DT)
  return speedFor(gap - 0.5 + (lead * lead) / (2 * MAX_BRAKE), 0, HARD_BRAKE)
}

/** Seconds to cover a distance from speed v, accelerating at a up to vmax. */
export function travelTime(d: number, v: number, a: number, vmax: number): number {
  if (d <= 0) return 0
  if (v >= vmax) return d / vmax
  const ramp = (vmax * vmax - v * v) / (2 * a)
  if (ramp >= d) return (Math.sqrt(v * v + 2 * a * d) - v) / a
  return (vmax - v) / a + (d - ramp) / vmax
}
