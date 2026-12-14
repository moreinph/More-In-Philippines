import {
  generateDayTimeSlots,
  isSlotUnavailable,
  isDayCompletelyUnavailable,
  getAvailableSlotsForDate,
  getAllSlotsForDate,
  getAvailabilityIndicator,
  getSoonestOpenings,
  formatSlotRange,
  currentBookingWindow,
  SLOT_MINUTES,
  SLOT_GAP_MINUTES,
} from '../../components/Client/Calendar/bookingAvailability';
import type { UnavailableSlot } from '../../components/Client/Calendar/NostrCalendar';
import type { PublicHoliday } from '../../components/Calendar/holidays';

const DAY = new Date('2026-08-10T00:00:00Z'); // a Monday, no holiday
// Fixed reference "now", before any of DAY's slots start, so slot-availability
// assertions don't depend on the real wall clock (DAY itself is a fixed calendar date).
const NOW = new Date(2026, 7, 10, 7, 0, 0, 0);

const HOLIDAY: PublicHoliday = {
  date: '2026-08-10',
  localName: 'Test Holiday',
  name: 'Test Holiday',
  countryCode: 'PH',
};

function unavailable(startHour: number, endHour: number): UnavailableSlot {
  return {
    id: 1,
    lawyer_id: 1,
    client_id: null,
    start_time: new Date(2026, 7, 10, startHour, 0).toISOString(),
    end_time: new Date(2026, 7, 10, endHour, 0).toISOString(),
    status: 'booked',
    reason: null,
  };
}

