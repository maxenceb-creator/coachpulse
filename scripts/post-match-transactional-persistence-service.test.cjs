const assert = require('node:assert/strict');
const Service = require('../shared/services/post-match-transactional-persistence-service.js');

const baseProfile = {status:'ACTIVE', permissionLevel:'SAISIE', allowedModules:['stats'], authorizedTeamIds:['team-u13']};
const baseMatch = {matchId:'match-1', teamId:'team-u13', entryMode:'FULL_POST_MATCH', players:{Alice:{but:1}}};

function mockFirestore({match=null, events=[], fail=null, beforeCommit=null, afterDiscovery=null}={}){
  const store = {match:match && structuredClone(match), events:new Map(events.map(event => [event.eventId, structuredClone(event)]))};
  const commits = [];
  const adapter = {
    doc(_db, collection, id){ return {kind:'doc',collection,id}; },
    collection(_db, collection){ return {kind:'collection',collection}; },
    where(field, operator, value){ return {field,operator,value}; },
    query(collection, ...conditions){ return {kind:'query',collection:collection.collection,conditions}; },
    async getDocs(){
      const result = {docs:[...store.events.entries()].map(([id,data]) => ({
        id, ref:{kind:'doc',collection:'matchEvents',id}, data:() => structuredClone(data)
      }))};
      if(afterDiscovery) await afterDiscovery({store});
      return result;
    },
    serverTimestamp(){ return {__serverTimestamp:true}; },
    async runTransaction(_db, callback){
      if(fail === 'before') throw Object.assign(new Error('transaction unavailable'), {code:'unavailable'});
      const pending = [];
      const transaction = {
        async get(ref){
          if(ref.collection === 'matches') return {id:ref.id,ref,exists:() => Boolean(store.match),data:() => structuredClone(store.match)};
          const event = store.events.get(ref.id);
          return {id:ref.id,ref,exists:() => Boolean(event),data:() => structuredClone(event)};
        },
        set(ref,data,options){ pending.push({type:'set',ref,data:structuredClone(data),options}); },
        delete(ref){ pending.push({type:'delete',ref}); }
      };
      const result = await callback(transaction);
      if(beforeCommit) await beforeCommit({store,pending,result});
      if(fail === 'commit') throw Object.assign(new Error('commit failed'), {code:'aborted'});
      if(result?.ok){
        pending.forEach(write => {
          if(write.ref.collection === 'matches') store.match = write.options?.merge ? {...(store.match || {}), ...write.data} : {...write.data};
          else if(write.type === 'delete') store.events.delete(write.ref.id);
          else store.events.set(write.ref.id, {...(store.events.get(write.ref.id) || {}), ...write.data});
        });
        commits.push(pending);
      }
      return result;
    }
  };
  return {adapter,store,commits};
}

async function save(mock, overrides={}){
  return Service.savePostMatchTransactional({
    db:{}, firestore:mock.adapter, profile:baseProfile, matchId:'match-1', expectedRevision:0, expectedEventsRevision:0,
    matchSnapshot:baseMatch, nextEvents:[], ...overrides
  });
}

async function initialize(mock, overrides={}){
  return Service.initializeHistoricalEventsRevision({
    db:{}, firestore:mock.adapter, profile:baseProfile, matchId:'match-1', expectedRevision:0,
    matchSnapshot:baseMatch, ...overrides
  });
}

const tests = [];
function test(name, callback){ tests.push([name, callback]); }

