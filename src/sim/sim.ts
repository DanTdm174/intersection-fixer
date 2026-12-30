import { lightAt } from '../core/graph'
import { boxesOverlap, wrap, type Box, type Pose } from '../core/geometry'
import type { ConnSeg, LaneSeg, Link, Network, Seg } from '../core/network'
import { LiveSignal, type Senses } from './brain'
import type { Arrival, Driver } from './demand'
import {
  COMFORT_BRAKE, DT, HARD_BRAKE, MAX_BRAKE, idm, speedBehind, speedFor, speedToStop, travelTime,
} from './driving'

export const CAR_WIDTH = 1.9
const LOOKAHEAD = 150
const STOP_SHORT = 0.8 // where drivers stop, before the line
const CHANGE_MIN = 12 // shortest distance over which a lane change completes
const NEAR_MISS_TTC = 1.5
const SENSOR = 120 // m before the line that a camera or radar covers
const STUCK = 20 // s a stopped car waits for a gap before others stop to let it over
const SHORTEST = 12 // m, a road that holds at least one car clear of both junctions

/** A right to pass through a connector. Earlier claims always go first wherever paths conflict. */
interface Claim { veh: Vehicle; conn: ConnSeg; order: number; start: number; finishing: boolean }

export interface Vehicle {
  id: number
  origin: string
  dest: string
  length: number
  driver: Driver
  seg: Seg
  /** Front bumper position along seg. */
  s: number
  v: number
  a: number
  /** Total distance driven by the front bumper. */
  odo: number
  delay: number
  claims: Claim[]
  /** Segments the rear may still occupy, most recent first. */
  trail: Seg[]
  change?: { from: LaneSeg; done: number; total: number }
  lastChange: number
  /** When it came to rest at the current stop line. */
  stoppedAt?: number
  /** Turned away at the line only because the exit is full. */
  exitFull: boolean
  waiting: number
  /** Seconds at the line with the right to go but no room beyond it, and how long others have held back since. */
  shutOut: number
  held: number
}

interface Slot { veh: Vehicle; s: number }
interface Approach { veh: Vehicle; d: number }
interface Leader { gap: number; veh: Vehicle }

export interface Metrics {
  time: number
  demanded: number
  finished: number
  active: number
  queuedOutside: number
  meanDelay: number // s per vehicle, including time spent waiting to enter the model
  throughput: number // vehicles per hour
  nearMisses: number
}

export interface SimOptions {
  /** Vehicles scheduled before this time are simulated but not measured. */
  warmup?: number
  /** Weights to try instead of the shipped ones. Used in training. */
  weights?: number[]
}

export class Sim {
  time = 0
  vehicles: Vehicle[] = []
  /** Rule breaches the model should make impossible; tests assert this stays empty. */
  faults: string[] = []
  onCross?: (veh: Vehicle, conn: ConnSeg) => void

  private readonly warmup: number
  private next = 0
  private outside = new Map<string, Arrival[]>()
  private order = 0
  private slots: Slot[][]
  private active: Claim[][] // by connector index
  private approaching: Approach[][] // by connector index
  private measured = 0
  private finished = 0
  private exits = 0
  private delayDone = 0
  private near = new Set<string>()
  private live = new Map<string, LiveSignal>()

  constructor(readonly net: Network, readonly arrivals: Arrival[], opts: SimOptions = {}) {
    this.warmup = opts.warmup ?? 0
    this.slots = net.segs.map(() => [])
    this.active = net.segs.map(() => [])
    this.approaching = net.segs.map(() => [])
    for (const { signal } of net.conns.values()) {
      if (signal?.brain && !this.live.has(signal.id)) this.live.set(signal.id, new LiveSignal(signal, net, opts.weights))
    }
  }

  step() {
    this.spawn()
    this.index()
    for (const s of this.live.values()) s.update(this.time, this.senses)
    this.releaseClaims()
    this.makeClaims()
    this.changeLanes()
    for (const v of this.vehicles) v.a = this.acceleration(v)
    this.cooperate()
    this.move()
    this.time += DT
  }

  run(until: number) {
    while (this.time < until - DT / 2) this.step()
    return this.metrics()
  }

  metrics(): Metrics {
    let delay = this.delayDone
    for (const v of this.vehicles) if (this.counts(v.id)) delay += v.delay
    let queued = 0
    for (const q of this.outside.values()) {
      for (const a of q) {
        queued++
        if (a.time >= this.warmup) delay += this.time - a.time
      }
    }
    const span = this.time - this.warmup
    return {
      time: this.time,
      demanded: this.measured,
      finished: this.finished,
      active: this.vehicles.length,
      queuedOutside: queued,
      meanDelay: this.measured ? delay / this.measured : 0,
      throughput: span > 0 ? (this.exits / span) * 3600 : 0,
      nearMisses: this.near.size,
    }
  }

