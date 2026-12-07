const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const window = {PlayerProfileData:{}, PlayerProfileFilters:{
  dateOf: row => row.date || '',
  filterRows: rows => rows,
  filterMatches: (rows, state) => rows.filter(row => !state.filters?.season || row.season === state.filters.season)
}};
for(const name of ['Stats', 'Render']){
  vm.runInNewContext(fs.readFileSync(`pages/player-profile/playerProfile${name}.js`, 'utf8'), {window});
}
const match = (overrides={}) => ({
  elapsed:600, status:'COMPLETED', scoreThem:2, team:'U11 A', season:'2026-2027',
  players:{A:{playerId:'a', seconds:600, positionSeconds:{GB:600}, but:3}},
  opp:{tirCadreAdv:8, tirNonCadreAdv:5, butAdv:2}, ...overrides
});
const summarize = (matches, filters={}, playerId='a') => window.PlayerProfileStats.summarize(
  {playerId}, new Proxy({matches}, {get:(target,key) => target[key] || []}), {filters}
);
const cells = (summary, mode='goalkeeper') => window.PlayerProfileRender.matchActionCells(summary, mode);
const full = summarize([match()]);
assert.equal(full.goalkeeper.usable, 1);
assert.equal(full.goalkeeper.mainPosition, 'GB');
assert.equal(full.goalkeeper.cleanSheets, 0);
assert.match(cells(full), /<b>8<\/b>Arrêts gardien.*<b>2<\/b>Buts encaissés.*<b>10<\/b>Tirs cadrés subis.*<b>5<\/b>Tirs non cadrés subis.*80 %/);
assert.equal((cells(full).match(/<span>/g) || []).length, 10);
assert.equal((cells(full, 'field').match(/<span>/g) || []).length, 10);
assert.match(cells(full, 'field'), /<b>3<\/b>Buts/);
const zero = match({scoreThem:0, opp:{tirCadreAdv:0, tirNonCadreAdv:0, butAdv:0}});
assert.equal(summarize([zero]).goalkeeper.cleanSheets, 1);
assert.match(cells(summarize([zero])), /<b>N\/D<\/b>Taux/);
for(const overrides of [{status:'LIVE'}, {matchEnded:false}, {scoreThem:1}, {scoreThem:null}]){
  assert.equal(summarize([{...zero, ...overrides}]).goalkeeper.cleanSheetEligible, 0);
}
const pooled = summarize([match(), {...zero, opp:{...zero.opp, tirCadreAdv:2}}]);
assert.match(cells(pooled), /83 %/);
assert.match(cells(pooled), /<b>5.0<\/b>Arrêts \/ match.*<b>1.0<\/b>Buts encaissés \/ match/);
const rotation = match({players:{
  A:{playerId:'a', seconds:300, positionSeconds:{GB:300}},
  B:{playerId:'b', seconds:300, positionSeconds:{GB:300}}
}});
for(const id of ['a','b']){
  const {goalkeeper} = summarize([rotation], {}, id);
  assert.equal(goalkeeper.matches, 1);
  assert.equal(goalkeeper.seconds, 300);
  assert.equal(goalkeeper.usable, 0);
}
assert.equal(summarize([match({opp:{tirCadreAdv:0}})]).goalkeeper.usable, 0);
const field = match({players:{A:{playerId:'a', seconds:1200, positionSeconds:{DC:1200}}}});
assert.equal(summarize([field]).goalkeeper.matches, 0);
assert.equal(summarize([field, match()]).goalkeeper.mainPosition, 'DC');
assert.equal(summarize([match(), match({team:'U13 A'}), match({season:'2025-2026'})],
  {team:'U11 A', season:'2026-2027'}).goalkeeper.matches, 1);
console.log('Goalkeeper calculations and indicator cells passed.');