test('goalkeeper summary reconciles multiple rotations and survives persistence', async () => {
  const mock = mockFirestore();
  const actions = [
    ['a','tirCadreAdv'], ['a','tirCadreAdv'], ['a','tirNonCadreAdv'],
    ['b','tirCadreAdv'], ['b','tirCadreAdv'], ['b','tirCadreAdv'], ['b','butAdv'],
    ['b','tirNonCadreAdv'], ['b','tirNonCadreAdv'], ['a','tirCadreAdv'],
    ['b','tirCadreAdv'], ['b','tirCadreAdv'], ['b','butAdv'], ['b','tirNonCadreAdv']
  ];
  const nextEvents = [
    {eventId:'start', eventOrder:1, system:true, matchEventType:'goalkeeper-start', goalkeeperPlayerId:'a'},
    ...actions.map(([goalkeeperPlayerId,key], i) => ({eventId:`shot-${i}`, eventOrder:i+2, player:'Adversaire', key, goalkeeperPlayerId})),
    {eventId:'end', eventOrder:16, system:true, action:'Fin du match', t:'30:00'}
  ];
  const matchSnapshot = {...baseMatch, elapsed:1800, scoreThem:2,
    opp:{tirCadreAdv:8, tirNonCadreAdv:4, butAdv:2},
    players:{A:{playerId:'a', seconds:900, positionSeconds:{GB:900}}, B:{playerId:'b', seconds:900, positionSeconds:{GB:900}}}};
  const input = {matchSnapshot, nextEvents, nextEventsComplete:true};
  assert.equal((await save(mock, input)).ok, true);
  const summary = mock.store.match.goalkeeperSummary;
  assert.deepEqual(summary.keepers, [
    {id:'a', seconds:900, saves:3, wide:1, goals:0},
    {id:'b', seconds:900, saves:5, wide:3, goals:2}
  ]);
  assert.equal(summary.shotsComplete, true);
  assert.equal(summary.goalsComplete, true);
  assert.equal(summary.finished, true);
  assert.equal(mock.store.events.get('shot-0').goalkeeperPlayerId, 'a');
  assert.equal(mock.store.events.get('shot-0').eventOrder, 2);
  assert.equal((await save(mock, {...input, expectedRevision:1, expectedEventsRevision:1})).ok, true);
  assert.equal(mock.store.match.goalkeeperSummary.eventsRevision, 2);
  assert.equal(mock.store.events.size, nextEvents.length);
  const corrected = nextEvents.map(event => event.eventId === 'shot-0' ? {...event, t:'12:00'} : event);
  assert.equal((await save(mock, {...input, nextEvents:corrected, expectedRevision:2, expectedEventsRevision:2})).ok, true);
  assert.equal(mock.store.events.get('shot-0').goalkeeperPlayerId, null);
  assert.equal(mock.store.match.goalkeeperSummary.shotsComplete, false);
  assert.equal(mock.store.match.goalkeeperSummary.goalsComplete, true);
  assert.equal((await save(mock, {...input, nextEvents:corrected, nextEventsComplete:false,
    expectedRevision:3, expectedEventsRevision:3})).ok, true);
  assert.equal(mock.store.match.goalkeeperSummary, null);
});

test('premiere ecriture versionnee', async () => {
  const mock = mockFirestore();
  const result = await save(mock);
  assert.equal(result.revision, 1);
  assert.equal(mock.store.match.revision, 1);
});

test('premiere ecriture exhaustive sans revision distante cree match et evenements', async () => {
  const mock = mockFirestore();
  const result = await save(mock, {
    expectedEventsRevision:undefined,
    nextEventsComplete:true,
    nextEvents:[{eventId:'first-event',type:'goal'}]
  });
  assert.equal(result.ok,true);
  assert.equal(result.revision,1);
  assert.equal(result.eventsRevision,1);
  assert.equal(mock.store.match.revision,1);
  assert.equal(mock.store.events.get('first-event').matchId,'match-1');
});

test('premiere ecriture sans evenement reste autorisee', async () => {
  const mock = mockFirestore();
  const result = await save(mock, {expectedEventsRevision:undefined,nextEventsComplete:true,nextEvents:[]});
  assert.equal(result.ok,true);
  assert.equal(result.revision,1);
  assert.equal(result.eventsRevision,1);
  assert.equal(mock.store.events.size,0);
});

test('premiere ecriture hors equipe est refusee avant Firestore', async () => {
  const mock = mockFirestore();
  const result = await save(mock, {matchSnapshot:{...baseMatch,teamId:'team-u16-a'}});
  assert.equal(result.code,'TEAM_SCOPE_DENIED');
  assert.equal(mock.commits.length,0);
});

test('revision attendue identique et increment atomique', async () => {
  const mock = mockFirestore({match:{...baseMatch,revision:4,historical:'kept'}});
  const result = await save(mock, {expectedRevision:4});
  assert.equal(result.revision, 5);
  assert.equal(mock.store.match.historical, 'kept');
});

test('revision distante superieure refuse sans ecriture', async () => {
  const mock = mockFirestore({match:{...baseMatch,revision:3}});
  const result = await save(mock, {expectedRevision:2});
  assert.equal(result.code, 'REVISION_CONFLICT');
  assert.equal(mock.commits.length, 0);
});