  private counts = (id: number) => this.arrivals[id].time >= this.warmup

  // ---- bookkeeping ----------------------------------------------------------------------------

  private spawn() {
    while (this.next < this.arrivals.length && this.arrivals[this.next].time <= this.time) {
      const a = this.arrivals[this.next++]
      if (a.time >= this.warmup) this.measured++
      const q = this.outside.get(a.origin)
      if (q) q.push(a)
      else this.outside.set(a.origin, [a])
    }
    for (const q of this.outside.values()) {
      while (q.length && this.enter(q[0])) q.shift()
    }
  }

  private enter(a: Arrival): boolean {
    let best: { lane: LaneSeg; cost: number; v: number } | undefined
    const lanes = this.net.entries[a.origin] ?? []
    const cost = (l: LaneSeg) => this.net.plans[a.dest]?.[l.i]?.cost ?? Infinity
    const cheapest = Math.min(...lanes.map(cost))
    for (const lane of lanes) {
      const plan = this.net.plans[a.dest]?.[lane.i]
      if (!plan || plan.cost > cheapest + 50) continue // start in a lane that suits the trip
      let gap = Infinity
      let lead = 0
      let queue = 0
      for (const v of this.vehicles) {
        // A car that has just left the lane may still have its tail in it.
        const s = this.positionOn(v, lane) ?? (v.seg.kind === 'conn' && v.seg.from === lane ? lane.path.length + v.s : undefined)
        if (s === undefined) continue
        if (s <= lane.path.length) queue++
        if (s - v.length - a.length < gap) {
          gap = s - v.length - a.length
          lead = v.v
        }
      }
      const limit = lane.speed * a.driver.speedFactor
      const v = Math.min(
        limit,
        gap === Infinity ? limit : Math.min(speedBehind(gap - a.driver.gap, lead), gap / a.driver.headway),
        // On a short road, nobody appears going too fast to stop at its end.
        plan.do === 'take' ? speedToStop(limit, lane.path.length - a.length - STOP_SHORT) : limit,
      )
      if (gap < a.driver.gap + 1 || v < 0) continue
      const total = plan.cost + queue * 15
      if (!best || total < best.cost) best = { lane, cost: total, v }
    }
    if (!best) return false
    this.vehicles.push({
      id: a.id, origin: a.origin, dest: a.dest, length: a.length, driver: a.driver,
      seg: best.lane, s: a.length, v: best.v, a: 0, odo: 0, delay: this.time - a.time,
      claims: [], trail: [], lastChange: -99, exitFull: false, waiting: 0, shutOut: 0, held: 0,
    })
    return true
  }

  /** Front position of a vehicle on a lane it occupies, including the lane it is still leaving. */
  private positionOn(v: Vehicle, seg: Seg): number | undefined {
    if (v.seg === seg) return v.s
    if (v.change?.from === seg) return seg.path.project(v.seg.path.at(v.s)).s
    return undefined
  }

  private insert(seg: Seg, slot: Slot) {
    const list = this.slots[seg.i]
    let k = list.length
    while (k > 0 && (list[k - 1].s > slot.s || (list[k - 1].s === slot.s && list[k - 1].veh.id > slot.veh.id))) k--
    list.splice(k, 0, slot)
  }

  private index() {
    for (const l of this.slots) l.length = 0
    for (const l of this.approaching) l.length = 0
    for (const v of this.vehicles) {
      this.insert(v.seg, { veh: v, s: v.s })
      if (v.change) this.insert(v.change.from, { veh: v, s: this.positionOn(v, v.change.from)! })
      const next = this.nextLine(v)
      if (next) this.approaching[next.conn.i].push({ veh: v, d: next.d })
    }
  }

  private plan = (v: Vehicle, lane: LaneSeg) => this.net.plans[v.dest][lane.i]

  /** First connector on the vehicle's route that it has not claimed yet. */
  private nextLine(v: Vehicle): { conn: ConnSeg; d: number } | undefined {
    let seg = v.seg
    let d = -v.s
    while (d < LOOKAHEAD) {
      d += seg.path.length
      if (seg.kind === 'conn') seg = seg.to
      else {
        const p = this.plan(v, seg)
        if (p?.do !== 'take') return undefined
        const { conn } = p
        if (!v.claims.some((c) => c.conn === conn && c.start > v.odo - 0.01)) return { conn, d }
        seg = conn
      }
    }
    return undefined
  }

  // ---- junction control -------------------------------------------------------------------------

  light = (c: ConnSeg) => (c.signal ? this.live.get(c.signal.id)?.light(c.id, this.time) ?? lightAt(c.signal, c.id, this.time) : undefined)

