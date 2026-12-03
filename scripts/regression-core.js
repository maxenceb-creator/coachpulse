const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');

const players = require('../shared/services/players-service.js');
const teams = require('../shared/services/teams-service.js');
const permissions = require('../shared/services/permissions-service.js');
const modules = require('../shared/utils/module-registry.js');
const playerDataAudit = require('./audit-player-data.js');
const measurements = require('../shared/services/player-measurements-service.js');
const technicalTests = require('../shared/services/technical-tests-service.js');
const firestorePayload = require('../shared/utils/firestore-payload-service.js');
const firestoreQueries = require('../shared/services/firestore-query-service.js');

function loadBrowserScript(filePath, windowOverrides={}){
  const window = {
    parent:{},
    addEventListener(){},
    document:{readyState:'complete', addEventListener(){}},
    localStorage:{getItem(){ return null; }, setItem(){}, removeItem(){}},
    ...windowOverrides
  };
  window.window = window;
  window.globalThis = window;
  const context = vm.createContext({window, globalThis:window, console, setTimeout, clearTimeout});
  vm.runInContext(fs.readFileSync(filePath, 'utf8'), context, {filename:filePath});
  return window;
}

function sourceFunction(source, name){
  const start = source.indexOf(`async function ${name}(`);
  assert(start >= 0, `Fonction ${name} introuvable.`);
  const open = source.indexOf('){', start) + 1;
  assert(open > 0, `Corps de ${name} introuvable.`);
  let depth = 0;
  for(let index=open;index<source.length;index++){
    if(source[index] === '{') depth++;
    if(source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`Fin de ${name} introuvable.`);
}

function runtimeFirestore(documents, deniedCollections=[]){
  const reads = [];
  const denied = new Set(deniedCollections);
  const documentSnapshot = row => ({id:row.id, data:() => row.data});
  const snapshot = rows => ({forEach(callback){ rows.forEach(row => callback(documentSnapshot(row))); }});
  const firebaseFns = {
    collection(_db, name){ return {name}; },
    where(field, operator, value){ return {type:'where', field, operator, value}; },
    orderBy(field, direction='asc'){ return {type:'orderBy', field, direction}; },
    limit(value){ return {type:'limit', value}; },
    startAfter(value){ return {type:'startAfter', value}; },
    query(collectionRef, ...clauses){ return {collectionRef, clauses, clause:clauses[0]}; },
    doc(_db, collectionName, id){ return {collectionName, id}; },
    async getDoc(ref){
      reads.push({collection:ref.collectionName, operation:'GET', id:ref.id});
      const row = documents[ref.collectionName]?.find(item => item.id === ref.id);
      return {id:ref.id, exists:() => Boolean(row), data:() => row?.data};
    },
    async getDocs(ref){
      const collectionName = ref.name || ref.collectionRef?.name;
      const clauses = ref.clauses || (ref.clause ? [ref.clause] : []);
      reads.push({collection:collectionName, operation:'LIST', clauses, ...(clauses[0] || {global:true})});
      if(denied.has(collectionName)) throw Object.assign(new Error(`${collectionName} denied`), {code:'firestore/permission-denied'});
      const rows = documents[collectionName] || [];
      if(!clauses.length) return snapshot(rows);
      const valueAt = (data, path) => path.split('.').reduce((value, key) => value?.[key], data);
      const whereClauses = clauses.filter(clause => clause.type === 'where');
      let matching = rows.filter(row => whereClauses.every(clause => {
        const actual = valueAt(row.data, clause.field);
        if(clause.operator === 'in') return clause.value.includes(actual);
        if(clause.operator === 'array-contains-any') return Array.isArray(actual) && actual.some(value => clause.value.includes(value));
        if(clause.operator === 'array-contains') return Array.isArray(actual) && actual.includes(clause.value);
        if(clause.operator === '>=') return actual >= clause.value;
        if(clause.operator === '<=') return actual <= clause.value;
        return actual === clause.value;
      }));
      const ordered = clauses.find(clause => clause.type === 'orderBy');
      if(ordered) matching.sort((a,b) => {
        const comparison = String(valueAt(a.data, ordered.field) || '').localeCompare(String(valueAt(b.data, ordered.field) || ''));
        return ordered.direction === 'desc' ? -comparison : comparison;
      });
      const cursor = clauses.find(clause => clause.type === 'startAfter')?.value;
      if(cursor){
        const cursorIndex = matching.findIndex(row => row.id === cursor.id);
        if(cursorIndex >= 0) matching = matching.slice(cursorIndex + 1);
      }
      const max = clauses.find(clause => clause.type === 'limit')?.value;
      if(Number.isFinite(max)) matching = matching.slice(0, max);
      return snapshot(matching);
    }
  };
  return {firebaseFns, reads};
}

function testPlayerIdsAndSeasons(){
  const raw = {
    nom:'Martin',
    prenom:'Lea',
    birth:'2016-09-04',
    team:'U11 A',
    season:'2025-2026'
  };
  const normalized = players.normalizePlayer(raw);
  assert.equal(normalized.playerId, 'player-lea-martin-2016-09-04');

  const season2526 = players.playerSeasonSnapshot(normalized, '2025-2026');
  assert.equal(season2526.subCategory, 'U10');
  assert.equal(season2526.categorie, 'U11');
  assert.equal(season2526.team, 'U11 A');
  assert.equal(season2526.teamId, teams.canonicalTeamId('U11 A'));

  const season2627 = players.playerSeasonSnapshot(normalized, '2026-2027');
  assert.equal(season2627.subCategory, 'U11');
  assert.equal(season2627.categorie, 'U11');
  assert.equal(season2627.team, 'U11 A');
}

function testPlayerIdStaysStableOnEdit(){
  const previous = players.normalizePlayer({
    nom:'Lopes',
    prenom:'Coelho Myriam',
    birth:'2005-06-24',
    team:'U19',
    season:'2025-2026'
  });
  const edited = players.normalizePlayer({
    documentId:previous.playerId,
    playerId:previous.playerId,
    nom:'Coelho',
    prenom:'Myriam Lopes',
    birth:'2005-06-24',
    team:'U19',
    season:'2025-2026'
  });

  assert.equal(edited.playerId, previous.playerId);
  assert.equal(edited.id, previous.playerId);
  assert.equal(edited.nom, 'COELHO');
  assert.equal(edited.prenom, 'MYRIAM LOPES');
}

function testTeamIdsStayShared(){
  assert.equal(players.canonicalTeamId('U13 A'), teams.canonicalTeamId('U13 A'));
  assert.equal(teams.defaultTeamForSubCategory('U15'), 'U16 A');
  assert.equal(teams.categoryForSubCategory('U15'), 'U16');
}

function testTeamIdNormalizationIsIdempotent(){
  const officialNames = ['U7 A','U9 A','U11 A','U13 A','U13 B','U16 A','U19','R1'];
  officialNames.forEach(name => {
    const expected = `team-${name.toLowerCase().replace(/\s+/g, '-')}`;
    assert.equal(teams.canonicalTeamId(name), expected);
    assert.equal(teams.canonicalTeamId(expected), expected);
    assert.equal(teams.canonicalTeamId(expected.toUpperCase()), expected);
    let repeated = name;
    for(let index=0;index<20;index++) repeated = teams.canonicalTeamId(repeated);
    assert.equal(repeated, expected, `${name} doit rester stable après 20 normalisations.`);
  });
  assert.equal(teams.canonicalTeamId('team-team-team-u13-a'), 'team-u13-a');
  ['global','team-global','team-team-global','team-team-team-global'].forEach(value => {
    assert.equal(teams.canonicalTeamId(value), '', `${value} ne doit jamais être une équipe valide.`);
    assert.equal(players.canonicalTeamId(value), '', `${value} doit être supprimé des affectations joueuses.`);
  });

  const seed = {
    documentId:'stable-team-player', playerId:'stable-team-player', nom:'DUPONT', prenom:'AVA', birth:'2013-02-01',
    categorie:'U13', subCategory:'U13', team:'U13 A', teamId:'team-team-u13-a',
    teamIds:['team-u13-a','team-team-u13-a','team-global','team-team-global'],
    teamAssignments:[
      {teamId:'team-team-u13-a', teamIds:['team-u13-a','team-team-u13-a','team-global'], startDate:'2026-07-01'},
      {teamId:'team-u11-a', teamIds:['TEAM-U11-A'], endDate:'2026-08-31'}
    ],
    seasonHistory:{'2026-2027':{categorie:'U13',subCategory:'U13',team:'U13 A',teamId:'team-team-team-u13-a',teamIds:['team-u13-a','team-global']}}
  };
  let normalized = players.normalizePlayerForWrite(seed, {nowIso:'2026-09-02T00:00:00.000Z'});
  const teamState = value => ({teamId:value.teamId, teamIds:value.teamIds, teamAssignments:value.teamAssignments, seasonHistory:value.seasonHistory});
  const expectedState = structuredClone(teamState(normalized));
  for(let index=0;index<20;index++){
    normalized = players.normalizePlayerForWrite(normalized, {nowIso:'2026-09-02T00:00:00.000Z'});
    assert.deepEqual(teamState(normalized), expectedState, `Les références Team ont changé à la normalisation ${index + 2}.`);
  }
  assert.deepEqual(normalized.teamIds, ['team-u13-a']);
  assert.deepEqual(normalized.rosterTeamIds, ['team-u13-a','team-u11-a']);
  assert(!JSON.stringify(teamState(normalized)).includes('global'));

  const playersSource = fs.readFileSync('shared/services/players-service.js', 'utf8');
  const readPath = playersSource.match(/async function listPlayers[\s\S]*?\n  }\n\n  async function readFirestorePlayers/)?.[0] || '';
  assert(readPath && !readPath.includes('setDoc('), 'Une lecture de players ne doit jamais réécrire Firestore.');
  const appSource = fs.readFileSync('app.js', 'utf8');
  const migration = appSource.match(/async function adminRepairTeamIds[\s\S]*?\n}\nasync function adminListTeamsAndSettings/)?.[0] || '';
  assert(migration.includes('normalizePlayerTeamReferences'), 'La migration doit utiliser le normaliseur canonique partagé.');
  assert(migration.includes('teamAssignments') && migration.includes('seasonHistory'), 'La migration doit réparer les affectations et historiques sans les supprimer.');
}

function testManualTeamEditOverridesDefaultCategoryTeam(){
  const edited = players.normalizePlayer({
    playerId:'player-u16-surclassement',
    nom:'Martin',
    prenom:'Ava',
    birth:'2010-03-01',
    team:'U19',
    teamId:teams.canonicalTeamId('U19'),
    teamIds:[teams.canonicalTeamId('U16 A'), teams.canonicalTeamId('U19')],
    currentSeason:'2026-2027',
    seasonHistory:{
      '2026-2027':{
        categorie:'U16',
        subCategory:'U16',
        team:'U19',
        teamId:teams.canonicalTeamId('U19'),
        teamIds:[teams.canonicalTeamId('U16 A'), teams.canonicalTeamId('U19')]
      }
    }
  });

  assert.equal(edited.team, 'U19');
  assert.equal(edited.teamId, teams.canonicalTeamId('U19'));
  assert(edited.teamIds.includes(teams.canonicalTeamId('U16 A')));
  assert(edited.teamIds.includes(teams.canonicalTeamId('U19')));
}

function testEditedTeamIdsDoNotReAddRemovedEligibleTeam(){
  const u16Id = teams.canonicalTeamId('U16 A');
  const u19Id = teams.canonicalTeamId('U19');
  const edited = players.normalizePlayer({
    playerId:'player-u16-keeps-explicit-teamids',
    nom:'Dupont',
    prenom:'Lina',
    birth:'2011-02-01',
    team:'U16 A',
    teamId:u16Id,
    teamIds:[u16Id],
    currentSeason:'2026-2027',
    seasonHistory:{
      '2026-2027':{
        categorie:'U16',
        subCategory:'U16',
        team:'U16 A',
        teamId:u16Id,
        teamIds:[u16Id]
      }
    }
  });

  assert.equal(edited.teamId, u16Id);
  assert(edited.teamIds.includes(u16Id));
  assert(!edited.teamIds.includes(u19Id));
}

function testPlayerFilteringAndDedupe(){
  const active = players.normalizePlayer({nom:'Dupont', prenom:'Ava', birth:'2014-01-02', status:'active'});
  const duplicate = {...active, photo:'updated-photo'};
  const archived = players.normalizePlayer({nom:'Archive', prenom:'Zoé', birth:'2013-03-04', status:'archived'});
  const rows = players.filterPlayers([active, duplicate, archived], {season:'2025-2026'});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].playerId, active.playerId);
}

function testPermissions(){
  const u13Id = teams.canonicalTeamId('U13 A');
  const u16Id = teams.canonicalTeamId('U16 A');
  const scopedCoach = permissions.defaultProfile({uid:'coach-u13', email:'coach@club.test'}, 'ENTRAINEUR', 'SAISIE');
  scopedCoach.authorizedTeamIds = [u13Id];

  assert.equal(permissions.canAccessTeam(scopedCoach, u13Id), true);
  assert.equal(permissions.canAccessTeam(scopedCoach, u16Id), false);
  assert.equal(permissions.canAccessPlayer(scopedCoach, {playerId:'p1', teamId:u13Id}), true);
  assert.equal(permissions.canAccessPlayer(scopedCoach, {playerId:'p2', teamId:u16Id}), false);
  assert.equal(permissions.canAccessRecord(scopedCoach, {playerId:'p1', playerSnapshot:{teamIds:[u13Id]}}), true);
  assert.equal(permissions.canAccessRecord(scopedCoach, {playerId:'p2', playerSnapshot:{teamIds:[u16Id]}}), false);

  const admin = permissions.defaultProfile({uid:'admin', email:'admin@club.test'}, 'DIRIGEANT', 'ADMIN');
  assert.equal(permissions.canAccessTeam(admin, u16Id), true);
  assert.equal(permissions.canAccessPlayer(admin, {playerId:'p2', teamId:u16Id}), true);
  assert.equal(permissions.canPerformAction(admin, {id:'database'}, 'delete'), true);
}

function testPermissionUpdateDoesNotPromoteRole(){
  const u13Id = teams.canonicalTeamId('U13 A');
  const firestore = new Map();
  const initial = permissions.defaultProfile({uid:'coach-permissions'}, 'ENTRAINEUR', 'SAISIE');
  initial.allowedModules = ['presences'];
  initial.modulePermissions = {presences:{read:true, write:false}};
  firestore.set(initial.uid, structuredClone(initial));

  const before = structuredClone(firestore.get(initial.uid));
  firestore.set(initial.uid, {
    ...before,
    modulePermissions:{presences:{read:true, write:true}}
  });
  const reloaded = structuredClone(firestore.get(initial.uid));

  assert.equal(reloaded.role, 'ENTRAINEUR');
  assert.equal(permissions.isAdminRole(reloaded), false);
  assert.equal(permissions.canManageCoreData(reloaded), false);
  assert.equal(reloaded.permissionLevel, 'SAISIE');
  assert.deepEqual(reloaded.modulePermissions, {presences:{read:true, write:true}});
  assert.deepEqual(
    Object.keys(reloaded).filter(key => JSON.stringify(reloaded[key]) !== JSON.stringify(before[key])),
    ['modulePermissions']
  );

  const appSource = fs.readFileSync('app.js', 'utf8');
  const adminDetection = appSource.match(/function isAdminLikeProfile[\s\S]*?\n}/)?.[0] || '';
  assert(adminDetection && !adminDetection.includes('permissionLevel') && !adminDetection.includes('permissionLabel'), 'Une permission ne doit jamais être interprétée comme un rôle Admin.');
  const accessSave = appSource.match(/if\(saveUid\)[\s\S]*?notifySuccess\('Accès utilisateur mis à jour\.'\);/)?.[0] || '';
  assert(accessSave.includes('firebaseFns.updateDoc('), 'La carte modulePermissions doit remplacer l’ancienne valeur Firestore sans conserver des droits retirés.');

  const demoted = {
    ...permissions.defaultProfile({uid:'former-admin'}, 'ENTRAINEUR', 'LECTEUR'),
    legacyRole:'ADMIN', businessRole:'ADMIN', userRole:'ADMIN', isAdmin:true, admin:true,
    allowedModules:['presences'], modulePermissions:{presences:'read'}
  };
  assert.equal(permissions.isAdminRole(demoted), false, 'Une permissionLevel explicite non-admin doit primer sur tous les marqueurs admin historiques.');
  assert.equal(permissions.canPerformAction(demoted, {id:'presences'}, 'read'), true);
  assert.equal(permissions.canPerformAction(demoted, {id:'presences'}, 'write'), false);
  demoted.permissionLevel = 'EDITEUR';
  demoted.modulePermissions.presences = 'edit';
  assert.equal(permissions.canPerformAction(demoted, {id:'presences'}, 'write'), true, 'Lecteur vers éditeur doit être effectif sans refresh complet.');
  demoted.allowedModules = [];
  demoted.modulePermissions = {};
  assert.equal(permissions.canPerformAction(demoted, {id:'presences'}, 'read'), false, 'La suppression du dernier accès module doit survivre aux anciens rôles.');
  demoted.permissionLevel = 'ADMIN';
  assert.equal(permissions.canPerformAction(demoted, {id:'presences'}, 'write'), true, 'Non-admin vers admin doit ouvrir les droits.');
  demoted.permissionLevel = 'LECTEUR';
  assert.equal(permissions.canPerformAction(demoted, {id:'presences'}, 'write'), false, 'Admin vers non-admin doit retirer immédiatement les droits élevés.');

  const staleTeams = {authorizedTeamIds:[], teamIds:[], allowedTeamIds:[], authorizedTeams:['team-old'], equipesAutorisees:['team-old']};
  assert.deepEqual(permissions.getAuthorizedTeamIds(staleTeams), [], 'Les champs équipe historiques ne doivent pas réinjecter un accès supprimé du modèle canonique.');
  assert(accessSave.includes('legacyRole:role') && accessSave.includes('isAdmin:permissionLevel === \'ADMIN\''), 'La sauvegarde doit neutraliser les marqueurs admin historiques.');
  assert(appSource.includes('startStaffProfileSubscription();'), 'Le contexte utilisateur doit écouter les modifications Firestore en temps réel.');
  assert(!appSource.includes('isSeedAdminEmail'), 'Aucun email, même historique, ne doit déclencher une promotion Admin.');
  assert(!appSource.includes('applyAdminProfileRepair'), 'Le login ne doit jamais réparer un profil existant en augmentant ses droits.');
  const profileLoad = appSource.match(/async function ensureUserProfile[\s\S]*?\n}\n/)?.[0] || '';
  assert(profileLoad.includes("const loginPatch = {lastLoginAt:firebaseFns.serverTimestamp(), email:user.email}"));
  assert(!profileLoad.includes("permissionLevel = 'ADMIN'") && !profileLoad.includes('allowedModules = modules'));

  for(const level of ['LECTEUR','EDITEUR']){
    const stored = {
      uid:`maxence-coach-${level.toLowerCase()}`,
      email:'maxence.boisdron+coach@club.test',
      role:'ENTRAINEUR', businessRole:'ENTRAINEUR', legacyRole:'ADMIN', userRole:'ADMIN',
      permissionLevel:level, permission:'ADMIN', accessLevel:'ADMIN', isAdmin:true, admin:true,
      authorizedTeamIds:[u13Id], teamIds:[u13Id], allowedTeamIds:[u13Id],
      allowedModules:['presences'], modulePermissions:{presences:level === 'EDITEUR' ? 'edit' : 'read'}, status:'ACTIVE'
    };
    const afterLoad = structuredClone(stored);
    const afterRefresh = structuredClone(afterLoad);
    const afterReconnect = structuredClone(afterRefresh);
    [afterLoad, afterRefresh, afterReconnect].forEach(profile => {
      assert.equal(permissions.getRole(profile), 'ENTRAINEUR');
      assert.equal(permissions.normalizePermission(null, profile), level);
      assert.equal(permissions.isAdminRole(profile), false);
      assert.deepEqual(permissions.getAuthorizedTeamIds(profile), [u13Id]);
      assert.deepEqual(profile.allowedModules, ['presences']);
    });
  }
}

function testAttendanceRosterUsesActiveTeamAssignmentAtSessionDate(){
  const u13Id = teams.canonicalTeamId('U13 A');
  const u16Id = teams.canonicalTeamId('U16 A');
  const u11Id = teams.canonicalTeamId('U11 A');
  const sessionDate = '2026-09-15';
  const roster = players.playersForTeamAtDate([
    {documentId:'u13-valid', playerId:'u13-valid', nom:'Valid', prenom:'U13', status:'active', teamAssignments:[{teamId:u13Id, startDate:'2026-07-01', endDate:'2027-06-30'}]},
    {documentId:'other-team', playerId:'other-team', nom:'Other', prenom:'Team', status:'active', teamAssignments:[{teamId:u16Id, startDate:'2026-07-01', endDate:'2027-06-30'}]},
    {documentId:'no-active-team', playerId:'no-active-team', nom:'No', prenom:'Team', status:'active', teamAssignments:[{teamId:u13Id, startDate:'2026-10-01'}]},
    {documentId:'ended-assignment', playerId:'ended-assignment', nom:'Ended', prenom:'U13', status:'active', teamAssignments:[{teamId:u13Id, startDate:'2025-07-01', endDate:'2026-06-30'}]},
    {documentId:'valid-open-ended', playerId:'valid-open-ended', nom:'Open', prenom:'U13', status:'active', teamAssignments:[{teamId:u13Id, effectiveFrom:'2026-08-20'}]}
  ], u13Id, sessionDate);
  assert.deepEqual(roster.map(player => player.playerId).sort(), ['u13-valid','valid-open-ended']);

  const secondaryRoster = players.playersForTeamAtDate([
    {documentId:'secondary-u11', playerId:'secondary-u11', nom:'Bompard', prenom:'Lisa', status:'active', teamId:u13Id, teamIds:[u13Id, u11Id]}
  ], u11Id, sessionDate);
  assert.deepEqual(secondaryRoster.map(player => player.playerId), ['secondary-u11'], 'Une joueuse avec un second teamId doit apparaître dans la feuille de présence de cette équipe.');

  const u13bId = teams.canonicalTeamId('U13 B');
  const multiTeamRows = [
    {documentId:'multi-valid', playerId:'multi-valid', nom:'Multi', prenom:'Team', status:'active', teamId:u13Id, teamIds:[u11Id,u13Id,u16Id]},
    {documentId:'u13b-only', playerId:'u13b-only', nom:'Only', prenom:'U13B', status:'active', teamId:u13bId, teamIds:[u13bId]},
    {documentId:'fake-global', playerId:'fake-global', nom:'Fake', prenom:'Global', status:'active', teamId:'team-team-global', teamIds:['team-global']}
  ];
  assert.deepEqual(players.playersForTeamAtDate(multiTeamRows, u11Id, sessionDate).map(p => p.playerId), ['multi-valid']);
  assert.deepEqual(players.playersForTeamAtDate(multiTeamRows, u13Id, sessionDate).map(p => p.playerId), ['multi-valid']);
  assert.deepEqual(players.playersForTeamAtDate(multiTeamRows, u13bId, sessionDate).map(p => p.playerId), ['u13b-only']);
  assert.deepEqual(players.playersForTeamAtDate(multiTeamRows, u16Id, sessionDate).map(p => p.playerId), ['multi-valid']);
}
async function testScopedPlayerReadFiltersInFirestore(){
  players.invalidatePlayersCache();
  const u13Id = teams.canonicalTeamId('U13 A');
  const u16Id = teams.canonicalTeamId('U16 A');
  const rows = [
    {id:'u13-primary', data:{playerId:'u13-primary', nom:'A', teamId:u13Id}},
    {id:'u13-secondary', data:{playerId:'u13-secondary', nom:'B', teamId:u16Id, teamIds:[u16Id,u13Id]}},
    {id:'u13-history-only', data:{playerId:'u13-history-only', nom:'History', teamId:u16Id, teamIds:[u16Id], rosterTeamIds:[u13Id,u16Id], seasonHistory:{'2026-2027':{teamId:u13Id}}}},
    {id:'u16-only', data:{playerId:'u16-only', nom:'C', teamId:u16Id}}
  ];
  let unscopedReads = 0;
  const firebaseFns = {
    collection(_db, name){ return {name}; },
    where(field, operator, value){ return {field, operator, value}; },
    query(collection, constraint){ return {collection, constraint}; },
    async getDocs(ref){
      if(ref.name){ unscopedReads++; return snapshot(rows); }
      const {field, operator, value} = ref.constraint;
      const matching = rows.filter(row => operator === 'in'
        ? value.includes(row.data[field])
        : (row.data[field] || []).some(item => value.includes(item)));
      return snapshot(matching);
    }
  };
  function snapshot(source){ return {forEach(callback){ source.forEach(row => callback({id:row.id, data:()=>row.data})); }}; }
  const scoped = await players.readFirestorePlayers({firebaseFns, db:{}, accessAllPlayers:false, authorizedTeamIds:[u13Id], forceRefresh:true});
  assert.deepEqual(scoped.map(player => player.playerId).sort(), ['u13-history-only','u13-primary','u13-secondary']);
  assert.equal(unscopedReads, 0, 'Un entraîneur limité ne doit jamais télécharger toute la collection players.');
}