test('revision distante invalide refuse sans ecriture', async () => {
  const mock = mockFirestore({match:{...baseMatch,revision:'3'}});
  const result = await save(mock);
  assert.equal(result.code, 'INVALID_REMOTE_REVISION');
  assert.equal(mock.commits.length, 0);
});

test('conflit entre deux educateurs', async () => {
  const mock = mockFirestore({match:{...baseMatch,revision:1}});
  assert.equal((await save(mock,{expectedRevision:1})).ok, true);
  const stale = await save(mock,{expectedRevision:1});
  assert.equal(stale.code, 'REVISION_CONFLICT');
  assert.equal(mock.store.match.revision, 2);
});

test('ajout concurrent apres decouverte refuse la sauvegarde exhaustive et conserve evenement', async () => {
  const mock = mockFirestore({
    match:{...baseMatch,revision:2,eventsRevision:4},
    events:[{eventId:'e1',matchId:'match-1',value:1}],
    afterDiscovery:({store}) => {
      store.events.set('concurrent-add',{eventId:'concurrent-add',matchId:'match-1',value:9});
      store.match.eventsRevision=5;
    }
  });
  const result = await save(mock,{expectedRevision:2,expectedEventsRevision:4,nextEvents:[{eventId:'e1',value:1}],nextEventsComplete:true});
  assert.equal(result.code,'EVENTS_REVISION_CONFLICT');
  assert.equal(mock.store.events.has('concurrent-add'),true);
  assert.equal(mock.commits.length,0);
});

test('modification concurrente apres decouverte refuse tout ecrasement', async () => {
  const mock = mockFirestore({
    match:{...baseMatch,revision:1,eventsRevision:7},
    events:[{eventId:'e1',matchId:'match-1',value:1}],
    afterDiscovery:({store}) => { store.events.get('e1').value=3; store.match.eventsRevision=8; }
  });
  const result = await save(mock,{expectedRevision:1,expectedEventsRevision:7,nextEvents:[{eventId:'e1',value:2}],nextEventsComplete:true});
  assert.equal(result.code,'EVENTS_REVISION_CONFLICT');
  assert.equal(mock.store.events.get('e1').value,3);
});

test('suppression concurrente apres decouverte est detectee', async () => {
  const mock = mockFirestore({
    match:{...baseMatch,revision:1,eventsRevision:2},
    events:[{eventId:'e1',matchId:'match-1'}],
    afterDiscovery:({store}) => { store.events.delete('e1'); store.match.eventsRevision=3; }
  });
  const result = await save(mock,{expectedRevision:1,expectedEventsRevision:2,nextEvents:[],nextEventsComplete:true});
  assert.equal(result.code,'EVENTS_REVISION_CONFLICT');
  assert.equal(mock.commits.length,0);
});

test('match historique sans eventsRevision bloque une suppression exhaustive', async () => {
  const mock = mockFirestore({match:{...baseMatch,revision:0},events:[{eventId:'legacy',matchId:'match-1'}]});
  const result = await save(mock,{nextEvents:[],nextEventsComplete:true,expectedEventsRevision:undefined});
  assert.equal(result.code,'EVENTS_REVISION_REQUIRED');
  assert.equal(result.upgradeRequired,true);
  assert.equal(mock.store.events.has('legacy'),true);
});

test('match historique peut initialiser eventsRevision sans suppression avec une liste partielle', async () => {
  const mock = mockFirestore({match:{...baseMatch,revision:0},events:[{eventId:'legacy',matchId:'match-1'}]});
  const result = await save(mock,{nextEvents:[],nextEventsComplete:false,expectedEventsRevision:undefined});
  assert.equal(result.ok,true);
  assert.equal(result.eventsRevision,1);
  assert.equal(mock.store.events.has('legacy'),true);
});