  private readonly senses: Senses = {
    lane: (lane) => {
      const seen = new Set<Vehicle>()
      let [stopped, moving, near, stood] = [0, 0, false, 0]
      for (const c of lane.out) {
        const count = (veh: Vehicle, d: number) => {
          if (d < 0 || d > SENSOR || seen.has(veh)) return
          seen.add(veh)
          if (veh.v < 2) stopped++
          else moving++
          if (d < 5 + 2.5 * veh.v) near = true
          if (d < STOP_SHORT + 1) stood = Math.max(stood, veh.waiting)
        }
        for (const { veh, d } of this.approaching[c.i]) count(veh, d)
        for (const { veh, start } of this.active[c.i]) count(veh, start - veh.odo)
      }
      return { stopped, moving, near, stood }
    },
    // How much of the first stretch of a road is taken by cars that are hardly moving.
    full: (lane) => {
      const reach = Math.min(60, lane.path.length)
      return Math.min(1, this.slots[lane.i].reduce((t, q) => t + (q.s < reach && q.veh.v < 2 ? q.veh.length + 2 : 0), 0) / reach)
    },
  }

  /** Right-of-way rank right now; 0 = may not go at all. */
  private rank(c: ConnSeg): number {
    switch (c.control.kind) {
      case 'free': return 3
      case 'yield': return 2
      case 'stop': return 1
      case 'signal': {
        const { light } = this.light(c)!
        return light === 'green' ? 3 : light === 'permissive' ? 2 : 0
      }
    }
  }

  /** On yellow or red, anyone who can still stop before the line gives up the claim. */
  private releaseClaims() {
    for (const v of this.vehicles) {
      const k = v.claims.findIndex((c) => c.start > v.odo && !c.finishing && c.conn.signal && this.rank(c.conn) === 0)
      if (k < 0) continue
      const { conn, start } = v.claims[k]
      const room = start - v.odo - STOP_SHORT
      const { light, left } = this.light(conn)!
      const stopFrom = (b: number) => v.v * DT + (v.v * v.v) / (2 * b) <= room
      const arrives = travelTime(start - v.odo, v.v, 1, Math.max(v.v, 0.1))
      const makesIt = light === 'yellow' && arrives < left - 0.5
      // A queue can hold a car with its nose between the stopping point and the line. It stays put too.
      const held = v.v * DT + (v.v * v.v) / (v.v < 0.5 ? 2 * HARD_BRAKE : 6) <= start - v.odo
      if (held || stopFrom(3) || (!makesIt && stopFrom(HARD_BRAKE))) {
        for (const c of v.claims.splice(k)) this.drop(c)
      }
    }
  }

  private drop(c: Claim) {
    const list = this.active[c.conn.i]
    list.splice(list.indexOf(c), 1)
  }

  private makeClaims() {
    for (const v of this.vehicles) {
      v.exitFull = false
      if (v.change) continue
      // Several short segments may fit inside one braking distance.
      for (let guard = 0; guard < 4; guard++) {
        const next = this.nextLine(v)
        if (!next) break
        const { conn, d } = next
        if (conn.control.kind === 'stop' && v.stoppedAt === undefined) {
          if (d < STOP_SHORT + 1 && v.v < 0.3) v.stoppedAt = this.time
          break
        }
        if (d > (v.v * v.v) / (2 * COMFORT_BRAKE) + v.v + 5) break
        if (!this.mayGo(v, conn, d)) {
          v.waiting += DT
          if (this.hasTurn(v) && this.rank(conn) > 0 && (v.held += DT) >= 20) v.shutOut = v.held = 0
          break
        }
        const claim = { veh: v, conn, order: this.order++, start: v.odo + d, finishing: this.mayFinish(conn, d) }
        v.claims.push(claim)
        this.active[conn.i].push(claim)
        v.stoppedAt = undefined
        v.waiting = v.shutOut = v.held = 0
      }
    }
  }

  /** A driver who waited at the line to turn across traffic may complete the turn on yellow. */
  private mayFinish(conn: ConnSeg, d: number): boolean {
    if (d > STOP_SHORT + 1 || !conn.signal?.phases.some((p) => p.permissive?.includes(conn.id))) return false
    const { light, left } = this.light(conn)!
    return light === 'yellow' && left > 1.6
  }

