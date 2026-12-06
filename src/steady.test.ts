import {describe, expect, it} from 'vitest';
import {standsStill, type Look} from './ui/steady.ts';
import type {Bounds} from './ui/snapshot.ts';

/** A banner 89 points tall whose top edge is at `top`. */
const banner = (top: number): Bounds => [12, top, 378, top + 89];
/** A read sent at `sent` ms that took `took` ms to answer. */
const look = (sent: number, top: number | undefined, took = 70): Look => ({sent, answered: sent + took, ...(top === undefined ? {} : {b: banner(top)})});

describe('whether a target stands still', () => {
  it('does not count a read the runner answered from its cache of the tree before as a second look', () => {
    // A wait finds the banner on its way in; the press reads 6 ms after that answer and once more at once: the runner
    // hands back the same tree three times (the banner was at 283 then and rests at 55).
    const looks = [look(0, undefined), look(300, 283, 84), look(390, 283, 12), look(402, 283, 0)];
    expect(standsStill(looks, 402)).toBe(false);
  });

  it('does not take two reads either side of a spring turning point for standing still', () => {
    // Swinging past its rest to 320 and back: the reads before and after the peak are at the same height.
    const looks = [look(0, 300), look(150, 320), look(300, 320)];
    expect(standsStill(looks, 380)).toBe(false);
    expect(standsStill([...looks, look(450, 250)], 530)).toBe(false);
  });

  it('stands still after three separate reads over a quarter second agree', () => {
    const looks = [look(0, 140), look(150, 56), look(300, 55), look(450, 55)];
    expect(standsStill(looks, 530)).toBe(true);
    // Only two of them over 150 ms: not yet.
    expect(standsStill(looks.slice(0, 3), 380)).toBe(false);
  });

  it('lets a target settle by an eighth of its smaller side and still count as standing still, by 2 points at least', () => {
    // An 89-point banner settling by a few points either side of its rest.
    expect(standsStill([look(0, 58), look(150, 51), look(300, 55)], 380)).toBe(true);
    const control = (side: number) => (sent: number, y: number): Look => ({sent, answered: sent + 70, b: [16, y, 16 + side, y + side]});
    const button = control(44);
    expect(standsStill([button(0, 100), button(150, 107), button(300, 100)], 380)).toBe(false);
    expect(standsStill([button(0, 104), button(150, 96), button(300, 100)], 380)).toBe(true);
    const dot = control(8);
    expect(standsStill([dot(0, 100), dot(150, 103), dot(300, 100)], 380)).toBe(false);
    expect(standsStill([dot(0, 102), dot(150, 98), dot(300, 100)], 380)).toBe(true);
  });

  it('starts over after a gap: reads far apart do not show what happened between them', () => {
    expect(standsStill([look(0, 55), look(1000, 55), look(1150, 55)], 1230)).toBe(false);
    // And an old run is not taken for now.
    expect(standsStill([look(0, 55), look(150, 55), look(300, 55)], 2000)).toBe(false);
  });

  it('starts over where the target was missing', () => {
    expect(standsStill([look(0, 55), look(150, undefined), look(300, 55), look(450, 55)], 530)).toBe(false);
  });
});