async function testHomeDashboardTeamReadStaysScoped(){
  teams.invalidateTeamsCache();
  const authorizedTeamId = teams.canonicalTeamId('U13 A');
  const forbiddenTeamId = teams.canonicalTeamId('U16 A');
  const rows = [
    {id:authorizedTeamId, data:{teamId:authorizedTeamId, name:'U13 A'}},
    {id:forbiddenTeamId, data:{teamId:forbiddenTeamId, name:'U16 A'}}
  ];
  let globalReads = 0;
  let allowGlobalRead = false;
  const queriedIds = [];
  const firebaseFns = {
    collection(_db, name){ return {name}; },
    documentId(){ return '__name__'; },
    where(field, operator, value){ return {field, operator, value}; },
    query(collection, constraint){ return {collection, constraint}; },
    async getDocs(ref){
      if(ref.name){
        globalReads++;
        if(!allowGlobalRead) throw new Error('Missing or insufficient permissions.');
        return snapshot(rows);
      }
      queriedIds.push(...ref.constraint.value);
      return snapshot(rows.filter(row => ref.constraint.value.includes(row.id)));
    }
  };
  function snapshot(source){ return {forEach(callback){ source.forEach(row => callback({id:row.id, data:()=>row.data})); }}; }

  const staffRows = await teams.listTeams({firebaseFns, db:{}, accessAllTeams:false, authorizedTeamIds:[authorizedTeamId]}, {includeArchived:true});
  assert.equal(globalReads, 0, 'Le chargement normal du dashboard non-admin ne doit pas lancer la query globale teams refusée par Firestore.');
  assert.deepEqual(queriedIds, [authorizedTeamId], 'La query teams doit garantir le périmètre autorisé dans Firestore.');
  assert(staffRows.some(team => team.teamId === authorizedTeamId), 'L’équipe autorisée doit rester disponible.');

  teams.invalidateTeamsCache();
  allowGlobalRead = true;
  await teams.listTeams({firebaseFns, db:{}, accessAllTeams:true}, {includeArchived:true});
  assert.equal(globalReads, 1, 'Le compte ADMIN doit conserver la lecture globale autorisée.');
  teams.invalidateTeamsCache();
}

async function testPresenceScopedRosterSurvivesColdReloadReconnect(){
  const u13a = teams.canonicalTeamId('U13 A');
  const u13b = teams.canonicalTeamId('U13 B');
  const u11a = teams.canonicalTeamId('U11 A');
  const rows = [
    {id:'direct-u13a', data:{playerId:'direct-u13a', nom:'Direct', status:'active', teamId:u13a, teamIds:[u13a], rosterTeamIds:[u13a]}},
    {id:'history-u13a', data:{playerId:'history-u13a', nom:'History', status:'active', teamId:u11a, teamIds:[u11a], rosterTeamIds:[u11a,u13a], seasonHistory:{'2026-2027':{teamId:u13a, teamIds:[u13a]}}}},
    {id:'multi-team', data:{playerId:'multi-team', nom:'Multi', status:'active', teamId:u11a, teamIds:[u11a], rosterTeamIds:[u11a,u13a], teamAssignments:[{teamId:u13a,startDate:'2026-07-01'},{teamId:u11a,startDate:'2026-07-01'}]}},
    {id:'u13b-only', data:{playerId:'u13b-only', nom:'U13B', status:'active', teamId:u13b, teamIds:[u13b], rosterTeamIds:[u13b]}}
  ];
  let globalReads = 0;
  const firebaseFns = {
    collection(_db, name){ return {name}; },
    where(field, operator, value){ return {field, operator, value}; },
    query(collection, constraint){ return {collection, constraint}; },
    async getDocs(ref){
      if(ref.name){ globalReads++; return snapshot(rows); }
      const {field, operator, value} = ref.constraint;
      const matching = rows.filter(row => operator === 'in'
        ? value.includes(row.data[field])
        : (row.data[field] || []).some(item => value.includes(item)));
      return snapshot(matching);
    }
  };
  function snapshot(source){ return {forEach(callback){ source.forEach(row => callback({id:row.id, data:()=>row.data})); }}; }
  const previousStorage = global.localStorage;
  global.localStorage = {
    values:new Map([['coachpulse:centralPlayers', JSON.stringify([...rows.map(row => row.data), {playerId:'stale-foreign',teamId:u13b,teamIds:[u13b]}])]]),
    getItem(key){ return this.values.get(key) || null; },
    setItem(key, value){ this.values.set(key, value); }
  };
  try{
    const expected = ['direct-u13a','history-u13a','multi-team'];
    for(const phase of ['cold-cache','reload','reconnect','next-day']){
      players.invalidatePlayersCache();
      if(phase === 'cold-cache') global.localStorage.values.clear();
      const downloaded = await players.readFirestorePlayers({firebaseFns, db:{}, accessAllPlayers:false, authorizedTeamIds:[u13a], forceRefresh:true});
      const date = phase === 'next-day' ? '2026-09-01' : '2026-08-31';
      assert.deepEqual(players.playersForTeamAtDate(downloaded, u13a, date).map(player => player.playerId).sort(), expected, `Roster instable pendant ${phase}.`);
      assert(!downloaded.some(player => player.playerId === 'u13b-only' || player.playerId === 'stale-foreign'), `Une joueuse hors scope a fui pendant ${phase}.`);
    }
    assert.equal(globalReads, 0, 'Le scénario cache vide/reload/reconnexion ne doit jamais lire globalement players.');
  }finally{
    global.localStorage = previousStorage;
    players.invalidatePlayersCache();
  }
}

function testPresenceUsesExplicitScopedRoster(){
  const source = fs.readFileSync('pages/presences.html', 'utf8');
  const rosterPath = source.match(/function playersForTeam\(teamId, dateValue\)[\s\S]*?\n      function normalizePresenceEventForStorage/)?.[0] || '';
  assert(rosterPath.includes('presenceScopedPlayers'), 'Présences doit utiliser directement le résultat scoped chargé.');
  assert(!rosterPath.includes('const rows = service?.readCachedPlayers'), 'Le cache ne doit pas être la source primaire du roster Présences.');
  const cloudPath = source.match(/async function initPresenceCloud\(\)[\s\S]*?\n      initTabs\(\)/)?.[0] || '';
  assert(cloudPath.includes('presenceScopedPlayers = Array.isArray(loadedPlayers) ? loadedPlayers : []'), 'Le chargement Présences doit conserver explicitement les joueuses retournées.');
}

function testPlayerMeasurementsAreIndependentAndHistorical(){
  const first=measurements.parse({playerId:'player-a',teamId:'team-u13',heightCm:'154',weightKg:'45,2',measuredAt:'2026-09-02'});
  const second=measurements.parse({playerId:'player-a',teamId:'team-u13',heightCm:156,weightKg:46.1,measuredAt:'2026-11-10'});
  const third=measurements.parse({playerId:'player-a',teamId:'team-u13',heightCm:157,weightKg:47,measuredAt:'2027-01-15'});
  assert.equal(first.season,'2026-2027');
  assert.equal(first.weightKg,45.2);
  assert.equal(measurements.latest([first,third,second]),third);
  assert.equal(measurements.sortLatest([first,third,second]).length,3);
  assert(!Object.prototype.hasOwnProperty.call(first,'injuryId'),'Une mesure ne doit jamais dépendre d’une blessure.');
  assert.equal(measurements.validate({...first,heightCm:20}).success,false);
  assert.equal(measurements.validate({...first,weightKg:500}).success,false);
  assert.equal(measurements.validate({...first,measuredAt:''}).success,false);
  const appSource=fs.readFileSync('app.js','utf8'),medicalSource=fs.readFileSync('pages/suivi-medical.html','utf8'),rules=fs.readFileSync('firestore.rules','utf8');
  assert(appSource.includes("firebaseFns.collection(db,'playerMeasurements')"));
  assert(medicalSource.includes('CoachPulsePlayerMeasurementsService.getLatest'),'Le médical doit consulter la source de vérité des mesures.');
  assert(medicalSource.includes('id="addMeasurementBtn"')&&medicalSource.includes('Ajouter une mesure'),'Le médical doit proposer une action visible pour une première mesure.');
  assert(medicalSource.includes('id="measurementEditor"')&&medicalSource.includes('hidden'),'Le formulaire de mesure doit rester masqué hors saisie.');
  assert(medicalSource.includes('id="saveMeasurementBtn"')&&medicalSource.includes('Enregistrer la mesure'),'La saisie doit avoir son propre bouton de sauvegarde.');
  assert(medicalSource.includes('id="cancelMeasurementBtn"')&&medicalSource.includes('Annuler'),'La saisie doit pouvoir être annulée.');
  const measurementSave=medicalSource.match(/async function saveMedicalMeasurement[\s\S]*?\n}\nfunction bindMeasurementInputs/);
  assert(measurementSave,'La sauvegarde dédiée des mesures doit rester disponible.');
  assert(!measurementSave[0].includes('injuryId')&&!measurementSave[0].includes('saveUpdate'),'La sauvegarde des mesures ne doit dépendre d’aucune blessure.');
  assert(rules.includes('match /playerMeasurements/{measurementId}'),'Les mesures doivent être protégées par les règles Firestore.');
}
async function testMeasurementSaveWithoutSelectedInjuryPersistsAfterReload(){
  const stored=[];let injuryWrites=0;
  global.CoachPulseCentralData={
    playerMeasurementsAdd:async row=>{stored.push({...row,measurementId:measurements.measurementId(row.playerId,row.measuredAt)});return stored.at(-1)},
    playerMeasurementsList:async playerId=>stored.filter(row=>row.playerId===playerId),
    medicalSaveInjury:async()=>{injuryWrites+=1}
  };
  await measurements.add({playerId:'player-no-injury',teamId:'team-u13',heightCm:160,weightKg:'51,2',measuredAt:'2026-08-24'});
  const afterReload=await measurements.getLatest('player-no-injury');
  assert.equal(afterReload.playerId,'player-no-injury');
  assert.equal(afterReload.heightCm,160);assert.equal(afterReload.weightKg,51.2);
  assert.equal(stored.length,1,'La mesure doit être persistée sans écraser un historique inexistant.');
  assert.equal(injuryWrites,0,'Aucune fausse blessure ne doit être créée.');
  await measurements.add({playerId:'player-no-injury',teamId:'team-u13',heightCm:161,weightKg:51.7,measuredAt:'2026-10-15'});
  const latestAfterSecondReload=await measurements.getLatest('player-no-injury');
  assert.equal(stored.length,2,'Une nouvelle date doit conserver la première mesure.');
  assert.equal(latestAfterSecondReload.heightCm,161);assert.equal(latestAfterSecondReload.measuredAt,'2026-10-15');
  delete global.CoachPulseCentralData;
}

function testPermissionsRespectTeamHistoryAndModuleScope(){
  const u13Id = teams.canonicalTeamId('U13 A');
  const u16Id = teams.canonicalTeamId('U16 A');
  const scopedCoach = permissions.defaultProfile({uid:'coach-u13', email:'coach@club.test'}, 'ENTRAINEUR', 'SAISIE');
  scopedCoach.authorizedTeamIds = [u13Id];
  scopedCoach.allowedModules = ['playerProfile'];
  scopedCoach.modulePermissions = {
    playerProfile:{read:true, write:false},
    database:{read:false, write:false}
  };

  assert.equal(permissions.canAccessPlayer(scopedCoach, {
    playerId:'player-history',
    teamId:u16Id,
    seasonHistory:{'2025-2026':{teamId:u13Id}}
  }), true);
  assert.equal(permissions.canViewModule(scopedCoach, {id:'playerProfile', active:true}), true);
  assert.equal(permissions.canEditModule(scopedCoach, {id:'playerProfile', active:true}), false);
  assert.equal(permissions.canViewModule(scopedCoach, {id:'database', active:true}), false);
}

function testModuleAllPlayersScopeStaysModuleSpecific(){
  const u13Id = teams.canonicalTeamId('U13 A');
  const u16Id = teams.canonicalTeamId('U16 A');
  const scopedCoach = permissions.defaultProfile({uid:'prep-u13', email:'prep@club.test'}, 'PREPARATEUR_PHYSIQUE', 'SAISIE');
  scopedCoach.authorizedTeamIds = [u13Id];
  scopedCoach.allowedModules = ['tests-athletiques', 'presences'];
  scopedCoach.modulePermissions = {
    'tests-athletiques':{read:true, write:true},
    presences:{read:true, write:true}
  };
  scopedCoach.moduleScopes = {
    'tests-athletiques':{allPlayers:true}
  };
  const u16Player = {playerId:'player-u16', teamId:u16Id, teamIds:[u16Id]};
  const u16Record = {playerId:'player-u16', teamId:u16Id, playerSnapshot:u16Player};

  assert.equal(permissions.canAccessPlayer(scopedCoach, u16Player), false);
  assert.equal(permissions.canAccessAllPlayersForModule(scopedCoach, 'tests-athletiques'), true);
  assert.equal(permissions.canAccessPlayerForModule(scopedCoach, u16Player, 'tests-athletiques'), true);
  assert.equal(permissions.canAccessRecordForModule(scopedCoach, u16Record, 'tests-athletiques'), true);
  assert.equal(permissions.filterAuthorizedPlayersForModule(scopedCoach, [u16Player], 'tests-athletiques').length, 1);
  assert.equal(permissions.canAccessAllPlayersForModule(scopedCoach, 'presences'), false);
  assert.equal(permissions.canAccessPlayerForModule(scopedCoach, u16Player, 'presences'), false);
  assert.equal(permissions.filterAuthorizedPlayersForModule(scopedCoach, [u16Player], 'presences').length, 0);
}

function testModuleRegistry(){
  const catalog = modules.moduleRegistry();
  const ids = catalog.map(module => module.id);
  assert(ids.includes('database'));
  assert(ids.includes('playerProfile'));
  assert(ids.includes('teamProfile'));
  assert(ids.includes('tests-athletiques'));

  const databaseTool = modules.moduleToTool(modules.getModule('database'));
  assert.equal(databaseTool.admin, true);
  assert.equal(databaseTool.src, 'pages/admin-database.html');
}

function testAthleticTestsStayLinkedToPlayerAndTeamIds(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const athleticSource = fs.readFileSync('pages/tests-athletiques.html', 'utf8');
  const playerProfileRenderSource = fs.readFileSync('pages/player-profile/playerProfileRender.js', 'utf8');

  assert(appSource.includes("vma:{type:'vma'"), 'La VMA doit rester normalisée dans les métriques athlétiques.');
  assert(playerProfileRenderSource.includes("vma:{label:'VMA'"), 'La fiche individuelle doit afficher la VMA athlétique.');
  assert(appSource.includes('const readScopedPhysicalTests = async () =>'), 'Les tests athlétiques Firestore doivent être lus via une requête limitée au périmètre autorisé.');
  assert(appSource.includes("readWhere('teamIds', 'array-contains-any', chunk)"), 'Les tests athlétiques doivent pouvoir être récupérés par teamIds.');
  assert(appSource.includes("readWhere('playerId', 'in', chunk)"), 'Les tests athlétiques doivent pouvoir être récupérés par playerId.');
  assert(appSource.includes('normalizeAthleticRows(rawRows, players)'), 'Les tests athlétiques chargés doivent être normalisés avant affichage.');
  assert(appSource.includes("scopedRecordsForModuleAccess(") && appSource.includes("'tests-athletiques'"), 'Les tests athlétiques chargés doivent être filtrés par autorisations et scopes module.');
  assert(appSource.includes('function firestoreSafeData'), 'Les écritures Firestore doivent nettoyer les objets non sérialisables.');
  assert(appSource.includes('const tests = athleticTestsFromRow(test);'), 'La sauvegarde athlétique doit reconstruire des tests plats avant Firestore.');
  assert(appSource.includes('...firestoreSafeData(clean)'), 'La sauvegarde athlétique doit envoyer un payload compatible Firestore.');
  assert(appSource.includes("readTeamScopedByIdOrIds(name, [teamId]"), 'La fiche équipe doit lire les tests via le contrat teamId/teamIds.');
  assert(athleticSource.includes('playerSnapshotForAthletic'), 'La page Tests athlétiques doit envoyer une snapshot joueuse.');
  assert(athleticSource.includes('teamIds:snapshot.teamIds'), 'La page Tests athlétiques doit envoyer les teamIds dans le payload.');
}

function testMedicalDataStayLinkedToPlayerAndTeamIds(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const medicalSource = fs.readFileSync('pages/suivi-medical.html', 'utf8');

  assert(appSource.includes('function medicalTeamIdsFromSources'), 'Le médical doit centraliser les teamIds.');
  assert(appSource.includes('const enrichAndFilter = source =>'), 'Les lectures médicales doivent hériter du périmètre des blessures parentes.');
  assert(appSource.includes("scopedRecordsForModuleAccess(scopedInjuries, 'medical')"), 'Les lectures médicales doivent être filtrées par autorisations et scopes module.');
  assert(appSource.includes("['medicalFollowUps','medicalFollowUps']"), 'Les suivis médicaux doivent être lus dans le périmètre playerId/teamId.');
  assert(appSource.includes("medicalFollowUps:scopedRecordsForModuleAccess"), 'Les suivis médicaux doivent être filtrés par autorisations et scopes module.');
  assert(appSource.includes("readWhere(collectionName, 'teamIds', 'array-contains-any', chunk)"), 'Les lectures médicales doivent interroger les teamIds.');
  assert(appSource.includes("readWhere(collectionName, 'playerId', 'in', chunk)"), 'Les lectures médicales doivent interroger les playerId autorisés.');
  assert(appSource.includes("throw new Error('Accès non autorisé à cette joueuse.')"), 'Les écritures médicales doivent vérifier la joueuse.');
  assert(appSource.includes("throw new Error('Accès non autorisé à cette équipe.')"), 'Les écritures médicales doivent vérifier le teamId.');
  assert(medicalSource.includes('teamIds=[...new Set'), 'Le formulaire médical doit transmettre les teamIds.');
  assert(medicalSource.includes('teamId:injury.teamId||injury.playerSnapshot?.teamId'), 'Les évolutions médicales doivent reprendre le teamId de la blessure.');
}

function testProfileReadsStayCanonicalAndTeamScoped(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const playerId = 'player-lila-ouadah-19-09-2014';
  const aliases = [playerId, 'OUADAH', 'lila-ouadah'];
  const firestorePlayerDocIds = playerId ? [playerId] : [];

  assert.deepEqual(firestorePlayerDocIds, ['player-lila-ouadah-19-09-2014']);
  assert(!firestorePlayerDocIds.includes(aliases[1]) && !firestorePlayerDocIds.includes(aliases[2]), 'Les aliases legacy de Lila ne doivent pas devenir des GET players/{alias}.');
  assert(appSource.includes("readDocsByIds('players', playerId ? [playerId] : [], true)"), 'La fiche joueuse doit limiter le GET players à l’ID canonique sélectionné.');
  assert(!appSource.includes("readDocsByIds('players', aliases, true)"), 'La fiche joueuse ne doit jamais traiter les aliases texte comme des IDs de documents players.');
  const medicalTeamBlock = appSource.slice(
    appSource.indexOf('async function readOptionalMedical'),
    appSource.indexOf('async function readHomeMatchEvents')
  );
  assert(medicalTeamBlock.includes("['teamId', '==']"), 'La fiche équipe doit lire les données médicales par teamId.');
  assert(!medicalTeamBlock.includes("['teamIds', 'array-contains']"), 'La fiche équipe ne doit pas lancer de LIST médicale directe teamIds array-contains non démontrable par les Rules.');
  assert(medicalTeamBlock.includes("['playerSnapshot.teamId', '==']"), 'La fiche équipe doit conserver la lecture médicale par playerSnapshot.teamId.');
  assert(medicalTeamBlock.includes("['playerSnapshot.teamIds', 'array-contains']"), 'La fiche équipe doit conserver la lecture médicale par playerSnapshot.teamIds.');
  assert(!medicalTeamBlock.includes("readWhereIn(name, 'playerId', playerIds)"), 'La fiche équipe ne doit pas lancer de LIST médicale playerId-in non démontrable par les Rules.');
  assert(appSource.includes('Promise.allSettled(directCollections.map(name => readPlayerLinkedCollection(name)))'), 'Les collections secondaires playerProfile doivent être isolées des données critiques.');
  assert(appSource.includes('payload.readErrors.push(reportFirestoreReadError'), 'Les sections playerProfile refusées doivent conserver un diagnostic structuré dans readErrors.');
  assert(!appSource.includes("readWhere('players', 'teamSnapshot.teamIds'"), 'La fiche équipe ne doit pas interroger le snapshot joueuse quand teamId/teamIds sont canoniques.');
  assert(!appSource.includes("readWhere(name, 'teamSnapshot.teamIds'"), 'La fiche équipe ne doit pas interroger les snapshots équipe redondants des collections secondaires.');
  assert(!appSource.includes("readWhereIn(name, 'playerId', playerIds)"), 'La fiche équipe ne doit pas lancer de fallback playerId-in redondant.');
  assert(!appSource.includes("readDocsByIdsOrField('matches'"), 'La fiche joueuse ne doit pas relancer une LIST matches par matchId sans scope équipe.');
  assert(appSource.includes("const payload = {app:'CoachPulse', module:'teamProfile', currentSeason:currentSeason(), loadedAt:new Date().toISOString(), teamId, readErrors:[], collections:{}}"), 'La fiche équipe doit exposer readErrors.');
  assert(appSource.includes("{name:'players', critical:true"), 'Le roster de la fiche équipe doit rester critique.');
  assert(appSource.includes('const critical = true;'), 'Toute lecture autorisée de la fiche équipe doit propager un refus Firestore inattendu.');
  assert(appSource.includes("{name:'teamMatchEvents', critical:true"), 'Les événements de match de la fiche équipe doivent rester critiques.');
}