test('preparation historique dediee initialise uniquement le match sans toucher aux evenements', async () => {
  const events=[{eventId:'legacy-1',matchId:'match-1',value:1},{eventId:'legacy-2',matchId:'match-1',value:2}];
  const mock=mockFirestore({match:{...baseMatch,legacy:'kept'},events});
  const result=await initialize(mock);
  assert.equal(result.code,'EVENTS_REVISION_INITIALIZED');
  assert.equal(result.eventsRevision,0);
  assert.equal(mock.store.match.revision,1);
  assert.equal(mock.store.match.matchId,'match-1');
  assert.equal(mock.store.match.legacy,'kept');
  assert.deepEqual([...mock.store.events.values()],events);
  assert.equal(mock.commits[0].filter(write=>write.ref.collection==='matchEvents').length,0);
  const matchWrite=mock.commits[0].find(write=>write.ref.collection==='matches');
  assert.deepEqual(Object.keys(matchWrite.data).sort(), [
    'eventsRevision', 'eventsRevisionInitializedAt', 'matchId', 'revision', 'updatedAt'
  ]);
  assert.deepEqual(matchWrite.options,{merge:true});
});

test('preparation historique accepte une revision valide existante', async () => {
  const mock=mockFirestore({match:{...baseMatch,revision:4}});
  const result=await initialize(mock,{expectedRevision:4});
  assert.equal(result.code,'EVENTS_REVISION_INITIALIZED');
  assert.equal(result.previousRevision,4);
  assert.equal(result.revision,5);
  assert.equal(mock.store.match.eventsRevision,0);
});

test('preparation historique refuse une revision distante invalide', async () => {
  const mock=mockFirestore({match:{...baseMatch,revision:'0'},events:[{eventId:'keep',matchId:'match-1'}]});
  const result=await initialize(mock);
  assert.equal(result.code,'INVALID_REMOTE_REVISION');
  assert.equal(mock.commits.length,0);
  assert.equal(mock.store.events.has('keep'),true);
});

test('ajout concurrent pendant la preparation est conserve', async () => {
  const mock=mockFirestore({match:{...baseMatch,revision:0},events:[{eventId:'legacy',matchId:'match-1'}],beforeCommit:({store})=>{
    store.events.set('concurrent-add',{eventId:'concurrent-add',matchId:'match-1'});
  }});
  const result=await initialize(mock);
  assert.equal(result.ok,true);
  assert.equal(mock.store.events.has('legacy'),true);
  assert.equal(mock.store.events.has('concurrent-add'),true);
});

test('preparation historique detecte une revision de match concurrente', async () => {
  const mock=mockFirestore({match:{...baseMatch,revision:2},events:[{eventId:'keep',matchId:'match-1'}]});
  const result=await initialize(mock,{expectedRevision:1});
  assert.equal(result.code,'REVISION_CONFLICT');
  assert.equal(mock.commits.length,0);
  assert.equal(mock.store.events.has('keep'),true);
});

test('preparation historique refuse un utilisateur sans permission', async () => {
  const mock=mockFirestore({match:{...baseMatch,revision:0}});
  const result=await initialize(mock,{profile:{...baseProfile,permissionLevel:'LECTEUR'}});
  assert.equal(result.code,'PERMISSION_DENIED');
  assert.equal(mock.commits.length,0);
});

test('evenement ajoute', async () => {
  const mock = mockFirestore();
  const result = await save(mock,{nextEvents:[{eventId:'e1',type:'goal'}]});
  assert.equal(result.events.added, 1);
  assert.equal(mock.store.events.get('e1').matchId, 'match-1');
});

test('evenement modifie', async () => {
  const mock = mockFirestore({events:[{eventId:'e1',matchId:'match-1',value:1}]});
  const result = await save(mock,{nextEvents:[{eventId:'e1',value:2}]});
  assert.equal(result.events.modified, 1);
  assert.equal(mock.store.events.get('e1').value, 2);
});

test('suppression physique autorisee seulement sur liste exhaustive', async () => {
  const mock = mockFirestore({events:[{eventId:'e1',matchId:'match-1'}]});
  const result = await save(mock,{nextEventsComplete:true,deletionStrategy:'PHYSICAL'});
  assert.equal(result.events.removed, 1);
  assert.equal(mock.store.events.has('e1'), false);
});

test('suppression logique autorisee seulement sur liste exhaustive', async () => {
  const mock = mockFirestore({events:[{eventId:'e1',matchId:'match-1'}]});
  const result = await save(mock,{nextEventsComplete:true,deletionStrategy:'LOGICAL'});
  assert.equal(result.events.removed, 1);
  assert.equal(mock.store.events.get('e1').deleted, true);
});

test('liste partielle sans suppression', async () => {
  const mock = mockFirestore({events:[{eventId:'keep',matchId:'match-1'},{eventId:'unloaded',matchId:'match-1'}]});
  const result = await save(mock,{nextEvents:[{eventId:'keep',matchId:'match-1'}],nextEventsComplete:false});
  assert.equal(result.events.removed, 0);
  assert.equal(mock.store.events.has('unloaded'), true);
});

