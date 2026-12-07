import { dayOf } from './ledger.mjs';

// NSE CMTR/71775 and BSE notice 20251212-8. Regular continuous sessions only.
const holidays2026 = new Set(['01-26','03-03','03-26','03-31','04-03','04-14','05-01','05-28',
  '06-26','09-14','10-02','10-20','11-10','11-24','12-25']);

export function regularSessions(date) {
  if (!date.startsWith('2026-')) return null;
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  if (weekday === 0 || weekday === 6 || holidays2026.has(date.slice(5))) return [];
  return ['NSE','BSE'].map(exchange => ({ exchange, start: Date.parse(date + 'T09:15:00+05:30'),
    end: Date.parse(date + 'T15:30:00+05:30') }));
}

export function localCalendar(now) {
  const today = dayOf(now);
  const current = regularSessions(today);
  if (current === null) return { day: null, sessions: [] };
  const sessions = [...current];
  for (let offset = 1; offset <= 8; offset++) {
    const next = regularSessions(dayOf(now + offset*86400000));
    if (next?.length) {
      sessions.push(...next);
      break;
    }
  }
  return { day: today, sessions };
}