async function testProfileReadIsolationContract(){
  const denied = collection => Object.assign(new Error(`${collection} denied`), {code:'firestore/permission-denied'});
  const success = value => () => Promise.resolve(value);
  const failure = collection => () => Promise.reject(denied(collection));
  const diagnostic = (collection, critical) => ({
    task:`profile:${collection}`, module:'teamProfile', page:'teamProfile', function:'teamProfileLoadData',
    collection, operation:'LIST', teamIds:['team-u13-a'], critical
  });
  const runTeam = optional => {
    const readErrors = [];
    return firestoreQueries.settleProfileReads([
      {name:'team', critical:true, diagnostic:diagnostic('teams', true), read:success([{id:'team-u13-a'}])},
      {name:'roster', critical:true, diagnostic:diagnostic('players', true), read:success([{id:'player-1'}])},
      {name:'matches', critical:true, diagnostic:diagnostic('matches', true), read:success([{id:'match-1'}])},
      {name:'matchEvents', critical:true, diagnostic:diagnostic('matchEvents', true), read:success([{id:'event-1'}])},
      {name:optional, critical:false, diagnostic:diagnostic(optional, false), read:failure(optional)}
    ], {readErrors, logger:() => {}});
  };

  const medical = await runTeam('medicalAppointments');
  assert.equal(medical.values.roster.length, 1, 'Cas A: le roster doit rester disponible si le médical est refusé.');
  assert.equal(medical.values.matches.length, 1, 'Cas A: les matches doivent rester disponibles si le médical est refusé.');
  assert.equal(medical.readErrors[0].collection, 'medicalAppointments');
  assert.equal(medical.readErrors[0].critical, false);

  const attendance = await runTeam('attendance');
  assert.equal(attendance.values.team.length, 1, 'Cas B: la fiche doit rester utilisable si les présences sont refusées.');
  assert.equal(attendance.readErrors[0].collection, 'attendance');
  assert.equal(attendance.readErrors[0].critical, false);

  await assert.rejects(() => firestoreQueries.settleProfileReads([
    {name:'team', critical:true, diagnostic:diagnostic('teams', true), read:failure('teams')}
  ], {logger:() => {}}), /teams denied/, 'Cas C: le refus de l’équipe sélectionnée doit être propagé.');
  await assert.rejects(() => firestoreQueries.settleProfileReads([
    {name:'roster', critical:true, diagnostic:diagnostic('players', true), read:failure('players')}
  ], {logger:() => {}}), /players denied/, 'Cas D: le refus du roster doit être propagé.');

  const playerSecondary = await firestoreQueries.settleProfileReads([
    {name:'player', critical:true, diagnostic:{...diagnostic('players', true), module:'playerProfile', page:'playerProfile', playerId:'player-1', operation:'GET'}, read:success([{id:'player-1'}])},
    {name:'injuries', critical:false, diagnostic:{...diagnostic('injuries', false), module:'playerProfile', page:'playerProfile', playerId:'player-1'}, read:failure('injuries')}
  ], {readErrors:[], logger:() => {}});
  assert.equal(playerSecondary.values.player.length, 1, 'Cas E: le GET canonique doit rester utilisable si une collection secondaire est refusée.');
  assert.equal(playerSecondary.readErrors[0].critical, false);
  await assert.rejects(() => firestoreQueries.settleProfileReads([
    {name:'player', critical:true, diagnostic:{...diagnostic('players', true), module:'playerProfile', page:'playerProfile', playerId:'player-1', operation:'GET'}, read:failure('player GET')}
  ], {logger:() => {}}), /player GET denied/, 'Cas F: le refus du GET canonique doit être propagé.');
}

function testGlobalExportsStayScoped(){
  const appSource = fs.readFileSync('app.js', 'utf8');

  assert(appSource.includes('function hasGlobalDataAccess'), 'Les exports globaux doivent distinguer les admins complets des éditeurs limités.');
  assert(appSource.includes('function scopedCentralExportPayload'), 'Les exports Firebase doivent avoir un filtrage centralisé.');
  assert(appSource.includes('return scopedCentralExportPayload(payload);'), 'Le payload Firebase exporté doit passer par le filtre global.');
  assert(appSource.includes("if(!guardGlobalDataExportAction()) return;"), 'L’export central doit être réservé aux admins complets.');
  assert(appSource.includes('return scopedPlayersForAccess(enrichPlayersWithTechnicalFootHints'), 'L’export joueurs doit respecter le périmètre teamId.');
  assert(appSource.includes("$('#exportBackup').addEventListener('click', () => { if(guardGlobalDataExportAction())"), 'Les backups localStorage doivent être réservés aux admins complets.');
}

function testDataHubImportsStayScoped(){
  const appSource = fs.readFileSync('app.js', 'utf8');

  assert(appSource.includes('function validateImportDocsAccess'), 'Les imports doivent valider les documents préparés avant écriture.');
  assert(appSource.includes('validateImportDocsAccess(docs);'), 'Les flux d’import doivent appeler le verrou teamId/playerId.');
  assert(appSource.includes("if(hasGlobalDataAccess()) await exportCentralFirestore('json');"), 'Les imports ne doivent lancer un backup global que pour un admin complet.');
  assert(appSource.includes("teamIds:[...new Set([p.teamId"), 'Les joueuses Data Hub doivent conserver leurs teamIds.');
  assert(appSource.includes('teamIds:teamId ? [teamId] : []'), 'Les séances Data Hub doivent conserver leurs teamIds.');
  assert(appSource.includes('teamIds:Array.isArray(linkedPlayer.teamIds)'), 'Les tests Data Hub doivent transmettre les teamIds dans la snapshot joueuse.');
}

function testFirestoreRulesProtectExistingAndIncomingScope(){
  const rulesSource = fs.readFileSync('firestore.rules', 'utf8');
  const scopedCollections = ['players','matches','matchEvents','sessions','attendance','technicalTests','physicalTests','physicalTestDeletions','injuries','injuryUpdates','medicalAppointments','rehabRoutines','medicalFollowUps','workloads','convocations','individualReports'];

  assert(!rulesSource.includes('allow create, update: if canWriteSportData()'), 'Les règles sportives ne doivent pas grouper create/update sans vérifier resource.data.');
  assert(!rulesSource.includes('allow create, update: if canWriteMedicalData()'), 'Les règles médicales ne doivent pas grouper create/update sans vérifier resource.data.');
  assert(!rulesSource.includes('allow create, update: if canWritePhysicalData()'), 'Les règles physiques ne doivent pas grouper create/update sans vérifier resource.data.');
  scopedCollections.forEach(collection => {
    assert(rulesSource.includes(`match /${collection}/`), `La collection ${collection} doit être déclarée dans firestore.rules.`);
  });
  assert(rulesSource.includes('canAccessScopedData(resource.data) && canAccessScopedData(request.resource.data)'), 'Les updates doivent valider l’ancien et le nouveau périmètre teamId/playerId.');
  assert(rulesSource.includes("canAccessModule('presences')"), 'Présences doit pouvoir lire les joueuses du périmètre via une requête Firestore filtrée.');
  assert(rulesSource.includes('match /{document=**}'), 'Les règles doivent conserver le bloc catch-all.');
  assert(rulesSource.includes('allow read, write: if false;'), 'Le bloc catch-all doit refuser les accès non déclarés.');
}

function testAccessRegressionSurfaceStaysComplete(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const rulesSource = fs.readFileSync('firestore.rules', 'utf8');
  const permissionsSource = fs.readFileSync('shared/services/permissions-service.js', 'utf8');
  const playersSource = fs.readFileSync('shared/services/players-service.js', 'utf8');
  const teamsSource = fs.readFileSync('shared/services/teams-service.js', 'utf8');

  [
    'getAuthorizedTeamIds',
    'canAccessTeam:canAccessTeamId',
    'canAccessPlayer:canAccessPlayerRecord',
    'canAccessRecord',
    'filterAuthorizedTeams',
    'filterAuthorizedPlayers',
    'filterAuthorizedPlayersForModule',
    'filterAuthorizedRecords'
  ].forEach(exportName => {
    assert(appSource.includes(exportName), `Le moteur d'autorisation global doit exposer ${exportName}.`);
  });

  [
    'function purgeUnauthorizedLocalData',
    'function clearSensitiveLocalData',
    'async function playerProfileLoadData',
    'async function teamProfileLoadData',
    'async function medicalListData',
    'async function athleticListData',
    'async function presenceListEvents',
    'function validateImportDocsAccess',
    'function scopedCentralExportPayload',
    'function scopedPlayersForModuleAccess',
    'function scopedRecordsForModuleAccess'
  ].forEach(functionName => {
    assert(appSource.includes(functionName), `${functionName} doit rester présent pour sécuriser lectures, caches, imports et exports.`);
  });

  [
    'function teamIds',
    'function canAccessTeam',
    'function canAccessPlayer',
    'function canAccessRecord',
    'function filterAuthorizedTeams',
    'function filterAuthorizedPlayers',
    'function filterAuthorizedPlayersForModule',
    'function filterAuthorizedRecords'
  ].forEach(functionName => {
    assert(permissionsSource.includes(functionName), `${functionName} doit rester centralisé dans permissions-service.`);
  });
  assert(permissionsSource.includes('getAuthorizedTeamIds:teamIds'), 'permissions-service doit exposer getAuthorizedTeamIds via son service public.');
  assert(rulesSource.includes('function moduleScopeAllowsAllPlayers'), 'Les règles Firestore doivent reconnaître les scopes toutes joueuses par module.');
  assert(rulesSource.includes('function canAccessScopedDataForModule'), 'Les règles Firestore doivent appliquer les scopes complets au niveau module.');
  assert(rulesSource.includes("canAccessModule('presences') && isPresenceSession"), 'Les sessions créées par Présences doivent être lisibles via le module Présences.');
  assert(rulesSource.includes('function canDeleteRetiredPresenceImportSession'), 'Les anciennes sessions Présences importées doivent pouvoir être purgées par un administrateur.');
  assert(rulesSource.includes('function canDeletePresenceSession'), 'Les séances Présences ordinaires doivent pouvoir être supprimées dans le scope autorisé.');
  assert(rulesSource.includes("match /presenceDeletionLogs/{deletionId}"), 'Les suppressions Présences doivent conserver un journal Firestore immuable.');
  assert(rulesSource.includes('!exists(/databases/$(database)/documents/presenceDeletionLogs/$(sessionId))'), 'Firestore doit refuser la recréation d’une séance supprimée, y compris depuis un ancien client.');
  assert(rulesSource.includes('presenceDeletionLogs/$(request.resource.data.sessionId)'), 'Firestore doit également refuser la recréation des présences associées.');
  assert(rulesSource.includes("canAccessModule('presences')") && rulesSource.includes("allow delete: if canDeletePresenceSession(resource.data)"), 'La suppression des séances doit rester limitée au module Présences et aux équipes autorisées.');
  assert(rulesSource.includes("sessionId.matches('xlsx-2025-.*')"), 'Les règles Firestore doivent cibler explicitement les anciens imports xlsx 2025-2026.');
  assert(appSource.includes("canAccessAllPlayersForModule('presences')"), 'La lecture cloud Présences doit gérer le scope complet du module.');
  assert(appSource.includes('readPresenceSessionsForTeams'), 'Le module Présences doit lire les sessions cloud via les teamIds autorisés.');
  assert(appSource.includes("field:'createdFromPresenceModule'"), 'Le module Présences doit cibler les sessions créées depuis Présences.');
  assert(appSource.includes('function isRetiredPresenceImportSession'), 'Le module Présences doit pouvoir purger les anciennes séances importées 2025-2026.');
  assert(appSource.includes("sessionId.startsWith('xlsx-')"), 'Les anciennes séances xlsx 2025-2026 doivent être reconnues pour la purge cloud.');
  assert(appSource.includes("firebaseFns.doc(db, 'presenceDeletionLogs', deletionLogId)"), 'La suppression atomique doit écrire son journal dans Firebase.');
  assert(appSource.includes("const [deletionLogSnap, attendanceResults] = await Promise.all(["), 'La sauvegarde Présences doit lire ensemble le tombstone et les présences existantes bornées par équipe.');
  assert(appSource.includes("if(!includeRetiredPresenceSeasons || !presenceSettingsAdminAllowed()) return [];"), 'La purge historique globale Présences ne doit jamais être lancée pour un compte non-admin.');
  const presenceListBody = appSource.match(/async function presenceListEvents[\s\S]*?\nfunction presenceSettingsAdminAllowed/);
  assert(presenceListBody && !presenceListBody[0].includes('isAdmin()'), 'Le flux Présences ne doit pas confondre gestionnaire de données et ADMIN Firestore.');
  assert(appSource.includes('if(presenceSettingsAdminAllowed()){'), 'Seul un ADMIN Firestore doit ouvrir une écoute Présences globale.');
  assert(appSource.includes('accessAllPlayers:isAdmin()'), 'L’actualisation automatique des joueuses doit rester bornée aux teams pour un coach.');
  assert(appSource.includes('authorizedTeamIds:getAuthorizedTeamIds()'), 'L’actualisation automatique doit transmettre les teamIds autorisés au service joueuses.');
  assert(appSource.includes("const activeTool = storage.get('coachpulse:lastTool', 'home');"), 'Le contrôle de route après mise à jour du profil doit utiliser la route mémorisée.');
  assert(!appSource.includes('if(currentTool && !canAccessTool(currentTool))'), 'La variable currentTool inexistante ne doit plus être référencée.');
  assert(rulesSource.includes("modules.hasAny(['database', 'players', 'playerProfile', 'presences'])"), 'La lecture cloisonnée des joueuses doit reconnaître le module players.');
  assert(rulesSource.includes('allow list: if canListPlayerRecords(resource.data);'), 'Les requêtes players doivent utiliser une règle de liste explicitement cloisonnée.');
  assert(appSource.includes("const playerListAllScopeModules = new Set(['players','database','stats','teamProfile','playerProfile','tests','tests-athletiques','medical','presences']);"), 'La lecture globale players doit utiliser la même matrice allPlayers que les Rules.');
  assert(appSource.includes('if(!accessAllMatches && !teamIds.length) return [];'), 'Un compte non-admin sans équipe ne doit jamais lancer une lecture globale matches.');
  assert(appSource.includes("hasGlobalDataAccess() ? readWhereIn('players') : Promise.resolve([])"), 'La fiche joueuse non-admin ne doit pas lancer une liste players sans contrainte d’équipe.');
  assert(appSource.includes("if(!hasGlobalDataAccess() && ['attendance','matchEvents'].includes(collectionName)) return [];"), 'La fiche joueuse non-admin doit charger attendance et matchEvents par ses queries bornées par équipe.');
  assert(appSource.includes("hasGlobalDataAccess() ? readWhereIn('matchEvents', 'matchId', matchIds, true) : Promise.resolve([])"), 'La fiche équipe non-admin ne doit pas lister matchEvents uniquement par matchId.');
  assert(rulesSource.includes('allow list: if canListMatchRecords(resource.data);'), 'Les listes matches doivent être prouvées directement par leur scope équipe.');
  assert(rulesSource.includes('allow list: if canListMatchEventRecords(resource.data);'), 'Les listes matchEvents doivent être prouvées directement par leur scope équipe.');
  const matchListBody = appSource.match(/async function matchListFromFirestore[\s\S]*?\nfunction playerForSeason/)?.[0] || '';
  assert(matchListBody.includes('readMatchEventsByTeams(teamIds'), 'Les événements Match non-admin doivent utiliser le contrat teamId/teamIds centralisé.');
  assert(matchListBody.includes("collection(db, 'matchEvents'), firebaseFns.where('matchId', '==', matchId)"), 'La lecture par matchId doit rester réservée à la branche ADMIN.');
  const attendanceListRule = rulesSource.match(/function canListAttendanceByTeam\(data\)[\s\S]*?\n    }/)?.[0] || '';
  assert(attendanceListRule.includes("data.get('teamId', '')") && attendanceListRule.includes("data.get('teamIds', [])"), 'La liste attendance doit borner chaque champ équipe optionnel avec une valeur par défaut.');
  assert(!attendanceListRule.includes("linkedTeamMatches('sessions'"), 'La liste attendance ne doit effectuer aucune lecture documentaire de session dans les Rules.');
  assert(presenceListBody[0].includes("readWhere('attendance', 'teamId', 'in', chunk)"), 'Le chargement non-admin doit requêter attendance par teamId autorisé.');
  assert(presenceListBody[0].includes("readWhere('attendance', 'teamIds', 'array-contains-any', chunk)"), 'Le chargement non-admin doit requêter attendance par teamIds autorisés.');
  assert(presenceListBody[0].includes("authorizedSessionIds.has(String(row.sessionId || ''))"), 'Les présences bornées par équipe doivent ensuite être filtrées par séances autorisées.');
  assert(!appSource.includes('transaction.get(sessionRef)'), 'La sauvegarde Présences ne doit plus déclencher BatchGetDocuments.');
  assert(appSource.includes("if(!firebaseFns.writeBatch) throw new Error('Synchronisation atomique Firebase indisponible.')"), 'La sauvegarde Présences doit exiger un batch Firestore atomique.');
  assert(appSource.includes('const batch = firebaseFns.writeBatch(db);'), 'La séance et ses présences doivent être sauvegardées dans le même batch Firestore.');
  assert(appSource.includes("Cette séance a été supprimée définitivement"), 'Une séance supprimée ne doit pas pouvoir être recréée depuis un cache ancien.');
  const presencePageSource = fs.readFileSync('pages/presences.html', 'utf8');
  assert(presencePageSource.includes('await reconcileDeletedPresenceEventsFromCloud(activeCloudEvents, token);'), 'Les suppressions historiques doivent être réconciliées avec le contexte du chargement du calendrier.');
  assert(presencePageSource.indexOf('await deletePresenceEventFromCloud(event);') < presencePageSource.indexOf('await markPresenceEventDeleted(eventId, {event, syncCloud:true});'), 'Le calendrier ne doit masquer une séance qu’après confirmation de Firebase.');
  const mergeWorkflowSource = fs.readFileSync('.github/workflows/firebase-hosting-merge.yml', 'utf8');
  assert(!mergeWorkflowSource.includes('deploy --only firestore:rules'), 'Le merge sur main ne doit jamais publier les Rules Firestore.');
  assert(mergeWorkflowSource.includes('--expected-sha256-file firestore.compat.sha256'), 'Hosting doit exiger l’empreinte du ruleset de compatibilité.');
  assert(mergeWorkflowSource.includes('name: Deploy Firebase Hosting only'), 'Le workflow main doit rester Hosting-only.');
  const rulesWorkflowSource = fs.readFileSync('.github/workflows/firebase-firestore-rules-production.yml', 'utf8');
  assert(rulesWorkflowSource.includes('workflow_dispatch:'), 'Le déploiement Rules doit être explicitement manuel.');
  assert(rulesWorkflowSource.includes("inputs.confirmation == 'DEPLOY_FIRESTORE_RULES'"), 'Le déploiement Rules doit exiger une confirmation explicite.');
  assert(rulesWorkflowSource.includes('expected_active_sha256'), 'Le ruleset actif autorisé doit être fourni avant le déploiement Rules.');
  assert(rulesWorkflowSource.includes('max_attempts=3'), 'Le déploiement Rules doit limiter les nouvelles tentatives.');
  assert(rulesWorkflowSource.includes("HTTP Error: (429|500|502|503|504)"), 'Seules les erreurs HTTP transitoires prévues doivent relancer le déploiement Rules.');
  assert(rulesWorkflowSource.includes("HTTP Error: 409([^0-9]|$)"), 'Un HTTP 409 doit déclencher une vérification stricte des Rules actives.');
  assert(!rulesWorkflowSource.includes('action-hosting-deploy'), 'Le workflow Rules-only ne doit jamais publier Hosting.');
  const previewWorkflowSource = fs.readFileSync('.github/workflows/firebase-hosting-pull-request.yml', 'utf8');
  assert(previewWorkflowSource.includes('--expected-sha256-file firestore.compat.sha256'), 'La preview doit comparer le ruleset actif au checkpoint de compatibilité avant Hosting.');
  assert(previewWorkflowSource.includes("Channel URL[^:]*:"), 'La preview doit extraire explicitement la Channel URL Firebase.');
  assert(!previewWorkflowSource.includes("grep -E 'web\\.app|firebaseapp\\.com' | head -n 1"), 'La preview ne doit jamais prendre la première URL Hosting, qui peut être le site live.');
  assert(appSource.includes("moduleId:'tests-athletiques'"), 'Les Tests athlétiques doivent demander les joueuses dans leur scope module.');
  assert(fs.readFileSync('pages/tests-techniques.html', 'utf8').includes('moduleId:"tests"'), 'Les Tests techniques doivent demander les joueuses dans leur scope module.');
  assert(appSource.includes('async function athleticDeleteTest'), 'Les Tests athlétiques doivent exposer une suppression centralisée.');
  assert(appSource.includes('athleticSaveTest, athleticDeleteTest, athleticExport'), 'Le service central doit publier athleticDeleteTest au module.');
  assert(appSource.includes('function setLocalStorageWithQuotaRecovery'), 'Les sauvegardes locales critiques doivent rester tolérantes au quota navigateur.');
  assert(appSource.includes("return setLocalStorageWithQuotaRecovery('coachpulse:athleticTests'"), 'Les Tests athlétiques ne doivent pas être bloqués par un quota localStorage saturé.');
  assert(appSource.includes('function markAthleticTestDeleted'), 'Les Tests athlétiques supprimés doivent conserver une trace locale pour ne pas réapparaître depuis le fichier intégré.');
  assert(appSource.includes('async function cloudDeletedAthleticTestIds'), 'Les suppressions de Tests athlétiques doivent être lues depuis Firestore pour être partagées entre utilisateurs.');
  assert(appSource.includes("firebaseFns.collection(db, 'physicalTestDeletions')"), 'Les suppressions de Tests athlétiques doivent utiliser une collection Firestore dédiée.');
  assert(appSource.includes("parseStoredJson('coachpulse:athleticTests:deletedIds'"), 'La liste des tests athlétiques supprimés doit être persistée localement.');
  assert(appSource.includes('normalizeAthleticRows(rawRows, players).filter(row => !deletedIds.has(athleticRowStorageId(row)))'), 'Le chargement des Tests athlétiques doit masquer les tests supprimés après normalisation.');
  assert(fs.readFileSync('pages/tests-athletiques.html', 'utf8').includes('data-edit-athletic-test'), 'L’historique des Tests athlétiques doit permettre la modification.');
  assert(fs.readFileSync('pages/tests-athletiques.html', 'utf8').includes('data-delete-athletic-test'), 'L’historique des Tests athlétiques doit permettre la suppression.');
  assert(fs.readFileSync('pages/tests-athletiques.html', 'utf8').includes('id="historyCounter"'), 'L’historique des Tests athlétiques doit afficher un compteur de tests en attente.');
  assert(fs.readFileSync('pages/tests-athletiques.html', 'utf8').includes('data-finalize-athletic-test'), 'Les Tests athlétiques doivent garder une action d’enregistrement définitif par ligne.');
  assert(appSource.includes("finalized:true") || appSource.includes('finalized,'), 'La finalisation des Tests athlétiques doit être persistée dans les documents physicalTests.');
  assert(fs.readFileSync('pages/tests-athletiques.html', 'utf8').includes('rowFinalized'), 'L’historique des Tests athlétiques doit filtrer les lignes finalisées depuis la donnée partagée.');
  assert(fs.readFileSync('pages/tests-athletiques.html', 'utf8').includes('function historyRows(){return rows.filter(r=>!rowFinalized(r))}'), 'L’historique des Tests athlétiques doit rester global et ne pas dépendre de la joueuse/catégorie sélectionnée.');
  const technicalSource = fs.readFileSync('pages/tests-techniques.html', 'utf8');
  assert(technicalSource.includes('function technicalRowMatches'), 'Les Tests techniques doivent comparer toutes les clés possibles d’une saisie provisoire.');
  assert(technicalSource.includes('const pending=pendingRowForId(testId)||renderedPendingRowsById.get(testId);'), 'La validation définitive Tests techniques doit conserver un recours vers la ligne réellement affichée.');
  assert(technicalSource.includes('function recoverPendingRows()'), 'Les brouillons Tests techniques doivent être restaurés depuis les sauvegardes locales disponibles.');
  assert(technicalSource.includes('pendingRowsFromAutoBackup(),...pendingRowsFromBackup(),...localRows().filter(row=>!rowFinalized(row)),...pendingRows()'), 'La restauration doit fusionner sauvegarde automatique, copie locale, ancien stockage et brouillons courants.');
  assert(technicalSource.includes('storageSetJson(TECHNICAL_PENDING_BACKUP_KEY,rows)'), 'Chaque modification des brouillons doit conserver une copie locale de secours.');
  assert(technicalSource.includes('setLocalRows(localRows().filter(r=>!technicalRowMatches(r,testId)));removePendingRow(testId);'), 'La validation définitive doit retirer aussi les anciens brouillons du stockage historique.');
  assert(appSource.includes("'coachpulse:technicalTestsPendingBackup'"), 'La copie locale des brouillons doit être isolée de la synchronisation générique.');
  assert(appSource.includes('!CLOUD_SYNC_LOCAL_ONLY_KEYS.has(k)'), 'Les anciennes copies cloud des brouillons ne doivent plus écraser les saisies de l’appareil.');
  assert(rulesSource.includes("allow delete: if canWritePhysicalData() && (canAccessModule('tests-athletiques') || canAccessModule('tests'))"), 'Les suppressions physicalTests doivent rester contrôlées par droits module et teamId/playerId.');

  [
    'matchEvents',
    'attendance',
    'technicalTests',
    'physicalTests',
    'injuries',
    'medicalFollowUps',
    'convocations',
    'individualReports'
  ].forEach(collectionName => {
    assert(playersSource.includes(`'${collectionName}'`), `${collectionName} doit rester dans les collections liées au playerId.`);
  });

  assert(teamsSource.includes("name:'U19', category:'U19', subCategories:['U16','U17','U18','U19']"), 'U16 doit rester rattachable à U19 pour les surclassements.');
  assert(rulesSource.includes('function canAccessScopedData(data)'), 'Les règles Firestore doivent conserver le verrou teamId/playerId central.');
  const pairedScopeGuards = (rulesSource.match(/canAccess(?:Direct|Scoped|MatchScoped|SessionScoped)Data\(resource\.data\) && canAccess(?:Direct|Scoped|MatchScoped|SessionScoped)Data\(request\.resource\.data\)/g) || []).length;
  const optimizedSessionScopeGuard = rulesSource.includes('function canUpdateSessionData(before, after)')
    && rulesSource.includes("let beforeDirect = level == 'ADMIN' || (hasScopeFields(before) && scopedTeams(before).hasAny(teams));")
    && rulesSource.includes("let afterDirect = level == 'ADMIN' || (hasScopeFields(after) && scopedTeams(after).hasAny(teams));");
  assert(pairedScopeGuards >= 9 && optimizedSessionScopeGuard, 'Les updates Firestore doivent contrôler ancien et nouveau périmètre sur les collections sensibles.');
}