test('liste vide non exhaustive sans suppression', async () => {
  const mock = mockFirestore({events:[{eventId:'keep',matchId:'match-1'}]});
  await save(mock,{nextEvents:[]});
  assert.equal(mock.store.events.has('keep'), true);
});

test('erreur transaction et absence ecriture partielle', async () => {
  const mock = mockFirestore({events:[{eventId:'old',matchId:'match-1'}],fail:'commit'});
  const before = structuredClone([...mock.store.events]);
  const result = await save(mock,{nextEvents:[{eventId:'new'}],nextEventsComplete:true});
  assert.equal(result.code, 'aborted');
  assert.deepEqual([...mock.store.events], before);
  assert.equal(mock.store.match, null);
});

test('preservation des donnees historiques et normalisation', async () => {
  const mock = mockFirestore({match:{...baseMatch,revision:2,legacy:{kept:true}}});
  await save(mock,{expectedRevision:2,matchSnapshot:{...baseMatch,players:{Alice:{but:'2',unknown:'kept'}}}});
  assert.deepEqual(mock.store.match.legacy,{kept:true});
  assert.equal(mock.store.match.players.Alice.but,2);
  assert.equal(mock.store.match.players.Alice.unknown,'kept');
});

test('permissions module equipe et niveau refusees avant Firestore', async () => {
  const mock = mockFirestore();
  const result = await save(mock,{profile:{...baseProfile,permissionLevel:'LECTEUR'}});
  assert.equal(result.code,'PERMISSION_DENIED');
  assert.equal(mock.commits.length,0);
});

test('entraineur et entraineur adjoint autorises sur leur equipe', async () => {
  for(const role of ['ENTRAINEUR','ENTRAINEUR_ADJOINT']){
    const mock = mockFirestore();
    const result = await save(mock,{profile:{...baseProfile,role}});
    assert.equal(result.ok,true,role);
  }
});

test('statistiques manuelles ne creent aucun evenement fictif', async () => {
  const mock = mockFirestore();
  const result = await save(mock,{matchSnapshot:{...baseMatch,statsSource:'MANUAL',players:{Alice:{but:4}}}});
  assert.equal(result.events.added,0);
  assert.equal(mock.store.events.size,0);
});

test('operation trop grande refuse toute ecriture', async () => {
  const events = Array.from({length:Service.MAX_TRANSACTION_WRITES},(_,index) => ({eventId:`e${index}`}));
  const mock = mockFirestore();
  const result = await save(mock,{nextEvents:events});
  assert.equal(result.code,'TRANSACTION_TOO_LARGE');
  assert.equal(mock.commits.length,0);
});

test('service accepte explicitement les provenances Live et Apres-match', async () => {
  const mock = mockFirestore();
  const result = await save(mock,{matchSnapshot:{...baseMatch,entryMode:'LIVE',statsSource:'EVENTS'}});
  assert.equal(result.ok,true);
  assert.equal(mock.store.match.entryMode,'LIVE');
  assert.equal(mock.store.match.statsSource,'EVENTS');
});

test('evenements exclus du document match et conserves dans matchEvents', async () => {
  const event={eventId:'e1',matchId:'match-1',action:'But'};
  const mock = mockFirestore({match:{...baseMatch,revision:0,eventsRevision:0,legacy:{kept:true},log:[event],events:[event],actions:[event]}});
  const result=await save(mock,{matchSnapshot:{...baseMatch,log:[event],events:[event],actions:[event]},nextEvents:[event],nextEventsComplete:true});
  assert.equal(result.ok,true);
  assert.equal(Object.hasOwn(mock.store.match,'log'),false);
  assert.equal(Object.hasOwn(mock.store.match,'events'),false);
  assert.equal(Object.hasOwn(mock.store.match,'actions'),false);
  assert.deepEqual(mock.store.match.legacy,{kept:true});
  assert.equal(mock.store.events.get('e1').action,'But');
});

(async () => {
  for(const [name, callback] of tests){ await callback(); console.log(`PASS ${name}`); }
  console.log(`Post-match transactional persistence checks passed: ${tests.length}`);
})().catch(error => { console.error(error); process.exitCode = 1; });
