const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const firestoreQueries = require('../shared/services/firestore-query-service.js');
const matchStatistics = require('../shared/services/match-statistics-service.js');
const postMatchPersistence = require('../shared/services/post-match-transactional-persistence-service.js');
const teams = require('../shared/services/teams-service.js');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

// Execute the existing handlers without starting the UI, demo, timers or network.
// Geometry and real pointer interactions are checked separately in the browser.
function between(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert(from >= 0 && to > from, `Match test source boundary missing: ${start}`);
  return source.slice(from, to);
}

function fakeNode() {
  const classes = new Set();
  return {
    style: {}, value: 0, innerHTML: '', textContent: '',
    classList: {
      add(...names) { names.forEach(name => classes.add(name)); },
      remove(...names) { names.forEach(name => classes.delete(name)); },
      contains(name) { return classes.has(name); },
      toggle(name, force) {
        const enabled = force === undefined ? !classes.has(name) : force;
        if(enabled) classes.add(name); else classes.delete(name);
        return enabled;
      }
    },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
}

function matchHarness() {
  const nodes = new Map();
  const storage = new Map();
  const listeners = new Map();
  const getNode = id => {
    if(!nodes.has(id)) nodes.set(id, fakeNode());
    return nodes.get(id);
  };
  const sandbox = {
    console, Date, JSON, Math, Map, Set, URLSearchParams,
    navigator: {onLine: true},
    setTimeout() {}, clearTimeout() {}, setInterval() {},
    document: {
      body: fakeNode(), getElementById: getNode,
      head: {appendChild() {}}, createElement: fakeNode,
      querySelector() { return fakeNode(); }, querySelectorAll() { return []; }
    },
    CoachStatsNotify: {
      warn() {}, error() {}, success() {}, info() {}, ask: async () => true
    },
    CoachPulseMatchStatistics: matchStatistics,
    PLAYER_DB: ['TEST ALICE', 'TEST BEA', 'TEST CLEO'].map((name, index) => ({
      name, playerId: `fixture-player-${index}`, team: 'U13 A', teamId: 'team-u13-a'
    }))
  };
  sandbox.window = sandbox;
  sandbox.parent = {postMessage() {}};
  sandbox.addEventListener = (name, callback) => listeners.set(name, callback);
  sandbox.CoachStatsStorage = {
    get(key, fallback) { return storage.get(key) || fallback; },
    setJson(key, value) { storage.set(key, JSON.stringify(value)); }
  };
  vm.createContext(sandbox);
  vm.runInContext(read('pages/coach-stats/coachStatsConfig.js'), sandbox);
  vm.runInContext(between(read('pages/coach-stats.html'), 'const ROSTER=', '/* CoachPulse V6.9.3 — Simulation'), sandbox);
  const run = source => vm.runInContext(source, sandbox);
  run(`
    renderAll=()=>{};renderLive=()=>{};renderPitch=()=>{};
    buildSystem=()=>{};buildZones=()=>{};showUndo=()=>{};flash=()=>{};showTab=()=>{};
    matchSyncWait=async()=>{};
    state.team='U13 A';state.teamId='team-u13-a';state.called=ROSTER.slice();
    state.lineup={GB:ROSTER[0],BU:ROSTER[1]};state.bench=[ROSTER[2]];
    ensure();state.selected=ROSTER[1];
  `);
  return {
    sandbox, storage, listeners, getNode, run,
    state: () => JSON.parse(run('JSON.stringify(state)'))
  };
}

function firestoreHarness() {
  const documents = new Map();
  const writes = [];
  const reads = [];
  const sandbox = {
    Date, JSON, Math, Set, Map, Promise,
    db: {}, currentUser: {uid: 'fixture-coach', email: 'coach@example.test'}, currentUserRole:'ENTRAINEUR_ADJOINT',
    currentProfile:{uid:'fixture-coach',email:'coach@example.test',role:'ENTRAINEUR_ADJOINT',permissionLevel:'SAISIE',status:'ACTIVE',allowedModules:['stats'],authorizedTeamIds:['team-u13-a']},
    CoachPulsePostMatchTransactionalPersistence:postMatchPersistence,
    CoachPulseClientWriteProtocol:{CURRENT_WRITE_PROTOCOL:2,assertCompatible:async()=>({compatible:true,minimumWriteProtocol:2})},
    navigator: {onLine: true},
    canEditModule: () => true, canViewModule: () => true,
    getCurrentPermissionLevel: () => 'SAISIE', getCurrentUserRole: () => 'ENTRAINEUR_ADJOINT',
    getAuthorizedTeamIds: () => ['team-u13-a'],
    teamsService: () => teams,
    firestoreQueryService: () => firestoreQueries,
    seasonFromDate: () => '2026-2027',
    stableFirestoreId: (...parts) => parts.filter(Boolean).join('-'),
    firestoreSafeData: value => JSON.parse(JSON.stringify(value)),
    firebaseFns: {
      doc: (_db, collection, id) => `${collection}/${id}`,
      getDoc: async ref => ({exists: () => documents.has(ref), data: () => documents.get(ref)}),
      setDoc: async (ref, value, options) => {
        writes.push({ref, value, options});
        documents.set(ref, {...documents.get(ref), ...value});
      },
      serverTimestamp: () => 'fixture-server-timestamp',
      collection: (_db, name) => name,
      where: (field, operator, value) => ({field, operator, value}),
      query: (collection, ...filters) => ({collection, filters, filter:filters[0]}),
      getDocs: async query => {
        reads.push(query);
        const collection = typeof query === 'string' ? query : query.collection;
        const filters = typeof query === 'string' ? [] : (query.filters || (query.filter ? [query.filter] : []));
        const rows = [...documents.entries()].filter(([ref, value]) =>
          ref.startsWith(`${collection}/`) && filters.every(filter => (filter.operator === 'array-contains'
            ? Array.isArray(value[filter.field]) && value[filter.field].includes(filter.value)
            : filter.operator === 'array-contains-any'
              ? Array.isArray(value[filter.field]) && filter.value.some(item => value[filter.field].includes(item))
              : filter.operator === 'in'
                ? filter.value.includes(value[filter.field])
                : value[filter.field] === filter.value)));
        const docs = rows.map(([ref,value]) => ({id:ref.split('/')[1],ref,exists:()=>true,data:()=>value}));
        return {docs,forEach: callback => docs.forEach(callback)};
      },
      runTransaction: async (_db, callback) => {
        const pending = [];
        const transaction = {
          get: async ref => ({id:String(ref).split('/')[1],ref,exists:()=>documents.has(ref),data:()=>documents.get(ref)}),
          set: (ref,value,options) => pending.push({type:'set',ref,value,options}),
          delete: ref => pending.push({type:'delete',ref})
        };
        const result = await callback(transaction);
        if(result?.ok !== false) pending.forEach(write => {
          writes.push(write);
          if(write.type === 'delete') documents.delete(write.ref);
          else documents.set(write.ref,write.options?.merge?{...documents.get(write.ref),...write.value}:{...write.value});
        });
        return result;
      }
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(between(read('app.js'), 'function matchDocumentId(', 'function playerForSeason('), sandbox);
  return {sandbox, documents, writes, reads};
}

let checks = 0;
async function test(name, callback) {
  await callback();
  checks++;
  console.log(`PASS ${name}`);
}

async function main() {
  await test('pointer drag onto GB keeps the goalkeeper transition after undo', () => {
    const h = matchHarness();
    const handlers = {};
    const slot = Object.assign(fakeNode(), {
      dataset:{}, offsetWidth:40, offsetHeight:40, offsetLeft:0, offsetTop:0,
      addEventListener:(name, fn)=>{handlers[name]=fn;},
      getBoundingClientRect:()=>({left:0,top:0,width:40,height:40}),
      cloneNode:()=>Object.assign(fakeNode(),{remove(){},removeAttribute(){},setAttribute(){}})
    });
    const target = Object.assign(fakeNode(),{dataset:{pos:'GB',name:'TEST ALICE'}});
    target.classList.add('player');
    const doc = h.sandbox.document;
    doc.createElement = ()=>slot;
    doc.elementFromPoint = ()=>({closest:()=>target});
    doc.body.appendChild = ()=>{};
    for(const id of ['pitch','matchBench']){
      h.getNode(id).appendChild = ()=>{};
      h.getNode(id).getBoundingClientRect = ()=>({left:0,top:0,width:400,height:400});
    }
    h.run("copyDragAppearance=()=>{};startMatch();recordAdvAction('tirCadreAdv',4)");
    function drag(code){
      h.run(code);
      const event = {pointerId:1,pointerType:'touch',clientX:0,clientY:0,preventDefault(){},stopPropagation(){}};
      handlers.pointerdown(event);
      handlers.pointermove({...event,clientX:100,clientY:100});
      handlers.pointerup({...event,clientX:100,clientY:100});
    }
    drag("addSlot('Banc',ROSTER[2],0,0,true)");
    h.run("recordAdvAction('tirCadreAdv',4)");
    target.dataset.name = 'TEST CLEO';
    drag("addSlot('BU',ROSTER[1],0,0,false)");
    h.run("recordAdvAction('butAdv',4);undo()");
    const log = h.state().log;
    assert.deepEqual(log.map(e=>e.goalkeeperPlayerId),[
      'fixture-player-0','fixture-player-0','fixture-player-2','fixture-player-2','fixture-player-1'
    ]);
    assert.deepEqual(log.map(e=>e.eventOrder),[1,2,3,4,5]);
    assert.equal(h.state().lineup.GB,'TEST BEA');
    assert.equal(h.state().opp.butAdv,0);
    assert.equal(log.at(-1).matchEventType,'goalkeeper-change');
  });
  await test('goalkeeper changes through lineup controls preserve ordered attribution', async () => {
    const h = matchHarness();
    h.run("startMatch();changePlayerPosition(ROSTER[1],'GB');recordAdvAction('butAdv',4)");
    assert.equal(h.state().log.at(-1).goalkeeperPlayerId,'fixture-player-1');
    assert.equal(h.state().log.at(-2).matchEventType,'goalkeeper-change');
    for(const format of ['5','8','11']){
      h.getNode('format').value = format;
      h.run('updateFormat();recordAdvAction("tirCadreAdv",4)');
      assert.equal(h.state().log.at(-1).goalkeeperPlayerId,'fixture-player-0');
      const before = h.state().log.filter(e=>e.matchEventType==='goalkeeper-change').length;
      h.run('quickSystemChange(SYSTEMS[state.format][1]);recordAdvAction("tirNonCadreAdv",4)');
      assert.equal(h.state().log.at(-1).goalkeeperPlayerId,'fixture-player-0');
      assert.equal(h.state().log.filter(e=>e.matchEventType==='goalkeeper-change').length,before);
    }
    h.run('state.savedMatches.push(snapshotCurrentMatch())');
    const previous = h.state().savedMatches[0].log;
    await h.run('restoreSavedMatch(state.savedMatches[0].id)');
    assert.deepEqual(h.state().log,previous);
    const ordered = previous.filter(event=>event.eventOrder);
    assert.ok(ordered.every((event,index)=>!index || event.eventOrder>ordered[index-1].eventOrder));
  });
  await test('live goalkeeper rotations round-trip through persistence and player profile', async () => {
    const h = matchHarness(), cloud = firestoreHarness();
    h.sandbox.parent.CoachPulseCentralData = cloud.sandbox;
    h.run(`startMatch();
      const play = seconds => {for(let i=0;i<seconds;i++) tick();};
      const shot = (key, count) => {for(let i=0;i<count;i++) recordAdvAction(key,4);};
      play(600);shot('tirCadreAdv',2);shot('tirNonCadreAdv',1);
      movePlayer(ROSTER[2],'Banc','GB');
      play(600);shot('tirCadreAdv',3);shot('butAdv',1);shot('tirNonCadreAdv',2);
      movePlayer(ROSTER[0],'Banc','GB');
      play(300);shot('tirCadreAdv',1);
      movePlayer(ROSTER[2],'Banc','GB');
      play(300);shot('tirCadreAdv',2);shot('butAdv',1);shot('tirNonCadreAdv',1);
      finishMatch();saveCurrentMatch();`);
    assert.equal(await h.run('syncSavedMatch(state.savedMatches[0])'), true);
    const window = {PlayerProfileFilters:{filterRows:rows=>rows,dateOf:row=>row.date || ''}};
    for(const name of ['Stats','Render']) vm.runInNewContext(read(`pages/player-profile/playerProfile${name}.js`), {window});
    const reload = () => cloud.sandbox.matchListFromFirestore({teamId:'team-u13-a'});
    const storedEvents = [...cloud.documents].filter(([key])=>key.startsWith('matchEvents/'));
    for(const [key] of storedEvents) cloud.documents.delete(key);
    for(const [key,event] of storedEvents.reverse()) cloud.documents.set(key,{...event,ts:1700000000000});
    const [match] = await reload();
    assert.deepEqual(Array.from(match.log,e=>e.eventOrder), h.state().log.map(e=>e.eventOrder));
    assert.deepEqual(Array.from(match.log,e=>e.eventId), h.state().log.map(e=>e.eventId));
    assert.equal(match.eventsRevision, 1);
    const summary = (match, id, events) => window.PlayerProfileStats.summarize({playerId:id},
      new Proxy({matches:[match],matchCompletionEvents:events},{get:(target,key)=>target[key] || []}),{filters:{}});
    for(const [id, saves, goals, wide, clean, rate, duration] of [
      ['fixture-player-0',3,0,1,1,100,900], ['fixture-player-2',5,2,3,0,71,900]
    ]){
      const result = summary(match,id,[]);
      assert.deepEqual(result.goalkeeper, summary(match,id,match.log).goalkeeper);
      const g = result.goalkeeper;
      assert.deepEqual([g.seconds,g.saves,g.goals,g.wide,g.cleanSheets,g.matches,g.usable],
        [duration,saves,goals,wide,clean,1,1]);
      const values = [...window.PlayerProfileRender.matchActionCells(result,'goalkeeper').matchAll(/<b>(.*?)<\/b>/g)].map(m=>m[1]);
      assert.deepEqual(values, [saves,goals,saves+goals,wide,`${rate} %`,clean,1,'15:00',saves.toFixed(1),goals.toFixed(1)].map(String));
    }
    const shot = match.log.find(event=>event.key==='tirCadreAdv');
    shot.t = '11:00';
    await cloud.sandbox.matchSavePostMatchTransactional(match,{nextEventsComplete:true});
    const [corrected] = await reload();
    assert.equal(corrected.eventsRevision, 2);
    assert.equal(corrected.log.find(event=>event.eventId===shot.eventId).goalkeeperPlayerId,null);
    assert.equal(summary(corrected,'fixture-player-0',[]).goalkeeper.usable,0);
    assert.equal(summary(corrected,'fixture-player-0',[]).goalkeeper.cleanSheets,1);
    const saved = structuredClone([...cloud.documents]);
    const checkInvalid = async () => {
      const [reloaded] = await reload();
      assert.equal(summary(reloaded,'fixture-player-0',[]).goalkeeper.usable,0);
      assert.equal(summary(reloaded,'fixture-player-0',[]).goalkeeper.cleanSheetEligible,0);
    };
    const matchKey = 'matches/'+match.matchId;
    const initial = {...saved.find(([key])=>key===matchKey)[1], ...match};
    for(const key of ['tirCadreAdv','butAdv']){
      const event = match.log.find(row=>row.key===key);
      cloud.documents.set(matchKey,initial);
      await cloud.sandbox.matchEventMergeWithRevision(event.eventId,{goalkeeperPlayerId:'fixture-player-2'});
      await checkInvalid();
    }
    if(process.env.COACHPULSE_LEGACY_MATCH_SERVICE){
      const previousService = cloud.sandbox.CoachPulsePostMatchTransactionalPersistence;
      cloud.sandbox.CoachPulsePostMatchTransactionalPersistence = require(process.env.COACHPULSE_LEGACY_MATCH_SERVICE);
      for(const mutate of [
        draft=>{draft.scoreThem++;},
        draft=>{draft.opp.tirCadreAdv++;},
        draft=>{Object.values(draft.players).find(row=>row.positionSeconds?.GB).positionSeconds.GB--;},
        draft=>{draft.elapsed++;},
        draft=>{draft.log.pop();},
        draft=>{draft.log.find(event=>event.key==='butAdv').goalkeeperPlayerId='fixture-player-0';}
      ]){
        cloud.documents.clear();
        for(const [key,value] of saved) cloud.documents.set(key,structuredClone(value));
        cloud.documents.set(matchKey,structuredClone(initial));
        const [draft] = await reload();
        mutate(draft);
        await cloud.sandbox.matchSavePostMatchTransactional(draft,{nextEventsComplete:true});
        assert.equal(cloud.documents.get(matchKey).goalkeeperSummary.eventsRevision,1);
        await checkInvalid();
      }
      cloud.sandbox.CoachPulsePostMatchTransactionalPersistence = previousService;
      console.log('Legacy writer invalidation: six cases passed');
    }
    for(const strategy of ['PHYSICAL','LOGICAL']){
      cloud.documents.clear();
      for(const [key,value] of saved) cloud.documents.set(key,structuredClone(value));
      const [draft] = await reload();
      const removed = draft.log.find(event=>event.key==='butAdv');
      draft.log = draft.log.filter(event=>event.eventId!==removed.eventId);
      draft.opp.butAdv--;
      draft.scoreThem--;
      await cloud.sandbox.matchSavePostMatchTransactional(draft,{nextEventsComplete:true,deletionStrategy:strategy});
      const [reloaded] = await reload();
      assert.equal(summary(reloaded,'fixture-player-2',[]).goalkeeper.cleanSheetEligible,1);
      assert.equal(reloaded.goalkeeperSummary.keepers.find(row=>row.id==='fixture-player-2').goals,1);
      assert.equal(cloud.documents.get('matchEvents/'+removed.eventId)?.deleted,strategy==='LOGICAL'?true:undefined);
    }
    cloud.documents.clear();
    for(const [key,value] of saved) cloud.documents.set(key,structuredClone(value));
    const [replacement] = await reload();
    const original = replacement.log.find(event=>event.key==='butAdv');
    replacement.log = replacement.log.map(event=>event===original
      ? {...event,eventId:'replacement-goal',goalkeeperPlayerId:null} : event);
    await cloud.sandbox.matchSavePostMatchTransactional(replacement,{nextEventsComplete:true});
    const [replaced] = await reload();
    assert.equal(cloud.documents.has('matchEvents/'+original.eventId),false);
    assert.equal(replaced.log.find(event=>event.eventId==='replacement-goal').goalkeeperPlayerId,null);
    await checkInvalid();
  });
  await test('goalkeeper attribution follows live changes and undo preserves the transition', () => {
    const h = matchHarness();
    h.sandbox.Date = class extends Date { static now(){ return 1700000000000; } };
    h.run(`startMatch();
      recordAdvAction('tirCadreAdv',4);
      movePlayer(ROSTER[2],'Banc','GB');
      recordAdvAction('tirNonCadreAdv',4);
      recordAdvAction('butAdv',4);`);
    const log = h.state().log;
    assert.deepEqual(log.map(r => r.goalkeeperPlayerId), [
      'fixture-player-0','fixture-player-0','fixture-player-2','fixture-player-2','fixture-player-2'
    ]);
    assert.deepEqual(log.map(r => r.eventOrder), [1,2,3,4,5]);
    h.run('undo();undo();undo()');
    assert.deepEqual(h.state().log.map(r => r.matchEventType), ['goalkeeper-start','goalkeeper-change']);
    assert.equal(h.state().lineup.GB, 'TEST CLEO');
    assert.equal(h.state().opp.tirCadreAdv, 0);
    h.run("movePlayer(ROSTER[2],'GB','Banc');recordAdvAction('tirCadreAdv',4)");
    assert.equal(h.state().log.at(-1).goalkeeperPlayerId, null);
    assert.equal(h.run('snapshotCurrentMatch().log.at(-1).goalkeeperPlayerId'), null);
  });
  await test('five-a-side formations, bench and local reload', () => {
    const h = matchHarness();
    const {SYSTEMS, POSITIONS} = h.sandbox.CoachPulseCoachStatsConfig;
    assert.deepEqual(Array.from(SYSTEMS[5]), ['1-2-1', '2-1-1', '2-2']);
    for (const format of [5, 8, 11]) {
      for (const system of SYSTEMS[format]) {
        assert.equal(POSITIONS[system].length, format);
        assert.equal(new Set(POSITIONS[system].map(slot => slot[0])).size, format);
      }
    }
    h.run("state.format='5';state.system='4-3-3';state.matchType='friendly';state.called=Array.from({length:7},(_,i)=>'Test '+i);ensure()");
    assert.equal(h.state().system, '1-2-1');
    assert.equal(h.state().format, '5');
    h.getNode('format').value = '5';
    h.run("updateFormat();quickSystemChange('2-2')");
    assert.equal(h.state().system, '2-2');
    assert.equal(Object.values(h.state().lineup).filter(Boolean).length, 5);
    assert.equal(h.state().bench.length, 2);
    assert.equal(h.run('snapshotCurrentMatch().format'), '5');
    h.run('state.savedMatches.push(snapshotCurrentMatch());save();state.format="8";load()');
    assert.equal(h.state().format, '5');
    assert.equal(h.state().savedMatches[0].format, '5');
    assert.equal(h.state().matchType, 'friendly');
  });

  await test('active lineup drag coalesces pitch refreshes until the exact session finishes', () => {
    const h = matchHarness();
    h.run(`
      let deferredPitchRenders=0;
      renderPitch=()=>{deferredPitchRenders++};
      const session={pointerId:7,renderPending:false};
      activeMatchDrag=session;
      if(!deferPitchRender()||!deferPitchRender())throw new Error('render was not deferred');
      finishMatchDrag({pointerId:7,renderPending:true});
    `);
    assert.equal(h.run('deferredPitchRenders'), 0);
    assert.equal(h.run('activeMatchDrag.pointerId'), 7);
    h.run('finishMatchDrag(session)');
    assert.equal(h.run('deferredPitchRenders'), 1);
    assert.equal(h.run('activeMatchDrag'), null);
  });

  await test('drag implementation uses a body-level ghost and keeps pointer cancellation non-validating', () => {
    const source = read('pages/coach-stats.html');
    const addSlotSource = between(source, 'function addSlot(', '\nfunction movePlayer(');
    assert.match(addSlotSource, /document\.body\.appendChild\(ghost\)/);
    assert.match(addSlotSource, /pointercancel/);
    const cancelHandler = between(addSlotSource, "d.addEventListener('pointercancel'", '\n container.appendChild');
    assert.doesNotMatch(cancelHandler, /movePlayer\s*\(/);
    assert.match(cancelHandler, /cleanDrag\(\);completeDrag\(\)/);
  });

  await test('tactical placement uses clamped relative coordinates and resets explicitly', () => {
    const h = matchHarness();
    h.run("saveTacticalPlacement('BU',1.4,-0.2);");
    let state = h.state();
    assert.deepEqual(state.tacticalPositions.BU, {x: 1, y: 0});
    assert.deepEqual(JSON.parse(h.storage.get('coachStatsV170')).tacticalPositions.BU, {x: 1, y: 0});
    assert.equal(h.run("JSON.stringify(tacticalPlacement('BU',50,50))"), JSON.stringify({x:100,y:0}));
    h.run('resetTacticalPlacement();');
    assert.deepEqual(h.state().tacticalPositions, {});
    h.run("state.tacticalPositions={GB:{x:.3,y:.4}};quickSystemChange('3-3-1');");
    assert.deepEqual(h.state().tacticalPositions, {});
  });

  await test('on-field role changes preserve identity, stats, time, placement and substitutions', () => {
    const h = matchHarness();
    h.run(`
      state.lineup={MC:ROSTER[0],BU:ROSTER[1]};state.bench=[ROSTER[2]];
      state.players[ROSTER[0]].seconds=127;state.players[ROSTER[0]].recup=2;
      state.tacticalPositions={MC:{x:.42,y:.31}};state.log=[];
    `);
    const before = h.state(), playerId = before.players['TEST ALICE'].playerId;
    assert.equal(h.run("changePlayerPosition('TEST ALICE','MOC')"), true);
    let state = h.state();
    assert.equal(state.lineup.MOC, 'TEST ALICE');
    assert.equal(state.lineup.MC, undefined);
    assert.equal(state.players['TEST ALICE'].playerId, playerId);
    assert.equal(state.players['TEST ALICE'].seconds, 127);
    assert.equal(state.players['TEST ALICE'].recup, 2);
    assert.deepEqual(state.tacticalPositions.MOC, {x:.42,y:.31});
    assert.deepEqual(state.bench, ['TEST CLEO']);
    assert.equal(state.log.length, 0);
    h.run("changePlayerPosition('TEST BEA','MOC');");
    state = h.state();
    assert.equal(state.lineup.MOC, 'TEST BEA');
    assert.equal(state.lineup.BU, 'TEST ALICE');
    assert.deepEqual(state.bench, ['TEST CLEO']);
    h.run("changePlayerPosition('TEST ALICE','MOC');");
    state = h.state();
    assert.equal(state.lineup.MOC, 'TEST ALICE');
    assert.equal(state.lineup.BU, 'TEST BEA');
    assert.equal(state.players['TEST ALICE'].seconds, 127);
    h.run("state.selected='TEST ALICE';stat('passe');");
    state = h.state();
    assert.equal(state.players['TEST ALICE'].passe, 1);
    assert.equal(state.log.at(-1).player, 'TEST ALICE');
    h.run("movePlayer('TEST CLEO','Banc','MOC','TEST ALICE');");
    state = h.state();
    assert.equal(state.lineup.MOC, 'TEST CLEO');
    assert.deepEqual(state.bench, ['TEST ALICE']);
    h.run("movePlayer('TEST ALICE','Banc','MOC','TEST CLEO');changePlayerPosition('TEST ALICE','AIG');resetTacticalPlacement();");
    state = h.state();
    assert.equal(state.lineup.AIG, 'TEST ALICE');
    assert.equal(state.players['TEST ALICE'].seconds, 127);
    assert.deepEqual(state.tacticalPositions, {});
  });

  await test('timer, match phases and starter/bench playing time', () => {
    const h = matchHarness();
    h.run('startMatch();startMatch();tick();tick();');
    let state = h.state();
    assert.equal(state.elapsed, 2);
    assert.equal(state.players['TEST ALICE'].seconds, 2);
    assert.equal(state.players['TEST ALICE'].positionSeconds.GB, 2);
    assert.equal(state.players['TEST CLEO'].seconds, 0);
    assert.equal(state.log.length, 1);
    h.run('halfTime();halfTime();tick();');
    assert.equal(h.state().elapsed, 2);
    h.run('resumeMatch();tick();finishMatch();tick();');
    state = h.state();
    assert.equal(state.elapsed, 3);
    assert.equal(state.running, false);
    assert.equal(state.matchEnded, true);
    assert.equal(state.log.length, 4);
    assert.equal(new Set(state.log.map(event => event.eventId)).size, 4);
  });

  await test('legacy position totals are normalized to the recorded playing time', () => {
    const h = matchHarness();
    h.run(`
      state.players['TEST ALICE'].seconds=1242;
      state.players['TEST ALICE'].positionSeconds={BU:1242,MG:685,MD:180};
      state.savedMatches=[{
        id:'legacy-times',matchId:'legacy-times',createdAt:new Date().toISOString(),
        players:{'TEST ALICE':{...blank(),seconds:600,positionSeconds:{BU:600,MG:300}}},log:[]
      }];
      ensure();
    `);
    const state = h.state();
    const livePositions = Object.values(state.players['TEST ALICE'].positionSeconds).reduce((sum, value) => sum + value, 0);
    const savedPositions = Object.values(state.savedMatches[0].players['TEST ALICE'].positionSeconds).reduce((sum, value) => sum + value, 0);
    assert.equal(livePositions, 1242);
    assert.equal(savedPositions, 600);
    assert.equal(state.players['TEST ALICE'].positionSeconds.BU > state.players['TEST ALICE'].positionSeconds.MG, true);
  });

  await test('player view filters ignore DOM globals and return the selected saved match', () => {
    const h = matchHarness();
    vm.runInContext(
      between(read('pages/coach-stats.html'), '(function(){\nconst playerViewFilters=', '\n})();') + '\n})();',
      h.sandbox
    );
    h.run(`
      window.v52MatchFilter={value:'dom-collision'};
      window.v52SeasonFilter={value:'dom-collision'};
      state.matchId='current-empty';state.players['TEST ALICE']=blank();state.called=['TEST ALICE'];
      state.savedMatches=[{
        id:'saved-filter-match',matchId:'saved-filter-match',createdAt:new Date().toISOString(),season:'2026-2027',
        called:['TEST ALICE'],players:{'TEST ALICE':{...blank(),seconds:120,positionSeconds:{DCG:120}}},log:[]
      }];
      setPlayerViewFilter('matchId','saved-filter-match');
      setPlayerViewFilter('season','2026-2027');
      setPlayerViewFilter('player','TEST ALICE');
    `);
    const html = h.getNode('playersV52').innerHTML;
    assert.match(html, /02:00/);
    assert.match(html, /1 source/);
    assert.doesNotMatch(html, /HTMLSelectElement/);
  });

  await test('match report reads the same event log as the live match view', () => {
    const h = matchHarness();
    vm.runInContext(
      between(read('pages/coach-stats.html'), "window.v51BilanFilter =", '</script>'),
      h.sandbox
    );
    h.run("state.log=[];recordAdvAction('butAdv',4);");
    assert.equal(h.run('v51Actions().length'), 1);
    assert.equal(h.run('v51Actions()[0].player'), 'Adversaire');
    assert.match(h.run("v51Events(()=>true,'vide')"), /But adverse zone 4/);
  });

  await test('field slot swaps keep tactical coordinates, time, stats and bench unchanged', () => {
    const h = matchHarness();
    h.run(`
      state.lineup={MC:ROSTER[0],MDC:ROSTER[1]};state.bench=[ROSTER[2]];
      state.tacticalPositions={MC:{x:.52,y:.30},MDC:{x:.42,y:.50}};
      state.players[ROSTER[0]].seconds=84;state.players[ROSTER[0]].recup=3;state.log=[];
      movePlayer(ROSTER[0],'MC','MDC',ROSTER[1]);
    `);
    const state = h.state();
    assert.equal(state.lineup.MC, 'TEST BEA');
    assert.equal(state.lineup.MDC, 'TEST ALICE');
    assert.deepEqual(state.tacticalPositions, {MC:{x:.52,y:.30},MDC:{x:.42,y:.50}});
    assert.equal(state.players['TEST ALICE'].seconds, 84);
    assert.equal(state.players['TEST ALICE'].recup, 3);
    assert.deepEqual(state.bench, ['TEST CLEO']);
    assert.equal(state.log.length, 0);
  });

  await test('player selection and starter/substitute swaps preserve the roster', () => {
    const h = matchHarness();
    h.run("openPlayerPanel('TEST CLEO');movePlayer('TEST CLEO','Banc','BU');startMatch();tick();");
    let state = h.state();
    assert.equal(state.selected, 'TEST CLEO');
    assert.equal(h.getNode('playerActionPanel').classList.contains('show'), true);
    assert.equal(state.lineup.BU, 'TEST CLEO');
    assert.deepEqual(state.bench, ['TEST BEA']);
    assert.equal(state.players['TEST CLEO'].seconds, 1);
    assert.equal(state.players['TEST BEA'].seconds, 0);
    h.run("movePlayer('TEST CLEO','BU','Banc','TEST BEA');");
    state = h.state();
    assert.equal(state.lineup.BU, 'TEST BEA');
    assert.deepEqual(state.bench, ['TEST CLEO']);
    assert.equal(new Set([...Object.values(state.lineup), ...state.bench]).size, 3);
  });

  await test('all nine zone numbers, one event per validation and zone cancellation', () => {
    const h = matchHarness();
    h.run("for(let zone=1;zone<=9;zone++){actionZone('tirCadre');zoneClick(zone);zoneClick(zone)}");
    let state = h.state();
    assert.equal(state.players['TEST BEA'].tirCadre, 9);
    assert.equal(state.log.length, 9);
    assert.deepEqual(state.log.map(event => event.zone), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(Object.values(state.players['TEST BEA'].zones.tirCadre), Array(9).fill(1));
    assert.equal(new Set(state.log.map(event => event.eventId)).size, 9);
    assert(state.log.every(event => event.playerId && event.teamId));
    h.run("actionZone('centre');closeZones();zoneClick(4);");
    state = h.state();
    assert.equal(state.players['TEST BEA'].centre, 0);
    assert.equal(state.zonePending, null);
    assert.equal(h.getNode('zoneOverlay').style.pointerEvents, 'none');
  });

  await test('vertical pitch events preserve low, central, high and opponent zone IDs', () => {
    const h = matchHarness();
    h.run("zoneStat('recup');zoneClick(8);zoneStat('recup');zoneClick(5);actionZone('tirCadre');zoneClick(2);advZone('tirCadreAdv');zoneClick(1);");
    const state = h.state();
    assert.deepEqual(state.log.map(event => event.zone).filter(Number.isInteger), [8, 5, 2, 1]);
    assert.equal(state.players['TEST BEA'].zones.recup[8], 1);
    assert.equal(state.players['TEST BEA'].zones.recup[5], 1);
    assert.equal(state.players['TEST BEA'].zones.tirCadre[2], 1);
    assert.equal(state.opp.zones.tirCadreAdv[1], 1);
    assert.equal(state.selected, 'TEST BEA');
  });

  await test('goal, assist, score and action undo', () => {
    const h = matchHarness();
    h.run("goalFlow();zoneClick(6);assistForGoal('TEST ALICE');");
    assert.equal(h.state().scoreUs, 1);
    assert.equal(h.state().players['TEST ALICE'].passe, 1);
    h.run('undo();undo();');
    const state = h.state();
    assert.equal(state.scoreUs, 0);
    assert.equal(state.players['TEST BEA'].but, 0);
    assert.equal(state.players['TEST BEA'].zones.but[6], 0);
    assert.equal(state.players['TEST ALICE'].passe, 0);
    assert.equal(state.log.length, 0);
  });

  await test('existing ASSE and opponent action handlers update their own counters', () => {
    const h = matchHarness();
    for(const key of ['passe', 'tirCadre', 'tirNonCadre', 'centre', 'progression', 'entree20']) {
      h.run(`stat(${JSON.stringify(key)});`);
      assert.equal(h.state().players['TEST BEA'][key], 1);
    }
    for(const key of ['tirCadreAdv', 'tirNonCadreAdv', 'centreAdv', 'progressionAdv', 'entree20Adv']) {
      h.run(`advZone(${JSON.stringify(key)});zoneClick(3);`);
      assert.equal(h.state().opp[key], 1);
      assert.equal(h.state().opp.zones[key][3], 1);
    }
    h.run("advZone('butAdv');zoneClick(1);");
    assert.equal(h.state().scoreThem, 1);
    h.run('undo();');
    assert.equal(h.state().scoreThem, 0);
    assert.equal(h.state().opp.butAdv, 0);
    assert.equal(h.state().opp.zones.butAdv[1], 0);
    h.getNode('scoreUs').value = 3;
    h.getNode('scoreThem').value = 2;
    h.run('manualScore();');
    assert.equal(h.state().scoreUs, 3);
    assert.equal(h.state().scoreThem, 2);
  });

  await test('recoveries, duels, possession time and domination still use existing calculations', () => {
    const h = matchHarness();
    h.run("startMatch();recordPlayerAction(state.selected,'recup',3);tick();recordAdvAction('recupAdv',9);tick();");
    assert.equal(h.state().possessionTeam, 'adv');
    assert.equal(h.state().possessionUs, 1);
    assert.equal(h.state().possessionAdv, 1);
    assert.equal(h.run('possessionPct()'), 50);
    h.run("duelPlayer('won');duelPlayer('lost');duelAdv('won');duelAdv('lost');renderDomination();");
    const state = h.state();
    assert.equal(state.players['TEST BEA'].duelWon, 1);
    assert.equal(state.players['TEST BEA'].duelLost, 1);
    assert.equal(state.opp.duelWonAdv, 2);
    assert.equal(state.opp.duelLostAdv, 2);
    const before = Number.parseInt(h.getNode('domScore').textContent, 10);
    h.run("recordPlayerAction(state.selected,'but',2);renderDomination();");
    const after = Number.parseInt(h.getNode('domScore').textContent, 10);
    assert(Number.isFinite(before) && after > before && after <= 100);
  });

  await test('local saves, snapshots, current-match reload and saved-match roster/event restore', async () => {
    const h = matchHarness();
    h.run("startMatch();tick();recordPlayerAction(state.selected,'tirCadre',8);saveCurrentMatch();saveCurrentMatch();");
    const before = h.state();
    const saved = before.savedMatches[0];
    assert.equal(before.savedMatches.length, 1);
    assert.equal(saved.matchId, before.matchId);
    assert.equal(saved.syncStatus, 'pendingSync');
    assert.equal(saved.entryMode, 'LIVE');
    assert.equal(saved.statsSource, 'EVENTS');
    assert.deepEqual(saved.log.map(event => event.eventId), before.log.map(event => event.eventId));
    assert(saved.players['TEST BEA'].playerId);
    assert.equal(saved.lineup.BU, 'TEST BEA');
    h.run('state.log=[];state.elapsed=0;load();');
    assert.equal(h.state().matchId, before.matchId);
    assert.deepEqual(h.state().log, before.log);
    assert.equal(h.state().elapsed, before.elapsed);
    assert.equal(JSON.parse(h.storage.get('coachStatsV170')).matchId, before.matchId);
    h.run("state.matchId='another-current-match';state.lineup.BU='TEST CLEO';state.log=[];state.players['TEST BEA'].tirCadre=100;");
    await h.run('restoreSavedMatch(state.savedMatches[0].id)');
    assert.equal(h.state().matchId, saved.matchId);
    assert.equal(h.state().lineup.BU, 'TEST BEA');
    assert.equal(h.state().players['TEST BEA'].tirCadre, 1);
    assert.deepEqual(h.state().log, saved.log);
    assert.equal(h.state().running, false);
    const restoredMatchId = h.state().matchId;
    await h.run('resetFullMatch()');
    assert.notEqual(h.state().matchId, restoredMatchId);
    assert.equal(h.state().savedMatches.length, 1);
  });

  await test('imported matches canonicalize unambiguous legacy teams and reject ambiguous scopes', () => {
    const h = matchHarness();
    const legacy = JSON.parse(h.run(`JSON.stringify(coachNormalizeMatch({id:'legacy-u11',team:'U11',teamId:'U11',players:{},log:[{action:'But',ts:1}]}))`));
    assert.equal(legacy.matchId,'legacy-u11');
    assert.equal(legacy.teamId,'team-u11-a');
    assert.deepEqual(legacy.teamIds,['team-u11-a']);
    assert.equal(legacy.syncStatus,'pendingSync');
    assert.equal(legacy.revision,0);
    assert.equal(legacy.eventsRevision,0);
    assert(legacy.log[0].eventId);

    const canonical = JSON.parse(h.run(`JSON.stringify(coachNormalizeMatch({id:'canonical-u11',team:'U11 A',teamId:'team-u11-a',players:{},log:[]}))`));
    assert.equal(canonical.teamId,'team-u11-a');
    assert.deepEqual(canonical.teamIds,['team-u11-a']);

    const ambiguous = JSON.parse(h.run(`JSON.stringify(coachNormalizeMatch({id:'ambiguous-u13',team:'U13',teamId:'U13',players:{},log:[]}))`));
    assert.equal(ambiguous.teamId,'');
    assert.deepEqual(ambiguous.teamIds,[]);

    const cloud = firestoreHarness();
    assert.equal(cloud.sandbox.normalizeMatchForFirestore({id:'legacy-app',team:'U11',teamId:'U11'}).teamId,'team-u11-a');
    assert.equal(cloud.sandbox.normalizeMatchForFirestore({id:'ambiguous-app',team:'U13',teamId:'U13'}).teamId,'');
  });

  await test('legacy match imports preserve or deterministically create every event identity', () => {
    const h = matchHarness();
    const normalize = source => JSON.parse(h.run(`JSON.stringify(coachNormalizeMatch(${JSON.stringify(source)}))`));
    const base = {id:'legacy-events',team:'U11',teamId:'U11',players:{}};
    const fromLog = normalize({...base,log:[{action:'But',ts:1}]});
    const fromEvents = normalize({...base,events:[{action:'Passe',ts:2}]});
    const fromActions = normalize({...base,actions:[{action:'Tir',ts:3}]});
    assert(fromLog.log[0].eventId);
    assert(fromEvents.log[0].eventId);
    assert(fromActions.log[0].eventId);

    const existing = normalize({...base,log:[{eventId:'cloud-event-id',action:'But'}]});
    const historical = normalize({...base,log:[{id:'historical-event-id',action:'But'}]});
    assert.equal(existing.log[0].eventId,'cloud-event-id');
    assert.equal(historical.log[0].eventId,'historical-event-id');

    const source = {...base,log:[{action:'But',ts:10},{action:'But',ts:11}]};
    const first = normalize(source);
    const second = normalize(source);
    assert.deepEqual(first.log.map(event=>event.eventId),second.log.map(event=>event.eventId));
    assert.notEqual(first.log[0].eventId,first.log[1].eventId);

    const cloud = firestoreHarness();
    const normalized = cloud.sandbox.normalizeMatchForFirestore(first);
    assert(first.log.every(event=>event.eventId));
    assert(normalized.events.every(event=>event.eventId));
  });

  await test('pendingSync, synced, syncError, network retry and idempotent Firestore writes', async () => {
    const h = matchHarness();
    const cloud = firestoreHarness();
    h.run("state.matchType='tournament';state.players['UNRELATED REFERENCE']={...blank(),playerId:'fixture-unrelated'};recordPlayerAction(state.selected,'tirCadre',4);saveCurrentMatch();");
    assert.equal(h.state().savedMatches[0].syncStatus, 'pendingSync');
    assert.equal(h.state().savedMatches[0].matchType, 'tournament');
    assert.equal(h.state().savedMatches[0].matchTypeLabel, 'Tournoi');
    h.run("state.savedMatches[0].playerIds=['legacy-oversized-id'];save();");
    h.sandbox.parent.CoachPulseCentralData = {
      matchSavePostMatchTransactional: async (match, options) => {
        const local = JSON.parse(h.storage.get('coachStatsV170'));
        assert.equal(local.savedMatches[0].syncStatus, 'pendingSync');
        assert.equal(local.savedMatches[0].matchId, match.matchId);
        return cloud.sandbox.matchSavePostMatchTransactional(match, options);
      },
      matchListFromFirestore: cloud.sandbox.matchListFromFirestore
    };
    assert.equal(await h.run('syncSavedMatch(state.savedMatches[0],{silent:true})'), true, h.state().savedMatches[0].syncError);
    assert.equal(h.state().savedMatches[0].syncStatus, 'synced');
    const firstRefs = [...cloud.documents.keys()];
    await h.run('syncSavedMatch(state.savedMatches[0],{silent:true})');
    assert.deepEqual([...cloud.documents.keys()], firstRefs);
    assert.equal(firstRefs.filter(ref => ref.startsWith('matches/')).length, 1);
    assert.equal(firstRefs.filter(ref => ref.startsWith('matchEvents/')).length, 1);
    assert(cloud.writes.filter(write => write.ref.startsWith('matchEvents/')).every(write => write.options?.merge === true));
    assert(cloud.writes.filter(write => write.ref.startsWith('matches/')).every(write => write.options === undefined));
    const matchRef = firstRefs.find(ref => ref.startsWith('matches/'));
    assert.equal(cloud.documents.get(matchRef).matchType, 'tournament');
    assert.equal(cloud.documents.get(matchRef).matchTypeLabel, 'Tournoi');
    assert.deepEqual(cloud.documents.get(matchRef).playerIds.slice().sort(), ['fixture-player-0','fixture-player-1','fixture-player-2']);
    assert.equal(cloud.documents.get(matchRef).playerIds.includes('fixture-unrelated'), false, 'Le référentiel state.players ne doit pas gonfler playerIds.');
    assert.equal(cloud.documents.get(matchRef).playerIds.includes('legacy-oversized-id'), false);
    delete cloud.documents.get(matchRef).log;
    delete cloud.documents.get(matchRef).events;
    const remote = await cloud.sandbox.matchListFromFirestore({teamId: 'team-u13-a'});
    assert.equal(remote.length, 1);
    assert.equal(remote[0].log[0].eventId, h.state().log[0].eventId);
    assert.equal((await cloud.sandbox.matchListFromFirestore({teamId: 'team-u16-a'})).length, 0);
    const readsBeforeMissingScope = cloud.reads.length;
    cloud.sandbox.getAuthorizedTeamIds = () => [];
    assert.equal((await cloud.sandbox.matchListFromFirestore({})).length, 0);
    assert.equal(cloud.reads.length, readsBeforeMissingScope);
    cloud.sandbox.getAuthorizedTeamIds = () => ['team-u13-a'];

    const adminCloud = firestoreHarness();
    adminCloud.documents.set('matches/admin-match', {matchId:'admin-match', teamId:'team-u16-a'});
    adminCloud.sandbox.getCurrentPermissionLevel = () => 'ADMIN';
    adminCloud.sandbox.getCurrentUserRole = () => 'ADMIN';
    assert.equal((await adminCloud.sandbox.matchListFromFirestore({})).length, 1);
    assert(adminCloud.reads.some(readRef => readRef === 'matches'));

    const otherDevice = matchHarness();
    otherDevice.sandbox.parent.CoachPulseCentralData = {
      matchSavePostMatchTransactional: cloud.sandbox.matchSavePostMatchTransactional,
      matchListFromFirestore: cloud.sandbox.matchListFromFirestore
    };
    await otherDevice.run('reconcileMatchesWithCloud()');
    assert.equal(otherDevice.state().savedMatches.length, 1);
    assert.equal(String(otherDevice.state().savedMatches[0].matchId), String(h.state().savedMatches[0].matchId));
    assert.equal(otherDevice.state().savedMatches[0].log[0].eventId, h.state().log[0].eventId);

    const legacyLocal = matchHarness();
    legacyLocal.sandbox.parent.CoachPulseCentralData = {
      matchSavePostMatchTransactional: cloud.sandbox.matchSavePostMatchTransactional,
      matchListFromFirestore: cloud.sandbox.matchListFromFirestore
    };
    legacyLocal.run(`state.savedMatches=[{...${JSON.stringify(h.state().savedMatches[0])},id:'legacy-local-only',matchId:'legacy-local-only',revision:0,eventsRevision:0,syncStatus:'synced'}];save()`);
    await legacyLocal.run('reconcileMatchesWithCloud()');
    assert.equal(legacyLocal.state().savedMatches.find(match => match.matchId === 'legacy-local-only').syncStatus, 'synced');
    assert(cloud.documents.has('matches/legacy-local-only'));
    assert([...cloud.documents.keys()].some(ref => ref.startsWith('matchEvents/') && cloud.documents.get(ref).matchId === 'legacy-local-only'));
    const refsAfterLegacyRecovery = [...cloud.documents.keys()];

    h.sandbox.navigator.onLine = false;
    cloud.sandbox.navigator.onLine = false;
    await h.run('syncSavedMatch(state.savedMatches[0],{silent:true})');
    assert.equal(h.state().savedMatches[0].syncStatus, 'pendingSync');
    h.sandbox.navigator.onLine = true;
    cloud.sandbox.navigator.onLine = true;
    cloud.sandbox.canEditModule = () => false;
    await h.run('syncSavedMatch(state.savedMatches[0],{silent:true})');
    assert.equal(h.state().savedMatches[0].syncStatus, 'syncError');
    assert(h.state().savedMatches[0].syncError);
    cloud.sandbox.canEditModule = () => true;
    await h.listeners.get('online')();
    assert.equal(h.state().savedMatches[0].syncStatus, 'syncError');
    assert.equal(await h.run('retrySavedMatch(state.savedMatches[0])'), true);
    assert.equal(h.state().savedMatches[0].syncStatus, 'synced');
    assert.equal(h.state().savedMatches[0].syncError, '');
    assert.deepEqual([...cloud.documents.keys()], refsAfterLegacyRecovery);
  });

  await test('automatic Match sync only processes pendingSync and online ignores syncError', async () => {
    const h = matchHarness();
    h.run(`
      state.savedMatches=[
        {id:'pending',matchId:'pending',teamId:'team-u13-a',players:{},log:[],syncStatus:'pendingSync'},
        {id:'terminal',matchId:'terminal',teamId:'team-u13-a',players:{},log:[],syncStatus:'syncError',syncErrorCode:'permission-denied'}
      ];
      window.matchSyncCalls=[];
      parent.CoachPulseCentralData={matchSavePostMatchTransactional:async match=>{matchSyncCalls.push(match.matchId);return{revision:1,eventsRevision:1,updatedAtIso:'2026-11-11T10:00:00Z'}}};
    `);
    await h.run('syncPendingMatches({silent:true})');
    assert.deepEqual(Array.from(h.run('matchSyncCalls')), ['pending']);
    await h.listeners.get('online')();
    assert.deepEqual(Array.from(h.run('matchSyncCalls')), ['pending']);
    assert.equal(h.state().savedMatches.find(match => match.matchId === 'terminal').syncStatus, 'syncError');
  });

  await test('missing cloud API finishes without a lock and a sequential explicit sync can start', async () => {
    const h = matchHarness();
    h.run(`
      state.savedMatches=[{id:'api-late',matchId:'api-late',teamId:'team-u13-a',players:{},log:[],syncStatus:'pendingSync'}];
      window.noApiAttempt=syncSavedMatch(state.savedMatches[0],{silent:true});
      window.matchSyncCalls=0;
      parent.CoachPulseCentralData={matchSavePostMatchTransactional:async()=>{matchSyncCalls++;return{revision:1,eventsRevision:1}}};
      window.apiReadyAttempt=syncSavedMatch(state.savedMatches[0],{silent:true});
    `);
    assert.equal(await h.run('noApiAttempt'), false);
    assert.equal(await h.run('apiReadyAttempt'), true);
    assert.equal(h.run('matchSyncCalls'), 1);
    assert.equal(h.state().savedMatches[0].syncStatus, 'synced');
    assert.equal(h.run('matchSyncLocks.size'), 0);
  });

  await test('per-match lock is released after success and terminal failure', async () => {
    const success = matchHarness();
    success.run(`
      state.savedMatches=[{id:'success',matchId:'success',teamId:'team-u13-a',players:{},log:[],syncStatus:'pendingSync'}];
      window.matchSyncCalls=0;
      parent.CoachPulseCentralData={matchSavePostMatchTransactional:async()=>{matchSyncCalls++;return{revision:matchSyncCalls,eventsRevision:matchSyncCalls}}};
    `);
    assert.equal(await success.run('syncSavedMatch(state.savedMatches[0],{silent:true})'), true);
    success.run("state.savedMatches[0].syncStatus='pendingSync'");
    assert.equal(await success.run('syncSavedMatch(state.savedMatches[0],{silent:true})'), true);
    assert.equal(success.run('matchSyncCalls'), 2);
    assert.equal(success.run('matchSyncLocks.size'), 0);

    const failure = matchHarness();
    failure.run(`
      state.savedMatches=[{id:'failure',matchId:'failure',teamId:'team-u13-a',players:{},log:[],syncStatus:'pendingSync'}];
      window.matchSyncCalls=0;
      parent.CoachPulseCentralData={matchSavePostMatchTransactional:async()=>{matchSyncCalls++;throw Object.assign(new Error('denied'),{code:'firestore/permission-denied'})}};
    `);
    assert.equal(await failure.run('syncSavedMatch(state.savedMatches[0],{silent:true})'), false);
    assert.equal(failure.run('matchSyncLocks.size'), 0);
    assert.equal(await failure.run('retrySavedMatch(state.savedMatches[0])'), false);
    assert.equal(failure.run('matchSyncCalls'), 2);
    assert.equal(failure.run('matchSyncLocks.size'), 0);
  });

  await test('terminal Match errors and quota breaker stop after one attempt', async () => {
    for(const fixture of [
      {code:'firestore/permission-denied', expected:'permission-denied'},
      {code:'firestore/resource-exhausted', expected:'resource-exhausted'},
      {code:'firestore/unauthenticated', expected:'unauthenticated'},
      {code:'firestore/failed-precondition', expected:'failed-precondition'},
      {code:'REVISION_CONFLICT', expected:'revision-conflict', conflict:true}
    ]){
      const h = matchHarness();
      h.run(`
        state.savedMatches=[{id:'terminal',matchId:'terminal',teamId:'team-u13-a',players:{},log:[],syncStatus:'pendingSync'}];
        window.matchSyncCalls=0;
        parent.CoachPulseCentralData={matchSavePostMatchTransactional:async()=>{matchSyncCalls++;throw Object.assign(new Error('terminal'),${JSON.stringify(fixture)})}};
      `);
      await h.run('syncPendingMatches({silent:true})');
      assert.equal(h.run('matchSyncCalls'), 1, fixture.code);
      assert.equal(h.state().savedMatches[0].syncStatus, 'syncError', fixture.code);
      assert.equal(h.state().savedMatches[0].syncErrorCode, fixture.expected, fixture.code);
      await h.run('syncPendingMatches({silent:true})');
      await h.listeners.get('online')();
      assert.equal(h.run('matchSyncCalls'), 1, fixture.code);
    }
  });

  await test('transient Match errors use exactly three bounded attempts', async () => {
    for(const code of ['firestore/unavailable','firestore/deadline-exceeded','firestore/aborted']){
      const h = matchHarness();
      h.run(`
        state.savedMatches=[{id:'transient',matchId:'transient',teamId:'team-u13-a',players:{},log:[],syncStatus:'pendingSync'}];
        matchSyncWait=async()=>{};window.matchSyncCalls=0;
        parent.CoachPulseCentralData={matchSavePostMatchTransactional:async()=>{matchSyncCalls++;throw Object.assign(new Error('transient'),{code:${JSON.stringify(code)}})}};
      `);
      await h.run('syncPendingMatches({silent:true})');
      assert.equal(h.run('matchSyncCalls'), 3, code);
      assert.equal(h.state().savedMatches[0].syncStatus, 'syncError', code);
    }
  });

  await test('global pending mutex and per-match lock join concurrent calls', async () => {
    const h = matchHarness();
    h.run(`
      state.savedMatches=[{id:'locked',matchId:'locked',teamId:'team-u13-a',players:{},log:[],syncStatus:'pendingSync'}];
      window.matchSyncCalls=0;window.releaseMatchSync=null;
      parent.CoachPulseCentralData={matchSavePostMatchTransactional:async()=>{matchSyncCalls++;await new Promise(resolve=>{releaseMatchSync=resolve});return{revision:1,eventsRevision:1}}};
      window.pendingOne=syncPendingMatches({silent:true});window.pendingTwo=syncPendingMatches({silent:true});
    `);
    assert.equal(h.run('pendingOne===pendingTwo'), true);
    assert.equal(h.run('matchSyncCalls'), 1);
    h.run('releaseMatchSync()');
    await h.run('Promise.all([pendingOne,pendingTwo])');

    h.run(`
      state.savedMatches[0].syncStatus='pendingSync';matchSyncCalls=0;releaseMatchSync=null;
      window.savedOne=syncSavedMatch(state.savedMatches[0],{silent:true});window.savedTwo=syncSavedMatch(state.savedMatches[0],{silent:true});
    `);
    assert.equal(h.run('savedOne===savedTwo'), true);
    assert.equal(h.run('matchSyncCalls'), 1);
    h.run('releaseMatchSync()');
    await h.run('Promise.all([savedOne,savedTwo])');
  });

  await test('failed reconcile never starts a pending Match write', async () => {
    const h = matchHarness();
    h.run(`
      state.savedMatches=[{id:'pending',matchId:'pending',teamId:'team-u13-a',players:{},log:[],syncStatus:'pendingSync'}];
      window.matchSyncCalls=0;
      parent.CoachPulseCentralData={
        matchSyncCapabilities:()=>({available:true,canRead:true}),
        matchListFromFirestore:async()=>{throw Object.assign(new Error('denied'),{code:'firestore/permission-denied'})},
        matchSavePostMatchTransactional:async()=>{matchSyncCalls++;return{revision:1,eventsRevision:1}}
      };
    `);
    assert.equal(await h.run('reconcileMatchesWithCloud()'), false);
    assert.equal(h.run('matchSyncCalls'), 0);
    assert.equal(h.state().savedMatches[0].syncStatus, 'pendingSync');
  });

  await test('manual retry makes one explicit attempt and a failure does not loop', async () => {
    const h = matchHarness();
    h.run(`
      state.savedMatches=[{id:'manual',matchId:'manual',teamId:'team-u13-a',players:{},log:[],syncStatus:'syncError',syncErrorCode:'permission-denied'}];
      window.matchSyncCalls=0;
      parent.CoachPulseCentralData={matchSavePostMatchTransactional:async()=>{matchSyncCalls++;throw Object.assign(new Error('denied'),{code:'firestore/permission-denied'})}};
    `);
    assert.equal(await h.run('retrySavedMatch(state.savedMatches[0])'), false);
    assert.equal(h.run('matchSyncCalls'), 1);
    assert.equal(h.state().savedMatches[0].syncStatus, 'syncError');
    await h.run('syncPendingMatches({silent:true})');
    await h.listeners.get('online')();
    assert.equal(h.run('matchSyncCalls'), 1);
  });

  await test('historical retry initializes safely, reloads events and preserves the local draft', async () => {
    const h = matchHarness();
    const cloud = firestoreHarness();
    h.run("recordPlayerAction(state.selected,'tirCadre',4);saveCurrentMatch();");
    const local = h.state().savedMatches[0];
    const remoteOnlyEvent = {eventId:'remote-only',matchId:local.matchId,teamId:'team-u13-a',teamIds:['team-u13-a'],key:'recup',player:'TEST ALICE',ts:1};
    cloud.documents.set(`matches/${local.matchId}`, {matchId:local.matchId,teamId:'team-u13-a',teamIds:['team-u13-a'],revision:0,entryMode:'LIVE',createdAt:local.createdAt});
    cloud.documents.set('matchEvents/remote-only', remoteOnlyEvent);
    h.sandbox.parent.CoachPulseCentralData = {
      matchSavePostMatchTransactional: cloud.sandbox.matchSavePostMatchTransactional,
      matchPrepareHistoricalEventsRevision: cloud.sandbox.matchPrepareHistoricalEventsRevision,
      matchListFromFirestore: cloud.sandbox.matchListFromFirestore
    };
    await h.run('reconcileMatchesWithCloud()');
    assert(h.state().savedMatches[0].log.some(event => event.eventId === local.log[0].eventId), 'La réconciliation silencieuse doit conserver le brouillon local non synchronisé.');
    assert.equal(await h.run('syncSavedMatch(state.savedMatches[0],{silent:false})'), true);
    const saved = h.state().savedMatches[0];
    assert.equal(saved.syncStatus, 'synced');
    assert.equal(saved.eventsRevision, 1);
    assert(saved.log.some(event => event.eventId === 'remote-only'));
    assert(saved.log.some(event => event.eventId === local.log[0].eventId));
    assert(cloud.documents.has('matchEvents/remote-only'));
    assert.equal(cloud.writes.filter(write => write.type === 'delete').length, 0);
  });

  await test('local storage compacts synced history but retains unsynchronized matches losslessly', async () => {
    const h = matchHarness();
    h.run("recordPlayerAction(state.selected,'tirCadre',4);saveCurrentMatch();state.savedMatches.push({...JSON.parse(JSON.stringify(state.savedMatches[0])),id:'synced-large',matchId:'synced-large',syncStatus:'synced',revision:4,eventsRevision:3,log:Array.from({length:200},(_,i)=>({eventId:'e-'+i,payload:'x'.repeat(200)}))});save();");
    const runtime = h.state();
    const storedRaw = h.storage.get('coachStatsV170');
    const stored = JSON.parse(storedRaw);
    const pending = stored.savedMatches.find(match => match.syncStatus === 'pendingSync');
    const synced = stored.savedMatches.find(match => match.matchId === 'synced-large');
    assert.deepEqual(pending.log, runtime.savedMatches.find(match => match.syncStatus === 'pendingSync').log);
    assert.equal(synced.cloudReference, true);
    assert.equal(Object.hasOwn(synced, 'log'), false);
    assert.equal(Object.hasOwn(synced, 'players'), false);
    const fullBytes=Buffer.byteLength(JSON.stringify(runtime));
    const storedBytes=Buffer.byteLength(storedRaw);
    assert(storedBytes < fullBytes / 2);
    console.log(`  storage fixture: ${fullBytes} bytes -> ${storedBytes} bytes (${Math.round((1-storedBytes/fullBytes)*100)}% reduction)`);
    h.run("load();state.matchId='untouched-current';state.log=[];navigator.onLine=false");
    await h.run("restoreSavedMatch('synced-large')");
    assert.equal(h.state().matchId, 'untouched-current');
  });

  await test('team-scoped match runtime returns old and recent matches with grouped authorized events', async () => {
    const cloud = firestoreHarness();
    cloud.documents.set('matches/match-old', {matchId:'match-old', teamId:'team-u13-a', teamIds:['team-u13-a'], date:'2025-09-01'});
    cloud.documents.set('matches/match-recent', {matchId:'match-recent', teamId:'team-u13-a', teamIds:['team-u13-a'], date:'2026-09-01'});
    cloud.documents.set('matches/match-foreign', {matchId:'match-foreign', teamId:'team-u11-a', teamIds:['team-u11-a'], date:'2026-10-01'});
    cloud.documents.set('matchEvents/event-old', {eventId:'event-old', matchId:'match-old', teamId:'team-u13-a', teamIds:['team-u13-a'], minute:4});
    cloud.documents.set('matchEvents/event-recent', {eventId:'event-recent', matchId:'match-recent', teamId:'team-u13-a', teamIds:['team-u13-a'], minute:9});
    cloud.documents.set('matchEvents/event-foreign', {eventId:'event-foreign', matchId:'match-foreign', teamId:'team-u11-a', teamIds:['team-u11-a'], minute:2});
    const matches = await cloud.sandbox.matchListFromFirestore({});
    assert.deepEqual(Array.from(matches, match => match.matchId).sort(), ['match-old','match-recent']);
    assert.deepEqual(Array.from(matches.flatMap(match => match.events), event => event.eventId).sort(), ['event-old','event-recent']);
    assert.equal(cloud.reads.some(read => read === 'matches' || read === 'matchEvents'), false);
    assert.equal(cloud.reads.some(read => read?.collection === 'matchEvents' && read?.filter?.field === 'matchId'), false);
  });

  console.log(`Match entry guards OK (${checks} behavior groups; DOM/rendering and Firebase I/O mocked).`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