  private mayGo(v: Vehicle, conn: ConnSeg, d: number): boolean {
    const rank = this.mayFinish(conn, d) ? 2 : this.rank(conn)
    if (rank === 0) return false
    if (!this.firstInLine(v, conn)) return false
    if (!this.loopHasRoom(v, conn)) {
      v.exitFull = true
      return false
    }

    const { accel, speedFactor } = v.driver
    const laneSpeed = conn.from.speed * speedFactor
    const toLine = travelTime(d, v.v, accel, laneSpeed)
    const lineSpeed = Math.min(conn.speed, Math.sqrt(v.v * v.v + 2 * accel * Math.max(0, d)))
    const into = (s: number) => toLine + travelTime(s, lineSpeed, accel, conn.speed)
    const isRoom = this.exitHasRoom(v, conn)
    const letIn = this.isLetIn(v, conn)

    for (const x of conn.crossings) {
      // Whoever already holds a conflicting claim must be out of the way by the time I get there.
      for (const c of this.active[x.other.i]) {
        if (c.veh === v) continue // my own rear, still leaving the last junction
        const left = c.start + x.theirs[1] + c.veh.length - c.veh.odo
        if (left <= 0) continue
        const clear = travelTime(left, c.veh.v, c.veh.driver.accel, x.other.speed)
        if (clear > into(x.mine[0])) return false
      }
      const theirRank = this.rank(x.other)
      // Someone stuck at a sign for most of a minute is let in by drivers who can still slow down gently.
      if (!letIn && theirRank && theirRank <= rank && this.approaching[x.other.i].some((o) => o.d < STOP_SHORT + 1 && !o.veh.exitFull && this.isLetIn(o.veh, x.other))) return false
      if (theirRank < rank) continue
      for (const o of this.approaching[x.other.i]) {
        if (o.veh === v || o.veh.exitFull || this.isBoxedIn(o.veh, x.other, rank)) continue
        // After a long stand-off at signs, someone gets waved through.
        if (conn.control.kind !== 'signal' && v.waiting > 20 && o.veh.v < 0.5) continue
        if (theirRank === rank) {
          // Equals go in order of arrival at the stop line.
          if (o.veh.stoppedAt !== undefined && v.stoppedAt !== undefined && o.veh.stoppedAt < v.stoppedAt) {
            if (this.exitHasRoom(o.veh, x.other)) return false
          }
          continue
        }
        if (letIn) continue
        // Gap acceptance: be gone, with a margin, before a priority vehicle arrives.
        const patience = Math.max(0.6, 1.8 - v.waiting / 40)
        const theirs = travelTime(o.d + x.theirs[0], o.veh.v, 1, x.other.from.speed * o.veh.driver.speedFactor)
        if (theirs < into(x.mine[1] + v.length) + patience) return false
      }
    }
    if (!isRoom) {
      v.exitFull = true
      if (d < STOP_SHORT + 1) v.shutOut += DT
      return false
    }
    // Streams into a full road take turns: whoever keeps missing out at the line goes next.
    return !this.feeding(conn.to).some((c) => c !== conn && (this.rank(c) > 0 || c.signal === conn.signal) && this.approaching[c.i].some((o) =>
      o.d < STOP_SHORT + 1 && this.hasTurn(o.veh) && o.veh.shutOut > v.shutOut))
  }

  /** Stuck behind a car that is itself waiting to give way, so no threat to anyone. */
  private isBoxedIn(v: Vehicle, conn: ConnSeg, rank: number): boolean {
    if (v.v > 0.5 || v.seg !== conn.from) return false
    for (const q of this.slots[v.seg.i]) {
      if (q.s <= v.s || q.veh.claims.some((c) => c.conn.from === conn.from)) continue
      const next = this.nextLine(q.veh)
      if (q.veh.v < 0.5 && (!next || next.d < 6) && (!next || this.rank(next.conn) <= rank)) return true
    }
    return false
  }

  private firstInLine(v: Vehicle, conn: ConnSeg): boolean {
    for (let seg = v.seg, s = v.s; ; s = -1) {
      const ahead = this.slots[seg.i].find((q) => q.veh !== v && q.s >= s)
      if (ahead) return ahead.veh.claims.some((c) => c.conn.from === conn.from) || (seg.kind === 'conn' && ahead.veh.seg !== seg)
      if (seg === conn.from) return true
      if (seg.kind === 'conn') {
        // Someone with an earlier claim into the same lane will be in front of me there, so asks first.
        const mine = v.claims.find((c) => c.conn === seg)
        for (const list of this.incoming(seg.to)) {
          for (const c of list) {
            if (mine && c.veh !== v && c.order < mine.order && c.conn !== seg && c.veh.odo < c.start + c.conn.path.length
              && !c.veh.claims.some((q) => q.conn.from === c.conn.to)) return false
          }
        }
        seg = seg.to
      }
      else {
        const p = this.plan(v, seg)
        if (p?.do !== 'take') return false
        seg = p.conn
      }
    }
  }

  /**
   * For the last 15 s of every minute spent waiting at a sign; the limit keeps priority traffic moving if it does
   * not help. At a signal, once a turn across traffic has missed every gap for two minutes.
   */
  private isLetIn = (v: Vehicle, conn: ConnSeg) =>
    v.v < 0.5 && (conn.control.kind === 'signal' ? v.waiting > 120 && this.light(conn)!.light === 'permissive' : v.waiting % 60 > 45)