describe('bookingAvailability', () => {
  describe('generateDayTimeSlots', () => {
    it('produces one slot per hour from 08:00 to 16:00', () => {
      const slots = generateDayTimeSlots(DAY);
      expect(slots).toHaveLength(9);
      expect(slots[0].display).toBe('8 AM – 8:50 AM');
      expect(slots[1].display).toBe('9 AM – 9:50 AM');
      expect(slots[8].display).toBe('4 PM – 4:50 PM');
    });

    it('runs every slot for exactly SLOT_MINUTES', () => {
      // video_conference.rs's session cap is set to this same number. A slot longer than the
      // cap would book time the room terminates before reaching, erasing its documents with it.
      for (const slot of generateDayTimeSlots(DAY)) {
        expect((slot.endTime.getTime() - slot.startTime.getTime()) / 60000).toBe(SLOT_MINUTES);
      }
    });

    it('leaves exactly SLOT_GAP_MINUTES between one slot and the next', () => {
      const slots = generateDayTimeSlots(DAY);
      for (let i = 1; i < slots.length; i += 1) {
        expect((slots[i].startTime.getTime() - slots[i - 1].endTime.getTime()) / 60000)
          .toBe(SLOT_GAP_MINUTES);
      }
    });

    it('starts every slot on the hour', () => {
      // The distinguishing property of the new cadence: 50 + 10 divides an hour exactly,
      // where the old 60 + 30 did not and alternated onto the half hour.
      for (const slot of generateDayTimeSlots(DAY)) {
        expect(slot.startTime.getMinutes()).toBe(0);
      }
    });

    it('gives each slot a distinct id', () => {
      const ids = generateDayTimeSlots(DAY).map((s) => s.id);
      expect(new Set(ids).size).toBe(ids.length);
    });
  });

  describe('isSlotUnavailable', () => {
    it('detects an overlapping unavailable slot', () => {
      const slots = generateDayTimeSlots(DAY);
      const blocked = [unavailable(8, 9)];
      expect(isSlotUnavailable(slots[0].startTime, slots[0].endTime, blocked)).toBe(true);
    });

    it('returns false when no overlap exists', () => {
      const slots = generateDayTimeSlots(DAY);
      const blocked = [unavailable(8, 9)];
      expect(isSlotUnavailable(slots[2].startTime, slots[2].endTime, blocked)).toBe(false);
    });
  });

  // A connected calendar's events keep their own times (FR-10, FR-11): they block every
  // slot they touch, even when they don't line up with the 50-minute slots.
  describe('blocks synced from a connected calendar', () => {
    const external = (start: Date, end: Date): UnavailableSlot => ({
      id: -42,
      lawyer_id: 1,
      client_id: null,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      status: 'unavailable',
      reason: null,
    });

    it('a 09:15 to 09:45 meeting blocks the 09:00 slot and no other', () => {
      const slots = generateDayTimeSlots(DAY);
      const meeting = [external(new Date(2026, 7, 10, 9, 15), new Date(2026, 7, 10, 9, 45))];
      const blocked = slots.filter((s) => isSlotUnavailable(s.startTime, s.endTime, meeting));
      expect(blocked.map((s) => s.startTime.getHours())).toEqual([9]);
    });

    it('a meeting ending exactly when a slot starts does not block it', () => {
      const slots = generateDayTimeSlots(DAY);
      const nine = slots.find((s) => s.startTime.getHours() === 9)!;
      const before = [external(new Date(2026, 7, 10, 8, 50), new Date(2026, 7, 10, 9, 0))];
      expect(isSlotUnavailable(nine.startTime, nine.endTime, before)).toBe(false);
    });

    it('an all-day event, which ends at the next midnight, blocks the whole day', () => {
      const allDay = [external(new Date(2026, 7, 10, 0, 0), new Date(2026, 7, 11, 0, 0))];
      expect(isDayCompletelyUnavailable(DAY, allDay, [])).toBe(true);
      expect(getAvailableSlotsForDate(DAY, allDay, [], NOW)).toHaveLength(0);
    });
  });

  describe('isDayCompletelyUnavailable', () => {
    it('treats a public holiday as fully blocked', () => {
      expect(isDayCompletelyUnavailable(DAY, [], [HOLIDAY])).toBe(true);
    });

    it('is false for a normal day with no blocking slots', () => {
      expect(isDayCompletelyUnavailable(DAY, [], [])).toBe(false);
    });

    it('is true when a single unavailable slot spans the whole day', () => {
      const wholeDay: UnavailableSlot = {
        id: 2,
        lawyer_id: 1,
        client_id: null,
        start_time: new Date(2026, 7, 10, 0, 0, 0, 0).toISOString(),
        end_time: new Date(2026, 7, 10, 23, 59, 59, 999).toISOString(),
        status: 'unavailable',
        reason: null,
      };
      expect(isDayCompletelyUnavailable(DAY, [wholeDay], [])).toBe(true);
    });
  });

  describe('getAvailableSlotsForDate', () => {
    it('returns every slot when nothing is blocked', () => {
      expect(getAvailableSlotsForDate(DAY, [], [], NOW)).toHaveLength(9);
    });

    it('returns an empty array on a holiday', () => {
      expect(getAvailableSlotsForDate(DAY, [], [HOLIDAY], NOW)).toHaveLength(0);
    });

    it('filters out only the overlapping slot', () => {
      const blocked = [unavailable(8, 9)];
      const available = getAvailableSlotsForDate(DAY, blocked, [], NOW);
      expect(available).toHaveLength(8);
      expect(available.find(s => s.display === '8 AM – 8:50 AM')).toBeUndefined();
    });

    it('does not spill a block into the next slot, thanks to the 10-minute gap', () => {
      // 08:00-08:50 is blocked; 09:00-09:50 starts after it and must survive.
      const blocked = [unavailable(8, 9)];
      const available = getAvailableSlotsForDate(DAY, blocked, [], NOW);
      expect(available.find(s => s.display === '9 AM – 9:50 AM')).toBeDefined();
    });

    it('excludes a slot whose start time has already passed', () => {
      // The 08:00 slot has already started relative to a 09:00 "now"; 09:00 itself is not
      // "before" now, so eight remain.
      const midMorning = new Date(2026, 7, 10, 9, 0, 0, 0);
      const available = getAvailableSlotsForDate(DAY, [], [], midMorning);
      expect(available).toHaveLength(8);
      expect(available.find(s => s.display === '8 AM – 8:50 AM')).toBeUndefined();
    });

    it('keeps a slot whose start time is still in the future', () => {
      const available = getAvailableSlotsForDate(DAY, [], [], NOW);
      expect(available.find(s => s.display === '8 AM – 8:50 AM')).toBeDefined();
    });
  });

  describe('getAllSlotsForDate', () => {
    it('marks an elapsed slot unavailable instead of filtering it out', () => {
      const midMorning = new Date(2026, 7, 10, 9, 0, 0, 0);
      const all = getAllSlotsForDate(DAY, [], [], midMorning);
      expect(all).toHaveLength(9);
      expect(all.find(s => s.display === '8 AM – 8:50 AM')?.available).toBe(false);
    });
  });

  describe('getAvailabilityIndicator', () => {
    it('is "red" on a fully-blocked day', () => {
      expect(getAvailabilityIndicator(DAY, [], [HOLIDAY], NOW)).toBe('red');
    });

    it('is "green" when more than 2 slots are open', () => {
      expect(getAvailabilityIndicator(DAY, [], [], NOW)).toBe('green');
    });

    it('is "yellow" when 1-2 slots remain', () => {
      // Block 7 of 9 slots (08:00 through 14:50), leaving 15:00 and 16:00 open.
      const blocked = [unavailable(8, 15)];
      expect(getAvailabilityIndicator(DAY, blocked, [], NOW)).toBe('yellow');
    });

    it('is "red" once all slots have already elapsed', () => {
      const endOfDayTime = new Date(2026, 7, 10, 23, 0, 0, 0);
      expect(getAvailabilityIndicator(DAY, [], [], endOfDayTime)).toBe('red');
    });
  });

  describe('getSoonestOpenings', () => {
    // NOW is Mon Aug 10 at 07:00, so every slot today is still ahead of it. The helper must
    // still start from tomorrow: a slot an hour away can pass before the lawyer sees the request.
    const blockOn = (day: number, startHour: number, endHour: number, endMinute = 0): UnavailableSlot => ({
      ...unavailable(startHour, endHour),
      start_time: new Date(2026, 7, day, startHour, 0).toISOString(),
      end_time: new Date(2026, 7, day, endHour, endMinute).toISOString(),
    });
    const holiday = (date: string): PublicHoliday => ({ ...HOLIDAY, date });

    it('returns the earliest open slot on each of the next days, starting tomorrow', () => {
      const openings = getSoonestOpenings([], [], { now: NOW });
      expect(openings).toHaveLength(5);
      expect(openings.map((s) => s.startTime.getDate())).toEqual([11, 12, 13, 14, 15]);
      expect(openings.every((s) => s.startTime.getHours() === 8)).toBe(true);
    });

    it('never offers a slot from today, even one still ahead of now', () => {
      const openings = getSoonestOpenings([], [], { now: NOW });
      expect(openings.some((s) => s.startTime.getDate() === 10)).toBe(false);
    });

    it('skips a public holiday', () => {
      const openings = getSoonestOpenings([], [holiday('2026-08-11')], { now: NOW });
      expect(openings[0].startTime.getDate()).toBe(12);
    });

    it('skips a day that is blocked all the way through', () => {
      const wholeDay: UnavailableSlot = {
        ...unavailable(0, 0),
        start_time: new Date(2026, 7, 11, 0, 0).toISOString(),
        end_time: new Date(2026, 7, 12, 0, 0).toISOString(),
      };
      expect(getSoonestOpenings([wholeDay], [], { now: NOW })[0].startTime.getDate()).toBe(12);
    });

    it('skips a day whose every slot is taken without a single block covering it', () => {
      const openings = getSoonestOpenings([blockOn(11, 8, 17)], [], { now: NOW });
      expect(openings[0].startTime.getDate()).toBe(12);
    });

    it('moves past a slot that only partly overlaps a block', () => {
      // 08:00 to 09:30 takes the 8 and 9 o'clock slots (9:00-9:50 overlaps the block's tail).
      const openings = getSoonestOpenings([blockOn(11, 8, 9, 30)], [], { now: NOW });
      expect(openings[0].startTime.getDate()).toBe(11);
      expect(openings[0].startTime.getHours()).toBe(10);
    });

    it('stops at count', () => {
      expect(getSoonestOpenings([], [], { now: NOW, count: 2 })).toHaveLength(2);
    });

    it('returns fewer than count when horizonDays runs out first', () => {
      expect(getSoonestOpenings([], [], { now: NOW, horizonDays: 3 })).toHaveLength(3);
      expect(getSoonestOpenings([], [holiday('2026-08-12')], { now: NOW, horizonDays: 3 })).toHaveLength(2);
    });
  });

  describe('currentBookingWindow', () => {
    it('turns a start time and duration into the window being rescheduled', () => {
      const win = currentBookingWindow(new Date(2026, 10, 11, 16, 0).toISOString(), 50, 'Attorney S. Goodman');
      expect(win?.start).toEqual(new Date(2026, 10, 11, 16, 0));
      expect(win?.end).toEqual(new Date(2026, 10, 11, 16, 50));
      expect(win?.counterpartName).toBe('Attorney S. Goodman');
    });

    it('returns undefined when the start time is missing or unreadable', () => {
      expect(currentBookingWindow(undefined, 50)).toBeUndefined();
      expect(currentBookingWindow('not a date', 50)).toBeUndefined();
    });
  });

  describe('formatSlotRange', () => {
    it('formats a start and end the same way a slot labels itself', () => {
      expect(formatSlotRange(new Date(2026, 7, 10, 16, 0), new Date(2026, 7, 10, 16, 50))).toBe('4 PM – 4:50 PM');
    });
  });
});
