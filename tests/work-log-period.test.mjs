import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lastCompletedPeriod,
  nextPeriod,
  nextSendAt,
  localToUtcMs,
  localParts,
  isIanaTimeZone,
} from '../lib/work-log.mjs';

const LA = 'America/Los_Angeles';

test('timezone validation accepts IANA names and rejects garbage', () => {
  assert.equal(isIanaTimeZone('America/Los_Angeles'), true);
  assert.equal(isIanaTimeZone('UTC'), true);
  assert.equal(isIanaTimeZone('Europe/Berlin'), true);
  assert.equal(isIanaTimeZone('Not/AZone'), false);
  assert.equal(isIanaTimeZone(''), false);
});

test('local wall time across DST: nonexistent -> next valid minute, repeated -> first occurrence', () => {
  // 2026-03-08 02:00 America/Los_Angeles springs forward to 03:00.
  const spring = localToUtcMs({ year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 }, LA);
  assert.equal(new Date(spring).toISOString(), '2026-03-08T10:00:00.000Z');
  assert.deepEqual(localParts(spring, LA), {
    year: 2026, month: 3, day: 8, hour: 3, minute: 0, second: 0,
  });

  // 2026-11-01 01:30 occurs twice (PDT then PST); the first occurrence is 08:30Z.
  const fall = localToUtcMs({ year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 }, LA);
  assert.equal(new Date(fall).toISOString(), '2026-11-01T08:30:00.000Z');
  assert.deepEqual(localParts(fall, LA), {
    year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0,
  });
});

test('daily period: UTC and a 23-hour DST day', () => {
  const utc = lastCompletedPeriod('daily', 'UTC', Date.parse('2026-12-30T15:35:00Z'));
  assert.equal(utc.period_start, '2026-12-29T00:00:00.000Z');
  assert.equal(utc.period_end, '2026-12-30T00:00:00.000Z');

  const dst = lastCompletedPeriod('daily', LA, Date.parse('2026-03-09T12:00:00Z'));
  assert.equal(dst.period_start, '2026-03-08T08:00:00.000Z'); // 00:00 PST
  assert.equal(dst.period_end, '2026-03-09T07:00:00.000Z');   // 00:00 PDT
  assert.equal(dst.end_ms - dst.start_ms, 23 * 60 * 60 * 1000);
});

test('weekly period: Monday to Monday in the schedule timezone, across DST', () => {
  const utc = lastCompletedPeriod('weekly', 'UTC', Date.parse('2026-12-30T15:35:00Z'));
  assert.equal(utc.period_start, '2026-12-21T00:00:00.000Z');
  assert.equal(utc.period_end, '2026-12-28T00:00:00.000Z');

  const la = lastCompletedPeriod('weekly', LA, Date.parse('2026-12-30T15:35:00Z'));
  assert.equal(la.period_start, '2026-12-21T08:00:00.000Z');
  assert.equal(la.period_end, '2026-12-28T08:00:00.000Z');

  // Week containing the 2026-03-08 spring-forward: 167 hours.
  const dst = lastCompletedPeriod('weekly', LA, Date.parse('2026-03-09T12:00:00Z'));
  assert.equal(dst.period_start, '2026-03-02T08:00:00.000Z');
  assert.equal(dst.period_end, '2026-03-09T07:00:00.000Z');
  assert.equal(dst.end_ms - dst.start_ms, 167 * 60 * 60 * 1000);
});

test('monthly period: previous calendar month in the schedule timezone', () => {
  const utc = lastCompletedPeriod('monthly', 'UTC', Date.parse('2026-12-30T15:35:00Z'));
  assert.equal(utc.period_start, '2026-11-01T00:00:00.000Z');
  assert.equal(utc.period_end, '2026-12-01T00:00:00.000Z');

  const la = lastCompletedPeriod('monthly', LA, Date.parse('2026-03-15T12:00:00Z'));
  assert.equal(la.period_start, '2026-02-01T08:00:00.000Z');
  assert.equal(la.period_end, '2026-03-01T08:00:00.000Z');
});