  /** The limit keeps a driver who is blocked by something else as well from holding everyone up. */
  private hasTurn = (v: Vehicle) => v.v < 0.5 && v.shutOut > 15

  /** Nobody joins a loop if that could leave every part of it full, each car waiting for the next to move. */
  private loopHasRoom(v: Vehicle, conn: ConnSeg): boolean {
    const { loop } = conn.to
    if (!loop || loop.includes(conn.from)) return true
    const stays = (q: Vehicle, l: LaneSeg) => {
      const p = this.plan(q, l)
      return p?.do === 'take' ? loop.includes(p.conn.to) : p?.do === 'change'
    }
    if (!stays(v, conn.to)) return true
    return loop.some((l) => l !== conn.to && !this.slots[l.i].some((q) => stays(q.veh, l))
      && !this.incoming(l).some((list) => list.some((c) => c.veh !== v && c.start + c.conn.path.length > c.veh.odo && stays(c.veh, l))))
  }

  /** Never enter a junction without somewhere to stop beyond it. */
  private exitHasRoom(v: Vehicle, conn: ConnSeg): boolean {
    if (!conn.crossings.length) return true
    let room = Infinity
    const last = this.slots[conn.to.i][0]
    if (last) room = last.s - last.veh.length + last.veh.v * 3
    // Where the road ends in a queue, count on everyone ahead stopping in it, however fast they move now.
    const { length } = conn.to.path
    const queues = length >= SHORTEST && conn.to.out.some((c) => c.control.kind !== 'free')
    if (queues) {
      const store = length - STOP_SHORT - this.slots[conn.to.i].reduce((t, q) => t + q.veh.length + q.veh.driver.gap, 0)
      room = Math.min(room, last ? Math.max(store, last.s - last.veh.length) : store)
    }
    if (queues || length >= 40) {
      for (const list of this.incoming(conn.to)) {
        for (const c of list) if (c.veh !== v && c.start + c.conn.path.length > c.veh.odo) room -= c.veh.length + c.veh.driver.gap
      }
    }
    if (room < v.length + v.driver.gap) return false
    // A road too short to wait on is only a stepping stone: there must be room beyond it as well.
    if (length >= SHORTEST) return true
    const p = this.plan(v, conn.to)
    return p?.do !== 'take' || this.exitHasRoom(v, p.conn)
  }

  private into = new Map<LaneSeg, ConnSeg[]>()
  private incoming(l: LaneSeg): Claim[][] {
    return this.feeding(l).map((c) => this.active[c.i])
  }
  private feeding(l: LaneSeg): ConnSeg[] {
    let conns = this.into.get(l)
    if (!conns) this.into.set(l, (conns = [...this.net.conns.values()].filter((c) => c.to === l)))
    return conns
  }

  // ---- car following ----------------------------------------------------------------------------

  /** Nearest vehicle ahead along the route, including siblings that have not yet peeled away. */
  private leader(v: Vehicle, seg: Seg = v.seg, s: number = v.s): Leader | undefined {
    let best: Leader | undefined
    const consider = (veh: Vehicle, gap: number) => {
      if (veh !== v && (!best || gap < best.gap)) best = { veh, gap }
    }
    let base = -s // distance from my front to the start of seg
    for (let first = true; base < LOOKAHEAD; first = false) {
      if (seg.kind === 'conn') {
        for (const { other, until } of seg.siblings) {
          for (const c of this.active[other.i]) {
            const front = c.veh.odo - c.start
            const ahead = front > -base || (front === -base && c.veh.id < v.id)
            if (front > 0 && ahead && front - c.veh.length < until) consider(c.veh, base + front - c.veh.length)
          }
        }
      }
      for (const q of this.slots[seg.i]) {
        if (q.veh === v) continue
        if (first && (q.s < s || (q.s === s && q.veh.id > v.id))) continue
        consider(q.veh, base + q.s - q.veh.length)
        break
      }
      if (best) return best
      base += seg.path.length
      if (seg.kind === 'conn') seg = seg.to
      else {
        const p = this.plan(v, seg)
        if (p?.do !== 'take') return undefined
        seg = p.conn
      }
    }
    return best
  }

  private limit = (v: Vehicle, seg: Seg) => (seg.kind === 'conn' ? seg.speed : seg.speed * v.driver.speedFactor)

  private follow(v: Vehicle, lead: Leader | undefined, limit = this.limit(v, v.seg)): number {
    const a = idm(v.v, limit, lead ? lead.gap : Infinity, lead?.veh.v ?? 0, v.driver)
    return lead ? Math.min(a, (speedBehind(lead.gap, lead.veh.v) - v.v) / DT) : a
  }