function testMatchDataStayLinkedToPlayerAndTeamIds(){
  const appSource = fs.readFileSync('app.js', 'utf8');

  assert(appSource.includes('const matchTeamIds = [...new Set'), 'Les matchs doivent conserver une liste teamIds stable.');
  assert(appSource.includes('teamSnapshot:{team:matchTeam'), 'Les matchs doivent exposer une snapshot équipe.');
  assert(appSource.includes('const eventTeamIds = [...new Set'), 'Les événements de match doivent conserver leurs teamIds.');
  assert(appSource.includes('const playerSnapshot = eventPlayerId ?'), 'Les événements de match liés à une joueuse doivent exposer une playerSnapshot.');
  assert(appSource.includes('matchSnapshot:{...matchSnapshot'), 'Les événements de match doivent exposer une matchSnapshot.');

  const u13Id = teams.canonicalTeamId('U13 A');
  const u16Id = teams.canonicalTeamId('U16 A');
  const scopedCoach = permissions.defaultProfile({uid:'coach-u13', email:'coach@club.test'}, 'ENTRAINEUR', 'SAISIE');
  scopedCoach.authorizedTeamIds = [u13Id];

  assert.equal(permissions.canAccessRecord(scopedCoach, {matchSnapshot:{teamIds:[u13Id]}}), true);
  assert.equal(Boolean(permissions.canAccessRecord(scopedCoach, {matchSnapshot:{teamIds:[u16Id]}})), false);
}

function testPresenceEventsStayLinkedToPlayerAndTeamIds(){
  const events = [{
    id:'presence-event-test',
    date:'2026-08-03',
    startTime:'18:00',
    endTime:'19:30',
    duration:90,
    type:'entrainement',
    teamId:'team-u13-a',
    teamIds:['team-u13-a'],
    team:'U13 A',
    attendance:{
      'player-a':{
        status:'present',
        minutes:90,
        comment:'OK',
        playerSnapshot:{
          playerId:'player-a',
          prenom:'Ava',
          nom:'Dupont',
          teamId:'team-u13-a',
          teamIds:['team-u13-a']
        }
      },
      'player-b':{
        status:'excused',
        minutes:0,
        comment:'Sélection',
        playerSnapshot:{
          playerId:'player-b',
          prenom:'Lina',
          nom:'Martin',
          teamId:'team-u13-a',
          teamIds:['team-u13-a']
        }
      }
    }
  }];
  const presencePageSource = fs.readFileSync('pages/presences.html', 'utf8');
  const window = loadBrowserScript('shared/services/presence-events-service.js', {
    localStorage:{
      getItem(key){ return key === 'coachpulse:presenceEvents:v1' ? JSON.stringify(events) : null; },
      setItem(){},
      removeItem(){}
    }
  });

  const byTeam = window.CoachPulsePresenceEventsService.collectionsForTeam('team-u13-a');
  const byPlayer = window.CoachPulsePresenceEventsService.collectionsForPlayer('player-a');
  const u13Roster = Array.from({length:12}, (_, index) => ({playerId:`u13-${index + 1}`, teamId:'team-u13-a'}));
  const otherRoster = Array.from({length:9}, (_, index) => ({playerId:`other-${index + 1}`, teamId:'team-u16-a'}));
  const partialCloudEvent = {teamId:'team-u13-a', attendance:{'u13-1':{status:'present'}, 'u13-2':{status:'absent'}}};
  assert.equal(window.CoachPulsePresenceEventsService.attendanceRosterPlayers(u13Roster, partialCloudEvent).length, 12, 'Un refetch partiel ne doit jamais tronquer le roster U13A.');
  assert.equal(window.CoachPulsePresenceEventsService.attendanceRosterPlayers(otherRoster, partialCloudEvent).length, 9, 'La règle de roster doit rester générique pour les autres Teams.');
  let rapidEvent = {teamId:'team-u13-a', attendance:{}};
  ['present','absent','present','injured','present'].forEach((status, index) => {
    rapidEvent = {...rapidEvent, attendance:{...rapidEvent.attendance, [`u13-${(index % 3) + 1}`]:{status}}};
    const rendered = window.CoachPulsePresenceEventsService.attendanceRosterPlayers(u13Roster, rapidEvent);
    assert.equal(rendered.length, 12);
    assert.equal(new Set(rendered.map(player => player.playerId)).size, 12);
  });

  assert.equal(byTeam.sessions.length, 1);
  assert.equal(byTeam.attendance.length, 2);
  assert.equal(byTeam.attendance[0].playerId, 'player-a');
  assert.equal(byTeam.attendance[0].teamId, 'team-u13-a');
  assert(byTeam.attendance[0].teamIds.includes('team-u13-a'), 'Les lignes de présence doivent conserver le teamId canonique.');
  assert(byTeam.attendance[0].teamIds.includes('U13 A'), 'Les lignes de présence doivent conserver les alias utiles au partage entre profils.');
  assert.equal(byTeam.attendance[1].status, 'AJ');
  assert.equal(byPlayer.sessions[0].teamId, 'team-u13-a');
  assert.equal(byPlayer.attendance[0].playerSnapshot.playerId, 'player-a');
  const pendingLarge = {id:'pending', updatedAt:'2026-09-24T10:00:00Z', attendance:{p:{comment:'x'.repeat(500)}}};
  const syncedRows = Array.from({length:6}, (_, index) => ({id:`synced-${index}`, updatedAt:`2026-09-2${index}T10:00:00Z`, cloudSyncedAt:'2026-09-24T11:00:00Z', attendance:{p:{comment:'x'.repeat(500)}}}));
  const compacted = window.CoachPulsePresenceEventsService.compactStoredEvents([pendingLarge, ...syncedRows], {maxBytes:1800});
  assert(compacted.some(event => event.id === 'pending'), 'Le compactage local ne doit jamais supprimer un événement pending/non synchronisé.');
  assert(compacted.length < 7, 'Le compactage local doit purger les événements synchronisés les plus anciens sous quota.');
  const statusRows = window.CoachPulsePresenceEventsService.attendanceRowsFromEvent({
    id:'presence-status-roundtrip',
    date:'2026-09-17',
    duration:90,
    teamId:'team-u13-a',
    attendance:Object.fromEntries(['P','R','ANJ','AJ','M','B','PO','D'].map((status, index) => [`status-${index}`, {status}]))
  });
  assert.deepEqual(Array.from(statusRows, row => row.status), ['P','R','ANJ','AJ','M','B','PO','D'], 'Les statuts Présences doivent survivre à la normalisation avant écriture Firestore.');
  assert(presencePageSource.includes('function normalizePresenceEventForStorage'), 'La page Présences doit normaliser les événements avant stockage.');
  assert(presencePageSource.includes('return api.presenceSaveEvent(normalized, {origin});'), 'La synchronisation cloud doit envoyer un événement normalisé avec son origine.');
  assert(presencePageSource.includes('athletic:procedureMinutes'), 'La procédure Présences doit enregistrer le contenu Athlétique.');
  assert(presencePageSource.includes('theoretical:procedureMinutes'), 'La procédure Présences doit enregistrer le contenu Théorique.');
  assert(presencePageSource.includes('value.athletic ?? value.athletique'), 'La procédure Présences doit relire Athlétique avec rétrocompatibilité.');
  assert(presencePageSource.includes('value.theoretical ?? value.theorique'), 'La procédure Présences doit relire Théorique avec rétrocompatibilité.');
  const appSource = fs.readFileSync('app.js', 'utf8');
  assert(appSource.includes('const safeSessionPayload = firestoreSafeData(sessionPayload);'), 'La sauvegarde des séances Présences doit nettoyer le payload Firestore.');
  assert(appSource.includes('const safeAttendancePayload = firestoreSafeData(row);'), 'La sauvegarde des lignes Présences doit nettoyer le payload Firestore.');
  assert(appSource.includes('athletic:minutes(source.athletic ?? source.athletique)'), 'Les snapshots cloud Présences doivent conserver Athlétique.');
  assert(appSource.includes('theoretical:minutes(source.theoretical ?? source.theorique)'), 'Les snapshots cloud Présences doivent conserver Théorique.');
  assert(appSource.includes('procedure:presencePlainProcedure(row.sessionSnapshot?.procedure || sessionPayload.procedure)'), 'Les snapshots Présences doivent conserver une procédure sérialisable.');
  assert(appSource.includes('embeddedAttendanceVersion:2'), 'La séance doit publier atomiquement une assiduité embarquée faisant autorité.');
  assert(appSource.includes('if(!embeddedAttendanceIsAuthoritative) rowsForSession.forEach'), 'Les lignes attendance partielles ne doivent pas écraser une séance atomique récente.');
  assert(presencePageSource.includes('const rosterPlayers = playersForTeam(event.teamId, event.date);'), 'Le rendu doit partir du roster de la Team à la date de séance.');
}

function testPresenceD2CodeStaysScopedToU19(){
  const presencePageSource = fs.readFileSync('pages/presences.html', 'utf8');
  const presenceConfigSource = fs.readFileSync('pages/presences/presence-config.js', 'utf8');
  const presenceServiceSource = fs.readFileSync('shared/services/presence-events-service.js', 'utf8');
  const appSource = fs.readFileSync('app.js', 'utf8');

  assert(presenceConfigSource.includes('short:"D2"'), 'Le code D2 doit être disponible dans les paramètres Présences.');
  assert(presenceConfigSource.includes('teamIds:["team-u19"]'), 'Le code D2 doit rester limité au teamId U19.');
  assert(presencePageSource.includes('function attendanceStatusesForTeam'), 'La feuille de présence doit filtrer les codes selon le teamId.');
  assert(presencePageSource.includes('allowedStatusIds.has(patch.status)'), 'La sauvegarde doit refuser un code non autorisé pour l’équipe.');
  assert(presenceServiceSource.includes("D2:{code:'D2'"), 'Le service partagé doit normaliser le code D2.');
  assert(appSource.includes("'D2'"), 'Les imports Présences doivent reconnaître le code D2.');
}

function testPlayerProfileAttendanceUsesExistingSessionsAsSource(){
  const window = loadBrowserScript('pages/player-profile/playerProfileStats.js', {
    PlayerProfileFilters:{dateOf(){ return ''; }, filterRows(rows){ return rows; }}
  });
  const sessions = [
    {sessionId:'session-u11-1'},
    {sessionId:'session-u11-2'},
    {sessionId:'session-u16-1'}
  ];
  const attendance = [
    {sessionId:'session-u11-1', status:'R'},
    {sessionId:'session-u11-2', status:'NC'},
    {sessionId:'deleted-session', status:'P'}
  ];
  const stats = window.PlayerProfileStats.attendanceBreakdown(attendance, sessions);
  assert.equal(stats.totalCategorySessions, 3, 'Le compteur doit provenir des séances existantes, pas des lignes de présence.');
  assert.equal(stats.presentSessions, 1, 'Un retard doit compter comme une présence.');
  assert.equal(stats.lateSessions, 1, 'Le retard doit conserver son compteur dédié.');
  assert.equal(stats.countedSessions, 1, 'Une non-convocation ne doit pas entrer dans le dénominateur.');
  assert.equal(stats.nonConvokedSessions, 1);
  assert.equal(stats.missingSessions, 1, 'Une séance sans statut doit être signalée sans devenir une absence.');
  assert.equal(stats.presenceRate, 100);
  const appSource = fs.readFileSync('app.js', 'utf8');
  assert(appSource.includes("parseStoredJson('coachpulse:presenceEvents:deletedIds:v1', [])"), 'La fiche doit relire les suppressions locales du calendrier.');
  assert(appSource.includes('presenceLoadSettings().catch(() => ({}))'), 'La fiche doit relire le registre cloud des suppressions.');
  assert(appSource.includes('.filter(event => !isDeletedProfilePresenceEvent(event, deletionMarkers))'), 'Les séances supprimées doivent être exclues avant les compteurs et l’historique.');
  const renderSource = fs.readFileSync('pages/player-profile/playerProfileRender.js', 'utf8');
  assert(renderSource.includes("['Taux de présence', `${stats.presenceRate || 0}%`, 'attendance-summary-highlight']"), 'Le bilan doit afficher le taux de présence mis en avant.');
  assert(renderSource.includes("['Charge totale', `${summary.kpis?.minutes || 0} min`, 'attendance-summary-highlight']"), 'Le bilan doit afficher la charge totale en minutes.');
  const profileCss = fs.readFileSync('pages/player-profile/playerProfile.css', 'utf8');
  assert(profileCss.includes('.attendance-summary-main{display:grid;grid-template-columns:repeat(10,minmax(0,1fr))'), 'Le bilan desktop doit aligner cinq compteurs principaux sur une ligne.');
  assert(profileCss.includes('.attendance-summary-main .attendance-summary-highlight{grid-column:span 5'), 'Les deux indicateurs verts doivent partager équitablement la deuxième ligne.');
  assert(profileCss.includes('.attendance-summary-detail{display:grid;grid-template-columns:repeat(5,minmax(0,1fr))'), 'Les dix motifs doivent occuper exactement deux lignes sur desktop.');
}

function testPlayerProfileUsesCompleteMatchPlayerStats(){
  const dataWindow = loadBrowserScript('pages/player-profile/playerProfileData.js');
  const Data = dataWindow.PlayerProfileData;
  const window = loadBrowserScript('pages/player-profile/playerProfileStats.js', {
    PlayerProfileData:Data,
    PlayerProfileFilters:{
      dateOf(row){ return row.date || ''; },
      filterRows(rows, state){ return state?.filters?.season ? rows.filter(row => row.season === state.filters.season) : rows; },
      filterMatches(rows, state){ return state?.filters?.season ? rows.filter(row => row.season === state.filters.season) : rows; }
    }
  });
  const player = {playerId:'player-lisa', legacyPlayerIds:['legacy-lisa'], displayName:'BOMBARD LISA'};
  const matches = [
    {matchId:'match-1', season:'2026-2027', date:'2026-09-19', opponent:'GS Dervaux', scoreUs:0, scoreThem:6, players:{
      'BOMBARD LISA':{playerId:'player-lisa', seconds:1200, positionSeconds:{DCG:1200, MG:500}, but:1, passe:2, tirCadre:3, recup:4}
    }},
    {matchId:'match-2', season:'2026-2027', date:'2026-09-20', opponent:'ASSE B', scoreUs:2, scoreThem:1, players:{
      'BOMBARD LISA':{playerId:'legacy-lisa', seconds:600, positionSeconds:{MG:600}}
    }},
    {matchId:'match-old-season', season:'2025-2026', date:'2026-05-20', playerIds:['player-lisa','unrelated-id'], players:{
      'BOMBARD LISA':{playerId:'player-lisa', seconds:0, positionSeconds:{}}
    }}
  ];
  const participatingMatches = matches.filter(match => Data.matchHasPlayerParticipation(match, Data.playerAliases(player)));
  const stats = window.PlayerProfileStats.matchPerformance(player, participatingMatches);
  assert.equal(stats.matches, 2, 'Un match sans action doit compter dès lors que la joueuse possède du temps de jeu.');
  assert.equal(stats.seconds, 1800);
  assert.equal(stats.averageSeconds, 900);
  assert.equal(stats.but, 1);
  assert.equal(stats.passe, 2);
  assert.equal(Object.values(stats.history[1].positions).reduce((total,value) => total + value, 0), 1200, 'Le cumul des postes doit être plafonné au temps joué du match.');
  assert.equal(Data.matchHasPlayerParticipation({playerIds:['player-lisa'], players:{}}, Data.playerAliases(player)), false, 'Un ancien playerIds surdimensionné ne prouve pas la participation.');
  assert.equal(Data.matchHasPlayerParticipation({players:{'BOMBARD LISA':{playerId:'player-lisa', seconds:0}}}, Data.playerAliases(player)), false, 'Une convoquée non entrée ne doit pas recevoir un match joué.');
  assert.equal(Data.matchHasPlayerParticipation({players:{'AUTRE JOUEUSE':{playerId:'other', seconds:900}}}, Data.playerAliases(player)), false, 'Une non-convoquée ne doit pas récupérer le match.');
  assert.equal(Data.matchHasPlayerParticipation({players:{'BOMBARD LISA':{playerId:'player-lisa', seconds:900, positionSeconds:{GB:900}}}}, Data.playerAliases(player)), true, 'Une gardienne avec temps de jeu et sans action doit être retenue.');
  assert.equal(Data.matchHasPlayerParticipation(matches[1], Data.playerAliases(player)), true, 'Un ancien alias doit résoudre la joueuse canonique.');
  const seasonMatches = window.PlayerProfileStats.matchPerformance(player, window.PlayerProfileFilters.filterMatches(participatingMatches, {filters:{season:'2026-2027'}}));
  assert.equal(seasonMatches.matches, 2, 'Le filtre saison doit conserver uniquement les matchs de la saison demandée.');
  const summary = window.PlayerProfileStats.summarize(player, {
    attendance:[], sessions:[], matches:participatingMatches,
    matchEvents:[
      {eventId:'event-1', matchId:'match-1', playerId:'player-lisa', season:'2026-2027', type:'tir'},
      {eventId:'event-2', matchId:'match-1', playerId:'player-lisa', season:'2026-2027', type:'but'},
      {eventId:'event-3', matchId:'match-2', playerId:'legacy-lisa', season:'2026-2027', type:'tir'}
    ],
    technicalTests:[], physicalTests:[], playerMeasurements:[], injuries:[], injuryUpdates:[], medicalAppointments:[], rehabRoutines:[], medicalFollowUps:[], convocations:[], individualReports:[]
  }, {filters:{season:'2026-2027'}});
  assert.equal(summary.linkedCounts.matchs, 2, 'Plusieurs événements du même match ne doivent pas multiplier le nombre de rencontres.');
  assert.deepEqual({...summary.actions}, {tir:2, but:1}, 'Les événements restent une source complémentaire pour les statistiques d’actions.');

  const appSource = fs.readFileSync('app.js', 'utf8');
  assert(appSource.includes('const playerIds = matchAssociatedPlayerIds(raw)'), 'Les prochains matchs synchronisés doivent indexer uniquement les joueuses associées.');
  assert(!appSource.includes('if((match.playerIds || []).some(id => aliases.includes'), 'La lecture ne doit pas déduire une participation du seul playerIds historique.');
  assert(appSource.includes("firebaseFns.where('teamIds', 'array-contains-any', chunk)"), 'La fiche individuelle doit retrouver les matchs des différentes équipes de la joueuse.');
  assert(appSource.includes('const playerMatches = teamMatches.filter'), 'Les matchs historiques sans événement individuel doivent être relus depuis leur bloc players.');
  const renderSource = fs.readFileSync('pages/player-profile/playerProfileRender.js', 'utf8');
  assert(renderSource.includes('Temps par poste') && renderSource.includes('Détail par match'), 'La fiche doit afficher les temps par poste et le détail de chaque match.');
}

