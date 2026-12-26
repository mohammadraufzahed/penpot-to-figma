import { expect, it } from 'vitest';
import { estimateSeconds, newProfile, RollingRate } from '../src/shared/performance';

it('drops an old burst from the rolling rate and stops predicting when idle', () => {
  const rate = new RollingRate();
  rate.sample(0, 0);
  rate.sample(1, 200);
  for (let i = 2; i <= 11; i++) rate.sample(i, 200 + (i - 1) * 10);
  expect(rate.sample(11, 300)).toBe(10);
  expect(rate.sample(21, 300)).toBe(0);
  expect(estimateSeconds(50, 0)).toBe(0);
});

it('predicts more time for remaining text than rectangles after observing the same import', () => {
  const profile = newProfile();
  profile.completed = [50, 50, 0, 0];
  profile.layerMs = [500, 4500, 0, 0];
  expect(estimateSeconds(100, 20, [50, 150, 0, 0], profile)).toBeGreaterThan(8);
  expect(estimateSeconds(100, 20, [150, 50, 0, 0], profile)).toBeLessThan(2);
  expect(estimateSeconds(100, 20, [50, 50, 100, 0], profile)).toBe(5);
});