  private acceleration(v: Vehicle): number {
    const lead = this.leader(v)
    let a = this.follow(v, lead)
    if (lead) this.checkTtc(v, lead.veh, lead.gap, v.v - lead.veh.v)
    if (v.change) {
      // Still partly in the old lane, so respect whoever is ahead there too.
      const old = this.leader(v, v.change.from, this.positionOn(v, v.change.from)!)
      a = Math.min(a, this.follow(v, old))
    }
    let cap = Infinity

    // Slow for upcoming speed limits and turns; stop at the first line without a claim.
    let seg = v.seg
    let d = -v.s
    while (d < LOOKAHEAD) {
      d += seg.path.length
      let next: Seg
      if (seg.kind === 'conn') next = seg.to
      else {
        const p = this.plan(v, seg)
        if (!p || p.do === 'exit') break
        if (p.do === 'change') {
          // Halfway into this lane already: finish that change before waiting for the next one.
          const due = this.changeBy(v, p.link)
          const by = v.change && seg === v.seg ? Math.max(due, Math.min(v.s + v.change.total - v.change.done + 1, p.link.range[1] - CHANGE_MIN - 2)) : due
          cap = Math.min(cap, speedToStop(v.v, by + d - seg.path.length))
          break
        }
        next = p.conn
        if (!v.claims.some((c) => c.conn === p.conn && c.start > v.odo - 0.01)) {
          if (this.mustHold(v, p.conn, d)) cap = Math.min(cap, speedToStop(v.v, d - STOP_SHORT))
          cap = Math.min(cap, speedFor(d, this.limit(v, next), 2))
          break
        }
      }
      cap = Math.min(cap, speedFor(d, this.limit(v, next), 2))
      seg = next
    }

    // Inside a junction, wait short of every conflict still needed by an earlier claim.
    for (const mine of v.claims) {
      for (const x of mine.conn.crossings) {
        const room = mine.start + x.mine[0] - v.odo
        if (v.odo - mine.start - v.length > x.mine[1]) continue
        for (const c of this.active[x.other.i]) {
          if (c.order > mine.order || c.veh === v) continue
          const theirs = c.veh.odo - c.start
          if (theirs - c.veh.length > x.theirs[1]) continue
          if (room < -0.5) this.faults.push(`${this.time.toFixed(1)} s: ${v.id} is inside a conflict held by ${c.veh.id}`)
          cap = Math.min(cap, speedToStop(v.v, room - 0.3))
          const ttc = room / v.v
          // Where paths merge, the car ahead is being followed: what counts is the gap and how fast it closes.
          const gap = mine.start + mine.conn.path.length - v.odo - (x.other.path.length - theirs) - c.veh.length
          const follows = x.other.to === mine.conn.to && gap > 0
          if (follows) this.checkTtc(v, c.veh, gap, v.v - c.veh.v)
          else if (ttc < NEAR_MISS_TTC && theirs + c.veh.v * ttc > x.theirs[0] && theirs - c.veh.length + c.veh.v * ttc < x.theirs[1]) {
            this.addNear(v, c.veh)
          }
        }
      }
    }
    return Math.max(-MAX_BRAKE, Math.min(a, (cap - v.v) / DT))
  }

  /** The line only matters once the car is close enough to claim it. */
  private mustHold(v: Vehicle, conn: ConnSeg, d: number) {
    return conn.control.kind === 'stop' || d <= (v.v * v.v) / (2 * COMFORT_BRAKE) + v.v + 5
  }

  private checkTtc(v: Vehicle, o: Vehicle, gap: number, closing: number) {
    if (closing > 0 && gap / closing < NEAR_MISS_TTC) this.addNear(v, o)
  }

  private addNear(a: Vehicle, b: Vehicle) {
    if (this.time >= this.warmup) this.near.add(a.id < b.id ? `${a.id}-${b.id}` : `${b.id}-${a.id}`)
  }

  // ---- lane changing (MOBIL) --------------------------------------------------------------------

  /** Last point to wait for a needed gap. Staggered by side so swapping cars never sit abreast. */
  private changeBy(v: Vehicle, link: Link): number {
    const [from, to] = link.range
    // Never before there is a lane alongside to move into.
    const first = from + v.length + 1.5
    const wait = Math.max(first, to - CHANGE_MIN - 4 - (link.side === 'left' && to - from >= 30 ? 10 : 0))
    const after = this.plan(v, link.lane)
    if (after?.do !== 'change') return wait
    // Leave room to finish this change before the next one is due.
    const { path } = link.lane
    return Math.max(first, Math.min(wait, path.project(path.at(this.changeBy(v, after.link))).s - path.length + to - CHANGE_MIN - 4))
  }

