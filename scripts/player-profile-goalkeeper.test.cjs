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
const summarize = (matches, filters={}, playerId='a', matchCompletionEvents=[]) => window.PlayerProfileStats.summarize(
  {playerId}, new Proxy({matches, matchCompletionEvents}, {get:(target,key) => target[key] || []}), {filters}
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
const finished = {...zero, matchId:'finished'};
const end = {matchId:'finished', system:true, player:'Match', action:'Fin du match', ts:1000, t:'10:00'};
const withEnd = (match, events=[end]) => summarize([match], {}, 'a', events);
assert.equal(withEnd(finished).goalkeeper.cleanSheets, 1);
assert.equal(withEnd({...match(), matchId:'finished'}).goalkeeper.cleanSheetEligible, 1);
assert.equal(withEnd({...match(), matchId:'finished'}).goalkeeper.cleanSheets, 0);
assert.equal(withEnd({...finished, matchEnded:true}, []).goalkeeper.cleanSheets, 1);
for(const events of [[], [{...end, matchId:'other'}], [{...end, deleted:true}],
  [{...end, obsolete:true}], [{...end, t:'09:59'}], [end, {...end, action:'Reprise', ts:1001}]]){
  const result = withEnd(finished, events);
  assert.equal(result.goalkeeper.cleanSheetEligible, 0);
  assert.match(cells(result), /<b>N\/D<\/b>Clean sheets/);
}
assert.equal(withEnd({...finished, matchEnded:false}).goalkeeper.cleanSheetEligible, 0);
const partial = summarize([finished, {...zero, matchId:'unknown'}], {}, 'a', [end]);
assert.equal(partial.goalkeeper.cleanSheets, 1);
assert.equal(partial.goalkeeper.cleanSheetEligible, 1);
assert.equal(partial.goalkeeper.usable, 2);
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
const tracked = match({
  revision:2, eventsRevision:2, elapsed:1200,
  players:{A:{playerId:'a', seconds:300, positionSeconds:{GB:300}}},
  goalkeeperSummary:{version:1, revision:2, eventsRevision:2, elapsed:1200, score:2,
    totals:[8,5,2], shotsComplete:true, goalsComplete:true, finished:true,
    keepers:[{id:'a', seconds:300, saves:3, wide:1, goals:0}]}
});
const trackedResult = summarize([tracked]).goalkeeper;
assert.equal(trackedResult.cleanSheets, 1);
assert.equal(trackedResult.saves, 3);
assert.deepEqual(summarize([tracked], {}, 'a', [end]).goalkeeper, trackedResult);
const below = {...tracked, elapsed:1201, goalkeeperSummary:{...tracked.goalkeeperSummary, elapsed:1201}};
assert.equal(summarize([below]).goalkeeper.cleanSheets, 0);
for(const patch of [{revision:3}, {eventsRevision:3}, {scoreThem:0}, {elapsed:1300},
  {opp:{...tracked.opp,tirCadreAdv:9}},
  {players:{A:{playerId:'a',seconds:301,positionSeconds:{GB:301}}}},
  {goalkeeperSummary:null}]){
  assert.equal(summarize([{...tracked, ...patch}]).goalkeeper.usable, 0);
}
assert.equal(summarize([{...tracked,matchEnded:false}]).goalkeeper.cleanSheetEligible,0);

window.PlayerProfileData.text = value => String(value || '');
window.PlayerProfileData.currentSeason = () => '2026-2027';
vm.runInNewContext(fs.readFileSync('pages/player-profile/playerProfileFilters.js', 'utf8'), {window});
const types = ['championship','tournament','futsal','friendly',''];
const fixtures = types.map(matchType => match({matchType}));
for(const [selection, expected] of [[null,types],[types,types],[['championship'],['championship']],
  [['tournament'],['tournament']],[['championship','tournament'],['championship','tournament']],
  [['championship','futsal'],['championship','futsal']],[[''],['']], [[],[]]]){
  const rows = window.PlayerProfileFilters.filterMatches(fixtures, {filters:{periodMode:'season', matchTypes:selection}});
  assert.deepEqual(rows.map(row => row.matchType), expected);
}
assert.equal((window.PlayerProfileRender.renderMatchSummary(full, 'goalkeeper').match(/aria-pressed=/g) || []).length, 2);
assert.match(window.PlayerProfileRender.renderMatchSummary(full, 'goalkeeper'), /data-match-indicator-mode="goalkeeper" aria-pressed="true"/);
assert.doesNotMatch(window.PlayerProfileRender.renderMatchSummary(summarize([field])), /data-match-indicator-mode/);
vm.runInNewContext(fs.readFileSync('pages/player-profile/playerProfileRender.js', 'utf8'), {window});
const filterMarkup = window.PlayerProfileRender.renderMatchTypeFilter(fixtures, ['futsal']);
assert.doesNotMatch(filterMarkup, /<(details|summary)\b/);
assert.match(filterMarkup, /<label><input type="checkbox" data-match-type value="futsal" checked> Futsal<\/label>/);
assert.match(filterMarkup, /<label><input type="checkbox" data-match-type value="" > Non renseigné<\/label>/);
assert.equal((filterMarkup.match(/\bchecked\b/g) || []).length, 1);
assert.equal((window.PlayerProfileRender.renderMatchTypeFilter(fixtures, []).match(/\bchecked\b/g) || []).length, 0);
assert.equal((window.PlayerProfileRender.renderMatchTypeFilter(fixtures).match(/\bchecked\b/g) || []).length, 6);