function testHomeDashboardStaysScopedToAuthorizedTeams(){
  const appSource = fs.readFileSync('app.js', 'utf8');

  assert(appSource.includes('const HOME_TEAM_SELECTION_KEY'), 'L’accueil doit conserver l’équipe sélectionnée localement.');
  assert(appSource.includes('async function homeAuthorizedTeams'), 'L’accueil doit charger les équipes via un helper dédié.');
  assert(appSource.includes('function hideLegacyHomeDashboard'), 'Le nouvel accueil doit masquer les anciens blocs statiques.');
  assert(appSource.includes("'.dashboard-hero,.metric-grid,.dashboard-grid'"), 'Les anciens blocs accueil ne doivent plus être visibles.');
  assert(appSource.includes('filterAuthorizedTeams(teams)'), 'L’accueil doit réutiliser le filtrage central des équipes autorisées.');
  assert(appSource.includes('canAccessTeamId(teamId)'), 'L’accueil doit vérifier le teamId avant affichage.');
  assert(appSource.includes('teamProfileLoadData({teamId:selectedTeamId, homeDashboard:true})'), 'L’accueil doit charger les données par teamId via la fiche équipe centralisée.');
  assert(appSource.includes('const allowHomeDashboard'), 'L’accueil doit réutiliser le chargeur fiche équipe sans exiger le module fiche équipe complet.');
  assert(appSource.includes('homeView.classList.contains'), 'L’accueil doit éviter les chargements quand la page n’est pas visible.');
}

function testPlayerDataAuditDetectsDuplicatesAndBrokenLinks(){
  const report = playerDataAudit.auditPlayers(playerDataAudit.collectionsFromExport({
    collections:{
      players:[
        {playerId:'player-a', nom:'DUPONT', prenom:'AVA', birth:'2013-01-01', status:'active'},
        {playerId:'player-b', nom:'DUPONT', prenom:'AVA', birth:'2013-01-01', status:'active'},
        {playerId:'player-old', nom:'MARTIN', prenom:'LINA', birth:'2010-05-10', status:'archived'}
      ],
      technicalTests:[
        {testId:'t1', playerId:'player-missing'},
        {testId:'t2', playerId:'player-old'}
      ]
    }
  }));

  assert(report.errors.some(issue => issue.type === 'duplicate-active-identity'), 'L’audit doit détecter les doublons actifs.');
  assert(report.warnings.some(issue => issue.type === 'unknown-linked-player'), 'L’audit doit détecter les historiques liés à un playerId absent.');
  assert(report.warnings.some(issue => issue.type === 'archived-player-not-merged'), 'L’audit doit signaler une joueuse archivée avec historique non fusionné.');
}

function testPlayerProfileDataFallsBackToSelectedPlayerOnly(){
  const window = loadBrowserScript('pages/player-profile/playerProfileData.js', {
    parent:{
      CoachPulseCentralData:{
        currentSeason(){ return '2026-2027'; },
        async listPlayers(){
          return [
            {playerId:'player-a', prenom:'Ava', nom:'Dupont', team:'U13 A'},
            {playerId:'player-b', prenom:'Lina', nom:'Martin', team:'U16 A'}
          ];
        }
      }
    },
    CoachPulsePresenceEventsService:{
      collectionsForPlayer(playerIds){
        return {sessions:[{sessionId:'s1'}], attendance:[{attendanceId:'a1', playerId:playerIds[0], sessionId:'s1'}]};
      }
    }
  });

  return window.PlayerProfileData.loadProfileData({playerId:'player-a', prenom:'Ava', nom:'Dupont'}).then(payload => {
    assert.equal(payload.module, 'playerProfile');
    assert.deepEqual(payload.collections.players.map(player => player.playerId), ['player-a']);
    assert.equal(payload.collections.attendance.length, 1);
  });
}

function testPlayerProfileRenderStartsEmptyAndUsesPlayerIds(){
  const window = loadBrowserScript('pages/player-profile/playerProfileRender.js', {
    PlayerProfileData:{
      currentSeason(){ return '2026-2027'; },
      playerForSeason(player){ return player; },
      teamLabel(player){ return player.team || ''; },
      displayName(player){ return `${player.prenom || ''} ${player.nom || ''}`.trim().toUpperCase(); }
    },
    PlayerProfileFilters:{
      periodFromState(){ return {label:'Saison 2026-2027'}; },
      dateOf(row){ return row.date || ''; }
    }
  });
  const controls = window.PlayerProfileRender.renderControls({
    players:[
      {playerId:'player-a', prenom:'Ava', nom:'Dupont', team:'U13 A'},
      {playerId:'player-b', prenom:'Lina', nom:'Martin', team:'U16 A'}
    ],
    selectedPlayerId:'',
    seasons:['2026-2027'],
    filters:{team:'', periodMode:'season', season:'2026-2027', startDate:'', endDate:''}
  });
  const emptyIdentity = window.PlayerProfileRender.renderIdentity({}, {label:'Saison 2026-2027'}, {medicalProfile:{}, kpis:{}});

  assert(controls.includes('value="player-a"'));
  assert(controls.includes('value="player-b"'));
  assert(controls.includes('Sélectionner une joueuse'));
  assert(emptyIdentity.includes('Aucune joueuse sélectionnée'));
  assert(emptyIdentity.includes('Sélectionne une joueuse pour charger sa fiche complète.'));
}

function testCompletedCoachStatsMatchesFeedTeamProfile(){
  const window = loadBrowserScript('pages/team-profile/teamProfileFilters.js', {
    TeamProfileData:{
      dateOf(row){ return row.date || ''; },
      seasonOf(row){ return row.season || ''; },
      currentSeason(){ return '2026-2027'; }
    }
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(window.TeamProfileFilters.resultOf({status:'COMPLETED', scoreUs:0, scoreThem:6}))),
    {code:'loss', label:'Défaite'},
    'Un match Coach Stats terminé doit alimenter les défaites et la série de la fiche équipe.'
  );
  assert.equal(window.TeamProfileFilters.resultOf({status:'scheduled', scoreUs:0, scoreThem:0}).code, 'planned');

  const coachStatsSource = fs.readFileSync('pages/coach-stats.html', 'utf8');
  assert(coachStatsSource.includes("v51IsAdv(r)?'adv':'team'"), 'Le fil de bilan doit distinguer visuellement les actions équipe et adversaire.');
  assert(coachStatsSource.includes("button.id='quickNewMatchBtn'"), 'Le bandeau Match doit proposer le raccourci Nouveau match.');
  assert(coachStatsSource.includes("if(saveCurrentMatch()){resetCurrentMatchData(false)"), 'Le raccourci doit sauvegarder le match courant avant de préparer le suivant.');
}

function testPlayerArchiveUsesDirectStatusPatch(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const match = appSource.match(/async function adminArchivePlayer[\s\S]*?\n}\nfunction isPlayerReference/);
  assert(match, 'La fonction adminArchivePlayer doit rester disponible.');
  const body = match[0];
  assert(body.includes("const nextStatus = archived ? 'archived' : 'active'"), 'L’archivage doit calculer explicitement le statut cible.');
  assert(body.includes('await firebaseFns.setDoc(ref, patch, {merge:true});'), 'L’archivage doit écrire un patch de statut direct.');
  assert(body.includes('Statut joueuse non modifié après écriture'), 'L’archivage doit vérifier le statut relu après écriture.');
  assert(!body.includes('adminUpdatePlayer('), 'L’archivage ne doit pas repasser par la mise à jour complète de fiche.');
}

function testSyncLogsQueryKeepsOrderAndServerLimit(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const match = appSource.match(/async function readSyncLogs[\s\S]*?\n}\nasync function adminListPlayers/);
  assert(match, 'La fonction readSyncLogs doit rester disponible.');
  const body = match[0];
  const orderPosition = body.indexOf("firebaseFns.orderBy('date','desc')");
  const limitPosition = body.indexOf('firebaseFns.limit(limit)');
  assert(orderPosition >= 0, 'Les syncLogs doivent rester triés par date décroissante.');
  assert(limitPosition > orderPosition, 'La limite Firestore doit être appliquée après le tri attendu.');
  assert(!body.includes('logs.length < limit'), 'La limitation ne doit plus être faite après lecture côté client.');
}

function testPresenceInteractionsStayNonBlocking(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const presenceSource = fs.readFileSync('pages/presences.html', 'utf8');

  assert(appSource.includes("FIRESTORE_MANAGED_LOCAL_KEYS.has(String(key || ''))"), 'Les écritures Présence gérées par Firestore ne doivent pas déclencher une sauvegarde globale lourde.');
  assert(appSource.includes('return firestorePayloadService.sanitize(value);'), 'Les valeurs provenant des iframes doivent passer par la frontière de sérialisation Firestore.');
  assert(!appSource.includes("setInterval(snapshotLocalData, 15000)"), 'La sauvegarde complète ne doit plus être exécutée toutes les 15 secondes.');
  assert(presenceSource.includes('schedulePresenceEventCloudSave(eventId);'), 'Les clics de présence doivent utiliser une sauvegarde cloud regroupée.');
  assert(!presenceSource.includes('await pushPresenceEventToCloud(events[index]);'), 'Un clic de présence ne doit pas attendre directement l’écriture Firestore complète.');
  assert(presenceSource.includes('if(!isPendingPresenceEvent(event)) return false;'), 'Les séances acquittées ne doivent pas être réenvoyées, contrairement aux modifications pending.');
  assert(presenceSource.includes('requestIdleCallback(persist, {timeout:3000})'), 'La persistance locale volumineuse doit attendre une période inactive du navigateur.');
  assert(presenceSource.includes('updateAttendanceDetailUi(events[index], playerId, patch);'), 'Un clic de présence doit mettre à jour uniquement la ligne concernée.');
  assert(presenceSource.includes('addEventListener("dblclick", event =>'), 'Le calendrier doit réserver le double-clic à la création d’un événement.');
  assert(presenceSource.includes('selectCalendarDate(day.dataset.selectDate);'), 'Le clic simple du calendrier doit uniquement sélectionner et afficher la journée.');
  ['match_championnat','match_coupe','match_amical'].forEach(type => {
    assert(presenceSource.includes(`value="${type}"`), `Le type ${type} doit être proposé dans le formulaire.`);
  });
}

function testPerformanceCriticalPathStaysNonBlocking(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const playerProfileSource = fs.readFileSync('pages/player-profile/playerProfile.js', 'utf8');
  const teamProfileSource = fs.readFileSync('pages/team-profile/teamProfile.js', 'utf8');
  const technicalSource = fs.readFileSync('pages/tests-techniques.html', 'utf8');
  const swSource = fs.readFileSync('sw.js', 'utf8');

  assert(appSource.includes("recordPerfEvent('auth:usable'"), 'Le démarrage doit mesurer le moment où l’application devient utilisable.');
  assert(appSource.includes('Promise.allSettled([\n          syncCloud(false),'), 'Les synchronisations après connexion ne doivent pas bloquer l’interface.');
  assert(!appSource.includes("await refreshCentralPlayersFromCloud({force:true, reason:'login'})"), 'La connexion ne doit pas forcer et attendre une nouvelle lecture des joueuses.');
  assert(!playerProfileSource.includes('await preloadTeam(team'), 'La fiche individuelle ne doit pas précharger toutes les joueuses.');
  assert(!teamProfileSource.includes('await preloadTeam(nextTeamId)'), 'La fiche équipe ne doit pas précharger les autres équipes.');
  assert(technicalSource.includes('forceRefresh:options.forceRefresh===true'), 'Tests techniques doit réutiliser son cache sauf actualisation explicite.');
  assert(swSource.includes('function staleWhileRevalidate(request)'), 'Les modules PWA doivent pouvoir être servis immédiatement depuis le cache.');
  assert(appSource.includes('if(previousVersion === APP_SHELL_VERSION)'), 'Le cache applicatif ne doit être purgé que lors d’un changement de version.');
}

function testTechnicalHistoryCompatibilityAndScoping(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const pageSource = fs.readFileSync('pages/tests-techniques.html', 'utf8');
  const configSource = fs.readFileSync('pages/tests-techniques/testsTechniquesConfig.js', 'utf8');

  assert.deepEqual(technicalTests.testsFromRow({playerId:'player-a', teamId:'team-u13-a', season:'2026-2027', tests:{max_pfp:12, reg_pfp:8}}), {max_pfp:12, reg_pfp:8});
  assert.deepEqual(technicalTests.testsFromRow({joueuse:'Legacy Name', saison:'2026-2027', testName:'MAX PF-', value:'17'}), {max_pfm:17});
  assert.deepEqual(technicalTests.testsFromRow({playerSnapshot:{playerId:'player-a'}, testType:'REG ALT', value:'9'}), {reg_alt:9});
  assert.equal(technicalTests.legacyMetricKey('MOUV ALTER'), 'mouv_alt');
  assert.equal(technicalTests.legacyMetricKey('OBJ MAX ALT'), '', 'Les objectifs historiques ne doivent pas être comptés comme des résultats.');
  assert.equal(technicalTests.legacyMetricKey('SEMAINE'), '', 'La semaine historique ne doit pas être comptée comme une mesure.');

  assert(appSource.includes('player.legacyPlayerId') && appSource.includes('player.legacyPlayerIds'), 'Les anciens playerId doivent être résolus vers la joueuse canonique.');
  assert(appSource.includes("stableFirestoreId('technicalTest', canonicalId, date, season, 'jongles')"), 'Les formats legacy et moderne d’une même joueuse/date/saison doivent être regroupés sur une clé métier commune.');
  assert(appSource.includes("return !(row.finalized === false || row.status === 'draft' || row.status === 'pending')"), 'Un historique sans champ finalized doit rester visible; seuls les brouillons explicites sont masqués.');
  assert(appSource.includes('originalIds:[...new Set('), 'La fusion moderne + legacy doit dédupliquer strictement les identifiants source.');
  assert(appSource.includes("if(isAdmin() || canAccessAllPlayersForModule('tests'))"), 'Un administrateur doit conserver la lecture globale prévue.');
  assert(appSource.includes("readWhere('teamId', 'in', chunk)"), 'Un entraîneur limité doit charger par teamId autorisé.');
  assert(appSource.includes("readWhere('teamIds', 'array-contains-any', chunk)"), 'Les teamIds autorisés doivent participer au scope.');
  assert(appSource.includes("readWhere('playerSnapshot.playerId', 'in', chunk)"), 'Le fallback playerSnapshot.playerId doit être ciblé.');
  assert(appSource.includes("readWhere('joueuse', 'in', chunk)"), 'Le fallback joueuse doit rester ciblé sur les alias autorisés.');
  assert(appSource.includes("status = code.includes('permission') ? 'permission-denied'"), 'Une permission refusée doit être distinguée d’un résultat vide.');
  assert(appSource.includes("status:'partial-error', source:'cloud-partial'"), 'Une lecture partielle doit être distinguée d’une erreur réseau et ne pas être mise en cache comme complète.');
  assert(!/async function technicalListData[\s\S]*?function technicalDataStatus/.exec(appSource)[0].includes('saveLocalTechnicalPayload(rows)'), 'Une lecture ne doit jamais réécrire le stockage local des tests.');
  assert(appSource.includes("currentUser?.uid || 'anonymous'"), 'Le cache doit être isolé par connexion utilisateur.');
  assert(appSource.includes("getAuthorizedTeamIds().slice().sort().join(',')"), 'Le cache doit être isolé par scope équipe, empêchant U13 B d’apparaître pour U13 A.');
  assert(pageSource.includes('technicalCloudRows=rows') && !pageSource.includes('if(Array.isArray(rows))setLocalRows(rows)'), 'Le reload doit conserver les données cloud en mémoire sans écraser le localStorage.');
  assert(pageSource.includes('row.playerId === filters.playerId') || appSource.includes('row.playerId === filters.playerId'), 'Le changement de joueuse doit filtrer par playerId canonique.');
  assert(appSource.includes('row.season === filters.season || row.saison === filters.season'), 'Le changement de saison doit accepter season et saison.');
  assert(configSource.includes("['mouv_pfm', 'MOUV PF-', 'mouv']") && configSource.includes("['mouv_alt', 'MOUV ALTER', 'mouv']"), 'Les mesures historiques Mouvement doivent alimenter la synthèse et les graphiques.');
}

function testMatchCloudSyncIsOfflineFirstAndIdempotent(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const matchSource = fs.readFileSync('pages/coach-stats.html', 'utf8');
  const rulesSource = fs.readFileSync('firestore.rules', 'utf8');

  assert(matchSource.includes("syncStatus:'pendingSync'"), 'Un match doit être marqué en attente avant toute tentative cloud.');
  assert(matchSource.includes("window.CoachStatsStorage.setJson('coachStatsV170',storageSnapshot()"), 'La sauvegarde locale compacte doit rester la première protection hors ligne.');
  assert(matchSource.includes("match?.syncStatus==='synced'?compactSyncedMatchForStorage(match):match"), 'Seuls les matchs déjà synchronisés peuvent être réduits à une référence cloud.');
  assert(matchSource.includes("if(error?.upgradeRequired===true&&!silent"), 'La préparation historique doit être proposée sur le parcours de réessai explicite, jamais pendant la réconciliation silencieuse.');
  assert(matchSource.includes("window.addEventListener('online',()=>syncPendingMatches"), 'Les matchs locaux doivent être retentés au retour du réseau.');
  assert(matchSource.includes('state.matchId=state.matchId||createMatchId()'), 'Le matchId doit être créé une seule fois et conservé pendant le match.');
  assert(matchSource.includes('function resetCurrentMatchData(keepOpponent=false){state.matchId=createMatchId()'), 'Un nouveau match doit recevoir une identité distincte.');
  assert(matchSource.includes('event.eventId=stableMatchEventId(state.matchId'), 'Chaque événement doit recevoir un identifiant stable dès sa création.');
  assert(matchSource.includes("String(m.matchId||m.id)===String(snap.matchId)"), 'Une sauvegarde répétée doit remplacer le même match local au lieu de le dupliquer.');
  assert(appSource.includes("firebaseFns.doc(db, 'matches', matchId)"), 'Firestore doit utiliser matchId comme identifiant de document idempotent.');
  assert(appSource.includes("firebaseFns.doc(db, 'matchEvents', eventId)"), 'Firestore doit utiliser eventId comme identifiant de document idempotent.');
  assert(appSource.includes('eventsRevision:eventsRevision + 1'), 'Toute écriture événementielle doit incrémenter atomiquement eventsRevision.');
  assert(appSource.includes("firebaseFns.where('teamId', '==', teamId)"), 'La récupération des matchs doit rester ciblée par équipe.');
  assert(appSource.includes("Array.isArray(stats?.savedMatches) ? stats.savedMatches"), 'Les matchs locaux historiques doivent être récupérables par la migration non destructive.');
  assert(appSource.includes("Array.isArray(m.log) ? m.log"), 'Le fil réel du match doit alimenter matchEvents.');
  assert(rulesSource.includes('match /matches/{matchId}') && rulesSource.includes('match /matchEvents/{eventId}'), 'Les règles doivent couvrir matches et matchEvents.');
  assert(rulesSource.includes('allow delete: if canDeleteMatchEventData(resource.data)')
    && rulesSource.includes('&& eventDeleteUsesAtomicMatchRevision(resource.data);'), 'La suppression d’un événement Match doit utiliser les permissions du module Match et une révision atomique.');
}

function testLoadingIndicatorCannotReplaceFirebaseDataApi(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const loadFirebase = appSource.match(/async function loadFirebaseFns[\s\S]*?\n}/)?.[0] || '';
  const boundaryInstrumentation = appSource.match(/function instrumentCentralDataBoundaries[\s\S]*?\ninstrumentCentralDataBoundaries\(\);/)?.[0] || '';
  const safeTracker = appSource.match(/function safeLoadingCall[\s\S]*?\n}\nasync function trackLoadingTask[\s\S]*?\n}/)?.[0] || '';

  assert(loadFirebase.includes('installFirebasePerfInstrumentation()'), 'Le chargement Firebase doit conserver uniquement l’instrumentation performance historique.');
  assert(!loadFirebase.includes('installFirebaseInstrumentation()'), 'L’indicateur ne doit jamais monkey-patcher les exports Firebase.');
  assert(!appSource.includes('__coachpulseInstrumented'), 'Aucun marqueur de monkey-patching UX ne doit subsister sur Firebase.');
  assert(boundaryInstrumentation.includes('original.apply(receiver, args)'), 'Les fonctions métier originales doivent rester la source de vérité.');
  assert(boundaryInstrumentation.includes('trackLoadingTask(label'), 'L’indicateur doit observer les frontières applicatives contrôlées.');
  assert(safeTracker.includes('catch(error)') && safeTracker.includes('const result = await work()'), 'Une panne de l’indicateur ne doit pas empêcher le travail métier de s’exécuter.');
  assert(appSource.includes("safeLoadingCall('start', ['profile:listen'"), 'Le premier snapshot profil doit être observé au niveau du callback applicatif.');
  assert(appSource.includes("safeLoadingCall('start', ['cloud:listen'"), 'Le premier snapshot cloud doit être observé sans remplacer onSnapshot.');
}