  private changeLanes() {
    for (const v of this.vehicles) {
      const { seg } = v
      if (seg.kind !== 'lane' || v.change || !seg.sides.length || v.claims.some((c) => c.start > v.odo)) continue
      const plan = this.plan(v, seg)
      if (plan?.do === 'change') {
        this.tryChange(v, seg, plan.link, true)
      } else if (plan && this.time - v.lastChange > 5 && Math.round(this.time / DT) % 5 === v.id % 5) {
        for (const link of seg.sides) {
          const there = this.plan(v, link.lane)
          if (there && there.do === plan.do && there.cost < plan.cost + 30 && this.tryChange(v, seg, link, false)) break
        }
      }
    }
  }

  private tryChange(v: Vehicle, from: LaneSeg, link: Link, needed: boolean): boolean {
    const { lane, range } = link
    if (v.s < range[0] || v.s > range[1]) return false
    const s = lane.path.project(from.path.at(v.s)).s
    const after = this.plan(v, lane)
    const room = Math.min(range[1] - v.s - 2, lane.path.length - s - 2, after?.do === 'change' ? after.link.range[1] - CHANGE_MIN - 2.5 - s : Infinity)
    const total = Math.max(CHANGE_MIN, Math.min(2.5 * v.v, room))
    if (total > room || total < v.v * 1.2 || s < v.length) return false

    const lead = this.leader(v, lane, s)
    const list = this.slots[lane.i]
    let behind: Slot | undefined
    for (const q of list) if (q.veh !== v && q.s <= s) behind = q
    if (!behind) {
      // Someone may be coming out of the junction into this lane.
      for (const claims of this.incoming(lane)) {
        for (const c of claims) {
          const at = c.veh.odo - c.start - c.conn.path.length
          if (c.veh !== v && at < 0 && (!behind || at > behind.s)) behind = { veh: c.veh, s: at }
        }
      }
    }
    const safe = needed ? -4 : -2.5
    if (lead && lead.gap < 1) return false
    const mine = this.follow(v, lead, this.limit(v, lane))
    if (mine < safe) return false
    let theirs = 0
    let theirsNow = 0
    if (behind) {
      const gap = s - v.length - behind.s
      // Two cars standing still, each wanting the other's lane, would otherwise wait for good over a few centimetres.
      const still = needed && v.waiting > STUCK && v.v < 0.3 && behind.veh.v < 0.3
      if (gap < (still ? 0.5 : 1)) return false
      theirs = this.follow(behind.veh, { veh: v, gap }, this.limit(behind.veh, lane))
      if (theirs < safe && !still) return false
      theirsNow = this.follow(behind.veh, behind.s < 0 ? this.leader(behind.veh) : this.leader(behind.veh, lane, behind.s), this.limit(behind.veh, lane))
    }
    if (!needed) {
      const now = this.follow(v, this.leader(v))
      if (mine - now + 0.3 * (theirs - theirsNow) < 0.3) return false
    }
    v.change = { from, done: 0, total }
    if (needed) v.waiting = 0
    v.lastChange = this.time
    v.seg = lane
    v.s = s
    v.trail = []
    this.insert(lane, { veh: v, s })
    this.yieldPlace(v, lane, lane.path.length - s)
    return true
  }

  /** Cars now queued behind a car that merged in front of them may no longer go first at the line. */
  private yieldPlace(v: Vehicle, lane: LaneSeg, d: number) {
    for (const conn of lane.out) {
      for (const c of [...this.active[conn.i]]) {
        if (c.veh === v || c.start - c.veh.odo <= d) continue
        for (const lost of c.veh.claims.splice(c.veh.claims.indexOf(c))) this.drop(lost)
      }
    }
  }

  /** The driver behind a merging car eases off, within comfort, to open a gap. */
  private cooperate() {
    for (const v of this.vehicles) {
      if (v.seg.kind !== 'lane' || v.change) continue
      const plan = this.plan(v, v.seg)
      if (plan?.do !== 'change' || v.s < plan.link.range[0] || v.s > plan.link.range[1]) continue
      const s = plan.link.lane.path.project(v.seg.path.at(v.s)).s
      let behind: Slot | undefined
      for (const q of this.slots[plan.link.lane.i]) if (q.s < s) behind = q
      if (v.v < 0.3 && (v.waiting += DT) > STUCK) {
        this.makeWay(v, plan.link.lane, s)
        continue
      }
      if (!behind) continue
      const gap = s - v.length - behind.s
      // Too close to help by stopping: carry on and let the merging car slot in behind.
      if (gap > 1.5) behind.veh.a = Math.min(behind.veh.a, Math.max(-2, idm(behind.veh.v, this.limit(behind.veh, plan.link.lane), gap, v.v, behind.veh.driver)))
    }
  }

