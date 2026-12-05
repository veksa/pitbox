import {describe, expect, it, vi} from 'vitest';
import {along, metres, parseLocation, routeSummary, RouteMover} from './drivers/location.ts';

describe('simulated location', () => {
  it('reads a point, a route with its speed, and clear', () => {
    expect(parseLocation('52.52,13.405')).toEqual({kind: 'set', at: {lat: 52.52, lon: 13.405}});
    expect(parseLocation('route 0,0 0,1 speed=10')).toEqual({kind: 'route', points: [{lat: 0, lon: 0}, {lat: 0, lon: 1}], speed: 10});
    expect(parseLocation('route 0,0 0,1')).toMatchObject({speed: 20});
    expect(parseLocation('clear')).toEqual({kind: 'clear'});
    expect(() => parseLocation('route 0,0')).toThrow(/two points or more/);
    expect(() => parseLocation('95,0')).toThrow(/not a point/);
    expect(() => parseLocation('route 0,0 0,1 speed=fast')).toThrow(/not a speed/);
  });

  it('travels a route at its speed and stops at its end', () => {
    const route = [{lat: 0, lon: 0}, {lat: 0, lon: 0.01}, {lat: 0.01, lon: 0.01}];
    const leg = metres(route[0]!, route[1]!);
    expect(Math.round(leg)).toBe(1112);
    const half = along(route, 10, (leg / 2 / 10) * 1000);
    expect(half.at.lon).toBeCloseTo(0.005, 6);
    expect(half.done).toBe(false);
    expect(along(route, 10, (leg / 10) * 1000 + 50_000).at.lat).toBeCloseTo(0.0045, 3);
    expect(along(route, 10, 1e9)).toEqual({at: route[2], done: true});
    expect(routeSummary(route, 10)).toBe('3 points, 2.2 km at 10 m/s, 222 s');
  });

  it('sends a point a tick and stops on its own at the end, or when a new request comes', async () => {
    vi.useFakeTimers();
    try {
      const sent: number[] = [];
      const mover = new RouteMover();
      mover.start('emulator-5554', [{lat: 0, lon: 0}, {lat: 0, lon: 0.001}], 50, async at => void sent.push(at.lon), 1000);
      expect(sent).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sent[1]).toBeCloseTo(0.00045, 5);
      await vi.advanceTimersByTimeAsync(5000);
      expect(sent.at(-1)).toBe(0.001);
      expect(mover.moving('emulator-5554')).toBe(false);
      mover.start('emulator-5554', [{lat: 0, lon: 0}, {lat: 0, lon: 1}], 1, async () => undefined);
      mover.stop('emulator-5554');
      expect(mover.moving('emulator-5554')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
