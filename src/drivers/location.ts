// A simulated location for a device: one point, or a route travelled at a speed. Simulators move along a route by
// themselves (`simctl location start`); an emulator and a browser get one point after another from the daemon.

export type LatLon = {lat: number; lon: number};
export type LocationRequest = {kind: 'set'; at: LatLon} | {kind: 'route'; points: LatLon[]; speed: number} | {kind: 'clear'};

/** Metres per second a route is travelled at when the request names no speed (a car in town). */
export const DEFAULT_SPEED = 20;
/** How often a point of a route is sent to a device the daemon moves. */
export const ROUTE_TICK_MS = 1000;

const point = (s: string): LatLon => {
  const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(s.trim());
  const lat = Number(m?.[1]);
  const lon = Number(m?.[2]);
  if (!m || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Error(`not a point: ${s} (latitude,longitude in degrees, like 52.52,13.405)`);
  return {lat, lon};
};

/**
 * `52.52,13.405` · `route 52.52,13.405 52.51,13.39 … [speed=<m/s>]` · `clear`.
 */
export const parseLocation = (value: string): LocationRequest => {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (words[0] === 'clear') return {kind: 'clear'};
  if (words[0] === 'route') {
    const speedWord = words.find(w => w.startsWith('speed='));
    const speed = speedWord ? Number(speedWord.slice(6)) : DEFAULT_SPEED;
    if (!(speed > 0)) throw new Error(`not a speed: ${speedWord} (metres per second)`);
    const points = words.slice(1).filter(w => w !== speedWord).map(point);
    if (points.length < 2) throw new Error('a route needs two points or more: route 52.52,13.405 52.51,13.39 [speed=20]');
    return {kind: 'route', points, speed};
  }
  if (words.length === 1) return {kind: 'set', at: point(words[0]!)};
  throw new Error('location <lat>,<lon> | route <lat>,<lon> <lat>,<lon>… [speed=<m/s>] | clear');
};

const R = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Metres between two points along the surface. */
export const metres = (a: LatLon, b: LatLon): number => {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

/** Where a route travelled at `speed` m/s is after `ms`, and whether it has ended there. */
export const along = (points: LatLon[], speed: number, ms: number): {at: LatLon; done: boolean} => {
  let left = (speed * ms) / 1000;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const d = metres(a, b);
    if (left <= d) {
      const f = d ? left / d : 1;
      return {at: {lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f}, done: false};
    }
    left -= d;
  }
  return {at: points[points.length - 1]!, done: true};
};

/** A route's length and how long it takes, for the answer. */
export const routeSummary = (points: LatLon[], speed: number): string => {
  const total = points.slice(1).reduce((s, p, i) => s + metres(points[i]!, p), 0);
  return `${points.length} points, ${total >= 1000 ? `${(total / 1000).toFixed(1)} km` : `${Math.round(total)} m`} at ${speed} m/s, ${Math.round(total / speed)} s`;
};

/**
 * Moves devices along routes, one point a tick, for devices that take one point at a time. A new request for a
 * device stops the route it was on.
 */
export class RouteMover {
  readonly #timers = new Map<string, ReturnType<typeof setInterval>>();

  start(key: string, points: LatLon[], speed: number, send: (at: LatLon) => Promise<unknown>, tickMs = ROUTE_TICK_MS) {
    this.stop(key);
    const t0 = Date.now();
    void send(points[0]!).catch(() => undefined);
    const timer = setInterval(() => {
      const {at, done} = along(points, speed, Date.now() - t0);
      void send(at).catch(() => undefined);
      if (done) this.stop(key);
    }, tickMs);
    timer.unref?.();
    this.#timers.set(key, timer);
  }

  stop(key: string) {
    const t = this.#timers.get(key);
    if (t) clearInterval(t);
    this.#timers.delete(key);
  }

  moving(key: string) {
    return this.#timers.has(key);
  }

  stopAll() {
    for (const k of [...this.#timers.keys()]) this.stop(k);
  }
}