function testFirestorePermissionDiagnosticKeepsSafeOperationContext(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const indicatorSource = fs.readFileSync('shared/ui/global-loading-indicator.js', 'utf8');
  const diagnosticSource = appSource.match(/function firebasePermissionDenied[\s\S]*?\nfunction recordPerfEvent/)?.[0]?.replace(/\nfunction recordPerfEvent$/, '') || '';
  const context = vm.createContext({getCurrentUserRole:() => 'ENTRAINEUR'});
  vm.runInContext(`${diagnosticSource}; this.decorate = attachFirestoreDiagnostic; this.context = loadingFailureContext;`, context);
  const error = Object.assign(new Error('Missing or insufficient permissions.'), {code:'firestore/permission-denied'});
  context.decorate(error, {type:'query', _query:{path:{segments:['players']}}}, 'query');
  const result = context.context('dashboard:players', {diagnostic:{function:'refreshPlayers', module:'dashboard', scope:'team', teamId:'team-u13'}}, error).diagnostic;
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    task:'dashboard:players', function:'refreshPlayers', collection:'players', operation:'query', module:'dashboard', page:'', critical:false,
    scope:'team', teamId:'team-u13', role:'ENTRAINEUR', firebaseCode:'firestore/permission-denied',
    firebaseMessage:'Missing or insufficient permissions.'
  }, 'Le permission-denied doit conserver le contexte précis jusqu’à operation.fail().');
  assert(!('email' in result) && !('token' in result) && !('document' in result), 'Le diagnostic ne doit contenir aucune donnée sensible ni contenu Firestore.');
  assert(indicatorSource.includes("console.error('[CoachPulse Firestore Diagnostic]', safeDiagnostic)"), 'Le diagnostic Firestore doit avoir un préfixe console stable.');
  assert(indicatorSource.includes("fingerprint !== lastDiagnostic.fingerprint"), 'Le même diagnostic Firestore immédiat ne doit pas être journalisé plusieurs fois.');
  assert(indicatorSource.includes('function:String(') && indicatorSource.includes('teamIds:diagnostic.teamIds.map'), 'Le diagnostic doit afficher directement la fonction et les teamIds sans donnée personnelle.');
  assert(indicatorSource.includes('Erreur de synchronisation${lastError?.diagnosticRef'), 'L’interface doit conserver le message courant et ajouter la référence technique.');
  assert(indicatorSource.includes('permissionDenied && diagnostic'), 'Les détails techniques ne doivent être produits que pour permission-denied.');
}

async function testPresenceLoadingBoundaryReturnsSameRows(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const trackerSource = appSource.match(/function safeLoadingCall[\s\S]*?\n}\nasync function trackLoadingTask[\s\S]*?\n}/)?.[0] || '';
  const rows = Array.from({length:14}, (_, index) => ({id:`session-${index}`, order:index}));
  const context = vm.createContext({
    rows,
    console,
    debugPerfEnabled:() => false,
    loadingIndicator:() => ({start:() => ({end(){}, fail(){}})})
  });
  vm.runInContext(`${trackerSource}; this.runBoundary = () => trackLoadingTask('attendance:load', {kind:'sync'}, async () => rows);`, context);
  const result = await context.runBoundary();
  assert.equal(result.length, 14, 'Le wrapper loading doit restituer les 14 séances.');
  assert.deepEqual(result.map(row => row.id), rows.map(row => row.id), 'Le wrapper doit préserver le contenu et l’ordre des séances.');
  assert(appSource.includes('const cacheGeneration = presenceCacheGeneration;'), 'Une lecture Présences doit mémoriser la génération de cache.');
  assert(appSource.includes('cacheGeneration === presenceCacheGeneration'), 'Une réponse antérieure à une invalidation ne doit pas repeupler le cache.');
  assert(appSource.includes('appDataCache.presenceEvents.pending === trackedLoad'), 'Une ancienne Promise ne doit pas effacer une nouvelle lecture après invalidation.');
  assert(appSource.includes("code.includes('resource-exhausted')"), 'Une erreur de quota Firestore ne doit jamais devenir un tableau vide réussi.');
  assert(appSource.includes("console.info('[Présences debug]'"), 'Le mode debug doit exposer les compteurs du pipeline Présences.');
  assert(appSource.includes('await waitForInitialCloudHydration();'), 'La preview doit hydrater common_base avant d’ouvrir le dernier module.');
}

function testFirestorePayloadBoundary(){
  const standard = firestorePayload.prepare({items:[{id:'1', label:'A'}, {id:'2', label:'B'}]});
  assert.deepEqual(standard, {items:[{id:'1', label:'A'}, {id:'2', label:'B'}]});
  const nested = firestorePayload.prepare({items:[{players:[{id:'p1'}]}]});
  assert.deepEqual(nested, {items:[{players:[{id:'p1'}]}]});

  const foreignPayload = vm.runInNewContext(`({
    items:{
      standard:['a', {nested:true}],
      custom:Object.assign(Object.create({inherited:'ignored'}), {value:7}),
      removable:[undefined, function(){}, Symbol('x'), 'kept']
    }
  })`);
  const safe = firestorePayload.prepare(foreignPayload);
  assert.equal(Object.getPrototypeOf(safe), Object.prototype, 'Le document doit être reconstruit dans le realm Firestore courant.');
  assert.equal(Object.getPrototypeOf(safe.items), Object.prototype, 'La propriété items doit devenir un objet littéral natif.');
  assert.equal(Object.getPrototypeOf(safe.items.standard), Array.prototype, 'Un tableau imbriqué provenant d’une iframe doit devenir un Array natif.');
  assert.deepEqual(safe.items.standard, ['a', {nested:true}]);
  assert.deepEqual(safe.items.custom, {value:7}, 'Les prototypes personnalisés ne doivent pas atteindre Firestore.');
  assert.deepEqual(safe.items.removable, ['kept'], 'Les valeurs non sérialisables facultatives doivent être retirées.');

  class Timestamp {
    toDate(){ return new Date(0); }
    toMillis(){ return 0; }
  }
  const timestamp = new Timestamp();
  assert.equal(firestorePayload.prepare({timestamp}).timestamp, timestamp, 'Un type atomique Firestore valide doit être préservé.');

  const circular = {items:{rows:[]}};
  circular.items.rows.push(circular.items);
  const circularResult = firestorePayload.validate(circular);
  assert.equal(circularResult.valid, false);
  assert.equal(circularResult.issues[0].path, '$.items.rows[0]', 'Le validateur doit donner le chemin imbriqué exact.');
  assert.match(circularResult.issues[0].reason, /circulaire/);

  const domResult = firestorePayload.validate({items:{node:{nodeType:1, nodeName:'DIV'}}});
  assert.equal(domResult.valid, false);
  assert.equal(domResult.issues[0].path, '$.items.node');

  const oversized = firestorePayload.validate({items:{small:'a', largest:'x'.repeat(100)}}, {maxBytes:50});
  assert.equal(oversized.valid, false);
  assert.equal(oversized.issues[0].path, '$.items.largest', 'Le diagnostic de taille doit identifier la valeur qui contribue le plus.');

  const appSource = fs.readFileSync('app.js', 'utf8');
  const managedKeysSource = appSource.match(/const FIRESTORE_MANAGED_LOCAL_KEYS = new Set\([\s\S]*?\n\]\);/)?.[0] || '';
  const localOnlyKeysSource = appSource.match(/const CLOUD_SYNC_LOCAL_ONLY_KEYS = new Set\([\s\S]*?\n\]\);/)?.[0] || '';
  const collectLocalStorageSource = appSource.match(/function collectLocalStorage\(\)[\s\S]*?\n}/)?.[0] || '';
  const mergedCommonBaseItemsSource = appSource.match(/function mergedCommonBaseItems\([\s\S]*?\n}/)?.[0] || '';
  const commonBaseContext = vm.createContext({
    storage:{
      entries({exclude}){
        return [
          ['coachStatsV170', JSON.stringify({savedMatches:[{log:'x'.repeat(1024 * 1024)}]})],
          ['presenceSeanceV3_6_Excel', 'x'.repeat(1024 * 1024)],
          ['coachpulse:presenceEvents:v1', JSON.stringify([{id:'session-1'}])],
          ['coachpulse:ordinary-setting', 'kept']
        ].filter(([key]) => !exclude(key));
      }
    }
  });
  vm.runInContext(`${managedKeysSource}\n${localOnlyKeysSource}\n${collectLocalStorageSource}\n${mergedCommonBaseItemsSource}\nthis.result = collectLocalStorage();\nthis.merged = mergedCommonBaseItems({presenceSeanceV3_6_Excel:'large', 'coachpulse:presenceEvents:v1':'large', legacyPreference:'preserved'}, this.result);\nthis.provenMerged = mergedCommonBaseItems({presenceSeanceV3_6_Excel:'large', 'coachpulse:presenceEvents:v1':'large', legacyPreference:'preserved'}, this.result, {removableLegacyKeys:new Set(['presenceSeanceV3_6_Excel'])});`, commonBaseContext);
  assert.deepEqual(Object.keys(commonBaseContext.result), ['coachpulse:ordinary-setting'], 'Les historiques Match et Présences gérés par collections ne doivent plus entrer dans common_base.');
  assert.deepEqual(Object.keys(commonBaseContext.merged).sort(), ['coachpulse:ordinary-setting', 'coachpulse:presenceEvents:v1', 'legacyPreference', 'presenceSeanceV3_6_Excel'], 'La reconstruction doit conserver chaque copie legacy sans preuve explicite.');
  assert.deepEqual(Object.keys(commonBaseContext.provenMerged).sort(), ['coachpulse:ordinary-setting', 'coachpulse:presenceEvents:v1', 'legacyPreference'], 'Une autorisation de retrait ne doit agir que sur la clé legacy prouvée.');
  assert(appSource.includes("const safePayload = firestorePayloadService.prepare(archiveResult.payload, {rootPath:'$', maxBytes:COMMON_BASE_MAX_BYTES});"), 'La synchronisation globale doit archiver, nettoyer et borner le document complet juste avant écriture.');
  assert(appSource.includes('...safePayload,'), 'setDoc doit recevoir le payload reconstruit, jamais le payload brut.');
  assert(appSource.includes("key.startsWith('firestore_')"), 'Les clés internes IndexedDB/Firestore ne doivent jamais être sauvegardées comme données métier.');
  assert(appSource.includes("'presenceSeanceV3_6_Excel',\n  'coachpulse:presenceEvents:v1'"), 'Le fichier Présences historique et le cache moderne doivent être gérés hors du document agrégé.');
  assert(appSource.includes("'coachStatsV170',"), 'L’état Match doit être géré par matches/matchEvents et exclu du document agrégé.');
  assert(appSource.includes('items:mergedCommonBaseItems(latestItems, payload.items'), 'La map common_base doit être reconstruite depuis la dernière version relue en transaction.');
  assert(appSource.includes('!FIRESTORE_MANAGED_LOCAL_KEYS.has(k)'), 'Une ancienne copie cloud ne doit pas réinjecter un état métier géré par collection.');
  assert(appSource.includes('removableLegacyKeys.has(key)'), 'Une donnée fractionnée ne doit être retirée de common_base qu’après preuve explicite par clé.');
  assert(!appSource.includes('PRESENCE_COMMON_BASE_COMPATIBILITY_KEYS'), 'Aucune exception ne doit réinjecter les données Présences dans le document Firestore unique.');
  assert(appSource.includes('firebaseFns.runTransaction(db, async transaction =>'), 'La base commune doit être relue et modifiée atomiquement.');
  assert(appSource.includes('transaction.update(ref, cloudDocument)'), 'Un document existant doit remplacer sa map items dans la transaction afin de retirer les copies normalisées volumineuses.');
  assert(appSource.includes("e?.name === 'FirestorePayloadError' && debugPerfEnabled()"), 'Le diagnostic détaillé doit rester réservé au mode debug.');
  assert(appSource.includes("collection:'coachpulse_common_base'"), 'Le diagnostic doit identifier la collection exacte.');
}

function testPresenceRuntimeSaveGuards(){
  const context = vm.createContext({window:{}, console, Date, TextEncoder});
  vm.runInContext(fs.readFileSync('shared/services/presence-events-service.js', 'utf8'), context);
  const service = context.window.CoachPulsePresenceEventsService;
  const event = {
    id:'presence-event-1789649129080-0',
    date:'2026-09-24',
    teamId:'team-u15',
    updatedAt:'2026-09-24T10:00:00.000Z',
    attendance:{p1:{status:'present'}}
  };
  const session = service.sessionFromEvent(event);
  const attendance = service.attendanceRowsFromEvent(event);
  assert.equal(session.sessionId, 'presence-session-1789649129080-0', 'Une séance doit avoir un identifiant distinct de l’événement UI.');
  assert(!session.sessionId.startsWith('presence-event-'), 'Un presence-event-* ne doit jamais devenir un sessionId.');
  assert.equal(attendance[0].sessionId, session.sessionId, 'Les présences doivent utiliser le vrai sessionId.');

  const appSource = fs.readFileSync('app.js', 'utf8');
  const presenceSource = fs.readFileSync('pages/presences.html', 'utf8');
  const rulesSource = fs.readFileSync('firestore.rules', 'utf8');
  assert(appSource.includes('updatedAtIso:now'), 'La sauvegarde doit horodater la dernière modification de présence.');
  assert(appSource.includes('const eventId = String(session.eventId || session.presenceEventId || sessionId).trim();'), 'La relecture cloud doit préserver l’eventId UI distinct du sessionId.');
  assert(appSource.includes("eventId:String(event.id || event.eventId || '').trim()"), 'La séance Firestore doit conserver le lien vers son événement UI.');
  assert(appSource.includes("const batch = firebaseFns.writeBatch(db)"), 'La sauvegarde Présences doit utiliser un batch atomique sans lecture transactionnelle.');
  assert(appSource.includes("'presence/resource-exhausted'"), 'HTTP 429/resource-exhausted doit être distingué d’un conflit cloud.');
  assert(appSource.includes("'presence/permission-denied'") && appSource.includes("'presence/network'"), 'Permissions et réseau doivent être distingués du conflit cloud.');
  assert(!appSource.includes('transaction.get(sessionRef)'), 'La sauvegarde ne doit plus déclencher BatchGetDocuments sur la séance.');
  assert(!appSource.includes("where('sessionId', '==', sessionId)"), 'Un Coach ne doit jamais lister attendance globalement par sessionId.');
  assert(appSource.includes("operation:'list', query:item.label, teamIds:item.teamIds"), 'Le diagnostic existant doit préciser la query attendance refusée et ses équipes.');
  assert(!appSource.includes("'[CoachPulse Presence Debug]'"), 'Les logs temporaires Presence Debug doivent être retirés après diagnostic.');
  assert(appSource.includes("collection:'sessions,attendance', operation:'batch-write'"), 'Un refus du batch Présences doit conserver son opération Firestore exacte.');
  assert(appSource.includes("permission:'canAccessDirectData'") && appSource.includes("permission:'canWriteAttendanceData'"), 'Le diagnostic batch doit distinguer la permission attendue pour chaque document sans donnée joueuse.');
  assert(rulesSource.includes('function canRepairOwnedLegacyPresenceSession(before, after)') && rulesSource.includes('!hasScopeFields(before)') && rulesSource.includes("valueOrEmpty(before, 'updatedBy') == request.auth.uid"), 'Une séance Présences legacy sans scope ne peut être réparée que par son auteur vers un scope autorisé.');
  assert(rulesSource.includes('canRepairOwnedLegacyPresenceSession(resource.data, request.resource.data)') && rulesSource.includes('scopedTeams(after).hasAny(teams)'), 'La compatibilité legacy doit rester limitée aux updates vers une équipe autorisée.');
  assert(presenceSource.includes('clearTimeout(presenceCloudSaveTimers.get(eventId))'), 'Les changements rapprochés doivent être dédupliqués avant sauvegarde.');
  assert(presenceSource.includes('const previousWrite = presenceCloudWriteChains.get(eventId) || Promise.resolve()'), 'Deux sauvegardes du même événement ne doivent pas être concurrentes.');
  assert(appSource.includes('canEditModule(\'presences\')') && appSource.includes('canAccessAnyPresenceTeam(event)'), 'Admin et coach autorisé doivent rester contrôlés par les permissions et le scope équipe existants.');

  const backupStart = appSource.indexOf('const AUTO_BACKUP_MAX_BYTES');
  const backupEnd = appSource.indexOf('function mergedCommonBaseItems', backupStart);
  const sources = appSource.slice(backupStart, backupEnd);
  const backupStorage = new Map([
    ['coachpulse:pendingSync', '1'],
    ['coachpulse:presenceEvents:v1', JSON.stringify([{...event}, {...event, id:'presence-event-synced', cloudSyncedAt:'2026-09-24T11:00:00.000Z'}])]
  ]);
  const backupContext = vm.createContext({TextEncoder, storage:{
    get:(key, fallback='') => backupStorage.has(key) ? backupStorage.get(key) : fallback,
    getJson:(key, fallback) => { try{ return JSON.parse(backupStorage.get(key)); }catch(_error){ return fallback; } }
  }});
  vm.runInContext(`${sources}\nthis.result = buildBoundedAutoBackupPayload({items:{ordinary:'x'.repeat(4096)}}, 2048);`, backupContext);
  assert(backupContext.result.backup.maxBytes === 2048 && autoBackupTestBytes(backupContext.result) <= 2048, 'autoBackup:v6 doit rester borné.');
  assert.equal(backupContext.result.items.ordinary, undefined, 'Les données ordinaires reconstructibles ne doivent plus être dupliquées dans autoBackup:v6.');
  assert.equal(backupContext.result.items['coachpulse:pendingSync'], '1', 'Le marqueur pending doit être conservé en priorité.');
  assert.match(backupContext.result.items['coachpulse:presenceEvents:pendingBackup:v1'], /1789649129080/, 'Les présences offline non synchronisées doivent être conservées.');
  assert(!backupContext.result.items['coachpulse:presenceEvents:pendingBackup:v1'].includes('presence-event-synced'), 'Les copies de présences déjà synchronisées ne doivent pas gonfler le backup.');
  assert(appSource.includes("'[CoachPulse AutoBackup Diagnostic]'"), 'Un échec quota doit mesurer le payload final, le stockage et les éléments principaux.');
  assert(appSource.includes("storage.remove('coachpulse:technicalPlayerFootHints')"), 'La récupération quota ne doit nettoyer qu’un cache Firestore reconstructible identifié.');
  assert(!appSource.includes("storage.remove('coachpulse:centralPlayers')"), 'Le roster hors ligne ne doit jamais être supprimé par la récupération quota.');
}

