'use strict';
// Recurring and one-off runs. The hub is the always-on Mac, so "do this every
// morning" belongs here rather than in a job the agents have to install.
//
// A schedule: { repeat: 'day'|'weekday'|'week'|'hours'|'once', at: 'HH:MM',
//               dow: 0-6 (week), hours: N (hours), date: 'YYYY-MM-DD' (once) }
// Times are the hub's own clock.
function clock(at) {
  const m = /^(\d{1,2}):(\d\d)$/.exec(String(at || ''));
  return m ? [Math.min(23, Number(m[1])), Math.min(59, Number(m[2]))] : [9, 0];
}

// The next time this schedule is due strictly after `from`, or null when it has none.
function nextTime(s, from = Date.now()) {
  const [h, m] = clock(s.at);
  if (s.repeat === 'hours') return from + Math.max(1, Number(s.hours) || 1) * 3600000;
  if (s.repeat === 'once') {
    const d = /^(\d{4})-(\d\d)-(\d\d)$/.exec(String(s.date || ''));
    const base = d ? new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), h, m, 0, 0) : new Date(new Date(from).setHours(h, m, 0, 0));
    if (d && (base.getFullYear() !== Number(d[1]) || base.getMonth() !== Number(d[2]) - 1 || base.getDate() !== Number(d[3]))) return null;
    if (!d && base.getTime() <= from) base.setDate(base.getDate() + 1);
    return base.getTime() > from ? base.getTime() : null;
  }
  const now = new Date(from);
  const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  for (let i = 0; i < 9; i++) {
    const day = c.getDay();
    const fits = s.repeat === 'day' || (s.repeat === 'weekday' && day >= 1 && day <= 5) || (s.repeat === 'week' && day === (Number(s.dow) || 0));
    if (fits && c.getTime() > from) return c.getTime();
    c.setDate(c.getDate() + 1);
  }
  return null;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function describe(s) {
  const [h, m] = clock(s.at);
  const t = `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  if (s.repeat === 'hours') return `Every ${s.hours === 1 ? 'hour' : `${s.hours} hours`}`;
  if (s.repeat === 'once') return `Once${s.date ? ` on ${s.date}` : ''} at ${t}`;
  if (s.repeat === 'weekday') return `Weekdays at ${t}`;
  if (s.repeat === 'week') return `Every ${DAYS[Number(s.dow) || 0]} at ${t}`;
  return `Every day at ${t}`;
}

module.exports = { nextTime, describe, clock };