  /** For a car stuck between lanes, the first driver who can still stop gently does, even one yet to reach this road. */
  private makeWay(v: Vehicle, lane: LaneSeg, s: number) {
    const line = this.slots[lane.i].filter((q) => q.s < s).map((q) => ({ veh: q.veh, gap: s - v.length - q.s }))
    for (const conn of this.feeding(lane)) {
      for (const c of this.active[conn.i]) if (c.veh.odo < c.start + conn.path.length) line.push({ veh: c.veh, gap: s - v.length + c.start + conn.path.length - c.veh.odo })
    }
    let best: { veh: Vehicle; gap: number } | undefined
    for (const q of line) if (q.veh !== v && q.gap > 1.5 + (q.veh.v * q.veh.v) / 4 && (!best || q.gap < best.gap)) best = q
    if (best) best.veh.a = Math.min(best.veh.a, Math.max(-2.5, idm(best.veh.v, this.limit(best.veh, lane), best.gap, 0, best.veh.driver)))
  }

  // ---- motion -----------------------------------------------------------------------------------

  private move() {
    const stay: Vehicle[] = []
    for (const v of this.vehicles) {
      // Slowing for a tight turn is delay too, so designs with sharp curves gain nothing.
      const free = (v.seg.kind === 'conn' ? v.seg.from : v.seg).desired * v.driver.speedFactor
      v.v = Math.max(0, v.v + v.a * DT)
      const dx = v.v * DT
      v.s += dx
      v.odo += dx
      v.delay += DT * Math.max(0, 1 - v.v / free)
      if (v.change && (v.change.done += dx) >= v.change.total - 0.5) v.change = undefined
      let gone = false
      while (v.s >= v.seg.path.length) {
        let next: Seg
        if (v.seg.kind === 'conn') next = v.seg.to
        else {
          const p = this.plan(v, v.seg)
          if (p?.do === 'exit') {
            gone = true
            break
          }
          const claim = p?.do === 'take' && v.claims.find((c) => c.conn === p.conn && c.start > v.odo - dx - 0.02)
          if (!claim) {
            this.faults.push(`${this.time.toFixed(1)} s: ${v.id} reached the end of ${v.seg.id} without a right to go`)
            v.s = v.seg.path.length - 1e-6
            v.v = 0
            break
          }
          next = claim.conn
          this.onCross?.(v, claim.conn)
        }
        v.s -= v.seg.path.length
        v.trail.unshift(v.seg)
        if (v.trail.length > 4) v.trail.pop()
        v.seg = next
      }
      while (v.claims.length && v.odo - v.length > v.claims[0].start + v.claims[0].conn.path.length) this.drop(v.claims.shift()!)
      if (!gone) stay.push(v)
      else {
        for (const c of v.claims) this.drop(c)
        if (this.time >= this.warmup) this.exits++
        if (this.counts(v.id)) {
          this.finished++
          this.delayDone += v.delay
        }
      }
    }
    this.vehicles = stay
  }

  // ---- where things are, for drawing and for checking --------------------------------------------

  /** Pose of a point `back` metres behind the front bumper. */
  private poseAt(v: Vehicle, back: number): Pose {
    let s = v.s - back
    let seg = v.seg
    for (const prev of v.trail) {
      if (s >= 0) break
      seg = prev
      s += seg.path.length
    }
    const p = seg.path.at(s)
    if (!v.change) return p
    const from = v.change.from.path
    const f = Math.min(1, v.change.done / v.change.total)
    const w = f * f * (3 - 2 * f)
    const q = from.at(from.project(p).s)
    return { x: q.x + (p.x - q.x) * w, y: q.y + (p.y - q.y) * w, h: p.h }
  }

  /** Vehicle footprint and bridge level. */
  /** Cars standing inside each other right now. Only possible where a layout's lanes themselves overlap. */
  clashes(): [Vehicle, Vehicle][] {
    const b = this.vehicles.map((v) => ({ v, ...this.body(v) }))
    const out: [Vehicle, Vehicle][] = []
    for (let i = 0; i < b.length; i++) {
      for (let j = i + 1; j < b.length; j++) {
        if (Math.abs(b[i].x - b[j].x) > 6 || Math.abs(b[i].y - b[j].y) > 6) continue
        if (Math.abs(b[i].level - b[j].level) < 0.5 && boxesOverlap(b[i], b[j])) out.push([b[i].v, b[j].v])
      }
    }
    return out
  }

  body(v: Vehicle): Box & { level: number } {
    const f = this.poseAt(v, 0)
    const r = this.poseAt(v, v.length)
    const h = Math.atan2(f.y - r.y, f.x - r.x)
    return {
      x: (f.x + r.x) / 2, y: (f.y + r.y) / 2,
      h: Number.isFinite(h) ? wrap(h) : f.h,
      len: v.length, wid: CAR_WIDTH,
      level: v.seg.zAt(v.s),
    }
  }
}