function autoBackupTestBytes(value){
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function testFirebasePreviewWorkflowReportsExactStage(){
  const workflow = fs.readFileSync('.github/workflows/firebase-hosting-pull-request.yml', 'utf8');
  const fingerprintIndex = workflow.indexOf('- name: Verify active compatibility Rules fingerprint');
  const buildIndex = workflow.indexOf('- name: Build public assets');
  const deployIndex = workflow.indexOf('- name: Deploy PR preview channel');

  assert(fingerprintIndex >= 0 && fingerprintIndex < buildIndex && buildIndex < deployIndex, "Le controle d'empreinte doit rester avant le build et Hosting.");
  assert(workflow.includes('id: rules_fingerprint'), "L'etat du controle d'empreinte doit etre exploitable par le commentaire.");
  assert(workflow.includes('id: build_public'), "L'etat du build doit etre exploitable par le commentaire.");
  assert(workflow.includes('Preview non publiée : les validations ont réussi, mais les Rules actives ne correspondent pas aux Rules attendues par cette PR. Build et Hosting Preview non exécutés.'), "Le commentaire doit distinguer l'ecart de Rules.");
  assert(workflow.includes('Build réussi, mais Preview Firebase non publiée.'), "Le commentaire doit distinguer un echec Hosting apres un build reussi.");
  assert(!workflow.includes('Les validations et le build ont tout de meme ete executes'), "Le commentaire ne doit jamais annoncer un build ignore comme execute.");
  assert(workflow.includes('body = `${marker}\\n${previewUrl}`;'), 'Le succes doit publier uniquement la vraie Channel URL Firebase.');
  assert(workflow.includes('echo "preview_url=$preview_url" >> "$GITHUB_OUTPUT"'), "L'extraction de la vraie Channel URL doit rester conservee.");
}

function testProfileFirestoreDiagnosticsStayScoped(){
  const appSource = fs.readFileSync('app.js', 'utf8');
  const teamDataSource = fs.readFileSync('pages/team-profile/teamProfileData.js', 'utf8');
  const teamsServiceSource = fs.readFileSync('shared/services/teams-service.js', 'utf8');

  assert(appSource.includes("module:'playerProfile', page:'playerProfile', function:'readPlayerLinkedCollection'"), 'Les LIST de fiche joueuse doivent identifier readPlayerLinkedCollection.');
  assert(appSource.includes("task:'player-profile:player'") && appSource.includes("operation:'GET', playerId, critical:true"), 'Le GET players doit identifier son label, son playerId et sa criticité.');
  assert(appSource.includes("function:'readTeamPlayers'"), 'Les lectures joueuses de fiche équipe doivent identifier readTeamPlayers.');
  assert(teamDataSource.includes("diagnosticPage:'teamProfile'"), 'La fiche équipe doit activer explicitement le diagnostic listTeams.');
  assert(teamsServiceSource.includes("task:'team-profile:teams'") && teamsServiceSource.includes("function:'listTeams'") && teamsServiceSource.includes("collection:COLLECTION, operation:'LIST'"), 'La LIST teams doit être identifiable sans instrumenter les autres pages.');
  assert(teamsServiceSource.includes('throw error;'), 'Une erreur fatale listTeams doit rester fatale après diagnostic.');
  assert(appSource.includes('readPlayerRosterByTeams([teamId]') && appSource.includes("function:'readTeamPlayers', critical:true"), 'readTeamPlayers doit propager ses erreurs critiques après diagnostic.');
  ['players:load','matches:load','match-events:load','team-profile:attendance','team-profile:medical','player-profile:medical'].forEach(label => {
    assert(appSource.includes(`'${label}'`) || fs.readFileSync('shared/services/players-service.js', 'utf8').includes(`'${label}'`), `Le label ${label} doit être standardisé.`);
  });
}

async function testTeamScopedFirestoreQueryContract(){
  const calls = [];
  const docsByField = {
    teamId:[{id:'shared', teamId:'team-u13-a'}, {id:'direct', teamId:'team-u13-a'}],
    teamIds:[{id:'shared', teamIds:['team-u13-a']}, {id:'array', teamIds:['team-u13-a']}],
    rosterTeamIds:[{id:'roster', rosterTeamIds:['team-u13-a']}]
  };
  const firebaseFns = {
    collection(_db, name){ return {name}; },
    where(field, operator, values){ return {field, operator, values}; },
    query(collectionRef, clause){ return {collectionRef, clause}; },
    async getDocs(queryRef){
      calls.push(queryRef);
      const rows = docsByField[queryRef.clause.field] || [];
      return {forEach(callback){ rows.forEach(row => callback({id:row.id, data:() => row})); }};
    }
  };
  const options = {firebaseFns, db:{}};

  assert.deepEqual(await firestoreQueries.readMatchesByTeams([], options), []);
  assert.equal(calls.length, 0, 'Une portée vide ne doit lancer aucune query Firestore.');

  assert.deepEqual(firestoreQueries.cleanTeamIds(['U11 A','team-team-u11-a','team-global','team-u11-a']), ['team-u11-a']);
  assert.equal(firestoreQueries.isCanonicalTeamId('team-u11-a'), true);
  assert.equal(firestoreQueries.isCanonicalTeamId('U11 A'), false);

  const matches = await firestoreQueries.readMatchesByTeams(['', 'team-u13-a', 'team-u13-a'], options);
  assert.deepEqual(calls.map(call => [call.clause.field, call.clause.operator]), [
    ['teamId','in'], ['teamIds','array-contains-any']
  ]);
  assert.deepEqual(matches.map(row => row.id).sort(), ['array','direct','shared']);

  calls.length = 0;
  const roster = await firestoreQueries.readPlayerRosterByTeams(['team-u13-a'], options);
  assert.deepEqual(calls.map(call => call.clause.field), ['teamId','teamIds','rosterTeamIds']);
  assert.deepEqual(roster.map(row => row.id).sort(), ['array','direct','roster','shared']);

  calls.length = 0;
  const manyTeams = Array.from({length:21}, (_value, index) => `team-${index + 1}`);
  await firestoreQueries.readAttendanceByTeams(manyTeams, options);
  assert.equal(calls.length, 6, '21 équipes doivent produire trois lots pour chacun des deux champs.');
  assert.deepEqual(calls.map(call => call.clause.values.length), [10,10,10,10,1,1]);
  assert.equal(calls.some(call => !call.clause), false, 'Le contrat non-admin ne doit jamais lire une collection globale.');

  const appSource = fs.readFileSync('app.js', 'utf8');
  const playersSource = fs.readFileSync('shared/services/players-service.js', 'utf8');
  assert(appSource.includes("getCurrentPermissionLevel() === 'ADMIN' || getCurrentUserRole() === 'ADMIN'"), 'Match doit conserver sa branche ADMIN explicite.');
  assert(appSource.includes("getDocs(firebaseFns.collection(db, 'matches'))"), 'La lecture globale matches doit rester disponible pour ADMIN.');
  assert(playersSource.includes("ctx.accessAllPlayers === false"), 'PlayersService doit conserver la séparation ADMIN/non-admin.');
  assert(playersSource.includes('readPlayerRosterByTeams(canonicalIds'), 'Le roster non-admin doit utiliser le contrat centralisé.');
  assert(appSource.includes("['attendance','matchEvents'].includes(collectionName)"), 'La fiche joueuse non-admin ne doit pas lire attendance ou matchEvents par playerId seul.');
  assert(appSource.includes('readSessionsByTeams(selectedTeamIds'), 'La fiche joueuse doit charger les séances via le scope équipe.');
  assert(appSource.includes('readAttendanceByTeams(selectedTeamIds'), 'La fiche joueuse doit charger les présences via le scope équipe.');

  const diagnostics = [];
  const failingFns = {...firebaseFns, async getDocs(){
    throw Object.assign(new Error('Missing or insufficient permissions.'), {code:'firestore/permission-denied', token:'secret'});
  }};
  const failedRows = await firestoreQueries.readAttendanceByTeams(['team-u13-a'], {
    firebaseFns:failingFns, db:{}, ignoreErrors:true,
    diagnostic:{task:'team-profile:attendance', module:'teamProfile', page:'teamProfile', function:'teamProfileLoadData', critical:false},
    onError:(_error, diagnostic) => diagnostics.push(diagnostic)
  });
  assert.deepEqual(failedRows, []);
  assert.equal(diagnostics.length, 2);
  assert.deepEqual(diagnostics.map(row => [row.field, row.operator]), [
    ['teamId','in'], ['teamIds','array-contains-any']
  ]);
  diagnostics.forEach(diagnostic => {
    assert.deepEqual(diagnostic.teamIds, ['team-u13-a']);
    assert.equal(diagnostic.task, 'team-profile:attendance');
    assert.equal(diagnostic.critical, false);
    assert(!('token' in diagnostic) && !('password' in diagnostic) && !('credentials' in diagnostic));
  });
}

async function testTeamProfileRuntimeUsesOnlyTeamScopedQueries(){
  const teamId = 'team-u11-a';
  const foreignTeamId = 'team-u13-a';
  const documents = {
    players:[
      {id:'player-home', data:{playerId:'player-home', teamId, teamIds:[teamId], rosterTeamIds:[teamId]}},
      {id:'player-away', data:{playerId:'player-away', teamId:foreignTeamId, teamIds:[foreignTeamId], rosterTeamIds:[foreignTeamId]}}
    ],
    matches:[
      {id:'match-old', data:{matchId:'match-old', teamId, teamIds:[teamId], date:'2025-09-01'}},
      {id:'match-new', data:{matchId:'match-new', teamId, teamIds:[teamId], date:'2026-09-01'}},
      {id:'match-away', data:{matchId:'match-away', teamId:foreignTeamId, teamIds:[foreignTeamId]}}
    ],
    matchEvents:[
      {id:'event-home', data:{eventId:'event-home', matchId:'match-new', teamId, teamIds:[teamId]}},
      {id:'event-away', data:{eventId:'event-away', matchId:'match-away', teamId:foreignTeamId, teamIds:[foreignTeamId]}}
    ],
    sessions:[{id:'session-home', data:{sessionId:'session-home', teamId, teamIds:[teamId]}}],
    attendance:[{id:'attendance-home', data:{sessionId:'session-home', playerId:'player-home', teamId, teamIds:[teamId]}}]
  };
  const cloud = runtimeFirestore(documents);
  const quietConsole = {...console, error() {}, info() {}};
  const context = vm.createContext({
    console:quietConsole, Date, Map, Set, JSON,
    db:{}, currentUser:{uid:'coach'}, firebaseFns:cloud.firebaseFns,
    measureAsync:(_name, read) => read(), canViewModule:() => true, canAccessTeamId:id => id === teamId,
    hasGlobalDataAccess:() => false, currentSeason:() => '2026-2027', recordPerfEvent() {},
    appDataCache:{teamProfiles:new Map()}, DATA_CACHE_TTL_MS:0, cloneData:value => structuredClone(value),
    collectCentralFirestoreDocs:() => ({}),
    presenceListEvents:async () => [{id:'session-home'}],
    presenceEventsService:() => ({
      collectionsForTeam:() => ({sessions:[],attendance:[]}),
      collectionsFromEvents:() => ({
        sessions:[{id:'session-home', sessionId:'session-home', teamId, teamIds:[teamId]}],
        attendance:[{id:'attendance-home', sessionId:'session-home', playerId:'player-home', teamId, teamIds:[teamId]}]
      })
    }),
    uniqueProfileRows:rows => rows, parseStoredJson:() => [], listTeams:async () => [{id:teamId,teamId,name:'U11 A'}],
    normalizePlayer:value => value, playerMatchesTeamIdForAnySeason:(row,id) => row.teamId === id || row.teamIds?.includes(id) || row.rosterTeamIds?.includes(id),
    homeLatestMatch:matches => ({row:[...matches].sort((a,b) => new Date(b.date) - new Date(a.date))[0]}),
    canAccessPlayerRecord:row => row.teamId === teamId || row.teamIds?.includes(teamId) || row.rosterTeamIds?.includes(teamId),
    filterAuthorizedPlayers:rows => rows.filter(row => row.teamId === teamId || row.teamIds?.includes(teamId) || row.rosterTeamIds?.includes(teamId)),
    rowMatchesTeamId:(row,id) => row.teamId === id || row.teamIds?.includes(id),
    permissionsService:() => permissions, accessProfile:() => ({permissionLevel:'ADMIN', status:'ACTIVE'}),
    firestoreQueryService:() => firestoreQueries,
    reportFirestoreReadError:(error, diagnostic) => firestoreQueries.firestoreDiagnostic(error, diagnostic)
  });
  vm.runInContext(sourceFunction(fs.readFileSync('app.js','utf8'), 'teamProfileLoadData'), context);
  const payload = await context.teamProfileLoadData({teamId, forceRefresh:true});
  assert.deepEqual(Array.from(payload.collections.players, row => row.playerId), ['player-home']);
  assert.deepEqual(Array.from(payload.collections.matches, row => row.matchId).sort(), ['match-new','match-old']);
  assert.deepEqual(Array.from(payload.collections.matchEvents, row => row.eventId), ['event-home']);
  assert.deepEqual(Array.from(payload.collections.sessions, row => row.sessionId), ['session-home']);
  assert.deepEqual(Array.from(payload.collections.attendance, row => row.playerId), ['player-home']);
  assert.deepEqual(Array.from(payload.readErrors), []);
  assert.equal(cloud.reads.some(read => read.global), false, 'teamProfile non-admin ne doit lancer aucune LIST globale.');
  assert.equal(cloud.reads.some(read => read.collection === 'matchEvents' && read.field === 'matchId'), false, 'teamProfile non-admin ne doit pas lire matchEvents par matchId seul.');

  const readsBeforeEmptyScope = cloud.reads.length;
  const empty = await context.teamProfileLoadData({forceRefresh:true});
  assert.equal(empty.collections.players.length, 0);
  assert.equal(cloud.reads.length, readsBeforeEmptyScope, 'teamProfile sans équipe autorisée ne doit lancer aucune query.');
}

async function testTeamProfileOptionalReadsRespectEffectivePermissions(){
  const teamA = 'team-u13-a';
  const teamB = 'team-u13-b';
  const foreignTeam = 'team-u15-a';
  const documents = {
    teams:[
      {id:teamA, data:{teamId:teamA}},
      {id:teamB, data:{teamId:teamB}},
      {id:foreignTeam, data:{teamId:foreignTeam}}
    ],
    players:[],
    matches:[
      {id:'match-old-a', data:{matchId:'match-old-a', teamId:teamA, teamIds:[teamA], date:'2026-08-01'}},
      {id:'match-latest-a', data:{matchId:'match-latest-a', teamIds:[teamA], date:'2026-10-01'}},
      {id:'match-b', data:{matchId:'match-b', teamId:teamB, teamIds:[teamB], date:'2026-11-01'}}
    ],
    matchEvents:[
      {id:'event-old-a', data:{eventId:'event-old-a', matchId:'match-old-a', teamId:teamA, teamIds:[teamA]}},
      {id:'event-latest-a', data:{eventId:'event-latest-a', matchId:'match-latest-a', teamIds:[teamA]}},
      {id:'event-b', data:{eventId:'event-b', matchId:'match-b', teamId:teamB, teamIds:[teamB]}}
    ],
    sessions:[
      {id:'presence-modern-a', data:{sessionId:'presence-modern-a', teamId:teamA, teamIds:[teamA], date:'2026-11-10', createdFromPresenceModule:true}},
      {id:'presence-legacy-a', data:{sessionId:'presence-legacy-a', teamIds:[teamA], date:'2026-11-11', source:'Présences'}},
      {id:'methodology-a', data:{sessionId:'methodology-a', teamId:teamA, teamIds:[teamA], source:'Méthodologie'}},
      {id:'presence-foreign', data:{sessionId:'presence-foreign', teamId:foreignTeam, teamIds:[foreignTeam], createdFromPresenceModule:true}}
    ],
    attendance:[{id:'attendance-a', data:{attendanceId:'attendance-a', sessionId:'presence-modern-a', teamId:teamA, teamIds:[teamA]}}],
    technicalTests:[{id:'technical-a', data:{teamId:teamA, teamIds:[teamA]}}],
    physicalTests:[{id:'physical-a', data:{teamId:teamA, teamIds:[teamA]}}],
    injuries:[{id:'injury-a', data:{teamId:teamA}}],
    injuryUpdates:[{id:'injury-update-a', data:{teamId:teamA}}],
    medicalAppointments:[{id:'appointment-a', data:{playerSnapshot:{teamIds:[teamA]}}}],
    rehabRoutines:[{id:'rehab-a', data:{playerSnapshot:{teamId:teamA}}}],
    medicalFollowUps:[{id:'follow-up-a', data:{teamId:teamA}}],
    workloads:[{id:'workload-a', data:{teamId:teamA, teamIds:[teamA]}}],
    convocations:[
      {id:'convocation-a', data:{teamId:teamA, teamIds:[teamA]}},
      {id:'convocation-b', data:{teamId:teamB, teamIds:[teamB]}},
      {id:'convocation-foreign', data:{teamId:foreignTeam, teamIds:[foreignTeam]}}
    ],
    individualReports:[
      {id:'report-a', data:{teamId:teamA, teamIds:[teamA]}},
      {id:'report-b', data:{teamId:teamB, teamIds:[teamB]}},
      {id:'report-foreign', data:{teamId:foreignTeam, teamIds:[foreignTeam]}}
    ]
  };

  async function load(profile, teamId=teamA, deniedCollections=[], loadOptions={}){
    const cloud = runtimeFirestore(documents, deniedCollections);
    const diagnostics = [];
    let presenceListEventsCalls = 0;
    const queryService = {
      ...firestoreQueries,
      readTeamScopedByIdOrIds(name, teamIds, options){
        diagnostics.push({name, ...options.diagnostic});
        return firestoreQueries.readTeamScopedByIdOrIds(name, teamIds, options);
      }
    };
    const quietConsole = {...console, error() {}, info() {}};
    class FixedDate extends Date {
      constructor(...args){
        super(...(args.length ? args : ['2026-11-10T12:00:00']));
      }
      static now(){
        return new Date('2026-11-10T12:00:00').getTime();
      }
    }

    const context = vm.createContext({
      console:quietConsole, Date:FixedDate, Map, Set, JSON,
      db:{}, currentUser:{uid:'staff'}, firebaseFns:cloud.firebaseFns,
      measureAsync:(_name, read) => read(),
      canViewModule:moduleId => permissions.canReadModule(profile, {id:moduleId, active:true}),
      canAccessTeamId:id => permissions.canAccessTeam(profile, id),
      permissionsService:() => permissions, accessProfile:() => profile,
      hasGlobalDataAccess:() => profile.permissionLevel === 'ADMIN', currentSeason:() => '2026-2027', recordPerfEvent() {},
      appDataCache:{teamProfiles:new Map()}, DATA_CACHE_TTL_MS:0, cloneData:value => structuredClone(value),
      collectCentralFirestoreDocs:() => ({}),
      isPresenceSessionVisibleToModule:row => row.createdFromPresenceModule === true || row.source === 'Présences',
      isRetiredPresenceSeasonSession:() => false,
      presenceListEvents:async () => {
        presenceListEventsCalls += 1;
        cloud.reads.push({collection:'sessions', operation:'LIST', constraints:['createdFromPresenceModule == true','teamId/teamIds scoped']});
        cloud.reads.push({collection:'sessions', operation:'LIST', constraints:['source == Présences','teamId/teamIds scoped']});
        cloud.reads.push({collection:'attendance', operation:'LIST', constraints:['teamId/teamIds scoped']});
        return [];
      },
      presenceEventsService:() => ({
        collectionsForTeam:() => ({sessions:[],attendance:[]}),
        collectionsFromEvents:() => ({
          sessions:documents.sessions.map(row => ({id:row.id, ...row.data})).filter(row => row.createdFromPresenceModule === true || row.source === 'Présences'),
          attendance:documents.attendance.map(row => ({id:row.id, ...row.data}))
        })
      }),
      uniqueProfileRows:rows => rows, parseStoredJson:() => [], listTeams:async () => documents.teams.map(row => ({id:row.id, ...row.data})),
      normalizePlayer:value => value, playerMatchesTeamIdForAnySeason:(row,id) => row.teamId === id || row.teamIds?.includes(id),
      homeDateValue:row => { const date = new Date(`${row.date || ''}T${row.startTime || '00:00'}:00`); return Number.isNaN(date.getTime()) ? null : date; },
      homeLatestMatch:matches => ({row:[...matches].sort((a,b) => new Date(b.date) - new Date(a.date))[0]}),
      canAccessPlayerRecord:row => permissions.canAccessPlayer(profile, row), filterAuthorizedPlayers:rows => permissions.filterAuthorizedPlayers(profile, rows),
      rowMatchesTeamId:(row,id) => row.teamId === id || row.teamIds?.includes(id), firestoreQueryService:() => queryService,
      reportFirestoreReadError:(error, diagnostic) => firestoreQueries.firestoreDiagnostic(error, diagnostic)
    });
    vm.runInContext(sourceFunction(fs.readFileSync('app.js','utf8'), 'teamProfileLoadData'), context);
    try{
      return {payload:await context.teamProfileLoadData({teamId, forceRefresh:true, ...loadOptions}), reads:cloud.reads, diagnostics, presenceListEventsCalls};
    }catch(error){
      return {error, reads:cloud.reads, diagnostics, presenceListEventsCalls};
    }
  }

  const editorWithoutOptionalRights = {
    role:'ENTRAINEUR', permissionLevel:'EDITEUR', status:'ACTIVE',
    authorizedTeamIds:[teamA, teamB], allowedModules:['stats','teamProfile'],
    modulePermissions:{stats:{read:true,write:true}, teamProfile:{read:true,write:true}}
  };
  const withoutRights = await load(editorWithoutOptionalRights);
  const forbiddenWithoutRights = ['sessions','attendance','technicalTests','physicalTests','injuries','injuryUpdates','medicalAppointments','rehabRoutines','medicalFollowUps','workloads','convocations','individualReports'];
  assert.equal(withoutRights.reads.some(read => forbiddenWithoutRights.includes(read.collection)), false, 'Stats + teamProfile ne doit déclencher aucune lecture de séance, test, médical, workload ou collection optionnelle.');
  assert(withoutRights.reads.some(read => read.collection === 'matches'), 'Stats doit conserver la lecture des matchs.');

  const profileWithModules = modules => ({
    role:'ENTRAINEUR', permissionLevel:'EDITEUR', status:'ACTIVE', authorizedTeamIds:[teamA],
    allowedModules:['teamProfile', ...modules], modulePermissions:{teamProfile:{read:true,write:true}}
  });
  const sensitiveCollections = ['technicalTests','physicalTests','injuries'];
  async function assertSensitiveReads(modules, expected, label){
    const result = await load(profileWithModules(modules));
    assert.equal(result.error, undefined, `${label} ne doit pas échouer.`);
    sensitiveCollections.forEach(name => {
      assert.equal(
        result.reads.some(read => read.collection === name),
        expected.includes(name),
        `${label}: lecture ${name} inattendue.`
      );
    });
    return result;
  }
  await assertSensitiveReads([], [], 'teamProfile seul');
  await assertSensitiveReads(['tests'], ['technicalTests','physicalTests'], 'teamProfile + tests');
  await assertSensitiveReads(['tests-athletiques'], ['physicalTests'], 'teamProfile + tests-athletiques');
  await assertSensitiveReads(['medical'], ['injuries'], 'teamProfile + medical');
  await assertSensitiveReads(['playerProfile'], sensitiveCollections, 'teamProfile + playerProfile');
  await assertSensitiveReads(['tests','tests-athletiques','medical','playerProfile'], sensitiveCollections, 'toutes les permissions');
  const scopeWithoutModule = await load({
    ...profileWithModules([]),
    moduleScopes:{tests:{allPlayers:true}, 'tests-athletiques':{allPlayers:true}, medical:{allPlayers:true}}
  });
  assert.equal(scopeWithoutModule.reads.some(read => sensitiveCollections.includes(read.collection)), false, 'moduleScopes ne doit jamais accorder un module absent.');

  const homeWithoutRights = await load(editorWithoutOptionalRights, teamA, [], {homeDashboard:true});
  assert.equal(homeWithoutRights.reads.some(read => forbiddenWithoutRights.includes(read.collection)), false, 'L’accueil Stats + teamProfile doit rester réduit aux cartes autorisées.');
  assert.equal(homeWithoutRights.reads.some(read => read.collection === 'players'), false, 'L’accueil ne doit pas relire le roster inutilement.');
  assert.deepEqual(Array.from(homeWithoutRights.payload.collections.matchEvents, row => row.eventId), ['event-latest-a'], 'L’accueil doit conserver uniquement les événements du dernier match affiché.');
  const homeMatchEventReads = homeWithoutRights.reads.filter(read => read.collection === 'matchEvents');
  assert.equal(homeMatchEventReads.length, 2, 'L’accueil doit remplacer le double chargement par les deux variantes teamId/teamIds du dernier match.');
  assert(homeMatchEventReads.every(read => read.clauses.some(clause => clause.field === 'matchId' && clause.value === 'match-latest-a')), 'Chaque lecture accueil doit cibler le dernier match affiché.');
  assert(homeMatchEventReads.some(read => read.clauses.some(clause => clause.field === 'teamId')), 'La compatibilité teamId doit être conservée.');
  assert(homeMatchEventReads.some(read => read.clauses.some(clause => clause.field === 'teamIds')), 'La compatibilité teamIds doit être conservée.');

  const medicalProfile = {...editorWithoutOptionalRights, allowedModules:['teamProfile','stats','medical']};
  const homeMedical = await load(medicalProfile, teamA, [], {homeDashboard:true});
  assert.equal(homeMedical.reads.some(read => ['injuryUpdates','rehabRoutines'].includes(read.collection)), false, 'L’accueil ne doit charger ni injuryUpdates ni rehabRoutines.');
  assert.deepEqual(Array.from(homeMedical.payload.collections.injuries, row => row.id), ['injury-a']);
  assert.deepEqual(Array.from(homeMedical.payload.collections.medicalAppointments, row => row.id), ['appointment-a']);
  assert.deepEqual(Array.from(homeMedical.payload.collections.medicalFollowUps, row => row.id), ['follow-up-a']);

  const fullMedical = await load(medicalProfile, teamA);
  assert.deepEqual(Array.from(fullMedical.payload.collections.matchEvents, row => row.eventId).sort(), ['event-latest-a','event-old-a'], 'La fiche équipe complète doit conserver tous les événements de l’équipe.');
  assert.deepEqual(Array.from(fullMedical.payload.collections.injuryUpdates, row => row.id), ['injury-update-a']);
  assert.deepEqual(Array.from(fullMedical.payload.collections.rehabRoutines, row => row.id), ['rehab-a']);
  assert.deepEqual(Array.from(fullMedical.payload.collections.medicalAppointments, row => row.id), ['appointment-a']);
  assert.deepEqual(Array.from(fullMedical.payload.collections.medicalFollowUps, row => row.id), ['follow-up-a']);

  const presenceRights = await load({...editorWithoutOptionalRights, allowedModules:['teamProfile','presences']});
  const presenceSessionReads = presenceRights.reads.filter(read => read.collection === 'sessions');
  assert.equal(presenceSessionReads.length, 2, 'Présences doit utiliser uniquement les deux familles de requêtes discriminées.');
  assert(presenceSessionReads.every(read => read.constraints?.some(value => value.includes('teamId/teamIds'))), 'Chaque requête séance doit rester limitée au périmètre équipe.');
  assert.equal(presenceRights.payload.collections.sessions.some(row => row.id === 'methodology-a' || row.id === 'presence-foreign'), false, 'Présences ne doit exposer ni séance méthodologie ni séance étrangère.');
  assert.deepEqual(Array.from(presenceRights.payload.collections.sessions, row => row.id).sort(), ['presence-legacy-a','presence-modern-a']);

  const homePresenceRights = await load({...editorWithoutOptionalRights, allowedModules:['teamProfile','presences']}, teamA, [], {homeDashboard:true});
  assert.equal(homePresenceRights.presenceListEventsCalls, 0, 'L’accueil ne doit jamais déclencher le chargement global des présences.');
  assert(homePresenceRights.reads.filter(read => read.collection === 'sessions').length >= 4, 'L’accueil doit lire les candidats datés pour les formats modernes et historiques.');
  assert(homePresenceRights.reads.filter(read => read.collection === 'sessions').every(read =>
    read.clauses.some(clause => clause.type === 'orderBy' && clause.field === 'date')
    && read.clauses.some(clause => clause.type === 'limit')
    && read.clauses.some(clause => clause.field === 'teamId' || clause.field === 'teamIds')
  ), 'Chaque lecture séance de l’accueil doit être datée, ordonnée, bornée et limitée à l’équipe.');
  assert.equal(homePresenceRights.reads.filter(read => read.collection === 'attendance').length, 2, 'L’accueil doit lire les présences uniquement par teamId/teamIds.');
  assert(homePresenceRights.reads.filter(read => read.collection === 'attendance').every(read =>
    read.clauses.some(clause => clause.field === 'sessionId' && clause.value === 'presence-modern-a')
    && read.clauses.some(clause => clause.field === 'teamId' || clause.field === 'teamIds')
  ), 'Les présences de l’accueil doivent cibler uniquement la dernière séance effectivement sélectionnée.');
  assert.deepEqual(Array.from(homePresenceRights.payload.collections.sessions, row => row.id), ['presence-modern-a'], 'Une séance du jour doit être à la fois la dernière et la prochaine, sans charger la suivante.');
  assert.deepEqual(Array.from(homePresenceRights.payload.collections.attendance, row => row.id), ['attendance-a']);

  const testsRights = await load({...editorWithoutOptionalRights, allowedModules:['teamProfile','tests']});
  assert.equal(testsRights.reads.filter(read => ['technicalTests','physicalTests'].includes(read.collection)).length, 4, 'Tests doit lire uniquement les tests techniques et physiques par teamId/teamIds.');
  assert.equal(testsRights.reads.some(read => ['sessions','attendance','injuries','workloads'].includes(read.collection)), false);

  const medicalRights = await load({...editorWithoutOptionalRights, allowedModules:['teamProfile','medical']});
  assert(medicalRights.reads.some(read => read.collection === 'injuries'), 'Medical doit conserver ses lectures autorisées.');
  assert.equal(medicalRights.reads.some(read => ['sessions','attendance','technicalTests','physicalTests','workloads'].includes(read.collection)), false);

  const modulePermissionOnly = await load({
    ...editorWithoutOptionalRights,
    modulePermissions:{...editorWithoutOptionalRights.modulePermissions, individualReports:{read:true}}
  });
  assert.equal(modulePermissionOnly.reads.some(read => read.collection === 'individualReports'), false, 'modulePermissions.individualReports ne doit pas accorder seul la lecture.');

  const playerProfilePermissionOnly = await load({
    ...editorWithoutOptionalRights,
    modulePermissions:{...editorWithoutOptionalRights.modulePermissions, playerProfile:{read:true}}
  });
  assert.equal(playerProfilePermissionOnly.reads.some(read => ['convocations','individualReports'].includes(read.collection)), false, 'modulePermissions.playerProfile ne doit déclencher aucune lecture alternative sans allowedModules.');

  const emptyAllowedModules = await load({
    ...editorWithoutOptionalRights,
    allowedModules:[],
    modulePermissions:{...editorWithoutOptionalRights.modulePermissions, playerProfile:{read:true}, convocations:{read:true}, individualReports:{read:true}}
  });
  assert.equal(emptyAllowedModules.reads.some(read => ['convocations','individualReports'].includes(read.collection)), false, 'allowedModules vide doit fermer toutes les lectures optionnelles.');

  const missingAllowedModules = {...editorWithoutOptionalRights};
  delete missingAllowedModules.allowedModules;
  missingAllowedModules.modulePermissions = {...missingAllowedModules.modulePermissions, playerProfile:{read:true}};
  const missingAllowedModulesResult = await load(missingAllowedModules);
  assert.equal(missingAllowedModulesResult.reads.some(read => ['convocations','individualReports'].includes(read.collection)), false, 'allowedModules absent ne doit inférer aucun droit optionnel.');

  const individualReportsRights = await load({
    ...editorWithoutOptionalRights,
    allowedModules:['stats','teamProfile','individualReports']
  });
  assert.equal(individualReportsRights.reads.filter(read => read.collection === 'individualReports').length, 2, 'allowedModules.individualReports doit autoriser les requêtes teamId/teamIds.');
  assert.equal(individualReportsRights.reads.some(read => read.collection === 'convocations'), false, 'Le droit individualReports ne doit pas autoriser convocations.');

  const convocationsRights = await load({
    ...editorWithoutOptionalRights,
    allowedModules:['stats','teamProfile','convocations']
  });
  assert.equal(convocationsRights.reads.filter(read => read.collection === 'convocations').length, 2, 'allowedModules.convocations doit autoriser les requêtes teamId/teamIds.');
  assert.equal(convocationsRights.reads.some(read => read.collection === 'individualReports'), false, 'Le droit convocations ne doit pas autoriser individualReports.');

  const assistant = {
    role:'ENTRAINEUR_ADJOINT', permissionLevel:'LECTEUR', status:'ACTIVE', authorizedTeamIds:[teamA],
    allowedModules:['teamProfile'], modulePermissions:{teamProfile:{read:true}}
  };
  const assistantResult = await load(assistant);
  assert.equal(assistantResult.reads.some(read => ['convocations','individualReports'].includes(read.collection)), false, 'Un adjoint limité à une équipe ne doit pas charger les collections optionnelles sans droit.');
  assert.equal(assistantResult.reads.some(read => Array.isArray(read.value) && read.value.includes(foreignTeam)), false, 'Un adjoint ne doit lancer aucune requête hors périmètre.');

  const playerProfileRights = {
    ...editorWithoutOptionalRights,
    allowedModules:['stats','teamProfile','playerProfile'],
    modulePermissions:{...editorWithoutOptionalRights.modulePermissions}
  };
  const scopedToA = await load({...playerProfileRights, authorizedTeamIds:[teamA]}, teamA);
  assert.deepEqual(Array.from(scopedToA.payload.collections.convocations, row => row.id), ['convocation-a']);
  assert.deepEqual(Array.from(scopedToA.payload.collections.individualReports, row => row.id), ['report-a']);
  scopedToA.reads.filter(read => ['convocations','individualReports'].includes(read.collection)).forEach(read => {
    assert.deepEqual(Array.from(read.value), [teamA], 'Une équipe autorisée doit produire uniquement des requêtes limitées à cette équipe.');
  });

  const scopedToB = await load(playerProfileRights, teamB);
  assert.deepEqual(Array.from(scopedToB.payload.collections.convocations, row => row.id), ['convocation-b']);
  assert.deepEqual(Array.from(scopedToB.payload.collections.individualReports, row => row.id), ['report-b']);
  scopedToB.reads.filter(read => ['convocations','individualReports'].includes(read.collection)).forEach(read => {
    assert.deepEqual(Array.from(read.value), [teamB], 'Chaque lecture optionnelle doit rester limitée à l’équipe demandée.');
  });

  const outsideScope = await load(assistant, teamB);
  assert.match(outsideScope.error?.message || '', /Accès non autorisé à cette équipe/);
  assert.equal(outsideScope.reads.length, 0, 'Un utilisateur hors périmètre doit être refusé avant toute lecture Firestore.');

  const admin = await load({role:'ADMIN', permissionLevel:'ADMIN', status:'ACTIVE', authorizedTeamIds:[], allowedModules:[]}, teamA);
  assert.equal(admin.reads.filter(read => read.collection === 'convocations').length, 2, 'ADMIN doit conserver la lecture de convocations.');
  assert.equal(admin.reads.filter(read => read.collection === 'individualReports').length, 2, 'ADMIN doit conserver la lecture de individualReports.');
  const adminHome = await load({role:'ADMIN', permissionLevel:'ADMIN', status:'ACTIVE', authorizedTeamIds:[], allowedModules:[]}, teamA, [], {homeDashboard:true});
  assert.equal(adminHome.reads.some(read => ['workloads','convocations','individualReports'].includes(read.collection)), false, 'Même ADMIN, l’accueil ne doit pas charger les collections absentes de ses cartes.');

  const authorizedDenial = await load(playerProfileRights, teamA, ['individualReports']);
  assert.equal(authorizedDenial.error?.code, 'firestore/permission-denied', 'Un refus Firestore inattendu sur une lecture autorisée doit rester une erreur.');
  assert.equal(authorizedDenial.error?.coachPulseDiagnostic?.collection, 'individualReports', 'Le refus inattendu doit conserver le diagnostic de collection.');
  assert.equal(authorizedDenial.error?.coachPulseDiagnostic?.task, 'team-profile:individualReports', 'Le refus inattendu doit conserver le diagnostic de tâche.');
  assert.deepEqual(Array.from(authorizedDenial.error?.coachPulseDiagnostic?.teamIds || []), [teamA], 'Le diagnostic doit conserver le périmètre équipe.');

  const matchDiagnostic = playerProfilePermissionOnly.diagnostics.find(row => row.name === 'matches');
  assert.equal(matchDiagnostic?.module, 'teamProfile', 'Une lecture Matchs issue de la fiche équipe doit rester attribuée à teamProfile.');
  assert.equal(matchDiagnostic?.task, 'team-profile:matches');
}

async function testPlayerProfileRuntimeUsesCanonicalGetAndTeamScope(){
  const teamId = 'team-u11-a';
  const foreignTeamId = 'team-u13-a';
  const player = {id:'player-home', playerId:'player-home', teamId, teamIds:[teamId], rosterTeamIds:[teamId]};
  const documents = {
    players:[{id:'player-home', data:player}],
    matches:[
      {id:'match-home', data:{matchId:'match-home', teamId, teamIds:[teamId], playerIds:['player-home'], players:{HOME:{playerId:'player-home', seconds:900, positionSeconds:{GB:900}}}}},
      {id:'match-oversized-index', data:{matchId:'match-oversized-index', teamId, teamIds:[teamId], playerIds:['player-home'], players:{OTHER:{playerId:'player-other', seconds:900}}}},
      {id:'match-called-only', data:{matchId:'match-called-only', teamId, teamIds:[teamId], playerIds:['player-home'], players:{HOME:{playerId:'player-home', seconds:0}}}},
      {id:'match-away', data:{matchId:'match-away', teamId:foreignTeamId, teamIds:[foreignTeamId], playerIds:['player-away']}}
    ],
    matchEvents:[
      {id:'event-home', data:{eventId:'event-home', matchId:'match-home', playerId:'player-home', teamId, teamIds:[teamId]}},
      {id:'event-away', data:{eventId:'event-away', matchId:'match-away', playerId:'player-away', teamId:foreignTeamId, teamIds:[foreignTeamId]}}
    ],
    sessions:[{id:'session-home', data:{sessionId:'session-home', teamId, teamIds:[teamId]}}],
    attendance:[
      {id:'attendance-home', data:{attendanceId:'attendance-home', sessionId:'session-home', playerId:'player-home', teamId, teamIds:[teamId]}},
      {id:'attendance-other-player', data:{attendanceId:'attendance-other-player', sessionId:'session-home', playerId:'player-other', teamId, teamIds:[teamId]}}
    ]
  };
  const cloud = runtimeFirestore(documents, ['injuries']);
  const quietConsole = {...console, error() {}, info() {}};
  const context = vm.createContext({
    console:quietConsole, Date, Map, Set, JSON,
    db:{}, currentUser:{uid:'coach'}, firebaseFns:cloud.firebaseFns,
    measureAsync:(_name, read) => read(), canViewModule:() => true, hasGlobalDataAccess:() => false,
    appDataCache:{playerProfiles:new Map()}, DATA_CACHE_TTL_MS:0, recordPerfEvent() {}, cloneData:value => structuredClone(value),
    currentSeason:() => '2026-2027', listPlayers:async () => [player],
    technicalPlayerFootHints:async () => ({}), readTechnicalPlayerFootHints:() => ({}),
    rowsMatchingProfileAliases:(rows, aliases) => rows.filter(row => aliases.includes(row.playerId || row.id)),
    filterAuthorizedPlayers:rows => rows.filter(row => row.teamId === teamId), normalizePlayer:value => value,
    canAccessPlayerRecord:row => row.teamId === teamId, enrichPlayersWithTechnicalFootHints:rows => rows,
    reportFirestoreReadError:(error, diagnostic) => firestoreQueries.firestoreDiagnostic(error, diagnostic),
    presenceListEvents:async () => [], presenceLoadSettings:async () => ({}), profilePresenceDeletionMarkers:() => new Set(),
    isDeletedProfilePresenceEvent:() => false, profilePresenceEventMatchesPlayer:() => false,
    presenceEventsService:() => ({collectionsFromEvents:() => ({sessions:[],attendance:[]})}),
    profilePresenceSessionId:row => row.sessionId || row.id, seedTechnicalTestsForProfile:async () => [],
    canUseAthletic:() => false, localTechnicalTestsForProfile:() => [], athleticListData:async () => [],
    stableFirestoreId:(...parts) => parts.join('-'), canAccessRecord:row => row.teamId === teamId,
    rowTeamIds:row => [...new Set([row.teamId, ...(row.teamIds || []), ...(row.rosterTeamIds || [])].filter(Boolean))],
    canAccessTeamId:id => id === teamId, firestoreQueryService:() => firestoreQueries,
    matchPlayerHasParticipation:row => Number(row.seconds || 0) > 0 || Object.values(row.positionSeconds || {}).some(value => Number(value) > 0),
    isElapsedProfilePresenceRow:() => true
  });
  vm.runInContext(sourceFunction(fs.readFileSync('app.js','utf8'), 'playerProfileLoadData'), context);
  const payload = await context.playerProfileLoadData({playerId:'player-home', aliases:['HOME','old-player-home'], forceRefresh:true});
  assert.deepEqual(Array.from(payload.collections.players, row => row.playerId), ['player-home']);
  assert.deepEqual(Array.from(payload.collections.matches, row => row.matchId), ['match-home']);
  assert.deepEqual(Array.from(payload.collections.matchEvents, row => row.eventId), ['event-home']);
  assert.deepEqual(Array.from(payload.collections.sessions, row => row.sessionId), ['session-home']);
  assert.deepEqual(Array.from(payload.collections.attendance, row => row.playerId), ['player-home']);
  assert(payload.readErrors.some(error => error.collection === 'injuries' && error.critical === false));
  assert.deepEqual(cloud.reads.filter(read => read.collection === 'players' && read.operation === 'GET').map(read => read.id), ['player-home']);
  assert.equal(cloud.reads.some(read => read.collection === 'attendance' && read.field === 'playerId'), false, 'playerProfile non-admin ne doit pas lire attendance par playerId seul.');
  assert.equal(cloud.reads.some(read => read.collection === 'matchEvents' && read.field === 'matchId'), false, 'playerProfile non-admin ne doit pas lire matchEvents par matchId seul.');
  assert.equal(cloud.reads.some(read => read.global), false, 'playerProfile non-admin ne doit lancer aucune LIST globale.');
}

async function testHomeDashboardPresenceQueriesStayBounded(){
  const teamId = 'team-u13-a';
  const cloud = runtimeFirestore({
    sessions:[
      {id:'retired-today', data:{sessionId:'retired-today', teamId, teamIds:[teamId], date:'2026-11-10', source:'Présences', season:'2025-2026'}},
      {id:'next-valid', data:{sessionId:'next-valid', teamIds:[teamId], date:'2026-11-11', source:'Présences'}},
      {id:'last-valid', data:{sessionId:'last-valid', teamId, date:'2026-11-09', createdFromPresenceModule:true}},
      {id:'invalid-date', data:{sessionId:'invalid-date', teamId, date:'sans-date', createdFromPresenceModule:true}},
      {id:'foreign', data:{sessionId:'foreign', teamId:'team-u15-a', date:'2026-11-10', createdFromPresenceModule:true}}
    ],
    attendance:[
      {id:'last-attendance', data:{attendanceId:'last-attendance', sessionId:'last-valid', teamId, playerId:'player-a'}},
      {id:'other-attendance', data:{attendanceId:'other-attendance', sessionId:'other-session', teamId, playerId:'player-b'}}
    ]
  });
  const candidates = await firestoreQueries.readHomeDashboardSessionCandidates([teamId], {
    firebaseFns:cloud.firebaseFns, db:{}, today:'2026-11-10', pageSize:1,
    isEligible:row => row.season !== '2025-2026' && !Number.isNaN(Date.parse(row.date))
  });
  assert.deepEqual(candidates.map(row => row.id).sort(), ['last-valid','next-valid']);
  const sessionReads = cloud.reads.filter(read => read.collection === 'sessions');
  assert(sessionReads.some(read => read.clauses.some(clause => clause.type === 'startAfter')), 'Un candidat exclu doit déclencher la page bornée suivante.');
  assert(sessionReads.every(read => read.clauses.some(clause => clause.type === 'limit' && clause.value === 1)), 'Aucune page de candidats ne doit être non bornée.');
  assert(sessionReads.every(read => !read.global), 'L’accueil ne doit jamais retomber sur une lecture globale de sessions.');

  const attendance = await firestoreQueries.readAttendanceForSessionByTeams('last-valid', [teamId], {firebaseFns:cloud.firebaseFns, db:{}});
  assert.deepEqual(attendance.map(row => row.id), ['last-attendance']);
  const attendanceReads = cloud.reads.filter(read => read.collection === 'attendance');
  assert.equal(attendanceReads.length, 2, 'Les formats teamId et teamIds doivent être conservés pour la dernière séance.');
  assert(attendanceReads.every(read => read.clauses.some(clause => clause.field === 'sessionId' && clause.value === 'last-valid')));
}

testPlayerIdsAndSeasons();
testPlayerIdStaysStableOnEdit();
testTeamIdsStayShared();
testTeamIdNormalizationIsIdempotent();
testManualTeamEditOverridesDefaultCategoryTeam();
testEditedTeamIdsDoNotReAddRemovedEligibleTeam();
testPlayerFilteringAndDedupe();
testPermissions();
testPermissionUpdateDoesNotPromoteRole();
testAttendanceRosterUsesActiveTeamAssignmentAtSessionDate();
testPresenceUsesExplicitScopedRoster();
testPlayerMeasurementsAreIndependentAndHistorical();
testPermissionsRespectTeamHistoryAndModuleScope();
testModuleAllPlayersScopeStaysModuleSpecific();
testModuleRegistry();
testAthleticTestsStayLinkedToPlayerAndTeamIds();
testMedicalDataStayLinkedToPlayerAndTeamIds();
testProfileReadsStayCanonicalAndTeamScoped();
testGlobalExportsStayScoped();
testDataHubImportsStayScoped();
testFirestoreRulesProtectExistingAndIncomingScope();
testAccessRegressionSurfaceStaysComplete();
testMatchDataStayLinkedToPlayerAndTeamIds();
testPresenceEventsStayLinkedToPlayerAndTeamIds();
testPresenceD2CodeStaysScopedToU19();
testPlayerProfileAttendanceUsesExistingSessionsAsSource();
testPlayerProfileUsesCompleteMatchPlayerStats();
testHomeDashboardStaysScopedToAuthorizedTeams();
testPlayerDataAuditDetectsDuplicatesAndBrokenLinks();
testPlayerProfileRenderStartsEmptyAndUsesPlayerIds();
testCompletedCoachStatsMatchesFeedTeamProfile();
testPlayerArchiveUsesDirectStatusPatch();
testSyncLogsQueryKeepsOrderAndServerLimit();
testPresenceInteractionsStayNonBlocking();
testPerformanceCriticalPathStaysNonBlocking();
testTechnicalHistoryCompatibilityAndScoping();
testMatchCloudSyncIsOfflineFirstAndIdempotent();
testLoadingIndicatorCannotReplaceFirebaseDataApi();
testFirestorePermissionDiagnosticKeepsSafeOperationContext();
testFirestorePayloadBoundary();
testPresenceRuntimeSaveGuards();
testFirebasePreviewWorkflowReportsExactStage();
testProfileFirestoreDiagnosticsStayScoped();

Promise.resolve()
  .then(testTeamScopedFirestoreQueryContract)
  .then(testHomeDashboardPresenceQueriesStayBounded)
  .then(testTeamProfileRuntimeUsesOnlyTeamScopedQueries)
  .then(testTeamProfileOptionalReadsRespectEffectivePermissions)
  .then(testPlayerProfileRuntimeUsesCanonicalGetAndTeamScope)
  .then(testProfileReadIsolationContract)
  .then(testPresenceLoadingBoundaryReturnsSameRows)
  .then(testScopedPlayerReadFiltersInFirestore)
  .then(testHomeDashboardTeamReadStaysScoped)
  .then(testPresenceScopedRosterSurvivesColdReloadReconnect)
  .then(testMeasurementSaveWithoutSelectedInjuryPersistsAfterReload)
  .then(testPlayerProfileDataFallsBackToSelectedPlayerOnly)
  .then(() => {
    console.log('Core regression guards OK');
  });
