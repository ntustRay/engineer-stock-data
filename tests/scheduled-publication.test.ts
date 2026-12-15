import { expect, it } from 'bun:test';
import { planPublication } from '../src/scheduled-publication.js';

it('checks actual history during overnight recovery, even after a newer publication', () => {
  const overnight = new Date('2026-11-27T23:35:00Z');
  expect(planPublication('overnight', undefined, overnight)).toEqual({
    targetDate: '2026-11-27',
    recovery: true,
    deferPending: true,
  });
  expect(
    planPublication('final-recovery', undefined, overnight).deferPending,
  ).toBe(false);
});
it('requires today’s close at the evening attempt, even when yesterday was published', () => {
  const evening = new Date('2026-11-27T11:10:00Z');
  expect(planPublication('evening', undefined, evening)).toEqual({
    targetDate: '2026-11-27',
    recovery: false,
    deferPending: true,
  });
  expect(
    planPublication('push', undefined, evening).targetDate,
  ).toBeUndefined();
});
it('retains the previous session if the last recovery runner starts after the next close', () => {
  const delayed = new Date('2026-11-25T07:00:00Z');
  expect(planPublication('final-recovery', undefined, delayed).targetDate).toBe(
    '2026-11-24',
  );
});
it('preserves strict manual targets and ordinary unscheduled builds', () => {
  const now = new Date('2026-11-27T11:10:00Z');
  expect(planPublication('overnight', '2026-11-25', now)).toEqual({
    targetDate: '2026-11-25',
    recovery: false,
    deferPending: false,
  });
  expect(planPublication(undefined, undefined, now).deferPending).toBe(false);
});
