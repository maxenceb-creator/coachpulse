const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const window = {PlayerProfileFilters:{filterRows:rows => rows, dateOf:row => row.date}};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../pages/player-profile/playerProfileStats.js'), 'utf8'), {window});
const {attendanceBreakdown: breakdown, summarize} = window.PlayerProfileStats;
const session = (suffix, teamId='team-u11-a') => ({sessionId:`presence-session-${suffix}-0`, teamId});
const row = (suffix, status='P', legacy=false, extra={}) => ({
  ...session(suffix), sessionId:`presence-${legacy ? 'event' : 'session'}-${suffix}-0`, status, ...extra
});

for(const legacy of [true, false]){
  assert.equal(breakdown([row(1, 'P', legacy)], [session(1)]).presentSessions, 1);
}
assert.equal(breakdown([row(2, 'P', true)], [session(1)]).missingSessions, 1);
assert.equal(breakdown([], [session(1)]).missingSessions, 1);
assert.equal(breakdown([row(1, 'P', true, {teamId:'team-u13-a'})], [session(1)]).missingSessions, 1);
for(const rows of [[row(1, 'P', true), row(1, 'AJ')], [row(1, 'AJ'), row(1, 'P', true)]]){
  const result = breakdown(rows, [session(1)]);
  assert.equal(result.countedSessions, 1);
  assert.equal(result.statusCounts.absenceJustifiee, 1);
}
const statuses = breakdown(
  [row(1, 'R', true), row(2, 'AJ', true), row(3, 'A', true), row(4, 'NC', true), row(5, '', true)],
  [1, 2, 3, 4, 5].map(i => session(i))
);
assert.equal(statuses.presentSessions, 1);
assert.equal(statuses.lateSessions, 1);
assert.equal(statuses.statusCounts.absenceJustifiee, 1);
assert.equal(statuses.statusCounts.absenceNonJustifiee, 1);
assert.equal(statuses.nonConvokedSessions, 1);
assert.equal(statuses.countedSessions, 3);

const sessions = Array.from({length:40}, (_, i) => session(i));
const attendance = sessions.map((_, i) => row(i, 'P', i < 12, {
  minutes:i === 1 ? 120 : i < 12 ? 90 : i === 39 ? 45 : 90
}));
const result = breakdown(attendance, sessions);
assert.equal(result.totalCategorySessions, 40);
assert.equal(result.presentSessions, 40);
assert.equal(result.countedSessions, 40);
assert.equal(result.missingSessions, 0);
assert.equal(result.presenceRate, 100);
assert.equal(attendance.slice(0, 12).reduce((sum, r) => sum + r.minutes, 0), 1110);
const collections = new Proxy({sessions, attendance}, {get:(target, key) => target[key] || []});
assert.equal(summarize({}, collections, {}).kpis.minutes, 3585);
console.log('PASS historical session identifiers, status preservation and minutes');