test('quarterly period: previous calendar quarter in the schedule timezone', () => {
  const utc = lastCompletedPeriod('quarterly', 'UTC', Date.parse('2026-12-30T15:35:00Z'));
  assert.equal(utc.period_start, '2026-07-01T00:00:00.000Z');
  assert.equal(utc.period_end, '2026-10-01T00:00:00.000Z');

  // Q1 2026 starts PST (08:00Z) and ends at Q2 start PDT (07:00Z).
  const la = lastCompletedPeriod('quarterly', LA, Date.parse('2026-05-02T12:00:00Z'));
  assert.equal(la.period_start, '2026-01-01T08:00:00.000Z');
  assert.equal(la.period_end, '2026-04-01T07:00:00.000Z');
});

test('nextPeriod advances one cadence from the stored boundary', () => {
  const dec = lastCompletedPeriod('monthly', 'UTC', Date.parse('2026-12-30T15:35:00Z'));
  const jan = nextPeriod('monthly', 'UTC', dec.end_ms);
  assert.equal(jan.period_start, '2026-12-01T00:00:00.000Z');
  assert.equal(jan.period_end, '2027-01-01T00:00:00.000Z');

  const week = lastCompletedPeriod('weekly', LA, Date.parse('2026-12-30T15:35:00Z'));
  const next = nextPeriod('weekly', LA, week.end_ms);
  assert.equal(next.period_start, '2026-12-28T08:00:00.000Z');
  assert.equal(next.period_end, '2027-01-04T08:00:00.000Z');
});

test('nextSendAt: cadence send days and DST send-time rules', () => {
  // Wednesday 2026-12-30 -> next weekly slot is Monday 2027-01-04 09:00 UTC.
  assert.equal(
    nextSendAt('weekly', '09:00', 'UTC', Date.parse('2026-12-30T15:35:00Z')),
    '2027-01-04T09:00:00.000Z',
  );
  // Daily at 09:00 when it is 08:00 -> same day; at 10:00 -> next day.
  assert.equal(
    nextSendAt('daily', '09:00', 'UTC', Date.parse('2026-12-30T08:00:00Z')),
    '2026-12-30T09:00:00.000Z',
  );
  assert.equal(
    nextSendAt('daily', '09:00', 'UTC', Date.parse('2026-12-30T10:00:00Z')),
    '2026-12-31T09:00:00.000Z',
  );
  // Monthly -> 1st; quarterly -> Jan/Apr/Jul/Oct 1.
  assert.equal(
    nextSendAt('monthly', '09:00', 'UTC', Date.parse('2026-12-30T15:35:00Z')),
    '2027-01-01T09:00:00.000Z',
  );
  assert.equal(
    nextSendAt('quarterly', '09:00', 'UTC', Date.parse('2026-12-30T15:35:00Z')),
    '2027-01-01T09:00:00.000Z',
  );

  // Nonexistent 02:30 on 2026-03-08 LA -> next valid minute 03:00 local (10:00Z).
  assert.equal(
    nextSendAt('daily', '02:30', LA, Date.parse('2026-03-07T12:00:00Z')),
    '2026-03-08T10:00:00.000Z',
  );

  // Repeated 01:30 on 2026-11-01 LA -> first occurrence (08:30Z).
  assert.equal(
    nextSendAt('daily', '01:30', LA, Date.parse('2026-10-31T12:00:00Z')),
    '2026-11-01T08:30:00.000Z',
  );
  // After the first occurrence but before the second, the next slot is the next day,
  // because a repeated local time uses the first occurrence.
  assert.equal(
    nextSendAt('daily', '01:30', LA, Date.parse('2026-11-01T09:00:00Z')),
    '2026-11-02T09:30:00.000Z',
  );
});
