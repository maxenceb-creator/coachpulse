const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyBySsATDTx_wQ2zzMMOBhlmr2tY1SvKZ6U",
  authDomain: "coach-pulse-ee6b0.firebaseapp.com",
  projectId: "coach-pulse-ee6b0",
  storageBucket: "coach-pulse-ee6b0.firebasestorage.app",
  messagingSenderId: "147021875262",
  appId: "1:147021875262:web:dd0a52857a7b252295e96f"
};

const storage = window.CoachPulseStorage;
if(!storage) throw new Error('CoachPulseStorage doit être chargé avant app.js');
const firestorePayloadService = window.CoachPulseFirestorePayload;
if(!firestorePayloadService) throw new Error('CoachPulseFirestorePayload doit être chargé avant app.js');
const notifier = window.CoachPulseNotify;
const syncStateService = window.CoachPulseSyncState;
if(!syncStateService) throw new Error('CoachPulseSyncState doit être chargé avant app.js');
const legacyArchiveService = window.CoachPulseLegacyArchive;
if(!legacyArchiveService) throw new Error('CoachPulseLegacyArchive doit être chargé avant app.js');
function notifyUser(message, type='info', options={}){
  if(notifier?.show) return notifier.show(message, {...options, type});
  const method = type === 'error' ? 'error' : type === 'warn' ? 'warn' : 'info';
  console[method](message);
  return null;
}
function notifySuccess(message, options={}){ return notifyUser(message, 'success', options); }
function notifyWarning(message, options={}){ return notifyUser(message, 'warn', options); }
function notifyError(message, options={}){ return notifyUser(message, 'error', options); }
const moduleRegistryService = window.CoachPulseModuleRegistry;
if(!moduleRegistryService) throw new Error('CoachPulseModuleRegistry doit être chargé avant app.js');
const moduleRegistry = moduleRegistryService.moduleRegistry;
const getModule = moduleRegistryService.getModule;
const moduleToTool = moduleRegistryService.moduleToTool;
const buildTools = moduleRegistryService.buildTools;
let tools = buildTools();

let deferredPrompt = null;
let firebaseFns = null, fbApp = null, auth = null, db = null, currentUser = null, currentProfile = null, authReady = false, signingIn = false;
let staffProfileUnsub = null;
// Prévu pour évoluer avec Firebase Auth custom claims. Aujourd'hui, le rôle vient du document staff_members.
let currentUserRole = 'STAFF';
let syncTimer = null;
let realtimeUnsub = null;
let initialCloudHydrationPromise = Promise.resolve();
let resolveInitialCloudHydration = null;
let cloudWriteTimer = null;
let applyingCloud = false;
let lastCloudItemsHash = '';
let adminAccessChoiceCache = null;
let appRefreshInProgress = false;
let localChangeSnapshotTimer = null;
let presenceCacheGeneration = 0;
let activePresenceAccessContextKey = '';
const FIRESTORE_MANAGED_LOCAL_KEYS = new Set([
  'coachStatsV170',
  'presenceSeanceV3_6_Excel',
  'coachpulse:presenceEvents:v1',
  'coachpulse:presenceSettings:v1',
  'coachpulse:presenceEvents:deletedIds:v1',
  'coachpulse:presenceEvents:deletedKeys:v1',
  'coachpulse:centralPlayers',
  'coachpulse:athleticTests',
  'coachpulse:medicalData',
  'coachStatsV13Rows',
  'coachpulse:technicalPlayerFootHints'
]);
const CLOUD_SYNC_LOCAL_ONLY_KEYS = new Set([
  'coachpulse:pendingSync', 'coachpulse:lastCloudSync', 'coachpulse:lastAutoSave',
  'coachpulse:lastPlayersCloudRefresh', 'coachpulse:appShellVersion', 'coachpulse:appShellRefreshVersion',
  'coachpulse:debugPerf', 'coachpulse:technicalTestsPending',
  'coachpulse:technicalTestsPendingBackup'
]);
const DATA_CACHE_TTL_MS = 5 * 60 * 1000;
const CLOUD_PLAYERS_REFRESH_THROTTLE_MS = 30 * 1000;
const APP_SHELL_CACHE_PREFIX = 'coachpulse-';
const APP_SHELL_VERSION = '20261130-safe-legacy-archive-v4';
const APP_SHELL_VERSION_KEY = 'coachpulse:appShellVersion';
const APP_SHELL_REFRESH_KEY = 'coachpulse:appShellRefreshVersion';
const appDataCache = {
  athleticRows:{rows:null, loadedAt:0},
  technicalRows:{rows:null, loadedAt:0, key:'', status:'idle', source:'none', error:''},
  technicalFootHints:{rows:null, loadedAt:0, pending:null},
  presenceEvents:{rows:null, loadedAt:0, key:'', pending:null, months:new Map()},
  playerProfiles:new Map(),
  teamProfiles:new Map()
};
let technicalPlayerFootHintsCache = null;
let legacyManagedCloudItemsCleaned = false;
const HOME_TEAM_SELECTION_KEY = 'coachpulse:home:selectedTeamId';
let homeDashboardRequestId = 0;
let centralPlayersRefreshPending = null;
let lastCentralPlayersRefreshAt = 0;
let firebaseInitPromise = null;
let authFlowStartedAt = 0;
function cloneData(value){
  if(typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}
function firestoreSafeValue(value){
  return firestorePayloadService.sanitize(value);
}
function firestoreSafeData(data={}){
  return firestorePayloadService.prepare(data) || {};
}
function debugPerfEnabled(){
  return storage.get('coachpulse:debugPerf') === '1';
}
const perfState = {startedAt:performance.now(), firestoreRequests:0, firestoreDocuments:0, activeRequests:0, maxConcurrentRequests:0, listeners:0, events:[]};
function loadingIndicator(){ return window.CoachPulseLoading || null; }
function firebasePermissionDenied(error){
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();
  return code.includes('permission-denied') || message.includes('missing or insufficient permissions');
}
function firestoreCollectionName(reference){
  const direct = String(reference?.parent?.id || '').trim();
  if(direct) return direct;
  const segments = reference?._query?.path?.segments || reference?._path?.segments || [];
  const candidate = Array.isArray(segments) ? segments[segments.length - 1] : '';
  return String(candidate || '').trim();
}
function attachFirestoreDiagnostic(error, reference, operation){
  if(!firebasePermissionDenied(error) || !error || typeof error !== 'object') return error;
  const detail = {collection:firestoreCollectionName(reference) || 'unknown', operation};
  try{ Object.defineProperty(error, '__coachPulseFirestoreDiagnostic', {value:detail, configurable:true}); }
  catch(_error){ try{ error.__coachPulseFirestoreDiagnostic = detail; }catch(_ignored){} }
  return error;
}
function extendFirestoreDiagnostic(error, detail={}){
  if(!firebasePermissionDenied(error) || !error || typeof error !== 'object') return error;
  const current = error.__coachPulseFirestoreDiagnostic || {};
  const next = {...current, ...detail};
  try{ Object.defineProperty(error, '__coachPulseFirestoreDiagnostic', {value:next, configurable:true}); }
  catch(_error){ try{ error.__coachPulseFirestoreDiagnostic = next; }catch(_ignored){} }
  return error;
}
function installFirestorePermissionDiagnostics(){
  if(!firebaseFns || firebaseFns.__coachpulsePermissionDiagnostics) return;
  const promiseOperations = {getDoc:'get', getDocs:reference => reference?.type === 'collection' ? 'list' : 'query', addDoc:'write', setDoc:'write', updateDoc:'write', deleteDoc:'write'};
  Object.entries(promiseOperations).forEach(([method, operation]) => {
    const original = firebaseFns[method];
    if(typeof original !== 'function') return;
    firebaseFns[method] = function(reference){
      const operationType = typeof operation === 'function' ? operation(reference) : operation;
      try{ return Promise.resolve(original.apply(this, arguments)).catch(error => { throw attachFirestoreDiagnostic(error, reference, operationType); }); }
      catch(error){ throw attachFirestoreDiagnostic(error, reference, operationType); }
    };
  });
  const originalOnSnapshot = firebaseFns.onSnapshot;
  if(typeof originalOnSnapshot === 'function'){
    firebaseFns.onSnapshot = function(reference){
      const args = [...arguments];
      const observerIndex = args.findIndex((value, index) => index > 0 && value && typeof value === 'object' && typeof value.next === 'function');
      if(observerIndex >= 0){
        const observer = args[observerIndex];
        args[observerIndex] = {...observer, error:error => observer.error?.(attachFirestoreDiagnostic(error, reference, 'listener'))};
      }else{
        const callbackIndexes = args.map((value, index) => typeof value === 'function' ? index : -1).filter(index => index > 0);
        const errorIndex = callbackIndexes[1];
        if(errorIndex !== undefined){
          const onError = args[errorIndex];
          args[errorIndex] = error => onError(attachFirestoreDiagnostic(error, reference, 'listener'));
        }
      }
      return originalOnSnapshot.apply(this, args);
    };
  }
  firebaseFns.__coachpulsePermissionDiagnostics = true;
}
function loadingFailureContext(label, options={}, error){
  const firestore = error?.coachPulseDiagnostic || error?.__coachPulseFirestoreDiagnostic || {};
  const diagnostic = options.diagnostic || {};
  const teamId = String(typeof diagnostic.teamId === 'function' ? diagnostic.teamId() : (diagnostic.teamId || '')).trim();
  const teamIds = Array.isArray(firestore.teamIds) ? firestore.teamIds : (Array.isArray(diagnostic.teamIds) ? diagnostic.teamIds : []);
  return {diagnostic:{
    task:String(firestore.task || label || 'operation'), function:String(firestore.function || diagnostic.function || 'unknown'),
    collection:String(firestore.collection || diagnostic.collection || 'unknown'),
    operation:String(firestore.operation || diagnostic.operation || 'unknown'), module:String(diagnostic.module || 'app'),
    page:String(firestore.page || diagnostic.page || ''), critical:firestore.critical === true || diagnostic.critical === true,
    scope:String(diagnostic.scope || (teamId || teamIds.length ? 'team' : 'user')), ...(teamId ? {teamId} : {}),
    ...(teamIds.length ? {teamIds:teamIds.map(value => String(value))} : {}),
    ...(firestore.field ? {field:String(firestore.field)} : {}),
    ...(firestore.operator ? {operator:String(firestore.operator)} : {}),
    ...(Array.isArray(firestore.values) ? {values:firestore.values.map(value => String(value))} : {}),
    ...(firestore.playerId ? {playerId:String(firestore.playerId)} : {}),
    ...(firestore.matchId ? {matchId:String(firestore.matchId)} : {}),
    ...(firestore.query ? {query:String(firestore.query)} : {}),
    ...(Array.isArray(firestore.batchDocuments) ? {batchDocuments:firestore.batchDocuments} : {}),
    role:String(getCurrentUserRole?.() || 'unknown'), firebaseCode:String(error?.code || 'unknown'),
    firebaseMessage:String(error?.message || error || 'unknown')
  }};
}
function recordPerfEvent(type, detail={}){
  if(!debugPerfEnabled()) return;
  const event = {type, atMs:Math.round(performance.now() - perfState.startedAt), ...detail};
  perfState.events.push(event);
  if(perfState.events.length > 250) perfState.events.shift();
  console.info('[CoachPulse perf]', event);
}
function installFirebasePerfInstrumentation(){
  if(!debugPerfEnabled() || !firebaseFns || firebaseFns.__coachpulsePerfInstrumented) return;
  const originalGetDocs = firebaseFns.getDocs;
  const originalOnSnapshot = firebaseFns.onSnapshot;
  firebaseFns.getDocs = async function(){
    const startedAt = performance.now();
    perfState.firestoreRequests += 1;
    perfState.activeRequests += 1;
    perfState.maxConcurrentRequests = Math.max(perfState.maxConcurrentRequests, perfState.activeRequests);
    try{
      const snap = await originalGetDocs.apply(this, arguments);
      const documents = Number(snap?.size || 0);
      perfState.firestoreDocuments += documents;
      recordPerfEvent('firestore:getDocs', {durationMs:Math.round(performance.now() - startedAt), documents});
      return snap;
    }finally{
      perfState.activeRequests = Math.max(0, perfState.activeRequests - 1);
    }
  };
  firebaseFns.onSnapshot = function(){
    const unsubscribe = originalOnSnapshot.apply(this, arguments);
    perfState.listeners += 1;
    recordPerfEvent('firestore:listener-open', {listeners:perfState.listeners});
    let active = true;
    return () => {
      if(active){
        active = false;
        perfState.listeners = Math.max(0, perfState.listeners - 1);
        recordPerfEvent('firestore:listener-close', {listeners:perfState.listeners});
      }
      return unsubscribe();
    };
  };
  firebaseFns.__coachpulsePerfInstrumented = true;
  window.CoachPulsePerf = {state:perfState, snapshot:() => cloneData(perfState)};
}
function safeLoadingCall(method, args=[]){
  try{ return loadingIndicator()?.[method]?.(...args); }
  catch(error){ if(debugPerfEnabled()) console.warn(`[CoachPulse Loading] ${method} indisponible`, error); return null; }
}
async function trackLoadingTask(label, options, work){
  const operation = safeLoadingCall('start', [label, options]);
  try{
    const result = await work();
    try{ operation?.end?.(); }catch(error){ if(debugPerfEnabled()) console.warn('[CoachPulse Loading] fin indisponible', error); }
    return result;
  }catch(error){
    try{ operation?.fail?.(error, loadingFailureContext(label, options, error)); }catch(indicatorError){ if(debugPerfEnabled()) console.warn('[CoachPulse Loading] erreur indicateur indisponible', indicatorError); }
    throw error;
  }
}
async function measureAsync(label, work){
  if(!debugPerfEnabled()) return work();
  const start = performance.now();
  try{ return await work(); }
  finally{ console.info(`[CoachPulse perf] ${label}: ${Math.round(performance.now() - start)}ms`); }
}
function invalidateAppDataCaches(scope='all'){
  if(scope === 'all' || scope === 'players') playersService()?.invalidatePlayersCache?.();
  if(scope === 'all' || scope === 'teams') teamsService()?.invalidateTeamsCache?.();
  if(scope === 'all' || scope === 'athletic'){
    appDataCache.athleticRows.rows = null;
    appDataCache.athleticRows.loadedAt = 0;
  }
  if(scope === 'all' || scope === 'technical' || scope === 'tests'){
    appDataCache.technicalRows.rows = null;
    appDataCache.technicalRows.loadedAt = 0;
    appDataCache.technicalRows.key = '';
    appDataCache.technicalRows.status = 'idle';
    appDataCache.technicalRows.source = 'none';
    appDataCache.technicalRows.error = '';
    appDataCache.technicalFootHints.rows = null;
    appDataCache.technicalFootHints.loadedAt = 0;
    appDataCache.technicalFootHints.pending = null;
    technicalPlayerFootHintsCache = null;
  }
  if(scope === 'all' || scope === 'presence' || scope === 'presences'){
    presenceCacheGeneration += 1;
    appDataCache.presenceEvents.rows = null;
    appDataCache.presenceEvents.loadedAt = 0;
    appDataCache.presenceEvents.key = '';
    appDataCache.presenceEvents.pending = null;
    appDataCache.presenceEvents.months.clear();
  }
  if(scope === 'all' || scope === 'players' || scope === 'playerProfiles') appDataCache.playerProfiles.clear();
  if(scope === 'all' || scope === 'players' || scope === 'teams' || scope === 'teamProfiles') appDataCache.teamProfiles.clear();
}
const CLIENT_ID = (() => {
  let id = storage.get('coachpulse:clientId', '');
  if(!id){ id = 'cp-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36); storage.set('coachpulse:clientId', id, {recover:true}); }
  return id;
})();

const frame = $('#toolFrame');
const shell = $('#shell');
const homeView = $('#homeView');
const adminView = $('#adminView');
const drawer = $('#drawer');
const overlay = $('#overlay');
const installBtn = $('#installBtn');
const cloudPanel = $('#cloudPanel');
const syncDot = $('#syncDot');
const syncText = $('#syncText');
const lastSave = $('#lastSave');
const authGate = $('#authGate');
const topUser = $('#topUser');

function prepareInitialHomeRender(){
  if(!homeView || homeView.dataset.initialHomePrepared === '1') return;
  homeView.dataset.initialHomePrepared = '1';
  homeView.querySelectorAll('.dashboard-hero,.metric-grid,.dashboard-grid').forEach(el => el.remove());
  homeView.innerHTML = '';
}

prepareInitialHomeRender();

function closeDrawer(){ drawer.classList.remove('open'); overlay.classList.remove('show'); }
function openDrawer(){
  if(window.matchMedia('(max-width:1180px)').matches) shell.classList.remove('collapsed');
  drawer.classList.add('open');
  overlay.classList.add('show');
}
function requireAuth(){ return Boolean(authReady && currentUser); }
function getCurrentUserRole(){
  const service = permissionsService();
  if(service?.getRole) return service.getRole(currentProfile, currentUserRole);
  return (currentProfile?.role || currentUserRole || 'STAFF').toUpperCase();
}
function getCurrentPermissionLevel(){
  const service = permissionsService();
  if(service?.normalizePermission) return service.normalizePermission(null, currentProfile || {role:currentUserRole,status:'ACTIVE'});
  return currentProfile?.permissionLevel || 'LECTEUR';
}
function isAdmin(){
  const service = permissionsService();
  return service?.canManageCoreData ? service.canManageCoreData(currentProfile || {role:currentUserRole,status:'ACTIVE'}) : ['ADMIN','RESPONSABLE','RESPONSABLE_CATEGORIE'].includes(getCurrentUserRole());
}
function isSuperAdmin(){
  const service = permissionsService();
  return service?.canManageUsers ? service.canManageUsers(currentProfile || {role:currentUserRole,status:'ACTIVE'}) : getCurrentUserRole() === 'ADMIN';
}
function hasModulePermission(module, action='read'){
  const service = permissionsService();
  if(service?.canUseModule) return service.canUseModule(currentProfile || {role:currentUserRole,status:'ACTIVE'}, module, action);
  if(!module || module.active === false) return false;
  const roles = module.permissions?.[action] || module.permissions?.read || [];
  return roles.map(String).map(r => r.toUpperCase()).includes(getCurrentUserRole());
}
function canAccessTool(key){ return hasModulePermission(getModule(key), 'read'); }
function accessProfile(){
  return currentProfile || {uid:currentUser?.uid || '', email:currentUser?.email || '', role:currentUserRole, status:'ACTIVE'};
}
function canViewModule(moduleId){ return hasModulePermission(getModule(moduleId), 'read'); }
function canEditModule(moduleId){ return hasModulePermission(getModule(moduleId), 'write'); }
function canDeleteData(moduleId){
  const service = permissionsService();
  return service?.canDeleteData ? service.canDeleteData(accessProfile(), moduleId) : getCurrentUserRole() === 'ADMIN';
}
function canAccessTeamId(teamId){
  const service = permissionsService();
  return service?.canAccessTeam ? service.canAccessTeam(accessProfile(), teamId) : true;
}
function canAccessPlayerRecord(player){
  const service = permissionsService();
  return service?.canAccessPlayer ? service.canAccessPlayer(accessProfile(), player) : true;
}
function canAccessAllPlayersForModule(moduleId){
  const service = permissionsService();
  return service?.canAccessAllPlayersForModule ? service.canAccessAllPlayersForModule(accessProfile(), moduleId) : false;
}
function canAccessPlayerForModule(player, moduleId){
  const service = permissionsService();
  return service?.canAccessPlayerForModule ? service.canAccessPlayerForModule(accessProfile(), player, moduleId) : canAccessPlayerRecord(player);
}
function getAuthorizedTeamIds(){
  const service = permissionsService();
  return service?.getAuthorizedTeamIds ? service.getAuthorizedTeamIds(accessProfile()) : [];
}
function canAccessRecord(record){
  const service = permissionsService();
  return service?.canAccessRecord ? service.canAccessRecord(accessProfile(), record) : true;
}
function filterAuthorizedTeams(teams=[]){
  const service = permissionsService();
  return service?.filterAuthorizedTeams ? service.filterAuthorizedTeams(accessProfile(), teams) : teams;
}
function filterAuthorizedPlayers(players=[]){
  const service = permissionsService();
  return service?.filterAuthorizedPlayers ? service.filterAuthorizedPlayers(accessProfile(), players) : players;
}
function filterAuthorizedPlayersForModule(players=[], moduleId=''){
  const service = permissionsService();
  return service?.filterAuthorizedPlayersForModule ? service.filterAuthorizedPlayersForModule(accessProfile(), players, moduleId) : filterAuthorizedPlayers(players);
}
function filterAuthorizedRecords(records=[]){
  const service = permissionsService();
  return service?.filterAuthorizedRecords ? service.filterAuthorizedRecords(accessProfile(), records) : records;
}
function filterAuthorizedRecordsForModule(records=[], moduleId=''){
  const service = permissionsService();
  return service?.filterAuthorizedRecordsForModule ? service.filterAuthorizedRecordsForModule(accessProfile(), records, moduleId) : filterAuthorizedRecords(records);
}
function normalizeProfileAccessFields(profile={}){
  const teams = [...new Set([
    ...(profile.authorizedTeamIds || []),
    ...(profile.teamIds || []),
    ...(profile.allowedTeamIds || [])
  ].map(v => String(v || '').trim()).filter(Boolean))];
  profile.authorizedTeamIds = teams;
  profile.teamIds = teams;
  profile.allowedTeamIds = teams;
  return profile;
}
function normalizeLoadedStaffProfile(profile={}){
  const service = permissionsService();
  const normalized = normalizeProfileAccessFields({...profile});
  const legacyRole = normalized.legacyRole || normalized.role || currentUserRole;
  normalized.role = service?.normalizeRole ? service.normalizeRole(normalized.businessRole || normalized.role) : normalized.role;
  normalized.roleLabel = service?.roleLabel ? service.roleLabel(normalized.role) : normalized.role;
  normalized.permissionLevel = service?.normalizePermission ? service.normalizePermission(normalized.permissionLevel, {...normalized, legacyRole}) : (normalized.permissionLevel || 'LECTEUR');
  normalized.permissionLabel = service?.permissionLabel ? service.permissionLabel(normalized.permissionLevel) : normalized.permissionLevel;
  return normalized;
}
function accessContext(){
  const profile = accessProfile();
  const authorizedTeamIds = getAuthorizedTeamIds();
  const context = {
    type:'coachpulse-access-context',
    user:{uid:currentUser?.uid || '', email:currentUser?.email || ''},
    profile:{
      uid:profile.uid || currentUser?.uid || '',
      email:profile.email || currentUser?.email || '',
      name:profile.name || currentUser?.displayName || currentUser?.email || '',
      role:getCurrentUserRole(),
      roleLabel:profile.roleLabel || permissionsService()?.roleLabel?.(getCurrentUserRole()) || getCurrentUserRole(),
      permissionLevel:getCurrentPermissionLevel(),
      permissionLabel:permissionsService()?.permissionLabel?.(getCurrentPermissionLevel()) || getCurrentPermissionLevel(),
      status:profile.status || 'ACTIVE',
      authorizedTeamIds,
      teamIds:authorizedTeamIds,
      allowedTeamIds:authorizedTeamIds,
      allowedModules:profile.allowedModules || [],
      modulePermissions:profile.modulePermissions || {},
      moduleScopes:profile.moduleScopes || {}
    },
    modules:Object.fromEntries(moduleRegistry().map(module => [module.id, {read:hasModulePermission(module, 'read'), write:hasModulePermission(module, 'write'), delete:canDeleteData(module.id)}]))
  };
  context.presenceContextKey = window.CoachPulsePresenceAccessContext?.contextKey?.(context) || '';
  return context;
}
function syncPresenceAccessContext(context=accessContext()){
  const nextKey = context.presenceContextKey || window.CoachPulsePresenceAccessContext?.contextKey?.(context) || '';
  if(nextKey === activePresenceAccessContextKey) return false;
  activePresenceAccessContextKey = nextKey;
  invalidateAppDataCaches('presences');
  return true;
}
function notifyFramesAccessUpdated(){
  const context = accessContext();
  syncPresenceAccessContext(context);
  try{ frame?.contentWindow?.postMessage(context, '*'); }catch(_e){}
}
function guardAdminAction(label='Action réservée aux éditeurs autorisés'){
  if(isAdmin()) return true;
  notifyWarning(label);
  return false;
}
function hasGlobalDataAccess(){
  return isAdminLikeProfile(currentProfile || {});
}
function guardGlobalDataExportAction(label='Export global réservé aux administrateurs complets'){
  if(hasGlobalDataAccess()) return true;
  notifyWarning(label);
  return false;
}
function scopedPlayersForAccess(players=[]){
  return hasGlobalDataAccess() ? players : filterAuthorizedPlayers(players);
}
function scopedPlayersForModuleAccess(players=[], moduleId=''){
  return hasGlobalDataAccess() || canAccessAllPlayersForModule(moduleId)
    ? players
    : filterAuthorizedPlayersForModule(players, moduleId);
}
function scopedRecordsForModuleAccess(records=[], moduleId=''){
  return hasGlobalDataAccess() || canAccessAllPlayersForModule(moduleId)
    ? records
    : filterAuthorizedRecordsForModule(records, moduleId);
}
function scopedCentralExportPayload(payload={}){
  if(hasGlobalDataAccess()) return payload;
  const collections = payload.collections || {};
  const nextCollections = {};
  Object.entries(collections).forEach(([name, rows]) => {
    const list = Array.isArray(rows) ? rows : [];
    if(name === 'players') nextCollections[name] = filterAuthorizedPlayers(list);
    else if(name === 'teams') nextCollections[name] = filterAuthorizedTeams(list);
    else if(name === 'staff_members') nextCollections[name] = list.filter(row => row.uid === currentUser?.uid || row.staffId === currentUser?.uid || row.id === currentUser?.uid);
    else if(['settings','syncLogs','changeLogs'].includes(name)) nextCollections[name] = [];
    else nextCollections[name] = filterAuthorizedRecords(list);
  });
  return {...payload, collections:nextCollections, scopedExport:true, authorizedTeamIds:getAuthorizedTeamIds()};
}
function escapeHtml(v){
  return String(v ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
}
function playersService(){
  return window.CoachPulsePlayersService || null;
}
function firestoreQueryService(){
  return window.CoachPulseFirestoreQueryService || null;
}
function reportFirestoreReadError(error, diagnostic={}){
  const normalized = firestoreQueryService()?.reportFirestoreError?.(error, diagnostic)
    || {...diagnostic, firebaseCode:error?.code || 'unknown', firebaseMessage:error?.message || String(error), critical:diagnostic.critical === true};
  try{ error.coachPulseDiagnostic = normalized; }catch(_error){}
  return normalized;
}
function teamsService(){
  return window.CoachPulseTeamsService || null;
}
function presenceEventsService(){
  return window.CoachPulsePresenceEventsService || null;
}
function presenceTeamIdRefs(...sources){
  const refs = [];
  const collect = source => {
    if(source == null) return;
    if(Array.isArray(source)){
      source.forEach(collect);
      return;
    }
    if(typeof source !== 'object'){
      refs.push(source);
      return;
    }
    refs.push(
      source.teamId,
      source.team_id,
      source.team,
      source.equipe,
      source.name,
      source.category,
      source.categorie
    );
    collect(source.teamIds);
    collect(source.authorizedTeamIds);
    collect(source.teamSnapshot);
    collect(source.sessionSnapshot);
    collect(source.playerSnapshot);
  };
  sources.forEach(collect);
  const service = teamsService();
  const direct = refs.map(value => String(value || '').trim()).filter(Boolean);
  const aliases = direct.flatMap(value => {
    if(service?.canonicalTeamAliases) return service.canonicalTeamAliases(value);
    if(service?.canonicalTeamId) return [service.canonicalTeamId(value), value, value.toLowerCase()];
    return [value, value.toLowerCase()];
  });
  return [...new Set([...direct, ...aliases].map(value => String(value || '').trim()).filter(Boolean))];
}
function canAccessAnyPresenceTeam(...sources){
  return presenceTeamIdRefs(...sources).some(teamId => canAccessTeamId(teamId));
}
function profilePresenceParseDate(value){
  const raw = String(value || '').trim();
  if(!raw) return null;
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if(iso){
    const date = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const fr = raw.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/);
  if(fr){
    const date = new Date(Number(fr[3]), Number(fr[2]) - 1, Number(fr[1]));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}
function profilePresenceSessionId(row={}){
  return String(row.sessionId || row.session?.sessionId || row.sessionSnapshot?.sessionId || row.sessionSnapshot?.id || row.id || '').trim();
}
function profilePresenceEndDate(row={}){
  const snapshot = row.sessionSnapshot || row.session || {};
  const date = profilePresenceParseDate(row.date || snapshot.date || row.startDate || row.day || row.start);
  if(!date) return null;
  const time = String(row.endTime || row.end || snapshot.endTime || snapshot.end || row.startTime || row.start || snapshot.startTime || snapshot.start || '23:59').trim();
  const match = time.match(/^(\d{1,2}):(\d{2})/);
  if(match) date.setHours(Number(match[1]), Number(match[2]), 0, 0);
  else date.setHours(23, 59, 59, 999);
  return date;
}
function isElapsedProfilePresenceRow(row={}, sessionsById=new Map(), now=new Date()){
  const session = sessionsById.get(profilePresenceSessionId(row)) || {};
  const end = profilePresenceEndDate({...session, ...row, sessionSnapshot:row.sessionSnapshot || session.sessionSnapshot || session});
  return !end || end <= now;
}
function profilePresenceEventMatchesPlayer(event={}, player={}){
  const service = playersService();
  const eventDate = event.date || event.startDate || event.day || event.start || '';
  const eventTeamIds = presenceTeamIdRefs(event, event.teamSnapshot, event.sessionSnapshot);
  if(!eventDate || !eventTeamIds.length) return false;
  if(service?.playerAssignedToTeamAtDate){
    return eventTeamIds.some(teamId => service.playerAssignedToTeamAtDate(player, teamId, eventDate));
  }
  const seasonal = service?.playerForSeason ? service.playerForSeason(player, seasonFromDate(eventDate)) : playerForSeason(player, seasonFromDate(eventDate));
  const playerTeamIds = new Set(presenceTeamIdRefs(seasonal, player));
  return eventTeamIds.some(teamId => playerTeamIds.has(teamId));
}
function profilePresenceDeleteKey(event={}){
  const date = profilePresenceParseDate(event.iso || event.date || event.startDate || event.day || event.start);
  if(!date) return '';
  const dateKey = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  const teamIds = presenceTeamIdRefs(event, event.teamSnapshot, event.sessionSnapshot).sort().join(',');
  if(!teamIds) return '';
  const title = String(event.type || event.title || event.theme || event.label || event.text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return [dateKey, teamIds, title].join('|');
}
function profilePresenceDeletionMarkers(settings={}){
  const localSettings = parseStoredJson('coachpulse:presenceSettings:v1', {});
  const ids = new Set([
    ...(Array.isArray(settings.deletedEventIds) ? settings.deletedEventIds : []),
    ...(Array.isArray(localSettings.deletedEventIds) ? localSettings.deletedEventIds : []),
    ...parseStoredJson('coachpulse:presenceEvents:deletedIds:v1', [])
  ].map(value => String(value || '').trim()).filter(Boolean));
  const keys = new Set([
    ...(Array.isArray(settings.deletedEventKeys) ? settings.deletedEventKeys : []),
    ...(Array.isArray(localSettings.deletedEventKeys) ? localSettings.deletedEventKeys : []),
    ...parseStoredJson('coachpulse:presenceEvents:deletedKeys:v1', [])
  ].map(value => String(value || '').trim()).filter(Boolean));
  return {ids, keys};
}
function isDeletedProfilePresenceEvent(event={}, markers={ids:new Set(), keys:new Set()}){
  const id = String(event.id || event.sessionId || event.eventId || '').trim();
  const key = profilePresenceDeleteKey(event);
  return Boolean((id && markers.ids.has(id)) || (key && markers.keys.has(key)));
}
function permissionsService(){
  return window.CoachPulsePermissionsService || null;
}
function firestoreServiceContext(options={}){
  return {firebaseFns, db, user:currentUser, writeMatchEvent:matchEventMergeWithRevision, ...options};
}
function sortPlayersForApp(players){
  const service = playersService();
  if(service?.dedupePlayers) return service.dedupePlayers(players);
  const label = p => String(`${p.prenom || ''} ${p.nom || ''}`.trim() || p.displayName || '');
  return [...players].sort((a,b) => label(a).localeCompare(label(b), 'fr'));
}

function visibleModules(section){
  const service = permissionsService();
  const modules = moduleRegistry();
  if(service?.visibleModules) return service.visibleModules(modules, currentProfile || {role:currentUserRole,status:'ACTIVE'}, section);
  return modules.filter(module => module.active !== false && module.settings?.showInNav !== false && (!section || module.section === section) && hasModulePermission(module, 'read'));
}
function renderModuleShell(){
  tools = buildTools();
  const nav = document.querySelector('.nav');
  const moduleGrid = document.querySelector('.module-grid');
  if(nav){
    const staff = visibleModules('staff');
    const admin = visibleModules('admin');
    const navSection = (label, modules, adminClass='') => modules.length ? `<div class="nav-section ${adminClass}">${escapeHtml(label)}</div>${modules.map(module => `<button class="nav-link ${adminClass}" data-tool="${escapeHtml(module.id)}"><span>${escapeHtml(module.icon)}</span><span class="label">${escapeHtml(module.name)}</span></button>`).join('')}` : '';
    nav.innerHTML = navSection('Staff', staff) + navSection('Administration', admin, 'admin-only');
  }
  if(moduleGrid){
    const modules = moduleRegistry().filter(module => module.active !== false && module.settings?.showOnDashboard && hasModulePermission(module, 'read'));
    moduleGrid.innerHTML = modules.map(module => `<article class="quick-card ${module.section === 'admin' ? 'admin-only' : ''}" data-tool="${escapeHtml(module.id)}"><div><span class="emoji">${escapeHtml(module.icon)}</span><h2>${escapeHtml(module.name)}</h2><p>${escapeHtml(module.settings?.description || '')}</p></div><strong>${module.section === 'admin' ? 'Admin' : 'Ouvrir'}</strong></article>`).join('');
  }
  const alertList = document.querySelector('.alert-list');
  if(alertList){
    const previous = document.getElementById('moduleRoadmap');
    if(previous) previous.remove();
    const futureModules = moduleRegistry().filter(module => module.active === false).slice(0,6);
    if(futureModules.length){
      const box = document.createElement('div');
      box.id = 'moduleRoadmap';
      box.className = 'module-roadmap admin-only hidden';
      box.innerHTML = `<b>Modules prêts à connecter</b><div>${futureModules.map(module => `<span title="${escapeHtml(module.collection)}">${escapeHtml(module.icon)} ${escapeHtml(module.name)}</span>`).join('')}</div>`;
      alertList.appendChild(box);
    }
  }
  document.querySelectorAll('[data-tool]').forEach(el => {
    if(el.__coachpulseToolBound) return;
    el.__coachpulseToolBound = true;
    el.addEventListener('click', () => routeTo(el.dataset.tool));
  });
}

function ensureHomeTeamDashboardStyles(){
  if(document.getElementById('homeTeamDashboardStyles')) return;
  const style = document.createElement('style');
  style.id = 'homeTeamDashboardStyles';
  style.textContent = `
    .home-team-dashboard{margin-top:0;background:linear-gradient(135deg,#fff,#f7fbf9);border:1px solid var(--line);border-radius:28px;padding:18px;box-shadow:0 18px 44px rgba(6,23,13,.10)}
    .home-team-head{display:grid;grid-template-columns:minmax(0,1fr) minmax(220px,320px);align-items:end;gap:14px;margin-bottom:14px}
    .home-team-head h2{margin:4px 0;color:#06351f;font-size:clamp(34px,5vw,58px);line-height:.95}
    .home-team-head p{margin:0;color:var(--muted);font-weight:820;font-size:clamp(15px,1.5vw,18px)}
    .home-team-eyebrow{display:inline-flex;border:1px solid rgba(29,153,91,.18);background:#eefaf3;color:#006936;border-radius:999px;padding:5px 10px;font-size:11px;font-weight:1000;text-transform:uppercase;letter-spacing:.08em}
    .home-team-select{display:grid;gap:6px;color:var(--muted);font-size:11px;font-weight:1000;text-transform:uppercase;letter-spacing:.08em}
    .home-team-select select{width:100%;min-height:46px;border:1px solid var(--line);border-radius:16px;background:#fff;color:#06351f;padding:10px 12px;font:inherit;font-size:16px;font-weight:1000;text-transform:none;letter-spacing:0}
    .home-team-layout{display:grid;grid-template-columns:minmax(320px,1.08fr) minmax(320px,.92fr);gap:14px;align-items:stretch}
    .home-team-feature{position:relative;overflow:hidden;border:1px solid rgba(205,183,137,.55);border-radius:24px;background:radial-gradient(circle at 86% 8%,rgba(40,183,109,.45),transparent 32%),linear-gradient(135deg,#06351f,#008243);color:#fff;padding:22px;min-height:302px;display:flex;flex-direction:column;justify-content:space-between;box-shadow:0 18px 36px rgba(6,23,13,.16)}
    .home-team-feature::after{content:'';position:absolute;inset:auto -40px -70px auto;width:210px;height:210px;border-radius:999px;border:28px solid rgba(205,183,137,.12)}
    .home-team-feature h3,.home-team-feature p{position:relative;margin:0}
    .home-team-feature h3{font-size:clamp(22px,2.5vw,30px);line-height:1.05}
    .home-team-feature .value{position:relative;color:#fff;font-size:clamp(42px,6vw,72px);font-weight:1000;line-height:.92;margin:12px 0 6px}
    .home-team-feature .meta{position:relative;display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
    .home-team-pill{display:inline-flex;align-items:center;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.12);border-radius:999px;padding:7px 10px;color:#fff;font-size:14px;font-weight:950}
    .home-team-feature button{position:relative;align-self:flex-start;background:#fff;color:#06351f;border:1px solid rgba(205,183,137,.65);box-shadow:0 10px 24px rgba(6,23,13,.16);padding:11px 15px;min-height:44px}
    .home-team-side{display:grid;grid-template-columns:1fr;gap:12px}
    .home-team-card{border:1px solid var(--line);border-radius:22px;background:#fff;padding:15px;min-height:146px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;box-shadow:0 12px 26px rgba(6,23,13,.06)}
    .home-team-card h3{margin:0;color:#06351f;font-size:16px;line-height:1.1}
    .home-team-card .meta{display:grid;gap:4px;color:var(--muted);font-weight:790;font-size:13px;line-height:1.2}
    .home-team-card .value{color:#006936;font-size:clamp(24px,3vw,36px);font-weight:1000;line-height:1}
    .home-team-card button{align-self:flex-start;background:#f8fafc;border:1px solid var(--line);color:#06351f;padding:8px 11px;min-height:40px;font-size:13px}
    .home-team-card button:hover{border-color:rgba(29,153,91,.45)}
    .home-team-watch{margin-top:14px;border:1px solid rgba(205,183,137,.45);border-radius:22px;background:#fffaf0;padding:14px}
    .home-team-watch h3{margin:0 0 10px;color:#06351f;font-size:20px}
    .home-team-alerts{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
    .home-team-alert{border:1px solid rgba(205,183,137,.45);background:#fff;border-radius:16px;padding:12px;color:#06351f;font-weight:900}
    .home-team-alert span{display:block;color:var(--muted);font-size:13px;font-weight:760;margin-top:3px}
    .home-team-empty{border:1px dashed rgba(29,153,91,.24);background:#f8fafc;border-radius:18px;padding:20px;color:var(--muted);font-weight:850;text-align:center}
    .home-team-loading{min-height:160px;display:grid;place-items:center;color:var(--muted);font-weight:900}
    @media(max-width:1180px){
      .home-team-layout{grid-template-columns:1fr}
      .home-team-feature{min-height:240px}
    }
    @media(max-width:760px){
      .home-team-dashboard{padding:14px;border-radius:20px}
      .home-team-head{display:grid}
      .home-team-side,.home-team-alerts{grid-template-columns:1fr}
    }
  `;
  document.head.appendChild(style);
}

function hideLegacyHomeDashboard(){
  if(!homeView) return;
  homeView.querySelectorAll('.dashboard-hero,.metric-grid,.dashboard-grid').forEach(el => el.classList.add('hidden'));
}

function ensureHomeTeamDashboard(){
  if(!homeView) return null;
  ensureHomeTeamDashboardStyles();
  hideLegacyHomeDashboard();
  let section = document.getElementById('homeTeamDashboard');
  if(!section){
    section = document.createElement('section');
    section.id = 'homeTeamDashboard';
    section.className = 'home-team-dashboard';
  }
  if(section.parentElement !== homeView || homeView.firstElementChild !== section) homeView.prepend(section);
  return section;
}

function homeTeamId(team={}){
  return String(team.teamId || team.id || team.value || '').trim();
}

function homeTeamName(team={}){
  return team.name || team.nom || team.label || team.team || team.equipe || homeTeamId(team).replace(/^team-/, '').toUpperCase() || 'Equipe';
}

function homeDateValue(row={}){
  const raw = row.date || row.sessionDate || row.matchDate || row.testDate || row.createdAtIso || row.createdAt || '';
  if(!raw) return null;
  if(raw?.toDate) return raw.toDate();
  if(raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  const value = String(raw).trim();
  const time = String(row.startTime || row.heureDebut || row.time || '00:00').trim() || '00:00';
  const fr = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const iso = fr ? `${fr[3]}-${fr[2]}-${fr[1]}` : value;
  const withTime = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T${time.length === 5 ? `${time}:00` : time}` : iso;
  const date = new Date(withTime);
  return Number.isNaN(date.getTime()) ? null : date;
}

function homeFormatDate(value){
  const date = value instanceof Date ? value : homeDateValue({date:value});
  return date ? date.toLocaleDateString('fr-FR', {day:'2-digit', month:'2-digit', year:'numeric'}) : '-';
}

function homeFormatTime(row={}){
  return row.startTime || row.heureDebut || row.time || row.endTime || row.heureFin ? `${row.startTime || row.heureDebut || row.time || '-'}${row.endTime || row.heureFin ? `-${row.endTime || row.heureFin}` : ''}` : '-';
}

function homeReadableLabel(value='', fallback='-'){
  const raw = String(value || '').trim();
  if(!raw) return fallback;
  const normalized = raw.toLowerCase();
  const labels = {
    athletictest:'Tests athlétiques',
    physicaltest:'Tests athlétiques',
    technicaltest:'Tests techniques',
    entrainement:'Entraînement',
    entraînement:'Entraînement',
    match:'Match',
    tournoi:'Tournoi',
    futsal:'Futsal',
    test:'Test'
  };
  if(labels[normalized]) return labels[normalized];
  return raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^./, char => char.toUpperCase());
}

function homeEmptyCard(title, text, moduleId){
  return `<article class="home-team-card"><div><h3>${escapeHtml(title)}</h3><div class="meta"><span>${escapeHtml(text)}</span></div></div>${moduleId && canAccessTool(moduleId) ? `<button type="button" data-home-open="${escapeHtml(moduleId)}">Ouvrir</button>` : ''}</article>`;
}

function homeStatusCode(row={}){
  return String(row.status || row.code || row.attendanceStatus || '').trim().toUpperCase();
}

function homeAttendanceSummary(session={}, attendance=[]){
  const sessionId = session.sessionId || session.id;
  const rows = attendance
    .filter(row => row.sessionId === sessionId || row.eventId === sessionId)
    .filter(row => !['NC','NOT-CONVOKED','NON CONVOQUEE','NON CONVOQUÉE'].includes(homeStatusCode(row)));
  const total = rows.length;
  const present = rows.filter(row => ['P','PRESENT','PRESENTE','PRÉSENT','PRÉSENTE','R','RETARD','LATE'].includes(homeStatusCode(row))).length;
  const absent = rows.filter(row => ['A','ABSENT','ABSENTE','ANJ','AJ'].includes(homeStatusCode(row))).length;
  const minutes = rows.map(row => Number(row.minutes ?? row.durationMinutes ?? row.sessionMinutes)).filter(Number.isFinite);
  return {
    total,
    present,
    absent,
    rate: total ? Math.round((present / total) * 100) : null,
    averageMinutes: minutes.length ? Math.round(minutes.reduce((sum, value) => sum + value, 0) / minutes.length) : null
  };
}

function homeNumericValuesFromTest(row={}){
  const values = [];
  ['value','valeur','result','resultat','score','average','moyenne'].forEach(key => {
    const value = Number(row[key]);
    if(Number.isFinite(value)) values.push(value);
  });
  Object.values(row.tests || row.metrics || row.results || {}).forEach(item => {
    if(item && typeof item === 'object'){
      ['value','valeur','result','resultat','score'].forEach(key => {
        const value = Number(item[key]);
        if(Number.isFinite(value)) values.push(value);
      });
    } else {
      const value = Number(item);
      if(Number.isFinite(value)) values.push(value);
    }
  });
  return values;
}

function homeTestName(row={}, family='Test'){
  return row.testName || row.testLabel || row.metric || row.testType || row.type || row.category || family;
}

function homeLatestTest(technicalTests=[], physicalTests=[]){
  const rows = [
    ...technicalTests.map(row => ({...row, family:'Technique', moduleId:'tests'})),
    ...physicalTests.map(row => ({...row, family:'Athlétique', moduleId:'tests-athletiques'}))
  ].map(row => ({...row, dateObj:homeDateValue(row)})).filter(row => row.dateObj);
  if(!rows.length) return null;
  rows.sort((a,b) => b.dateObj - a.dateObj);
  const latest = rows[0];
  const latestName = homeTestName(latest, latest.family);
  const sameTestRows = rows.filter(row => homeTestName(row, row.family) === latestName && row.family === latest.family);
  const sameDayRows = sameTestRows.filter(row => homeFormatDate(row.dateObj) === homeFormatDate(latest.dateObj));
  const playerCount = new Set(sameDayRows.map(row => row.playerId).filter(Boolean)).size || sameDayRows.length;
  const latestValues = sameDayRows.flatMap(homeNumericValuesFromTest);
  const average = latestValues.length ? Math.round((latestValues.reduce((sum, value) => sum + value, 0) / latestValues.length) * 10) / 10 : null;
  const previous = sameTestRows.filter(row => row.dateObj < latest.dateObj);
  const previousValues = previous.length ? previous[0] && sameTestRows.filter(row => homeFormatDate(row.dateObj) === homeFormatDate(previous[0].dateObj)).flatMap(homeNumericValuesFromTest) : [];
  const previousAverage = previousValues.length ? previousValues.reduce((sum, value) => sum + value, 0) / previousValues.length : null;
  const progression = average !== null && previousAverage !== null ? Math.round((average - previousAverage) * 10) / 10 : null;
  return {row:latest, name:latestName, date:latest.dateObj, playerCount, average, progression, family:latest.family, moduleId:latest.moduleId};
}

function homeMatchScore(row={}){
  if(row.score) return String(row.score);
  const forGoals = Number(row.goalsFor ?? row.butsMarques ?? row.scoreFor ?? row.homeGoals ?? row.scoreHome);
  const againstGoals = Number(row.goalsAgainst ?? row.butsEncaisses ?? row.scoreAgainst ?? row.awayGoals ?? row.scoreAway);
  return Number.isFinite(forGoals) && Number.isFinite(againstGoals) ? `${forGoals}-${againstGoals}` : '-';
}

function homeMatchResult(row={}){
  const raw = String(row.result || row.resultat || '').trim();
  if(raw) return raw;
  const score = homeMatchScore(row).match(/(\d+)\D+(\d+)/);
  if(!score) return '-';
  const a = Number(score[1]);
  const b = Number(score[2]);
  if(a > b) return 'Victoire';
  if(a < b) return 'Défaite';
  return 'Nul';
}

function homeMatchStats(row={}, events=[]){
  const matchId = row.matchId || row.id;
  const rows = events.filter(event => event.matchId === matchId || event.gameId === matchId);
  const textOf = event => String(`${event.type || ''} ${event.action || ''} ${event.label || ''}`.toLowerCase());
  const shots = rows.filter(event => /tir|shot/.test(textOf(event))).length;
  const entries20 = rows.filter(event => /20/.test(textOf(event))).length;
  const xgValues = rows.map(event => Number(event.xg ?? event.xG)).filter(Number.isFinite);
  const xg = xgValues.length ? Math.round(xgValues.reduce((sum, value) => sum + value, 0) * 100) / 100 : null;
  return {events:rows.length, shots, entries20, xg};
}

function homeLatestMatch(matches=[], events=[]){
  const rows = matches.map(row => ({...row, dateObj:homeDateValue(row)})).filter(row => row.dateObj).sort((a,b) => b.dateObj - a.dateObj);
  if(!rows.length) return null;
  const match = rows[0];
  return {row:match, stats:homeMatchStats(match, events)};
}

function homeSessionItems(sessions=[]){
  return sessions.map(row => ({...row, dateObj:homeDateValue(row)})).filter(row => row.dateObj).sort((a,b) => a.dateObj - b.dateObj);
}

function homeAuthorizedMedicalSummary(collections={}){
  if(!canViewModule('medical') && !canViewModule('injuries')) return null;
  const injuries = (collections.injuries || []).filter(row => !['closed','termine','terminé','inactive'].includes(String(row.status || row.statut || '').toLowerCase()));
  const followUps = [...(collections.medicalFollowUps || []), ...(collections.medicalAppointments || [])];
  return {injuries:injuries.length, followUps:followUps.length};
}

async function homeAuthorizedTeams(){
  const knownIds = getAuthorizedTeamIds().filter(Boolean);
  let teams = [];
  try{ teams = await listTeams({includeArchived:false}); }
  catch(error){ console.warn('Accueil équipes: lecture équipes impossible', error); }
  const filtered = filterAuthorizedTeams(teams || []).filter(team => {
    const teamId = homeTeamId(team);
    if(!teamId || !canAccessTeamId(teamId)) return false;
    return team.archived !== true && String(team.status || team.statut || '').toLowerCase() !== 'archived';
  });
  const byId = new Map(filtered.map(team => [homeTeamId(team), team]));
  knownIds.forEach(teamId => {
    if(canAccessTeamId(teamId) && !byId.has(teamId)) byId.set(teamId, {teamId, name:teamId.replace(/^team-/, '').toUpperCase()});
  });
  return [...byId.values()];
}

function renderHomeTeamDashboardLoading(){
  if(!homeView) return;
  hideLegacyHomeDashboard();
  const section = document.getElementById('homeTeamDashboard');
  if(section) section.remove();
}

function renderHomeTeamDashboardEmpty(message){
  const section = ensureHomeTeamDashboard();
  if(section) section.innerHTML = `<div class="home-team-empty">${escapeHtml(message)}</div>`;
}

function renderHomeTeamDashboard(team, teams, data){
  const section = ensureHomeTeamDashboard();
  if(!section) return;
  const collections = data.collections || {};
  const teamId = homeTeamId(team);
  const sessions = homeSessionItems(collections.sessions || []);
  const today = new Date();
  today.setHours(0,0,0,0);
  const nextSession = sessions.find(row => row.dateObj >= today);
  const pastSessions = sessions.filter(row => row.dateObj < new Date(today.getTime() + 24 * 60 * 60 * 1000)).sort((a,b) => b.dateObj - a.dateObj);
  const lastSession = pastSessions[0] || null;
  const lastSummary = lastSession ? homeAttendanceSummary(lastSession, collections.attendance || []) : null;
  const latestTest = homeLatestTest(collections.technicalTests || [], collections.physicalTests || []);
  const latestMatch = homeLatestMatch(collections.matches || [], collections.matchEvents || []);
  const medical = homeAuthorizedMedicalSummary(collections);
  const selector = teams.length > 1
    ? `<label class="home-team-select">Equipe<select id="homeTeamSelect">${teams.map(item => `<option value="${escapeHtml(homeTeamId(item))}" ${homeTeamId(item) === teamId ? 'selected' : ''}>${escapeHtml(homeTeamName(item))}</option>`).join('')}</select></label>`
    : `<div class="home-team-select"><span>Equipe</span><select disabled><option>${escapeHtml(homeTeamName(team))}</option></select></div>`;
  const nextSessionCard = nextSession
    ? `<article class="home-team-feature"><div><span class="home-team-eyebrow">Aujourd'hui / prochain événement</span><h3>Prochaine séance</h3><div class="value">${homeFormatDate(nextSession.dateObj)}</div><div class="meta"><span class="home-team-pill">${escapeHtml(homeFormatTime(nextSession))}</span><span class="home-team-pill">${escapeHtml(homeReadableLabel(nextSession.type || nextSession.eventType, 'Séance'))}</span><span class="home-team-pill">${escapeHtml(nextSession.location || nextSession.lieu || 'Lieu à compléter')}</span></div></div>${canAccessTool('presences') ? '<button type="button" data-home-open="presences">Ouvrir la séance</button>' : ''}</article>`
    : `<article class="home-team-feature"><div><span class="home-team-eyebrow">Aujourd'hui / prochain événement</span><h3>Aucune séance planifiée</h3><div class="value">-</div><div class="meta"><span class="home-team-pill">Planning à compléter</span><span class="home-team-pill">${escapeHtml(homeTeamName(team))}</span></div></div>${canAccessTool('presences') ? '<button type="button" data-home-open="presences">Créer une séance</button>' : ''}</article>`;
  const sideCards = [
    lastSession
      ? `<article class="home-team-card"><div><h3>Dernière séance</h3><div class="value">${lastSummary?.rate ?? '-'}%</div><div class="meta"><span>${homeFormatDate(lastSession.dateObj)}</span><span>${lastSummary?.present ?? 0} présentes · ${lastSummary?.absent ?? 0} absentes</span><span>${lastSummary?.averageMinutes ? `${lastSummary.averageMinutes} min en moyenne` : 'Durée non disponible'}</span></div></div>${canAccessTool('presences') ? '<button type="button" data-home-open="presences">Détail</button>' : ''}</article>`
      : homeEmptyCard('Dernière séance', 'Aucune séance passée.', 'presences'),
    latestTest
      ? `<article class="home-team-card"><div><h3>Dernier test</h3><div class="value">${latestTest.average ?? '-'}</div><div class="meta"><span>${escapeHtml(homeReadableLabel(latestTest.name, latestTest.family))}</span><span>${homeFormatDate(latestTest.date)} · ${latestTest.playerCount} joueuse(s)</span><span>${latestTest.progression === null ? 'Évolution à compléter' : `${latestTest.progression > 0 ? '+' : ''}${latestTest.progression} vs précédent`}</span></div></div>${canAccessTool(latestTest.moduleId) ? `<button type="button" data-home-open="${escapeHtml(latestTest.moduleId)}">Ouvrir</button>` : ''}</article>`
      : homeEmptyCard('Dernier test', 'Aucun test disponible.', 'tests'),
    latestMatch
      ? `<article class="home-team-card"><div><h3>Dernier match</h3><div class="value">${escapeHtml(homeMatchScore(latestMatch.row))}</div><div class="meta"><span>${escapeHtml(homeMatchResult(latestMatch.row))} · ${homeFormatDate(latestMatch.row.dateObj)}</span><span>vs ${escapeHtml(latestMatch.row.opponent || latestMatch.row.adversaire || 'Adversaire non renseigné')}</span><span>${latestMatch.stats.shots ? `${latestMatch.stats.shots} tirs` : `${latestMatch.stats.events} action(s)`}${latestMatch.stats.xg !== null ? ` · xG ${latestMatch.stats.xg}` : ''}</span></div></div>${canAccessTool('stats') ? '<button type="button" data-home-open="stats">Détail</button>' : ''}</article>`
      : homeEmptyCard('Dernier match', 'Aucun match enregistré.', 'stats')
  ].join('');
  const alerts = [
    medical ? `<div class="home-team-alert">Suivi médical<span>${medical.injuries} blessure(s) active(s) · ${medical.followUps} suivi(s) en cours</span></div>` : '',
    lastSummary && lastSummary.absent ? `<div class="home-team-alert">Assiduité<span>${lastSummary.absent} absence(s) sur la dernière séance</span></div>` : '',
    latestMatch ? `<div class="home-team-alert">Matchs<span>Dernier résultat : ${escapeHtml(homeMatchResult(latestMatch.row))}</span></div>` : '<div class="home-team-alert">Matchs<span>Aucun match enregistré pour le moment</span></div>',
    latestTest ? `<div class="home-team-alert">Tests récents<span>${escapeHtml(homeReadableLabel(latestTest.name, latestTest.family))} réalisé le ${homeFormatDate(latestTest.date)}</span></div>` : '<div class="home-team-alert">Tests à compléter<span>Aucun test disponible pour cette équipe</span></div>'
  ].filter(Boolean).join('');
  section.innerHTML = `
    <div class="home-team-head">
      <div>
        <span class="home-team-eyebrow">Synthèse équipe</span>
        <h2>${escapeHtml(homeTeamName(team))}</h2>
        <p>Vue rapide de l’équipe selon vos accès.</p>
      </div>
      ${selector}
    </div>
    <div class="home-team-layout">
      ${nextSessionCard}
      <div class="home-team-side">${sideCards}</div>
    </div>
    <div class="home-team-watch">
      <h3>À surveiller</h3>
      <div class="home-team-alerts">${alerts || '<div class="home-team-alert">Aucune alerte prioritaire<span>Les données disponibles ne signalent rien à surveiller.</span></div>'}</div>
    </div>
  `;
  const select = document.getElementById('homeTeamSelect');
  if(select){
    select.addEventListener('change', () => {
      const value = select.value;
      if(!canAccessTeamId(value)) return renderHomeTeamDashboardEmpty('Accès non autorisé à cette équipe.');
      storage.set(HOME_TEAM_SELECTION_KEY, value, {recover:true});
      refreshHomeTeamDashboard({silent:false});
    });
  }
  section.querySelectorAll('[data-home-open]').forEach(button => {
    button.addEventListener('click', () => routeTo(button.dataset.homeOpen));
  });
}

async function refreshHomeTeamDashboard(options={}){
  if(!currentUser || !homeView || homeView.classList.contains('hidden')) return;
  const requestId = ++homeDashboardRequestId;
  if(!options.silent) renderHomeTeamDashboardLoading();
  try{
    const teams = await trackLoadingTask('dashboard:teams', {kind:'loading', diagnostic:{function:'homeAuthorizedTeams', module:'dashboard', scope:'authorized-teams'}}, () => homeAuthorizedTeams());
    if(requestId !== homeDashboardRequestId) return;
    if(!teams.length) return renderHomeTeamDashboardEmpty('Aucune équipe autorisée n’est associée à ce compte.');
    const savedTeamId = storage.get(HOME_TEAM_SELECTION_KEY, '');
    const selectedTeam = teams.find(team => homeTeamId(team) === savedTeamId && canAccessTeamId(savedTeamId)) || teams[0];
    const selectedTeamId = homeTeamId(selectedTeam);
    storage.set(HOME_TEAM_SELECTION_KEY, selectedTeamId, {recover:true});
    const data = await trackLoadingTask('dashboard:data', {kind:'sync', diagnostic:{function:'teamProfileLoadData', module:'dashboard', scope:'team', teamId:selectedTeamId}}, () => teamProfileLoadData({teamId:selectedTeamId, homeDashboard:true}));
    if(requestId !== homeDashboardRequestId) return;
    renderHomeTeamDashboard(selectedTeam, teams, data);
  }catch(error){
    console.warn('Accueil équipes: chargement impossible', error);
    if(requestId === homeDashboardRequestId) renderHomeTeamDashboardEmpty(error?.message || 'Impossible de charger les données de cette équipe.');
  }
}

function updateRoleUi(){
  currentUserRole = getCurrentUserRole();
  renderModuleShell();
  shell.classList.toggle('role-admin', isAdmin());
  $$('.admin-only,.admin-action').forEach(el => el.classList.toggle('hidden', !isAdmin()));
  const service = permissionsService();
  const roleLabel = service?.roleLabel ? service.roleLabel(currentUserRole) : (isAdmin() ? 'Admin' : 'Staff');
  const permissionLabel = service?.permissionLabel ? service.permissionLabel(getCurrentPermissionLevel()) : getCurrentPermissionLevel();
  const dashRole = $('#dashboardRole');
  const dashAccess = $('#dashboardAccess');
  if(dashRole) dashRole.textContent = `${currentProfile?.name || currentUser?.email || 'Staff'} · ${roleLabel}`;
  if(dashAccess) dashAccess.textContent = permissionLabel;
}

function setLocked(locked){
  if(locked){
    shell.classList.add('locked');
    authGate.classList.remove('hidden');
    frame.removeAttribute('src');
    frame.classList.add('hidden');
    homeView.classList.remove('hidden');
    if(adminView) adminView.classList.add('hidden');
    cloudPanel.classList.remove('open');
    topUser.classList.add('hidden');
  } else {
    shell.classList.remove('locked');
    authGate.classList.add('hidden');
    topUser.classList.remove('hidden');
    topUser.textContent = `${currentProfile?.name || currentUser?.email || 'Staff'} · ${currentProfile?.roleLabel || currentProfile?.role || 'Staff'} · ${currentProfile?.permissionLabel || getCurrentPermissionLevel()}`;
    updateRoleUi();
    notifyFramesAccessUpdated();
    updateDashboard();
  }
}

function showHome(){
  frame.classList.add('hidden');
  frame.removeAttribute('src');
  cloudPanel.classList.remove('open');
  homeView.classList.remove('hidden');
  if(adminView) adminView.classList.add('hidden');
  refreshHomeTeamDashboard({silent:false});
}
function showAdmin(){
  if(!isSuperAdmin()) { notifyWarning('Accès non autorisé : gestion utilisateurs réservée aux éditeurs autorisés.'); return showHome(); }
  ensureUserAdminFields();
  refreshAdminAccessPickers();
  frame.classList.add('hidden');
  frame.removeAttribute('src');
  cloudPanel.classList.remove('open');
  homeView.classList.add('hidden');
  adminView.classList.remove('hidden');
  loadMembers();
}
function openCloudPanel(){
  if(!requireAuth()) return setLocked(true);
  if(!guardAdminAction('Le panneau Cloud est réservé aux administrateurs.')) return;
  ensurePwaDiagnosticsPanel();
  frame.classList.add('hidden');
  frame.removeAttribute('src');
  homeView.classList.add('hidden');
  if(adminView) adminView.classList.add('hidden');
  cloudPanel.classList.add('open');
  $('#staffEmail').value = currentUser?.email || '';
  $('#staffName').value = currentProfile?.name || '';
  $('#staffRole').value = currentProfile?.role || '';
  updatePwaDiagnostics();
  if(!window.matchMedia('(max-width:1100px)').matches) shell.classList.add('collapsed');
}

function routeTo(key){
  if(!requireAuth()) { setLocked(true); return; }
  if(!canAccessTool(key)){
    notifyWarning('Accès non autorisé.');
    key = 'home';
  }
  let item = tools[key];
  if(!item){ key = 'home'; item = tools.home; }
  storage.set('coachpulse:lastTool', key, {recover:true});
  $('#currentEmoji').textContent = item.emoji;
  $('#currentTitle').textContent = item.title;
  $$('.nav-link,.quick-card').forEach(el => el.classList.toggle('active', el.dataset.tool === key));
  if(key === 'home') showHome();
  else if(key === 'admin') showAdmin();
  else if(key === 'cloud') openCloudPanel();
  else {
    cloudPanel.classList.remove('open');
    homeView.classList.add('hidden');
    if(adminView) adminView.classList.add('hidden');
    frame.classList.remove('hidden');
    const target = new URL(item.src, location.href).href;
    if(frame.src !== target){
      const moduleLoad = loadingIndicator()?.start(`module:${key}`, {kind:'loading'});
      const cleanup = () => {
        frame.removeEventListener('load', onLoad);
        frame.removeEventListener('error', onError);
      };
      const onLoad = () => { cleanup(); moduleLoad?.end(); };
      const onError = error => { cleanup(); moduleLoad?.fail(error, {message:`Le module ${item.title} n’a pas pu être chargé.`}); };
      frame.addEventListener('load', onLoad);
      frame.addEventListener('error', onError);
      frame.src = item.src;
    }
    else notifyFramesAccessUpdated();
    if(!window.matchMedia('(max-width:1100px)').matches) shell.classList.add('collapsed');
  }
  closeDrawer();
  snapshotLocalData();
}

async function loadFirebaseFns(){
  if(firebaseFns) return firebaseFns;
  const app = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js');
  const authMod = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js');
  const fs = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js');
  firebaseFns = {...app, ...authMod, ...fs};
  installFirebasePerfInstrumentation();
  installFirestorePermissionDiagnostics();
  return firebaseFns;
}

function isRecoverableAuthStorageError(error){
  const raw = String(error?.code || error?.message || error || '').toLowerCase();
  return raw.includes('quota')
    || raw.includes('indexeddb')
    || raw.includes('idb')
    || raw.includes('storage')
    || raw.includes('internal-error')
    || raw.includes('auth/network-request-failed');
}

function clearFirebaseAuthWebStorage(){
  const isFirebaseAuthKey = key => /^firebase:authUser:/i.test(String(key || ''))
    || /^firebase:redirectUser:/i.test(String(key || ''))
    || /^firebase:persistence:/i.test(String(key || ''));
  const stores = [];
  try{ if(window.localStorage) stores.push(window.localStorage); }catch(_error){}
  try{ if(window.sessionStorage) stores.push(window.sessionStorage); }catch(_error){}
  stores.forEach(store => {
    if(!store) return;
    try{
      for(let index = store.length - 1; index >= 0; index -= 1){
        const key = store.key(index);
        if(isFirebaseAuthKey(key)) store.removeItem(key);
      }
    }catch(_error){}
  });
}

async function clearFirebaseAuthBrowserCache(reason='auth-recovery'){
  try{ if(auth && firebaseFns?.signOut) await firebaseFns.signOut(auth).catch(() => {}); }catch(_error){}
  clearFirebaseAuthWebStorage();
  console.info(`CoachPulse Firebase Auth cache nettoyé (${reason}). Données hors connexion conservées.`);
}

async function configureAuthPersistence(){
  if(!firebaseFns?.setPersistence || !auth) return;
  const persistence = firebaseFns.browserSessionPersistence || firebaseFns.inMemoryPersistence;
  if(!persistence) return;
  try{
    await firebaseFns.setPersistence(auth, persistence);
  }catch(error){
    console.warn('Persistance Firebase session indisponible, bascule mémoire.', error);
    if(firebaseFns.inMemoryPersistence) await firebaseFns.setPersistence(auth, firebaseFns.inMemoryPersistence).catch(() => {});
  }
}

function isAdminLikeProfile(profile={}){
  const service = permissionsService();
  if(service?.isAdminRole) return service.isAdminRole(profile);
  if(profile?.isAdmin === true || profile?.admin === true) return true;
  return [profile?.role, profile?.legacyRole, profile?.businessRole, profile?.userRole]
    .some(value => /^(ADMIN|ADMINISTRATEUR|SUPER_ADMIN)$/i.test(String(value || '').trim()));
}

async function ensureUserProfile(user){
  const ref = firebaseFns.doc(db, 'staff_members', user.uid);
  const snap = await firebaseFns.getDoc(ref);
  const service = permissionsService();
  if(snap.exists()){
    currentProfile = normalizeLoadedStaffProfile({uid:user.uid, ...snap.data()});
    if(['ARCHIVED','INACTIVE','DISABLED'].includes(String(currentProfile.status || '').toUpperCase())) throw new Error('Compte inactif. Contacte un administrateur.');
    const loginPatch = {lastLoginAt:firebaseFns.serverTimestamp(), email:user.email};
    await firebaseFns.setDoc(ref, loginPatch, {merge:true});
    return currentProfile;
  }
  const role = 'ENTRAINEUR';
  const permissionLevel = 'LECTEUR';
  currentProfile = service?.defaultProfile ? service.defaultProfile(user, role, permissionLevel) : {uid:user.uid, email:user.email, name:user.displayName || user.email, role, permissionLevel, scope:'CoachPulse', status:'ACTIVE'};
  normalizeProfileAccessFields(currentProfile);
  await firebaseFns.setDoc(ref, {...currentProfile, createdAt:firebaseFns.serverTimestamp(), updatedAt:firebaseFns.serverTimestamp(), lastLoginAt:firebaseFns.serverTimestamp()}, {merge:true});
  return currentProfile;
}

function stopStaffProfileSubscription(){
  if(staffProfileUnsub){ try{ staffProfileUnsub(); }catch(_error){} }
  staffProfileUnsub = null;
}
function startStaffProfileSubscription(){
  stopStaffProfileSubscription();
  if(!db || !currentUser || !firebaseFns?.onSnapshot) return;
  const uid = currentUser.uid;
  const profileDiagnostic = {function:'startStaffProfileSubscription', module:'authentication', scope:'user', collection:'staff_members', operation:'listener'};
  const loadingOperation = safeLoadingCall('start', ['profile:listen', {kind:'sync', diagnostic:profileDiagnostic}]);
  const unsubscribe = firebaseFns.onSnapshot(firebaseFns.doc(db, 'staff_members', uid), snap => {
    try{ loadingOperation?.end?.(); }catch(_error){}
    if(!snap.exists() || currentUser?.uid !== uid) return;
    const next = normalizeLoadedStaffProfile({uid, ...snap.data()});
    if(['ARCHIVED','INACTIVE','DISABLED'].includes(String(next.status || '').toUpperCase())){
      logout();
      return;
    }
    currentProfile = next;
    currentUserRole = getCurrentUserRole();
    updateRoleUi();
    notifyFramesAccessUpdated();
    const activeTool = storage.get('coachpulse:lastTool', 'home');
    if(activeTool && !canAccessTool(activeTool)) showHome();
  }, error => {
    try{ loadingOperation?.fail?.(error, loadingFailureContext('profile:listen', {diagnostic:profileDiagnostic}, error)); }catch(_error){}
    console.warn('Actualisation des autorisations indisponible', cleanError(error));
  });
  staffProfileUnsub = () => { try{ loadingOperation?.end?.(); }catch(_error){} return unsubscribe(); };
}

async function initFirebase(){
  if(firebaseInitPromise) return firebaseInitPromise;
  firebaseInitPromise = initFirebaseInternal().finally(() => { firebaseInitPromise = null; });
  return firebaseInitPromise;
}

async function initFirebaseInternal(){
  try{
    await loadFirebaseFns();
    fbApp = firebaseFns.getApps().length ? firebaseFns.getApps()[0] : firebaseFns.initializeApp(FIREBASE_CONFIG);
    auth = firebaseFns.getAuth(fbApp);
    await configureAuthPersistence();
    db = firebaseFns.getFirestore(fbApp);
    try{
      await firebaseFns.enableIndexedDbPersistence(db);
      syncStateService.setPersistence(syncStateService.PERSISTENCE.AVAILABLE);
    }catch(error){
      const code = String(error?.code || '').toLowerCase();
      const status = code.includes('failed-precondition')
        ? syncStateService.PERSISTENCE.FAILED_PRECONDITION
        : code.includes('unimplemented')
          ? syncStateService.PERSISTENCE.UNIMPLEMENTED
          : syncStateService.PERSISTENCE.ERROR;
      syncStateService.setPersistence(status, {code:error?.code, message:error?.message});
      console.warn('[CoachPulse persistence] Persistance IndexedDB indisponible', {status, code:error?.code || 'unknown'});
    }
    firebaseFns.onAuthStateChanged(auth, async user => {
      const authCallbackStartedAt = authFlowStartedAt || performance.now();
      authReady = true;
      currentUser = user;
      syncStateService.setUser(user?.uid || null);
      updateSyncState(user ? 'Cloud connecté' : 'Connexion staff requise');
      if(user){
        try{
          await trackLoadingTask('profile:load', {kind:'loading', diagnostic:{function:'ensureUserProfile', module:'authentication', scope:'user', collection:'staff_members', operation:'get'}}, () => ensureUserProfile(user));
        }catch(e){
          $('#authError').textContent = cleanError(e);
          await clearFirebaseAuthBrowserCache('profile-load-failed');
          setLocked(true);
          return;
        }
        // Le cache local est purgé avec le nouveau périmètre avant tout affichage.
        // Les synchronisations réseau non indispensables restent hors du chemin critique.
        try{ purgeUnauthorizedLocalData(); }catch(e){ console.warn('Local data purge unavailable after login', e); }
        setLocked(false);
        startStaffProfileSubscription();
        try{ startRealtimeSync(); }catch(e){ console.warn('Realtime sync unavailable after login', e); }
        await waitForInitialCloudHydration();
        const last = storage.get('coachpulse:lastTool', 'home');
        routeTo((last === 'admin' && !isSuperAdmin()) ? 'home' : last);
        recordPerfEvent('auth:usable', {durationMs:Math.round(performance.now() - authCallbackStartedAt), route:last});
        authFlowStartedAt = 0;
        Promise.allSettled([
          syncCloud(false),
          refreshCentralPlayersFromCloud({reason:'login'})
        ]).then(results => results.forEach(result => {
          if(result.status === 'rejected') console.warn('Actualisation après connexion indisponible', result.reason);
        }));
      } else {
        currentProfile = null;
        stopRealtimeSync();
        stopStaffProfileSubscription();
        notifyFramesAccessUpdated();
        setLocked(true);
      }
    });
  }catch(e){
    authReady = true;
    updateSyncState('Firebase indisponible');
    setLocked(true);
    $('#authError').textContent = 'Firebase indisponible : vérifie Internet ou la configuration.';
    console.error(e);
  }
}

async function signInWithAuthRecovery(email, password){
  try{
    return await firebaseFns.signInWithEmailAndPassword(auth, email, password);
  }catch(error){
    if(!isRecoverableAuthStorageError(error)) throw error;
    await clearFirebaseAuthBrowserCache('login-retry');
    await configureAuthPersistence();
    return firebaseFns.signInWithEmailAndPassword(auth, email, password);
  }
}

async function signInStaff(){
  $('#authError').textContent = '';
  if(signingIn) return;
  signingIn = true;
  authFlowStartedAt = performance.now();
  const btn = $('#loginBtn');
  if(btn) btn.disabled = true;
  try{
    if(!auth) await initFirebase();
    await signInWithAuthRecovery($('#loginEmail').value.trim(), $('#loginPassword').value);
  }catch(e){
    $('#authError').textContent = 'Connexion impossible : ' + cleanError(e);
  }finally{
    signingIn = false;
    if(btn) btn.disabled = false;
  }
}

function cleanError(e){
  const raw = String(e?.code || e?.message || e || '');
  if(raw.includes('auth/quota-exceeded') || raw.includes('quota has been exceeded')){
    return 'Quota Firebase dépassé. Attends quelques minutes puis réessaie. Si le message reste présent, vérifie dans Firebase / Google Cloud que le quota Identity Toolkit ou Authentication n’est pas bloqué.';
  }
  if(raw.includes('auth/too-many-requests')){
    return 'Trop de tentatives de connexion. Attends quelques minutes avant de réessayer, puis vérifie le mot de passe.';
  }
  if(raw.includes('auth/invalid-credential') || raw.includes('auth/wrong-password') || raw.includes('auth/user-not-found')){
    return 'Email ou mot de passe incorrect.';
  }
  if(raw.includes('auth/network-request-failed')){
    return 'Connexion réseau impossible. Vérifie Internet puis réessaie.';
  }
  const msg = (e && e.message) ? e.message : String(e || 'Erreur inconnue');
  return msg.replace('Firebase: ', '').replace(/\s*\([^)]*\)\.?/g, '').trim();
}

function collectLocalStorage(){
  return Object.fromEntries(storage.entries({
    exclude:key => key.startsWith('coachpulse:autoBackup')
      || key.startsWith('firestore_')
      || key === 'coachpulse:firebaseConfig'
      || FIRESTORE_MANAGED_LOCAL_KEYS.has(key)
      || CLOUD_SYNC_LOCAL_ONLY_KEYS.has(key)
  }));
}
function purgeUnauthorizedLocalData(){
  const filterPlayers = rows => {
    if(!Array.isArray(rows)) return [];
    return filterAuthorizedPlayers(rows).filter(Boolean);
  };
  const scrubJsonArray = key => {
    try{
      const next = filterPlayers(storage.getJson(key, []));
      storage.setJson(key, next, {recover:true});
    }catch(_e){ storage.remove(key); }
  };
  scrubJsonArray('coachpulse:centralPlayers');
  scrubJsonArray('coachpulse:customPlayers');
  const selectedPlayerId = storage.get('coachpulse:playerProfile:selectedPlayerId', '');
  if(selectedPlayerId){
    const players = parseStoredJson('coachpulse:centralPlayers', []).concat(parseStoredJson('coachpulse:customPlayers', []));
    if(!players.some(player => (player.playerId || player.id) === selectedPlayerId)) storage.remove('coachpulse:playerProfile:selectedPlayerId');
  }
}
function clearSensitiveLocalData(){
  [
    'coachpulse:centralPlayers',
    'coachpulse:customPlayers',
    'coachpulse:playerProfile:selectedPlayerId',
    'coachpulse:medicalProfiles',
    'coachStatsV13Rows',
    'coachStatsV170',
    'presenceSeanceV3_6_Excel',
    'methodo_events_v24'
  ].forEach(key => storage.remove(key));
  storage.removeWhere(key => key.startsWith('coachpulse:autoBackup'));
}
function buildPayload(){
  return {
    version:'CoachPulse PWA',
    savedAt:new Date().toISOString(),
    user:{uid:currentUser?.uid||null,email:currentUser?.email||null,name:currentProfile?.name||null,role:currentProfile?.role||null},
    bases:{joueuses:{source:'outils HTML intégrés'}, matchs:{source:'Coach Stats'}, presences:{source:'Présences'}, tests:{source:'Tests techniques'}},
    items:collectLocalStorage()
  };
}
const AUTO_BACKUP_MAX_BYTES = 512 * 1024;
function autoBackupBytes(value){
  try{ return new TextEncoder().encode(JSON.stringify(value)).length; }
  catch(_error){ return JSON.stringify(value).length; }
}
function autoBackupItemSizes(items={}){
  return Object.entries(items).map(([key, value]) => ({key, bytes:autoBackupBytes(value)})).sort((a,b) => b.bytes - a.bytes);
}
function collectAutoBackupItems(payload={}){
  const criticalKey = key => /(?:draft|pending|offline|unsynced)/i.test(key)
    || ['coachStatsPostMatchDraftV1','coachStatsLiveManualDraftV1'].includes(key);
  const items = Object.fromEntries(Object.entries(payload.items || {}).filter(([key]) => criticalKey(key)));
  ['coachpulse:pendingSync', 'coachpulse:technicalTestsPending', 'coachpulse:technicalTestsPendingBackup'].forEach(key => {
    const value = storage.get(key, '');
    if(value) items[key] = value;
  });
  const presenceEvents = storage.getJson('coachpulse:presenceEvents:v1', []);
  const pendingPresenceEvents = Array.isArray(presenceEvents) ? presenceEvents.filter(event => {
    const updatedAt = Date.parse(event?.updatedAt || event?.createdAt || 0) || 0;
    const syncedAt = Date.parse(event?.cloudSyncedAt || 0) || 0;
    return !syncedAt || updatedAt > syncedAt;
  }) : [];
  if(pendingPresenceEvents.length) items['coachpulse:presenceEvents:pendingBackup:v1'] = JSON.stringify(pendingPresenceEvents);
  return items;
}
function buildBoundedAutoBackupPayload(payload, maxBytes=AUTO_BACKUP_MAX_BYTES){
  const sourceItems = collectAutoBackupItems(payload);
  const prioritizedKeys = Object.keys(sourceItems).sort((left, right) => {
    const pending = key => /pending|draft|offline/i.test(key) ? 0 : 1;
    return pending(left) - pending(right) || left.localeCompare(right);
  });
  const bounded = {...payload, items:{}, backup:{maxBytes, omittedKeys:[]}};
  prioritizedKeys.forEach(key => {
    bounded.items[key] = sourceItems[key];
    if(autoBackupBytes(bounded) > maxBytes){
      delete bounded.items[key];
      bounded.backup.omittedKeys.push(key);
    }
  });
  return bounded;
}
function mergedCommonBaseItems(existingItems={}, localItems={}, options={}){
  const removableLegacyKeys = options.removableLegacyKeys instanceof Set
    ? options.removableLegacyKeys
    : new Set(options.removableLegacyKeys || []);
  const preserved = {};
  Object.entries(existingItems && typeof existingItems === 'object' ? existingItems : {}).forEach(([key, value]) => {
    if(CLOUD_SYNC_LOCAL_ONLY_KEYS.has(key)) return;
    if(FIRESTORE_MANAGED_LOCAL_KEYS.has(key) && removableLegacyKeys.has(key)) return;
    preserved[key] = value;
  });
  return {...preserved, ...(localItems || {})};
}
const COMMON_BASE_MAX_BYTES = 900 * 1024;
async function archiveLegacyItemsForBudget(transaction, latestSnap, mergedPayload, syncUser, requiredKeys=new Set()){
  const latestData = latestSnap.exists() ? latestSnap.data() || {} : {};
  const sourceItems = latestData.items && typeof latestData.items === 'object' ? latestData.items : {};
  const nextPayload = {...mergedPayload, items:{...(mergedPayload.items || {})}};
  const archiveRefs = {...(latestData.legacyArchives || {})};
  const archives = [];
  const size = () => firestorePayloadService.inspectSize(nextPayload, '$').bytes;
  for(const key of legacyArchiveService.ALLOWED_KEYS){
    const required = requiredKeys.has(key);
    if(!required && size() <= COMMON_BASE_MAX_BYTES) continue;
    if(!Object.prototype.hasOwnProperty.call(sourceItems, key)) continue;
    const archive = await legacyArchiveService.createArchive({uid:syncUser.uid, key, value:sourceItems[key]});
    archives.push(archive);
    delete nextPayload.items[key];
    archiveRefs[key] = {archiveId:archive.manifest.archiveId, sourceSha256:archive.manifest.sourceSha256, formatVersion:archive.manifest.formatVersion};
  }
  const totalWrites = 1 + archives.reduce((sum, archive) => sum + archive.chunks.length + 1, 0);
  if(totalWrites > legacyArchiveService.MAX_TRANSACTION_WRITES) throw new legacyArchiveService.LegacyArchiveError('Limite globale de transaction dépassée.', 'transaction-limit');
  const ruleDocumentAccesses = archives.reduce((sum, archive) => sum + archive.chunks.length + 1, 0);
  if(ruleDocumentAccesses > legacyArchiveService.MAX_RULE_DOCUMENT_ACCESSES) throw new legacyArchiveService.LegacyArchiveError('Limite d’accès documentaire des Rules dépassée.', 'rules-access-limit');
  if(size() > COMMON_BASE_MAX_BYTES) throw new legacyArchiveService.LegacyArchiveError(`Le document reste au-dessus du budget (${size()} octets).`, 'document-still-oversized');
  const archiveDocuments = [];
  // Phase A: read and validate every existing archive before scheduling any write.
  for(const archive of archives){
    const manifestRef = firebaseFns.doc(db, 'coachpulse_legacy_archives', syncUser.uid, 'manifests', archive.manifest.archiveId);
    const existingManifest = await transaction.get(manifestRef);
    const existingChunks = [];
    if(existingManifest.exists()){
      const existing = existingManifest.data() || {};
      if(existing.sourceSha256 !== archive.manifest.sourceSha256 || existing.key !== archive.manifest.key || existing.uid !== syncUser.uid) throw new legacyArchiveService.LegacyArchiveError('Collision d’archive déterministe.', 'archive-collision');
      for(let index=0; index<archive.manifest.chunkCount; index+=1){
        const chunkRef = firebaseFns.doc(db, 'coachpulse_legacy_archives', syncUser.uid, 'manifests', archive.manifest.archiveId, 'chunks', String(index).padStart(3, '0'));
        const chunkSnap = await transaction.get(chunkRef);
        if(!chunkSnap.exists()) throw new legacyArchiveService.LegacyArchiveError('Archive préexistante incomplète.', 'chunk-missing');
        existingChunks.push(chunkSnap.data());
      }
      await legacyArchiveService.restoreArchive(existing, existingChunks, {uid:syncUser.uid,key:archive.manifest.key});
    }
    archiveDocuments.push({archive,manifestRef,existingManifest});
  }
  // Phase B: create only missing immutable archives; the caller then updates the common base.
  for(const {archive,manifestRef,existingManifest} of archiveDocuments){
    if(existingManifest.exists()) continue;
    transaction.set(manifestRef, {...archive.manifest, createdAtIso:new Date().toISOString(), createdByClient:CLIENT_ID});
    archive.chunks.forEach(chunk => transaction.set(firebaseFns.doc(db, 'coachpulse_legacy_archives', syncUser.uid, 'manifests', archive.manifest.archiveId, 'chunks', String(chunk.index).padStart(3, '0')), {...chunk,archiveId:archive.manifest.archiveId,uid:syncUser.uid,formatVersion:archive.manifest.formatVersion,immutable:true}));
  }
  return {payload:nextPayload, archiveRefs, archivedKeys:archives.map(archive => archive.manifest.key)};
}
async function loadLegacyArchiveForExport(key, archiveId){
  if(!currentUser || !db) throw new Error('Connexion requise.');
  if(!legacyArchiveService.ALLOWED_KEYS.includes(key)) throw new Error('Clé d’archive non autorisée.');
  const manifestRef = firebaseFns.doc(db, 'coachpulse_legacy_archives', currentUser.uid, 'manifests', archiveId);
  const manifestSnap = await firebaseFns.getDocFromServer(manifestRef);
  if(!manifestSnap.exists()) throw new Error('Archive introuvable.');
  const chunksSnap = await firebaseFns.getDocs(firebaseFns.query(firebaseFns.collection(db, 'coachpulse_legacy_archives', currentUser.uid, 'manifests', archiveId, 'chunks'), firebaseFns.orderBy('index','asc')));
  const manifest = manifestSnap.data(), chunks = chunksSnap.docs.map(docSnap => docSnap.data());
  const value = await legacyArchiveService.restoreArchive(manifest, chunks, {uid:currentUser.uid,key});
  return {manifest,chunks,value,exportJson:legacyArchiveService.exportArchive(manifest,chunks)};
}
function countLocalDataItems(){
  return storage.keys().filter(key => key.startsWith('coachpulse:')).length;
}
function updateDashboard(){
  const centralPlayers = parseStoredJson('coachpulse:centralPlayers', []);
  const customPlayers = parseStoredJson('coachpulse:customPlayers', []);
  const lastSync = storage.get('coachpulse:lastCloudSync', '');
  const pending = storage.isPendingSync();
  const localCount = countLocalDataItems();
  const playerCount = [...centralPlayers, ...customPlayers].filter(Boolean).length;
  const setText = (id, value) => { const el = $('#'+id); if(el) el.textContent = value; };
  setText('dashboardPlayers', playerCount);
  setText('dashboardLocal', localCount);
  setText('dashboardSync', pending ? 'À faire' : (lastSync ? 'OK' : 'Local'));
  setText('dashboardLastSync', lastSync ? new Date(lastSync).toLocaleString('fr-FR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}) : 'Pas encore synchronisé');
  setText('dashboardSyncAlert', pending ? 'Des changements sont en attente de synchronisation.' : (lastSync ? 'Cloud synchronisé, sauvegarde locale active.' : 'Mode local actif avant première synchronisation.'));
  setText('dashboardDataAlert', playerCount ? `${playerCount} fiche(s) joueuse(s) disponibles dans la base commune locale.` : 'Aucune joueuse Firebase récupérée localement pour le moment.');
  updateRoleUi();
  if(homeView && !homeView.classList.contains('hidden')) refreshHomeTeamDashboard({silent:true});
}
function snapshotLocalData(options={}){
  const payload = buildPayload();
  const backupPayload = buildBoundedAutoBackupPayload(payload);
  const serializedBackup = JSON.stringify(backupPayload);
  const backupDiagnostic = {
    payloadBytes:autoBackupBytes(backupPayload), limitBytes:AUTO_BACKUP_MAX_BYTES,
    storage:storage.usage?.().type || 'localStorage', storageBytes:storage.usage?.().bytes || 0,
    largestItems:autoBackupItemSizes(backupPayload.items).slice(0, 5)
  };
  window.CoachPulseAutoBackupDiagnostic = backupDiagnostic;
  try{
    const stored = storage.set('coachpulse:autoBackup:v6', serializedBackup, {recover:true, cleanup:() => {
      const presenceKey = 'coachpulse:presenceEvents:v1';
      const events = storage.getJson(presenceKey, []);
      const pending = Array.isArray(events) ? events.filter(event => {
        const updatedAt = Date.parse(event?.updatedAt || event?.createdAt || 0) || 0;
        const syncedAt = Date.parse(event?.cloudSyncedAt || 0) || 0;
        return !syncedAt || updatedAt > syncedAt;
      }) : [];
      if(Array.isArray(events) && pending.length < events.length) storage.setJson(presenceKey, pending);
      storage.remove('coachpulse:technicalPlayerFootHints');
    }});
    if(!stored){
      console.warn('[CoachPulse AutoBackup Diagnostic]', backupDiagnostic);
      updateSyncState('Stockage local saturé · sauvegarde durable non confirmée');
    }else if(backupPayload.backup.omittedKeys.some(key => /(?:draft|pending|offline|unsynced)/i.test(key))){
      console.warn('[CoachPulse AutoBackup Diagnostic]', {...backupDiagnostic, omittedKeys:backupPayload.backup.omittedKeys});
      updateSyncState('Sauvegarde locale partielle · export du brouillon conseillé');
    }
    setLocalStorageWithQuotaRecovery('coachpulse:lastAutoSave', payload.savedAt);
  }catch(e){
    console.warn('Sauvegarde locale indisponible', e);
    updateSyncState('Stockage local saturé · cloud prioritaire');
  }
  if(!options.fromCloud && currentUser){
    const lastCloud = storage.get('coachpulse:lastCloudSync', '');
    if(!lastCloud || new Date(payload.savedAt) > new Date(lastCloud)){
      storage.markPendingSync();
    }
    scheduleCloudSync();
  }
  updateCloudKpis();
  updateDashboard();
  if(lastSave) lastSave.textContent = new Date(payload.savedAt).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'});
}
function scheduleSnapshotForLocalChange(key=''){
  if(FIRESTORE_MANAGED_LOCAL_KEYS.has(String(key || ''))) return;
  clearTimeout(localChangeSnapshotTimer);
  localChangeSnapshotTimer = setTimeout(() => snapshotLocalData(), 750);
}

function isLocalStorageQuotaError(error){
  return storage.isQuotaError(error);
}
function clearNonEssentialLocalBackups(){
  storage.clearNonEssentialBackups();
}
function setLocalStorageWithQuotaRecovery(key, value){
  const ok = storage.set(key, value, {recover:true});
  if(!ok) updateSyncState('Stockage local saturé · cloud prioritaire');
  return ok;
}

function hashItems(items){
  try{ return JSON.stringify(items || {}).length + ':' + Object.keys(items || {}).sort().map(k => k+'='+String(items[k]).length).join('|'); }
  catch(_e){ return String(Date.now()); }
}
function scheduleCloudSync(delay=900){
  if(applyingCloud || !currentUser) return;
  storage.markPendingSync();
  updateSyncState('🔄 Synchronisation en attente...');
  clearTimeout(cloudWriteTimer);
  cloudWriteTimer = setTimeout(() => syncCloud(false), delay);
}
function getCloudRef(){
  if(!db || !currentUser) return null;
  return firebaseFns.doc(db, 'coachpulse_common_base', currentUser.uid);
}
function stopRealtimeSync(){
  if(realtimeUnsub){ try{ realtimeUnsub(); }catch(_e){} }
  realtimeUnsub = null;
}
function startRealtimeSync(){
  if(!db || !currentUser) return;
  stopRealtimeSync();
  const ref = getCloudRef();
  if(!ref) return;
  initialCloudHydrationPromise = new Promise(resolve => { resolveInitialCloudHydration = resolve; });
  const finishInitialHydration = () => {
    if(resolveInitialCloudHydration){ resolveInitialCloudHydration(); resolveInitialCloudHydration = null; }
  };
  const cloudListenDiagnostic = {function:'startRealtimeSync', module:'cloud', scope:'user', collection:'coachpulse_common_base', operation:'listener'};
  const loadingOperation = safeLoadingCall('start', ['cloud:listen', {kind:'sync', diagnostic:cloudListenDiagnostic}]);
  const unsubscribe = firebaseFns.onSnapshot(ref, snap => {
    try{ loadingOperation?.end?.(); }catch(_error){}
    finishInitialHydration();
    if(!snap.exists()) { updateSyncState('Cloud prêt'); return; }
    const data = snap.data() || {};
    const items = data.items || {};
    const incomingHash = hashItems(items);
    const updatedByClient = data.updatedByClient || '';
    if(incomingHash === lastCloudItemsHash){ updateSyncState('Cloud synchronisé'); return; }
    if(updatedByClient === CLIENT_ID){
      lastCloudItemsHash = incomingHash;
      storage.set('coachpulse:lastCloudSync', new Date().toISOString(), {recover:true});
      storage.clearPendingSync();
      updateCloudKpis();
      updateSyncState('Cloud synchronisé');
      return;
    }
    applyingCloud = true;
    try{
      Object.entries(items).forEach(([k,v]) => {
        if(k !== 'coachpulse:clientId' && !CLOUD_SYNC_LOCAL_ONLY_KEYS.has(k) && !FIRESTORE_MANAGED_LOCAL_KEYS.has(k)) storage.set(k, v, {recover:true});
      });
      lastCloudItemsHash = incomingHash;
      storage.set('coachpulse:lastCloudSync', new Date().toISOString(), {recover:true});
      storage.clearPendingSync();
      snapshotLocalData({fromCloud:true});
      updateSyncState('Données cloud récupérées');
      notifyFramesCloudUpdated();
    }finally{
      applyingCloud = false;
    }
  }, err => {
    finishInitialHydration();
    try{ loadingOperation?.fail?.(err, loadingFailureContext('cloud:listen', {diagnostic:cloudListenDiagnostic}, err)); }catch(_error){}
    console.error(err);
    updateSyncState('Erreur écoute cloud · local OK');
  });
  realtimeUnsub = () => { try{ loadingOperation?.end?.(); }catch(_error){} return unsubscribe(); };
}
async function waitForInitialCloudHydration(timeoutMs=3500){
  await Promise.race([initialCloudHydrationPromise, new Promise(resolve => setTimeout(resolve, timeoutMs))]);
}
function notifyFramesCloudUpdated(){
  invalidateAppDataCaches('all');
  try{ frame?.contentWindow?.postMessage({type:'coachpulse-cloud-updated'}, '*'); }catch(_e){}
  notifyFramesAccessUpdated();
}
function notifyFramesPlayersUpdated(){
  invalidateAppDataCaches('all');
  try{ frame?.contentWindow?.postMessage({type:'coachpulse-players-updated'}, '*'); }catch(_e){}
  try{ frame?.contentWindow?.postMessage({type:'coachpulse-cloud-updated'}, '*'); }catch(_e){}
  notifyFramesAccessUpdated();
}
function installFrameLocalStorageWatcher(){
  try{
    const win = frame.contentWindow;
    if(!win || win.__coachpulseStorageWatcher) return;
    win.__coachpulseStorageWatcher = true;
    const patch = () => {
      const proto = win.Storage && win.Storage.prototype;
      if(!proto || proto.__coachpulsePatched) return;
      proto.__coachpulsePatched = true;
      ['setItem','removeItem','clear'].forEach(method => {
        const original = proto[method];
        proto[method] = function(){
          const result = original.apply(this, arguments);
          try{ win.parent.postMessage({type:'coachpulse-local-change', method, key: arguments[0] || null}, '*'); }catch(_e){}
          return result;
        };
      });
    };
    patch();
    notifyFramesAccessUpdated();
  }catch(_e){ /* certains navigateurs bloquent l'injection : la synchro périodique prend le relais */ }
}

function exportJson(payload, filename){
  snapshotLocalData();
  const blob = new Blob([JSON.stringify(payload,null,2)], {type:'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
function downloadText(content, filename, type='text/plain;charset=utf-8'){
  const blob = new Blob([content], {type});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
const FIRESTORE_COLLECTIONS = ['players','teams','matches','matchEvents','sessions','attendance','presenceDeletionLogs','technicalTests','physicalTests','physicalTestDeletions','playerMeasurements','staff_members','settings','syncLogs','changeLogs','injuries','injuryUpdates','medicalAppointments','rehabRoutines','workloads','convocations','medicalFollowUps','individualReports'];
function parseStoredJson(key, fallback){
  return storage.getJson(key, fallback);
}
function stableFirestoreId(){
  return slugify([].slice.call(arguments).filter(Boolean).join('-')).slice(0,120);
}
function normalizeTeamFromCategory(category){
  const service = playersService();
  if(service?.normalizeTeamFromCategory) return service.normalizeTeamFromCategory(category);
  const teamService = teamsService();
  if(teamService?.categoryForSubCategory) return teamService.categoryForSubCategory(category);
  const c = String(category || '').toUpperCase();
  const n = Number((c.match(/\d+/)||[])[0] || 0);
  if(c.includes('R1') || c.includes('SENIOR') || c.includes('SÉNIOR')) return 'SENIORS';
  if(!n) return c || 'Non renseignee';
  if(n <= 7) return 'U7';
  if(n <= 9) return 'U9';
  if(n <= 11) return 'U11';
  if(n <= 14) return 'U13';
  if(n <= 16) return 'U16';
  return 'U19';
}
function playerSeasonSnapshot(player={}, season=seasonFromDate()){
  const service = playersService();
  if(service?.playerSeasonSnapshot) return service.playerSeasonSnapshot(player, season);
  const p = service?.playerForSeason ? service.playerForSeason(player, season) : player;
  return {
    season,
    categorie:p?.categorie || p?.category || '',
    subCategory:p?.subCategory || p?.sousCategorie || '',
    sousCategorie:p?.subCategory || p?.sousCategorie || '',
    team:p?.team || p?.equipe || '',
    teamId:p?.teamId || teamsService()?.canonicalTeamId?.(p?.team || p?.equipe || p?.categorie || p?.category || '') || ''
  };
}
function normalizePlayer(raw={}){
  const service = playersService();
  if(service?.normalizePlayer) return service.normalizePlayer(raw);
  const teamService = teamsService();
  const full = String(raw.joueuse || raw.name || raw.fullName || '').trim();
  let prenom = String(raw.prenom || raw.firstName || '').trim();
  let nom = String(raw.nom || raw.lastName || '').trim();
  if(!prenom && !nom && full){
    const bits = full.split(/\s+/).filter(Boolean);
    const upperCount = bits.filter(b => b === b.toUpperCase()).length;
    if(upperCount >= Math.max(1, bits.length - 1)){
      nom = bits.slice(0, Math.max(1, bits.length - 1)).join(' ');
      prenom = bits.slice(Math.max(1, bits.length - 1)).join(' ');
    }else{
      prenom = bits.slice(0, 1).join(' ');
      nom = bits.slice(1).join(' ');
    }
  }
  const categorie = String(raw.categorie || raw.category || raw.sousCategorie || raw.subCategory || '').trim();
  const subCategory = String(raw.subCategory || raw.sousCategorie || categorie || '').trim();
  const team = String(raw.team || raw.equipe || normalizeTeamFromCategory(subCategory || categorie)).trim();
  const importedId = raw.id && !String(raw.id).startsWith('manual-') ? raw.id : '';
  const birth = raw.birth || raw.dateNaissance || raw.birthDate || raw.annee || raw.age || '';
  const playerId = (nom || prenom) ? stableFirestoreId('player', prenom, nom, birth || 'no-birth') : (raw.playerId || importedId);
  return {
    playerId, id:playerId, prenom:String(prenom || '').toUpperCase(), nom:String(nom || '').toUpperCase(), displayName:[prenom, String(nom || '').toUpperCase()].filter(Boolean).join(' ').trim().toUpperCase(),
    categorie, subCategory, team, teamId:teamService?.canonicalTeamId?.(team || categorie) || '',
    foot:raw.foot || raw.pied || raw.meilleurPiedLabel || raw.meilleurPied || raw.piedFort || raw.preferredFoot || raw.strongFoot || '', nationalite:raw.nationalite || raw.nationalité || raw.nationality || raw.country || raw.pays || '', nationality:raw.nationality || raw.nationalite || raw.nationalité || raw.country || raw.pays || '', leftClub:raw.leftClub || raw.dernierClubQuitte || raw.lastClubLeft || '', dernierClubQuitte:raw.dernierClubQuitte || raw.leftClub || raw.lastClubLeft || '', birth, dateNaissance:raw.dateNaissance || birth, photo:raw.photo || '',
    source:raw.source || 'Migration CoachPulse', status:raw.status || 'ACTIVE'
  };
}
const TECHNICAL_PLAYER_HINTS_KEY = 'coachpulse:technicalPlayerFootHints';
function technicalFootValue(raw={}){
  return String(raw.foot || raw.pied || raw.meilleurPiedLabel || raw.meilleurPied || raw.piedFort || raw.piedFortLabel || raw.preferredFoot || raw.preferredFootLabel || raw.strongFoot || raw.strongFootLabel || raw.dominantFoot || '').trim();
}
function technicalNationalityValue(raw={}){
  return String(raw.nationalite || raw.nationalité || raw.nationality || raw.nationalityLabel || raw.country || raw.countryName || raw.pays || '').trim();
}
function normalizeTechnicalPlayerHint(raw={}){
  const foot = technicalFootValue(raw);
  const nationalite = technicalNationalityValue(raw);
  if(!foot && !nationalite) return null;
  const normalized = normalizePlayer({...raw, foot, nationalite});
  return {
    playerId:normalized.playerId || raw.playerId || raw.id || '',
    id:normalized.playerId || raw.playerId || raw.id || '',
    nom:normalized.nom || raw.nom || '',
    prenom:normalized.prenom || raw.prenom || '',
    displayName:normalized.displayName || raw.displayName || raw.label || raw.playerName || '',
    dateNaissance:normalized.dateNaissance || raw.dateNaissance || raw.birth || '',
    foot,
    pied:foot,
    meilleurPiedLabel:foot,
    nationalite
  };
}
function technicalHintText(value=''){
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}
function technicalHintDate(value=''){
  return String(value || '').replace(/\D+/g, '');
}
function technicalHintKeys(raw={}){
  const normalized = normalizePlayer(raw);
  const id = normalized.playerId || raw.playerId || raw.id || '';
  const nom = technicalHintText(normalized.nom || raw.nom || raw.lastName);
  const prenom = technicalHintText(normalized.prenom || raw.prenom || raw.firstName);
  const birth = technicalHintDate(normalized.dateNaissance || normalized.birth || raw.dateNaissance || raw.birth || raw.birthDate);
  return [
    id,
    raw.playerId,
    raw.id,
    nom && prenom && birth ? `identity:${nom}|${prenom}|${birth}` : '',
    nom && prenom ? `person:${nom}|${prenom}` : ''
  ].filter(Boolean).map(String);
}
function readTechnicalPlayerFootHints(){
  return parseStoredJson(TECHNICAL_PLAYER_HINTS_KEY, []).map(normalizeTechnicalPlayerHint).filter(Boolean);
}
function mergeTechnicalPlayerFootHints(hints=[]){
  const byId = new Map();
  readTechnicalPlayerFootHints().forEach(hint => {
    technicalHintKeys(hint).forEach(key => {
      if(key && !byId.has(key)) byId.set(key, hint);
    });
  });
  hints.map(normalizeTechnicalPlayerHint).filter(Boolean).forEach(hint => {
    const keys = technicalHintKeys(hint);
    const primaryKey = keys.find(Boolean);
    if(!primaryKey) return;
    const previous = keys.map(key => byId.get(key)).find(Boolean) || {};
    const merged = {...previous, ...hint, foot:hint.foot || previous.foot || '', pied:hint.pied || previous.pied || '', meilleurPiedLabel:hint.meilleurPiedLabel || previous.meilleurPiedLabel || '', nationalite:hint.nationalite || previous.nationalite || ''};
    keys.forEach(key => {
      if(key) byId.set(key, merged);
    });
  });
  const merged = [...new Set(byId.values())];
  storage.setJson(TECHNICAL_PLAYER_HINTS_KEY, merged, {recover:true});
  return merged;
}
function extractTechnicalDataFromHtml(html=''){
  const marker = 'const DATA=';
  const start = html.indexOf(marker);
  if(start < 0) return null;
  const open = html.indexOf('{', start);
  if(open < 0) return null;
  let depth = 0, inString = false, escape = false;
  for(let i = open; i < html.length; i += 1){
    const char = html[i];
    if(inString){
      if(escape){ escape = false; continue; }
      if(char === '\\'){ escape = true; continue; }
      if(char === '"') inString = false;
      continue;
    }
    if(char === '"'){ inString = true; continue; }
    if(char === '{') depth += 1;
    if(char === '}'){
      depth -= 1;
      if(depth === 0) return JSON.parse(html.slice(open, i + 1));
    }
  }
  return null;
}
async function technicalPlayerFootHints(){
  if(technicalPlayerFootHintsCache) return technicalPlayerFootHintsCache;
  let hints = readTechnicalPlayerFootHints();
  try{
    const response = await fetch('pages/tests-techniques.html', {cache:'no-store'});
    const html = await response.text();
    const data = extractTechnicalDataFromHtml(html);
    const fromFile = Array.isArray(data?.players) ? data.players.map(normalizeTechnicalPlayerHint).filter(Boolean) : [];
    hints = mergeTechnicalPlayerFootHints([...hints, ...fromFile]);
  }catch(_e){}
  technicalPlayerFootHintsCache = hints;
  return hints;
}
async function technicalFirestorePlayerFootHints(){
  if(!db || !firebaseFns?.getDocs || !firebaseFns?.collection) return [];
  const cache = appDataCache.technicalFootHints;
  const now = Date.now();
  if(cache.rows && now - cache.loadedAt < DATA_CACHE_TTL_MS) return cache.rows;
  if(cache.pending) return cache.pending;
  cache.pending = firebaseFns.getDocs(firebaseFns.collection(db, 'technicalTests'))
    .then(snap => {
      const hints = [];
      snap.forEach(docSnap => {
        const data = docSnap.data() || {};
        const snapshot = data.playerSnapshot || data.player || {};
        const source = {...snapshot, ...data};
        const foot = technicalFootValue(source) || technicalFootValue(snapshot);
        const nationalite = technicalNationalityValue(source) || technicalNationalityValue(snapshot);
        if(!foot && !nationalite) return;
        hints.push({
          playerId:data.playerId || snapshot.playerId || data.id || '',
          id:data.playerId || snapshot.playerId || data.id || '',
          nom:snapshot.nom || data.nom || data.lastName || '',
          prenom:snapshot.prenom || data.prenom || data.firstName || '',
          displayName:snapshot.displayName || data.playerName || data.displayName || '',
          dateNaissance:snapshot.dateNaissance || data.dateNaissance || data.birth || data.birthDate || '',
          foot,
          pied:foot,
          meilleurPiedLabel:foot,
          nationalite
        });
      });
      const merged = mergeTechnicalPlayerFootHints(hints);
      cache.rows = merged;
      cache.loadedAt = Date.now();
      return merged;
    })
    .finally(() => { cache.pending = null; });
  return cache.pending;
}
function playerHintKey(raw={}){
  const normalized = normalizePlayer(raw);
  return normalized.playerId || raw.playerId || raw.id || stableFirestoreId('player', raw.prenom || raw.firstName || '', raw.nom || raw.lastName || '', raw.dateNaissance || raw.birth || 'no-birth');
}
function enrichPlayersWithTechnicalFootHints(players=[], hints=readTechnicalPlayerFootHints()){
  const byId = new Map();
  hints.forEach(hint => {
    technicalHintKeys(hint).forEach(key => {
      if(key && !byId.has(key)) byId.set(key, hint);
    });
  });
  return players.map(player => {
    const hint = technicalHintKeys(player).map(key => byId.get(key)).find(Boolean) || byId.get(playerHintKey(player));
    if(!hint) return player;
    const foot = player.foot || player.pied || player.meilleurPiedLabel || player.meilleurPied || player.piedFort || player.piedFortLabel || player.preferredFoot || player.preferredFootLabel || player.strongFoot || player.strongFootLabel || player.dominantFoot || hint.foot || hint.pied || hint.meilleurPiedLabel || hint.piedFort || '';
    const nationalite = player.nationalite || player.nationalité || player.nationality || player.nationalityLabel || player.country || player.countryName || player.pays || hint.nationalite || hint.nationality || '';
    return {
      ...player,
      foot,
      pied:player.pied || foot,
      meilleurPiedLabel:player.meilleurPiedLabel || foot,
      nationalite,
      nationality:player.nationality || nationalite
    };
  });
}
function addDoc(map, collection, id, data){
  if(!id) return;
  if(!map[collection]) map[collection] = new Map();
  const previous = map[collection].get(id) || {};
  map[collection].set(id, {...previous, ...data, id});
}
function profileAliasKey(value){
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}
function rowsMatchingProfileAliases(rows=[], aliases=[]){
  const exactAliases = new Set(aliases.map(value => String(value || '').trim()).filter(Boolean));
  const nameAliases = new Set([...exactAliases].map(profileAliasKey).filter(Boolean));
  return rows.filter(Boolean).filter(row => {
    const candidates = [
      row.playerId,
      row.id,
      row.playerID,
      row.player_id,
      row.legacyPlayerId,
      row.oldPlayerId,
      row.previousPlayerId,
      row.playerKey,
      row.playerRef,
      row.externalId,
      row.playerName,
      row.joueuse,
      row.name,
      row.nom,
      row.prenom,
      row.displayName,
      row.fullName,
      [row.prenom, row.nom].filter(Boolean).join(' '),
      [row.nom, row.prenom].filter(Boolean).join(' '),
      row.playerSnapshot?.playerId,
      row.playerSnapshot?.id,
      row.playerSnapshot?.playerName,
      row.playerSnapshot?.displayName,
      row.playerSnapshot?.nom,
      row.playerSnapshot?.prenom,
      [row.playerSnapshot?.prenom, row.playerSnapshot?.nom].filter(Boolean).join(' '),
      [row.playerSnapshot?.nom, row.playerSnapshot?.prenom].filter(Boolean).join(' '),
      row.player?.playerId,
      row.player?.id,
      row.player?.playerName,
      row.player?.displayName,
      [row.player?.prenom, row.player?.nom].filter(Boolean).join(' '),
      [row.player?.nom, row.player?.prenom].filter(Boolean).join(' ')
    ].map(value => String(value || '').trim()).filter(Boolean);
    return candidates.some(value => exactAliases.has(value) || nameAliases.has(profileAliasKey(value)));
  });
}
function normalizeProfileTechnicalRows(rows=[]){
  return rows.map((row, idx) => {
    const sourcePlayerId = String(row.playerId || row.id || '').trim();
    const testId = row.testId || stableFirestoreId('technical-local', sourcePlayerId || row.playerName || row.joueuse || 'joueuse', row.date || 'date-inconnue', row.saison || row.season || idx);
    return {
      ...row,
      id:testId,
      testId,
      playerId:sourcePlayerId || row.playerId || '',
      playerName:row.playerName || row.joueuse || '',
      season:row.season || row.saison || seasonFromDate(row.date || new Date()),
      source:row.source || 'Tests techniques local'
    };
  });
}
function localTechnicalTestsForProfile(aliases=[]){
  return normalizeProfileTechnicalRows(rowsMatchingProfileAliases(parseStoredJson('coachStatsV13Rows', []).filter(row => row?.deleted !== true), aliases));
}
let technicalTestsSeedRowsCache = null;
async function seedTechnicalTestsForProfile(aliases=[]){
  if(!technicalTestsSeedRowsCache){
    try{
      const response = await fetch('pages/tests-techniques.html', {cache:'no-store'});
      const html = await response.text();
      const match = html.match(/"hist":(\[[\s\S]*?\]),"obj":/);
      technicalTestsSeedRowsCache = match ? JSON.parse(match[1]) : [];
    }catch(_e){
      technicalTestsSeedRowsCache = [];
    }
  }
  return normalizeProfileTechnicalRows(rowsMatchingProfileAliases(technicalTestsSeedRowsCache, aliases));
}
function collectCentralFirestoreDocs(){
  const docs = Object.fromEntries(FIRESTORE_COLLECTIONS.map(name => [name, new Map()]));
  const technicalHints = readTechnicalPlayerFootHints();
  const players = enrichPlayersWithTechnicalFootHints([
    ...parseStoredJson('coachpulse:centralPlayers', []),
    ...parseStoredJson('coachpulse:customPlayers', [])
  ].filter(Boolean), technicalHints);
  const rows = parseStoredJson('coachStatsV13Rows', []);
  rows.forEach(row => {
    if(row && (row.playerId || row.playerName || row.joueuse)){
      players.push({playerId:row.playerId || '', joueuse:row.playerName || row.joueuse, categorie:row.categorie, subCategory:row.sousCategorie, source:'Tests techniques'});
    }
  });
  players.map(normalizePlayer).forEach(p => {
    if(!p.displayName) return;
    addDoc(docs,'players',p.playerId,{...p, updatedAtIso:new Date().toISOString()});
    addDoc(docs,'teams',p.teamId,{teamId:p.teamId,name:p.team || p.categorie || 'Non renseignée',category:p.categorie || '',source:'players'});
  });
  const playerIndex = new Map([...docs.players.values()].map(p => [p.playerId, p]));
  const playerByName = new Map([...docs.players.values()].map(p => [stableFirestoreId(p.displayName, p.categorie, p.subCategory), p]));
  const presence = parseStoredJson('presenceSeanceV3_6_Excel', null);
  const presenceSessions = Array.isArray(presence?.sessions) ? presence.sessions : [];
  presenceSessions.forEach(s => {
    const sessionId = s.sessionId || s.id || stableFirestoreId('session', s.date, s.type, s.theme);
    addDoc(docs,'sessions',sessionId,{sessionId,date:s.date || '',start:s.start || '',end:s.end || '',duration:Number(s.duration||0),type:s.type || 'Séance',theme:s.theme || '',categories:s.categories || [],source:s.source || 'Présences'});
    Object.entries(s.entries || {}).forEach(([pid, entry]) => {
      const playerId = pid;
      addDoc(docs,'attendance',stableFirestoreId('attendance',sessionId,playerId),{
        attendanceId:stableFirestoreId('attendance',sessionId,playerId), sessionId, playerId,
        status:entry?.code || '', minutes:Number(entry?.minutes || 0), note:entry?.note || '', date:s.date || '', source:'Présences'
      });
    });
  });
  const methodoEvents = parseStoredJson('methodo_events_v24', []);
  methodoEvents.filter(e => String(e?.type || e?.title || e?.theme || '').toLowerCase().includes('séance') || String(e?.type || '').toLowerCase().includes('seance')).forEach(e => {
    const sessionId = e.sessionId || stableFirestoreId('methodologie', e.date || e.start || '', e.team || e.category || '', e.title || e.theme || 'seance');
    const teamId = teamsService()?.canonicalTeamId?.(e.team || e.category || '') || (e.team || e.category ? stableFirestoreId('team', e.team || e.category) : '');
    addDoc(docs,'sessions',sessionId,{sessionId,date:e.date || e.start || '',type:'Séance',theme:e.title || e.theme || e.text || 'Séance',categories:e.categories || e.category || [],team:e.team || '',teamId,source:'Méthodologie'});
  });
  rows.forEach((row, idx) => {
    const sourcePlayerId = String(row.playerId || row.id || '').trim();
    const sourceName = row.playerName || row.joueuse || '';
    const player = playerIndex.get(sourcePlayerId)
      || playerByName.get(stableFirestoreId(sourceName, row.categorie, row.sousCategorie))
      || playerByName.get(stableFirestoreId(row.joueuse, row.categorie, row.sousCategorie))
      || normalizePlayer({playerId:sourcePlayerId, joueuse:sourceName, categorie:row.categorie, subCategory:row.sousCategorie, source:'Tests techniques'});
    const resolvedPlayerId = player.playerId || sourcePlayerId;
    if(player.displayName) addDoc(docs,'players',resolvedPlayerId,{...player, playerId:resolvedPlayerId, updatedAtIso:new Date().toISOString()});
    const technicalFoot = row.foot || row.pied || row.meilleurPiedLabel || row.playerSnapshot?.foot || row.playerSnapshot?.pied || player.foot || player.pied || player.meilleurPiedLabel || '';
    const technicalNationality = row.nationalite || row.nationalité || row.nationality || row.playerSnapshot?.nationalite || row.playerSnapshot?.nationality || player.nationalite || player.nationality || '';
    addDoc(docs,'technicalTests',row.testId || stableFirestoreId('technical', resolvedPlayerId, row.date, row.saison, idx), {
      testId:row.testId || stableFirestoreId('technical', resolvedPlayerId, row.date, row.saison, idx),
      playerId:resolvedPlayerId, playerName:sourceName || player.displayName, date:row.date || '', season:row.saison || '',
      categorie:row.categorie || player.categorie || '', subCategory:row.sousCategorie || player.subCategory || '', team:player.team || '', teamId:player.teamId || '',
      foot:technicalFoot, pied:technicalFoot, nationalite:technicalNationality,
      playerSnapshot:{playerId:resolvedPlayerId, displayName:sourceName || player.displayName || '', nom:player.nom || '', prenom:player.prenom || '', categorie:row.categorie || player.categorie || '', subCategory:row.sousCategorie || player.subCategory || '', team:player.team || '', teamId:player.teamId || '', foot:technicalFoot, pied:technicalFoot, nationalite:technicalNationality},
      tests:row.tests || {}, objectifs:row.objectifs || {}, source:row.source || 'Tests techniques'
    });
  });
  parseStoredJson('coachpulse:athleticTests', []).filter(Boolean).forEach((row, idx) => {
    const testId = row.physicalTestId || row.testId || row.id || stableFirestoreId('physicalTest', row.playerId, row.date, row.season, idx);
    const teamId = row.teamId || teamsService()?.canonicalTeamId?.(row.team || row.equipe || '') || '';
    addDoc(docs,'physicalTests',testId, {
      ...row,
      id:testId,
      physicalTestId:testId,
      testId,
      teamId,
      source:row.source || 'Tests athlétiques'
    });
  });
  const stats = parseStoredJson('coachStatsV170', null);
  const matches = Array.isArray(stats?.savedMatches) ? stats.savedMatches : (Array.isArray(stats?.matches) ? stats.matches : (Array.isArray(stats) ? stats.filter(x => x?.score || x?.events || x?.actions || x?.log) : []));
  matches.forEach((m, idx) => {
    const matchTeam = m.team || m.equipe || '';
    const matchTeamId = m.teamId || m.team_id || m.teamSnapshot?.teamId || teamsService()?.canonicalTeamId?.(matchTeam) || (matchTeam ? stableFirestoreId('team', matchTeam) : '');
    const matchTeamIds = [...new Set([
      matchTeamId,
      ...(Array.isArray(m.teamIds) ? m.teamIds : []),
      ...(Array.isArray(m.teamSnapshot?.teamIds) ? m.teamSnapshot.teamIds : [])
    ].map(value => String(value || '').trim()).filter(Boolean))];
    const matchId = m.matchId || m.id || stableFirestoreId('match', m.date, matchTeam, m.opponent || m.adversaire, idx);
    const matchSnapshot = {
      matchId,
      date:m.date || '',
      team:matchTeam,
      teamId:matchTeamId || matchTeamIds[0] || '',
      teamIds:matchTeamIds,
      opponent:m.opponent || m.adversaire || '',
      score:m.score || '',
      competition:m.competition || ''
    };
    addDoc(docs,'matches',matchId,{
      ...m,
      id:matchId,
      matchId,
      team:matchTeam,
      teamId:matchSnapshot.teamId,
      teamIds:matchTeamIds,
      teamSnapshot:{team:matchTeam, name:matchTeam, teamId:matchSnapshot.teamId, teamIds:matchTeamIds},
      opponent:m.opponent || m.adversaire || '',
      score:m.score || '',
      competition:m.competition || '',
      source:m.source || 'Coach Stats'
    });
    const actions = Array.isArray(m.log) ? m.log : (Array.isArray(m.events) ? m.events : (Array.isArray(m.actions) ? m.actions : []));
    actions.forEach((ev, evIdx) => {
      const player = ev.playerId ? playerIndex.get(ev.playerId) : normalizePlayer({joueuse:ev.player || ev.joueuse || '', categorie:ev.categorie || '', source:'Coach Stats'});
      const eventId = ev.eventId || stableFirestoreId('event', matchId, ev.minute, ev.action || ev.type, evIdx);
      const eventTeam = ev.team || ev.equipe || matchTeam || '';
      const eventTeamId = ev.teamId || ev.team_id || ev.teamSnapshot?.teamId || teamsService()?.canonicalTeamId?.(eventTeam) || matchSnapshot.teamId;
      const eventPlayerId = ev.playerId || player?.playerId || '';
      const eventTeamIds = [...new Set([
        eventTeamId,
        ...matchTeamIds,
        player?.teamId,
        ...(Array.isArray(ev.teamIds) ? ev.teamIds : []),
        ...(Array.isArray(ev.teamSnapshot?.teamIds) ? ev.teamSnapshot.teamIds : []),
        ...(Array.isArray(player?.teamIds) ? player.teamIds : [])
      ].map(value => String(value || '').trim()).filter(Boolean))];
      const playerSnapshot = eventPlayerId ? {
        playerId:eventPlayerId,
        id:eventPlayerId,
        nom:player?.nom || ev.playerSnapshot?.nom || '',
        prenom:player?.prenom || ev.playerSnapshot?.prenom || '',
        displayName:player?.displayName || ev.playerSnapshot?.displayName || ev.player || ev.joueuse || '',
        categorie:ev.categorie || player?.categorie || ev.playerSnapshot?.categorie || '',
        subCategory:ev.sousCategorie || ev.subCategory || player?.subCategory || ev.playerSnapshot?.subCategory || '',
        team:eventTeam || player?.team || ev.playerSnapshot?.team || '',
        teamId:player?.teamId || eventTeamId || eventTeamIds[0] || '',
        teamIds:eventTeamIds,
        photo:player?.photo || ev.playerSnapshot?.photo || ''
      } : null;
      addDoc(docs,'matchEvents',eventId, {
        ...ev,
        id:eventId,
        eventId,
        matchId,
        playerId:eventPlayerId,
        playerSnapshot,
        team:eventTeam,
        teamId:eventTeamId || eventTeamIds[0] || '',
        teamIds:eventTeamIds,
        teamSnapshot:{team:eventTeam, name:eventTeam, teamId:eventTeamId || eventTeamIds[0] || '', teamIds:eventTeamIds},
        matchSnapshot:{...matchSnapshot, teamId:eventTeamId || matchSnapshot.teamId, teamIds:eventTeamIds},
        minute:ev.minute || '',
        action:ev.action || ev.type || '',
        zone:ev.zone || '',
        source:ev.source || 'Coach Stats'
      });
    });
  });
  if(currentProfile){
    addDoc(docs,'staff_members',currentUser.uid,{staffId:currentUser.uid, uid:currentUser.uid, email:currentUser.email || currentProfile.email || '', name:currentProfile.name || '', role:currentProfile.role || '', roleLabel:currentProfile.roleLabel || '', permissionLevel:currentProfile.permissionLevel || '', permissionLabel:currentProfile.permissionLabel || '', scope:currentProfile.scope || '', authorizedTeamIds:currentProfile.authorizedTeamIds || [], teamIds:currentProfile.teamIds || [], allowedTeamIds:currentProfile.allowedTeamIds || [], allowedModules:currentProfile.allowedModules || [], modulePermissions:currentProfile.modulePermissions || {}, status:currentProfile.status || 'ACTIVE'});
  }
  addDoc(docs,'settings','coachpulse-schema',{settingsId:'coachpulse-schema',version:'firestore-v1',legacyCloudCollection:'coachpulse_common_base',migratedAtIso:new Date().toISOString(),collections:FIRESTORE_COLLECTIONS,modules:moduleRegistry().map(module => ({id:module.id,name:module.name,active:module.active,section:module.section,collection:module.collection,relatedCollections:module.relatedCollections||[],permissions:module.permissions,screen:module.screen,settings:module.settings}))});
  return docs;
}
async function pushCentralDocsToFirestore(docs){
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const writes = [];
  FIRESTORE_COLLECTIONS.forEach(collection => {
    (docs[collection] || new Map()).forEach((data, id) => {
      if(collection === 'matchEvents'){
        writes.push(matchEventMergeWithRevision(id, data));
        return;
      }
      const safeData = {...data};
      if(collection === 'matches'){
        delete safeData.revision;
        delete safeData.eventsRevision;
      }
      writes.push(firebaseFns.setDoc(firebaseFns.doc(db, collection, id), {
        ...safeData,
        updatedAt:firebaseFns.serverTimestamp(),
        updatedBy:currentUser.uid,
        updatedByEmail:currentUser.email || ''
      }, {merge:true}));
    });
  });
  await Promise.all(writes);
  return writes.length;
}
async function migrateLocalDataToCentralFirestore(manual=true){
  if(manual && !guardAdminAction()) return;
  try{
    const docs = collectCentralFirestoreDocs();
    const count = await pushCentralDocsToFirestore(docs);
    await pullCentralPlayersToLocal(false);
    storage.set('coachpulse:lastCentralMigration', new Date().toISOString(), {recover:true});
    updateSyncState('Base centrale Firestore à jour');
    if(manual) notifySuccess(`Migration Firestore terminée : ${count} documents préparés/actualisés.`);
  }catch(e){
    updateSyncState('Migration Firestore impossible · local OK');
    if(manual) notifyError('Migration impossible : '+cleanError(e));
  }
}
async function pullCentralPlayersToLocal(manual=true){
  if(manual && !guardAdminAction()) return [];
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  return refreshCentralPlayersFromCloud({force:true, manual, reason:manual ? 'manual' : 'pull'});
}
async function refreshCentralPlayersFromCloud(options={}){
  const {force=false, manual=false, reason='auto'} = options;
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  if(!navigator.onLine && !force) return [];
  const now = Date.now();
  if(!force && now - lastCentralPlayersRefreshAt < CLOUD_PLAYERS_REFRESH_THROTTLE_MS) return [];
  if(centralPlayersRefreshPending) return centralPlayersRefreshPending;
  const service = playersService();
  centralPlayersRefreshPending = (async () => {
    let players = [];
    if(service?.readFirestorePlayers){
      players = await service.readFirestorePlayers(firestoreServiceContext({
        forceRefresh:true,
        accessAllPlayers:isAdmin(),
        authorizedTeamIds:getAuthorizedTeamIds()
      }));
    }else{
      const snap = await firebaseFns.getDocs(firebaseFns.collection(db, 'players'));
      snap.forEach(docSnap => players.push({id:docSnap.id, playerId:docSnap.id, ...docSnap.data()}));
      storage.setJson('coachpulse:centralPlayers', players, {recover:true});
    }
    lastCentralPlayersRefreshAt = Date.now();
    storage.set('coachpulse:lastPlayersCloudRefresh', new Date().toISOString(), {recover:true});
    try{ purgeUnauthorizedLocalData(); }catch(error){ console.warn('Purge locale après actualisation joueuses indisponible', error); }
    notifyFramesPlayersUpdated();
    updateCloudKpis();
    if(manual) notifySuccess(`${players.length} joueuses récupérées depuis Firebase.`);
    else console.info(`[CoachPulse] Base joueuses Firestore actualisée (${players.length}) · ${reason}`);
    return players;
  })().finally(() => { centralPlayersRefreshPending = null; });
  return centralPlayersRefreshPending;
}
async function readCentralFirestoreExport(){
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const payload = {app:'CoachPulse', schema:'firestore-v1', exportedAt:new Date().toISOString(), collections:{}};
  for(const name of FIRESTORE_COLLECTIONS){
    const snap = await firebaseFns.getDocs(firebaseFns.collection(db, name));
    payload.collections[name] = [];
    snap.forEach(docSnap => payload.collections[name].push({id:docSnap.id, ...docSnap.data()}));
  }
  return scopedCentralExportPayload(payload);
}
async function playerProfileLoadData(options={}){
  return measureAsync('playerProfileLoadData', async () => {
  if(!canViewModule('playerProfile')) throw new Error('Accès non autorisé.');
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const playerId = String(options.playerId || '').trim();
  const aliases = [...new Set([playerId, ...(Array.isArray(options.aliases) ? options.aliases : [])].map(value => String(value || '').trim()).filter(Boolean))];
  const cacheKey = playerId || aliases.join('|');
  const cached = appDataCache.playerProfiles.get(cacheKey);
  if(!options.forceRefresh && cached && Date.now() - cached.loadedAt < DATA_CACHE_TTL_MS){
    recordPerfEvent('cache:hit', {cache:'playerProfile', key:cacheKey});
    return cloneData(cached.payload);
  }
  recordPerfEvent('cache:miss', {cache:'playerProfile', key:cacheKey});
  const directCollections = ['attendance','matchEvents','technicalTests','physicalTests','playerMeasurements','injuries','injuryUpdates','medicalAppointments','rehabRoutines','workloads','medicalFollowUps','convocations','individualReports'];
  const payload = {app:'CoachPulse', module:'playerProfile', currentSeason:currentSeason(), loadedAt:new Date().toISOString(), readErrors:[], collections:{players:[],sessions:[],matches:[]}};
  directCollections.forEach(name => { payload.collections[name] = []; });
  function chunksForValues(values=[]){
    const out = [];
    for(let i = 0; i < values.length; i += 10) out.push(values.slice(i, i + 10));
    return out;
  }
  function mergeRows(rows=[], keyFn){
    return [...new Map(rows.map(row => [keyFn(row), row])).values()];
  }
  const chunks = chunksForValues(aliases);
  const playerIdChunks = chunksForValues(playerId ? [playerId] : aliases);
  function playerProfileTask(collectionName){
    if(collectionName === 'players') return 'player-profile:player';
    if(collectionName === 'matches') return 'player-profile:matches';
    if(collectionName === 'matchEvents') return 'player-profile:match-events';
    if(collectionName === 'attendance') return 'player-profile:attendance';
    if(['technicalTests','physicalTests','playerMeasurements'].includes(collectionName)) return 'player-profile:tests';
    if(['injuries','injuryUpdates','medicalAppointments','rehabRoutines','medicalFollowUps'].includes(collectionName)) return 'player-profile:medical';
    return `player-profile:${collectionName}`;
  }
  async function readWhereIn(collectionName, field='playerId', queryChunks=chunks){
    const snaps = await Promise.all(queryChunks.filter(chunk => chunk.length).map(chunk => {
      const q = firebaseFns.query(firebaseFns.collection(db, collectionName), firebaseFns.where(field, 'in', chunk));
      return firebaseFns.getDocs(q).catch(error => {
        reportFirestoreReadError(error, {
          task:playerProfileTask(collectionName), module:'playerProfile', page:'playerProfile', function:'readPlayerLinkedCollection',
          collection:collectionName, operation:'LIST', field, operator:'in', values:chunk, playerId,
          query:`where(${field}, in, ${JSON.stringify(chunk)})`, critical:false
        });
        throw error;
      });
    }));
    const rows = [];
    snaps.forEach(snap => snap.forEach(docSnap => rows.push({id:docSnap.id, ...docSnap.data()})));
    return [...new Map(rows.map(row => [row.id, row])).values()];
  }
  async function readArrayContainsAny(collectionName, field){
    const snaps = await Promise.all(chunks.filter(chunk => chunk.length).map(chunk => {
      const q = firebaseFns.query(firebaseFns.collection(db, collectionName), firebaseFns.where(field, 'array-contains-any', chunk));
      return firebaseFns.getDocs(q).catch(error => {
        reportFirestoreReadError(error, {
          task:playerProfileTask(collectionName), module:'playerProfile', page:'playerProfile', function:'readPlayerLinkedCollection',
          collection:collectionName, operation:'LIST', field, operator:'array-contains-any', values:chunk, playerId,
          query:`where(${field}, array-contains-any, ${JSON.stringify(chunk)})`, critical:false
        });
        throw error;
      });
    }));
    const rows = [];
    snaps.forEach(snap => snap.forEach(docSnap => rows.push({id:docSnap.id, ...docSnap.data()})));
    return [...new Map(rows.map(row => [row.id, row])).values()];
  }
  async function readPlayerLinkedCollection(collectionName){
    if(!hasGlobalDataAccess() && ['attendance','matchEvents'].includes(collectionName)) return [];
    const primary = await readWhereIn(collectionName, 'playerId', playerIdChunks);
    if(options.includeLegacyFallback !== true) return primary;
    const fallbackCollections = new Set(['attendance','matchEvents','technicalTests','physicalTests','injuries','medicalFollowUps']);
    if(!fallbackCollections.has(collectionName)) return primary;
    const idFields = ['playerID','player_id','legacyPlayerId','oldPlayerId','previousPlayerId','playerKey','playerRef','externalId','playerSnapshot.playerId','playerSnapshot.id','playerSnapshot.playerName','playerSnapshot.displayName','playerSnapshot.nom','playerSnapshot.prenom','player.playerId','player.id','player.playerName','player.displayName','playerName','joueuse','nom','prenom','name','displayName','fullName'];
    const arrayFields = ['playerIds','legacyPlayerIds','previousPlayerIds','aliases','aliasIds'];
    const results = await Promise.allSettled([
      ...idFields.map(field => readWhereIn(collectionName, field)),
      ...arrayFields.map(field => readArrayContainsAny(collectionName, field))
    ]);
    const rows = [...primary, ...results.flatMap(result => result.status === 'fulfilled' ? result.value : [])];
    return [...new Map(rows.map(row => [row.id, row])).values()];
  }
  async function readDocsByIds(collectionName, ids, diagnosticPlayerGet=false){
    const uniqueIds = [...new Set([...ids].filter(Boolean))];
    const snaps = await Promise.all(uniqueIds.map(alias => firebaseFns.getDoc(firebaseFns.doc(db, collectionName, alias))
      .then(snap => {
        if(diagnosticPlayerGet) console.info('[CoachPulse Firestore diagnostic]', {
          page:'playerProfile', function:'readDocsByIds', collection:'players', operation:'GET',
          alias, playerId, success:true
        });
        return snap;
      })
      .catch(error => {
        if(diagnosticPlayerGet) reportFirestoreReadError(error, {
          task:'player-profile:player', module:'playerProfile', page:'playerProfile', function:'readDocsByIds',
          collection:'players', operation:'GET', playerId, critical:true
        });
        throw error;
      })));
    return snaps.filter(snap => snap.exists()).map(snap => ({id:snap.id, ...snap.data()}));
  }
  if(!aliases.length){
    payload.collections.players = await listPlayers({season:'all', includeArchived:true});
    return payload;
  }
  const [authorizedPlayers, playersById, playerRows] = await Promise.all([
    listPlayers({season:'all', includeArchived:true}),
    readDocsByIds('players', playerId ? [playerId] : [], true),
    hasGlobalDataAccess() ? readWhereIn('players') : Promise.resolve([])
  ]);
  const technicalHints = await technicalPlayerFootHints().catch(() => readTechnicalPlayerFootHints());
  payload.collections.players = rowsMatchingProfileAliases(authorizedPlayers, aliases);
  filterAuthorizedPlayers(playersById.map(normalizePlayer)).forEach(row => {
    if(!payload.collections.players.some(player => (player.playerId || player.id) === (row.playerId || row.id))) payload.collections.players.push(row);
  });
  playerRows.map(normalizePlayer).forEach(row => {
    if(canAccessPlayerRecord(row) && !payload.collections.players.some(player => (player.playerId || player.id) === (row.playerId || row.id))) payload.collections.players.push(row);
  });
  payload.collections.players = enrichPlayersWithTechnicalFootHints(payload.collections.players, technicalHints);
  if(playerId && !payload.collections.players.some(player => (player.playerId || player.id) === playerId)) throw new Error('Accès non autorisé à cette joueuse.');
  const secondaryResults = await Promise.allSettled(directCollections.map(name => readPlayerLinkedCollection(name)));
  secondaryResults.forEach((result, index) => {
    const collectionName = directCollections[index];
    if(result.status === 'fulfilled'){
      payload.collections[collectionName] = result.value;
      return;
    }
    const sourceDiagnostic = result.reason?.coachPulseDiagnostic || {};
    payload.readErrors.push(reportFirestoreReadError(result.reason, {
      ...sourceDiagnostic, task:playerProfileTask(collectionName), module:'playerProfile', page:'playerProfile',
      function:'readPlayerLinkedCollection', collection:collectionName, operation:'LIST', playerId, critical:false
    }));
    console.error(`[CoachPulse playerProfile] optionalCollection=${collectionName} status=unavailable code=${result.reason?.code || 'unknown'}`);
  });
  const selectedPlayer = payload.collections.players.find(player => aliases.includes(String(player.playerId || player.id || '').trim())) || payload.collections.players[0] || {};
  const [presenceEvents, presenceSettings] = await Promise.all([
    presenceListEvents({forceRefresh:options.forceRefresh === true}),
    presenceLoadSettings().catch(() => ({}))
  ]);
  const deletionMarkers = profilePresenceDeletionMarkers(presenceSettings);
  const playerPresenceEvents = presenceEvents
    .filter(event => !isDeletedProfilePresenceEvent(event, deletionMarkers))
    .filter(event => profilePresenceEventMatchesPlayer(event, selectedPlayer));
  const sourcePresence = presenceEventsService()?.collectionsFromEvents(playerPresenceEvents) || {sessions:[], attendance:[]};
  const sourceSessionIds = new Set((sourcePresence.sessions || []).map(profilePresenceSessionId).filter(Boolean));
  const sourceAttendance = (sourcePresence.attendance || []).filter(row => aliases.includes(String(row.playerId || row.playerSnapshot?.playerId || '').trim()));
  payload.collections.attendance = mergeRows([
    ...(payload.collections.attendance || []).filter(row => sourceSessionIds.has(profilePresenceSessionId(row))),
    ...sourceAttendance
  ], row => row.id || row.attendanceId || `${row.sessionId}:${row.playerId}`);
  const seedTechnicalTests = await seedTechnicalTestsForProfile(aliases);
  const needsAthleticFallback = canUseAthletic('read') && !(payload.collections.physicalTests || []).length;
  const profilePhysicalTests = needsAthleticFallback ? await athleticListData({playerId, season:'all'}).catch(() => []) : [];
  payload.collections.technicalTests = [...new Map([
    ...(payload.collections.technicalTests || []),
    ...localTechnicalTestsForProfile(aliases),
    ...seedTechnicalTests
  ].map(row => [row.id || row.testId || stableFirestoreId('technical', row.playerId, row.date, row.season, row.playerName), row])).values()];
  payload.collections.physicalTests = [...new Map([
    ...(payload.collections.physicalTests || []),
    ...profilePhysicalTests
  ].map(row => [row.id || row.physicalTestId || row.testId || stableFirestoreId('physical', row.playerId, row.date, row.season, row.playerName), row])).values()];
  const accessiblePlayerIds = new Set(payload.collections.players.map(player => player.playerId || player.id).filter(Boolean));
  directCollections.forEach(name => {
    payload.collections[name] = (payload.collections[name] || []).filter(row =>
      canAccessRecord(row)
      || accessiblePlayerIds.has(row.playerId)
      || accessiblePlayerIds.has(row.playerSnapshot?.playerId)
      || accessiblePlayerIds.has(row.player?.playerId)
    );
  });
  const selectedHistory = selectedPlayer.seasonHistory || selectedPlayer.seasons || {};
  const selectedTeamIds = [...new Set([
    ...rowTeamIds(selectedPlayer),
    ...Object.values(selectedHistory).flatMap(row => rowTeamIds(row)),
    ...(Array.isArray(selectedPlayer.teamAssignments) ? selectedPlayer.teamAssignments.flatMap(row => rowTeamIds(row)) : [])
  ])].filter(canAccessTeamId);
  const scopedQueries = firestoreQueryService();
  const optionalPresence = await scopedQueries.settleProfileReads([
    {
      name:'sessions', critical:false,
      diagnostic:{task:'player-profile:sessions', module:'playerProfile', page:'playerProfile', function:'playerProfileLoadData', collection:'sessions', operation:'LIST', teamIds:selectedTeamIds, playerId, critical:false},
      read:() => scopedQueries.readSessionsByTeams(selectedTeamIds, {
        firebaseFns, db,
        diagnostic:{task:'player-profile:sessions', module:'playerProfile', page:'playerProfile', function:'playerProfileLoadData', playerId, critical:false}
      })
    },
    {
      name:'attendance', critical:false,
      diagnostic:{task:'player-profile:attendance', module:'playerProfile', page:'playerProfile', function:'playerProfileLoadData', collection:'attendance', operation:'LIST', teamIds:selectedTeamIds, playerId, critical:false},
      read:() => scopedQueries.readAttendanceByTeams(selectedTeamIds, {
        firebaseFns, db,
        diagnostic:{task:'player-profile:attendance', module:'playerProfile', page:'playerProfile', function:'playerProfileLoadData', playerId, critical:false}
      })
    }
  ], {readErrors:payload.readErrors});
  const scopedAttendance = (optionalPresence.values.attendance || []).filter(row =>
    aliases.includes(String(row.playerId || row.playerSnapshot?.playerId || '').trim())
  );
  const scopedSessionIds = new Set(scopedAttendance.map(profilePresenceSessionId).filter(Boolean));
  payload.collections.attendance = mergeRows([
    ...(payload.collections.attendance || []),
    ...scopedAttendance
  ], row => row.id || row.attendanceId || `${row.sessionId}:${row.playerId}`);
  payload.collections.sessions = mergeRows([
    ...(payload.collections.sessions || []),
    ...(optionalPresence.values.sessions || []).filter(row => scopedSessionIds.has(profilePresenceSessionId(row)))
  ], row => row.id || row.sessionId);
  const optionalMatches = await scopedQueries.settleProfileReads([{
    name:'matches', critical:false,
    diagnostic:{task:'player-profile:matches', module:'playerProfile', page:'playerProfile', function:'playerProfileLoadData', collection:'matches', operation:'LIST', teamIds:selectedTeamIds, playerId, critical:false},
    read:() => scopedQueries.readMatchesByTeams(selectedTeamIds, {
      firebaseFns, db,
      diagnostic:{task:'player-profile:matches', module:'playerProfile', page:'playerProfile', function:'playerProfileLoadData', playerId, critical:false}
    })
  }], {readErrors:payload.readErrors});
  const teamMatches = optionalMatches.values.matches;
  const playerMatches = teamMatches.filter(match => {
    const rows = Object.entries(match.players || {}).map(([playerName, value]) => ({...(value || {}), playerName}));
    return rowsMatchingProfileAliases(rows, aliases).some(row => globalThis.CoachPulseMatchStatistics?.playerHasParticipation?.(row) || matchPlayerHasParticipation(row));
  });
  const matches = mergeRows(playerMatches, row => row.matchId || row.id);
  if(!hasGlobalDataAccess() && selectedTeamIds.length){
    const optionalEvents = await scopedQueries.settleProfileReads([{
      name:'matchEvents', critical:false,
      diagnostic:{task:'player-profile:match-events', module:'playerProfile', page:'playerProfile', function:'playerProfileLoadData', collection:'matchEvents', operation:'LIST', teamIds:selectedTeamIds, playerId, critical:false},
      read:() => scopedQueries.readMatchEventsByTeams(selectedTeamIds, {
        firebaseFns, db,
        diagnostic:{task:'player-profile:match-events', module:'playerProfile', page:'playerProfile', function:'playerProfileLoadData', playerId, critical:false}
      })
    }], {readErrors:payload.readErrors});
    const teamEvents = optionalEvents.values.matchEvents;
    const selectedMatchIds = new Set(matches.map(match => match.matchId || match.id).filter(Boolean));
    payload.collections.matchEvents = mergeRows(teamEvents
      .filter(event => selectedMatchIds.has(event.matchId) || aliases.includes(String(event.playerId || '').trim())), row => row.eventId || row.id);
  }
  payload.collections.sessions = mergeRows([
    ...(payload.collections.sessions || []),
    ...(sourcePresence.sessions || [])
  ], row => row.id || row.sessionId);
  const sessionsById = new Map((payload.collections.sessions || [])
    .map(row => [profilePresenceSessionId(row), row])
    .filter(([id]) => id));
  payload.collections.attendance = (payload.collections.attendance || [])
    .filter(row => isElapsedProfilePresenceRow(row, sessionsById));
  payload.collections.sessions = (payload.collections.sessions || [])
    .filter(row => isElapsedProfilePresenceRow(row, sessionsById));
  payload.collections.matches = matches;
  if(cacheKey) appDataCache.playerProfiles.set(cacheKey, {payload:cloneData(payload), loadedAt:Date.now()});
  return payload;
  });
}
function rowTeamIds(row={}){
  const ids = [
    row.teamId,
    row.team_id,
    row.team?.teamId,
    row.teamSnapshot?.teamId,
    row.playerSnapshot?.teamId,
    row.sessionSnapshot?.teamId,
    row.matchSnapshot?.teamId,
    ...(Array.isArray(row.teamIds) ? row.teamIds : []),
    ...(Array.isArray(row.authorizedTeamIds) ? row.authorizedTeamIds : []),
    ...(Array.isArray(row.playerSnapshot?.teamIds) ? row.playerSnapshot.teamIds : []),
    ...(Array.isArray(row.sessionSnapshot?.teamIds) ? row.sessionSnapshot.teamIds : []),
    ...(Array.isArray(row.matchSnapshot?.teamIds) ? row.matchSnapshot.teamIds : [])
  ];
  return [...new Set(ids.map(value => String(value || '').trim()).filter(Boolean))];
}
function rowMatchesTeamId(row={}, teamId=''){
  const target = String(teamId || '').trim();
  return Boolean(target && rowTeamIds(row).includes(target));
}
function uniqueProfileRows(rows=[], keyFn){
  return [...new Map(rows.map(row => [keyFn(row), row])).values()];
}
function playerMatchesTeamIdForAnySeason(player={}, teamId=''){
  if(!teamId) return false;
  if(rowMatchesTeamId(player, teamId)) return true;
  const history = player.seasonHistory || player.seasons || {};
  if(Object.values(history || {}).some(snapshot => rowMatchesTeamId(snapshot, teamId))) return true;
  const assignments = Array.isArray(player.teamAssignments) ? player.teamAssignments : [];
  return assignments.some(assignment => rowMatchesTeamId(assignment, teamId));
}
async function teamProfileLoadData(options={}){
  return measureAsync('teamProfileLoadData', async () => {
  const homeDashboard = options.homeDashboard === true;
  const allowHomeDashboard = options.homeDashboard === true && ['teamProfile','presences','stats','tests','tests-athletiques','medical'].some(canViewModule);
  if(!canViewModule('teamProfile') && !allowHomeDashboard) throw new Error('Accès non autorisé.');
	  const teamId = String(options.teamId || '').trim();
	  if(teamId && !canAccessTeamId(teamId)) throw new Error('Accès non autorisé à cette équipe.');
	  const summaryOnly = options.summaryOnly === true;
	  const cacheKey = `${teamId || 'all'}:${homeDashboard ? 'home' : (summaryOnly ? 'summary' : 'full')}`;
	  const cached = appDataCache.teamProfiles.get(cacheKey);
	  if(!options.forceRefresh && cached && Date.now() - cached.loadedAt < DATA_CACHE_TTL_MS){
	    recordPerfEvent('cache:hit', {cache:'teamProfile', key:cacheKey});
	    return cloneData(cached.payload);
	  }
	  recordPerfEvent('cache:miss', {cache:'teamProfile', key:cacheKey});
	  const payload = {app:'CoachPulse', module:'teamProfile', currentSeason:currentSeason(), loadedAt:new Date().toISOString(), teamId, readErrors:[], collections:{}};
  const names = ['teams','players','matches','matchEvents','sessions','attendance','technicalTests','physicalTests','injuries','injuryUpdates','medicalAppointments','rehabRoutines','workloads','convocations','medicalFollowUps','individualReports'];
  names.forEach(name => { payload.collections[name] = []; });

	  const profile = accessProfile();
	  const service = permissionsService();
	  const permissionLevel = service?.normalizePermission
	    ? service.normalizePermission(null, profile)
	    : String(profile?.permissionLevel || '').trim().toUpperCase();
	  const adminRole = [profile?.role, profile?.legacyRole, profile?.businessRole, profile?.userRole]
	    .some(role => String(role || '').trim().toUpperCase() === 'ADMIN');
	  const teamProfileAdmin = permissionLevel === 'ADMIN' || adminRole;
	  const allowedModules = new Set(Array.isArray(profile?.allowedModules) ? profile.allowedModules : []);
	  const collectionModules = {
	    matches:['stats','playerProfile'], matchEvents:['stats','playerProfile'],
	    sessions:['presences'], attendance:['presences'],
	    technicalTests:['tests','playerProfile'], physicalTests:['tests-athletiques','tests','playerProfile'],
	    injuries:['medical','playerProfile'], injuryUpdates:['medical','playerProfile'],
	    medicalAppointments:['medical','playerProfile'], rehabRoutines:['medical','playerProfile'],
	    medicalFollowUps:['medical','playerProfile'], workloads:['workload','playerProfile'],
	    convocations:['convocations','playerProfile'], individualReports:['individualReports','playerProfile']
	  };
	  function canReadTeamProfileCollection(name){
	    if(teamProfileAdmin) return true;
	    return (collectionModules[name] || []).some(moduleId => allowedModules.has(moduleId));
	  }

  if(!hasGlobalDataAccess() && !teamId) return payload;

  if(!db || !currentUser){
    const docs = collectCentralFirestoreDocs();
    names.forEach(name => {
      if(['teams','players'].includes(name) || canReadTeamProfileCollection(name)) payload.collections[name] = [...(docs[name] || new Map()).values()];
    });
    const localPresence = canReadTeamProfileCollection('sessions')
      ? (presenceEventsService()?.collectionsForTeam(teamId) || {sessions:[], attendance:[]})
      : {sessions:[], attendance:[]};
    payload.collections.sessions = uniqueProfileRows([
      ...(payload.collections.sessions || []),
      ...(localPresence.sessions || [])
    ], row => row.id || row.sessionId);
    payload.collections.attendance = uniqueProfileRows([
      ...(payload.collections.attendance || []),
      ...(localPresence.attendance || [])
    ], row => row.id || row.attendanceId || `${row.sessionId}:${row.playerId}`);
	    payload.collections.teams = (payload.collections.teams || []).filter(team => !teamId || (team.teamId || team.id) === teamId);
	    payload.collections.players = (payload.collections.players || []).filter(player => !teamId || playerMatchesTeamIdForAnySeason(player, teamId));
	    if(summaryOnly){
	      if(cacheKey) appDataCache.teamProfiles.set(cacheKey, {payload:cloneData(payload), loadedAt:Date.now()});
	      return payload;
	    }
	    const playerIds = new Set(payload.collections.players.map(player => player.playerId || player.id).filter(Boolean));
    const matchIds = new Set((payload.collections.matches || []).filter(row => !teamId || rowMatchesTeamId(row, teamId)).map(row => row.matchId || row.id).filter(Boolean));
    payload.collections.matches = payload.collections.matches.filter(row => !teamId || rowMatchesTeamId(row, teamId));
    ['technicalTests','physicalTests','injuries','workloads','convocations','individualReports'].forEach(name => {
      payload.collections[name] = payload.collections[name].filter(row => rowMatchesTeamId(row, teamId) || playerIds.has(row.playerId));
    });
    payload.collections.matchEvents = payload.collections.matchEvents.filter(row => rowMatchesTeamId(row, teamId) || matchIds.has(row.matchId));
    const sessionIds = new Set((payload.collections.sessions || []).filter(row => !teamId || rowMatchesTeamId(row, teamId)).map(row => row.sessionId || row.id).filter(Boolean));
    payload.collections.sessions = payload.collections.sessions.filter(row => !teamId || rowMatchesTeamId(row, teamId));
    payload.collections.attendance = payload.collections.attendance.filter(row => rowMatchesTeamId(row, teamId) || playerIds.has(row.playerId) || sessionIds.has(row.sessionId));
    if(cacheKey) appDataCache.teamProfiles.set(cacheKey, {payload:cloneData(payload), loadedAt:Date.now()});
    return payload;
  }

  async function docsFromSnap(snap){
    const rows = [];
    snap.forEach(docSnap => rows.push({id:docSnap.id, ...docSnap.data()}));
    return rows;
  }
  function teamProfileTask(name){
    if(name === 'teams') return 'team-profile:teams';
    if(name === 'players') return 'team-profile:players';
    if(name === 'matches') return 'team-profile:matches';
    if(name === 'matchEvents') return 'team-profile:match-events';
    if(name === 'attendance') return 'team-profile:attendance';
    if(name === 'sessions') return 'team-profile:sessions';
    if(['technicalTests','physicalTests'].includes(name)) return 'team-profile:tests';
    if(['injuries','injuryUpdates','medicalAppointments','rehabRoutines','medicalFollowUps'].includes(name)) return 'team-profile:medical';
    return `team-profile:${name}`;
  }
  function teamProfileDiagnostic(name, critical, extra={}){
    return {
      task:teamProfileTask(name), module:'teamProfile', page:'teamProfile', function:'teamProfileLoadData',
      collection:name, operation:'LIST', teamIds:[teamId], critical, ...extra
    };
  }
  async function readWhere(name, field, operator, value, critical=false){
    try{
      const q = firebaseFns.query(firebaseFns.collection(db, name), firebaseFns.where(field, operator, value));
      return docsFromSnap(await firebaseFns.getDocs(q));
    }catch(error){
      const diagnostic = reportFirestoreReadError(error, teamProfileDiagnostic(name, critical, {
        field, operator, values:value, query:`where(${field}, ${operator}, ${JSON.stringify(value)})`
      }));
      try{ error.coachPulseDiagnostic = diagnostic; }catch(_error){}
      throw error;
    }
  }
  async function readWhereIn(name, field, values=[], critical=false){
    const unique = [...new Set(values.filter(Boolean))];
    const chunks = [];
    for(let i = 0; i < unique.length; i += 10) chunks.push(unique.slice(i, i + 10));
    const rows = await Promise.all(chunks.map(chunk => readWhere(name, field, 'in', chunk, critical)));
    return rows.flat();
  }
  function uniqueRows(rows=[]){
    return [...new Map(rows.map(row => [row.id || row.teamId || row.matchId || row.sessionId || row.playerId || JSON.stringify(row), row])).values()];
  }
  function uniquePlayers(rows=[]){
    return [...new Map(rows.map(row => {
      const normalized = normalizePlayer(row);
      const id = normalized.playerId || normalized.id || row.id || row.playerId;
      return [id, {...row, ...normalized, id, playerId:id}];
    }).filter(([id]) => Boolean(id))).values()];
  }
  async function readTeamPlayers(teamId){
    const cachedPlayers = uniquePlayers([
      ...parseStoredJson('coachpulse:centralPlayers', []),
      ...parseStoredJson('coachpulse:customPlayers', [])
    ]).filter(player => playerMatchesTeamIdForAnySeason(player, teamId) && canAccessPlayerRecord(player));
    if(cachedPlayers.length) return cachedPlayers;
    const rows = uniquePlayers(await firestoreQueryService().readPlayerRosterByTeams([teamId], {
      firebaseFns, db,
      diagnostic:{task:'team-profile:players', module:'teamProfile', page:'teamProfile', function:'readTeamPlayers', critical:true}
    }));
    return filterAuthorizedPlayers(rows).filter(player => playerMatchesTeamIdForAnySeason(player, teamId) || rowMatchesTeamId(player, teamId));
  }

	  const criticalBase = homeDashboard ? {values:{teams:[], players:[]}} : await firestoreQueryService().settleProfileReads([
      {name:'teams', critical:true, diagnostic:teamProfileDiagnostic('teams', true), read:() => listTeams({includeArchived:true, diagnosticPage:'teamProfile'})},
      {name:'players', critical:true, diagnostic:teamProfileDiagnostic('players', true), read:() => readTeamPlayers(teamId)}
    ], {readErrors:payload.readErrors});
	  payload.collections.teams = criticalBase.values.teams.filter(team => !teamId || (team.teamId || team.id) === teamId);
	  payload.collections.players = criticalBase.values.players;
	  if(summaryOnly){
	    if(cacheKey) appDataCache.teamProfiles.set(cacheKey, {payload:cloneData(payload), loadedAt:Date.now()});
	    return payload;
	  }
	  const directCandidates = homeDashboard
	    ? ['matches','technicalTests','physicalTests','injuries']
	    : ['matches','technicalTests','physicalTests','injuries','workloads','convocations','individualReports'];
	  const directNames = directCandidates
	    .filter(canReadTeamProfileCollection);
	  const directReads = await firestoreQueryService().settleProfileReads(directNames.map(name => {
	    const critical = true;
      return {
        name, critical, diagnostic:teamProfileDiagnostic(name, critical),
        read:() => firestoreQueryService().readTeamScopedByIdOrIds(name, [teamId], {
          firebaseFns, db, diagnostic:teamProfileDiagnostic(name, critical)
        })
      };
    }), {readErrors:payload.readErrors});
	  directNames.forEach(name => { payload.collections[name] = directReads.values[name]; });
	  const matchIds = payload.collections.matches.map(row => row.matchId || row.id).filter(Boolean);
	  const latestHomeMatch = homeDashboard ? homeLatestMatch(payload.collections.matches, []) : null;
	  const latestHomeMatchId = latestHomeMatch?.row?.matchId || latestHomeMatch?.row?.id || '';
	  const medicalLinkedCandidates = homeDashboard
	    ? ['medicalAppointments','medicalFollowUps']
	    : ['injuryUpdates','medicalAppointments','rehabRoutines','medicalFollowUps'];
	  const medicalLinkedNames = medicalLinkedCandidates
	    .filter(canReadTeamProfileCollection);
    async function readOptionalMedical(name){
      const specs = [
        ['teamId', '=='],
        ['playerSnapshot.teamId', '=='], ['playerSnapshot.teamIds', 'array-contains']
      ];
      const settled = await firestoreQueryService().settleProfileReads(specs.map(([field, operator]) => ({
	        name:field, critical:true,
	        diagnostic:teamProfileDiagnostic(name, true, {field, operator, values:teamId, query:`where(${field}, ${operator}, ${JSON.stringify(teamId)})`}),
	        read:() => readWhere(name, field, operator, teamId, true)
      })), {readErrors:payload.readErrors});
      return uniqueRows(specs.flatMap(([field]) => settled.values[field] || []));
    }
	  async function readHomeMatchEvents(){
	    if(!latestHomeMatchId) return [];
	    const specs = [
	      ['teamId', '=='],
	      ['teamIds', 'array-contains']
	    ];
	    const settled = await firestoreQueryService().settleProfileReads(specs.map(([field, operator]) => ({
	      name:field, critical:true,
	      diagnostic:teamProfileDiagnostic('matchEvents', true, {field, operator, values:teamId, matchId:latestHomeMatchId}),
	      read:async () => {
	        const query = firebaseFns.query(
	          firebaseFns.collection(db, 'matchEvents'),
	          firebaseFns.where('matchId', '==', latestHomeMatchId),
	          firebaseFns.where(field, operator, teamId)
	        );
	        return docsFromSnap(await firebaseFns.getDocs(query));
	      }
	    })), {readErrors:payload.readErrors});
	    return uniqueRows(specs.flatMap(([field]) => settled.values[field] || []));
	  }
    const detailSpecs = [
      ...(canReadTeamProfileCollection('matchEvents') ? [
	        homeDashboard
	          ? {name:'homeMatchEvents', critical:true, diagnostic:teamProfileDiagnostic('matchEvents', true, {matchId:latestHomeMatchId}), read:readHomeMatchEvents}
	          : {name:'teamMatchEvents', critical:true, diagnostic:teamProfileDiagnostic('matchEvents', true), read:() => firestoreQueryService().readMatchEventsByTeams([teamId], {firebaseFns, db, diagnostic:teamProfileDiagnostic('matchEvents', true)})},
	        ...(!homeDashboard ? [{name:'matchEventsByMatch', critical:true, diagnostic:teamProfileDiagnostic('matchEvents', true, {field:'matchId', operator:'in', values:matchIds}), read:() => hasGlobalDataAccess() ? readWhereIn('matchEvents', 'matchId', matchIds, true) : Promise.resolve([])}] : [])
      ] : []),
      ...medicalLinkedNames.map(name => ({name, critical:true, diagnostic:teamProfileDiagnostic(name, true), read:() => readOptionalMedical(name)}))
    ];
    const detailReads = await firestoreQueryService().settleProfileReads(detailSpecs, {readErrors:payload.readErrors});
	  payload.collections.matchEvents = uniqueRows([...(detailReads.values.homeMatchEvents || []), ...(detailReads.values.teamMatchEvents || []), ...(detailReads.values.matchEventsByMatch || [])]);
	  if(canReadTeamProfileCollection('sessions')){
	    let cloudPresence;
	    if(homeDashboard){
	      const today = new Date();
	      today.setHours(0,0,0,0);
	      const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
	      const eligibleSession = row => rowMatchesTeamId(row, teamId)
	        && isPresenceSessionVisibleToModule(row)
	        && !isRetiredPresenceSeasonSession(row)
	        && Boolean(homeDateValue(row));
	      const localService = presenceEventsService();
	      const localEvents = (localService?.readEvents?.() || []).filter(event =>
	        localService?.teamIdsFromEvent?.(event)?.includes(teamId)
	        && !localService?.isRetiredPresenceSeasonEvent?.(event)
	      );
	      const localSessions = localEvents.map(event => ({
	        ...localService.sessionFromEvent(event),
	        __homeLocalPending:localService.isPendingEvent?.(event) === true,
	        cloudSyncedAt:event.cloudSyncedAt || ''
	      })).filter(eligibleSession);
	      const cloudSessions = await firestoreQueryService().readHomeDashboardSessionCandidates([teamId], {
	        firebaseFns, db, today:todayKey, pageSize:6, isEligible:eligibleSession,
	        diagnostic:teamProfileDiagnostic('sessions', true)
	      });
	      const mergedSessions = new Map();
	      [...cloudSessions, ...localSessions].forEach(row => {
	        const id = String(row.sessionId || row.id || '').trim();
	        if(!id) return;
	        const current = mergedSessions.get(id);
	        if(!current){ mergedSessions.set(id, row); return; }
	        const currentTime = Date.parse(current.updatedAtIso || current.updatedAt || current.createdAtIso || current.createdAt || 0) || 0;
	        const rowTime = Date.parse(row.updatedAtIso || row.updatedAt || row.createdAtIso || row.createdAt || 0) || 0;
	        if(row.__homeLocalPending || (!current.__homeLocalPending && rowTime >= currentTime)) mergedSessions.set(id, {...current, ...row});
	      });
	      const datedSessions = [...mergedSessions.values()].filter(eligibleSession).map(row => ({row, date:homeDateValue(row)}));
	      const next = datedSessions.filter(item => item.date >= today).sort((a,b) => a.date - b.date)[0]?.row || null;
	      const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
	      const last = datedSessions.filter(item => item.date < tomorrow).sort((a,b) => b.date - a.date)[0]?.row || null;
	      const selectedSessions = uniqueRows([last, next].filter(Boolean));
	      const lastSessionId = String(last?.sessionId || last?.id || '').trim();
	      const cloudAttendance = lastSessionId
	        ? await firestoreQueryService().readAttendanceForSessionByTeams(lastSessionId, [teamId], {
	            firebaseFns, db, diagnostic:teamProfileDiagnostic('attendance', true, {sessionId:lastSessionId})
	          })
	        : [];
	      const localAttendance = localEvents
	        .filter(event => String(localService.sessionIdFromEvent?.(event) || '') === lastSessionId)
	        .flatMap(event => (localService.attendanceRowsFromEvent?.(event) || []).map(row => ({
	          ...row, __homeLocalPending:localService.isPendingEvent?.(event) === true
	        })));
	      const mergedAttendance = new Map();
	      [...cloudAttendance, ...localAttendance].forEach(row => {
	        const id = String(row.attendanceId || row.id || `${row.sessionId}:${row.playerId}`).trim();
	        const current = mergedAttendance.get(id);
	        if(!current || row.__homeLocalPending) mergedAttendance.set(id, current ? {...current, ...row} : row);
	      });
	      cloudPresence = {
	        sessions:selectedSessions,
	        attendance:[...mergedAttendance.values()]
	      };
	    }else{
	      const presenceEvents = await presenceListEvents({forceRefresh:options.forceRefresh === true});
	      cloudPresence = presenceEventsService()?.collectionsFromEvents(presenceEvents) || {sessions:[], attendance:[]};
	    }
	    payload.collections.sessions = uniqueRows((cloudPresence.sessions || []).filter(row => rowMatchesTeamId(row, teamId)));
	    const sessionIds = new Set(payload.collections.sessions.map(row => row.sessionId || row.id).filter(Boolean));
	    payload.collections.attendance = uniqueRows((cloudPresence.attendance || []).filter(row => rowMatchesTeamId(row, teamId) || sessionIds.has(row.sessionId)));
	  }
	  medicalLinkedNames.forEach(name => { payload.collections[name] = detailReads.values[name] || []; });
  if(cacheKey) appDataCache.teamProfiles.set(cacheKey, {payload:cloneData(payload), loadedAt:Date.now()});
  return payload;
  });
}
function csvEscape(v){
  const s = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? '');
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g,'""')}"` : s;
}
function centralPayloadToCsv(payload){
  const rows = [['collection','id','playerId','teamId','matchId','sessionId','date','name','category','type','value']];
  Object.entries(payload.collections || {}).forEach(([collection, docs]) => {
    docs.forEach(doc => rows.push([
      collection, doc.id || '', doc.playerId || '', doc.teamId || '', doc.matchId || '', doc.sessionId || '',
      doc.date || doc.createdAtIso || doc.updatedAtIso || '', doc.displayName || doc.name || doc.theme || doc.action || '',
      doc.categorie || doc.category || doc.subCategory || '', doc.type || doc.status || '', JSON.stringify(doc)
    ]));
  });
  return rows.map(row => row.map(csvEscape).join(';')).join('\n');
}
async function exportCentralFirestore(format){
  if(!guardGlobalDataExportAction()) return;
  try{
    const payload = await readCentralFirestoreExport();
    if(format === 'csv') downloadText(centralPayloadToCsv(payload), 'coachpulse_firebase_centralise.csv', 'text/csv;charset=utf-8');
    else exportJson(payload, 'coachpulse_firebase_centralise.json');
  }catch(e){ notifyError('Export Firebase impossible : '+cleanError(e)); }
}
const IMPORT_STATUS_CODES = new Set(['P','R','ANJ','AJ','M','B','PO','D','D2']);
const IMPORT_FIELD_ALIASES = {
  fullName:['joueuse','joueur','nom complet','nom prenom','nom prénom','athlete','athlète','player','player name','licencie','licencié'],
  nom:['nom','last name','surname','name'],
  prenom:['prenom','prénom','first name','firstname'],
  categorie:['categorie','catégorie','category','cat','groupe age','groupe âge'],
  subCategory:['sous categorie','sous catégorie','sub category','subcategory','age','u'],
  team:['equipe','équipe','team','groupe','collectif'],
  poste:['poste','position','role terrain','rôle terrain'],
  birth:['date naissance','date de naissance','naissance','birth','birthday','dob'],
  photo:['photo','image','avatar'],
  date:['date','jour','day','session date','date seance','date séance','date test'],
  status:['statut','presence','présence','etat','état','code','absence'],
  minutes:['minutes','temps','duree','durée','charge','volume'],
  sessionType:['type seance','type séance','type','nature'],
  theme:['theme','thème','contenu','objectif','seance','séance'],
  testType:['test','type test','test type','atelier','exercice'],
  value:['valeur','resultat','résultat','score','performance','mesure'],
  season:['saison','season']
};
function normalizeImportText(v){
  return String(v ?? '').replace(/\u00a0/g,' ').trim().replace(/\s+/g,' ');
}
function normalizeImportKey(v){
  return normalizeImportText(v).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[_/.-]+/g,' ').replace(/\s+/g,' ').trim();
}
function detectImportField(header){
  const key = normalizeImportKey(header);
  for(const [field, aliases] of Object.entries(IMPORT_FIELD_ALIASES)){
    if(aliases.some(a => key === normalizeImportKey(a))) return field;
  }
  for(const [field, aliases] of Object.entries(IMPORT_FIELD_ALIASES)){
    if(aliases.some(a => {
      const aliasKey = normalizeImportKey(a);
      return aliasKey.length > 3 && key.includes(aliasKey);
    })) return field;
  }
  if(parseImportDate(header)) return 'dateColumn';
  return '';
}
function normalizeSubCategory(value){
  const txt = normalizeImportText(value).toUpperCase().replace('SÉNIORS','SENIORS');
  if(txt.includes('R1') || txt.includes('SENIORS')) return 'SENIORS';
  const n = Number((txt.match(/\d+/)||[])[0] || 0);
  return n ? `U${n}` : txt;
}
function normalizeImportCategory(value){
  const sub = normalizeSubCategory(value);
  if(sub === 'SENIORS' || sub === 'R1') return 'SENIORS';
  const n = Number((sub.match(/\d+/)||[])[0] || 0);
  if(!n) return normalizeImportText(value);
  if(n <= 7) return 'U7';
  if(n <= 9) return 'U9';
  if(n <= 11) return 'U11';
  if(n <= 14) return 'U13';
  if(n <= 16) return 'U16';
  return 'U19';
}
function splitImportName(row){
  const full = normalizeImportText(row.fullName || row.joueuse || row.player || '');
  let nom = normalizeImportText(row.nom || '');
  let prenom = normalizeImportText(row.prenom || '');
  if((!nom || !prenom) && full){
    const bits = full.split(/\s+/).filter(Boolean);
    const upperPrefix = [];
    while(bits.length && bits[0] === bits[0].toUpperCase() && !/-/.test(bits[0])) upperPrefix.push(bits.shift());
    if(upperPrefix.length && bits.length){ nom = nom || upperPrefix.join(' '); prenom = prenom || bits.join(' '); }
    else { nom = nom || bits.slice(0,-1).join(' '); prenom = prenom || bits.slice(-1).join(' '); }
  }
  return {nom:nom.toUpperCase(), prenom};
}
function parseImportDate(value){
  const raw = normalizeImportText(value);
  if(!raw) return '';
  if(typeof value === 'number'){
    const date = new Date(Math.round((value - 25569) * 86400 * 1000));
    return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0,10);
  }
  const iso = raw.match(/\b(20\d{2}|19\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if(iso) return `${iso[1]}-${String(iso[2]).padStart(2,'0')}-${String(iso[3]).padStart(2,'0')}`;
  const fr = raw.match(/\b(\d{1,2})[/-](\d{1,2})[/-]((?:20|19)?\d{2})\b/);
  if(fr){
    const year = fr[3].length === 2 ? `20${fr[3]}` : fr[3];
    return `${year}-${String(fr[2]).padStart(2,'0')}-${String(fr[1]).padStart(2,'0')}`;
  }
  return '';
}
function parseImportNumber(value){
  const txt = normalizeImportText(value).replace(',','.');
  if(!txt || /[a-zA-Z]/.test(txt.replace(/[eE]/g,''))) return null;
  const n = Number(txt);
  return Number.isFinite(n) ? n : null;
}
function parseCsvRows(text){
  const sample = text.slice(0,2000);
  const delimiter = (sample.match(/;/g)||[]).length >= (sample.match(/,/g)||[]).length ? ';' : ',';
  const rows = [];
  let row = [], cell = '', quoted = false;
  for(let i=0;i<text.length;i++){
    const c = text[i], next = text[i+1];
    if(c === '"' && quoted && next === '"'){ cell += '"'; i++; continue; }
    if(c === '"'){ quoted = !quoted; continue; }
    if(c === delimiter && !quoted){ row.push(cell); cell=''; continue; }
    if((c === '\n' || c === '\r') && !quoted){
      if(c === '\r' && next === '\n') i++;
      row.push(cell); rows.push(row); row=[]; cell=''; continue;
    }
    cell += c;
  }
  if(cell || row.length){ row.push(cell); rows.push(row); }
  return tableRowsToObjects(rows);
}
function tableRowsToObjects(rows){
  const clean = rows.filter(r => (r || []).some(c => normalizeImportText(c)));
  if(!clean.length) return [];
  const headers = clean[0].map((h,i) => normalizeImportText(h) || `colonne_${i+1}`);
  return clean.slice(1).map((r,idx) => {
    const obj = {__rowNumber:idx+2};
    headers.forEach((h,i) => obj[h] = normalizeImportText(r[i]));
    return obj;
  });
}
function xmlText(node){ return node ? node.textContent || '' : ''; }
function columnIndex(ref){
  const letters = String(ref||'').replace(/[^A-Z]/gi,'').toUpperCase();
  let n = 0; for(const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64;
  return Math.max(0,n-1);
}
async function inflateZipBytes(bytes, method){
  if(method === 0) return bytes;
  if(method !== 8 || !('DecompressionStream' in window)) throw new Error('Lecture XLSX non disponible sur ce navigateur. Utilise CSV si besoin.');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function unzipEntries(buffer){
  const data = new Uint8Array(buffer), view = new DataView(buffer);
  let eocd = -1;
  for(let i=data.length-22;i>=0 && i>data.length-66000;i--){ if(view.getUint32(i,true) === 0x06054b50){ eocd=i; break; } }
  if(eocd < 0) throw new Error('Fichier XLSX illisible.');
  const total = view.getUint16(eocd+10,true), cdOffset = view.getUint32(eocd+16,true);
  const entries = {};
  let ptr = cdOffset;
  for(let i=0;i<total;i++){
    if(view.getUint32(ptr,true) !== 0x02014b50) break;
    const method = view.getUint16(ptr+10,true), compSize = view.getUint32(ptr+20,true);
    const nameLen = view.getUint16(ptr+28,true), extraLen = view.getUint16(ptr+30,true), commentLen = view.getUint16(ptr+32,true);
    const localOffset = view.getUint32(ptr+42,true);
    const name = new TextDecoder().decode(data.slice(ptr+46, ptr+46+nameLen));
    const localNameLen = view.getUint16(localOffset+26,true), localExtraLen = view.getUint16(localOffset+28,true);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    entries[name] = {method, bytes:data.slice(start,start+compSize)};
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  const output = {};
  for(const [name, entry] of Object.entries(entries)) output[name] = new TextDecoder().decode(await inflateZipBytes(entry.bytes, entry.method));
  return output;
}
async function parseXlsxRows(file){
  const entries = await unzipEntries(await file.arrayBuffer());
  const parser = new DOMParser();
  const shared = [];
  if(entries['xl/sharedStrings.xml']){
    parser.parseFromString(entries['xl/sharedStrings.xml'],'application/xml').querySelectorAll('si').forEach(si => shared.push([...si.querySelectorAll('t')].map(xmlText).join('')));
  }
  const sheetName = Object.keys(entries).find(k => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
  if(!sheetName) throw new Error('Aucune feuille Excel détectée.');
  const doc = parser.parseFromString(entries[sheetName],'application/xml');
  const rows = [];
  doc.querySelectorAll('sheetData row').forEach(rowNode => {
    const row = [];
    rowNode.querySelectorAll('c').forEach(c => {
      const idx = columnIndex(c.getAttribute('r'));
      let value = '';
      if(c.getAttribute('t') === 's') value = shared[Number(xmlText(c.querySelector('v')))] || '';
      else if(c.getAttribute('t') === 'inlineStr') value = xmlText(c.querySelector('is t'));
      else value = xmlText(c.querySelector('v'));
      row[idx] = value;
    });
    rows.push(row);
  });
  return tableRowsToObjects(rows);
}
async function parseImportFile(file){
  const name = file.name.toLowerCase();
  if(name.endsWith('.csv')) return parseCsvRows(await file.text());
  if(name.endsWith('.json')){
    const data = JSON.parse(await file.text());
    if(Array.isArray(data)) return data;
    if(Array.isArray(data.players)) return data.players;
    if(data.collections) return Object.entries(data.collections).flatMap(([collection, docs]) => (docs || []).map(d => ({...d, __collection:collection})));
    return Object.values(data).flat().filter(v => v && typeof v === 'object');
  }
  if(name.endsWith('.xlsx')) return parseXlsxRows(file);
  throw new Error('Format non supporté. Utilise .xlsx, .csv ou .json.');
}
function mappedImportRow(row){
  const out = {raw:row, fields:{}, extras:{}};
  Object.entries(row || {}).forEach(([header,value]) => {
    if(header.startsWith('__')) return;
    const field = detectImportField(header);
    if(field) out.fields[field] = out.fields[field] || value;
    else out.extras[header] = value;
  });
  return out;
}
function buildImportPlan(rows, options={}){
  const plan = {source:options.source || 'Import fichier', columns:[], recognized:[], ignored:[], players:new Map(), teams:new Map(), sessions:new Map(), attendance:new Map(), technicalTests:new Map(), physicalTests:new Map(), potentialDuplicates:[]};
  const columns = new Set();
  rows.forEach(row => Object.keys(row || {}).filter(k => !k.startsWith('__')).forEach(k => columns.add(k)));
  plan.columns = [...columns].map(header => ({header, field:detectImportField(header) || 'non reconnu'}));
  plan.recognized = plan.columns.filter(c => c.field !== 'non reconnu');
  rows.forEach((row, idx) => {
    const mapped = mappedImportRow(row);
    const f = mapped.fields;
    const names = splitImportName({...f, fullName:f.fullName});
    const subCategory = normalizeSubCategory(f.subCategory || f.categorie || f.team || '');
    const categorie = normalizeImportCategory(f.categorie || subCategory || f.team || '');
    const date = parseImportDate(f.date);
    if(!names.nom && !names.prenom){ plan.ignored.push({row:row.__rowNumber || idx+1, reason:'joueuse non détectée'}); return; }
    const player = normalizePlayer({nom:names.nom, prenom:names.prenom, categorie, subCategory, team:f.team || normalizeTeamFromCategory(categorie), birth:parseImportDate(f.birth) || f.birth || '', photo:f.photo || '', poste:f.poste || '', source:plan.source});
    addDoc(plan,'players',player.playerId,{...player, poste:f.poste || '', importSource:plan.source});
    addDoc(plan,'teams',player.teamId,{teamId:player.teamId,name:player.team,category:player.categorie,source:'Import'});
    const status = normalizeImportText(f.status).toUpperCase();
    if(IMPORT_STATUS_CODES.has(status) || f.minutes || f.theme || f.sessionType){
      const sessionId = stableFirestoreId('session', date || 'date-inconnue', f.theme || f.sessionType || 'seance', player.teamId);
      addDoc(plan,'sessions',sessionId,{sessionId,date,type:f.sessionType || 'Séance',theme:f.theme || 'Import présence',team:player.team,teamId:player.teamId,categories:[player.categorie].filter(Boolean),source:plan.source});
      addDoc(plan,'attendance',stableFirestoreId('attendance',sessionId,player.playerId),{attendanceId:stableFirestoreId('attendance',sessionId,player.playerId),sessionId,playerId:player.playerId,date,status:status || 'P',minutes:Number(f.minutes || 0),note:'',source:plan.source});
    }
    Object.entries(mapped.extras).forEach(([header,value]) => {
      const val = normalizeImportText(value);
      if(!val) return;
      const headerDate = parseImportDate(header);
      const upper = val.toUpperCase();
      if(headerDate && IMPORT_STATUS_CODES.has(upper)){
        const sessionId = stableFirestoreId('session', headerDate, 'presence', player.teamId);
        addDoc(plan,'sessions',sessionId,{sessionId,date:headerDate,type:'Séance',theme:'Import présence',team:player.team,teamId:player.teamId,categories:[player.categorie].filter(Boolean),source:plan.source});
        addDoc(plan,'attendance',stableFirestoreId('attendance',sessionId,player.playerId),{attendanceId:stableFirestoreId('attendance',sessionId,player.playerId),sessionId,playerId:player.playerId,date:headerDate,status:upper,minutes:0,note:'',source:plan.source});
      }
      const num = parseImportNumber(val);
      const h = normalizeImportKey(header);
      const looksTechnical = /(jongle|pied|tete|tête|conduite|passe|technique|max_|reg_|mouv_)/.test(h);
      const looksPhysical = /(vitesse|sprint|endurance|vma|force|detente|détente|agilite|agilité|physique)/.test(h);
      if(num !== null && (looksTechnical || looksPhysical)){
        const collection = looksPhysical ? 'physicalTests' : 'technicalTests';
        const testId = stableFirestoreId(collection, player.playerId, date || 'date-inconnue', header);
        addDoc(plan,collection,testId,{testId,playerId:player.playerId,playerName:player.displayName,date,season:f.season || '',categorie:player.categorie,subCategory:player.subCategory,testType:header,value:num,source:plan.source});
      }
    });
    if(f.testType && f.value){
      const num = parseImportNumber(f.value);
      if(num !== null){
        const testId = stableFirestoreId('technicalTests', player.playerId, date || 'date-inconnue', f.testType);
        addDoc(plan,'technicalTests',testId,{testId,playerId:player.playerId,playerName:player.displayName,date,season:f.season || '',categorie:player.categorie,subCategory:player.subCategory,testType:f.testType,value:num,source:plan.source});
      }
    }
  });
  return plan;
}
async function existingPlayersIndex(){
  const byId = new Map(), byKey = new Map(), byPerson = new Map();
  const indexPlayer = player => {
    const id = player.playerId || player.id;
    if(!id) return;
    const p = {...player, playerId:id};
    byId.set(id, p);
    byKey.set(stableFirestoreId(p.nom, p.prenom, p.categorie, p.subCategory, p.birth || p.dateNaissance || ''), p);
    byKey.set(stableFirestoreId(p.nom, p.prenom, p.categorie, p.subCategory), p);
    byPerson.set(stableFirestoreId('person', p.nom, p.prenom, p.birth || p.dateNaissance || ''), p);
    byPerson.set(stableFirestoreId('person', p.nom, p.prenom), p);
  };
  if(db && currentUser){
    const snap = await firebaseFns.getDocs(firebaseFns.collection(db, 'players'));
    snap.forEach(docSnap => {
      indexPlayer({id:docSnap.id, playerId:docSnap.id, ...docSnap.data()});
    });
  }
  parseStoredJson('coachpulse:centralPlayers', []).forEach(p => {
    indexPlayer(p);
  });
  return {byId, byKey, byPerson};
}
function findExistingPlayerForImport(existing, player){
  const keyBirth = stableFirestoreId(player.nom, player.prenom, player.categorie, player.subCategory, player.birth || player.dateNaissance || '');
  const key = stableFirestoreId(player.nom, player.prenom, player.categorie, player.subCategory);
  const personBirth = stableFirestoreId('person', player.nom, player.prenom, player.birth || player.dateNaissance || '');
  const person = stableFirestoreId('person', player.nom, player.prenom);
  return existing.byId.get(player.playerId) || existing.byKey.get(keyBirth) || existing.byKey.get(key) || existing.byPerson.get(personBirth) || existing.byPerson.get(person);
}
function importedDocAccessIssue(collection, doc={}){
  if(hasGlobalDataAccess()) return '';
  if(collection === 'players') return canAccessPlayerRecord(doc) ? '' : `joueuse hors périmètre (${doc.displayName || doc.playerId || doc.id || 'sans nom'})`;
  if(collection === 'teams') return canAccessTeamId(doc.teamId || doc.id) ? '' : `équipe hors périmètre (${doc.name || doc.teamId || doc.id || 'sans nom'})`;
  if(collection === 'staff_members' || collection === 'settings' || collection === 'changeLogs') return 'collection réservée aux administrateurs complets';
  if(collection === 'syncLogs') return '';
  return canAccessRecord(doc) ? '' : `document ${collection} hors périmètre (${doc.id || doc.playerId || doc.teamId || 'sans identifiant'})`;
}
function validateImportDocsAccess(docs){
  if(hasGlobalDataAccess()) return;
  const issues = [];
  Object.entries(docs || {}).forEach(([collection, rows]) => {
    (rows instanceof Map ? [...rows.values()] : []).forEach(doc => {
      const issue = importedDocAccessIssue(collection, doc);
      if(issue) issues.push(issue);
    });
  });
  if(issues.length){
    throw new Error(`Import bloqué : ${issues.slice(0, 5).join(' · ')}${issues.length > 5 ? ` · +${issues.length - 5} autre(s)` : ''}`);
  }
}
const PLAYER_IMPORT_AUTHORITATIVE_FIELDS = new Set(['categorie','subCategory','team','teamId','birth','dateNaissance','photo','foot','poste']);
function mergePlayerForImport(existing, incoming){
  const out = {}, changes = {};
  Object.entries(incoming).forEach(([k,v]) => {
    if(v === '' || v == null || ['id','playerId','updatedAt','updatedBy','updatedByEmail'].includes(k)) return;
    const current = existing[k];
    const isEmpty = current == null || current === '' || (Array.isArray(current) && !current.length);
    const isAuthoritative = PLAYER_IMPORT_AUTHORITATIVE_FIELDS.has(k);
    if((isAuthoritative || isEmpty) && String(current ?? '') !== String(v ?? '')){
      out[k] = v; changes[k] = v;
    }
  });
  return {out, changes};
}
async function analyzeImportAgainstFirestore(plan){
  const existing = await existingPlayersIndex();
  const report = {created:0, updated:0, unchanged:0, potentialDuplicates:0, ignored:plan.ignored.length, details:[]};
  plan.players.forEach(player => {
    const found = findExistingPlayerForImport(existing, player);
    if(found){
      const merged = mergePlayerForImport(found, player);
      if(Object.keys(merged.changes).length){ report.updated++; report.details.push({type:'mise à jour', player:player.displayName, fields:Object.keys(merged.changes)}); }
      else { report.unchanged++; report.details.push({type:'inchangé', player:player.displayName}); }
      if((found.playerId || found.id) !== player.playerId) report.potentialDuplicates++;
    }else{
      report.created++; report.details.push({type:'création', player:player.displayName});
    }
  });
  return report;
}
async function commitImportPlan(plan){
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const service = playersService();
  const existing = await existingPlayersIndex();
  const docs = Object.fromEntries(FIRESTORE_COLLECTIONS.map(c => [c,new Map()]));
  const playerIdMap = new Map();
  const resolvedPlayers = new Map();
  plan.players.forEach(player => {
    const found = findExistingPlayerForImport(existing, player);
    if(found){
      const foundId = found.playerId || found.id;
      playerIdMap.set(player.playerId, foundId);
      resolvedPlayers.set(foundId, {...found, playerId:foundId, id:foundId});
      const merged = mergePlayerForImport(found, player);
      if(Object.keys(merged.out).length) addDoc(docs,'players',foundId,{...merged.out, playerId:foundId, teamId:merged.out.teamId || found.teamId || player.teamId || '', teamIds:merged.out.teamIds || found.teamIds || player.teamIds || [], lastImportSource:plan.source});
    }else{
      playerIdMap.set(player.playerId, player.playerId);
      resolvedPlayers.set(player.playerId, player);
      addDoc(docs,'players',player.playerId,{...player, createdFromImport:true});
    }
  });
  function applySeasonSnapshot(doc={}){
    const player = resolvedPlayers.get(doc.playerId);
    const season = doc.season || doc.saison || seasonFromDate(doc.date || new Date());
    const snap = player ? playerSeasonSnapshot(player, season) : null;
    const teamIds = snap ? [...new Set([snap.teamId, doc.teamId, ...(Array.isArray(snap.teamIds) ? snap.teamIds : []), ...(Array.isArray(doc.teamIds) ? doc.teamIds : [])].filter(Boolean))] : (Array.isArray(doc.teamIds) ? doc.teamIds : []);
    return snap ? {...doc, season, categorie:snap.categorie || doc.categorie || '', subCategory:snap.subCategory || doc.subCategory || doc.sousCategorie || '', sousCategorie:snap.subCategory || doc.sousCategorie || doc.subCategory || '', team:snap.team || doc.team || '', teamId:snap.teamId || doc.teamId || teamIds[0] || '', teamIds, playerSnapshot:{...(doc.playerSnapshot || {}), playerId:doc.playerId || '', teamId:snap.teamId || doc.teamId || '', teamIds}} : doc;
  }
  function remapImportedDoc(collection, doc={}){
    const resolvedPlayerId = playerIdMap.get(doc.playerId) || doc.playerId || '';
    let out = applySeasonSnapshot({...doc, playerId:resolvedPlayerId});
    if(collection === 'attendance'){
      out.attendanceId = stableFirestoreId('attendance', out.sessionId, resolvedPlayerId);
      out.id = out.attendanceId;
    }
    if(collection === 'technicalTests' || collection === 'physicalTests'){
      const testName = out.testName || out.testType || 'test';
      out.testId = stableFirestoreId(collection, resolvedPlayerId, out.date || 'date-inconnue', testName);
      out.id = out.testId;
    }
    return out;
  }
  ['teams','sessions','attendance','technicalTests','physicalTests'].forEach(collection => {
    plan[collection].forEach(doc => {
      const clean = ['attendance','technicalTests','physicalTests'].includes(collection) ? remapImportedDoc(collection, doc) : doc;
      addDoc(docs,collection,clean.id || clean.attendanceId || clean.testId || clean.sessionId || clean.teamId,clean);
    });
  });
  validateImportDocsAccess(docs);
  const count = await pushCentralDocsToFirestore(docs);
  await pullCentralPlayersToLocal(false).catch(()=>{});
  return count;
}
async function importPlayerRowsToFirestore(rows, options={}){
  const plan = buildImportPlan(rows, {source:options.source || 'Import Excel/CSV/JSON'});
  if(options.dryRun) return analyzeImportAgainstFirestore(plan);
  if(hasGlobalDataAccess()) await exportCentralFirestore('json');
  return commitImportPlan(plan);
}
let importUiState = {file:null, rows:[], plan:null, report:null};
function openImportModal(){
  if(!requireAuth()) return setLocked(true);
  if(!guardAdminAction('Import / Base est réservé aux administrateurs.')) return;
  $('#importModal')?.classList.add('open');
  renderImportSummary();
}
function closeImportModal(){ $('#importModal')?.classList.remove('open'); }
const IMPORT_COLLECTION_LABELS = {
  players:'Joueuses',
  sessions:'Séances',
  attendance:'Présences',
  technicalTests:'Tests techniques',
  physicalTests:'Tests physiques',
  ignored:'Lignes ignorées'
};
const IMPORT_FIELD_LABELS = {
  fullName:'Nom complet',
  nom:'Nom',
  prenom:'Prénom',
  categorie:'Catégorie',
  subCategory:'Sous-catégorie',
  team:'Équipe',
  poste:'Poste',
  birth:'Date de naissance',
  photo:'Photo',
  date:'Date',
  status:'Statut',
  minutes:'Minutes',
  sessionType:'Type de séance',
  theme:'Thème',
  testType:'Type de test',
  value:'Valeur',
  season:'Saison',
  dateColumn:'Date de présence',
  'non reconnu':'Non reconnu'
};
const IMPORT_HEADER_LABELS = {
  nom:'Nom',
  prenom:'Prénom',
  categorie:'Catégorie',
  subCategory:'Sous-catégorie',
  team:'Équipe',
  birth:'Date de naissance',
  photo:'Photo',
  poste:'Poste',
  season:'Saison'
};
function importLabel(map, key){ return map[key] || key; }
function importPreviewValue(header, value){
  if(header === 'photo') return value ? 'Photo intégrée' : 'Aucune photo';
  return value ?? '';
}
function renderImportSummary(){
  const box = $('#importSummary'), preview = $('#importPreview'), report = $('#importReport');
  if(!box || !preview || !report) return;
  const plan = importUiState.plan;
  if(!plan){
    box.innerHTML = '<div class="import-empty">Aucun fichier analysé.</div>';
    preview.innerHTML = '';
    report.innerHTML = '';
    return;
  }
  const counts = {players:plan.players.size,sessions:plan.sessions.size,attendance:plan.attendance.size,technicalTests:plan.technicalTests.size,physicalTests:plan.physicalTests.size,ignored:plan.ignored.length};
  box.innerHTML = Object.entries(counts).map(([k,v]) => `<div><b>${v}</b><span>${escapeHtml(importLabel(IMPORT_COLLECTION_LABELS,k))}</span></div>`).join('');
  const cols = plan.columns.map(c => `<span class="${c.field==='non reconnu'?'bad':''}">${escapeHtml(importLabel(IMPORT_HEADER_LABELS,c.header))} → ${escapeHtml(importLabel(IMPORT_FIELD_LABELS,c.field))}</span>`).join('');
  const sample = importUiState.rows.slice(0,8);
  const headers = Object.keys(sample[0] || {}).filter(k => !k.startsWith('__')).slice(0,8);
  preview.innerHTML = `<h3>Colonnes détectées</h3><div class="import-columns">${cols || 'Aucune colonne'}</div><h3>Aperçu</h3><div class="table-wrap"><table class="staff-table"><thead><tr>${headers.map(h=>`<th>${escapeHtml(importLabel(IMPORT_HEADER_LABELS,h))}</th>`).join('')}</tr></thead><tbody>${sample.map(r=>`<tr>${headers.map(h=>`<td>${escapeHtml(importPreviewValue(h,r[h]))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  const r = importUiState.report;
  report.innerHTML = r ? `<h3>Simulation</h3><p><b>${r.created}</b> créations · <b>${r.updated}</b> mises à jour · <b>${r.unchanged}</b> inchangées · <b>${r.potentialDuplicates}</b> doublons potentiels · <b>${r.ignored}</b> lignes ignorées</p>` : '<p class="admin-note">Lance une simulation avant import réel.</p>';
}
async function handleImportFileSelected(e){
  const file = e.target.files?.[0]; if(!file) return;
  try{
    importUiState = {file, rows:await parseImportFile(file), plan:null, report:null};
    importUiState.plan = buildImportPlan(importUiState.rows, {source:file.name});
    $('#importSourceName').textContent = `${file.name} · ${importUiState.rows.length} lignes détectées`;
    renderImportSummary();
  }catch(err){ notifyError('Lecture impossible : '+cleanError(err)); }
}
async function simulateImport(){
  if(!importUiState.plan) return notifyWarning('Choisis d’abord un fichier.');
  try{ importUiState.report = await analyzeImportAgainstFirestore(importUiState.plan); renderImportSummary(); }
  catch(e){ notifyError('Simulation impossible : '+cleanError(e)); }
}
async function commitImport(){
  if(!importUiState.plan) return notifyWarning('Choisis d’abord un fichier.');
  if(!importUiState.report) return notifyWarning('Lance d’abord la simulation.');
  if(!confirm(`Importer dans Firebase ?\nCréations prévues : ${importUiState.report.created}\nMises à jour prévues : ${importUiState.report.updated}\nLignes ignorées : ${importUiState.report.ignored}\n\nAucune suppression automatique ne sera faite.`)) return;
  try{
    if(hasGlobalDataAccess()) await exportCentralFirestore('json');
    const count = await commitImportPlan(importUiState.plan);
    notifySuccess(`Import terminé : ${count} documents préparés/actualisés dans Firebase.`);
    await simulateImport();
  }catch(e){ notifyError('Import impossible : '+cleanError(e)); }
}
function normalizeDataHubPlayer(item, meta={}){
  const p = normalizePlayer({
    nom:item.nom, prenom:item.prenom, fullName:item.fullName || item.joueuse,
    categorie:item.categorie, subCategory:item.sousCategorie || item.subCategory,
    team:item.equipe || item.team, birth:item.dateNaissance || item.birth,
    photo:item.photo, poste:item.poste, source:meta.fileName || item.source || 'Data Hub'
  });
  return {...p, teamIds:[...new Set([p.teamId, ...(Array.isArray(p.teamIds) ? p.teamIds : [])].filter(Boolean))], poste:item.poste || '', dateNaissance:item.dateNaissance || p.birth || '', connector:item.connector || 'fichesJoueuses'};
}
function hubPlayerDiff(existing={}, incoming={}){
  const changes = {};
  ['nom','prenom','displayName','categorie','subCategory','team','teamId','poste','birth','dateNaissance','photo','status'].forEach(key => {
    const value = incoming[key];
    if(value === '' || value == null) return;
    if(existing[key] == null || existing[key] === '' || String(existing[key]) !== String(value)) changes[key] = value;
  });
  return changes;
}
function normalizeDataHubSession(item, meta={}){
  const date = item.date || '';
  const categorie = item.categorie || '';
  const subCategory = item.sousCategorie || item.subCategory || '';
  const team = item.equipe || item.team || '';
  const teamId = item.teamId || teamsService()?.canonicalTeamId?.(team || categorie || subCategory) || (team || categorie || subCategory ? stableFirestoreId('team', team || categorie || subCategory) : '');
  const theme = item.theme || 'Import présence';
  const sessionId = item.sessionId || stableFirestoreId('session', date || 'date-inconnue', theme, teamId || categorie, subCategory);
  return {
    sessionId, id:sessionId, date, categorie, subCategory, categories:[categorie].filter(Boolean),
    team, teamId, teamIds:teamId ? [teamId] : [],
    theme, type:item.sessionType || item.typeSeance || 'Séance', duration:Number(item.duration || 0),
    source:meta.fileName || item.source || 'Data Hub'
  };
}
function normalizeDataHubAttendance(item, meta={}){
  const attendanceId = item.attendanceId || stableFirestoreId('attendance', item.sessionId, item.playerId);
  return {
    attendanceId, id:attendanceId, sessionId:item.sessionId || '', playerId:item.playerId || '',
    date:item.date || '', status:item.status || '', duration:Number(item.duration || 0),
    minutes:Number(item.duration || item.minutes || 0), charge:Number(item.charge || item.duration || 0),
    source:meta.fileName || item.source || 'Data Hub'
  };
}
function resolveDataHubPlayerRef(existing, item={}){
  if(!existing) return null;
  const direct = item.playerId ? existing.byId?.get(item.playerId) : null;
  if(direct) return direct;
  const nameKey = value => String(value || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
  const fullNameKey = nameKey(item.fullName || item.playerName || item.joueuse);
  if(fullNameKey && existing.byId){
    const foundByFullName = [...existing.byId.values()].find(player => {
      const names = [
        player.displayName,
        player.playerName,
        `${player.nom || ''} ${player.prenom || ''}`,
        `${player.prenom || ''} ${player.nom || ''}`
      ].map(nameKey);
      return names.includes(fullNameKey);
    });
    if(foundByFullName) return foundByFullName;
  }
  const names = splitImportName({
    nom:item.nom,
    prenom:item.prenom,
    fullName:item.fullName || item.playerName || item.joueuse
  });
  const candidates = [
    stableFirestoreId('person', names.nom, names.prenom, item.birth || item.dateNaissance || ''),
    stableFirestoreId('person', names.nom, names.prenom)
  ].filter(Boolean);
  return candidates.map(key => existing.byPerson?.get(key)).find(Boolean) || null;
}
function normalizeDataHubTest(item, meta={}, existing=null){
  const collection = item.type === 'physicalTest' ? 'physicalTests' : 'technicalTests';
  const linkedPlayer = resolveDataHubPlayerRef(existing, item);
  const linkedPlayerId = linkedPlayer?.playerId || linkedPlayer?.id || item.playerId || '';
  const date = item.date || '';
  const season = item.season || (date ? seasonFromDate(date) : '');
  const testId = item.testId && !linkedPlayerId ? item.testId : stableFirestoreId(item.type || 'test', linkedPlayerId || item.playerId, date || 'date-inconnue', item.testName || 'test');
  const playerName = linkedPlayer?.displayName || item.playerName || [item.prenom, item.nom].filter(Boolean).join(' ').trim();
  return {
    collection,
    testId, id:testId, playerId:linkedPlayerId, playerName,
    date, season, categorie:item.categorie || linkedPlayer?.categorie || '',
    subCategory:item.sousCategorie || item.subCategory || linkedPlayer?.subCategory || '', testName:item.testName || item.testType || '',
    testType:item.testName || item.testType || '', value:item.value ?? '', unit:item.unit || '',
    playerSnapshot:linkedPlayer ? {
      playerId:linkedPlayerId,
      nom:linkedPlayer.nom || '',
      prenom:linkedPlayer.prenom || '',
      displayName:playerName,
      categorie:linkedPlayer.categorie || '',
      subCategory:linkedPlayer.subCategory || '',
      team:linkedPlayer.team || '',
      teamId:linkedPlayer.teamId || '',
      teamIds:Array.isArray(linkedPlayer.teamIds) ? linkedPlayer.teamIds : [linkedPlayer.teamId].filter(Boolean),
      photo:linkedPlayer.photo || ''
    } : undefined,
    source:meta.fileName || item.source || 'Data Hub'
  };
}
function buildDataHubPlayerIdMap(items=[], existing){
  const map = new Map();
  items.filter(item => item.type === 'player').forEach(item => {
    const player = normalizeDataHubPlayer(item, {});
    const found = findExistingPlayerForImport(existing, player);
    map.set(player.playerId, found ? (found.playerId || found.id) : player.playerId);
  });
  return map;
}
function buildDataHubPlayerMap(items=[], existing){
  const map = new Map();
  existing?.byId?.forEach(player => {
    const id = player.playerId || player.id;
    if(id) map.set(id, {...player, playerId:id, id});
  });
  items.filter(item => item.type === 'player').forEach(item => {
    const player = normalizeDataHubPlayer(item, {});
    const found = findExistingPlayerForImport(existing, player);
    const resolved = found ? {...found, playerId:found.playerId || found.id, id:found.playerId || found.id} : player;
    map.set(player.playerId, resolved);
    map.set(resolved.playerId || resolved.id, resolved);
  });
  return map;
}
function resolveDataHubPlayerId(playerId, playerIdMap){
  return playerIdMap.get(playerId) || playerId || '';
}
function applyDataHubSeasonSnapshot(doc={}, playerMap){
  const player = playerMap.get(doc.playerId);
  const season = doc.season || doc.saison || seasonFromDate(doc.date || new Date());
  const snap = player ? playerSeasonSnapshot(player, season) : null;
  const teamIds = snap ? [...new Set([snap.teamId, doc.teamId, ...(Array.isArray(snap.teamIds) ? snap.teamIds : []), ...(Array.isArray(doc.teamIds) ? doc.teamIds : [])].filter(Boolean))] : (Array.isArray(doc.teamIds) ? doc.teamIds : []);
  return snap ? {...doc, season, categorie:snap.categorie || doc.categorie || '', subCategory:snap.subCategory || doc.subCategory || doc.sousCategorie || '', sousCategorie:snap.subCategory || doc.sousCategorie || doc.subCategory || '', team:snap.team || doc.team || '', teamId:snap.teamId || doc.teamId || teamIds[0] || '', teamIds, playerSnapshot:{...(doc.playerSnapshot || {}), teamId:snap.teamId || doc.playerSnapshot?.teamId || doc.teamId || '', teamIds}} : doc;
}
function remapDataHubAttendance(item, meta, playerIdMap, playerMap){
  const base = normalizeDataHubAttendance(item, meta);
  const playerId = resolveDataHubPlayerId(base.playerId, playerIdMap);
  return applyDataHubSeasonSnapshot({...base, playerId, attendanceId:stableFirestoreId('attendance', base.sessionId, playerId), id:stableFirestoreId('attendance', base.sessionId, playerId)}, playerMap);
}
function remapDataHubTest(item, meta, playerIdMap, playerMap){
  const existing = {byId:playerMap};
  const base = normalizeDataHubTest(item, meta, existing);
  const playerId = resolveDataHubPlayerId(base.playerId, playerIdMap);
  const testId = stableFirestoreId(base.collection, playerId, base.date || 'date-inconnue', base.testName || base.testType || 'test');
  return applyDataHubSeasonSnapshot({...base, playerId, testId, id:testId}, playerMap);
}
function objectDiff(existing={}, incoming={}, keys=[]){
  const changes = {};
  keys.forEach(key => {
    const value = incoming[key];
    if(value === '' || value == null || (Array.isArray(value) && !value.length)) return;
    const a = Array.isArray(value) ? JSON.stringify(value) : String(value);
    const b = Array.isArray(existing[key]) ? JSON.stringify(existing[key]) : String(existing[key] ?? '');
    if(existing[key] == null || existing[key] === '' || a !== b) changes[key] = value;
  });
  return changes;
}
async function existingCollectionIndex(collection){
  const byId = new Map();
  if(db && currentUser){
    const snap = await firebaseFns.getDocs(firebaseFns.collection(db, collection));
    snap.forEach(docSnap => byId.set(docSnap.id, {id:docSnap.id, ...docSnap.data()}));
  }
  return byId;
}
async function simulateDataHubSync(items=[], meta={}){
  if(!guardAdminAction()) return {mode:'simulation', fileName:meta.fileName || '', fileType:meta.fileType || '', rowsRead:0, valid:0, created:0, updated:0, unchanged:0, potentialDuplicates:0, errors:1, anomalies:[{level:'error', message:'Accès réservé aux administrateurs'}], details:[]};
  const existing = await existingPlayersIndex();
  const existingSessions = await existingCollectionIndex('sessions');
  const existingAttendance = await existingCollectionIndex('attendance');
  const existingTechnicalTests = await existingCollectionIndex('technicalTests');
  const existingPhysicalTests = await existingCollectionIndex('physicalTests');
  const report = {mode:'simulation', fileName:meta.fileName || '', fileType:meta.fileType || 'fichesJoueuses', rowsRead:Number(meta.rowsRead || items.length), valid:0, created:0, updated:0, unchanged:0, potentialDuplicates:0, errors:0, anomalies:[...(meta.anomalies || [])], details:[]};
  const seen = new Set();
  const playerIdMap = buildDataHubPlayerIdMap(items, existing);
  const playerMap = buildDataHubPlayerMap(items, existing);
  items.forEach((item, idx) => {
    if(item.type === 'player'){
      const player = normalizeDataHubPlayer(item, meta);
      if(!player.nom || !player.prenom){ report.errors++; report.anomalies.push({row:item.rowNumber || idx+1, level:'error', message:'Nom ou prénom manquant'}); return; }
      report.valid++;
      const dedupeKey = stableFirestoreId(player.nom, player.prenom, player.categorie, player.subCategory, player.birth || player.dateNaissance || '');
      if(seen.has('player:'+dedupeKey)){ report.potentialDuplicates++; report.anomalies.push({row:item.rowNumber || idx+1, level:'warn', message:`Doublon dans le fichier : ${player.displayName}`}); }
      seen.add('player:'+dedupeKey);
      const found = existing.byId.get(player.playerId) || existing.byKey.get(dedupeKey) || existing.byKey.get(stableFirestoreId(player.nom, player.prenom, player.categorie, player.subCategory));
      if(found){
        const changes = hubPlayerDiff(found, player);
        if(Object.keys(changes).length){ report.updated++; report.details.push({type:'update', collection:'players', id:found.playerId || found.id, label:player.displayName, fields:Object.keys(changes)}); }
        else { report.unchanged++; report.details.push({type:'ignore', collection:'players', id:found.playerId || found.id, label:player.displayName}); }
        if((found.playerId || found.id) !== player.playerId) report.potentialDuplicates++;
      }else{
        report.created++; report.details.push({type:'create', collection:'players', id:player.playerId, label:player.displayName});
      }
      return;
    }
    if(item.type === 'session'){
      const session = normalizeDataHubSession(item, meta);
      report.valid++;
      if(seen.has('session:'+session.sessionId)) return;
      seen.add('session:'+session.sessionId);
      const found = existingSessions.get(session.sessionId);
      if(found){
        const changes = objectDiff(found, session, ['date','categorie','subCategory','categories','theme','type','duration']);
        if(Object.keys(changes).length){ report.updated++; report.details.push({type:'update', collection:'sessions', id:session.sessionId, fields:Object.keys(changes)}); }
        else { report.unchanged++; report.details.push({type:'ignore', collection:'sessions', id:session.sessionId}); }
      }else{ report.created++; report.details.push({type:'create', collection:'sessions', id:session.sessionId}); }
      return;
    }
    if(item.type === 'attendance'){
      const attendance = remapDataHubAttendance(item, meta, playerIdMap, playerMap);
      if(!attendance.playerId || !attendance.sessionId){ report.errors++; report.anomalies.push({row:item.rowNumber || idx+1, level:'error', message:'Présence sans playerId ou sessionId'}); return; }
      report.valid++;
      if(seen.has('attendance:'+attendance.attendanceId)){ report.potentialDuplicates++; return; }
      seen.add('attendance:'+attendance.attendanceId);
      const found = existingAttendance.get(attendance.attendanceId);
      if(found){
        const changes = objectDiff(found, attendance, ['sessionId','playerId','date','status','duration','minutes','charge']);
        if(Object.keys(changes).length){ report.updated++; report.details.push({type:'update', collection:'attendance', id:attendance.attendanceId, fields:Object.keys(changes)}); }
        else { report.unchanged++; report.details.push({type:'ignore', collection:'attendance', id:attendance.attendanceId}); }
      }else{ report.created++; report.details.push({type:'create', collection:'attendance', id:attendance.attendanceId}); }
      return;
    }
    if(item.type === 'technicalTest' || item.type === 'physicalTest'){
      const test = remapDataHubTest(item, meta, playerIdMap, playerMap);
      if(!test.playerId || !test.testName){ report.errors++; report.anomalies.push({row:item.rowNumber || idx+1, level:'error', message:'Test sans playerId ou nom de test'}); return; }
      report.valid++;
      if(seen.has(test.collection+':'+test.testId)){ report.potentialDuplicates++; return; }
      seen.add(test.collection+':'+test.testId);
      const found = (test.collection === 'physicalTests' ? existingPhysicalTests : existingTechnicalTests).get(test.testId);
      if(found){
        const changes = objectDiff(found, test, ['playerId','playerName','date','season','categorie','subCategory','testName','testType','value','unit']);
        if(Object.keys(changes).length){ report.updated++; report.details.push({type:'update', collection:test.collection, id:test.testId, fields:Object.keys(changes)}); }
        else { report.unchanged++; report.details.push({type:'ignore', collection:test.collection, id:test.testId}); }
      }else{ report.created++; report.details.push({type:'create', collection:test.collection, id:test.testId}); }
      return;
    }
    report.errors++; report.anomalies.push({row:item.rowNumber || idx+1, level:'error', message:`Type non géré : ${item.type || 'inconnu'}`});
  });
  return report;
}
async function syncDataHubItems(items=[], meta={}){
  if(!guardAdminAction()) return;
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const report = await simulateDataHubSync(items, meta);
  const existing = await existingPlayersIndex();
  const playerIdMap = buildDataHubPlayerIdMap(items, existing);
  const playerMap = buildDataHubPlayerMap(items, existing);
  const docs = Object.fromEntries(FIRESTORE_COLLECTIONS.map(c => [c,new Map()]));
  items.forEach(item => {
    if(item.type === 'player'){
      const player = normalizeDataHubPlayer(item, meta);
      if(!player.nom || !player.prenom) return;
      const found = existing.byId.get(player.playerId) || existing.byKey.get(stableFirestoreId(player.nom, player.prenom, player.categorie, player.subCategory, player.birth || player.dateNaissance || '')) || existing.byKey.get(stableFirestoreId(player.nom, player.prenom, player.categorie, player.subCategory));
      if(found){
        const id = found.playerId || found.id;
        const changes = hubPlayerDiff(found, player);
        if(Object.keys(changes).length) addDoc(docs,'players',id,{...changes, playerId:id, teamId:changes.teamId || found.teamId || player.teamId || '', teamIds:changes.teamIds || found.teamIds || player.teamIds || [], lastDataHubSyncAt:new Date().toISOString(), lastDataHubSource:meta.fileName || ''});
      }else{
        addDoc(docs,'players',player.playerId,{...player, createdFromDataHub:true, createdAtIso:new Date().toISOString()});
      }
      addDoc(docs,'teams',player.teamId,{teamId:player.teamId,name:player.team || player.categorie || 'Non renseignée',category:player.categorie || '',source:'Data Hub'});
    }
    if(item.type === 'session'){
      const session = normalizeDataHubSession(item, meta);
      addDoc(docs,'sessions',session.sessionId,{...session, lastDataHubSyncAt:new Date().toISOString()});
    }
    if(item.type === 'attendance'){
      const attendance = remapDataHubAttendance(item, meta, playerIdMap, playerMap);
      if(attendance.playerId && attendance.sessionId) addDoc(docs,'attendance',attendance.attendanceId,{...attendance, lastDataHubSyncAt:new Date().toISOString()});
    }
    if(item.type === 'technicalTest' || item.type === 'physicalTest'){
      const test = remapDataHubTest(item, meta, playerIdMap, playerMap);
      if(test.playerId && test.testName) addDoc(docs,test.collection,test.testId,{...test, lastDataHubSyncAt:new Date().toISOString()});
    }
  });
  const logId = stableFirestoreId('syncLog', Date.now(), meta.fileName || 'import');
  addDoc(docs,'syncLogs',logId,{
    syncLogId:logId, date:new Date().toISOString(), userId:currentUser.uid, userEmail:currentUser.email || '',
    fileName:meta.fileName || '', fileType:meta.fileType || 'fichesJoueuses', connector:meta.connector || 'fichesJoueuses',
    rowsRead:report.rowsRead, created:report.created, updated:report.updated, ignored:report.unchanged, errors:report.errors,
    potentialDuplicates:report.potentialDuplicates, anomalies:report.anomalies.slice(0,80)
  });
  validateImportDocsAccess(docs);
  if(hasGlobalDataAccess()) await exportCentralFirestore('json');
  const written = await pushCentralDocsToFirestore(docs);
  await pullCentralPlayersToLocal(false).catch(()=>{});
  return {...report, mode:'sync', written, syncLogId:logId};
}
async function readSyncLogs(limit=20){
  if(!guardAdminAction()) return [];
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const snap = await firebaseFns.getDocs(firebaseFns.query(firebaseFns.collection(db,'syncLogs'), firebaseFns.orderBy('date','desc'), firebaseFns.limit(limit)));
  const logs = [];
  snap.forEach(docSnap => { logs.push({id:docSnap.id, ...docSnap.data()}); });
  return logs;
}
async function adminListPlayers(filters={}){
  if(!guardAdminAction()) return [];
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  if(!teamIdRepairScheduled){
    teamIdRepairScheduled = true;
    Promise.resolve().then(() => adminRepairTeamIds()).catch(err => console.warn('Team ID repair skipped', err));
  }
  const service = playersService();
  const hints = mergeTechnicalPlayerFootHints([
    ...await technicalPlayerFootHints().catch(() => readTechnicalPlayerFootHints()),
    ...await technicalFirestorePlayerFootHints().catch(() => [])
  ]);
  const forceRefresh = !!filters.forceRefresh;
  if(service?.listPlayers) return scopedPlayersForAccess(enrichPlayersWithTechnicalFootHints(await service.listPlayers(firestoreServiceContext({forceRefresh}), filters), hints));
  if(service?.readFirestorePlayers) return scopedPlayersForAccess(enrichPlayersWithTechnicalFootHints(await service.readFirestorePlayers(firestoreServiceContext({forceRefresh}), filters), hints));
  const snap = await firebaseFns.getDocs(firebaseFns.collection(db, 'players'));
  const players = [];
  snap.forEach(docSnap => players.push({id:docSnap.id, playerId:docSnap.id, ...docSnap.data()}));
  return scopedPlayersForAccess(enrichPlayersWithTechnicalFootHints(sortPlayersForApp(players).filter(p => filters.includeArchived || filters.status || String(p.status || 'active').toLowerCase() !== 'archived'), hints));
}
async function adminListRawPlayers(){
  if(!guardAdminAction()) return [];
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const snap = await firebaseFns.getDocs(firebaseFns.collection(db, 'players'));
  const players = [];
  snap.forEach(docSnap => players.push({...docSnap.data(), id:docSnap.id, playerId:docSnap.id, documentId:docSnap.id}));
  const label = p => String(`${p.prenom || ''} ${p.nom || ''}`.trim() || p.displayName || '');
  return players.sort((a,b) => label(a).localeCompare(label(b), 'fr'));
}
function playerAdminDiff(before={}, after={}){
  const editable = ['nom','prenom','birth','dateNaissance','categorie','subCategory','team','teamId','teamIds','poste','numero','foot','pied','meilleurPiedLabel','nationalite','nationality','leftClub','dernierClubQuitte','photo','status','commentaireInterne'];
  const changes = {};
  const comparable = value => Array.isArray(value) ? JSON.stringify(value) : String(value ?? '');
  editable.forEach(key => {
    const next = after[key];
    const prev = before[key];
    if(next === undefined) return;
    if(comparable(prev) !== comparable(next)) changes[key] = {before:prev ?? '', after:next ?? ''};
  });
  return changes;
}
function normalizeAdminPlayerTeamIds(player={}, teamService=teamsService()){
  const ids = [
    player.teamId,
    ...(Array.isArray(player.teamIds) ? player.teamIds : [])
  ].map(value => teamService?.canonicalTeamId?.(value) || '').filter(Boolean);
  const clean = [...new Set(ids)];
  if(clean.length) return clean;
  const team = String(player.team || player.equipe || '').trim();
  const teamId = team ? (teamService?.canonicalTeamId?.(team) || stableFirestoreId('team', team)) : '';
  return teamId ? [teamId] : [];
}
async function writeChangeLog({collectionName, documentId, action, before, after, changes, summary}){
  const logId = stableFirestoreId('changeLog', Date.now(), collectionName, documentId);
  await firebaseFns.setDoc(firebaseFns.doc(db, 'changeLogs', logId), {
    changeLogId:logId,
    type:action,
    collection:collectionName,
    documentId,
    changes,
    before,
    after,
    summary,
    updatedAt:firebaseFns.serverTimestamp(),
    updatedAtIso:new Date().toISOString(),
    updatedBy:currentUser?.uid || '',
    updatedByEmail:currentUser?.email || ''
  }, {merge:true});
  return logId;
}
async function adminCreatePlayer(data={}){
  if(!guardAdminAction()) return {created:false};
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const service = playersService();
  const teamService = teamsService();
  const clean = service?.normalizePlayer ? service.normalizePlayer(data) : {...data};
  clean.nom = String(clean.nom || '').trim().toUpperCase();
  clean.prenom = String(clean.prenom || '').trim().toUpperCase();
  if(!clean.nom || !clean.prenom) throw new Error('Nom et prénom obligatoires.');
  clean.categorie = String(clean.categorie || '').trim();
  clean.subCategory = String(clean.subCategory || clean.categorie || '').trim();
  clean.team = String(clean.team || service?.defaultClubTeamFromSubCategory?.(clean.subCategory || clean.categorie) || normalizeTeamFromCategory(clean.categorie || clean.subCategory) || '').trim();
  clean.teamId = clean.team ? (teamService?.canonicalTeamId?.(clean.team) || stableFirestoreId('team', clean.team)) : '';
  clean.teamIds = normalizeAdminPlayerTeamIds(clean, teamService);
  clean.birth = String(clean.birth || clean.dateNaissance || '').trim();
  if(!clean.birth) throw new Error('Date de naissance obligatoire pour générer un playerId unique.');
  clean.dateNaissance = clean.birth;
  clean.poste = String(clean.poste || '').trim();
  clean.numero = String(clean.numero || '').trim();
  clean.foot = String(clean.foot || clean.pied || clean.meilleurPiedLabel || '').trim();
  clean.pied = clean.foot;
  clean.meilleurPiedLabel = clean.foot;
  clean.nationalite = String(clean.nationalite || clean.nationality || '').trim();
  clean.nationality = clean.nationalite;
  clean.leftClub = String(clean.leftClub || clean.dernierClubQuitte || clean.lastClubLeft || '').trim();
  clean.dernierClubQuitte = clean.leftClub;
  clean.photo = String(clean.photo || '').trim();
  clean.status = String(clean.status || 'active').trim() || 'active';
  clean.commentaireInterne = String(clean.commentaireInterne || '').trim();
  clean.currentSeason = clean.currentSeason || service?.seasonFromDate?.() || '2026-2027';
  clean.seasonStart = clean.seasonStart || `${clean.currentSeason.slice(0,4)}-07-01`;
  clean.seasonEnd = clean.seasonEnd || `${clean.currentSeason.slice(5)}-06-30`;
  clean.playerId = clean.playerId || stableFirestoreId('player', clean.prenom, clean.nom, clean.birth);
  clean.id = clean.playerId;
  clean.displayName = [clean.prenom, clean.nom].filter(Boolean).join(' ').trim().toUpperCase();
  clean.createdAt = firebaseFns.serverTimestamp();
  clean.createdAtIso = new Date().toISOString();
  clean.updatedAt = firebaseFns.serverTimestamp();
  clean.updatedAtIso = new Date().toISOString();
  clean.createdBy = currentUser.uid;
  clean.createdByEmail = currentUser.email || '';
  clean.updatedBy = currentUser.uid;
  clean.updatedByEmail = currentUser.email || '';
  const existing = await adminListPlayers();
  const duplicate = existing.find(p => {
    const sameId = (p.playerId || p.id) === clean.playerId;
    const sameIdentity = String(p.nom || '').toUpperCase() === clean.nom
      && String(p.prenom || '').trim().toLowerCase() === clean.prenom.toLowerCase()
      && String(p.birth || p.dateNaissance || '') === String(clean.birth || clean.dateNaissance || '');
    return sameId || sameIdentity;
  });
  if(duplicate) throw new Error(`Joueuse déjà présente : ${duplicate.displayName || `${duplicate.nom || ''} ${duplicate.prenom || ''}`.trim()}`);
  await firebaseFns.setDoc(firebaseFns.doc(db, 'players', clean.playerId), clean, {merge:true});
  if(clean.teamId && clean.team) await firebaseFns.setDoc(firebaseFns.doc(db, 'teams', clean.teamId), {teamId:clean.teamId, name:clean.team, category:clean.categorie || '', source:'Administration', updatedAt:firebaseFns.serverTimestamp(), updatedAtIso:new Date().toISOString()}, {merge:true});
  await writeChangeLog({
    collectionName:'players',
    documentId:clean.playerId,
    action:'create',
    before:{},
    after:clean,
    changes:playerAdminDiff({}, clean),
    summary:`Joueuse créée : ${clean.displayName}`
  });
  await pullCentralPlayersToLocal(false).catch(()=>{});
  notifyFramesPlayersUpdated();
  return {created:true, playerId:clean.playerId, player:clean};
}
async function adminUpdatePlayer(playerId, updates={}, action='update'){
  if(!guardAdminAction()) return {changed:false, changes:{}};
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  if(!playerId) throw new Error('playerId manquant.');
  const service = playersService();
  const teamService = teamsService();
  const ref = firebaseFns.doc(db, 'players', playerId);
  const snap = service?.getPlayer ? null : await firebaseFns.getDoc(ref);
  const before = service?.getPlayer ? (await service.getPlayer(playerId, firestoreServiceContext()) || {}) : (snap.exists() ? {id:snap.id, playerId:snap.id, ...snap.data()} : {});
  const clean = {...updates};
  if(clean.nom) clean.nom = String(clean.nom).trim().toUpperCase();
  if(clean.prenom) clean.prenom = String(clean.prenom).trim();
  if((clean.categorie || clean.subCategory) && !clean.team) clean.team = service?.defaultClubTeamFromSubCategory?.(clean.subCategory || clean.categorie) || normalizeTeamFromCategory(clean.categorie || clean.subCategory);
  if(clean.team) clean.teamId = teamService?.canonicalTeamId?.(clean.team) || stableFirestoreId('team', clean.team);
  if(clean.team || Array.isArray(clean.teamIds) || clean.teamId) clean.teamIds = normalizeAdminPlayerTeamIds({...before, ...clean}, teamService);
  if(clean.team || clean.teamId || clean.categorie || clean.subCategory || Array.isArray(clean.teamIds)){
    const season = clean.currentSeason || before.currentSeason || currentSeason();
    clean.seasonHistory = {
      ...(before.seasonHistory && typeof before.seasonHistory === 'object' ? before.seasonHistory : {}),
      [season]:{
        ...((before.seasonHistory && typeof before.seasonHistory === 'object' ? before.seasonHistory[season] : {}) || {}),
        categorie:clean.categorie ?? before.categorie ?? '',
        subCategory:clean.subCategory ?? before.subCategory ?? before.sousCategorie ?? '',
        team:clean.team ?? before.team ?? '',
        teamId:clean.teamId ?? before.teamId ?? '',
        teamIds:clean.teamIds ?? before.teamIds ?? [],
        updatedAtIso:new Date().toISOString()
      }
    };
  }
  if(clean.foot || clean.pied || clean.meilleurPiedLabel){
    clean.foot = String(clean.foot || clean.pied || clean.meilleurPiedLabel || '').trim();
    clean.pied = clean.foot;
    clean.meilleurPiedLabel = clean.foot;
  }
  if(clean.nationalite || clean.nationality){
    clean.nationalite = String(clean.nationalite || clean.nationality || '').trim();
    clean.nationality = clean.nationalite;
  }
  if(clean.leftClub !== undefined || clean.dernierClubQuitte !== undefined || clean.lastClubLeft !== undefined){
    clean.leftClub = String(clean.leftClub || clean.dernierClubQuitte || clean.lastClubLeft || '').trim();
    clean.dernierClubQuitte = clean.leftClub;
  }
  clean.playerId = playerId;
  clean.id = playerId;
  clean.documentId = playerId;
  clean.displayName = [String(clean.prenom ?? before.prenom ?? ''), String(clean.nom ?? before.nom ?? '').toUpperCase()].filter(Boolean).join(' ').trim().toUpperCase();
  clean.updatedAt = firebaseFns.serverTimestamp();
  clean.updatedAtIso = new Date().toISOString();
  clean.updatedBy = currentUser.uid;
  clean.updatedByEmail = currentUser.email || '';
  const after = {...before, ...clean};
  const changes = playerAdminDiff(before, after);
  if(!Object.keys(changes).length) return {changed:false, changes:{}};
  const playerPayload = {...clean};
  delete playerPayload.documentId;
  await firebaseFns.setDoc(ref, playerPayload, {merge:true});
  const summary = Object.entries(changes).map(([field,v]) => `${field}: ${v.before || '-'} → ${v.after || '-'}`).join(' · ');
  await writeChangeLog({collectionName:'players', documentId:playerId, action, before, after, changes, summary});
  if(clean.teamId && clean.team) await firebaseFns.setDoc(firebaseFns.doc(db, 'teams', clean.teamId), {teamId:clean.teamId, name:clean.team, source:'Administration', updatedAt:firebaseFns.serverTimestamp()}, {merge:true});
  await pullCentralPlayersToLocal(false).catch(()=>{});
  notifyFramesPlayersUpdated();
  return {changed:true, changes};
}
async function adminArchivePlayer(playerId, archived=true){
  if(!guardAdminAction()) return;
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  if(!playerId) throw new Error('playerId manquant.');
  const ref = firebaseFns.doc(db, 'players', playerId);
  const beforeSnap = await firebaseFns.getDoc(ref);
  if(!beforeSnap.exists()) throw new Error('Joueuse introuvable.');
  const before = {id:beforeSnap.id, playerId:beforeSnap.id, ...beforeSnap.data()};
  const nextStatus = archived ? 'archived' : 'active';
  const patch = {
    status:nextStatus,
    updatedAt:firebaseFns.serverTimestamp(),
    updatedAtIso:new Date().toISOString(),
    updatedBy:currentUser.uid,
    updatedByEmail:currentUser.email || ''
  };
  if(archived){
    patch.archivedAtIso = patch.updatedAtIso;
    patch.archivedBy = currentUser.uid;
    patch.archivedByEmail = currentUser.email || '';
  }else{
    patch.reactivatedAtIso = patch.updatedAtIso;
    patch.reactivatedBy = currentUser.uid;
    patch.reactivatedByEmail = currentUser.email || '';
  }
  await firebaseFns.setDoc(ref, patch, {merge:true});
  const checkSnap = await firebaseFns.getDoc(ref);
  const check = checkSnap.exists() ? checkSnap.data() : {};
  if(String(check.status || '').toLowerCase() !== nextStatus){
    throw new Error(`Statut joueuse non modifié après écriture (${check.status || 'vide'}).`);
  }
  playersService()?.invalidatePlayersCache?.();
  const after = {...before, ...patch};
  await writeChangeLog({
    collectionName:'players',
    documentId:playerId,
    action:archived ? 'archive' : 'reactivate',
    before,
    after,
    changes:playerAdminDiff(before, after),
    summary:`Joueuse ${archived ? 'archivée' : 'réactivée'} : ${before.displayName || `${before.prenom || ''} ${before.nom || ''}`.trim() || playerId}`
  });
  await pullCentralPlayersToLocal(false).catch(()=>{});
  notifyFramesPlayersUpdated();
  return {changed:true, playerId, status:nextStatus};
}
function isPlayerReference(data={}, playerId=''){
  return playersService()?.isPlayerReference?.(data, playerId) || false;
}
function purgeDeletedPlayerFromLocalCaches(playerId=''){
  const id = String(playerId || '').trim();
  if(!id) return;
  invalidateAppDataCaches('players');
  ['coachpulse:centralPlayers', 'coachpulse:customPlayers'].forEach(key => {
    try{
      const rows = parseStoredJson(key, []);
      if(!Array.isArray(rows)) return;
      const cleaned = rows.filter(player => String(player?.playerId || player?.id || '') !== id);
      if(cleaned.length !== rows.length) storage.setJson(key, cleaned, {recover:true});
    }catch(_e){}
  });
}
async function deletePlayerReferences(playerId){
  const service = playersService();
  if(!service?.deletePlayerReferences) throw new Error('Service de suppression securisee indisponible.');
  const result = await service.deletePlayerReferences({playerId, collections:adminPlayerRefCollections()}, firestoreServiceContext());
  if(!result?.ok) throw Object.assign(new Error('Les references de la joueuse n ont pas toutes ete traitees.'), result || {});
  return result.refCounts;
}
async function adminDeletePlayer(playerId, confirmation=''){
  if(!guardAdminAction()) return;
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  if(!playerId) throw new Error('playerId manquant.');
  if(String(confirmation || '').trim() !== playerId) throw new Error('Confirmation playerId incorrecte.');
  const ref = firebaseFns.doc(db, 'players', playerId);
  const snap = await firebaseFns.getDoc(ref);
  if(!snap.exists()) throw new Error('Joueuse introuvable.');
  const before = {id:snap.id, playerId:snap.id, ...snap.data()};
  const refCounts = await deletePlayerReferences(playerId);
  await firebaseFns.deleteDoc(ref);
  purgeDeletedPlayerFromLocalCaches(playerId);
  const deletedRefs = Object.entries(refCounts).filter(([,count]) => count).map(([collectionName,count]) => `${collectionName} ${count}`).join(' · ') || 'aucune donnée liée';
  await writeChangeLog({
    collectionName:'players',
    documentId:playerId,
    action:'delete',
    before,
    after:{deleted:true, playerId, refCounts},
    changes:{deleted:{before:'non', after:'oui'}},
    summary:`Suppression définitive joueuse : ${before.displayName || `${before.prenom || ''} ${before.nom || ''}`.trim() || playerId} · ${deletedRefs}`
  });
  purgeDeletedPlayerFromLocalCaches(playerId);
  await pullCentralPlayersToLocal(false).catch(()=>{});
  purgeDeletedPlayerFromLocalCaches(playerId);
  notifyFramesPlayersUpdated();
  return {deleted:true, playerId, refCounts};
}
async function adminReadChangeLogs(limit=50){
  if(!guardAdminAction()) return [];
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const snap = await firebaseFns.getDocs(firebaseFns.query(firebaseFns.collection(db,'changeLogs'), firebaseFns.orderBy('updatedAtIso','desc')));
  const logs = [];
  snap.forEach(docSnap => { if(logs.length < limit) logs.push({id:docSnap.id, ...docSnap.data()}); });
  return logs;
}
async function adminExportPlayers(format='json'){
  if(!guardAdminAction()) return;
  const players = await adminListPlayers();
  if(format === 'csv'){
    const rows = [['playerId','nom','prenom','categorie','subCategory','team','poste','birth','dateNaissance','status','updatedAtIso']];
    players.forEach(p => rows.push([p.playerId||p.id||'',p.nom||'',p.prenom||'',p.categorie||'',p.subCategory||'',p.team||'',p.poste||'',p.birth||'',p.dateNaissance||'',p.status||'',p.updatedAtIso||'']));
    downloadText(rows.map(row => row.map(csvEscape).join(';')).join('\n'), 'coachpulse_players.csv', 'text/csv;charset=utf-8');
  }else{
    exportJson({app:'CoachPulse', collection:'players', exportedAt:new Date().toISOString(), players}, 'coachpulse_players.json');
  }
  return players.length;
}
const DEFAULT_DB_OPTIONS = {
  categories:['U7','U9','U11','U13','U16','U19','SENIORS'],
  subCategories:['U6','U7','U8','U9','U10','U11','U12','U13','U14','U15','U16','U17','U18','U19','SENIORS'],
  teams:['U7 A','U9 A','U11 A','U13 A','U13 B','U16 A','U19','R1']
};
let teamIdRepairScheduled = false;
function resolveOfficialTeamForApp(value, fallback=''){
  const service = teamsService();
  const official = service?.resolveOfficialTeam?.(value, fallback);
  if(official) return {name:official.name, teamId:service.canonicalTeamId(official.name), category:official.category || ''};
  const players = playersService();
  const name = players?.resolveClubTeam?.(value, fallback) || players?.defaultClubTeamFromSubCategory?.(value || fallback) || '';
  return name ? {name, teamId:service?.canonicalTeamId?.(name) || stableFirestoreId('team', name), category:normalizeTeamFromCategory(value || fallback || name)} : null;
}
async function adminRepairTeamIds(){
  if(!guardAdminAction()) return {updated:0};
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const collections = ['players','sessions','matches','matchEvents','attendance','technicalTests','physicalTests','injuries','injuryUpdates','medicalAppointments','rehabRoutines','workloads','convocations','medicalFollowUps','individualReports'];
  let updated = 0;
  const writes = [];
  for(const collectionName of collections){
    const snap = await firebaseFns.getDocs(firebaseFns.collection(db, collectionName));
    snap.forEach(docSnap => {
      const data = docSnap.data() || {};
      let patch = null;
      if(collectionName === 'players'){
        const player = normalizePlayer({id:docSnap.id, playerId:docSnap.id, ...data});
        const references = playersService()?.normalizePlayerTeamReferences?.(data) || {};
        const candidate = {
          team:player.team || '',
          teamId:references.teamId || player.teamId || '',
          teamIds:Array.isArray(references.teamIds) ? references.teamIds : [],
          rosterTeamIds:Array.isArray(references.rosterTeamIds) ? references.rosterTeamIds : [],
          seasonHistory:references.seasonHistory || {},
          ...(Array.isArray(references.teamAssignments) ? {teamAssignments:references.teamAssignments} : {}),
          categorie:player.categorie || data.categorie || '',
          subCategory:player.subCategory || data.subCategory || ''
        };
        const changed = Object.keys(candidate).some(key => JSON.stringify(data[key] ?? (Array.isArray(candidate[key]) ? [] : candidate[key] && typeof candidate[key] === 'object' ? {} : '')) !== JSON.stringify(candidate[key]));
        if(changed) patch = {...candidate, teamReferenceMigrationVersion:2};
      }else{
        const official = resolveOfficialTeamForApp(data.team || data.equipe || data.categorie || data.category || data.subCategory || data.sousCategorie);
        if(official && (data.team !== official.name || data.teamId !== official.teamId)) patch = {team:official.name, teamId:official.teamId};
      }
      if(data.playerSnapshot && typeof data.playerSnapshot === 'object'){
        const official = resolveOfficialTeamForApp(data.playerSnapshot.team || data.playerSnapshot.categorie || data.playerSnapshot.subCategory);
        if(official && (data.playerSnapshot.team !== official.name || data.playerSnapshot.teamId !== official.teamId)){
          patch = {...(patch || {}), playerSnapshot:{...data.playerSnapshot, team:official.name, teamId:official.teamId}};
        }
      }
      if(!patch) return;
      updated++;
      const write = collectionName === 'matchEvents' ? matchEventMergeWithRevision(docSnap.id, {
        ...patch,
        updatedAt:firebaseFns.serverTimestamp(),
        updatedAtIso:new Date().toISOString()
      }) : firebaseFns.setDoc(firebaseFns.doc(db, collectionName, docSnap.id), {
        ...patch,
        updatedAt:firebaseFns.serverTimestamp(),
        updatedAtIso:new Date().toISOString()
      }, {merge:true});
      writes.push(write);
    });
  }
  await Promise.all(writes);
  if(updated) await writeChangeLog({collectionName:'teams', documentId:'official-team-id-repair', action:'repair', before:{}, after:{updated}, changes:{updated}, summary:`Team ID officiels appliqués sur ${updated} document(s)`});
  return {updated};
}
async function adminListTeamsAndSettings(){
  if(!guardAdminAction()) return {teams:[], settings:DEFAULT_DB_OPTIONS};
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const service = teamsService();
  if(service?.listTeams && service?.readDatabaseOptions){
    if(service.ensureOfficialTeams) await service.ensureOfficialTeams(firestoreServiceContext());
    if(!teamIdRepairScheduled){
      teamIdRepairScheduled = true;
      adminRepairTeamIds().catch(err => console.warn('Team ID repair skipped', err));
    }
    return {
      teams:await service.listTeams(firestoreServiceContext(), {includeArchived:true}),
      settings:await service.readDatabaseOptions(firestoreServiceContext())
    };
  }
  const teamsSnap = await firebaseFns.getDocs(firebaseFns.collection(db, 'teams'));
  const teams = [];
  teamsSnap.forEach(docSnap => teams.push({id:docSnap.id, teamId:docSnap.id, ...docSnap.data()}));
  teams.sort((a,b) => String(a.name||'').localeCompare(String(b.name||''), 'fr'));
  const settingsRef = firebaseFns.doc(db, 'settings', 'database-options');
  const settingsSnap = await firebaseFns.getDoc(settingsRef);
  const settings = settingsSnap.exists() ? settingsSnap.data() : {};
  return {
    teams,
    settings:{
      categories:Array.isArray(settings.categories) && settings.categories.length ? settings.categories : DEFAULT_DB_OPTIONS.categories,
      subCategories:Array.isArray(settings.subCategories) && settings.subCategories.length ? settings.subCategories : DEFAULT_DB_OPTIONS.subCategories,
      teams:Array.isArray(settings.teams) && settings.teams.length ? settings.teams : DEFAULT_DB_OPTIONS.teams
    }
  };
}
async function adminSaveTeam(team={}){
  if(!guardAdminAction()) return;
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const service = teamsService();
  const name = String(team.name || '').trim();
  if(!name) throw new Error('Nom d’équipe obligatoire.');
  const official = service?.resolveOfficialTeam?.(name, team.category || team.categorie || '');
  if(service?.OFFICIAL_TEAMS && !official) throw new Error('Cette équipe ne fait pas partie de la liste officielle CoachPulse.');
  const teamId = service?.canonicalTeamId?.(official?.name || name) || stableFirestoreId('team', official?.name || name);
  const ref = firebaseFns.doc(db, 'teams', teamId);
  let before = {};
  let created = false;
  let after = {teamId, name:official?.name || name, category:official?.category || team.category || '', status:team.status || 'active', updatedAt:firebaseFns.serverTimestamp(), updatedAtIso:new Date().toISOString(), updatedBy:currentUser.uid, updatedByEmail:currentUser.email || ''};
  if(service?.saveTeam){
    const result = await service.saveTeam(after, firestoreServiceContext());
    before = result.before || {};
    created = result.created;
    after = result.team;
  }else{
    const snap = await firebaseFns.getDoc(ref);
    before = snap.exists() ? {id:snap.id, ...snap.data()} : {};
    created = !snap.exists();
    await firebaseFns.setDoc(ref, after, {merge:true});
  }
  await writeChangeLog({collectionName:'teams', documentId:teamId, action:created?'create':'update', before, after:{...before,...after}, changes:objectDiff(before, after, ['name','category']), summary:`Équipe ${created?'créée':'modifiée'} : ${name}`});
  return {teamId, name};
}
async function adminArchiveTeam(teamId, archived=true){
  if(!guardAdminAction()) return;
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const service = teamsService();
  if(!teamId) throw new Error('teamId obligatoire.');
  let before = {};
  let after = {};
  const initialRef = firebaseFns.doc(db, 'teams', teamId);
  const initialSnap = await firebaseFns.getDoc(initialRef);
  before = initialSnap.exists() ? {id:initialSnap.id, teamId:initialSnap.id, ...initialSnap.data()} : {};
  const official = service?.resolveOfficialTeam?.(before.name || before.team || before.category || teamId, before.category || before.categorie || '');
  const targetName = official?.name || before.name || teamId;
  const targetTeamId = official && service?.canonicalTeamId ? service.canonicalTeamId(official.name) : teamId;
  const targetRef = firebaseFns.doc(db, 'teams', targetTeamId);
  const targetSnap = targetTeamId === teamId ? initialSnap : await firebaseFns.getDoc(targetRef);
  const targetBefore = targetSnap.exists() ? {id:targetSnap.id, teamId:targetSnap.id, ...targetSnap.data()} : {};
  before = Object.keys(targetBefore).length ? targetBefore : before;
  after = {
    ...before,
    teamId:targetTeamId,
    name:official?.name || before.name || targetName,
    category:official?.category || before.category || before.categorie || '',
    subCategories:official?.subCategories || before.subCategories || [],
    source:before.source || 'CoachPulse officiel',
    status:archived ? 'archived' : 'active',
    updatedAt:firebaseFns.serverTimestamp(),
    updatedAtIso:new Date().toISOString(),
    updatedBy:currentUser.uid,
    updatedByEmail:currentUser.email || ''
  };
  await firebaseFns.setDoc(targetRef, after, {merge:true});
  if(!archived){
    const teamsSnap = await firebaseFns.getDocs(firebaseFns.collection(db, 'teams'));
    const aliasWrites = [];
    teamsSnap.forEach(docSnap => {
      if(docSnap.id === targetTeamId) return;
      const data = docSnap.data() || {};
      const aliasOfficial = service?.resolveOfficialTeam?.(data.name || data.team || data.category || docSnap.id, data.category || data.categorie || '');
      const aliasTeamId = aliasOfficial && service?.canonicalTeamId ? service.canonicalTeamId(aliasOfficial.name) : '';
      if(aliasTeamId !== targetTeamId) return;
      aliasWrites.push(firebaseFns.setDoc(firebaseFns.doc(db, 'teams', docSnap.id), {
        ...data,
        teamId:targetTeamId,
        replacedByTeamId:targetTeamId,
        status:'active',
        updatedAt:firebaseFns.serverTimestamp(),
        updatedAtIso:new Date().toISOString(),
        updatedBy:currentUser.uid,
        updatedByEmail:currentUser.email || ''
      }, {merge:true}));
    });
    await Promise.all(aliasWrites);
  }
  const checkSnap = await firebaseFns.getDoc(targetRef);
  const check = checkSnap.exists() ? checkSnap.data() : {};
  if(String(check.status || '').toLowerCase() !== String(after.status).toLowerCase()){
    throw new Error(`Statut équipe non modifié après écriture (${check.status || 'vide'}).`);
  }
  await writeChangeLog({collectionName:'teams', documentId:targetTeamId, action:archived?'archive':'reactivate', before, after:{...before,...after}, changes:objectDiff(before, after, ['status']), summary:`Équipe ${archived?'archivée':'réactivée'} : ${after.name || before.name || targetTeamId}`});
  return after;
}
function cleanOptionList(values){
  return [...new Set((values || []).map(v => String(v || '').trim()).filter(Boolean))];
}
async function adminSaveDatabaseOptions(options={}){
  if(!guardAdminAction()) return DEFAULT_DB_OPTIONS;
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const ref = firebaseFns.doc(db, 'settings', 'database-options');
  const snap = await firebaseFns.getDoc(ref);
  const before = snap.exists() ? snap.data() : {};
  const service = teamsService();
  const after = service?.saveDatabaseOptions ? await service.saveDatabaseOptions(options, firestoreServiceContext()) : {
    settingsId:'database-options',
    categories:cleanOptionList(options.categories),
    subCategories:cleanOptionList(options.subCategories),
    teams:DEFAULT_DB_OPTIONS.teams,
    updatedAt:firebaseFns.serverTimestamp(),
    updatedAtIso:new Date().toISOString(),
    updatedBy:currentUser.uid,
    updatedByEmail:currentUser.email || ''
  };
  if(!service?.saveDatabaseOptions) await firebaseFns.setDoc(ref, after, {merge:true});
  await writeChangeLog({collectionName:'settings', documentId:'database-options', action:'update', before, after:{...before,...after}, changes:objectDiff(before, after, ['categories','subCategories','teams']), summary:'Options catégories mises à jour'});
  return after;
}
async function updatePlayerRefsInCollection(collectionName, fromPlayerId, toPlayerId){
  const service = playersService();
  if(service?.updatePlayerRefs){
    const counts = await service.updatePlayerRefs({fromPlayerId, toPlayerId, collections:[collectionName]}, firestoreServiceContext());
    return counts[collectionName] || 0;
  }
  const snap = await firebaseFns.getDocs(firebaseFns.collection(db, collectionName));
  const writes = [];
  let count = 0;
  snap.forEach(docSnap => {
    const data = docSnap.data() || {};
    const directMatch = data.playerId === fromPlayerId;
    const arrayMatch = Array.isArray(data.playerIds) && data.playerIds.includes(fromPlayerId);
    const snapshotMatch = data.playerSnapshot && typeof data.playerSnapshot === 'object' && data.playerSnapshot.playerId === fromPlayerId;
    if(directMatch || arrayMatch || snapshotMatch){
      count++;
      const patch = {
        mergedFromPlayerId:fromPlayerId,
        updatedAt:firebaseFns.serverTimestamp(),
        updatedAtIso:new Date().toISOString(),
        updatedBy:currentUser.uid,
        updatedByEmail:currentUser.email || ''
      };
      if(directMatch) patch.playerId = toPlayerId;
      if(snapshotMatch) patch.playerSnapshot = {...data.playerSnapshot, playerId:toPlayerId};
      if(arrayMatch) patch.playerIds = data.playerIds.map(id => id === fromPlayerId ? toPlayerId : id);
      writes.push(collectionName === 'matchEvents'
        ? matchEventMergeWithRevision(docSnap.id, patch)
        : firebaseFns.setDoc(firebaseFns.doc(db, collectionName, docSnap.id), patch, {merge:true}));
    }
  });
  await Promise.all(writes);
  return count;
}
function adminPlayerRefCollections(){
  const service = playersService();
  return service?.PLAYER_REF_COLLECTIONS || ['matchEvents', 'attendance', 'technicalTests', 'physicalTests', 'injuries', 'injuryUpdates', 'medicalAppointments', 'rehabRoutines', 'workloads', 'medicalFollowUps', 'convocations', 'individualReports'];
}
function adminIdentityText(value){
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}
function adminIdentityDate(value){
  const parsed = parseImportDate(value);
  return parsed || String(value || '').trim();
}
function adminPlayerIdentity(player={}){
  const nom = adminIdentityText(player.nom || player.lastName);
  const prenom = adminIdentityText(player.prenom || player.firstName);
  const birth = adminIdentityDate(player.birth || player.dateNaissance || player.birthDate);
  return {nom, prenom, birth};
}
function adminPlayerNameLabel(player={}){
  const identity = adminPlayerIdentity(player);
  return [identity.prenom, identity.nom].filter(Boolean).join(' ');
}
function adminPlayerMergeScore(player={}){
  const source = String(player.source || player.importSource || '').toLowerCase();
  let score = 0;
  if(source.includes('coachpulse-joueuses-import') || source.includes('reference')) score += 80;
  if(player.photo) score += 20;
  if(player.birth || player.dateNaissance) score += 12;
  if(player.categorie) score += 6;
  if(player.subCategory) score += 6;
  if(player.team) score += 4;
  if(source.includes('test') || /^U20\d{2}$/i.test(String(player.subCategory || ''))) score -= 30;
  return score;
}
function chooseAdminMergePrimary(group=[]){
  return [...group].sort((a,b) => {
    const score = adminPlayerMergeScore(b) - adminPlayerMergeScore(a);
    if(score) return score;
    return String(b.updatedAtIso || '').localeCompare(String(a.updatedAtIso || ''));
  })[0];
}
function compactAdminMergePlayer(player={}){
  return {
    playerId:player.playerId || player.id || '',
    label:adminPlayerNameLabel(player),
    nom:player.nom || '',
    prenom:player.prenom || '',
    birth:player.birth || player.dateNaissance || '',
    categorie:player.categorie || '',
    subCategory:player.subCategory || '',
    team:player.team || '',
    source:player.source || player.importSource || '',
    status:player.status || 'active'
  };
}
function buildAdminDuplicateMergePlan(players=[]){
  const active = players.filter(p => String(p.status || 'active').toLowerCase() !== 'archived');
  const strictMap = new Map();
  const nameMap = new Map();
  active.forEach(player => {
    const id = player.playerId || player.id;
    if(!id) return;
    const identity = adminPlayerIdentity(player);
    const nameKey = [identity.nom, identity.prenom].join('|');
    if(identity.nom && identity.prenom) nameMap.set(nameKey, [...(nameMap.get(nameKey) || []), player]);
    if(identity.nom && identity.prenom && identity.birth){
      const strictKey = [identity.nom, identity.prenom, identity.birth].join('|');
      strictMap.set(strictKey, [...(strictMap.get(strictKey) || []), player]);
    }
  });
  const strictGroups = [];
  const strictPlayerIds = new Set();
  strictMap.forEach(group => {
    const unique = [...new Map(group.map(player => [player.playerId || player.id, player])).values()];
    if(unique.length < 2) return;
    const primary = chooseAdminMergePrimary(unique);
    const keepId = primary.playerId || primary.id;
    const duplicates = unique.filter(player => (player.playerId || player.id) !== keepId);
    unique.forEach(player => strictPlayerIds.add(player.playerId || player.id));
    strictGroups.push({
      key:[adminPlayerIdentity(primary).nom, adminPlayerIdentity(primary).prenom, adminPlayerIdentity(primary).birth].join('|'),
      keepId,
      keep:compactAdminMergePlayer(primary),
      duplicates:duplicates.map(compactAdminMergePlayer),
      duplicateIds:duplicates.map(player => player.playerId || player.id),
      count:unique.length
    });
  });
  const manualCandidates = [];
  nameMap.forEach(group => {
    const unique = [...new Map(group.map(player => [player.playerId || player.id, player])).values()].filter(player => !strictPlayerIds.has(player.playerId || player.id));
    if(unique.length < 2) return;
    manualCandidates.push({
      name:adminPlayerNameLabel(unique[0]),
      reason:'Même nom/prénom, date de naissance absente ou différente',
      players:unique.map(compactAdminMergePlayer)
    });
  });
  strictGroups.sort((a,b) => a.keep.label.localeCompare(b.keep.label, 'fr'));
  manualCandidates.sort((a,b) => a.name.localeCompare(b.name, 'fr'));
  return {
    generatedAtIso:new Date().toISOString(),
    rule:'Fusion automatique seulement si nom + prénom + date de naissance identiques.',
    refCollections:adminPlayerRefCollections(),
    strictGroups,
    manualCandidates,
    groupsToMerge:strictGroups.length,
    duplicatePlayersToArchive:strictGroups.reduce((sum, group) => sum + group.duplicateIds.length, 0)
  };
}
async function adminBuildDuplicateMergePlan(){
  if(!guardAdminAction()) return buildAdminDuplicateMergePlan([]);
  const players = await adminListRawPlayers();
  return buildAdminDuplicateMergePlan(players);
}
async function adminMergePlayers({primaryPlayerId, duplicatePlayerId}={}){
  if(!guardAdminAction()) return;
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  if(!primaryPlayerId || !duplicatePlayerId || primaryPlayerId === duplicatePlayerId) throw new Error('Choisis deux fiches différentes.');
  const primaryRef = firebaseFns.doc(db,'players',primaryPlayerId);
  const duplicateRef = firebaseFns.doc(db,'players',duplicatePlayerId);
  const [primarySnap, duplicateSnap] = await Promise.all([firebaseFns.getDoc(primaryRef), firebaseFns.getDoc(duplicateRef)]);
  if(!primarySnap.exists() || !duplicateSnap.exists()) throw new Error('Une des deux fiches est introuvable.');
  const primary = {playerId:primaryPlayerId, ...primarySnap.data()};
  const duplicate = {playerId:duplicatePlayerId, ...duplicateSnap.data()};
  const refCounts = {};
  for(const collectionName of adminPlayerRefCollections()){
    refCounts[collectionName] = await updatePlayerRefsInCollection(collectionName, duplicatePlayerId, primaryPlayerId);
  }
  const fill = {};
  ['photo','birth','dateNaissance','poste','numero','commentaireInterne','team','teamId','categorie','subCategory'].forEach(key => {
    if((primary[key] == null || primary[key] === '') && duplicate[key]) fill[key] = duplicate[key];
  });
  if(Object.keys(fill).length) await firebaseFns.setDoc(primaryRef, {...fill, updatedAt:firebaseFns.serverTimestamp(), updatedAtIso:new Date().toISOString(), updatedBy:currentUser.uid, updatedByEmail:currentUser.email || ''}, {merge:true});
  await firebaseFns.setDoc(duplicateRef, {
    status:'archived',
    archivedReason:'Fusion doublon',
    mergedIntoPlayerId:primaryPlayerId,
    updatedAt:firebaseFns.serverTimestamp(),
    updatedAtIso:new Date().toISOString(),
    updatedBy:currentUser.uid,
    updatedByEmail:currentUser.email || ''
  }, {merge:true});
  await writeChangeLog({
    collectionName:'players',
    documentId:duplicatePlayerId,
    action:'merge',
    before:duplicate,
    after:{...duplicate,status:'archived',mergedIntoPlayerId:primaryPlayerId},
    changes:{mergedIntoPlayerId:{before:'',after:primaryPlayerId},status:{before:duplicate.status||'',after:'archived'},references:{before:duplicatePlayerId,after:primaryPlayerId}},
    summary:`Fusion doublon : ${duplicate.displayName || duplicate.nom || duplicatePlayerId} → ${primary.displayName || primary.nom || primaryPlayerId}. Références transférées : ${Object.entries(refCounts).map(([k,v])=>`${k} ${v}`).join(', ')}`
  });
  await pullCentralPlayersToLocal(false).catch(()=>{});
  notifyFramesPlayersUpdated();
  return {primaryPlayerId, duplicatePlayerId, refCounts, filledFields:Object.keys(fill)};
}
async function adminMergeDuplicatePlan(){
  if(!guardAdminAction()) return {mergedPlayers:0, groupsMerged:0, results:[]};
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const plan = await adminBuildDuplicateMergePlan();
  const results = [];
  for(const group of plan.strictGroups){
    for(const duplicatePlayerId of group.duplicateIds){
      results.push(await adminMergePlayers({primaryPlayerId:group.keepId, duplicatePlayerId}));
    }
  }
  await writeChangeLog({
    collectionName:'players',
    documentId:'duplicate-merge-plan',
    action:'merge-plan',
    before:{},
    after:{groupsMerged:plan.strictGroups.length, mergedPlayers:results.length, rule:plan.rule},
    changes:{mergedPlayers:{before:0, after:results.length}},
    summary:`Fusion stricte doublons : ${results.length} fiches archivées sur ${plan.strictGroups.length} groupes.`
  });
  return {groupsMerged:plan.strictGroups.length, mergedPlayers:results.length, results};
}
async function adminRepairPlayerIdsByIdentity(){
  if(!guardAdminAction()) return {repaired:0, skipped:0, references:{}};
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const service = playersService();
  const players = await adminListRawPlayers();
  const report = {repaired:0, skipped:0, references:{}, details:[]};
  for(const player of players){
    const nom = String(player.nom || '').trim().toUpperCase();
    const prenom = String(player.prenom || '').trim().toUpperCase();
    const birth = String(player.birth || player.dateNaissance || '').trim();
    const currentId = player.documentId || player.id || player.playerId;
    const canonicalId = service?.canonicalPlayerId ? service.canonicalPlayerId({...player, nom, prenom, birth}) : stableFirestoreId('player', prenom, nom, birth);
    if(!currentId || !canonicalId || currentId === canonicalId){ report.skipped++; continue; }
    const canonicalRef = firebaseFns.doc(db, 'players', canonicalId);
    const legacyIds = [...new Set([...(Array.isArray(player.legacyPlayerIds) ? player.legacyPlayerIds : []), player.legacyPlayerId, currentId].filter(Boolean))];
    const {documentId, ...playerData} = player;
    await firebaseFns.setDoc(canonicalRef, {
      ...playerData,
      id:canonicalId,
      playerId:canonicalId,
      legacyPlayerId:legacyIds[0] || currentId,
      legacyPlayerIds:legacyIds,
      updatedAt:firebaseFns.serverTimestamp(),
      updatedAtIso:new Date().toISOString(),
      updatedBy:currentUser.uid,
      updatedByEmail:currentUser.email || ''
    }, {merge:true});
    const refCounts = {};
    for(const collectionName of adminPlayerRefCollections()){
      refCounts[collectionName] = await updatePlayerRefsInCollection(collectionName, currentId, canonicalId);
      report.references[collectionName] = (report.references[collectionName] || 0) + refCounts[collectionName];
    }
    await firebaseFns.setDoc(firebaseFns.doc(db, 'players', currentId), {
      status:'archived',
      archivedReason:'playerId réparé vers prénom-nom-dateNaissance',
      mergedIntoPlayerId:canonicalId,
      updatedAt:firebaseFns.serverTimestamp(),
      updatedAtIso:new Date().toISOString(),
      updatedBy:currentUser.uid,
      updatedByEmail:currentUser.email || ''
    }, {merge:true});
    report.repaired++;
    report.details.push({from:currentId, to:canonicalId, references:refCounts});
  }
  await writeChangeLog({
    collectionName:'players',
    documentId:'repair-playerids-by-identity',
    action:'repair-playerids',
    before:{},
    after:report,
    changes:{repaired:{before:0, after:report.repaired}},
    summary:`Réparation playerId prénom-nom-dateNaissance : ${report.repaired} fiche(s), références transférées.`
  });
  await pullCentralPlayersToLocal(false).catch(()=>{});
  notifyFramesPlayersUpdated();
  return report;
}
function buildCleanPlayersReference(rows=[], options={}){
  const service = playersService();
  const sourceSeason = options.sourceSeason || '2025-2026';
  const source = options.source || 'Migration propre CoachPulse';
  const normalized = rows.map(row => service?.normalizePlayer ? service.normalizePlayer({...row, season:row.season || row.saison || sourceSeason, source, status:'active'}) : normalizePlayer({...row, season:row.season || row.saison || sourceSeason, source, status:'active'}));
  const players = service?.dedupePlayers ? service.dedupePlayers(normalized) : sortPlayersForApp(normalized);
  const ids = new Set();
  const duplicates = [];
  players.forEach(player => {
    const id = player.playerId || player.id;
    if(ids.has(id)) duplicates.push(id);
    ids.add(id);
  });
  const categories = {};
  players.forEach(player => {
    const key = `${player.categorie || '-'} / ${player.subCategory || '-'}`;
    categories[key] = (categories[key] || 0) + 1;
  });
  return {
    players,
    report:{
      sourceRows:rows.length,
      cleanPlayers:players.length,
      duplicates,
      withPhoto:players.filter(player => player.photo).length,
      categories
    }
  };
}
async function adminAnalyzeCleanPlayersReference(rows=[], options={}){
  if(!guardAdminAction()) return {players:[], report:{}};
  return buildCleanPlayersReference(rows, options);
}
async function adminApplyCleanPlayersReference(rows=[], options={}){
  if(!guardAdminAction()) return {written:0, archived:0};
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const {players, report} = buildCleanPlayersReference(rows, options);
  if(players.length !== 127) throw new Error(`Migration bloquée : ${players.length} joueuses détectées au lieu de 127.`);
  if(report.duplicates.length) throw new Error(`Migration bloquée : ${report.duplicates.length} doublons playerId dans la source.`);
  await exportCentralFirestore('json');
  const existing = await adminListRawPlayers();
  const cleanIds = new Set(players.map(player => player.playerId || player.id));
  const writes = [];
  const now = new Date().toISOString();
  players.forEach(player => {
    writes.push(firebaseFns.setDoc(firebaseFns.doc(db, 'players', player.playerId), {
      ...player,
      status:'active',
      migrationBatch:'clean-reference-2026-2027',
      updatedAt:firebaseFns.serverTimestamp(),
      updatedAtIso:now,
      updatedBy:currentUser.uid,
      updatedByEmail:currentUser.email || ''
    }, {merge:true}));
    if(player.teamId && player.team){
      writes.push(firebaseFns.setDoc(firebaseFns.doc(db, 'teams', player.teamId), {
        teamId:player.teamId,
        name:player.team,
        category:player.categorie || '',
        source:'Migration propre CoachPulse',
        updatedAt:firebaseFns.serverTimestamp(),
        updatedAtIso:now
      }, {merge:true}));
    }
  });
  let archived = 0;
  existing.forEach(player => {
    const id = player.playerId || player.id;
    if(!id || cleanIds.has(id) || String(player.status || '').toLowerCase() === 'archived') return;
    archived++;
    writes.push(firebaseFns.setDoc(firebaseFns.doc(db, 'players', id), {
      status:'archived',
      archivedReason:'Migration propre vers référentiel 127 joueuses',
      migrationBatch:'clean-reference-2026-2027',
      updatedAt:firebaseFns.serverTimestamp(),
      updatedAtIso:now,
      updatedBy:currentUser.uid,
      updatedByEmail:currentUser.email || ''
    }, {merge:true}));
  });
  await Promise.all(writes);
  await writeChangeLog({
    collectionName:'players',
    documentId:'clean-reference-2026-2027',
    action:'clean-migration',
    before:{existingPlayers:existing.length},
    after:{cleanPlayers:players.length, archivedPlayers:archived, categories:report.categories},
    changes:{players:{before:existing.length, after:players.length}, archived:{before:0, after:archived}},
    summary:`Migration base joueuses propre : ${players.length} fiches actives, ${archived} anciennes fiches archivées.`
  });
  await pullCentralPlayersToLocal(false).catch(()=>{});
  notifyFramesPlayersUpdated();
  return {written:players.length, archived, report};
}
function canUseMedical(action='read'){
  return hasModulePermission(getModule('medical'), action);
}
function guardMedical(action='read'){
  if(canUseMedical(action)) return true;
  notifyWarning(action === 'importExport' ? 'Export médical réservé aux éditeurs autorisés.' : 'Accès médical non autorisé.');
  return false;
}
function medicalCapabilities(){
  return {role:getCurrentUserRole(), canRead:canUseMedical('read'), canWrite:canUseMedical('write'), canExport:canUseMedical('importExport')};
}
function canUseAthletic(action='read'){
  return hasModulePermission(getModule('tests-athletiques'), action);
}
function guardAthletic(action='read'){
  if(canUseAthletic(action)) return true;
  notifyWarning(action === 'importExport' ? 'Export tests athlétiques réservé aux administrateurs / responsables.' : 'Accès tests athlétiques non autorisé pour ce rôle.');
  return false;
}
function athleticCapabilities(){
  return {role:getCurrentUserRole(), canRead:canUseAthletic('read'), canWrite:canUseAthletic('write'), canDelete:canUseAthletic('write'), canExport:canUseAthletic('importExport')};
}
function canUseTechnical(action='read'){
  return hasModulePermission(getModule('tests'), action);
}
function guardTechnical(action='read'){
  if(canUseTechnical(action)) return true;
  notifyWarning(action === 'importExport' ? 'Export tests techniques réservé aux administrateurs / responsables.' : 'Accès tests techniques non autorisé pour ce rôle.');
  return false;
}
function technicalCapabilities(){
  return {role:getCurrentUserRole(), canRead:canUseTechnical('read'), canWrite:canUseTechnical('write'), canDelete:canUseTechnical('write'), canExport:canUseTechnical('importExport')};
}
function localMedicalPayload(){
  return parseStoredJson('coachpulse:medicalData', {injuries:[], injuryUpdates:[], medicalAppointments:[], rehabRoutines:[], medicalFollowUps:[]});
}
function saveLocalMedicalPayload(payload){
  storage.setJson('coachpulse:medicalData', payload || {injuries:[], injuryUpdates:[], medicalAppointments:[], rehabRoutines:[], medicalFollowUps:[]}, {recover:true});
}
function medicalTeamIdsFromSources(...sources){
  return [...new Set(sources.flatMap(source => [
    source?.teamId,
    source?.team_id,
    source?.team?.teamId,
    source?.teamSnapshot?.teamId,
    source?.playerSnapshot?.teamId,
    ...(Array.isArray(source?.teamIds) ? source.teamIds : []),
    ...(Array.isArray(source?.teamSnapshot?.teamIds) ? source.teamSnapshot.teamIds : []),
    ...(Array.isArray(source?.playerSnapshot?.teamIds) ? source.playerSnapshot.teamIds : [])
  ]).map(value => String(value || '').trim()).filter(Boolean))];
}
function medicalPlayerSnapshot(player={}, seasonPlayer={}, incomingSnapshot={}){
  const teamIds = medicalTeamIdsFromSources(incomingSnapshot, player, seasonPlayer);
  const teamId = seasonPlayer.teamId || player.teamId || incomingSnapshot.teamId || teamIds[0] || '';
  return {
    ...(incomingSnapshot || {}),
    playerId:seasonPlayer.playerId || player.playerId || player.id || incomingSnapshot.playerId || '',
    nom:String(seasonPlayer.nom || player.nom || incomingSnapshot.nom || '').toUpperCase(),
    prenom:String(seasonPlayer.prenom || player.prenom || incomingSnapshot.prenom || '').toUpperCase(),
    displayName:seasonPlayer.displayName || player.displayName || incomingSnapshot.displayName || '',
    categorie:seasonPlayer.categorie || player.categorie || incomingSnapshot.categorie || '',
    subCategory:seasonPlayer.subCategory || seasonPlayer.sousCategorie || player.subCategory || incomingSnapshot.subCategory || '',
    team:seasonPlayer.team || player.team || incomingSnapshot.team || '',
    teamId,
    teamIds,
    photo:seasonPlayer.photo || player.photo || incomingSnapshot.photo || '',
    poste:seasonPlayer.poste || player.poste || incomingSnapshot.poste || ''
  };
}
function scopedMedicalRow(row={}){
  const teamIds = medicalTeamIdsFromSources(row, row.playerSnapshot);
  return {
    ...row,
    teamId:row.teamId || row.playerSnapshot?.teamId || teamIds[0] || '',
    teamIds,
    playerSnapshot:row.playerSnapshot ? {
      ...row.playerSnapshot,
      teamId:row.playerSnapshot.teamId || row.teamId || teamIds[0] || '',
      teamIds:medicalTeamIdsFromSources(row.playerSnapshot, row)
    } : row.playerSnapshot
  };
}
function localAthleticPayload(){
  return parseStoredJson('coachpulse:athleticTests', []);
}
function saveLocalAthleticPayload(payload){
  return setLocalStorageWithQuotaRecovery('coachpulse:athleticTests', JSON.stringify(Array.isArray(payload) ? payload : []));
}
function localTechnicalPayload(){
  return parseStoredJson('coachStatsV13Rows', []).filter(row => row?.deleted !== true);
}
function saveLocalTechnicalPayload(payload){
  const stored = setLocalStorageWithQuotaRecovery('coachStatsV13Rows', JSON.stringify(Array.isArray(payload) ? payload : []));
  if(stored === false) throw new Error('Sauvegarde locale des tests techniques impossible. Les données cloud n’ont pas été modifiées.');
  return stored;
}
function athleticRowStorageId(row={}, fallback=''){
  return String(row.physicalTestId || row.testId || row.id || fallback || '').trim();
}
function technicalRowStorageId(row={}, fallback=''){
  return String(row.technicalTestId || row.testId || row.id || fallback || '').trim();
}
function localDeletedAthleticTestIds(){
  return new Set(parseStoredJson('coachpulse:athleticTests:deletedIds', []).map(id => String(id || '').trim()).filter(Boolean));
}
function saveDeletedAthleticTestIds(ids){
  return setLocalStorageWithQuotaRecovery('coachpulse:athleticTests:deletedIds', JSON.stringify([...new Set(ids)].filter(Boolean)));
}
function markAthleticTestDeleted(testId){
  const id = String(testId || '').trim();
  if(!id) return;
  const ids = localDeletedAthleticTestIds();
  ids.add(id);
  saveDeletedAthleticTestIds(ids);
}
function unmarkAthleticTestDeleted(testId){
  const id = String(testId || '').trim();
  if(!id) return;
  const ids = localDeletedAthleticTestIds();
  if(ids.delete(id)) saveDeletedAthleticTestIds(ids);
}
async function cloudDeletedAthleticTestIds(players=[]){
  if(!db || !currentUser) return new Set();
  const docsFromSnap = snap => {
    const rows = [];
    snap.forEach(docSnap => rows.push({id:docSnap.id, physicalTestId:docSnap.id, ...docSnap.data()}));
    return rows;
  };
  const readWhere = async (field, operator, value) => {
    const q = firebaseFns.query(firebaseFns.collection(db, 'physicalTestDeletions'), firebaseFns.where(field, operator, value));
    return docsFromSnap(await firebaseFns.getDocs(q));
  };
  const chunkValues = values => {
    const clean = [...new Set((values || []).map(value => String(value || '').trim()).filter(Boolean))];
    const out = [];
    for(let i=0;i<clean.length;i+=10) out.push(clean.slice(i,i+10));
    return out;
  };
  const readRows = async () => {
    if(isAdmin() || canAccessAllPlayersForModule('tests-athletiques')){
      return docsFromSnap(await firebaseFns.getDocs(firebaseFns.collection(db, 'physicalTestDeletions')));
    }
    const reads = [];
    chunkValues(getAuthorizedTeamIds()).forEach(chunk => {
      reads.push(readWhere('teamId', 'in', chunk));
      reads.push(readWhere('teamIds', 'array-contains-any', chunk));
      reads.push(readWhere('playerSnapshot.teamId', 'in', chunk));
      reads.push(readWhere('playerSnapshot.teamIds', 'array-contains-any', chunk));
    });
    chunkValues(players.map(player => player.playerId || player.id).filter(Boolean)).forEach(chunk => reads.push(readWhere('playerId', 'in', chunk)));
    const rows = reads.length ? (await Promise.all(reads.map(promise => promise.catch(() => [])))).flat() : [];
    return [...new Map(rows.map(row => [row.id || row.physicalTestId || row.testId, row])).values()];
  };
  const rows = scopedRecordsForModuleAccess(await readRows(), 'tests-athletiques');
  return new Set(rows.map(row => athleticRowStorageId(row)).filter(Boolean));
}
async function bundledAthleticPayload(){
  try{
    const response = await fetch('data/tests-athletiques-2025-2026.json', {cache:'no-store'});
    if(!response.ok) return [];
    const rows = await response.json();
    return Array.isArray(rows) ? rows : [];
  }catch(_){
    return [];
  }
}
function normalizeAthleticToken(value){
  return String(value || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
}
function athleticNumber(value){
  if(value === '' || value == null) return '';
  const clean = String(value).replace(',', '.').replace(/[^\d.-]/g, '');
  const n = Number(clean);
  return Number.isFinite(n) ? n : '';
}
const ATHLETIC_METRICS = {
  vma:{type:'vma', label:'VMA', unit:'km/h', direction:'high'},
  vmi:{type:'vmi', label:'VMI 30/15 IFT', unit:'km/h', direction:'high'},
  illinois:{type:'illinois', label:'Illinois', unit:'s', direction:'low'},
  v10s:{type:'v10s', label:'Vitesse 10m', unit:'s', direction:'low'},
  v10kmh:{type:'v10kmh', label:'Vitesse 10m', unit:'km/h', direction:'high'},
  v40s:{type:'v40s', label:'Vitesse 40m', unit:'s', direction:'low'},
  v40kmh:{type:'v40kmh', label:'Vitesse 40m', unit:'km/h', direction:'high'},
  cmj:{type:'cmj', label:'CMJ', unit:'cm', direction:'high'}
};
function athleticMetricsFromTests(tests={}, comment=''){
  return Object.entries(ATHLETIC_METRICS).map(([key, meta]) => {
    const value = athleticNumber(tests?.[key]);
    if(value === '') return null;
    return {
      type:meta.type,
      label:meta.label,
      result:value,
      unit:meta.unit,
      direction:meta.direction,
      comment:comment || ''
    };
  }).filter(Boolean);
}
function athleticDateValue(row={}){
  return row.date || row.testDate || row.test_date || row.dateTest || row.createdAtIso?.slice?.(0, 10) || '';
}
function normalizeAthleticDate(value){
  const text = String(value || '').trim();
  if(!text) return '';
  const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if(iso){
    const [, y, m, d] = iso;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const fr = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if(fr){
    const [, d, m, y] = fr;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
}
function normalizeAthleticSeason(value, dateValue){
  const text = String(value || '').trim();
  if(/^\d{4}-\d{4}$/.test(text)) return text;
  const date = normalizeAthleticDate(dateValue);
  return date ? seasonFromDate(date) : seasonFromDate(new Date());
}
function athleticMetricKey(label='', row={}){
  const key = normalizeAthleticToken(label || row.testName || row.testType || row.type || row.metric);
  const unit = normalizeAthleticToken(row.unit || row.unite);
  if(!key) return '';
  if(key.includes('vmi') || key.includes('ift') || key.includes('3015')) return 'vmi';
  if(key.includes('illinois') || key.includes('agilite')) return 'illinois';
  if(key.includes('cmj') || key.includes('detente') || key.includes('jump') || key.includes('puissance')) return 'cmj';
  if(key.includes('10m') || key.includes('vitesse10') || key.includes('sprint10')){
    return key.includes('kmh') || unit.includes('kmh') ? 'v10kmh' : 'v10s';
  }
  if(key.includes('40m') || key.includes('vitesse40') || key.includes('sprint40')){
    return key.includes('kmh') || unit.includes('kmh') ? 'v40kmh' : 'v40s';
  }
  if(['vma','vmi','illinois','v10s','v10kmh','v40s','v40kmh','cmj'].includes(key)) return key;
  return '';
}
function athleticTestsFromRow(row={}){
  const tests = {};
  const source = row.tests && typeof row.tests === 'object' ? row.tests : {};
  ['vma','vmi','illinois','v10s','v10kmh','v40s','v40kmh','cmj'].forEach(key => {
    const value = athleticNumber(source[key] ?? row[key]);
    if(value !== '') tests[key] = value;
  });
  if(Array.isArray(row.metrics)){
    row.metrics.forEach(metric => {
      const metricKey = athleticMetricKey(metric.type || metric.label || metric.testName, metric);
      const value = athleticNumber(metric.result ?? metric.value ?? metric.valeur ?? metric.score);
      if(metricKey && value !== '') tests[metricKey] = value;
    });
  }
  const metricKey = athleticMetricKey(row.testName || row.testType || row.type || row.metric, row);
  if(metricKey){
    const value = athleticNumber(row.value ?? row.valeur ?? row.result ?? row.resultat ?? row.score);
    if(value !== '') tests[metricKey] = value;
  }
  return tests;
}
const TECHNICAL_TEST_KEYS = ['max_pfp','max_pfm','max_alt','max_tete','reg_pfp','reg_pfm','reg_alt','reg_tete','mouv_pfp','mouv_pfm','mouv_alt'];
function technicalNumber(value){
  if(value === '' || value == null) return '';
  const clean = String(value).replace(',', '.').replace(/[^\d.-]/g, '');
  const n = Number(clean);
  return Number.isFinite(n) ? n : '';
}
function technicalTestsFromRow(row={}){
  const service = window.CoachPulseTechnicalTestsService;
  if(service?.testsFromRow) return service.testsFromRow(row);
  const tests = {};
  const source = row.tests && typeof row.tests === 'object' ? row.tests : {};
  TECHNICAL_TEST_KEYS.forEach(key => {
    const value = technicalNumber(source[key] ?? row[key]);
    if(value !== '') tests[key] = value;
  });
  return tests;
}
function technicalLegacyMetricKey(row={}){
  return window.CoachPulseTechnicalTestsService?.legacyMetricKey?.(row.testName || row.testType || row.metric || row.type) || '';
}
function technicalRowIsFinalized(row={}){
  return !(row.finalized === false || row.status === 'draft' || row.status === 'pending');
}
function playerSearchKey(value){
  return normalizeAthleticToken(value);
}
function athleticNameVariants(value){
  const text = String(value || '').trim();
  const tokens = text.split(/\s+/).filter(Boolean);
  const variants = new Set([playerSearchKey(text)]);
  if(tokens.length > 1){
    variants.add(playerSearchKey([...tokens].reverse().join(' ')));
    variants.add(playerSearchKey(tokens.filter(token => token.length > 1).join(' ')));
    variants.add(playerSearchKey(tokens.filter(token => token.length > 1).reverse().join(' ')));
  }
  return [...variants].filter(Boolean);
}
function athleticRowNameCandidates(row={}){
  const lastName = row.nom || row.lastName || row.lastname || row.playerLastName || row.playerSnapshot?.nom;
  const firstName = row.prenom || row.prénom || row.firstName || row.firstname || row.playerFirstName || row.playerSnapshot?.prenom;
  return [
    row.playerName,
    row.joueuse,
    row.name,
    row.fullName,
    row.displayName,
    row.playerSnapshot?.displayName,
    `${firstName || ''} ${lastName || ''}`,
    `${lastName || ''} ${firstName || ''}`
  ];
}
function athleticPlayerLookup(players=[]){
  const byId = new Map();
  const byName = new Map();
  players.forEach(player => {
    const id = player.playerId || player.id;
    if(id) byId.set(id, player);
    [player.legacyPlayerId, ...(Array.isArray(player.legacyPlayerIds) ? player.legacyPlayerIds : []), ...(Array.isArray(player.previousPlayerIds) ? player.previousPlayerIds : [])]
      .map(value => String(value || '').trim()).filter(Boolean).forEach(value => byId.set(value, player));
    const names = [
      player.displayName,
      player.playerName,
      `${player.prenom || ''} ${player.nom || ''}`,
      `${player.nom || ''} ${player.prenom || ''}`
    ].flatMap(athleticNameVariants).filter(Boolean);
    names.forEach(name => { if(!byName.has(name)) byName.set(name, player); });
  });
  return {byId, byName};
}
function resolveAthleticPlayer(row={}, lookup={}){
  const id = row.playerId || row.idPlayer || row.player?.playerId || row.playerSnapshot?.playerId;
  if(id && lookup.byId?.has(id)) return lookup.byId.get(id);
  const names = athleticRowNameCandidates(row)
    .flatMap(athleticNameVariants)
    .filter(Boolean);
  return names.map(name => lookup.byName?.get(name)).find(Boolean) || null;
}
function athleticTeamIdsFromSources(...sources){
  return [...new Set(sources.flatMap(source => [
    source?.teamId,
    source?.team_id,
    source?.team?.teamId,
    source?.teamSnapshot?.teamId,
    source?.playerSnapshot?.teamId,
    ...(Array.isArray(source?.teamIds) ? source.teamIds : []),
    ...(Array.isArray(source?.teamSnapshot?.teamIds) ? source.teamSnapshot.teamIds : []),
    ...(Array.isArray(source?.playerSnapshot?.teamIds) ? source.playerSnapshot.teamIds : [])
  ]).map(value => String(value || '').trim()).filter(Boolean))];
}
function normalizeAthleticRows(rawRows=[], players=[]){
  const service = playersService();
  const lookup = athleticPlayerLookup(players);
  const grouped = new Map();
  rawRows.forEach((raw, idx) => {
    const tests = athleticTestsFromRow(raw);
    if(!Object.keys(tests).length) return;
    const date = normalizeAthleticDate(athleticDateValue(raw));
    const season = normalizeAthleticSeason(raw.season || raw.saison, date);
    const rawPlayer = resolveAthleticPlayer(raw, lookup);
    const playerId = rawPlayer?.playerId || rawPlayer?.id || raw.playerId || raw.playerSnapshot?.playerId || '';
    if(!playerId) return;
    const seasonPlayer = rawPlayer && service?.playerForSeason ? service.playerForSeason(rawPlayer, season) : (rawPlayer || raw.playerSnapshot || {});
    const canonicalId = seasonPlayer.playerId || seasonPlayer.id || playerId;
    const teamIds = athleticTeamIdsFromSources(raw, raw.playerSnapshot, rawPlayer, seasonPlayer);
    const teamId = seasonPlayer.teamId || raw.teamId || raw.playerSnapshot?.teamId || teamIds[0] || '';
    const groupId = stableFirestoreId('physicalTest', canonicalId, date || 'date-inconnue', season);
    const previous = grouped.get(groupId) || {
      id:groupId,
      physicalTestId:groupId,
      testId:groupId,
      playerId:canonicalId,
      playerName:seasonPlayer.displayName || `${seasonPlayer.prenom || ''} ${seasonPlayer.nom || ''}`.trim() || raw.playerName || raw.joueuse || '',
      playerSnapshot:{
        playerId:canonicalId,
        nom:seasonPlayer.nom || raw.playerSnapshot?.nom || '',
        prenom:seasonPlayer.prenom || raw.playerSnapshot?.prenom || '',
        displayName:seasonPlayer.displayName || raw.playerSnapshot?.displayName || raw.playerName || raw.joueuse || '',
        categorie:seasonPlayer.categorie || raw.categorie || raw.category || '',
        subCategory:seasonPlayer.subCategory || raw.subCategory || raw.sousCategorie || '',
        team:seasonPlayer.team || raw.team || raw.equipe || '',
        teamId,
        teamIds,
        photo:seasonPlayer.photo || raw.playerSnapshot?.photo || ''
      },
      date,
      season,
      categorie:seasonPlayer.categorie || raw.categorie || raw.category || '',
      subCategory:seasonPlayer.subCategory || raw.subCategory || raw.sousCategorie || '',
      team:seasonPlayer.team || raw.team || raw.equipe || '',
      teamId,
      teamIds,
      tests:{},
      metrics:[],
      finalized:raw.finalized === true || raw.status === 'finalized',
      finalizedAtIso:raw.finalizedAtIso || '',
      finalizedBy:raw.finalizedBy || '',
      finalizedByEmail:raw.finalizedByEmail || '',
      comment:raw.comment || raw.commentaire || raw.note || '',
      source:raw.source || 'Tests athlétiques'
    };
    const nextTests = {...previous.tests, ...tests};
    const finalized = previous.finalized || raw.finalized === true || raw.status === 'finalized';
    grouped.set(groupId, {
      ...previous,
      originalIds:[...(previous.originalIds || []), raw.physicalTestId || raw.testId || raw.id || `row-${idx}`],
      tests:nextTests,
      finalized,
      status:finalized ? 'finalized' : (previous.status || raw.status || ''),
      finalizedAtIso:previous.finalizedAtIso || raw.finalizedAtIso || '',
      finalizedBy:previous.finalizedBy || raw.finalizedBy || '',
      finalizedByEmail:previous.finalizedByEmail || raw.finalizedByEmail || '',
      metrics:athleticMetricsFromTests(nextTests, previous.comment || raw.comment || raw.commentaire || raw.note || '')
    });
  });
  return [...grouped.values()].sort((a,b) => String(a.date || '').localeCompare(String(b.date || '')));
}
async function moduleListPlayers(filters={}){
  if(!requireAuth()) throw new Error('Connexion Firebase requise.');
  const service = playersService();
  if(service?.readFirestorePlayers && db && currentUser){
    const moduleId = filters.moduleId || filters.module || '';
    const playerListAllScopeModules = new Set(['players','database','stats','teamProfile','playerProfile','tests','tests-athletiques','medical','presences']);
    const accessAllPlayers = getCurrentPermissionLevel() === 'ADMIN'
      || (playerListAllScopeModules.has(moduleId) && canAccessAllPlayersForModule(moduleId));
    return service.readFirestorePlayers({firebaseFns, db, accessAllPlayers, authorizedTeamIds:getAuthorizedTeamIds()});
  }
  if(service?.readCachedPlayers) return service.readCachedPlayers();
  const byId = new Map();
  parseStoredJson('coachpulse:centralPlayers', []).forEach(p => { const id=p.playerId||p.id; if(id) byId.set(id,{...p,playerId:id,id}); });
  parseStoredJson('coachpulse:customPlayers', []).forEach(p => { const id=p.playerId||p.id; if(id) byId.set(id,{...p,playerId:id,id}); });
  if(db && currentUser){
    const snap = await firebaseFns.getDocs(firebaseFns.collection(db, 'players'));
    snap.forEach(docSnap => byId.set(docSnap.id, {id:docSnap.id, playerId:docSnap.id, ...docSnap.data()}));
  }
  return sortPlayersForApp([...byId.values()]);
}
async function listPlayers(filters={}){
  return measureAsync('listPlayers', async () => {
    const players = await moduleListPlayers(filters);
    const service = playersService();
    const filtered = service?.filterPlayers ? service.filterPlayers(players, filters) : sortPlayersForApp(players);
    const hints = await technicalPlayerFootHints().catch(() => readTechnicalPlayerFootHints());
    const enriched = enrichPlayersWithTechnicalFootHints(filtered, hints);
    return filters.moduleId || filters.module
      ? scopedPlayersForModuleAccess(enriched, filters.moduleId || filters.module)
      : filterAuthorizedPlayers(enriched);
  });
}
async function listTeams(filters={}){
  const service = teamsService();
  const accessAllTeams = getCurrentPermissionLevel() === 'ADMIN';
  const teams = service?.listTeams && db && currentUser ? await service.listTeams(firestoreServiceContext({accessAllTeams, authorizedTeamIds:getAuthorizedTeamIds()}), filters) : (service?.officialTeamRows ? service.officialTeamRows() : []);
  return filterAuthorizedTeams(teams);
}
function seasonFromDate(date=new Date()){
  const service = playersService();
  if(service?.seasonFromDate) return service.seasonFromDate(date);
  const d = date instanceof Date ? date : new Date(date);
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  const year = safe.getFullYear();
  return safe.getMonth() >= 6 ? `${year}-${year + 1}` : `${year - 1}-${year}`;
}
function currentSeason(){ return seasonFromDate(new Date()); }

function matchDocumentId(match={}){
  return String(match.matchId || match.id || stableFirestoreId('match', match.createdAt || match.date, match.teamId || match.team, match.opponent || match.adversaire)).slice(0, 120);
}
function matchEventDocumentId(matchId, event={}, index=0){
  return String(event.eventId || stableFirestoreId('event', matchId, event.ts || event.t || event.minute || index, event.playerId || event.player || '', event.key || event.action || '', index)).slice(0, 120);
}
function matchPlayerHasParticipation(player={}){
  const seconds = Number(player.seconds ?? player.playingSeconds ?? player.tempsSecondes ?? player.playedSeconds ?? 0);
  const positionSeconds = player.positionSeconds || player.positions || {};
  const positionedSeconds = Object.values(positionSeconds).reduce((total, value) => total + Math.max(0, Number(value) || 0), 0);
  const status = String(player.participationStatus || player.status || '').trim().toUpperCase();
  return seconds > 0 || positionedSeconds > 0 || player.entered === true || player.played === true || player.participated === true
    || ['PLAYED','PARTICIPATED','ENTERED'].includes(status);
}
function matchAssociatedPlayerIds(raw={}){
  const players = raw.players && typeof raw.players === 'object' ? raw.players : {};
  const byName = new Map(Object.entries(players));
  const references = [
    ...(Array.isArray(raw.called) ? raw.called : []),
    ...(Array.isArray(raw.calledPlayers) ? raw.calledPlayers : []),
    ...(Array.isArray(raw.selectedPlayers) ? raw.selectedPlayers : []),
    ...Object.values(raw.lineup || {}),
    ...(Array.isArray(raw.bench) ? raw.bench : []),
    ...Object.entries(players).filter(([, player]) => matchPlayerHasParticipation(player || {})).map(([name]) => name)
  ];
  return [...new Set(references.flatMap(reference => {
    const referenceRow = reference && typeof reference === 'object' ? reference : {};
    const name = typeof reference === 'string' ? reference : (referenceRow.playerName || referenceRow.name || '');
    const player = byName.get(name) || referenceRow;
    return [player?.playerId, player?.playerSnapshot?.playerId, referenceRow.playerId, referenceRow.playerSnapshot?.playerId];
  }).map(value => String(value || '').trim()).filter(Boolean))];
}
function matchSyncCapabilities(){
  return {available:!!(db && currentUser), online:navigator.onLine, canRead:canViewModule('stats'), canWrite:canEditModule('stats')};
}
function canonicalMatchTeamId(raw={}){
  const service=teamsService();
  const rows=service?.officialTeamRows?.()||[];
  const references=[raw.teamId,raw.team_id,raw.teamSnapshot?.teamId,raw.teamSnapshot?.name,raw.team,raw.equipe]
    .map(value=>String(value||'').trim()).filter(Boolean);
  for(const reference of references){
    const exact=rows.find(row=>String(row.teamId||row.id)===reference||String(row.name||'').toUpperCase()===reference.toUpperCase());
    if(exact)return String(exact.teamId||exact.id);
  }
  for(const reference of references){
    const categoryReference=reference.replace(/^(?:team-)+/i,'').replace(/[-_ ]+/g,' ').trim().toUpperCase();
    if(/^U\d+$/.test(categoryReference)){
      const categoryMatches=rows.filter(row=>String(row.category||'').toUpperCase()===categoryReference);
      if(categoryMatches.length!==1)return'';
      return String(categoryMatches[0].teamId||categoryMatches[0].id);
    }
    const candidate=service?.canonicalTeamId?.(reference)||'';
    if(candidate&&rows.some(row=>String(row.teamId||row.id)===candidate))return candidate;
  }
  return'';
}
function normalizeMatchForFirestore(raw={}){
  const matchId = matchDocumentId(raw);
  const createdAt = raw.createdAt || raw.date || new Date().toISOString();
  const team = raw.team || raw.equipe || '';
  const teamId = canonicalMatchTeamId(raw);
  const teamIds = [...new Set([teamId,...(raw.teamIds||[]).map(value=>canonicalMatchTeamId({teamId:value}))].filter(Boolean))];
  const season = raw.season || seasonFromDate(createdAt);
  const matchTypeRaw = String(raw.matchType || raw.match_type || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const matchType = ['championship','championnat','league'].includes(matchTypeRaw) ? 'championship'
    : ['tournament','tournoi'].includes(matchTypeRaw) ? 'tournament'
    : matchTypeRaw === 'futsal' ? 'futsal'
    : ['friendly','amical','match amical'].includes(matchTypeRaw) ? 'friendly' : '';
  const matchTypeLabel = {championship:'Championnat', tournament:'Tournoi', futsal:'Futsal', friendly:'Match amical'}[matchType] || 'Non renseigné';
  const playerIds = matchAssociatedPlayerIds(raw);
  const events = (raw.log || raw.events || raw.actions || []).map((event, index) => ({
    ...event,
    id:matchEventDocumentId(matchId, event, index),
    eventId:matchEventDocumentId(matchId, event, index),
    matchId,
    teamId:event.teamId || teamId,
    teamIds:[...new Set([event.teamId || teamId, ...teamIds].filter(Boolean))],
    minute:event.minute || event.t || '',
    source:event.source || 'Coach Stats'
  }));
  return {
    ...raw,
    id:matchId,
    matchId,
    createdAt,
    date:raw.date || createdAt,
    season,
    matchType,
    matchTypeLabel,
    team,
    teamId,
    teamIds,
    playerIds,
    teamSnapshot:{...(raw.teamSnapshot || {}), team, name:team, teamId, teamIds},
    status:raw.status || 'COMPLETED',
    source:raw.source || 'Coach Stats',
    events
  };
}
async function matchSaveToFirestore(raw={}){
  return matchSavePostMatchTransactional(raw, {entryMode:raw.entryMode || 'LIVE', nextEventsComplete:false});
}

async function matchEventMergeWithRevision(eventId, patch={}){
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const eventRef = firebaseFns.doc(db, 'matchEvents', eventId);
  return firebaseFns.runTransaction(db, async transaction => {
    const eventSnapshot = await transaction.get(eventRef);
    const currentEvent = eventSnapshot.exists() ? (eventSnapshot.data() || {}) : {};
    const matchId = String(patch.matchId || currentEvent.matchId || '').trim();
    if(!matchId) throw Object.assign(new Error('matchId obligatoire pour modifier un événement.'), {code:'INVALID_MATCH_ID'});
    const matchRef = firebaseFns.doc(db, 'matches', matchId);
    const matchSnapshot = await transaction.get(matchRef);
    const currentMatch = matchSnapshot.exists() ? (matchSnapshot.data() || {}) : {};
    const revision = Object.hasOwn(currentMatch, 'revision') ? currentMatch.revision : 0;
    const eventsRevision = Object.hasOwn(currentMatch, 'eventsRevision') ? currentMatch.eventsRevision : 0;
    if(!Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(eventsRevision) || eventsRevision < 0){
      throw Object.assign(new Error('Les revisions du match sont invalides.'), {code:'INVALID_REMOTE_REVISION'});
    }
    const timestamp = firebaseFns.serverTimestamp();
    transaction.set(matchRef, {matchId, revision:revision + 1, eventsRevision:eventsRevision + 1, updatedAt:timestamp}, {merge:true});
    transaction.set(eventRef, {
      ...firestoreSafeData(patch), eventId, matchId, updatedAt:timestamp,
      updatedAtIso:new Date().toISOString(), updatedBy:currentUser.uid, updatedByEmail:currentUser.email || ''
    }, {merge:true});
    return {eventId, matchId, revision:revision + 1, eventsRevision:eventsRevision + 1};
  });
}
async function matchSavePostMatchTransactional(raw={}, options={}){
  const protocol = window.CoachPulseClientWriteProtocol;
  if(!protocol?.assertCompatible) throw Object.assign(new Error('Contrôle du protocole d’écriture indisponible. Le brouillon reste local.'), {code:'CLIENT_WRITE_PROTOCOL_CHECK_FAILED'});
  await protocol.assertCompatible();
  if(!db || !currentUser) throw new Error('Connexion Firebase requise. Le match reste sauvegardé localement.');
  if(!navigator.onLine) throw new Error('Hors ligne. Le match reste en attente de synchronisation.');
  if(!canEditModule('stats')) throw new Error('Droits insuffisants pour synchroniser les matchs.');
  const service = window.CoachPulsePostMatchTransactionalPersistence;
  if(!service?.savePostMatchTransactional) throw new Error('Service transactionnel Après-match indisponible.');
  const normalized = normalizeMatchForFirestore(raw);
  if(!normalized.teamId) throw new Error('Équipe non identifiée. Le match reste en attente de synchronisation.');
  const matchSnapshot = firestoreSafeData({
    ...normalized,
    clientWriteProtocol:protocol.CURRENT_WRITE_PROTOCOL,
    events:undefined,
    entryMode:options.entryMode || raw.entryMode || 'FULL_POST_MATCH',
    statsSource:raw.statsSource || 'MIXED'
  });
  const result = await service.savePostMatchTransactional({
    db,
    firestore:firebaseFns,
    profile:currentProfile || {uid:currentUser.uid, email:currentUser.email || '', role:currentUserRole, status:'ACTIVE'},
    matchId:normalized.matchId,
    expectedRevision:Number.isSafeInteger(raw.revision) ? raw.revision : 0,
    expectedEventsRevision:Number.isSafeInteger(raw.eventsRevision) ? raw.eventsRevision : undefined,
    matchSnapshot,
    nextEvents:normalized.events.map(event => firestoreSafeData(event)),
    nextEventsComplete:options.nextEventsComplete === true,
    deletionStrategy:options.deletionStrategy || raw.deletionStrategy || 'PHYSICAL'
  });
  if(!result?.ok){
    const error = Object.assign(new Error(result?.message || 'La sauvegarde transactionnelle Après-match a échoué.'), result || {});
    throw error;
  }
  return {...result, status:'synced', updatedAtIso:new Date().toISOString()};
}
async function matchPrepareHistoricalEventsRevision(raw={}){
  if(!db || !currentUser) throw new Error('Connexion Firebase requise. Le brouillon reste conservé localement.');
  if(!navigator.onLine) throw new Error('Hors ligne. La préparation sera possible au retour de la connexion.');
  if(!canEditModule('stats')) throw Object.assign(new Error('Droits insuffisants pour préparer ce match.'), {code:'PERMISSION_DENIED'});
  const service = window.CoachPulsePostMatchTransactionalPersistence;
  if(!service?.initializeHistoricalEventsRevision) throw new Error("Service d'initialisation historique indisponible.");
  const normalized = normalizeMatchForFirestore(raw);
  const result = await service.initializeHistoricalEventsRevision({
    db,
    firestore:firebaseFns,
    profile:currentProfile || {uid:currentUser.uid,email:currentUser.email || '',role:currentUserRole,status:'ACTIVE'},
    matchId:normalized.matchId,
    expectedRevision:Number.isSafeInteger(raw.revision) ? raw.revision : 0,
    matchSnapshot:firestoreSafeData(normalized)
  });
  if(!result?.ok) throw Object.assign(new Error(result?.message || 'La préparation sécurisée a échoué.'), result || {});
  return result;
}
async function matchListFromFirestore(filters={}){
  if(!db || !currentUser || !canViewModule('stats')) return [];
  const accessAllMatches = getCurrentPermissionLevel() === 'ADMIN' || getCurrentUserRole() === 'ADMIN';
  const teamIds = [...new Set((filters.teamIds || (filters.teamId ? [filters.teamId] : getAuthorizedTeamIds())).filter(Boolean))];
  if(!accessAllMatches && !teamIds.length) return [];
  const byId = new Map();
  const matchRows = accessAllMatches
    ? await firebaseFns.getDocs(firebaseFns.collection(db, 'matches')).then(snapshot => {
        const rows = [];
        snapshot.forEach(docSnap => rows.push({id:docSnap.id, matchId:docSnap.id, ...docSnap.data()}));
        return rows;
      })
    : await firestoreQueryService().readMatchesByTeams(teamIds, {
        firebaseFns, db, diagnostic:{task:'matches:load', module:'stats', page:'match', function:'matchListFromFirestore', critical:true}
      });
  matchRows.forEach(item => {
    const row = {matchId:item.matchId || item.id, ...item};
    if(filters.season && row.season && row.season !== filters.season) return;
    byId.set(row.id, row);
  });
  const matches = [...byId.values()];
  const eventsByMatch = new Map();
  const addEventSnapshot = eventSnapshot => eventSnapshot.forEach(docSnap => {
    const event = {id:docSnap.id, eventId:docSnap.id, ...docSnap.data()};
    const matchId = String(event.matchId || '');
    if(!matchId) return;
    const events = eventsByMatch.get(matchId) || [];
    events.push(event);
    eventsByMatch.set(matchId, events);
  });
  if(accessAllMatches){
    await Promise.all(matches.map(async match => {
      const matchId = match.matchId || match.id;
      const eventSnapshot = await firebaseFns.getDocs(firebaseFns.query(firebaseFns.collection(db, 'matchEvents'), firebaseFns.where('matchId', '==', matchId)))
        .catch(error => {
          reportFirestoreReadError(error, {
            task:'match-events:load', module:'stats', page:'match', function:'matchListFromFirestore',
            collection:'matchEvents', operation:'LIST', field:'matchId', operator:'==', values:[matchId], matchId,
            query:`where(matchId, ==, ${JSON.stringify(matchId)})`, critical:true
          });
          throw error;
        });
      addEventSnapshot(eventSnapshot);
    }));
  }else{
    const eventRows = await firestoreQueryService().readMatchEventsByTeams(teamIds, {
      firebaseFns, db, diagnostic:{task:'match-events:load', module:'stats', page:'match', function:'matchListFromFirestore', critical:true}
    });
    eventRows.forEach(event => {
      const matchId = String(event.matchId || '');
      if(!matchId) return;
      const events = eventsByMatch.get(matchId) || [];
      events.push(event);
      eventsByMatch.set(matchId, events);
    });
  }
  matches.forEach(match => {
    const matchId = match.matchId || match.id;
    const events = [...new Map((eventsByMatch.get(String(matchId)) || []).map(event => [event.eventId || event.id, {...event, matchId}])).values()];
    if(events.length){
      events.sort((a,b) => ((Number(a.ts || a.t || a.minute) || 0) - (Number(b.ts || b.t || b.minute) || 0))
        || ((Number(a.eventOrder) || 0) - (Number(b.eventOrder) || 0)));
      match.log = events;
      match.events = events;
    }else{
      match.log = Array.isArray(match.log) ? match.log : (Array.isArray(match.events) ? match.events : []);
    }
  });
  return matches.sort((a,b) => String(b.createdAt || b.date || '').localeCompare(String(a.createdAt || a.date || '')));
}
function playerForSeason(player={}, season=currentSeason()){
  const service = playersService();
  return service?.playerForSeason ? service.playerForSeason(player, season) : player;
}
function categorySnapshotForSeason(player={}, season=currentSeason()){
  const service = playersService();
  if(service?.categorySnapshotForSeason) return service.categorySnapshotForSeason(player, season);
  const team = player.team || player.categorie || '';
  return {season, categorie:player.categorie || '', subCategory:player.subCategory || player.sousCategorie || '', team, teamId:teamsService()?.canonicalTeamId?.(team) || (team ? stableFirestoreId('team', team) : '')};
}
async function getPlayer(playerId){
  if(!playerId) return null;
  const players = await listPlayers();
  return players.find(player => (player.playerId || player.id) === playerId) || null;
}
function playerMeasurementsService(){ return window.CoachPulsePlayerMeasurementsService; }
function playerMeasurementsCapabilities(){
  return {canRead:canViewModule('playerProfile')||canViewModule('medical'),canWrite:canEditModule('playerProfile')||canEditModule('medical'),canDelete:canDeleteData('playerProfile')};
}
async function playerMeasurementsList(playerId, options={}){
  const id=String(playerId||'').trim();
  if(!id||!playerMeasurementsCapabilities().canRead) return [];
  const player=await getPlayer(id);
  const moduleId=canViewModule('playerProfile')?'playerProfile':'medical';
  if(!player||!canAccessPlayerForModule(player,moduleId)) throw new Error('Accès non autorisé à cette joueuse.');
  if(!db||!currentUser) throw new Error('Connexion Firebase requise.');
  const query=firebaseFns.query(firebaseFns.collection(db,'playerMeasurements'),firebaseFns.where('playerId','==',id));
  const snap=await firebaseFns.getDocs(query),rows=[];
  snap.forEach(docSnap=>rows.push({measurementId:docSnap.id,id:docSnap.id,...docSnap.data()}));
  const filtered=rows.filter(canAccessRecord),season=String(options.season||'').trim();
  return playerMeasurementsService().sortLatest(season&&season!=='all'?filtered.filter(row=>row.season===season):filtered);
}
async function savePlayerMeasurement(measurementIdValue,input={},editing=false){
  if(!playerMeasurementsCapabilities().canWrite) throw new Error('Modification non autorisée.');
  const clean=playerMeasurementsService().parse(input),player=await getPlayer(clean.playerId);
  const moduleId=canEditModule('playerProfile')?'playerProfile':'medical';
  if(!player||!canAccessPlayerForModule(player,moduleId)||!canAccessRecord(clean)) throw new Error('Accès non autorisé à cette joueuse.');
  const measurementId=measurementIdValue||playerMeasurementsService().measurementId(clean.playerId,clean.measuredAt),ref=firebaseFns.doc(db,'playerMeasurements',measurementId),existing=await firebaseFns.getDoc(ref);
  if(!editing&&existing.exists()) throw new Error('Une mesure existe déjà pour cette joueuse à cette date. Modifie la mesure existante.');
  const payload={...clean,measurementId,updatedAtIso:new Date().toISOString(),updatedBy:currentUser.uid,updatedByEmail:currentUser.email||''};
  if(!existing.exists()) payload.createdAtIso=payload.updatedAtIso;
  await firebaseFns.setDoc(ref,{...payload,updatedAt:firebaseFns.serverTimestamp()},{merge:editing});
  invalidateAppDataCaches('all');return payload;
}
function playerMeasurementsAdd(input={}){ return savePlayerMeasurement('',input,false); }
function playerMeasurementsUpdate(measurementId,input={}){ if(!measurementId)throw new Error('Mesure introuvable.');return savePlayerMeasurement(measurementId,input,true); }
async function playerMeasurementsDelete(measurementId){
  if(!playerMeasurementsCapabilities().canDelete) throw new Error('Suppression non autorisée.');
  const ref=firebaseFns.doc(db,'playerMeasurements',measurementId),snap=await firebaseFns.getDoc(ref);
  if(!snap.exists()) return false;if(!canAccessRecord(snap.data())) throw new Error('Accès non autorisé à cette joueuse.');
  await firebaseFns.deleteDoc(ref);invalidateAppDataCaches('all');return true;
}
async function medicalListPlayers(){
  if(!guardMedical('read')) return [];
  return listPlayers({moduleId:'medical'});
}
async function medicalListData(){
  if(!guardMedical('read')) return localMedicalPayload();
  const payload = {injuries:[], injuryUpdates:[], medicalAppointments:[], rehabRoutines:[], medicalFollowUps:[]};
  const enrichAndFilter = source => {
    const scopedInjuries = (source.injuries || []).map(scopedMedicalRow);
    const injuryById = new Map(scopedInjuries.map(injury => [injury.injuryId || injury.id, injury]).filter(([id]) => id));
    const inheritScope = row => {
      const parent = injuryById.get(row.injuryId) || {};
      return scopedMedicalRow({
        ...parent,
        ...row,
        playerId:row.playerId || parent.playerId || '',
        teamId:row.teamId || parent.teamId || parent.playerSnapshot?.teamId || '',
        teamIds:row.teamIds || parent.teamIds || parent.playerSnapshot?.teamIds || [],
        playerSnapshot:{...(parent.playerSnapshot || {}), ...(row.playerSnapshot || {})}
      });
    };
    return {
      injuries:scopedRecordsForModuleAccess(scopedInjuries, 'medical'),
      injuryUpdates:scopedRecordsForModuleAccess((source.injuryUpdates || []).map(inheritScope), 'medical'),
      medicalAppointments:scopedRecordsForModuleAccess((source.medicalAppointments || []).map(inheritScope), 'medical'),
      rehabRoutines:scopedRecordsForModuleAccess((source.rehabRoutines || []).map(inheritScope), 'medical'),
      medicalFollowUps:scopedRecordsForModuleAccess((source.medicalFollowUps || []).map(inheritScope), 'medical')
    };
  };
  if(db && currentUser){
    const docsFromSnap = snap => {
      const rows = [];
      snap.forEach(docSnap => rows.push({id:docSnap.id, ...docSnap.data()}));
      return rows;
    };
    const readAll = async collectionName => docsFromSnap(await firebaseFns.getDocs(firebaseFns.collection(db, collectionName)));
    const readWhere = async (collectionName, field, operator, value) => {
      const q = firebaseFns.query(firebaseFns.collection(db, collectionName), firebaseFns.where(field, operator, value));
      return docsFromSnap(await firebaseFns.getDocs(q));
    };
    const readScopedMedicalRows = async collectionName => {
      if(isAdmin() || canAccessAllPlayersForModule('medical')) return readAll(collectionName);
      const authorizedTeamIds = getAuthorizedTeamIds();
      const playerIds = (await listPlayers()).map(player => player.playerId || player.id).filter(Boolean);
      const chunks = rows => {
        const out = [];
        for(let i=0;i<rows.length;i+=10) out.push(rows.slice(i,i+10));
        return out;
      };
      const reads = [];
      chunks(authorizedTeamIds).forEach(chunk => {
        reads.push(readWhere(collectionName, 'teamId', 'in', chunk));
        reads.push(readWhere(collectionName, 'teamIds', 'array-contains-any', chunk));
        reads.push(readWhere(collectionName, 'playerSnapshot.teamId', 'in', chunk));
        reads.push(readWhere(collectionName, 'playerSnapshot.teamIds', 'array-contains-any', chunk));
      });
      chunks(playerIds).forEach(chunk => reads.push(readWhere(collectionName, 'playerId', 'in', chunk)));
      const rows = reads.length ? (await Promise.all(reads.map(promise => promise.catch(() => [])))).flat() : [];
      return [...new Map(rows.map(row => [row.id, row])).values()];
    };
    for(const [collection, key] of [['injuries','injuries'], ['injuryUpdates','injuryUpdates'], ['medicalAppointments','medicalAppointments'], ['rehabRoutines','rehabRoutines'], ['medicalFollowUps','medicalFollowUps']]){
      payload[key] = await readScopedMedicalRows(collection);
    }
    Object.assign(payload, enrichAndFilter(payload));
    saveLocalMedicalPayload(payload);
    return payload;
  }
  return enrichAndFilter(localMedicalPayload());
}
async function medicalSaveInjury(injury={}){
  if(!guardMedical('write')) return null;
  const rawInjury = firestoreSafeData(injury);
  if(!rawInjury.playerId) throw new Error('playerId obligatoire.');
  const now = new Date().toISOString();
  const injuryId = rawInjury.injuryId || rawInjury.id || stableFirestoreId('injury', rawInjury.playerId, rawInjury.declaredAt || now, rawInjury.bodyZone || 'zone');
  const season = rawInjury.season || seasonFromDate(rawInjury.declaredAt || now);
  const player = await getPlayer(rawInjury.playerId);
  if(!player || !canAccessPlayerRecord(player)) throw new Error('Accès non autorisé à cette joueuse.');
  const seasonalPlayer = player ? playerForSeason(player, season) : null;
  const playerSnapshot = medicalPlayerSnapshot(player, seasonalPlayer || {}, rawInjury.playerSnapshot || {});
  const teamIds = medicalTeamIdsFromSources(rawInjury, playerSnapshot, player, seasonalPlayer);
  const teamId = playerSnapshot.teamId || rawInjury.teamId || teamIds[0] || '';
  if(teamId && !canAccessTeamId(teamId)) throw new Error('Accès non autorisé à cette équipe.');
  const clean = firestoreSafeData({
    ...rawInjury,
    id:injuryId,
    injuryId,
    playerId:rawInjury.playerId,
    teamId,
    teamIds,
    playerSnapshot:{...playerSnapshot, teamIds},
    season,
    categorie:playerSnapshot.categorie || rawInjury.categorie || '',
    subCategory:playerSnapshot.subCategory || rawInjury.subCategory || '',
    team:playerSnapshot.team || rawInjury.team || '',
    status:rawInjury.status || rawInjury.availability || 'active',
    bodyZone:rawInjury.bodyZone || '',
    painLevel:Number(rawInjury.painLevel || 0),
    createdAt:rawInjury.createdAt || now,
    updatedAt:now,
    createdBy:rawInjury.createdBy || currentUser?.uid || '',
    createdByEmail:rawInjury.createdByEmail || currentUser?.email || '',
    updatedBy:currentUser?.uid || '',
    updatedByEmail:currentUser?.email || ''
  });
  if(db && currentUser){
    await firebaseFns.setDoc(firebaseFns.doc(db, 'injuries', injuryId), {...clean, updatedAtServer:firebaseFns.serverTimestamp()}, {merge:true});
  }
  const local = localMedicalPayload();
  const idx = local.injuries.findIndex(x => (x.injuryId||x.id) === injuryId);
  if(idx >= 0) local.injuries[idx] = {...local.injuries[idx], ...clean};
  else local.injuries.push(clean);
  saveLocalMedicalPayload(local);
  snapshotLocalData();
  return clean;
}
async function medicalAddUpdate(injuryId, update={}){
  if(!guardMedical('write')) return null;
  if(!injuryId) throw new Error('injuryId obligatoire.');
  const rawUpdate = firestoreSafeData(update);
  const now = new Date().toISOString();
  const local = localMedicalPayload();
  let parentInjury = local.injuries.find(x => (x.injuryId || x.id) === injuryId) || null;
  if(db && currentUser){
    const injurySnap = await firebaseFns.getDoc(firebaseFns.doc(db, 'injuries', injuryId)).catch(() => null);
    if(injurySnap?.exists?.()) parentInjury = {id:injurySnap.id, ...injurySnap.data()};
  }
  if(!parentInjury) throw new Error('Blessure introuvable.');
  parentInjury = firestoreSafeData(parentInjury);
  const playerId = rawUpdate.playerId || parentInjury.playerId || '';
  const player = playerId ? await getPlayer(playerId) : null;
  if(player && !canAccessPlayerRecord(player)) throw new Error('Accès non autorisé à cette joueuse.');
  const teamIds = medicalTeamIdsFromSources(rawUpdate, parentInjury, parentInjury.playerSnapshot, player);
  const teamId = rawUpdate.teamId || parentInjury.teamId || parentInjury.playerSnapshot?.teamId || teamIds[0] || '';
  if(teamId && !canAccessTeamId(teamId)) throw new Error('Accès non autorisé à cette équipe.');
  const updateId = rawUpdate.updateId || stableFirestoreId('injuryUpdate', injuryId, now);
  const clean = firestoreSafeData({
    ...rawUpdate,
    id:updateId,
    updateId,
    injuryId,
    playerId,
    teamId,
    teamIds,
    playerSnapshot:{
      ...(parentInjury.playerSnapshot || {}),
      ...(rawUpdate.playerSnapshot || {}),
      playerId,
      teamId,
      teamIds
    },
    date:rawUpdate.date || now.slice(0,10),
    painLevel:Number(rawUpdate.painLevel || 0),
    createdAt:now,
    updatedAt:now,
    createdBy:currentUser?.uid || '',
    createdByEmail:currentUser?.email || ''
  });
  if(db && currentUser){
    await firebaseFns.setDoc(firebaseFns.doc(db, 'injuryUpdates', updateId), {...clean, updatedAtServer:firebaseFns.serverTimestamp()}, {merge:true});
    const injuryPatch = {updatedAt:now, updatedBy:currentUser.uid, updatedByEmail:currentUser.email || ''};
    if(clean.status) injuryPatch.status = clean.status;
    if(clean.painLevel) injuryPatch.painLevel = clean.painLevel;
    if(clean.nextStep) injuryPatch.nextStep = clean.nextStep;
    if(clean.nextControlDate) injuryPatch.nextControlDate = clean.nextControlDate;
    await firebaseFns.setDoc(firebaseFns.doc(db, 'injuries', injuryId), injuryPatch, {merge:true});
  }
  local.injuryUpdates.push(clean);
  const idx = local.injuries.findIndex(x => (x.injuryId||x.id) === injuryId);
  if(idx >= 0){
    local.injuries[idx] = {...local.injuries[idx], updatedAt:now};
    if(clean.status) local.injuries[idx].status = clean.status;
    if(clean.painLevel) local.injuries[idx].painLevel = clean.painLevel;
    if(clean.nextStep) local.injuries[idx].nextStep = clean.nextStep;
    if(clean.nextControlDate) local.injuries[idx].nextControlDate = clean.nextControlDate;
  }
  saveLocalMedicalPayload(local);
  snapshotLocalData();
  return clean;
}
async function medicalDeleteInjuries(injuryIds=[]){
  if(!guardMedical('write')) return {deleted:0};
  const ids = [...new Set((Array.isArray(injuryIds) ? injuryIds : [injuryIds]).map(id => String(id || '').trim()).filter(Boolean))];
  if(!ids.length) return {deleted:0};
  const local = localMedicalPayload();
  const injuriesToDelete = local.injuries.filter(injury => ids.includes(injury.injuryId || injury.id));
  for(const injury of injuriesToDelete){
    const player = injury.playerId ? await getPlayer(injury.playerId) : null;
    if(player && !canAccessPlayerRecord(player)) throw new Error('Accès non autorisé à cette joueuse.');
    const teamIds = medicalTeamIdsFromSources(injury, injury.playerSnapshot, player);
    const teamId = injury.teamId || injury.playerSnapshot?.teamId || teamIds[0] || '';
    if(teamId && !canAccessTeamId(teamId)) throw new Error('Accès non autorisé à cette équipe.');
  }
  const linkedCollections = [
    ['injuryUpdates', row => row.updateId || row.id],
    ['medicalAppointments', row => row.appointmentId || row.id],
    ['rehabRoutines', row => row.routineId || row.id],
    ['medicalFollowUps', row => row.followUpId || row.id]
  ];
  if(db && currentUser){
    const deletePromises = ids.map(id => firebaseFns.deleteDoc(firebaseFns.doc(db, 'injuries', id)));
    linkedCollections.forEach(([collectionName, getId]) => {
      (local[collectionName] || [])
        .filter(row => ids.includes(row.injuryId))
        .forEach(row => {
          const docId = getId(row);
          if(docId) deletePromises.push(firebaseFns.deleteDoc(firebaseFns.doc(db, collectionName, docId)));
        });
    });
    await Promise.all(deletePromises);
  }
  local.injuries = local.injuries.filter(injury => !ids.includes(injury.injuryId || injury.id));
  linkedCollections.forEach(([collectionName]) => {
    local[collectionName] = (local[collectionName] || []).filter(row => !ids.includes(row.injuryId));
  });
  saveLocalMedicalPayload(local);
  snapshotLocalData();
  return {deleted:ids.length};
}
async function medicalExport(format='json'){
  if(!guardMedical('importExport')) return;
  const data = await medicalListData();
  const players = await moduleListPlayers();
  const playerById = new Map(players.map(p => [p.playerId||p.id, p]));
  const payload = {app:'CoachPulse', module:'medical', exportedAt:new Date().toISOString(), data};
  if(format === 'csv'){
    const rows = [['injuryId','playerId','joueuse','categorie','team','declaredAt','bodyZone','side','injuryType','painLevel','availability','estimatedReturnDate','status','nextStep']];
    data.injuries.forEach(i => {
      const p = playerById.get(i.playerId) || {};
      rows.push([i.injuryId||i.id||'', i.playerId||'', p.displayName || `${p.nom||''} ${p.prenom||''}`.trim(), p.categorie||'', p.team||'', i.declaredAt||'', i.bodyZone||'', i.side||'', i.injuryType||'', i.painLevel||'', i.availability||'', i.estimatedReturnDate||'', i.status||'', i.nextStep||'']);
    });
    downloadText(rows.map(row => row.map(csvEscape).join(';')).join('\n'), 'coachpulse_suivi_medical.csv', 'text/csv;charset=utf-8');
  }else exportJson(payload, 'coachpulse_suivi_medical.json');
}
async function athleticListData(filters={}){
  return measureAsync('athleticListData', async () => {
  if(!guardAthletic('read')) return [];
  const now = Date.now();
  const filterRows = rows => rows.filter(row =>
    (!filters.playerId || row.playerId === filters.playerId)
    && (!filters.season || filters.season === 'all' || row.season === filters.season)
    && (!filters.date || row.date === filters.date)
  );
  if(!filters.forceRefresh && appDataCache.athleticRows.rows && now - appDataCache.athleticRows.loadedAt < DATA_CACHE_TTL_MS){
    return filterRows(appDataCache.athleticRows.rows);
  }
  const local = localAthleticPayload();
  const players = await listPlayers({season:'all', includeArchived:true, moduleId:'tests-athletiques'});
  const deletedIds = localDeletedAthleticTestIds();
  if(db && currentUser){
    try{
      const cloudDeletedIds = await cloudDeletedAthleticTestIds(players);
      cloudDeletedIds.forEach(id => deletedIds.add(id));
      if(cloudDeletedIds.size) saveDeletedAthleticTestIds(deletedIds);
    }catch(error){
      console.warn('CoachPulse athletic deletion markers unavailable', error);
    }
  }
  const rawById = new Map();
  const bundled = await bundledAthleticPayload();
  bundled.forEach((row, idx) => {
    const id = athleticRowStorageId(row, `bundled-${idx}`);
    if(!deletedIds.has(id)) rawById.set(id, row);
  });
  local.forEach((row, idx) => {
    const id = athleticRowStorageId(row, `local-${idx}`);
    if(!deletedIds.has(id)) rawById.set(id, row);
  });
  if(db && currentUser){
    const docsFromSnap = snap => {
      const rows = [];
      snap.forEach(docSnap => rows.push({id:docSnap.id, physicalTestId:docSnap.id, ...docSnap.data(), syncPending:false}));
      return rows;
    };
    const readWhere = async (field, operator, value) => {
      const q = firebaseFns.query(firebaseFns.collection(db, 'physicalTests'), firebaseFns.where(field, operator, value));
      return docsFromSnap(await firebaseFns.getDocs(q));
    };
    const chunkValues = values => {
      const clean = [...new Set((values || []).map(value => String(value || '').trim()).filter(Boolean))];
      const out = [];
      for(let i=0;i<clean.length;i+=10) out.push(clean.slice(i,i+10));
      return out;
    };
    const readScopedPhysicalTests = async () => {
      if(isAdmin() || canAccessAllPlayersForModule('tests-athletiques')) return docsFromSnap(await firebaseFns.getDocs(firebaseFns.collection(db, 'physicalTests')));
      const authorizedTeamIds = getAuthorizedTeamIds();
      const playerIds = players.map(player => player.playerId || player.id).filter(Boolean);
      const reads = [];
      chunkValues(authorizedTeamIds).forEach(chunk => {
        reads.push(readWhere('teamId', 'in', chunk));
        reads.push(readWhere('teamIds', 'array-contains-any', chunk));
        reads.push(readWhere('playerSnapshot.teamId', 'in', chunk));
        reads.push(readWhere('playerSnapshot.teamIds', 'array-contains-any', chunk));
      });
      chunkValues(playerIds).forEach(chunk => reads.push(readWhere('playerId', 'in', chunk)));
      const rows = reads.length ? (await Promise.all(reads.map(promise => promise.catch(() => [])))).flat() : [];
      return [...new Map(rows.map(row => [row.id || row.physicalTestId || row.testId, row])).values()];
    };
    const scopedRows = await readScopedPhysicalTests();
    scopedRows.forEach(row => {
      const id = athleticRowStorageId(row);
      if(id && !deletedIds.has(id)) rawById.set(id, row);
    });
    saveLocalAthleticPayload([...rawById.values()].filter(row => !deletedIds.has(athleticRowStorageId(row))));
  }
  const rawRows = [...rawById.values()];
  const rows = scopedRecordsForModuleAccess(
    normalizeAthleticRows(rawRows, players).filter(row => !deletedIds.has(athleticRowStorageId(row))),
    'tests-athletiques'
  );
  appDataCache.athleticRows.rows = rows;
  appDataCache.athleticRows.loadedAt = now;
  return filterRows(rows);
  });
}
async function athleticSaveTest(test={}){
  if(!guardAthletic('write')) return null;
  if(!test.playerId) throw new Error('playerId obligatoire.');
  const service = playersService();
  const players = await listPlayers({season:test.season || seasonFromDate(test.date || new Date())});
  const canonicalPlayer = players.find(player => (player.playerId || player.id) === test.playerId);
  if(!canonicalPlayer) throw new Error('playerId introuvable dans la base joueuses unique.');
  const now = new Date().toISOString();
  const date = test.date || now.slice(0,10);
  const season = test.season || seasonFromDate(date);
  const seasonPlayer = service?.playerForSeason ? service.playerForSeason(canonicalPlayer, season) : canonicalPlayer;
  const canonicalPlayerId = seasonPlayer.playerId || seasonPlayer.id || test.playerId;
  const playerName = seasonPlayer.displayName || `${seasonPlayer.prenom || ''} ${seasonPlayer.nom || ''}`.trim();
  const comment = test.comment || test.commentaire || test.note || '';
  const tests = athleticTestsFromRow(test);
  const metrics = athleticMetricsFromTests(tests, comment);
  const finalized = test.finalized === true || test.status === 'finalized';
  const teamIds = athleticTeamIdsFromSources(test, canonicalPlayer, seasonPlayer);
  const teamId = seasonPlayer.teamId || canonicalPlayer.teamId || test.teamId || teamIds[0] || '';
  if(teamId && !canAccessTeamId(teamId)) throw new Error('Accès non autorisé à cette équipe.');
  const playerSnapshot = {
    playerId:canonicalPlayerId,
    nom:seasonPlayer.nom || '',
    prenom:seasonPlayer.prenom || '',
    displayName:playerName,
    categorie:seasonPlayer.categorie || '',
    subCategory:seasonPlayer.subCategory || '',
    team:seasonPlayer.team || '',
    teamId,
    teamIds,
    photo:seasonPlayer.photo || ''
  };
  const physicalTestId = test.physicalTestId || test.testId || stableFirestoreId('physicalTest', canonicalPlayerId, date, season);
  unmarkAthleticTestDeleted(physicalTestId);
  const clean = {
    id:physicalTestId,
    physicalTestId,
    testId:physicalTestId,
    playerId:canonicalPlayerId,
    playerName,
    playerSnapshot,
    date,
    season,
    categorie:playerSnapshot.categorie,
    subCategory:playerSnapshot.subCategory,
    team:playerSnapshot.team,
    teamId,
    teamIds,
    tests,
    metrics,
    testTypes:metrics.map(metric => metric.type),
    type:'athleticTest',
    finalized,
    status:finalized ? 'finalized' : (test.status && test.status !== 'finalized' ? test.status : ''),
    finalizedAtIso:finalized ? (test.finalizedAtIso || now) : (test.finalizedAtIso || ''),
    finalizedBy:finalized ? (test.finalizedBy || currentUser?.uid || '') : (test.finalizedBy || ''),
    finalizedByEmail:finalized ? (test.finalizedByEmail || currentUser?.email || '') : (test.finalizedByEmail || ''),
    comment,
    source:test.source || 'Tests athlétiques',
    syncPending:!!(db && currentUser),
    createdBy:test.createdBy || currentUser?.uid || '',
    createdByEmail:test.createdByEmail || currentUser?.email || '',
    updatedAtIso:now,
    updatedBy:currentUser?.uid || '',
    updatedByEmail:currentUser?.email || ''
  };
  if(!clean.createdAtIso) clean.createdAtIso = now;
  const local = localAthleticPayload();
  const idx = local.findIndex(row => (row.physicalTestId || row.testId || row.id) === physicalTestId);
  if(idx >= 0) local[idx] = {...local[idx], ...clean};
  else local.push(clean);
  saveLocalAthleticPayload(local);
  invalidateAppDataCaches('athletic');
  snapshotLocalData();
  if(db && currentUser){
    const payload = {
      ...firestoreSafeData(clean),
      updatedAt:firebaseFns.serverTimestamp ? firebaseFns.serverTimestamp() : undefined
    };
    const firestoreWrite = firebaseFns.setDoc(firebaseFns.doc(db, 'physicalTests', physicalTestId), payload, {merge:true})
      .then(async () => {
        await firebaseFns.deleteDoc(firebaseFns.doc(db, 'physicalTestDeletions', physicalTestId)).catch(error => console.warn('CoachPulse athletic deletion marker cleanup skipped', error));
        const refreshed = localAthleticPayload();
        const localIdx = refreshed.findIndex(row => (row.physicalTestId || row.testId || row.id) === physicalTestId);
        if(localIdx >= 0){
          refreshed[localIdx] = {...refreshed[localIdx], syncPending:false};
          saveLocalAthleticPayload(refreshed);
        }
      });
    if(finalized){
      await firestoreWrite;
    }else{
      await Promise.race([
        firestoreWrite.catch(error => console.warn('CoachPulse athletic Firestore sync pending', error)),
        new Promise(resolve => setTimeout(resolve, 1800))
      ]);
    }
  }
  return clean;
}
async function athleticDeleteTest(testId){
  if(!guardAthletic('write')) return null;
  const incoming = testId && typeof testId === 'object' ? testId : {};
  const physicalTestId = incoming && typeof incoming === 'object' ? athleticRowStorageId(incoming) : String(testId || '').trim();
  if(!physicalTestId) throw new Error('Test athlétique introuvable.');
  const local = localAthleticPayload();
  const target = local.find(row => athleticRowStorageId(row) === physicalTestId)
    || (appDataCache.athleticRows.rows || []).find(row => athleticRowStorageId(row) === physicalTestId)
    || incoming
    || {};
  if(target.teamId && !canAccessTeamId(target.teamId)) throw new Error('Accès non autorisé à cette équipe.');
  if(db && currentUser){
    const now = new Date().toISOString();
    const teamIds = athleticTeamIdsFromSources(target, target.playerSnapshot);
    const teamId = target.teamId || target.playerSnapshot?.teamId || teamIds[0] || '';
    const deletionPayload = firestoreSafeData({
      id:physicalTestId,
      physicalTestId,
      testId:physicalTestId,
      deleted:true,
      deletedAtIso:now,
      deletedBy:currentUser.uid,
      deletedByEmail:currentUser.email || '',
      playerId:target.playerId || target.playerSnapshot?.playerId || '',
      playerName:target.playerName || target.playerSnapshot?.displayName || '',
      playerSnapshot:target.playerSnapshot || {},
      teamId,
      teamIds,
      season:target.season || '',
      date:target.date || '',
      type:'athleticTestDeletion',
      source:'Tests athlétiques'
    });
    await firebaseFns.setDoc(firebaseFns.doc(db, 'physicalTestDeletions', physicalTestId), {...deletionPayload, updatedAt:firebaseFns.serverTimestamp ? firebaseFns.serverTimestamp() : undefined}, {merge:true});
    await firebaseFns.deleteDoc(firebaseFns.doc(db, 'physicalTests', physicalTestId)).catch(error => console.warn('CoachPulse athletic physicalTest already absent or delete skipped', error));
  }
  markAthleticTestDeleted(physicalTestId);
  saveLocalAthleticPayload(local.filter(row => athleticRowStorageId(row) !== physicalTestId));
  invalidateAppDataCaches('athletic');
  invalidateAppDataCaches('playerProfiles');
  invalidateAppDataCaches('teamProfiles');
  snapshotLocalData();
  return {physicalTestId, deleted:true};
}
async function athleticExport(format='json'){
  if(!guardAthletic('importExport')) return;
  const data = await athleticListData({season:'all'});
  const payload = {app:'CoachPulse', module:'tests-athletiques', exportedAt:new Date().toISOString(), data};
  if(format === 'csv'){
    const rows = [['physicalTestId','playerId','teamId','teamIds','joueuse','season','date','categorie','subCategory','vma','vmi','illinois','v10s','v10kmh','v40s','v40kmh','cmj']];
    data.forEach(row => rows.push([row.physicalTestId||row.testId||row.id||'', row.playerId||'', row.teamId||'', (row.teamIds||[]).join(','), row.playerName||'', row.season||'', row.date||'', row.categorie||'', row.subCategory||'', row.tests?.vma||'', row.tests?.vmi||'', row.tests?.illinois||'', row.tests?.v10s||'', row.tests?.v10kmh||'', row.tests?.v40s||'', row.tests?.v40kmh||'', row.tests?.cmj||'']));
    downloadText(rows.map(row => row.map(csvEscape).join(';')).join('\n'), 'coachpulse_tests_athletiques.csv', 'text/csv;charset=utf-8');
  }else exportJson(payload, 'coachpulse_tests_athletiques.json');
}
function normalizeTechnicalRows(rawRows=[], players=[]){
  const service = playersService();
  const lookup = athleticPlayerLookup(players);
  const grouped = new Map();
  rawRows.filter(raw => raw?.deleted !== true).forEach((raw, idx) => {
    const tests = technicalTestsFromRow(raw);
    if(!Object.keys(tests).length) return;
    const date = normalizeAthleticDate(athleticDateValue(raw));
    const season = normalizeAthleticSeason(raw.season || raw.saison, date);
    const rawPlayer = resolveAthleticPlayer(raw, lookup);
    const playerId = rawPlayer?.playerId || rawPlayer?.id || raw.playerId || raw.playerSnapshot?.playerId || '';
    if(!playerId) return;
    const seasonPlayer = rawPlayer && service?.playerForSeason ? service.playerForSeason(rawPlayer, season) : (rawPlayer || raw.playerSnapshot || {});
    const canonicalId = seasonPlayer.playerId || seasonPlayer.id || playerId;
    const teamIds = athleticTeamIdsFromSources(raw, raw.playerSnapshot, rawPlayer, seasonPlayer);
    const teamId = seasonPlayer.teamId || raw.teamId || raw.playerSnapshot?.teamId || teamIds[0] || '';
    const groupId = date
      ? stableFirestoreId('technicalTest', canonicalId, date, season, 'jongles')
      : technicalRowStorageId(raw, stableFirestoreId('technicalTest', canonicalId, 'date-inconnue', season, raw.testType || 'jongles'));
    const previous = grouped.get(groupId) || {
      id:groupId,
      technicalTestId:groupId,
      testId:groupId,
      playerId:canonicalId,
      joueuse:canonicalId,
      playerName:seasonPlayer.displayName || `${seasonPlayer.prenom || ''} ${seasonPlayer.nom || ''}`.trim() || raw.playerName || raw.joueuse || '',
      playerSnapshot:{
        ...(raw.playerSnapshot || {}),
        playerId:canonicalId,
        nom:seasonPlayer.nom || raw.playerSnapshot?.nom || '',
        prenom:seasonPlayer.prenom || raw.playerSnapshot?.prenom || '',
        displayName:seasonPlayer.displayName || raw.playerSnapshot?.displayName || raw.playerName || raw.joueuse || '',
        categorie:seasonPlayer.categorie || raw.categorie || raw.category || '',
        subCategory:seasonPlayer.subCategory || raw.subCategory || raw.sousCategorie || '',
        sousCategorie:seasonPlayer.subCategory || raw.sousCategorie || raw.subCategory || '',
        team:seasonPlayer.team || raw.team || raw.equipe || '',
        teamId,
        teamIds,
        foot:raw.foot || raw.pied || raw.meilleurPiedLabel || raw.playerSnapshot?.foot || seasonPlayer.foot || seasonPlayer.pied || '',
        pied:raw.pied || raw.foot || raw.meilleurPiedLabel || raw.playerSnapshot?.pied || seasonPlayer.pied || seasonPlayer.foot || '',
        meilleurPiedLabel:raw.meilleurPiedLabel || raw.foot || raw.pied || seasonPlayer.meilleurPiedLabel || '',
        nationalite:raw.nationalite || raw.nationality || raw.playerSnapshot?.nationalite || seasonPlayer.nationalite || ''
      },
      date,
      season,
      saison:season,
      categorie:seasonPlayer.categorie || raw.categorie || raw.category || '',
      categorieListe:seasonPlayer.categorie || raw.categorieListe || raw.categorie || '',
      sousCategorie:seasonPlayer.subCategory || raw.sousCategorie || raw.subCategory || '',
      subCategory:seasonPlayer.subCategory || raw.subCategory || raw.sousCategorie || '',
      team:seasonPlayer.team || raw.team || raw.equipe || '',
      teamId,
      teamIds,
      tests:{},
      objectifs:raw.objectifs || {},
      testType:raw.testType || 'jongles',
      finalized:technicalRowIsFinalized(raw),
      status:raw.status || '',
      comment:raw.comment || raw.commentaire || raw.note || '',
      source:raw.source || 'Tests techniques'
    };
    const finalized = previous.finalized || technicalRowIsFinalized(raw);
    grouped.set(groupId, {
      ...previous,
      originalIds:[...new Set([...(previous.originalIds || []), raw.technicalTestId || raw.testId || raw.id || `row-${idx}`])],
      tests:{...previous.tests, ...tests},
      finalized,
      status:finalized ? 'finalized' : (previous.status || raw.status || ''),
      finalizedAtIso:previous.finalizedAtIso || raw.finalizedAtIso || '',
      finalizedBy:previous.finalizedBy || raw.finalizedBy || '',
      finalizedByEmail:previous.finalizedByEmail || raw.finalizedByEmail || ''
    });
  });
  return [...grouped.values()].sort((a,b) => String(a.date || '').localeCompare(String(b.date || '')));
}
function normalizeTechnicalRowsForReconciliation(rawRows=[], players=[]){
  return rawRows.filter(raw => raw?.deleted !== true).flatMap((raw, index) => {
    const normalized = normalizeTechnicalRows([raw], players);
    return normalized.map(row => ({
      ...row,
      reconciliationSourceId:technicalRowStorageId(raw, `legacy-row-${index}`)
    }));
  });
}
function technicalReconciliationFingerprint(row={}){
  const tests = Object.fromEntries(Object.entries(row.tests || {}).filter(([, value]) => value !== '' && value != null).sort(([left], [right]) => left.localeCompare(right)));
  return JSON.stringify({
    playerId:String(row.playerId || row.joueuse || '').trim(),
    date:String(row.date || '').trim(),
    season:String(row.season || row.saison || '').trim(),
    teamId:String(row.teamId || '').trim(),
    teamIds:[...(row.teamIds || [])].map(String).sort(),
    playerName:String(row.playerName || row.playerSnapshot?.displayName || '').trim(),
    categorie:String(row.categorie || '').trim(),
    subCategory:String(row.subCategory || row.sousCategorie || '').trim(),
    testType:String(row.testType || '').trim(),
    tests,
    objectifs:technicalStableValue(row.objectifs || {}),
    comment:String(row.comment || row.commentaire || row.note || '').trim(),
    playerSnapshot:technicalStableValue({
      foot:row.playerSnapshot?.foot || row.foot || row.pied || '',
      nationalite:row.playerSnapshot?.nationalite || row.nationalite || row.nationality || '',
      categorie:row.playerSnapshot?.categorie || '',
      subCategory:row.playerSnapshot?.subCategory || row.playerSnapshot?.sousCategorie || ''
    }),
    finalized:row.finalized !== false,
    status:String(row.status || '').trim()
  });
}
function technicalStableValue(value){
  if(Array.isArray(value)) return value.map(technicalStableValue);
  if(value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, technicalStableValue(value[key])]));
  return value;
}
function technicalDeduplicateCrossSource(legacyRows=[], localRows=[]){
  const remainingLegacyCopies = new Map();
  legacyRows.forEach(row => {
    const fingerprint = JSON.stringify(technicalStableValue(row));
    remainingLegacyCopies.set(fingerprint, (remainingLegacyCopies.get(fingerprint) || 0) + 1);
  });
  const uniqueLocal = localRows.filter(row => {
    const fingerprint = JSON.stringify(technicalStableValue(row));
    const remaining = remainingLegacyCopies.get(fingerprint) || 0;
    if(!remaining) return true;
    remainingLegacyCopies.set(fingerprint, remaining - 1);
    return false;
  });
  return [...legacyRows, ...uniqueLocal];
}
function technicalLegacyValueUnchanged(latestItems={}, reconciliation={}){
  if(reconciliation.confirmed !== true) return true;
  if(!Object.prototype.hasOwnProperty.call(latestItems, 'coachStatsV13Rows')) return false;
  return JSON.stringify(technicalStableValue(latestItems.coachStatsV13Rows))
    === JSON.stringify(technicalStableValue(reconciliation.originalLegacyValue));
}
function technicalRowsWithoutTombstones(rows=[], deletedIds=[]){
  const deleted = new Set(deletedIds);
  return rows.filter(row => row?.deleted !== true && !deleted.has(technicalRowStorageId(row)));
}
const LEGACY_PRESENCE_TOP_LEVEL_KEYS = new Set(['sessions']);
const LEGACY_PRESENCE_SESSION_KEYS = new Set([
  'id','sessionId','date','start','startTime','end','endTime','duration','type','theme','title',
  'categories','category','categorie','team','teamId','teamIds','source','entries','comment','comments','note',
  'metadata','meta','procedure','sessionProcedure','createdAt','createdAtIso','updatedAt','updatedAtIso'
]);
const LEGACY_PRESENCE_ENTRY_KEYS = new Set([
  'code','status','minutes','duration','note','comment','attendanceId','playerId','playerName','joueuse',
  'teamId','teamIds','playerSnapshot','createdAt','createdAtIso','updatedAt','updatedAtIso','metadata','meta'
]);
function presenceReconciliationError(reason, id='presence-reconciliation', message='Réconciliation Présences insuffisante. La copie legacy est conservée.'){
  const error = new Error(message);
  error.name = 'PresenceReconciliationError';
  error.unresolved = [{id, reason}];
  return error;
}
function presenceStableValue(value){
  if(Array.isArray(value)) return value.map(presenceStableValue);
  if(value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, presenceStableValue(value[key])]));
  return value;
}
function presenceLegacyValueUnchanged(latestItems={}, reconciliation={}){
  if(reconciliation.confirmed !== true) return true;
  if(!Object.prototype.hasOwnProperty.call(latestItems, 'presenceSeanceV3_6_Excel')) return false;
  return JSON.stringify(presenceStableValue(latestItems.presenceSeanceV3_6_Excel))
    === JSON.stringify(presenceStableValue(reconciliation.originalLegacyValue));
}
function presenceUnsupportedKeys(value={}, allowedKeys=new Set()){
  if(!value || typeof value !== 'object' || Array.isArray(value)) return ['unexpected-type'];
  return Object.keys(value).filter(key => !allowedKeys.has(key));
}
function presenceLegacySessionId(session={}){
  return String(session.sessionId || session.id || stableFirestoreId('session', session.date, session.type, session.theme)).trim();
}
function presenceNormalizedStatus(value=''){
  const raw = String(value || '').trim();
  const ui = presenceUiStatusFromCode(raw);
  return String(ui || raw).trim();
}
function presenceOwn(value={}, key=''){
  return Object.prototype.hasOwnProperty.call(value || {}, key);
}
function presenceTimestampValue(value){
  if(value == null || value === '') return value;
  const date = typeof value?.toDate === 'function' ? value.toDate() : value instanceof Date ? value : new Date(value);
  return Number.isNaN(date?.getTime?.()) ? presenceStableValue(value) : date.toISOString();
}
function presenceComparableValue(value, kind='exact'){
  if(kind === 'timestamp') return presenceTimestampValue(value);
  if(kind === 'number'){
    if(typeof value === 'number') return Number.isFinite(value) ? value : presenceStableValue(value);
    if(typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return presenceStableValue(value);
  }
  if(kind === 'status') return presenceNormalizedStatus(value);
  if(kind === 'string') return String(value ?? '').trim();
  return presenceStableValue(value);
}
function presencePropertyPreserved(legacy={}, cloud={}, key='', targets=[key], kind='exact'){
  if(!presenceOwn(legacy, key)) return true;
  const expected = JSON.stringify(presenceComparableValue(legacy[key], kind));
  const target = targets.find(candidate => presenceOwn(cloud, candidate));
  return Boolean(target) && JSON.stringify(presenceComparableValue(cloud[target], kind)) === expected;
}
const PRESENCE_SESSION_PROPERTY_PROOF = Object.freeze({
  id:{targets:['id','sessionId'], kind:'string'}, sessionId:{targets:['sessionId','id'], kind:'string'}, date:{kind:'string'},
  start:{targets:['startTime','start'], kind:'string'}, startTime:{targets:['startTime','start'], kind:'string'},
  end:{targets:['endTime','end'], kind:'string'}, endTime:{targets:['endTime','end'], kind:'string'}, duration:{kind:'number'},
  type:{kind:'string'}, theme:{targets:['theme','title'], kind:'string'}, title:{targets:['title','theme'], kind:'string'},
  categories:{targets:['categories']}, category:{targets:['category','categories']}, categorie:{targets:['categorie','categories']},
  team:{kind:'string'}, teamId:{kind:'string'}, teamIds:{}, source:{kind:'string'},
  comment:{targets:['comment','comments','note'], kind:'string'}, comments:{targets:['comments','comment','note'], kind:'string'}, note:{targets:['note','comment','comments'], kind:'string'},
  metadata:{targets:['metadata','meta']}, meta:{targets:['meta','metadata']},
  procedure:{targets:['procedure','sessionProcedure']}, sessionProcedure:{targets:['sessionProcedure','procedure']},
  createdAt:{targets:['createdAt','createdAtIso'], kind:'timestamp'}, createdAtIso:{targets:['createdAtIso','createdAt'], kind:'timestamp'},
  updatedAt:{targets:['updatedAt','updatedAtIso'], kind:'timestamp'}, updatedAtIso:{targets:['updatedAtIso','updatedAt'], kind:'timestamp'}
});
const PRESENCE_ENTRY_PROPERTY_PROOF = Object.freeze({
  code:{targets:['status','code'], kind:'status'}, status:{targets:['status','code'], kind:'status'},
  minutes:{targets:['minutes','duration'], kind:'number'}, duration:{targets:['duration','minutes'], kind:'number'},
  note:{targets:['comment','note'], kind:'string'}, comment:{targets:['comment','note'], kind:'string'},
  attendanceId:{targets:['attendanceId','id'], kind:'string'}, playerId:{kind:'string'},
  playerName:{targets:['playerName','joueuse'], kind:'string'}, joueuse:{targets:['joueuse','playerName'], kind:'string'},
  teamId:{kind:'string'}, teamIds:{}, playerSnapshot:{},
  createdAt:{targets:['createdAt','createdAtIso'], kind:'timestamp'}, createdAtIso:{targets:['createdAtIso','createdAt'], kind:'timestamp'},
  updatedAt:{targets:['updatedAt','updatedAtIso'], kind:'timestamp'}, updatedAtIso:{targets:['updatedAtIso','updatedAt'], kind:'timestamp'},
  metadata:{targets:['metadata','meta']}, meta:{targets:['meta','metadata']}
});
function presencePropertiesPreserved(legacy={}, cloud={}, proof={}){
  return Object.entries(proof).every(([key, rule]) => presencePropertyPreserved(legacy, cloud, key, rule.targets || [key], rule.kind));
}
function presenceProofFingerprint(value={}, proof={}, extraKeys=[]){
  const kinds = new Map();
  Object.entries(proof).forEach(([key, rule]) => {
    [key, ...(rule.targets || [key])].forEach(target => {
      if(!kinds.has(target)) kinds.set(target, rule.kind || 'exact');
    });
  });
  extraKeys.forEach(key => { if(!kinds.has(key)) kinds.set(key, 'string'); });
  return Object.fromEntries([...kinds].sort(([a], [b]) => a.localeCompare(b)).map(([key, kind]) => [key, {
    present:presenceOwn(value, key),
    value:presenceOwn(value, key) ? presenceComparableValue(value[key], kind) : null
  }]));
}
function presenceSessionFingerprint(session={}){
  return JSON.stringify(presenceStableValue(presenceProofFingerprint(session, PRESENCE_SESSION_PROPERTY_PROOF)));
}
function presenceAttendanceFingerprint(row={}){
  return JSON.stringify(presenceStableValue(presenceProofFingerprint(row, PRESENCE_ENTRY_PROPERTY_PROOF, ['sessionId'])));
}
function presenceDeletionFingerprint(row={}){
  return JSON.stringify(presenceStableValue({
    sessionId:String(row.sessionId || '').trim(),
    date:String(row.date || '').trim(),
    source:String(row.source || '').trim(),
    deletedBy:String(row.deletedBy || '').trim(),
    deletedAtIso:String(row.deletedAtIso || row.deletedAt || '').trim()
  }));
}
function presenceLegacyRows(legacy={}){
  const unsupportedTopLevel = presenceUnsupportedKeys(legacy, LEGACY_PRESENCE_TOP_LEVEL_KEYS);
  if(unsupportedTopLevel.length) throw presenceReconciliationError('unsupported-property', `legacy.${unsupportedTopLevel[0]}`);
  if(!Array.isArray(legacy.sessions)) throw presenceReconciliationError('unexpected-type', 'legacy.sessions');
  const sessions = [];
  const attendance = [];
  legacy.sessions.forEach((rawSession, sessionIndex) => {
    const unsupportedSession = presenceUnsupportedKeys(rawSession, LEGACY_PRESENCE_SESSION_KEYS);
    if(unsupportedSession.length) throw presenceReconciliationError('unsupported-property', `session-${sessionIndex}.${unsupportedSession[0]}`);
    if(!rawSession.entries || typeof rawSession.entries !== 'object' || Array.isArray(rawSession.entries)){
      throw presenceReconciliationError('unexpected-type', `session-${sessionIndex}.entries`);
    }
    const sessionId = presenceLegacySessionId(rawSession);
    if(!sessionId || !String(rawSession.date || '').trim()) throw presenceReconciliationError('missing-identity', `session-${sessionIndex}`);
    sessions.push({...rawSession, sessionId});
    Object.entries(rawSession.entries).forEach(([entryKey, rawEntry]) => {
      if(!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) throw presenceReconciliationError('unexpected-type', `${sessionId}.entries.${entryKey}`);
      const unsupportedEntry = presenceUnsupportedKeys(rawEntry, LEGACY_PRESENCE_ENTRY_KEYS);
      if(unsupportedEntry.length) throw presenceReconciliationError('unsupported-property', `${sessionId}.entries.${entryKey}.${unsupportedEntry[0]}`);
      const playerId = String(rawEntry.playerId || entryKey || '').trim();
      if(!playerId || !presenceNormalizedStatus(rawEntry.status || rawEntry.code)) throw presenceReconciliationError('missing-identity', `${sessionId}.entries.${entryKey}`);
      attendance.push({...rawEntry, sessionId, playerId});
    });
  });
  return {sessions, attendance};
}
function presenceReconciliationPlan(legacyRows={}, cloudRows={}, deletionLogs=[]){
  const sessionsById = new Map();
  (cloudRows.sessions || []).forEach(row => {
    const id = String(row.sessionId || row.id || '').trim();
    if(!sessionsById.has(id)) sessionsById.set(id, []);
    sessionsById.get(id).push(row);
  });
  const attendanceByPair = new Map();
  (cloudRows.attendance || []).forEach(row => {
    const pair = `${String(row.sessionId || '').trim()}::${String(row.playerId || '').trim()}`;
    if(!attendanceByPair.has(pair)) attendanceByPair.set(pair, []);
    attendanceByPair.get(pair).push(row);
  });
  const deletionBySessionId = new Map();
  deletionLogs.forEach(row => {
    const id = String(row.sessionId || '').trim();
    if(!deletionBySessionId.has(id)) deletionBySessionId.set(id, []);
    deletionBySessionId.get(id).push(row);
  });
  const unresolved = [];
  const deletedSessionIds = new Set();
  const transactionEvidence = [];
  legacyRows.sessions.forEach(session => {
    const id = session.sessionId;
    const candidates = sessionsById.get(id) || [];
    if(candidates.length === 1){
      if(!presencePropertiesPreserved(session, candidates[0], PRESENCE_SESSION_PROPERTY_PROOF)) unresolved.push({id, reason:'session-conflict'});
      else transactionEvidence.push({collection:'sessions', id:String(candidates[0].id || candidates[0].sessionId || ''), fingerprint:presenceSessionFingerprint(candidates[0])});
      return;
    }
    if(candidates.length > 1){ unresolved.push({id, reason:'ambiguous-session'}); return; }
    const deletions = deletionBySessionId.get(id) || [];
    const valid = deletions.filter(log => String(log.source || '') === 'Présences'
      && String(log.deletedBy || '').trim() && String(log.deletedAtIso || log.deletedAt || '').trim()
      && String(log.date || '').trim() === String(session.date || '').trim());
    if(valid.length !== 1) unresolved.push({id, reason:valid.length > 1 ? 'ambiguous-deletion' : 'unconfirmed-deletion'});
    else {
      deletedSessionIds.add(id);
      transactionEvidence.push({collection:'presenceDeletionLogs', id:String(valid[0].id || valid[0].sessionId || ''), fingerprint:presenceDeletionFingerprint(valid[0])});
    }
  });
  legacyRows.attendance.forEach(row => {
    if(deletedSessionIds.has(row.sessionId)) return;
    const pair = `${row.sessionId}::${row.playerId}`;
    const candidates = attendanceByPair.get(pair) || [];
    if(candidates.length !== 1){ unresolved.push({id:pair, reason:candidates.length ? 'ambiguous-attendance' : 'missing-attendance'}); return; }
    if(!presencePropertiesPreserved(row, candidates[0], PRESENCE_ENTRY_PROPERTY_PROOF)) unresolved.push({id:pair, reason:'attendance-conflict'});
    else transactionEvidence.push({collection:'attendance', id:String(candidates[0].id || candidates[0].attendanceId || ''), fingerprint:presenceAttendanceFingerprint(candidates[0])});
  });
  if(transactionEvidence.some(item => !item.id)) unresolved.push({id:'transaction-evidence', reason:'missing-document-id'});
  return {confirmed:unresolved.length === 0, unresolved, deletedSessionIds:[...deletedSessionIds], transactionEvidence};
}
async function assertPresenceReconciliationCurrent(transaction, reconciliation={}){
  if(reconciliation.confirmed !== true) return;
  for(const evidence of reconciliation.transactionEvidence || []){
    const snap = await transaction.get(firebaseFns.doc(db, evidence.collection, evidence.id));
    if(!snap.exists()) throw presenceReconciliationError('concurrent-change', `${evidence.collection}/${evidence.id}`);
    const row = {id:snap.id, ...snap.data()};
    const fingerprint = evidence.collection === 'sessions'
      ? presenceSessionFingerprint(row)
      : evidence.collection === 'attendance'
        ? presenceAttendanceFingerprint(row)
        : presenceDeletionFingerprint(row);
    if(fingerprint !== evidence.fingerprint) throw presenceReconciliationError('concurrent-change', `${evidence.collection}/${evidence.id}`);
  }
}
async function presenceLocalReconciliationProof(){
  if(storage.isPendingSync()) throw presenceReconciliationError('pending-local-sync', 'coachpulse:pendingSync');
  let frameWindow;
  try{ frameWindow = frame?.contentWindow; }catch(_error){ throw presenceReconciliationError('iframe-inaccessible', 'presence-frame'); }
  if(!frameWindow || typeof frameWindow.CoachPulsePresenceReconciliationState !== 'function'){
    throw presenceReconciliationError('local-state-unavailable', 'CoachPulsePresenceReconciliationState');
  }
  let frameState;
  try{ frameState = frameWindow.CoachPulsePresenceReconciliationState(); }catch(_error){ throw presenceReconciliationError('local-state-unavailable', 'CoachPulsePresenceReconciliationState'); }
  if(!frameState || !Number.isSafeInteger(frameState.revision) || !frameState.contextRevision){
    throw presenceReconciliationError('local-state-incomplete', 'CoachPulsePresenceReconciliationState');
  }
  if(frameState.pendingLocalSave || frameState.pendingCloudWrites || frameState.pendingCloudTimers){
    throw presenceReconciliationError('pending-local-write', 'presence-write-queue');
  }
  if(typeof storage.getDurableJson !== 'function') throw presenceReconciliationError('indexeddb-read-unavailable', 'coachpulse:presenceEvents:v1');
  const durable = await storage.getDurableJson('coachpulse:presenceEvents:v1', []);
  if(durable.indexedDbReadComplete !== true) throw presenceReconciliationError('indexeddb-read-incomplete', 'coachpulse:presenceEvents:v1');
  const events = Array.isArray(durable.value) ? durable.value : null;
  if(!events) throw presenceReconciliationError('unexpected-type', 'coachpulse:presenceEvents:v1');
  if(events.some(event => presenceEventsService()?.isPendingEvent?.(event) !== false)) throw presenceReconciliationError('pending-local-presence', 'coachpulse:presenceEvents:v1');
  const pendingBackup = storage.getJson('coachpulse:presenceEvents:pendingBackup:v1', []);
  if(Array.isArray(pendingBackup) && pendingBackup.length) throw presenceReconciliationError('pending-local-backup', 'coachpulse:presenceEvents:pendingBackup:v1');
  return {complete:true, source:durable.source, revision:durable.revision, frameWindow, frameRevision:frameState.revision, contextRevision:String(frameState.contextRevision)};
}
async function assertPresenceLocalReconciliationCurrent(expected={}){
  const current = await presenceLocalReconciliationProof();
  if(current.frameWindow !== expected.frameWindow || current.frameRevision !== expected.frameRevision
    || current.contextRevision !== expected.contextRevision || current.revision !== expected.revision){
    throw presenceReconciliationError('concurrent-local-change', 'presence-local-state');
  }
}
async function presenceServerReconciliationProof(attempt={}){
  if(typeof firebaseFns.getDocsFromServer !== 'function') throw presenceReconciliationError('server-read-unavailable', 'firestore');
  if(!presenceSettingsAdminAllowed() && !canAccessAllPlayersForModule('presences')) throw presenceReconciliationError('incomplete-scope', 'presences-scope');
  const readCollection = async name => {
    const snap = await firebaseFns.getDocsFromServer(firebaseFns.collection(db, name));
    if(snap.metadata?.fromCache === true || snap.metadata?.hasPendingWrites === true) throw presenceReconciliationError('incomplete-server-read', name);
    const rows = [];
    snap.forEach(docSnap => {
      if(docSnap.metadata?.fromCache === true || docSnap.metadata?.hasPendingWrites === true) throw presenceReconciliationError('incomplete-server-read', `${name}/${docSnap.id}`);
      rows.push({id:docSnap.id, ...docSnap.data()});
    });
    return rows;
  };
  const [sessions, attendance, deletionLogs] = await Promise.all([
    readCollection('sessions'), readCollection('attendance'), readCollection('presenceDeletionLogs')
  ]);
  return {uid:String(currentUser?.uid || ''), scope:String(attempt.scope || ''), attempt:attempt.token, complete:true, serverConfirmed:true, hasPendingWrites:false, sessions, attendance, deletionLogs};
}
async function reconcileLegacyPresence(existingItems={}, attempt={}){
  if(!Object.prototype.hasOwnProperty.call(existingItems || {}, 'presenceSeanceV3_6_Excel')) return {confirmed:false, skipped:true, reason:'legacy-absent'};
  const originalLegacyValue = existingItems.presenceSeanceV3_6_Excel;
  let legacy = originalLegacyValue;
  if(typeof legacy === 'string'){
    try{ legacy = JSON.parse(legacy); }
    catch(_error){ throw presenceReconciliationError('invalid-json', 'legacy-json'); }
  }
  const legacyRows = presenceLegacyRows(legacy);
  const localProof = await presenceLocalReconciliationProof();
  const proof = await presenceServerReconciliationProof(attempt);
  const expectedUid = String(attempt.uid || currentUser?.uid || '');
  if(!proof.complete || !proof.serverConfirmed || proof.hasPendingWrites || proof.uid !== expectedUid
    || proof.scope !== String(attempt.scope || '') || proof.attempt !== attempt.token || String(currentUser?.uid || '') !== expectedUid){
    throw presenceReconciliationError('incomplete-server-read', 'firestore');
  }
  const plan = presenceReconciliationPlan(legacyRows, {sessions:proof.sessions, attendance:proof.attendance}, proof.deletionLogs);
  if(!plan.confirmed){
    const error = presenceReconciliationError('unresolved', 'presence-reconciliation', `Réconciliation Présences incomplète (${plan.unresolved.length} élément(s)). La copie legacy est conservée.`);
    error.unresolved = plan.unresolved;
    throw error;
  }
  return {confirmed:true, totalSessions:legacyRows.sessions.length, totalAttendance:legacyRows.attendance.length, deletedSessionIds:plan.deletedSessionIds, transactionEvidence:plan.transactionEvidence, unresolved:[], originalLegacyValue, uid:proof.uid, scope:proof.scope, localProof};
}
function technicalSettledReadSummary(primaryResults=[], fallbackResults=[]){
  const failures = [...primaryResults, ...fallbackResults].filter(result => result.status === 'rejected');
  const rows = [...primaryResults, ...fallbackResults].flatMap(result => result.status === 'fulfilled' ? result.value : []);
  return {rows, complete:failures.length === 0, error:failures[0]?.reason || null};
}
function technicalLegacyReconciliationPlan(legacyRows=[], cloudRows=[], deletedIds=[]){
  const cloudById = new Map();
  cloudRows.forEach(row => {
    const id = row.reconciliationSourceId || technicalRowStorageId(row);
    if(!cloudById.has(id)) cloudById.set(id, []);
    cloudById.get(id).push(technicalReconciliationFingerprint(row));
  });
  const deleted = new Set(deletedIds);
  const unresolved = [];
  legacyRows.forEach(row => {
    const id = row.reconciliationSourceId || technicalRowStorageId(row);
    if(deleted.has(id)) return;
    const candidates = cloudById.get(id);
    if(!candidates?.length) unresolved.push({id:id || 'unknown', reason:'legacy-only'});
    else {
      const fingerprint = technicalReconciliationFingerprint(row);
      const matchIndex = candidates.indexOf(fingerprint);
      if(matchIndex < 0) unresolved.push({id, reason:'conflict'});
      else candidates.splice(matchIndex, 1);
    }
  });
  return {confirmed:unresolved.length === 0, total:legacyRows.length, unresolved};
}
function protectedTechnicalLegacyRow(row={}){
  const explicitId = row.technicalTestId || row.testId || row.id || row.reconciliationSourceId;
  const date = String(row.date || row.testDate || '').trim();
  return !explicitId && /^(?:2026-06-08|08[\/.\-]06[\/.\-]2026)$/.test(date);
}
async function reconcileLegacyTechnicalTests(existingItems={}, attempt={}){
  if(!Object.prototype.hasOwnProperty.call(existingItems || {}, 'coachStatsV13Rows')) return {confirmed:false, skipped:true, reason:'legacy-absent'};
  const originalLegacyValue = existingItems.coachStatsV13Rows;
  let legacyRaw = originalLegacyValue;
  if(typeof legacyRaw === 'string'){
    try{ legacyRaw = JSON.parse(legacyRaw); }
    catch(_error){
      const error = new Error('JSON legacy invalide. La copie originale est conservée.');
      error.name = 'TechnicalTestsReconciliationError';
      error.unresolved = [{id:'legacy-json', reason:'invalid-json'}];
      throw error;
    }
  }
  if(!Array.isArray(legacyRaw)){
    const error = new Error('Format legacy inattendu. La copie originale est conservée.');
    error.name = 'TechnicalTestsReconciliationError';
    error.unresolved = [{id:'legacy-json', reason:'unexpected-type'}];
    throw error;
  }
  if(legacyRaw.some(protectedTechnicalLegacyRow)){
    const error = new Error('La ligne technique sans ID du 08/06/2026 reste protégée dans le snapshot legacy.');
    error.name = 'TechnicalTestsReconciliationError';
    error.unresolved = [{id:'technical-2026-06-08-without-id', reason:'protected-idless-row'}];
    throw error;
  }
  const localRaw = localTechnicalPayload();
  const candidatesRaw = technicalDeduplicateCrossSource(legacyRaw, localRaw);
  if(!candidatesRaw.length){
    return {confirmed:true, total:0, unresolved:[], originalLegacyValue};
  }
  let proof = null;
  await technicalListData({season:'all', forceRefresh:true, reconciliationAttempt:attempt.token, reconciliationProof:result => { proof = result; }});
  const expectedUid = String(attempt.uid || currentUser?.uid || '');
  const expectedScope = String(attempt.scope || technicalAccessScopeKey());
  if(!proof || proof.complete !== true || proof.serverConfirmed !== true || proof.hasPendingWrites === true
    || proof.uid !== expectedUid || proof.scope !== expectedScope || proof.attempt !== attempt.token || currentUser?.uid !== expectedUid){
    const error = new Error('Lecture Firestore incomplète. La copie legacy est conservée.');
    error.name = 'TechnicalTestsReconciliationError';
    error.unresolved = [{id:'firestore-read', reason:'incomplete-read'}];
    throw error;
  }
  const players = await listPlayers({season:'all', includeArchived:true, moduleId:'tests'});
  const legacyCandidates = candidatesRaw.filter(row => row?.deleted !== true);
  const legacyRows = normalizeTechnicalRowsForReconciliation(legacyCandidates, players);
  if(legacyRows.length !== legacyCandidates.length){
    const error = new Error('Certaines lignes legacy ne peuvent pas être normalisées sans perte. La copie legacy est conservée.');
    error.name = 'TechnicalTestsReconciliationError';
    error.unresolved = [{id:'legacy-normalization', reason:'unprovable-row'}];
    throw error;
  }
  const unresolved = [];
  unresolved.push(...technicalLegacyReconciliationPlan(legacyRows, proof.rows, proof.deletedIds).unresolved);
  if(unresolved.length){
    const error = new Error(`Réconciliation des tests techniques incomplète (${unresolved.length} élément(s)). La copie legacy est conservée.`);
    error.name = 'TechnicalTestsReconciliationError';
    error.unresolved = unresolved;
    throw error;
  }
  return {confirmed:true, total:legacyRows.length, unresolved:[], originalLegacyValue, uid:proof.uid, scope:proof.scope};
}
const LEGACY_COMMON_BASE_RECONCILERS = Object.freeze({
  presenceSeanceV3_6_Excel:reconcileLegacyPresence,
  coachStatsV13Rows:reconcileLegacyTechnicalTests
});
const LEGACY_COMMON_BASE_PROTECTED_KEYS = Object.freeze([
  'coachStatsV170',
  'coachpulse:athleticTests',
  'coachpulse:technicalPlayerFootHints'
]);
async function reconcileLegacyCommonBaseItems(existingItems={}, attempt={}){
  const removableLegacyKeys = new Set();
  const decisions = {};
  for(const [key, reconciler] of Object.entries(LEGACY_COMMON_BASE_RECONCILERS)){
    if(!Object.prototype.hasOwnProperty.call(existingItems || {}, key)){
      decisions[key] = {confirmed:false, skipped:true, reason:'legacy-absent'};
      continue;
    }
    try{
      const result = await reconciler(existingItems, attempt);
      decisions[key] = result;
      // Presence writes can still start after the last local proof and before the
      // Firestore commit. Keep this legacy copy until that whole interval is
      // coordinated without making user input wait on a remote transaction.
      if(result?.confirmed === true && key !== 'presenceSeanceV3_6_Excel') removableLegacyKeys.add(key);
    }catch(error){
      decisions[key] = {confirmed:false, error, unresolved:error?.unresolved || []};
    }
  }
  LEGACY_COMMON_BASE_PROTECTED_KEYS.forEach(key => {
    if(Object.prototype.hasOwnProperty.call(existingItems || {}, key)){
      decisions[key] = {confirmed:false, reason:'no-qualified-conservation-proof'};
    }
  });
  return {removableLegacyKeys, decisions};
}
function technicalAccessScopeKey(){
  return isAdmin() || canAccessAllPlayersForModule('tests') ? 'all' : getAuthorizedTeamIds().slice().sort().join(',');
}
async function technicalListData(filters={}){
  return measureAsync('technicalListData', async () => {
    if(!guardTechnical('read')){
      Object.assign(appDataCache.technicalRows, {status:'permission-denied', source:'none', error:'Accès tests techniques non autorisé.'});
      return [];
    }
    const now = Date.now();
    const cacheKey = [currentUser?.uid || 'anonymous', technicalAccessScopeKey()].join(':');
    const filterRows = rows => rows.filter(row =>
      (!filters.playerId || row.playerId === filters.playerId)
      && (!filters.season || filters.season === 'all' || row.season === filters.season || row.saison === filters.season)
      && (!filters.date || row.date === filters.date)
    );
    if(!filters.forceRefresh && appDataCache.technicalRows.rows && appDataCache.technicalRows.key === cacheKey && now - appDataCache.technicalRows.loadedAt < DATA_CACHE_TTL_MS){
      appDataCache.technicalRows.status = 'loaded';
      appDataCache.technicalRows.source = 'cache';
      return filterRows(appDataCache.technicalRows.rows);
    }
    appDataCache.technicalRows.status = 'loading';
    appDataCache.technicalRows.error = '';
    const players = await listPlayers({season:'all', includeArchived:true, moduleId:'tests'});
    const rawById = new Map();
    localTechnicalPayload().forEach((row, idx) => {
      const id = technicalRowStorageId(row, stableFirestoreId('technicalLocal', row.playerId || row.joueuse || row.playerName || idx, row.date || '', row.saison || row.season || ''));
      if(id) rawById.set(id, {...row, id, testId:row.testId || id, technicalTestId:row.technicalTestId || row.testId || id});
    });
    const reconciliationMode = typeof filters.reconciliationProof === 'function';
    if(db && currentUser){
      const readMetadata = {fromCache:false, hasPendingWrites:false};
      const docsFromSnap = snap => {
        const rows = [];
        readMetadata.fromCache = readMetadata.fromCache || snap.metadata?.fromCache === true;
        readMetadata.hasPendingWrites = readMetadata.hasPendingWrites || snap.metadata?.hasPendingWrites === true;
        snap.forEach(docSnap => {
          readMetadata.fromCache = readMetadata.fromCache || docSnap.metadata?.fromCache === true;
          readMetadata.hasPendingWrites = readMetadata.hasPendingWrites || docSnap.metadata?.hasPendingWrites === true;
          rows.push({id:docSnap.id, technicalTestId:docSnap.id, testId:docSnap.id, ...docSnap.data(), syncPending:false});
        });
        return rows;
      };
      const getTechnicalDocs = queryRef => {
        if(!reconciliationMode) return firebaseFns.getDocs(queryRef);
        if(typeof firebaseFns.getDocsFromServer !== 'function') throw new Error('Lecture serveur Firestore indisponible.');
        return firebaseFns.getDocsFromServer(queryRef);
      };
      const readWhere = async (field, operator, value) => {
        const q = firebaseFns.query(firebaseFns.collection(db, 'technicalTests'), firebaseFns.where(field, operator, value));
        return docsFromSnap(await getTechnicalDocs(q));
      };
      const chunkValues = values => {
        const clean = [...new Set((values || []).map(value => String(value || '').trim()).filter(Boolean))];
        const out = [];
        for(let i=0;i<clean.length;i+=10) out.push(clean.slice(i,i+10));
        return out;
      };
      const readScopedTechnicalTests = async () => {
        if(isAdmin() || canAccessAllPlayersForModule('tests')) return {rows:docsFromSnap(await getTechnicalDocs(firebaseFns.collection(db, 'technicalTests'))), complete:true, error:null};
        const authorizedTeamIds = getAuthorizedTeamIds();
        const playerIds = players.flatMap(player => [player.playerId || player.id, player.legacyPlayerId, ...(Array.isArray(player.legacyPlayerIds) ? player.legacyPlayerIds : []), ...(Array.isArray(player.previousPlayerIds) ? player.previousPlayerIds : [])]).filter(Boolean);
        const primaryReads = [];
        chunkValues(authorizedTeamIds).forEach(chunk => {
          primaryReads.push(readWhere('teamId', 'in', chunk));
          primaryReads.push(readWhere('teamIds', 'array-contains-any', chunk));
        });
        chunkValues(playerIds).forEach(chunk => primaryReads.push(readWhere('playerId', 'in', chunk)));
        const primaryResults = primaryReads.length ? await Promise.allSettled(primaryReads) : [];
        const primaryFailures = primaryResults.filter(result => result.status === 'rejected');
        if(primaryFailures.length && !primaryResults.some(result => result.status === 'fulfilled')){
          const error = primaryFailures[0].reason instanceof Error ? primaryFailures[0].reason : new Error(String(primaryFailures[0].reason || 'Lecture Firestore impossible'));
          throw error;
        }
        const fallbackReads = [];
        chunkValues(authorizedTeamIds).forEach(chunk => {
          fallbackReads.push(readWhere('playerSnapshot.teamId', 'in', chunk));
          fallbackReads.push(readWhere('playerSnapshot.teamIds', 'array-contains-any', chunk));
        });
        chunkValues(playerIds).forEach(chunk => {
          fallbackReads.push(readWhere('playerSnapshot.playerId', 'in', chunk));
          fallbackReads.push(readWhere('joueuse', 'in', chunk));
        });
        const fallbackResults = fallbackReads.length ? await Promise.allSettled(fallbackReads) : [];
        const settled = technicalSettledReadSummary(primaryResults, fallbackResults);
        return {
          rows:[...new Map(settled.rows.map(row => [row.id || row.technicalTestId || row.testId, row])).values()],
          complete:settled.complete,
          error:settled.error
        };
      };
      try{
        const scopedRead = await readScopedTechnicalTests();
        const scopedRows = scopedRead.rows;
        const technicalCloudDeletedIds = new Set(scopedRows.filter(row => row.deleted === true).map(row => technicalRowStorageId(row)).filter(Boolean));
        const activeScopedRows = technicalRowsWithoutTombstones(scopedRows);
        const technicalCloudRows = normalizeTechnicalRowsForReconciliation(activeScopedRows, players);
        technicalCloudDeletedIds.forEach(id => rawById.delete(id));
        const localRows = localTechnicalPayload();
        const localWithoutDeleted = technicalRowsWithoutTombstones(localRows, technicalCloudDeletedIds);
        if(localWithoutDeleted.length !== localRows.length) saveLocalTechnicalPayload(localWithoutDeleted);
        activeScopedRows.forEach(row => {
          const id = technicalRowStorageId(row);
          const localRow = id ? rawById.get(id) : null;
          if(id && localRow?.syncPending !== true) rawById.set(id, row);
        });
        if(!scopedRead.complete){
          const partialRows = scopedRecordsForModuleAccess(normalizeTechnicalRows([...rawById.values()], players), 'tests');
          Object.assign(appDataCache.technicalRows, {status:'partial-error', source:'cloud-partial', error:cleanError(scopedRead.error)});
          if(!partialRows.length && appDataCache.technicalRows.rows && appDataCache.technicalRows.key === cacheKey) return filterRows(appDataCache.technicalRows.rows);
          return filterRows(partialRows);
        }
        if(reconciliationMode) filters.reconciliationProof({
          uid:String(currentUser?.uid || ''),
          scope:technicalAccessScopeKey(),
          attempt:filters.reconciliationAttempt,
          complete:true,
          serverConfirmed:readMetadata.fromCache !== true,
          hasPendingWrites:readMetadata.hasPendingWrites === true,
          rows:technicalCloudRows,
          deletedIds:[...technicalCloudDeletedIds]
        });
      }catch(error){
        const code = String(error?.code || '').toLowerCase();
        const status = code.includes('permission') ? 'permission-denied' : 'network-error';
        Object.assign(appDataCache.technicalRows, {status, source:rawById.size ? 'local-fallback' : 'none', error:cleanError(error)});
        if(appDataCache.technicalRows.rows && appDataCache.technicalRows.key === cacheKey) return filterRows(appDataCache.technicalRows.rows);
        return filterRows(scopedRecordsForModuleAccess(normalizeTechnicalRows([...rawById.values()], players), 'tests'));
      }
    }
    const rows = scopedRecordsForModuleAccess(normalizeTechnicalRows([...rawById.values()], players), 'tests');
    appDataCache.technicalRows.rows = rows;
    appDataCache.technicalRows.loadedAt = Date.now();
    appDataCache.technicalRows.key = cacheKey;
    appDataCache.technicalRows.status = 'loaded';
    appDataCache.technicalRows.source = db && currentUser ? 'cloud' : 'local-fallback';
    appDataCache.technicalRows.error = '';
    return filterRows(rows);
  });
}
function technicalDataStatus(){
  const cache = appDataCache.technicalRows;
  return {status:cache.status, source:cache.source, error:cache.error, loadedAt:cache.loadedAt};
}
async function technicalSaveTest(test={}){
  if(!guardTechnical('write')) return null;
  if(!test.playerId) throw new Error('playerId obligatoire.');
  const service = playersService();
  const players = await listPlayers({season:test.season || test.saison || seasonFromDate(test.date || new Date()), includeArchived:true, moduleId:'tests'});
  const canonicalPlayer = players.find(player => (player.playerId || player.id) === test.playerId);
  if(!canonicalPlayer) throw new Error('playerId introuvable dans la base joueuses unique.');
  const now = new Date().toISOString();
  const date = normalizeAthleticDate(test.date) || now.slice(0,10);
  const season = test.season || test.saison || seasonFromDate(date);
  const seasonPlayer = service?.playerForSeason ? service.playerForSeason(canonicalPlayer, season) : canonicalPlayer;
  const canonicalPlayerId = seasonPlayer.playerId || seasonPlayer.id || test.playerId;
  const playerName = seasonPlayer.displayName || `${seasonPlayer.prenom || ''} ${seasonPlayer.nom || ''}`.trim();
  const tests = technicalTestsFromRow(test);
  if(!Object.keys(tests).length) throw new Error('Renseigne au moins une mesure.');
  const finalized = test.finalized === true || test.status === 'finalized';
  const teamIds = athleticTeamIdsFromSources(test, canonicalPlayer, seasonPlayer);
  const teamId = seasonPlayer.teamId || canonicalPlayer.teamId || test.teamId || teamIds[0] || '';
  if(teamId && !canAccessTeamId(teamId)) throw new Error('Accès non autorisé à cette équipe.');
  const foot = test.foot || test.pied || test.meilleurPiedLabel || seasonPlayer.foot || seasonPlayer.pied || seasonPlayer.meilleurPiedLabel || '';
  const nationalite = test.nationalite || test.nationality || seasonPlayer.nationalite || seasonPlayer.nationality || '';
  const playerSnapshot = {
    ...(test.playerSnapshot || {}),
    playerId:canonicalPlayerId,
    nom:seasonPlayer.nom || '',
    prenom:seasonPlayer.prenom || '',
    displayName:playerName,
    categorie:seasonPlayer.categorie || '',
    subCategory:seasonPlayer.subCategory || seasonPlayer.sousCategorie || '',
    sousCategorie:seasonPlayer.subCategory || seasonPlayer.sousCategorie || '',
    team:seasonPlayer.team || '',
    teamId,
    teamIds,
    photo:seasonPlayer.photo || '',
    foot,
    pied:foot,
    meilleurPiedLabel:foot,
    nationalite,
    nationality:nationalite
  };
  const technicalTestId = test.technicalTestId || test.testId || test.id || stableFirestoreId('technicalTest', canonicalPlayerId, date, season, test.testType || 'jongles');
  const clean = {
    id:technicalTestId,
    technicalTestId,
    testId:technicalTestId,
    playerId:canonicalPlayerId,
    joueuse:canonicalPlayerId,
    playerName,
    playerSnapshot,
    date,
    season,
    saison:season,
    categorie:playerSnapshot.categorie,
    categorieListe:playerSnapshot.categorie,
    subCategory:playerSnapshot.subCategory,
    sousCategorie:playerSnapshot.subCategory,
    team:playerSnapshot.team,
    teamId,
    teamIds,
    foot,
    pied:foot,
    meilleurPiedLabel:foot,
    nationalite,
    nationality:nationalite,
    tests,
    objectifs:test.objectifs || {},
    testType:test.testType || 'jongles',
    type:'technicalTest',
    deleted:false,
    finalized,
    status:finalized ? 'finalized' : (test.status && test.status !== 'finalized' ? test.status : ''),
    finalizedAtIso:finalized ? (test.finalizedAtIso || now) : (test.finalizedAtIso || ''),
    finalizedBy:finalized ? (test.finalizedBy || currentUser?.uid || '') : (test.finalizedBy || ''),
    finalizedByEmail:finalized ? (test.finalizedByEmail || currentUser?.email || '') : (test.finalizedByEmail || ''),
    comment:test.comment || test.commentaire || test.note || '',
    source:test.source || 'Tests techniques',
    syncPending:!!(db && currentUser),
    createdBy:test.createdBy || currentUser?.uid || '',
    createdByEmail:test.createdByEmail || currentUser?.email || '',
    createdAtIso:test.createdAtIso || now,
    updatedAtIso:now,
    updatedBy:currentUser?.uid || '',
    updatedByEmail:currentUser?.email || ''
  };
  const local = localTechnicalPayload();
  const idx = local.findIndex(row => technicalRowStorageId(row) === technicalTestId);
  if(idx >= 0) local[idx] = {...local[idx], ...clean};
  else local.push(clean);
  saveLocalTechnicalPayload(local);
  invalidateAppDataCaches('technical');
  invalidateAppDataCaches('playerProfiles');
  invalidateAppDataCaches('teamProfiles');
  snapshotLocalData();
  if(db && currentUser){
    const payload = {...firestoreSafeData({...clean, syncPending:false}), updatedAt:firebaseFns.serverTimestamp ? firebaseFns.serverTimestamp() : undefined};
    await firebaseFns.setDoc(firebaseFns.doc(db, 'technicalTests', technicalTestId), payload, {merge:true});
    const refreshed = localTechnicalPayload();
    const localIdx = refreshed.findIndex(row => technicalRowStorageId(row) === technicalTestId);
    if(localIdx >= 0){
      refreshed[localIdx] = {...refreshed[localIdx], syncPending:false};
      saveLocalTechnicalPayload(refreshed);
    }
  }
  return clean;
}
async function technicalDeleteTest(testId){
  if(!guardTechnical('write')) return null;
  const incoming = testId && typeof testId === 'object' ? testId : {};
  const technicalTestId = incoming && typeof incoming === 'object' ? technicalRowStorageId(incoming) : String(testId || '').trim();
  if(!technicalTestId) throw new Error('Test technique introuvable.');
  const local = localTechnicalPayload();
  const target = local.find(row => technicalRowStorageId(row) === technicalTestId)
    || (appDataCache.technicalRows.rows || []).find(row => technicalRowStorageId(row) === technicalTestId)
    || incoming
    || {};
  if(target.teamId && !canAccessTeamId(target.teamId)) throw new Error('Accès non autorisé à cette équipe.');
  if(db && currentUser){
    const deletedAtIso = new Date().toISOString();
    const teamIds = athleticTeamIdsFromSources(target, target.playerSnapshot);
    const deletion = firestoreSafeData({
      deleted:true,
      deletedAtIso,
      deletedBy:currentUser.uid,
      deletedByEmail:currentUser.email || '',
      updatedAtIso:deletedAtIso,
      updatedBy:currentUser.uid,
      updatedByEmail:currentUser.email || '',
      teamId:target.teamId || target.playerSnapshot?.teamId || teamIds[0] || '',
      teamIds
    });
    await firebaseFns.setDoc(firebaseFns.doc(db, 'technicalTests', technicalTestId), {...deletion, updatedAt:firebaseFns.serverTimestamp ? firebaseFns.serverTimestamp() : undefined}, {merge:true});
  }
  saveLocalTechnicalPayload(local.filter(row => technicalRowStorageId(row) !== technicalTestId));
  invalidateAppDataCaches('technical');
  invalidateAppDataCaches('playerProfiles');
  invalidateAppDataCaches('teamProfiles');
  snapshotLocalData();
  return {technicalTestId, deleted:true};
}
function presenceUiStatusFromCode(value=''){
  const code = String(value || '').trim().toUpperCase();
  if(!code) return '';
  return {P:'present', A:'absent', ANJ:'absent', AJ:'excused', R:'late', NC:'not-convoked', M:'sick', B:'injured', PO:'pole', D:'district', D2:'d2'}[code] || String(value || '').trim();
}
const RETIRED_PRESENCE_SEASONS = new Set(['2025-2026']);
function presenceSessionSeason(session={}){
  const declared = String(session.season || session.saison || session.sessionSnapshot?.season || session.sessionSnapshot?.saison || '').trim();
  if(declared) return declared;
  const idDate = String(session.sessionId || session.id || '').match(/\d{4}-\d{2}-\d{2}/)?.[0] || '';
  const raw = String(session.date || session.startDate || session.day || session.start || idDate).trim();
  if(!raw) return '';
  const frMatch = raw.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/);
  const normalized = frMatch
    ? `${frMatch[3]}-${frMatch[2].padStart(2, '0')}-${frMatch[1].padStart(2, '0')}`
    : raw;
  return seasonFromDate(normalized);
}
function isRetiredPresenceSeasonSession(session={}){
  return RETIRED_PRESENCE_SEASONS.has(presenceSessionSeason(session));
}
function normalizePresenceSessionText(value=''){
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}
function isPresenceModuleSession(session={}){
  const source = normalizePresenceSessionText(session.source);
  return session.createdFromPresenceModule === true || source.includes('presence');
}
function isRetiredPresenceImportSession(session={}){
  if(!isRetiredPresenceSeasonSession(session)) return false;
  const sessionId = normalizePresenceSessionText(session.sessionId || session.id);
  const source = normalizePresenceSessionText(session.source);
  const theme = normalizePresenceSessionText(session.theme || session.title);
  return (
    sessionId.startsWith('xlsx-')
    || source.includes('import presence')
    || theme.includes('import presence')
    || (source.includes('import') && theme.includes('presence'))
  );
}
function isPresenceSessionVisibleToModule(session={}, options={}){
  return isPresenceModuleSession(session) || (options.includeRetiredPresenceSeasons === true && isRetiredPresenceImportSession(session));
}
function presencePlainProcedure(value={}){
  const source = value && typeof value === 'object' ? value : {};
  const minutes = raw => Math.max(0, Number(raw ?? 0) || 0);
  return {
    warmup:minutes(source.warmup ?? source.echauffement),
    technical:minutes(source.technical ?? source.technique),
    athletic:minutes(source.athletic ?? source.athletique),
    theoretical:minutes(source.theoretical ?? source.theorique),
    situation:minutes(source.situation),
    game:minutes(source.game ?? source.jeu)
  };
}
function presenceCloudEventFromSession(session={}, attendanceRows=[]){
  const sessionId = String(session.sessionId || session.id || '').trim();
  const eventId = String(session.eventId || session.presenceEventId || sessionId).trim();
  const dateFromId = sessionId.match(/\d{4}-\d{2}-\d{2}/)?.[0] || '';
  const eventDate = session.date || session.startDate || session.day || dateFromId || '';
  const teamIds = presenceTeamIdRefs(session, session.teamSnapshot, session.sessionSnapshot);
  const rowsForSession = Array.isArray(attendanceRows) ? attendanceRows : [];
  const embeddedAttendanceIsAuthoritative = Number(session.embeddedAttendanceVersion || 0) >= 2;
  const embeddedAttendance = firestoreSafeData(session.attendance || {});
  const attendance = {...embeddedAttendance};
  if(!embeddedAttendanceIsAuthoritative) rowsForSession.forEach(row => {
    attendance[row.playerId] = {
      status:presenceUiStatusFromCode(row.status),
      minutes:Number(row.minutes ?? row.duration ?? 0) || 0,
      comment:row.comment || row.note || '',
      attendanceId:row.attendanceId || row.id || '',
      teamId:row.teamId || session.teamId || '',
      teamIds:presenceTeamIdRefs(row, row.playerSnapshot, teamIds),
      playerSnapshot:row.playerSnapshot || {}
    };
  });
  return {
    id:eventId,
    eventId,
    sessionId,
    date:eventDate,
    startTime:session.startTime || session.start || '',
    endTime:session.endTime || session.end || '',
    duration:Number(session.duration || 0),
    procedure:presencePlainProcedure(session.procedure || session.sessionProcedure),
    type:session.type || 'entrainement',
    title:session.theme || session.title || 'Séance',
    teamId:session.teamId || '',
    teamIds,
    teamSnapshot:session.teamSnapshot || {
      teamId:session.teamId || '',
      teamIds,
      name:session.team || '',
      category:session.category || session.categorie || ''
    },
    team:session.team || '',
    category:session.category || session.categorie || '',
    attendance,
    recurrence:session.recurrence || '',
    recurrenceId:session.recurrenceId || '',
    recurrenceEnd:session.recurrenceEnd || '',
    createdAt:session.createdAtIso || session.createdAt || '',
    updatedAt:session.updatedAtIso || session.updatedAt || '',
    source:'Présences'
  };
}
async function presenceListEvents(options={}){
  if(!canViewModule('presences')) throw new Error('Accès non autorisé.');
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const includeRetiredPresenceSeasons = options.includeRetiredPresenceSeasons === true;
  const presenceDebug = debugPerfEnabled();
  const presenceLoadStartedAt = presenceDebug ? performance.now() : 0;
  const readStats = {queries:0, queryResults:[], queryErrors:[]};
  const authorizedTeamIds = getAuthorizedTeamIds();
  const cacheKey = `${window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || currentUser.uid}:${includeRetiredPresenceSeasons ? 'withRetiredPresenceSeasons' : 'activePresenceSeasons'}`;
  if(
    options.forceRefresh !== true
    &&
    appDataCache.presenceEvents.rows
    && appDataCache.presenceEvents.key === cacheKey
    && Date.now() - appDataCache.presenceEvents.loadedAt < DATA_CACHE_TTL_MS
  ){
    if(presenceDebug) recordPerfEvent('presences:firestore-cache-hit', {documents:appDataCache.presenceEvents.rows.length, queries:0});
    return cloneData(appDataCache.presenceEvents.rows);
  }
  if(appDataCache.presenceEvents.pending && appDataCache.presenceEvents.key === cacheKey){
    if(presenceDebug) recordPerfEvent('presences:firestore-cache-pending', {queries:0});
    return cloneData(await appDataCache.presenceEvents.pending);
  }
  const docsFromSnap = snap => {
    const rows = [];
    snap.forEach(docSnap => rows.push({id:docSnap.id, ...docSnap.data()}));
    return rows;
  };
  const readWhere = async (collectionName, field, operator, value) => {
    readStats.queries += 1;
    const startedAt = presenceDebug ? performance.now() : 0;
    const q = firebaseFns.query(firebaseFns.collection(db, collectionName), firebaseFns.where(field, operator, value));
    const rows = docsFromSnap(await firebaseFns.getDocs(q));
    readStats.queryResults.push({collection:collectionName, fields:[field], documents:rows.length, durationMs:presenceDebug ? Math.round(performance.now() - startedAt) : 0});
    return rows;
  };
  const readWhereSafe = async (collectionName, constraints=[]) => {
    readStats.queries += 1;
    const startedAt = presenceDebug ? performance.now() : 0;
    try{
      const q = firebaseFns.query(
        firebaseFns.collection(db, collectionName),
        ...constraints.map(item => firebaseFns.where(item.field, item.operator, item.value))
      );
      const rows = docsFromSnap(await firebaseFns.getDocs(q));
      readStats.queryResults.push({collection:collectionName, fields:constraints.map(item => item.field), documents:rows.length, durationMs:presenceDebug ? Math.round(performance.now() - startedAt) : 0});
      return rows;
    }catch(error){
      const code = String(error?.code || '').toLowerCase();
      readStats.queryErrors.push({collection:collectionName, fields:constraints.map(item => item.field), code:code || 'unknown'});
      if(code === '8' || code.includes('resource-exhausted') || code.includes('permission-denied') || code.includes('unauthenticated') || code.includes('unavailable')){
        if(presenceDebug) console.error('[Présences debug] Lecture Firestore fatale', {...readStats, teamId:options.teamId || '', code:code || 'unknown'});
        throw error;
      }
      console.warn('[Présences] Lecture cloud ignorée', collectionName, constraints.map(item => item.field).join(','), cleanError(error));
      return [];
    }
  };
  const uniqueRows = rows => [...new Map(rows.map(row => [row.sessionId || row.id || JSON.stringify(row), row])).values()];
  const readRetiredPresenceImportSessions = async () => {
    if(!includeRetiredPresenceSeasons || !presenceSettingsAdminAllowed()) return [];
    const documentIdReads = firebaseFns.documentId
      ? [readWhereSafe('sessions', [
        {field:firebaseFns.documentId(), operator:'>=', value:'xlsx-'},
        {field:firebaseFns.documentId(), operator:'<=', value:'xlsx-\uf8ff'}
      ])]
      : [];
    const rows = (await Promise.all([
      ...documentIdReads,
      readWhereSafe('sessions', [
        {field:'date', operator:'>=', value:'2025-07-01'},
        {field:'date', operator:'<=', value:'2026-06-30'}
      ]),
      readWhereSafe('sessions', [{field:'source', operator:'==', value:'Import fichier'}]),
      readWhereSafe('sessions', [{field:'source', operator:'==', value:'Import présence'}]),
      readWhereSafe('sessions', [{field:'source', operator:'==', value:'Import presence'}])
    ])).flat();
    return uniqueRows(rows).filter(row => isRetiredPresenceImportSession(row));
  };
  const readPresenceSessionsForAllPlayersScope = async () => {
    const [modernRows, legacyRows, retiredImportRows] = await Promise.all([
      readWhereSafe('sessions', [{field:'createdFromPresenceModule', operator:'==', value:true}]),
      readWhereSafe('sessions', [{field:'source', operator:'==', value:'Présences'}]),
      readRetiredPresenceImportSessions()
    ]);
    return uniqueRows([...legacyRows, ...modernRows, ...retiredImportRows]);
  };
  const readPresenceSessionsForTeams = async chunks => {
    const modernReads = [];
    chunks.forEach(chunk => {
      modernReads.push(readWhereSafe('sessions', [
        {field:'createdFromPresenceModule', operator:'==', value:true},
        {field:'teamId', operator:'in', value:chunk}
      ]));
      modernReads.push(readWhereSafe('sessions', [
        {field:'createdFromPresenceModule', operator:'==', value:true},
        {field:'teamIds', operator:'array-contains-any', value:chunk}
      ]));
    });
    const legacyReads = [];
    chunks.forEach(chunk => {
      legacyReads.push(readWhereSafe('sessions', [
        {field:'source', operator:'==', value:'Présences'},
        {field:'teamId', operator:'in', value:chunk}
      ]));
      legacyReads.push(readWhereSafe('sessions', [
        {field:'source', operator:'==', value:'Présences'},
        {field:'teamIds', operator:'array-contains-any', value:chunk}
      ]));
    });
    const [modernRows, legacyRows, retiredImportRows] = await Promise.all([
      Promise.all(modernReads).then(rows => rows.flat()),
      Promise.all(legacyReads).then(rows => rows.flat()),
      readRetiredPresenceImportSessions()
    ]);
    return uniqueRows([...legacyRows, ...modernRows, ...retiredImportRows]);
  };
  if(!presenceSettingsAdminAllowed() && !canAccessAllPlayersForModule('presences') && !authorizedTeamIds.length) return [];
  const teamChunks = [];
  for(let i=0;i<authorizedTeamIds.length;i+=10) teamChunks.push(authorizedTeamIds.slice(i,i+10));
  const loadEvents = async () => {
    const cacheGeneration = presenceCacheGeneration;
    const sessionRows = presenceSettingsAdminAllowed()
      ? await readPresenceSessionsForAllPlayersScope()
      : await readPresenceSessionsForTeams(teamChunks);
    const authorizedSessions = scopedRecordsForModuleAccess(sessionRows, 'presences');
    const sessions = authorizedSessions
      .filter(row => row.sessionId || row.id)
      .filter(row => isPresenceSessionVisibleToModule(row, {includeRetiredPresenceSeasons}))
      .filter(row => includeRetiredPresenceSeasons || !isRetiredPresenceSeasonSession(row));
    const sessionIdsNeedingAttendance = sessions
      .map(row => row.sessionId || row.id)
      .filter(Boolean);
    const authorizedSessionIds = new Set(sessionIdsNeedingAttendance);
    let attendanceRows = [];
    if(presenceSettingsAdminAllowed()){
      const sessionChunks = [];
      for(let i=0;i<sessionIdsNeedingAttendance.length;i+=10) sessionChunks.push(sessionIdsNeedingAttendance.slice(i,i+10));
      attendanceRows = sessionChunks.length
        ? (await Promise.all(sessionChunks.map(chunk => readWhere('attendance', 'sessionId', 'in', chunk)))).flat()
        : [];
    }else{
      const teamScopedReads = [];
      teamChunks.forEach(chunk => {
        teamScopedReads.push(readWhere('attendance', 'teamId', 'in', chunk));
        teamScopedReads.push(readWhere('attendance', 'teamIds', 'array-contains-any', chunk));
      });
      const scopedRows = teamScopedReads.length ? (await Promise.all(teamScopedReads)).flat() : [];
      attendanceRows = [...new Map(scopedRows
        .filter(row => authorizedSessionIds.has(String(row.sessionId || '')))
        .map(row => [row.attendanceId || row.id, row])).values()];
    }
    const attendance = scopedRecordsForModuleAccess(attendanceRows, 'presences');
    const attendanceBySessionId = presenceEventsService()?.indexAttendanceRowsBySessionId?.(attendance) || new Map();
    const events = sessions
      .map(session => presenceCloudEventFromSession(session, attendanceBySessionId.get(String(session.sessionId || session.id || '')) || []))
      .filter(event => event.id && event.date)
      .sort((a,b) => String(a.date).localeCompare(String(b.date)) || String(a.startTime).localeCompare(String(b.startTime)));
    if(cacheGeneration !== presenceCacheGeneration || appDataCache.presenceEvents.key !== cacheKey) return [];
    if(presenceDebug){
      const firestoreDocuments = readStats.queryResults.reduce((total, query) => total + query.documents, 0);
      recordPerfEvent('presences:firestore-load', {
        durationMs:Math.round(performance.now() - presenceLoadStartedAt),
        queries:readStats.queries,
        documents:firestoreDocuments,
        returned:events.length,
        errors:readStats.queryErrors.length
      });
      console.info('[Présences debug]', {
        firestoreQueries:readStats.queries, queryResults:readStats.queryResults, queryErrors:readStats.queryErrors,
        firestoreDocuments:sessionRows.length, beforeFiltering:sessionRows.length,
        afterNormalization:events.length, afterAuthorization:authorizedSessions.length, afterVisibility:sessions.length, returned:events.length
      });
    }
    if(cacheGeneration === presenceCacheGeneration && appDataCache.presenceEvents.key === cacheKey){
      Object.assign(appDataCache.presenceEvents, {rows:cloneData(events), loadedAt:Date.now(), key:cacheKey, pending:null});
    }
    return events;
  };
  appDataCache.presenceEvents.key = cacheKey;
  const pendingLoad = loadEvents();
  const trackedLoad = pendingLoad.finally(() => {
    if(appDataCache.presenceEvents.pending === trackedLoad) appDataCache.presenceEvents.pending = null;
  });
  appDataCache.presenceEvents.pending = trackedLoad;
  return cloneData(await trackedLoad);
}
function presenceMonthRange(monthKey=''){
  const match = String(monthKey || '').match(/^(\d{4})-(\d{2})$/);
  if(!match) throw new Error('Mois de séances invalide.');
  const year = Number(match[1]);
  const month = Number(match[2]);
  if(month < 1 || month > 12) throw new Error('Mois de séances invalide.');
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const next = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  return {monthKey:`${year}-${String(month).padStart(2, '0')}`, start, next};
}
async function presenceListEventsByMonth(options={}){
  if(!canViewModule('presences')) throw new Error('Accès non autorisé.');
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const range = presenceMonthRange(options.month);
  const cacheGeneration = presenceCacheGeneration;
  const authorizedTeamIds = getAuthorizedTeamIds();
  const adminScope = presenceSettingsAdminAllowed() || canAccessAllPlayersForModule('presences');
  if(!adminScope && !authorizedTeamIds.length) return [];
  const accessKey = window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || `${currentUser.uid}:${adminScope ? 'all' : authorizedTeamIds.slice().sort().join(',')}`;
  const cacheKey = `${accessKey}:${range.monthKey}`;
  const cached = appDataCache.presenceEvents.months.get(cacheKey);
  if(options.forceRefresh !== true && cached?.complete && Date.now() - cached.loadedAt < DATA_CACHE_TTL_MS){
    if(debugPerfEnabled()) recordPerfEvent('presences:month-cache-hit', {month:range.monthKey, documents:cached.rows.length, queries:0});
    return cloneData(cached.rows);
  }
  if(cached?.pending) return cloneData(await cached.pending);
  const docsFromSnap = snap => {
    const rows = [];
    snap.forEach(docSnap => rows.push({id:docSnap.id, ...docSnap.data()}));
    return rows;
  };
  const read = async constraints => {
    const q = firebaseFns.query(
      firebaseFns.collection(db, 'sessions'),
      ...constraints.map(item => firebaseFns.where(item.field, item.operator, item.value))
    );
    return docsFromSnap(await firebaseFns.getDocs(q));
  };
  const load = async () => {
    const startedAt = debugPerfEnabled() ? performance.now() : 0;
    const baseRanges = [
      [{field:'createdFromPresenceModule', operator:'==', value:true}],
      [{field:'source', operator:'==', value:'Présences'}]
    ];
    const reads = [];
    const dateRange = [
      {field:'date', operator:'>=', value:range.start},
      {field:'date', operator:'<', value:range.next}
    ];
    if(adminScope){
      baseRanges.forEach(base => reads.push(read([...base, ...dateRange])));
    }else{
      for(let index=0;index<authorizedTeamIds.length;index+=10){
        const chunk = authorizedTeamIds.slice(index, index + 10);
        baseRanges.forEach(base => {
          reads.push(read([...base, {field:'teamId', operator:'in', value:chunk}, ...dateRange]));
          reads.push(read([...base, {field:'teamIds', operator:'array-contains-any', value:chunk}, ...dateRange]));
        });
      }
    }
    const sessionRows = (await Promise.all(reads)).flat();
    if(cacheGeneration !== presenceCacheGeneration || accessKey !== (window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '')) return [];
    const uniqueSessions = [...new Map(sessionRows.map(row => [row.sessionId || row.id, row])).values()];
    const sessions = scopedRecordsForModuleAccess(uniqueSessions, 'presences')
      .filter(row => row.sessionId || row.id)
      .filter(row => isPresenceSessionVisibleToModule(row))
      .filter(row => !isRetiredPresenceSeasonSession(row));
    const events = sessions
      .map(session => presenceCloudEventFromSession(session, []))
      .filter(event => event.id && event.date)
      .sort((a,b) => String(a.date).localeCompare(String(b.date)) || String(a.startTime).localeCompare(String(b.startTime)));
    if(debugPerfEnabled()) recordPerfEvent('presences:firestore-month-load', {
      month:range.monthKey,
      durationMs:Math.round(performance.now() - startedAt),
      queries:reads.length,
      documents:sessionRows.length,
      returned:events.length
    });
    const current = appDataCache.presenceEvents.months.get(cacheKey);
    if(current?.requestId === requestId){
      appDataCache.presenceEvents.months.set(cacheKey, {rows:cloneData(events), loadedAt:Date.now(), complete:true, pending:null, requestId});
    }
    return events;
  };
  const requestId = (cached?.requestId || 0) + 1;
  const pending = load().finally(() => {
    const current = appDataCache.presenceEvents.months.get(cacheKey);
    if(current?.requestId === requestId && current.pending === pending) current.pending = null;
  });
  appDataCache.presenceEvents.months.set(cacheKey, {rows:cached?.rows || [], loadedAt:cached?.loadedAt || 0, complete:false, pending, requestId});
  return cloneData(await pending);
}
async function presenceLoadEventAttendance(event={}){
  if(!canViewModule('presences')) throw new Error('Accès non autorisé.');
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const sessionId = String(event.sessionId || event.id || '').trim();
  if(!sessionId) return {};
  const cacheGeneration = presenceCacheGeneration;
  const accessKey = window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '';
  const rows = [];
  const authorizedTeamIds = getAuthorizedTeamIds();
  const adminScope = presenceSettingsAdminAllowed() || canAccessAllPlayersForModule('presences');
  const reads = [];
  if(adminScope){
    reads.push(firebaseFns.getDocs(firebaseFns.query(
      firebaseFns.collection(db, 'attendance'),
      firebaseFns.where('sessionId', 'in', [sessionId])
    )));
  }else{
    for(let index=0;index<authorizedTeamIds.length;index+=10){
      const chunk = authorizedTeamIds.slice(index, index + 10);
      reads.push(firebaseFns.getDocs(firebaseFns.query(
        firebaseFns.collection(db, 'attendance'),
        firebaseFns.where('sessionId', 'in', [sessionId]),
        firebaseFns.where('teamId', 'in', chunk)
      )));
      reads.push(firebaseFns.getDocs(firebaseFns.query(
        firebaseFns.collection(db, 'attendance'),
        firebaseFns.where('sessionId', 'in', [sessionId]),
        firebaseFns.where('teamIds', 'array-contains-any', chunk)
      )));
    }
  }
  (await Promise.all(reads)).forEach(snap => snap.forEach(docSnap => rows.push({id:docSnap.id, ...docSnap.data()})));
  if(cacheGeneration !== presenceCacheGeneration || accessKey !== (window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '')) return {};
  const attendance = {};
  const uniqueRows = [...new Map(rows.map(row => [row.attendanceId || row.id, row])).values()];
  scopedRecordsForModuleAccess(uniqueRows, 'presences').forEach(row => {
    const playerId = String(row.playerId || '').trim();
    if(!playerId) return;
    attendance[playerId] = {
      status:presenceUiStatusFromCode(row.status),
      minutes:Number(row.minutes ?? row.duration ?? 0) || 0,
      comment:row.comment || row.note || '',
      attendanceId:row.attendanceId || row.id || '',
      teamId:row.teamId || event.teamId || '',
      teamIds:presenceTeamIdRefs(row, row.playerSnapshot),
      playerSnapshot:row.playerSnapshot || {}
    };
  });
  return attendance;
}
function presenceSettingsAdminAllowed(){
  return getCurrentPermissionLevel() === 'ADMIN' || getCurrentUserRole() === 'ADMIN';
}
async function presenceLoadSettings(){
  if(!canViewModule('presences')) throw new Error('Accès non autorisé.');
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const snap = await firebaseFns.getDoc(firebaseFns.doc(db, 'settings', 'presence-module'));
  return snap.exists() ? firestoreSafeData(snap.data()?.value || {}) : {};
}
async function presenceSaveSettings(settings={}){
  if(!presenceSettingsAdminAllowed()) throw new Error('Paramètres réservés aux comptes administrateurs.');
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const value = firestoreSafeData(settings);
  await firebaseFns.setDoc(firebaseFns.doc(db, 'settings', 'presence-module'), {
    settingsId:'presence-module',
    moduleId:'presences',
    value,
    updatedAt:firebaseFns.serverTimestamp(),
    updatedAtIso:new Date().toISOString(),
    updatedBy:currentUser.uid,
    updatedByEmail:currentUser.email || ''
  }, {merge:true});
  return value;
}
function presenceSubscribeEvents(onChange){
  if(!db || !currentUser || typeof onChange !== 'function') return () => {};
  const subscriptionGeneration = presenceCacheGeneration;
  const subscriptionContextKey = window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '';
  const contextIsCurrent = () => subscriptionGeneration === presenceCacheGeneration
    && subscriptionContextKey === (window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '');
  const authorizedTeamIds = getAuthorizedTeamIds();
  if(!presenceSettingsAdminAllowed() && !canAccessAllPlayersForModule('presences') && !authorizedTeamIds.length) return () => {};
  const queries = [];
  const queryDiagnostics = [];
  if(presenceSettingsAdminAllowed()){
    queries.push(firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('createdFromPresenceModule', '==', true)));
    queryDiagnostics.push('createdFromPresenceModule == true');
    queries.push(firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('source', '==', 'Présences')));
    queryDiagnostics.push('source == Présences');
  }else{
    for(let i=0;i<authorizedTeamIds.length;i+=10){
      const chunk = authorizedTeamIds.slice(i,i+10);
      queries.push(firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('createdFromPresenceModule', '==', true), firebaseFns.where('teamId', 'in', chunk)));
      queryDiagnostics.push(`createdFromPresenceModule == true AND teamId in [${chunk.join(',')}]`);
      queries.push(firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('createdFromPresenceModule', '==', true), firebaseFns.where('teamIds', 'array-contains-any', chunk)));
      queryDiagnostics.push(`createdFromPresenceModule == true AND teamIds array-contains-any [${chunk.join(',')}]`);
      queries.push(firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('source', '==', 'Présences'), firebaseFns.where('teamId', 'in', chunk)));
      queryDiagnostics.push(`source == Présences AND teamId in [${chunk.join(',')}]`);
      queries.push(firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('source', '==', 'Présences'), firebaseFns.where('teamIds', 'array-contains-any', chunk)));
      queryDiagnostics.push(`source == Présences AND teamIds array-contains-any [${chunk.join(',')}]`);
    }
  }
  let initialized = 0;
  const subscriptions = queries.map((queryRef, index) => {
    const label = `attendance:listen:${index + 1}`;
    const diagnostic = {function:'presenceSubscribeEvents', module:'presences', scope:authorizedTeamIds.length ? 'authorized-teams' : 'all', collection:'sessions', operation:'listener'};
    const loadingOperation = safeLoadingCall('start', [label, {kind:'sync', diagnostic}]);
    const unsubscribe = firebaseFns.onSnapshot(queryRef, () => {
    if(!contextIsCurrent()) return;
    try{ loadingOperation?.end?.(); }catch(_error){}
    invalidateAppDataCaches('presences');
    if(initialized++ >= queries.length) onChange();
    }, error => {
      try{ loadingOperation?.fail?.(error, loadingFailureContext(label, {diagnostic}, error)); }catch(_error){}
      console.warn('[Présences] Écoute temps réel indisponible', cleanError(error));
    });
    return {loadingOperation, unsubscribe};
  });
  return () => subscriptions.forEach(({loadingOperation, unsubscribe}) => {
    try{ loadingOperation?.end?.(); }catch(_error){}
    try{ unsubscribe(); }catch(_error){}
  });
}
function presenceSubscribeEventsByMonth(monthKey, onChange){
  if(!db || !currentUser || typeof onChange !== 'function') return () => {};
  const range = presenceMonthRange(monthKey);
  const authorizedTeamIds = getAuthorizedTeamIds();
  const adminScope = presenceSettingsAdminAllowed() || canAccessAllPlayersForModule('presences');
  const subscriptionGeneration = presenceCacheGeneration;
  const subscriptionContextKey = window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '';
  const contextIsCurrent = () => subscriptionGeneration === presenceCacheGeneration
    && subscriptionContextKey === (window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '');
  if(!adminScope && !authorizedTeamIds.length) return () => {};
  const baseRanges = [
    [{field:'createdFromPresenceModule', operator:'==', value:true}],
    [{field:'source', operator:'==', value:'Présences'}]
  ];
  const dateRange = [
    {field:'date', operator:'>=', value:range.start},
    {field:'date', operator:'<', value:range.next}
  ];
  const constraintSets = [];
  if(adminScope){
    baseRanges.forEach(base => constraintSets.push([...base, ...dateRange]));
  }else{
    for(let index=0;index<authorizedTeamIds.length;index+=10){
      const chunk = authorizedTeamIds.slice(index, index + 10);
      baseRanges.forEach(base => {
        constraintSets.push([...base, {field:'teamId', operator:'in', value:chunk}, ...dateRange]);
        constraintSets.push([...base, {field:'teamIds', operator:'array-contains-any', value:chunk}, ...dateRange]);
      });
    }
  }
  let initialized = 0;
  return (() => {
    const unsubscribers = constraintSets.map((constraints, index) => {
      const queryRef = firebaseFns.query(
        firebaseFns.collection(db, 'sessions'),
        ...constraints.map(item => firebaseFns.where(item.field, item.operator, item.value))
      );
      return firebaseFns.onSnapshot(queryRef, () => {
        if(!contextIsCurrent()) return;
        if(initialized++ >= constraintSets.length) onChange({month:range.monthKey});
      }, error => console.warn(`[Présences] Écoute mensuelle ${index + 1} indisponible`, cleanError(error)));
    });
    return () => unsubscribers.forEach(unsubscribe => { try{ unsubscribe(); }catch(_error){} });
  })();
}
function presenceSubscribeSettings(onChange){
  if(!db || !currentUser || typeof onChange !== 'function') return () => {};
  const subscriptionGeneration = presenceCacheGeneration;
  const subscriptionContextKey = window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '';
  const diagnostic = {function:'presenceSubscribeSettings', module:'presences', scope:'module', collection:'settings', operation:'listener'};
  const loadingOperation = safeLoadingCall('start', ['attendance-settings:listen', {kind:'sync', diagnostic}]);
  const unsubscribe = firebaseFns.onSnapshot(firebaseFns.doc(db, 'settings', 'presence-module'), snap => {
    if(subscriptionGeneration !== presenceCacheGeneration || subscriptionContextKey !== (window.CoachPulsePresenceAccessContext?.contextKey?.(accessContext()) || '')) return;
    try{ loadingOperation?.end?.(); }catch(_error){}
    if(snap.exists()) onChange(firestoreSafeData(snap.data()?.value || {}));
  }, error => {
    try{ loadingOperation?.fail?.(error, loadingFailureContext('attendance-settings:listen', {diagnostic}, error)); }catch(_error){}
    console.warn('[Présences] Écoute paramètres indisponible', cleanError(error));
  });
  return () => { try{ loadingOperation?.end?.(); }catch(_error){} return unsubscribe(); };
}
async function presenceSaveEvent(event={}, options={}){
  if(!canEditModule('presences')) throw new Error('Modification Présences non autorisée.');
  if(!canAccessAnyPresenceTeam(event)){
    throw new Error('Accès non autorisé à cette équipe.');
  }
  invalidateAppDataCaches('teamProfiles');
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const service = presenceEventsService();
  const sanitizedEvent = service?.sanitizePresenceEvent ? service.sanitizePresenceEvent(event) : event;
  const session = service?.sessionFromEvent ? service.sessionFromEvent(sanitizedEvent) : sanitizedEvent;
  const sessionId = String(session.sessionId || '').trim();
  if(!sessionId || sessionId.startsWith('presence-event-') || sessionId.startsWith('local-attendance-')){
    throw new Error('Identifiant de séance Présences invalide. Recharge les présences avant de réessayer.');
  }
  const deletionLogId = sessionId;
  const sessionRef = firebaseFns.doc(db, 'sessions', sessionId);
  const sessionTeamIds = presenceTeamIdRefs(session, event, session.teamSnapshot, event.teamSnapshot);
  const authorizedSessionTeamIds = [...new Set(sessionTeamIds.filter(teamId => canAccessTeamId(teamId)))];
  const attendanceQueries = [];
  for(let i=0;i<authorizedSessionTeamIds.length;i+=10){
    const chunk = authorizedSessionTeamIds.slice(i, i + 10);
    attendanceQueries.push({
      query:firebaseFns.query(firebaseFns.collection(db, 'attendance'), firebaseFns.where('teamId', 'in', chunk)),
      label:`teamId in [${chunk.join(',')}]`, teamIds:chunk
    });
    attendanceQueries.push({
      query:firebaseFns.query(firebaseFns.collection(db, 'attendance'), firebaseFns.where('teamIds', 'array-contains-any', chunk)),
      label:`teamIds array-contains-any [${chunk.join(',')}]`, teamIds:chunk
    });
  }
  const [deletionLogSnap, attendanceResults] = await Promise.all([
    firebaseFns.getDoc(firebaseFns.doc(db, 'presenceDeletionLogs', deletionLogId)),
    Promise.all(attendanceQueries.map(async item => {
      try{ return await firebaseFns.getDocs(item.query); }
      catch(error){ throw extendFirestoreDiagnostic(error, {collection:'attendance', operation:'list', query:item.label, teamIds:item.teamIds}); }
    }))
  ]);
  if(deletionLogSnap.exists()) throw new Error('Cette séance a été supprimée définitivement et ne peut pas être recréée depuis un ancien cache.');
  const now = new Date().toISOString();
  const primaryTeamId = presenceTeamIdRefs(session.teamId || event.teamId, session, event).find(teamId => canAccessTeamId(teamId)) || session.teamId || event.teamId || sessionTeamIds[0] || '';
  const sessionPayload = {
    ...session,
    teamId:primaryTeamId,
    teamIds:sessionTeamIds,
    teamSnapshot:{
      ...(session.teamSnapshot || event.teamSnapshot || {}),
      teamId:primaryTeamId,
      teamIds:sessionTeamIds,
      name:session.team || event.team || '',
      category:session.category || event.category || event.categorie || ''
    },
    procedure:presencePlainProcedure(session.procedure || event.procedure || event.sessionProcedure),
    attendance:firestoreSafeData(service?.sanitizeAttendanceMap ? service.sanitizeAttendanceMap(sanitizedEvent.attendance, sanitizedEvent) : sanitizedEvent.attendance || {}),
    embeddedAttendanceVersion:2
  };
  const safeSessionPayload = firestoreSafeData(sessionPayload);
  const attendanceRows = (service?.attendanceRowsFromEvent ? service.attendanceRowsFromEvent(sanitizedEvent) : [])
    .filter(row => row.playerId)
    .map(row => ({
      ...row,
      teamId:row.teamId || primaryTeamId || '',
      teamIds:presenceTeamIdRefs(row, row.playerSnapshot, sessionTeamIds),
      sessionSnapshot:{
        ...(row.sessionSnapshot || {}),
        sessionId,
        date:sessionPayload.date || '',
        teamId:primaryTeamId,
        teamIds:sessionTeamIds,
        procedure:presencePlainProcedure(row.sessionSnapshot?.procedure || sessionPayload.procedure)
      },
      playerSnapshot:service?.lightPlayerSnapshot ? service.lightPlayerSnapshot(row.playerSnapshot, {
        playerId:row.playerId,
        teamId:row.playerSnapshot?.teamId || row.teamId || primaryTeamId || '',
        teamIds:presenceTeamIdRefs(row.playerSnapshot, row, sessionTeamIds)
      }) : row.playerSnapshot
    }))
    .filter(row => canAccessAnyPresenceTeam(row, row.playerSnapshot, row.sessionSnapshot, sessionTeamIds));
  const nextAttendanceIds = new Set(attendanceRows.map(row => row.attendanceId || row.id).filter(Boolean));
  const staleAttendanceRefs = [];
  const existingAttendanceDocs = [...new Map(attendanceResults.flatMap(snap => {
    const docs = [];
    snap.forEach(docSnap => { if(String(docSnap.data()?.sessionId || '') === sessionId) docs.push([docSnap.id, docSnap]); });
    return docs;
  })).values()];
  existingAttendanceDocs.forEach(docSnap => {
    if(!nextAttendanceIds.has(docSnap.id)) staleAttendanceRefs.push(firebaseFns.doc(db, 'attendance', docSnap.id));
  });
  if(!firebaseFns.writeBatch) throw new Error('Synchronisation atomique Firebase indisponible.');
  const writeCount = 1 + attendanceRows.length + staleAttendanceRefs.length;
  if(writeCount > 500) throw new Error('Cette séance contient trop de présences pour une synchronisation atomique Firestore.');
  const batchDocuments = [
    {path:`sessions/${sessionId}`, operation:'set-merge', teamId:primaryTeamId, teamIds:sessionTeamIds, permission:'canAccessDirectData'},
    ...attendanceRows.map(row => ({path:`attendance/${row.attendanceId || row.id}`, operation:'set-merge', teamId:row.teamId || '', teamIds:row.teamIds || [], permission:'canWriteAttendanceData'})),
    ...staleAttendanceRefs.map(ref => ({path:`attendance/${ref.id}`, operation:'delete', permission:'canAccessSessionScopedDataForModule'}))
  ];
  try{
    const batch = firebaseFns.writeBatch(db);
    batch.set(sessionRef, {
        ...safeSessionPayload,
        id:sessionId,
        eventId:String(event.id || event.eventId || '').trim(),
        sessionId,
        source:'Présences',
        createdFromPresenceModule:true,
        updatedAt:firebaseFns.serverTimestamp(),
        updatedAtIso:now,
        updatedBy:currentUser.uid,
        updatedByEmail:currentUser.email || '',
        createdAtIso:session.createdAt || event.createdAt || now
      }, {merge:true});
      staleAttendanceRefs.forEach(ref => batch.delete(ref));
      attendanceRows.forEach(row => {
        const safeAttendancePayload = firestoreSafeData(row);
        batch.set(firebaseFns.doc(db, 'attendance', row.attendanceId || row.id), {
          ...safeAttendancePayload,
          source:'Présences',
          createdFromPresenceModule:true,
          updatedAt:firebaseFns.serverTimestamp(),
          updatedAtIso:now,
          updatedBy:currentUser.uid,
          updatedByEmail:currentUser.email || ''
        }, {merge:true});
      });
    await batch.commit();
  }catch(error){
    const code = String(error?.code || '').toLowerCase();
    const classified = code === '8' || code.includes('resource-exhausted')
      ? ['presence/resource-exhausted', 'Quota Firestore temporairement dépassé (HTTP 429). La modification reste enregistrée localement et pourra être resynchronisée.']
      : code.includes('permission-denied')
        ? ['presence/permission-denied', 'Synchronisation refusée par les autorisations Firestore. La modification reste enregistrée localement.']
        : (code.includes('unavailable') || code.includes('network') || code.includes('deadline-exceeded'))
          ? ['presence/network', 'Réseau ou service Firestore indisponible. La modification reste enregistrée localement et pourra être resynchronisée.']
          : ['presence/firestore', `Erreur Firestore pendant la synchronisation : ${cleanError(error) || 'erreur inconnue'}.`];
    const syncError = new Error(classified[1]);
    syncError.code = classified[0];
    syncError.cause = error;
    if(code.includes('permission-denied')) extendFirestoreDiagnostic(syncError, {
      collection:'sessions,attendance', operation:'batch-write',
      query:`sessions/${sessionId} + attendance rows`, teamIds:authorizedSessionTeamIds,
      batchDocuments
    });
    throw syncError;
  }
  invalidateAppDataCaches('presences');
  invalidateAppDataCaches('playerProfiles');
  invalidateAppDataCaches('teamProfiles');
  return {sessionId, attendance:attendanceRows.length};
}
async function presenceDeleteEvent(event={}){
  if(!canEditModule('presences')) throw new Error('Suppression Présences non autorisée.');
  if(event.teamId && !canAccessTeamId(event.teamId)) throw new Error('Accès non autorisé à cette équipe.');
  if(!db || !currentUser) throw new Error('Connexion Firebase requise.');
  const sessionId = String(event.sessionId || event.id || '').trim();
  if(!sessionId) throw new Error('Événement introuvable.');
  const directSessionRef = firebaseFns.doc(db, 'sessions', sessionId);
  const directSessionSnap = await firebaseFns.getDoc(directSessionRef);
  const lookupTeamIds = [...new Set(presenceTeamIdRefs(directSessionSnap.exists() ? directSessionSnap.data() : {}, event)
    .filter(teamId => teamId && canAccessTeamId(teamId)))];
  if(!lookupTeamIds.length) throw new Error('Équipe de la séance non autorisée.');
  const sessionQueries = lookupTeamIds.flatMap(teamId => [
    firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('source', '==', 'Présences'), firebaseFns.where('teamId', '==', teamId)),
    firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('source', '==', 'Présences'), firebaseFns.where('teamIds', 'array-contains', teamId)),
    firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('createdFromPresenceModule', '==', true), firebaseFns.where('teamId', '==', teamId)),
    firebaseFns.query(firebaseFns.collection(db, 'sessions'), firebaseFns.where('createdFromPresenceModule', '==', true), firebaseFns.where('teamIds', 'array-contains', teamId))
  ]);
  const sessionSnaps = await Promise.all(sessionQueries.map(query => firebaseFns.getDocs(query)));
  const refs = new Map();
  const sessionRows = [];
  sessionSnaps.forEach(snapshot => snapshot.forEach(docSnap => {
    if(docSnap.data().sessionId !== sessionId || refs.has(`sessions/${docSnap.id}`)) return;
    refs.set(`sessions/${docSnap.id}`, docSnap.ref);
    sessionRows.push({id:docSnap.id, ...docSnap.data()});
  }));
  if(directSessionSnap.exists()) refs.set(`sessions/${sessionId}`, directSessionRef);
  if(directSessionSnap.exists() && !sessionRows.some(row => row.id === directSessionSnap.id)) sessionRows.push({id:directSessionSnap.id, ...directSessionSnap.data()});
  const sourceSession = sessionRows[0] || event;
  const teamIds = presenceTeamIdRefs(sourceSession, event, sourceSession.teamSnapshot, event.teamSnapshot);
  const primaryTeamId = sourceSession.teamId || event.teamId || teamIds[0] || '';
  if(!primaryTeamId && !canAccessAnyPresenceTeam(sourceSession, event)) throw new Error('Équipe de la séance introuvable.');
  const authorizedTeamIds = [...new Set(teamIds.filter(teamId => teamId && canAccessTeamId(teamId)))];
  if(!authorizedTeamIds.length) throw new Error('Équipe de la séance non autorisée.');
  const attendanceQueries = authorizedTeamIds.flatMap(teamId => [
    firebaseFns.query(firebaseFns.collection(db, 'attendance'), firebaseFns.where('teamId', '==', teamId)),
    firebaseFns.query(firebaseFns.collection(db, 'attendance'), firebaseFns.where('teamIds', 'array-contains', teamId))
  ]);
  const attendanceSnaps = await Promise.all(attendanceQueries.map(query => firebaseFns.getDocs(query)));
  attendanceSnaps.forEach(snapshot => snapshot.forEach(docSnap => {
    if(docSnap.data().sessionId === sessionId) refs.set(`attendance/${docSnap.id}`, docSnap.ref);
  }));
  if(!firebaseFns.writeBatch) throw new Error('Suppression atomique Firebase indisponible.');
  const deletedAtIso = new Date().toISOString();
  const deletionLogId = sessionId;
  const batch = firebaseFns.writeBatch(db);
  refs.forEach(ref => batch.delete(ref));
  batch.set(firebaseFns.doc(db, 'presenceDeletionLogs', deletionLogId), firestoreSafeData({
    deletionId:deletionLogId,
    sessionId,
    date:sourceSession.date || event.date || '',
    type:sourceSession.type || event.type || '',
    title:sourceSession.theme || sourceSession.title || event.title || '',
    teamId:primaryTeamId,
    teamIds,
    deletedAtIso,
    deletedAt:firebaseFns.serverTimestamp(),
    deletedBy:currentUser.uid,
    deletedByEmail:currentUser.email || '',
    source:'Présences'
  }));
  await batch.commit();
  invalidateAppDataCaches('presences');
  invalidateAppDataCaches('playerProfiles');
  invalidateAppDataCaches('teamProfiles');
  return {sessionId, deleted:refs.size, deletionLogId};
}
function getModuleCatalog(){
  return moduleRegistry().map(module => ({id:module.id,name:module.name,icon:module.icon,section:module.section,active:module.active !== false,collection:module.collection,relatedCollections:module.relatedCollections || [],screen:module.screen,permissions:module.permissions,settings:module.settings,visible:hasModulePermission(module,'read') && module.active !== false}));
}
async function adminSaveModuleSettings(moduleId, updates={}){
  if(!guardAdminAction()) return getModuleCatalog();
  const module = getModule(moduleId);
  if(!module) throw new Error('Module introuvable.');
  const overrides = parseModuleOverrides();
  overrides[moduleId] = {...(overrides[moduleId] || {}), ...updates, settings:{...((overrides[moduleId] || {}).settings || {}), ...(updates.settings || {})}};
  storage.setJson('coachpulse:moduleSettings', overrides, {recover:true});
  if(db && currentUser){
    await firebaseFns.setDoc(firebaseFns.doc(db, 'settings', `module-${moduleId}`), {
      settingsId:`module-${moduleId}`,
      moduleId,
      ...overrides[moduleId],
      updatedAt:firebaseFns.serverTimestamp(),
      updatedAtIso:new Date().toISOString(),
      updatedBy:currentUser.uid,
      updatedByEmail:currentUser.email || ''
    }, {merge:true});
  }
  renderModuleShell();
  updateRoleUi();
  return getModuleCatalog();
}
var seasonFromDate = typeof seasonFromDate === 'function' ? seasonFromDate : (() => '');
var currentSeason = typeof currentSeason === 'function' ? currentSeason : (() => '');
var listPlayers = typeof listPlayers === 'function' ? listPlayers : adminListPlayers;
var getPlayer = typeof getPlayer === 'function' ? getPlayer : (async playerId => (await adminListPlayers()).find(p => (p.playerId || p.id) === playerId) || null);
var adminBuildDuplicateMergePlan = typeof adminBuildDuplicateMergePlan === 'function' ? adminBuildDuplicateMergePlan : (async () => []);
var adminMergeDuplicatePlan = typeof adminMergeDuplicatePlan === 'function' ? adminMergeDuplicatePlan : (async () => ({merged:0, skipped:0}));
var adminAnalyzeCleanPlayersReference = typeof adminAnalyzeCleanPlayersReference === 'function' ? adminAnalyzeCleanPlayersReference : (async () => ({items:[], count:0}));
var adminApplyCleanPlayersReference = typeof adminApplyCleanPlayersReference === 'function' ? adminApplyCleanPlayersReference : (async () => ({updated:0}));
window.CoachPulseCentralData = {collections:FIRESTORE_COLLECTIONS, modules:getModuleCatalog, moduleRegistry:getModuleCatalog, seasonFromDate, currentSeason, normalizePlayer, matchSyncCapabilities, matchSaveToFirestore, matchSavePostMatchTransactional, matchListFromFirestore, playerForSeason, playerSeasonSnapshot, categorySnapshotForSeason, listPlayers, listTeams, getPlayer, mergeTechnicalPlayerFootHints, playerMeasurementsCapabilities, playerMeasurementsList, playerMeasurementsAdd, playerMeasurementsUpdate, playerMeasurementsDelete, medicalCapabilities, medicalListPlayers, medicalListData, medicalSaveInjury, medicalAddUpdate, medicalDeleteInjuries, medicalExport, athleticCapabilities, athleticListData, athleticSaveTest, athleticDeleteTest, athleticExport, technicalCapabilities, technicalListData, technicalSaveTest, technicalDeleteTest, presenceListEvents, presenceListEventsByMonth, presenceLoadEventAttendance, presenceSaveEvent, presenceDeleteEvent, presenceLoadSettings, presenceSaveSettings, presenceSubscribeEvents, presenceSubscribeEventsByMonth, presenceSubscribeSettings, playerProfileLoadData, teamProfileLoadData, collectCentralFirestoreDocs, migrateLocalDataToCentralFirestore, pullCentralPlayersToLocal, exportCentralFirestore, importPlayerRowsToFirestore, parseImportFile, buildImportPlan, analyzeImportAgainstFirestore, simulateDataHubSync, syncDataHubItems, readSyncLogs, adminListPlayers, adminBuildDuplicateMergePlan, adminMergeDuplicatePlan, adminRepairPlayerIdsByIdentity, adminRepairTeamIds, adminAnalyzeCleanPlayersReference, adminApplyCleanPlayersReference, adminCreatePlayer, adminUpdatePlayer, adminArchivePlayer, adminDeletePlayer, adminReadChangeLogs, adminExportPlayers, adminListTeamsAndSettings, adminSaveTeam, adminArchiveTeam, adminSaveDatabaseOptions, adminMergePlayers};
Object.assign(window.CoachPulseCentralData, {matchPrepareHistoricalEventsRevision, technicalDataStatus, accessContext, getAuthorizedTeamIds, canViewModule, canEditModule, canDeleteData, canAccessTeam:canAccessTeamId, canAccessPlayer:canAccessPlayerRecord, canAccessAllPlayersForModule, canAccessPlayerForModule, canAccessRecord, filterAuthorizedTeams, filterAuthorizedPlayers, filterAuthorizedPlayersForModule, filterAuthorizedRecords, filterAuthorizedRecordsForModule, loadLegacyArchiveForExport});
function instrumentCentralDataBoundaries(){
  const operations = {
    listPlayers:['players:load','sync','players'], listTeams:['teams:load','sync','teams'], getPlayer:['player:load','loading','player-profile'],
    playerProfileLoadData:['player-profile:load','loading','player-profile'], teamProfileLoadData:['team-profile:load','loading','team-profile'],
    matchSaveToFirestore:['matches:save','sync','stats'], matchSavePostMatchTransactional:['matches:post-match-save','sync','stats'], matchListFromFirestore:['matches:load','sync','stats'],
    playerMeasurementsList:['measurements:load','sync','player-profile'], playerMeasurementsAdd:['measurements:save','sync','player-profile'], playerMeasurementsUpdate:['measurements:save','sync','player-profile'], playerMeasurementsDelete:['measurements:delete','sync','player-profile'],
    medicalListPlayers:['medical:players','sync','medical'], medicalListData:['medical:load','sync','medical'], medicalSaveInjury:['medical:save','sync','medical'], medicalAddUpdate:['medical:save','sync','medical'], medicalDeleteInjuries:['medical:delete','sync','medical'],
    athleticListData:['athletic-tests:load','sync','tests-athletiques'], athleticSaveTest:['athletic-tests:save','sync','tests-athletiques'], athleticDeleteTest:['athletic-tests:delete','sync','tests-athletiques'],
    technicalListData:['technical-tests:load','sync','tests'], technicalSaveTest:['technical-tests:save','sync','tests'], technicalDeleteTest:['technical-tests:delete','sync','tests'],
    presenceListEvents:['attendance:load','sync','presences'], presenceSaveEvent:['attendance:save','sync','presences'], presenceDeleteEvent:['attendance:delete','sync','presences'],
    presenceLoadSettings:['attendance-settings:load','sync','presences'], presenceSaveSettings:['attendance-settings:save','sync','presences'],
    adminListPlayers:['admin-players:load','sync','admin'], adminListTeamsAndSettings:['admin-teams:load','sync','admin'], adminReadChangeLogs:['admin-logs:load','sync','admin']
  };
  Object.entries(operations).forEach(([name, [label, kind, module]]) => {
    const original = window.CoachPulseCentralData[name];
    if(typeof original !== 'function') return;
    window.CoachPulseCentralData[name] = function(){
      const receiver = this;
      const args = arguments;
      const firstArg = args[0] && typeof args[0] === 'object' ? args[0] : {};
      return trackLoadingTask(label, {kind, diagnostic:{function:name, module, scope:firstArg.teamId ? 'team' : 'authorized', teamId:firstArg.teamId || ''}}, () => original.apply(receiver, args));
    };
  });
}
instrumentCentralDataBoundaries();
function assertSyncCloudAttemptCurrent(syncAttempt, syncUid, syncScope){
  const currentUid = currentUser?.uid || null;
  const currentScope = technicalAccessScopeKey();
  if(syncStateService.isCurrent(syncAttempt) && currentUid === syncUid && currentScope === syncScope) return;
  const error = new Error('Le compte ou le périmètre utilisateur a changé pendant la synchronisation.');
  error.name = 'SyncCloudAttemptChangedError';
  throw error;
}
async function syncCloud(manual=false){
  if(applyingCloud) return;
  const syncUid = currentUser?.uid || null;
  const syncOperationId = `legacy-cloud:${syncUid || 'anonymous'}`;
  snapshotLocalData({fromCloud:true});
  if(!navigator.onLine){
    storage.markPendingSync();
    syncStateService.declareLocal(syncOperationId, {kind:'draft', module:'legacy-cloud-sync'});
    return updateSyncState('Hors ligne · local en attente');
  }
  if(!db || !currentUser) return updateSyncState('Connexion staff requise');
  const syncUser = currentUser;
  const syncScope = technicalAccessScopeKey();
  const cloudSyncDiagnostic = {function:'syncCloud', module:'cloud', scope:'user', collection:'coachpulse_common_base', operation:'write'};
  const loadingOperation = safeLoadingCall('start', ['cloud:sync', {kind:'sync', diagnostic:cloudSyncDiagnostic}]);
  let syncAttempt = null;
  try{
    syncAttempt = syncStateService.markSyncing(syncOperationId, {module:'legacy-cloud-sync'}).operationToken;
    updateSyncState('🔄 Synchronisation...');
    const ref = getCloudRef();
    const payload = buildPayload();
    if(typeof firebaseFns.getDocFromServer !== 'function') throw new Error('Lecture serveur Firestore indisponible.');
    const existingSnap = await firebaseFns.getDocFromServer(ref);
    if(!syncStateService.isCurrent(syncAttempt)){ try{ loadingOperation?.end?.(); }catch(_error){} return; }
    const existingItems = existingSnap.exists() ? existingSnap.data()?.items : {};
    const legacyReconciliation = await reconcileLegacyCommonBaseItems(existingItems, {uid:syncUser.uid, scope:syncScope, token:syncAttempt});
    if(!syncStateService.isCurrent(syncAttempt)){ try{ loadingOperation?.end?.(); }catch(_error){} return; }
    let itemsHash = '';
    await firebaseFns.runTransaction(db, async transaction => {
      assertSyncCloudAttemptCurrent(syncAttempt, syncUser.uid, syncScope);
      const latestSnap = await transaction.get(ref);
      assertSyncCloudAttemptCurrent(syncAttempt, syncUser.uid, syncScope);
      const latestItems = latestSnap.exists() ? latestSnap.data()?.items || {} : {};
      const technicalReconciliation = legacyReconciliation.decisions.coachStatsV13Rows || {};
      if(legacyReconciliation.removableLegacyKeys.has('coachStatsV13Rows') && !technicalLegacyValueUnchanged(latestItems, technicalReconciliation)){
        const error = new Error('La base commune a changé pendant la réconciliation. Une nouvelle vérification est requise.');
        error.name = 'TechnicalTestsReconciliationError';
        throw error;
      }
      const presenceReconciliation = legacyReconciliation.decisions.presenceSeanceV3_6_Excel || {};
      if(legacyReconciliation.removableLegacyKeys.has('presenceSeanceV3_6_Excel') && !presenceLegacyValueUnchanged(latestItems, presenceReconciliation)){
        const error = new Error('La base commune Présences a changé pendant la réconciliation. Une nouvelle vérification est requise.');
        error.name = 'PresenceReconciliationError';
        throw error;
      }
      if(legacyReconciliation.removableLegacyKeys.has('presenceSeanceV3_6_Excel')){
        await assertPresenceReconciliationCurrent(transaction, presenceReconciliation);
        assertSyncCloudAttemptCurrent(syncAttempt, syncUser.uid, syncScope);
        await assertPresenceLocalReconciliationCurrent(presenceReconciliation.localProof);
        assertSyncCloudAttemptCurrent(syncAttempt, syncUser.uid, syncScope);
      }
      const mergedPayload = {...payload, items:mergedCommonBaseItems(latestItems, payload.items, {removableLegacyKeys:legacyReconciliation.removableLegacyKeys})};
      const archiveResult = await archiveLegacyItemsForBudget(transaction, latestSnap, mergedPayload, syncUser, legacyReconciliation.removableLegacyKeys);
      assertSyncCloudAttemptCurrent(syncAttempt, syncUser.uid, syncScope);
      const safePayload = firestorePayloadService.prepare(archiveResult.payload, {rootPath:'$', maxBytes:COMMON_BASE_MAX_BYTES});
      itemsHash = hashItems(safePayload.items);
      const cloudDocument = {
        ...safePayload,
        updatedAt:firebaseFns.serverTimestamp(),
        updatedAtIso:new Date().toISOString(),
        updatedBy:syncUser.uid,
        updatedByEmail:syncUser.email,
        updatedByClient:CLIENT_ID,
        itemsHash,
        legacyArchives:archiveResult.archiveRefs
      };
      assertSyncCloudAttemptCurrent(syncAttempt, syncUser.uid, syncScope);
      if(latestSnap.exists()) transaction.update(ref, cloudDocument);
      else transaction.set(ref, cloudDocument);
    });
    if(!syncStateService.isCurrent(syncAttempt)){ try{ loadingOperation?.end?.(); }catch(_error){} return; }
    await firebaseFns.waitForPendingWrites(db);
    assertSyncCloudAttemptCurrent(syncAttempt, syncUser.uid, syncScope);
    legacyManagedCloudItemsCleaned = true;
    lastCloudItemsHash = itemsHash;
    storage.set('coachpulse:lastCloudSync', new Date().toISOString(), {recover:true});
    storage.clearPendingSync();
    updateCloudKpis();
    updateSyncState('Cloud synchronisé');
    syncStateService.confirm(syncOperationId, {module:'legacy-cloud-sync', token:syncAttempt});
    try{ loadingOperation?.end?.(); }catch(_error){}
    if(manual) notifySuccess('Synchronisation cloud OK.');
  }catch(e){
    const failure = syncStateService.fail(syncOperationId, e, {module:'legacy-cloud-sync', token:syncAttempt});
    if(failure.accepted === false){ try{ loadingOperation?.end?.(); }catch(_error){} return; }
    if(e?.name === 'FirestorePayloadError' && debugPerfEnabled()){
      console.error('[CoachPulse sync] Payload Firestore refusé avant écriture', {
        collection:'coachpulse_common_base', documentId:currentUser?.uid || '', operation:'setDoc', property:'items',
        path:e.path || '$.items', valueType:e.valueType || 'unknown', reason:e.reason || e.message
      });
    }
    try{ loadingOperation?.fail?.(e, loadingFailureContext('cloud:sync', {diagnostic:cloudSyncDiagnostic}, e)); }catch(_error){}
    storage.markPendingSync();
    updateSyncState('Erreur cloud · local OK');
    if(manual) notifyError('Sync cloud impossible : '+cleanError(e));
  }
}
async function pullCloud(){
  if(!db || !currentUser) return;
  const snap = await firebaseFns.getDoc(getCloudRef());
  if(snap.exists()){
    applyingCloud = true;
    try{
      Object.entries(snap.data().items||{}).forEach(([k,v]) => { if(k !== 'coachpulse:clientId' && !CLOUD_SYNC_LOCAL_ONLY_KEYS.has(k) && !FIRESTORE_MANAGED_LOCAL_KEYS.has(k)) storage.set(k, v, {recover:true}); });
      lastCloudItemsHash = hashItems(snap.data().items || {});
      storage.clearPendingSync();
      storage.set('coachpulse:lastCloudSync', new Date().toISOString(), {recover:true});
      snapshotLocalData({fromCloud:true}); updateCloudKpis(); updateSyncState('Cloud récupéré'); notifyFramesCloudUpdated();
    }finally{ applyingCloud = false; }
  }
}
function updateSyncState(forced){
  updateCloudKpis();
  let txt = forced || 'Connexion staff requise'; let state='warn';
  const pending = storage.isPendingSync();
  if(db && currentUser && navigator.onLine){
    const last = storage.get('coachpulse:lastCloudSync', '');
    if(pending){ txt = 'Sync en attente · local OK'; state='pending'; }
    else { txt = last ? 'Cloud OK '+new Date(last).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'}) : 'Cloud prêt'; state='ok'; }
  } else if(!navigator.onLine) txt='Hors ligne · local actif';
  if(syncText) syncText.textContent = txt;
  if(syncDot) syncDot.className = 'sync-dot '+state;
}
function updateCloudKpis(){
  const localEl = $('#localCount'), pendingEl=$('#pendingCount'), lastEl=$('#lastCloudSyncLabel');
  if(!localEl) return;
  localEl.textContent = Object.keys(collectLocalStorage()).length;
  pendingEl.textContent = storage.isPendingSync() ? '1' : '0';
  const last = storage.get('coachpulse:lastCloudSync', '');
  lastEl.textContent = last ? new Date(last).toLocaleString('fr-FR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}) : 'Jamais';
  if($('#pwaDiagnosticPanel')) updatePwaDiagnostics();
}
function ensurePwaDiagnosticsPanel(){
  if(!cloudPanel || $('#pwaDiagnosticPanel')) return;
  cloudPanel.insertAdjacentHTML('beforeend', `
    <section id="pwaDiagnosticPanel" class="pwa-diagnostics" aria-label="Diagnostic PWA tablette">
      <div class="pwa-diagnostics-head">
        <div>
          <span>Diagnostic tablette</span>
          <h3>PWA & stockage</h3>
        </div>
        <div class="pwa-diagnostics-actions">
          <button id="refreshPwaDiagnostics" type="button">Actualiser</button>
          <button id="forceAppRefresh" type="button">Mettre à jour l’app</button>
        </div>
      </div>
      <div class="pwa-diagnostic-grid">
        <div><span>Version cache</span><b id="pwaCacheVersion">Analyse...</b></div>
        <div><span>localStorage</span><b id="pwaLocalStorageStatus">Analyse...</b></div>
        <div><span>IndexedDB</span><b id="pwaIndexedDbStatus">Analyse...</b></div>
        <div><span>Sync en attente</span><b id="pwaPendingSyncStatus">Analyse...</b></div>
        <div><span>Dernière sync cloud</span><b id="pwaLastCloudSyncStatus">Analyse...</b></div>
        <div><span>Service worker</span><b id="pwaServiceWorkerStatus">Analyse...</b></div>
      </div>
    </section>
  `);
  ensurePwaDiagnosticStyles();
  $('#refreshPwaDiagnostics')?.addEventListener('click', updatePwaDiagnostics);
  $('#forceAppRefresh')?.addEventListener('click', () => refreshInstalledApp());
}
function ensurePwaDiagnosticStyles(){
  if($('#pwaDiagnosticStyles')) return;
  const style = document.createElement('style');
  style.id = 'pwaDiagnosticStyles';
  style.textContent = `
    .pwa-diagnostics{max-width:1120px;margin-top:18px;border:1px solid var(--line);border-radius:22px;background:#fff;box-shadow:0 12px 28px rgba(6,23,13,.08);padding:16px}
    .pwa-diagnostics-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}
    .pwa-diagnostics-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .pwa-diagnostics-head span{display:block;color:var(--muted);font-size:11px;font-weight:1000;text-transform:uppercase;letter-spacing:.08em}
    .pwa-diagnostics-head h3{margin:2px 0 0;color:#06351f;font-size:24px}
    .pwa-diagnostics-head button{background:#f8fafc;border:1px solid var(--line);color:#06351f;padding:9px 11px}
    .pwa-diagnostics-head #forceAppRefresh{background:linear-gradient(135deg,var(--green),#006936);border-color:#006936;color:#fff}
    .pwa-diagnostic-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
    .pwa-diagnostic-grid div{border:1px solid var(--line);border-radius:16px;background:#f8fafc;padding:10px;min-width:0}
    .pwa-diagnostic-grid span{display:block;color:var(--muted);font-size:11px;font-weight:1000;text-transform:uppercase;letter-spacing:.05em}
    .pwa-diagnostic-grid b{display:block;margin-top:5px;color:#06351f;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .pwa-diagnostic-grid b.ok{color:#047857}.pwa-diagnostic-grid b.warn{color:#b45309}.pwa-diagnostic-grid b.bad{color:#991b1b}
    @media(max-width:900px){.pwa-diagnostic-grid{grid-template-columns:1fr}.pwa-diagnostics-head{align-items:flex-start;flex-direction:column}}
  `;
  document.head.appendChild(style);
}
function formatDiagnosticDate(value){
  if(!value) return 'Jamais';
  const date = new Date(value);
  if(Number.isNaN(date.getTime())) return 'Date invalide';
  return date.toLocaleString('fr-FR',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});
}
function setDiagnosticValue(id, value, state='ok'){
  const el = $(id);
  if(!el) return;
  el.textContent = value;
  el.className = state;
}
function detectLocalStorageStatus(){
  try{
    const key = 'coachpulse:pwa-diagnostic-test';
    localStorage.setItem(key, '1');
    localStorage.removeItem(key);
    return {label:'Disponible', state:'ok'};
  }catch(e){
    return {label:'Indisponible', state:'bad'};
  }
}
function detectIndexedDbStatus(){
  return new Promise(resolve => {
    if(!('indexedDB' in window)) return resolve({label:'Indisponible', state:'bad'});
    const name = 'coachpulse-pwa-diagnostic';
    let request;
    try{ request = indexedDB.open(name, 1); }
    catch(e){ resolve({label:'Bloqué', state:'bad'}); return; }
    request.onerror = () => resolve({label:'Bloqué', state:'bad'});
    request.onsuccess = () => {
      request.result.close();
      resolve({label:'Disponible', state:'ok'});
    };
    request.onupgradeneeded = () => request.result.createObjectStore('check');
  });
}
async function getPwaCacheLabel(){
  if(!('caches' in window)) return {label:'Cache indisponible', state:'bad'};
  try{
    const keys = await caches.keys();
    const appCaches = keys.filter(key => key.startsWith(APP_SHELL_CACHE_PREFIX)).sort();
    if(!appCaches.length) return {label:'Aucun cache CoachPulse', state:'warn'};
    return {label:appCaches[appCaches.length - 1], state:'ok'};
  }catch(e){
    return {label:'Lecture impossible', state:'bad'};
  }
}
function getServiceWorkerDiagnostic(){
  if(!('serviceWorker' in navigator)) return {label:'Indisponible', state:'bad'};
  if(navigator.serviceWorker.controller) return {label:'Actif', state:'ok'};
  return {label:'Installé au prochain chargement', state:'warn'};
}
async function updatePwaDiagnostics(){
  if(!$('#pwaDiagnosticPanel')) return;
  const localStatus = detectLocalStorageStatus();
  const indexedDbStatus = await detectIndexedDbStatus();
  const cacheStatus = await getPwaCacheLabel();
  const swStatus = getServiceWorkerDiagnostic();
  setDiagnosticValue('#pwaCacheVersion', cacheStatus.label, cacheStatus.state);
  setDiagnosticValue('#pwaLocalStorageStatus', localStatus.label, localStatus.state);
  setDiagnosticValue('#pwaIndexedDbStatus', indexedDbStatus.label, indexedDbStatus.state);
  setDiagnosticValue('#pwaPendingSyncStatus', storage.isPendingSync() ? 'Oui' : 'Non', storage.isPendingSync() ? 'warn' : 'ok');
  setDiagnosticValue('#pwaLastCloudSyncStatus', formatDiagnosticDate(storage.get('coachpulse:lastCloudSync', '')), 'ok');
  setDiagnosticValue('#pwaServiceWorkerStatus', swStatus.label, swStatus.state);
}
async function logout(){
  try{ if(auth) await firebaseFns.signOut(auth); }catch(e){ notifyError('Déconnexion impossible : '+cleanError(e)); }
  await clearFirebaseAuthBrowserCache('logout');
  stopRealtimeSync();
  stopStaffProfileSubscription();
  currentUser = null; currentProfile = null;
  notifyFramesAccessUpdated();
  clearSensitiveLocalData();
  storage.clearPendingSync();
  setLocked(true);
  updateSyncState('Compte déconnecté');
}

async function createMember(){
  const msg = $('#adminMsg'); msg.textContent=''; msg.classList.remove('bad');
  if(!isSuperAdmin()){ msg.textContent='Accès non autorisé : gestion utilisateurs réservée aux éditeurs autorisés.'; msg.classList.add('bad'); return; }
  const name = $('#newStaffName').value.trim();
  const email = $('#newStaffEmail').value.trim().toLowerCase();
  const password = $('#newStaffPassword').value;
  const service = permissionsService();
  const role = service?.normalizeRole ? service.normalizeRole($('#newStaffRole').value) : $('#newStaffRole').value;
  const roleLabel = service?.roleLabel ? service.roleLabel(role) : role;
  const permissionLevel = service?.normalizePermission ? service.normalizePermission($('#newStaffPermission')?.value || 'LECTEUR') : ($('#newStaffPermission')?.value || 'LECTEUR');
  const permissionLabel = service?.permissionLabel ? service.permissionLabel(permissionLevel) : permissionLevel;
  const scope = $('#newStaffScope').value.trim();
  const teamIds = readCsvField('newStaffTeams');
  const allowedModules = readCsvField('newStaffModules');
  const moduleScopes = readModuleScopesField('newStaffModuleScopes');
  const status = $('#newStaffStatus')?.value || 'ACTIVE';
  if(!email || !password || password.length < 6){ msg.textContent='Email et mot de passe de 6 caractères minimum obligatoires.'; msg.classList.add('bad'); return; }

  let secondary = null;
  try{
    await loadFirebaseFns();
    const secondaryName = 'coachpulse-secondary-' + Date.now();
    secondary = firebaseFns.initializeApp(FIREBASE_CONFIG, secondaryName);
    const secondaryAuth = firebaseFns.getAuth(secondary);

    const cred = await firebaseFns.createUserWithEmailAndPassword(secondaryAuth, email, password);
    await firebaseFns.updateProfile(cred.user, {displayName:name || email});

    await firebaseFns.setDoc(firebaseFns.doc(db, 'staff_members', cred.user.uid), {
      uid:cred.user.uid, name:name || email, email, role, roleLabel, permissionLevel, permissionLabel, scope:scope || teamIds.join(', ') || 'CoachPulse', authorizedTeamIds:teamIds, teamIds, allowedTeamIds:teamIds, allowedModules, modulePermissions:modulePermissionsFromSelection(allowedModules, permissionLevel), moduleScopes, status,
      userType:'staff',
      createdBy:currentUser.uid, createdByEmail:currentUser.email, createdAt:firebaseFns.serverTimestamp(), updatedAt:firebaseFns.serverTimestamp()
    }, {merge:true});

    await firebaseFns.signOut(secondaryAuth).catch(()=>{});
    msg.textContent = 'Compte créé : '+email;
    resetMemberForm(false);
    await loadMembers();
  }catch(e){
    const raw = String(e?.code || e?.message || e || '');
    let friendly = cleanError(e);
    if(raw.includes('auth/email-already-in-use')) friendly = 'Cet email existe déjà dans Firebase Authentication. Va dans Console Firebase > Authentication pour vérifier le compte, puis crée/actualise le profil staff si besoin.';
    if(raw.includes('auth/operation-not-allowed')) friendly = 'La connexion Email/Mot de passe n’est pas activée dans Firebase Authentication.';
    if(raw.includes('permission-denied') || raw.includes('Missing or insufficient permissions')) friendly = 'Compte Auth créé, mais Firestore refuse le profil staff. Vérifie les règles Firestore staff_members.';
    msg.textContent = 'Création impossible : '+friendly;
    msg.classList.add('bad');
  }finally{
    if(secondary){
      try{ await firebaseFns.deleteApp(secondary); }catch(_e){}
    }
  }
}
function resetMemberForm(clearMsg=true){
  ['newStaffName','newStaffEmail','newStaffPassword','newStaffScope','newStaffTeams','newStaffModules','newStaffModuleScopes'].forEach(id => { const el=$('#'+id); if(el) el.value=''; });
  $('#newStaffRole').value='ENTRAINEUR';
  if($('#newStaffPermission')) $('#newStaffPermission').value='LECTEUR';
  if($('#newStaffStatus')) $('#newStaffStatus').value='ACTIVE';
  refreshAdminAccessPickers();
  if(clearMsg){ $('#adminMsg').textContent=''; $('#adminMsg').classList.remove('bad'); }
}
function roleOptions(selected='ENTRAINEUR'){
  const service = permissionsService();
  const labels = service?.ROLE_LABELS || {RESPONSABLE_POLE:'Responsable de pôle',ENTRAINEUR:'Entraîneur',ENTRAINEUR_ADJOINT:'Entraîneur adjoint',PREPARATEUR_PHYSIQUE:'Préparateur physique',KINE:'Kiné',MEDECIN:'Médecin',DIRIGEANT:'Dirigeant'};
  const current = service?.normalizeRole ? service.normalizeRole(selected) : selected;
  return Object.entries(labels).map(([role,label]) => `<option value="${role}" ${role===current?'selected':''}>${escapeHtml(label)}</option>`).join('');
}
function permissionOptions(selected='LECTEUR'){
  const service = permissionsService();
  const labels = service?.PERMISSION_LABELS || {LECTEUR:'Lecteur',SAISIE:'Saisie',EDITEUR:'Éditeur',ADMIN:'Admin'};
  const current = service?.normalizePermission ? service.normalizePermission(selected) : selected;
  return Object.entries(labels).map(([permission,label]) => `<option value="${permission}" ${permission===current?'selected':''}>${escapeHtml(label)}</option>`).join('');
}
function readCsvField(id){
  return parseAccessList($('#'+id)?.value || '');
}
function parseAccessList(value){
  return [...new Set(String(value || '').split(/[,;\n]+/).map(v => v.trim()).filter(Boolean))];
}
function modulePermissionsFromSelection(allowedModules=[], permissionLevel='LECTEUR'){
  const level = String(permissionLevel || '').toUpperCase();
  const value = ['ADMIN','EDITEUR','SAISIE'].includes(level) ? 'edit' : 'read';
  return Object.fromEntries((allowedModules || []).map(moduleId => [moduleId, value]));
}
function moduleScopesFromSelection(allPlayersModules=[]){
  return Object.fromEntries(parseAccessList(allPlayersModules).map(moduleId => [moduleId, {allPlayers:true}]));
}
function readModuleScopesField(id){
  return moduleScopesFromSelection($('#'+id)?.value || '');
}
function moduleScopeSelection(moduleScopes={}){
  return Object.entries(moduleScopes || {})
    .filter(([,scope]) => permissionsService()?.scopeAllowsAllPlayers ? permissionsService().scopeAllowsAllPlayers(scope) : Boolean(scope?.allPlayers))
    .map(([moduleId]) => moduleId);
}
function accessChoiceKey(value){
  return String(value || '').trim().toLowerCase();
}
function uniqueAccessChoices(items=[]){
  const seen = new Set();
  return items.map(item => {
    const value = String(item?.value || '').trim();
    const label = String(item?.label || value).trim();
    const hint = String(item?.hint || '').trim();
    return value ? {value, label, hint} : null;
  }).filter(Boolean).filter(item => {
    const key = accessChoiceKey(item.value);
    if(seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function moduleAccessChoices(){
  return uniqueAccessChoices(moduleRegistry()
    .filter(module => module.id !== 'home')
    .map(module => ({
      value:module.id,
      label:module.name,
      hint:module.section === 'admin' ? 'Admin' : (module.section === 'future' ? 'À venir' : 'Staff')
    })));
}
async function loadAdminAccessChoices(force=false){
  if(adminAccessChoiceCache && !force) return adminAccessChoiceCache;
  const moduleChoices = moduleAccessChoices();
  const officialRows = teamsService()?.officialTeamRows?.() || DEFAULT_DB_OPTIONS.teams.map(name => ({
    teamId:teamsService()?.canonicalTeamId?.(name) || stableFirestoreId('team', name),
    name,
    category:''
  }));
  const officialIds = new Set(officialRows.map(team => team.teamId || team.id).filter(Boolean));
  const baseTeamChoices = officialRows.map(team => ({
    value:team.teamId || team.id,
    label:team.name || team.teamName || team.teamId || team.id,
    hint:[team.category, Array.isArray(team.subCategories) ? team.subCategories.join(', ') : ''].filter(Boolean).join(' · ') || 'Équipe officielle'
  }));
  let teamChoices = [...baseTeamChoices];
  try{
    const data = await adminListTeamsAndSettings();
    teamChoices = [
      ...(data?.teams || []).map(team => {
        const value = team.teamId || team.id || team.name || team.category || '';
        const label = team.name || team.teamName || value;
        const hint = team.category || team.level || 'Équipe';
        return {value, label, hint};
      }).filter(choice => officialIds.has(choice.value)),
      ...baseTeamChoices
    ];
  }catch(_e){}
  adminAccessChoiceCache = {
    teams:uniqueAccessChoices(teamChoices).sort((a,b) => a.label.localeCompare(b.label, 'fr', {numeric:true})),
    modules:moduleChoices
  };
  return adminAccessChoiceCache;
}
function renderAccessPicker(kind, selected=[], choices=[], inputAttrs=''){
  const selectedKeys = new Set(parseAccessList(selected).map(accessChoiceKey));
  const knownKeys = new Set(choices.map(choice => accessChoiceKey(choice.value)));
  const extraChoices = parseAccessList(selected)
    .filter(value => kind !== 'teams' && value && !knownKeys.has(accessChoiceKey(value)))
    .map(value => ({value, label:value, hint:'Personnalisé'}));
  const allChoices = uniqueAccessChoices([...choices, ...extraChoices]);
  const selectedValues = allChoices.filter(choice => selectedKeys.has(accessChoiceKey(choice.value))).map(choice => choice.value);
  const selectedLabels = allChoices.filter(choice => selectedKeys.has(accessChoiceKey(choice.value))).map(choice => choice.label);
  const list = allChoices.length ? allChoices.map(choice => {
    const checked = selectedKeys.has(accessChoiceKey(choice.value)) ? 'checked' : '';
    const title = choice.hint ? `${choice.label} · ${choice.hint}` : choice.label;
    return `<label class="access-choice" title="${escapeHtml(title)}"><input type="checkbox" data-access-choice="${escapeHtml(kind)}" value="${escapeHtml(choice.value)}" ${checked}><span>${escapeHtml(choice.label)}</span>${choice.hint ? `<small>${escapeHtml(choice.hint)}</small>` : ''}</label>`;
  }).join('') : '<div class="admin-note">Aucun choix disponible.</div>';
  const summary = selectedValues.length ? `${selectedValues.length} sélectionné(s)` : 'Aucun accès spécifique';
  const selectedLabel = selectedLabels.length ? selectedLabels.slice(0, 2).join(', ') + (selectedLabels.length > 2 ? ` +${selectedLabels.length - 2}` : '') : 'Choisir';
  return `<details class="access-picker" data-access-kind="${escapeHtml(kind)}"><summary><span class="access-summary">${escapeHtml(summary)}</span><b>${escapeHtml(selectedLabel)}</b></summary><input type="hidden" ${inputAttrs} value="${escapeHtml(selectedValues.join(', '))}"><div class="access-choice-list">${list}</div></details>`;
}
function syncAccessPicker(picker){
  if(!picker) return;
  const selected = [...picker.querySelectorAll('[data-access-choice]:checked')].map(input => input.value);
  const hidden = picker.querySelector('input[type="hidden"]');
  if(hidden) hidden.value = selected.join(', ');
  const summary = picker.querySelector('.access-summary');
  if(summary) summary.textContent = selected.length ? `${selected.length} sélectionné(s)` : 'Aucun accès spécifique';
  const label = picker.querySelector('summary b');
  if(label) label.textContent = selected.length ? selected.slice(0, 2).join(', ') + (selected.length > 2 ? ` +${selected.length - 2}` : '') : 'Choisir';
}
function ensureAccessPickerStyles(){
  if(document.getElementById('accessPickerStyles')) return;
  const style = document.createElement('style');
  style.id = 'accessPickerStyles';
  style.textContent = `.access-picker{position:relative;border:1px solid var(--line);border-radius:12px;background:#fff}.access-picker summary{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:42px;padding:8px 10px;cursor:pointer;list-style:none}.access-picker summary::-webkit-details-marker{display:none}.access-picker summary:after{content:'⌄';color:var(--muted);font-weight:1000}.access-picker[open] summary:after{content:'⌃'}.access-picker summary b{font-size:12px;color:#06351f;max-width:52%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.access-choice-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px;max-height:210px;overflow:auto;padding:8px;border-top:1px solid var(--line);background:#fff;box-shadow:0 14px 30px rgba(6,23,13,.10);border-radius:0 0 12px 12px}.access-choice{display:flex;align-items:center;gap:7px;border:1px solid var(--line);border-radius:10px;background:#f8fafc;padding:8px;cursor:pointer;min-width:0}.access-choice input{width:auto!important;margin:0}.access-choice span{font-weight:900;color:#06351f;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.access-choice small{margin-left:auto;color:var(--muted);font-size:10px;font-weight:900;text-transform:uppercase}.access-choice:has(input:checked){border-color:rgba(29,153,91,.55);background:#eef8f2}.access-summary{color:var(--muted);font-size:12px;font-weight:900;white-space:nowrap}.staff-table .access-picker{min-width:190px}.staff-table .access-choice-list{grid-template-columns:minmax(130px,1fr);max-height:170px}.staff-table .access-choice small{display:none}`;
  document.head.appendChild(style);
}
async function refreshAdminAccessPickers(){
  if(!isSuperAdmin()) return;
  const choices = await loadAdminAccessChoices();
  const teamsBox = $('#newStaffTeamsPicker');
  const modulesBox = $('#newStaffModulesPicker');
  const moduleScopesBox = $('#newStaffModuleScopesPicker');
  if(teamsBox) teamsBox.innerHTML = renderAccessPicker('teams', readCsvField('newStaffTeams'), choices.teams, 'id="newStaffTeams"');
  if(modulesBox) modulesBox.innerHTML = renderAccessPicker('modules', readCsvField('newStaffModules'), choices.modules, 'id="newStaffModules"');
  if(moduleScopesBox) moduleScopesBox.innerHTML = renderAccessPicker('module-scopes', readCsvField('newStaffModuleScopes'), choices.modules, 'id="newStaffModuleScopes"');
}
function ensureUserAdminFields(){
  ensureAccessPickerStyles();
  const roleSelect = $('#newStaffRole');
  if(roleSelect && !roleSelect.dataset.extendedRoles){
    const roleLabel = roleSelect.closest('.field')?.querySelector('label');
    if(roleLabel) roleLabel.textContent = 'Rôle métier';
    roleSelect.innerHTML = roleOptions('ENTRAINEUR');
    roleSelect.dataset.extendedRoles = '1';
    roleSelect.closest('.field')?.insertAdjacentHTML('afterend', `<div class="field"><label>Permission</label><select id="newStaffPermission">${permissionOptions('LECTEUR')}</select></div>`);
  }
  const scope = $('#newStaffScope');
  if(scope && !$('#newStaffTeams')){
    scope.closest('.field')?.insertAdjacentHTML('afterend', `<div class="form-grid"><div class="field"><label>Équipes autorisées</label><div id="newStaffTeamsPicker" class="admin-note">Chargement des équipes...</div></div><div class="field"><label>Modules autorisés</label><div id="newStaffModulesPicker" class="admin-note">Chargement des modules...</div></div></div><div class="field"><label>Portée spéciale par module</label><div id="newStaffModuleScopesPicker" class="admin-note">Chargement des portées...</div><small class="admin-note">Cocher un module ici donne accès à toutes les joueuses uniquement dans ce module.</small></div><div class="field"><label>Statut</label><select id="newStaffStatus"><option value="ACTIVE">Actif</option><option value="INACTIVE">Inactif</option><option value="ARCHIVED">Archivé</option></select></div>`);
  }
  const roleList = document.querySelector('.role-list');
  if(roleList && !roleList.dataset.extendedRoles){
    roleList.innerHTML = `<div><b>Rôle métier</b><span>Fonction dans le club : responsable de pôle, entraîneur, adjoint, préparateur, kiné, médecin ou dirigeant.</span></div><div><b>Équipes</b><span>Périmètre sportif accessible. Plusieurs équipes peuvent être sélectionnées.</span></div><div><b>Modules</b><span>Périmètre fonctionnel visible dans CoachPulse.</span></div><div><b>Portée spéciale</b><span>Permet d’ouvrir toutes les joueuses uniquement dans un module précis, sans droit admin global.</span></div><div><b>Lecteur</b><span>Consultation uniquement sur les modules autorisés.</span></div><div><b>Saisie</b><span>Consultation et ajout/modification courante sur les modules autorisés.</span></div><div><b>Éditeur</b><span>Droits avancés sur les modules autorisés, avec accès aux actions d’administration si le module est autorisé.</span></div><div><b>Admin</b><span>Tous les droits, toutes les équipes et tous les modules.</span></div>`;
    roleList.dataset.extendedRoles = '1';
  }
}
async function loadMembers(){
  if(!db || !isSuperAdmin()) return;
  ensureUserAdminFields();
  const choices = await loadAdminAccessChoices();
  const tbody = $('#membersTbody'); if(!tbody) return;
  tbody.innerHTML = '<tr><td colspan="6">Chargement...</td></tr>';
  try{
    const q = firebaseFns.query(firebaseFns.collection(db, 'staff_members'), firebaseFns.orderBy('createdAt','desc'));
    const snap = await firebaseFns.getDocs(q);
    if(snap.empty){ tbody.innerHTML = '<tr><td colspan="6">Aucun compte staff enregistré.</td></tr>'; return; }
    tbody.innerHTML = '';
    snap.forEach(docSnap => {
      const m = {uid:docSnap.id, ...docSnap.data()};
      const tr = document.createElement('tr');
      const teams = [...new Set([...(m.authorizedTeamIds || []), ...(m.teamIds || []), ...(m.allowedTeamIds || [])])].filter(Boolean);
      const modules = m.allowedModules || [];
      const moduleScopeModules = moduleScopeSelection(m.moduleScopes || {});
      const teamPicker = renderAccessPicker('teams', teams, choices.teams, `data-teams="${escapeHtml(m.uid)}"`);
      const modulePicker = renderAccessPicker('modules', modules, choices.modules, `data-modules="${escapeHtml(m.uid)}"`);
      const moduleScopePicker = renderAccessPicker('module-scopes', moduleScopeModules, choices.modules, `data-module-scopes="${escapeHtml(m.uid)}"`);
      tr.innerHTML = `<td><b>${escapeHtml(m.name||'-')}</b></td><td>${escapeHtml(m.email||'-')}</td><td><label class="admin-note">Rôle métier</label><select data-role="${m.uid}">${roleOptions(m.role)}</select><label class="admin-note" style="display:block;margin-top:8px">Permission</label><select data-permission="${m.uid}">${permissionOptions(m.permissionLevel || m.permission || m.role)}</select></td><td><label class="admin-note">Équipes</label>${teamPicker}<label class="admin-note" style="display:block;margin-top:8px">Modules</label>${modulePicker}<label class="admin-note" style="display:block;margin-top:8px">Toutes joueuses par module</label>${moduleScopePicker}</td><td><select data-status="${m.uid}"><option value="ACTIVE" ${String(m.status||'ACTIVE').toUpperCase()==='ACTIVE'?'selected':''}>Actif</option><option value="INACTIVE" ${String(m.status||'').toUpperCase()==='INACTIVE'?'selected':''}>Inactif</option><option value="ARCHIVED" ${String(m.status||'').toUpperCase()==='ARCHIVED'?'selected':''}>Archivé</option></select></td><td><div class="staff-actions"><button data-reset="${m.email||''}">Reset MDP</button><button data-save="${m.uid}">Sauver accès</button><button class="danger" data-archive="${m.uid}">${String(m.status||'ACTIVE').toUpperCase()==='ARCHIVED'?'Réactiver':'Archiver'}</button></div></td>`;
      tbody.appendChild(tr);
    });
  }catch(e){ tbody.innerHTML = `<tr><td colspan="6">Erreur : ${escapeHtml(cleanError(e))}</td></tr>`; }
}
function customPlayers(){
  return storage.getJson('coachpulse:customPlayers', []).filter(Boolean);
}
function setCustomPlayers(players){
  storage.setJson('coachpulse:customPlayers', players || [], {recover:true});
  storage.markPendingSync();
  renderCustomPlayers();
  snapshotLocalData();
  notifyFramesPlayersUpdated();
  if(db && currentUser) migrateLocalDataToCentralFirestore(false);
}
function slugify(v){
  return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'') || 'joueuse';
}
function readPlayerPhoto(){
  const file = $('#playerPhoto')?.files?.[0];
  if(!file) return Promise.resolve('');
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}
function openPlayerModal(){
  if(!requireAuth()) return setLocked(true);
  if(!guardAdminAction('La gestion manuelle des joueuses est réservée aux administrateurs.')) return;
  $('#playerModal')?.classList.add('open');
  renderCustomPlayers();
  updateManualPlayerDerivedCategory();
}
function closePlayerModal(){ $('#playerModal')?.classList.remove('open'); }
function resetPlayerForm(){
  ['playerFirstName','playerLastName','playerBirth','playerPoste','playerNumero','playerCategory','playerSubCategory','playerLeftClub'].forEach(id => { const el=$('#'+id); if(el) el.value=''; });
  if($('#playerTeam')) $('#playerTeam').value='U13 A';
  if($('#playerFoot')) $('#playerFoot').value='';
  if($('#playerNationalite')) $('#playerNationalite').value='';
  if($('#playerPhoto')) $('#playerPhoto').value='';
  if($('#playerMsg')) $('#playerMsg').textContent='';
  updateManualPlayerDerivedCategory();
}
function playerDisplayName(p){
  return `${String(p.prenom||'').trim()} ${String(p.nom||'').toUpperCase()}`.trim().toUpperCase();
}
function updateManualPlayerDerivedCategory(){
  const birth=$('#playerBirth')?.value.trim() || '';
  const team=$('#playerTeam')?.value || '';
  const snapshot=categorySnapshotForSeason({birth,dateNaissance:birth,team,equipe:team}, currentSeason());
  if($('#playerCategory')) $('#playerCategory').value=snapshot.categorie || '';
  if($('#playerSubCategory')) $('#playerSubCategory').value=snapshot.subCategory || snapshot.sousCategorie || '';
  updatePlayerPreview();
}
function updatePlayerPreview(){
  const first=$('#playerFirstName')?.value.trim() || '';
  const last=$('#playerLastName')?.value.trim() || '';
  const cat=$('#playerCategory')?.value || '';
  const sub=$('#playerSubCategory')?.value || '';
  const team=$('#playerTeam')?.value || '';
  const poste=$('#playerPoste')?.value.trim() || '';
  const numero=$('#playerNumero')?.value.trim() || '';
  const foot=$('#playerFoot')?.value || '';
  const nationalite=$('#playerNationalite')?.value.trim() || '';
  const leftClub=$('#playerLeftClub')?.value.trim() || '';
  const name=`${first} ${last.toUpperCase()}`.trim().toUpperCase() || 'Nouvelle joueuse';
  const initials=(first||last||'?').split(/\s+/).map(x=>x[0]).join('').slice(0,2).toUpperCase() || '?';
  const box=$('#playerPreview'); if(!box) return;
  box.innerHTML=`<div class="player-avatar-preview">${escapeHtml(initials)}</div><div><b>${escapeHtml(name)}</b><br><span>${escapeHtml([team,cat,sub,poste,numero?`N° ${numero}`:'',foot,nationalite,leftClub?`Dernier club : ${leftClub}`:''].filter(Boolean).join(' · ') || 'Complète le formulaire.')}</span></div>`;
}
async function saveManualPlayer(){
  if(!guardAdminAction('La gestion manuelle des joueuses est réservée aux administrateurs.')) return;
  const msg=$('#playerMsg'); if(msg){ msg.textContent=''; msg.classList.remove('bad'); }
  const prenom=$('#playerFirstName')?.value.trim() || '';
  const nom=$('#playerLastName')?.value.trim() || '';
  if(!prenom || !nom){
    if(msg){ msg.textContent='Prénom et nom obligatoires.'; msg.classList.add('bad'); }
    return;
  }
  const photo = await readPlayerPhoto();
  const categorie=$('#playerCategory')?.value || '';
  const subCategory=$('#playerSubCategory')?.value || categorie;
  const team=$('#playerTeam')?.value || '';
  const poste=$('#playerPoste')?.value.trim() || '';
  const numero=$('#playerNumero')?.value.trim() || '';
  const foot=$('#playerFoot')?.value || '';
  const nationalite=$('#playerNationalite')?.value.trim() || '';
  const leftClub=$('#playerLeftClub')?.value.trim() || '';
  const birth=$('#playerBirth')?.value.trim() || '';
  if(!birth){
    if(msg){ msg.textContent='Date de naissance obligatoire pour générer le playerId unique.'; msg.classList.add('bad'); }
    return;
  }
  const service=playersService();
  const baseId=stableFirestoreId('player', prenom, nom, birth);
  const players=customPlayers();
  const duplicate=players.find(p => slugify(playerDisplayName(p)) === slugify(`${prenom} ${nom}`) && String(p.birth || p.dateNaissance || '') === birth);
  if(duplicate){
    if(msg){ msg.textContent='Cette joueuse existe déjà dans la base manuelle.'; msg.classList.add('bad'); }
    return;
  }
  const rawPlayer={
    id:baseId, playerId:baseId,
    prenom:prenom.toUpperCase(), nom:nom.toUpperCase(), categorie, subCategory, team, poste, numero,
    foot, pied:foot, meilleurPiedLabel:foot, nationalite, nationality:nationalite, leftClub, dernierClubQuitte:leftClub, birth, age:/^\d{1,2}$/.test(birth)?birth:'',
    photo, source:'Saisie manuelle CoachPulse', createdAt:new Date().toISOString()
  };
  const player=service?.normalizePlayer ? service.normalizePlayer(rawPlayer) : rawPlayer;
  players.push(player);
  setCustomPlayers(players);
  resetPlayerForm();
  if(msg) msg.textContent='Joueuse ajoutée à la base commune.';
}
function deleteManualPlayer(id){
  if(!id) return;
  if(!confirm('Retirer cette joueuse de la base manuelle ?')) return;
  setCustomPlayers(customPlayers().filter(p => p.id !== id));
}
function renderCustomPlayers(){
  const box=$('#customPlayerList'); if(!box) return;
  const players=customPlayers();
  box.innerHTML = players.length ? players.slice().reverse().map(p => `<div class="player-list-row"><div><b>${escapeHtml(playerDisplayName(p))}</b><br><span>${escapeHtml([p.team,p.categorie,p.foot,p.nationalite||p.nationality].filter(Boolean).join(' · ') || 'Infos non renseignées')}</span></div><button data-delete-player="${escapeHtml(p.id)}">Retirer</button></div>`).join('') : '<div class="player-list-row"><span>Aucune joueuse ajoutée manuellement.</span></div>';
}
async function adminTableClick(e){
  const resetEmail = e.target?.dataset?.reset;
  const saveUid = e.target?.dataset?.save;
  const archiveUid = e.target?.dataset?.archive;
  if((resetEmail || saveUid || archiveUid) && !isSuperAdmin()){
    notifyWarning('Accès non autorisé : gestion utilisateurs réservée aux éditeurs autorisés.');
    return;
  }
  try{
    if(resetEmail){ await firebaseFns.sendPasswordResetEmail(auth, resetEmail); notifySuccess('Email de réinitialisation envoyé à '+resetEmail); }
    if(saveUid){
      const service = permissionsService();
      const role = service?.normalizeRole ? service.normalizeRole(document.querySelector(`[data-role="${saveUid}"]`)?.value || 'ENTRAINEUR') : (document.querySelector(`[data-role="${saveUid}"]`)?.value || 'ENTRAINEUR');
      const permissionLevel = service?.normalizePermission ? service.normalizePermission(document.querySelector(`[data-permission="${saveUid}"]`)?.value || 'LECTEUR') : (document.querySelector(`[data-permission="${saveUid}"]`)?.value || 'LECTEUR');
      const teamIds = parseAccessList(document.querySelector(`[data-teams="${saveUid}"]`)?.value || '');
      const allowedModules = parseAccessList(document.querySelector(`[data-modules="${saveUid}"]`)?.value || '');
      const moduleScopes = moduleScopesFromSelection(document.querySelector(`[data-module-scopes="${saveUid}"]`)?.value || '');
      const status = String(document.querySelector(`[data-status="${saveUid}"]`)?.value || 'ACTIVE').toUpperCase();
      await firebaseFns.updateDoc(firebaseFns.doc(db,'staff_members',saveUid), {
        role,
        legacyRole:role,
        businessRole:role,
        userRole:role,
        roleLabel:service?.roleLabel ? service.roleLabel(role) : role,
        permissionLevel,
        permission:permissionLevel,
        accessLevel:permissionLevel,
        permissionLabel:service?.permissionLabel ? service.permissionLabel(permissionLevel) : permissionLevel,
        isAdmin:permissionLevel === 'ADMIN',
        admin:permissionLevel === 'ADMIN',
        authorizedTeamIds:teamIds,
        teamIds,
        allowedTeamIds:teamIds,
        allowedModules,
        modulePermissions:modulePermissionsFromSelection(allowedModules, permissionLevel),
        modulesAutorises:[],
        permissionsSpecifiques:{},
        moduleScopes,
        moduleAccessScopes:{},
        permissionsScopes:{},
        authorizedTeams:[],
        equipesAutorisees:[],
        status,
        userType:'staff',
        updatedAt:firebaseFns.serverTimestamp(),
        updatedAtIso:new Date().toISOString(),
        updatedBy:currentUser.uid,
        updatedByEmail:currentUser.email || ''
      });
      notifySuccess('Accès utilisateur mis à jour.');
      await loadMembers();
    }
    if(archiveUid){
      const ref=firebaseFns.doc(db,'staff_members',archiveUid);
      const snap=await firebaseFns.getDoc(ref);
      const current=String(snap.data()?.status || 'ACTIVE').toUpperCase();
      await firebaseFns.setDoc(ref,{status:current==='ARCHIVED'?'ACTIVE':'ARCHIVED', updatedAt:firebaseFns.serverTimestamp(), updatedAtIso:new Date().toISOString(), updatedBy:currentUser.uid, updatedByEmail:currentUser.email || ''},{merge:true});
      await loadMembers();
    }
  }catch(err){ notifyError('Action impossible : '+cleanError(err)); }
}
function adminAccessPickerChange(e){
  if(e.target?.matches?.('[data-access-choice]')) syncAccessPicker(e.target.closest('.access-picker'));
}

$('#menuBtn').addEventListener('click', () => { if(window.matchMedia('(max-width:1180px)').matches) openDrawer(); else shell.classList.toggle('collapsed'); });
overlay.addEventListener('click', closeDrawer);
$$('[data-tool]').forEach(el => el.addEventListener('click', () => routeTo(el.dataset.tool)));
$('#homeBtn').addEventListener('click', () => routeTo('home'));
$('#addPlayerBtn').addEventListener('click', openPlayerModal);
$('#importDbBtn')?.addEventListener('click', openImportModal);
$('#openImportFromCloud')?.addEventListener('click', () => { cloudPanel.classList.remove('open'); openImportModal(); });
$('#closeImportBtn')?.addEventListener('click', closeImportModal);
$('#importModal')?.addEventListener('click', e => { if(e.target?.id === 'importModal') closeImportModal(); });
$('#dbImportInput')?.addEventListener('change', handleImportFileSelected);
$('#simulateImportBtn')?.addEventListener('click', simulateImport);
$('#commitImportBtn')?.addEventListener('click', commitImport);
$('#importExportJsonBtn')?.addEventListener('click', () => exportCentralFirestore('json'));
$('#importExportCsvBtn')?.addEventListener('click', () => exportCentralFirestore('csv'));
$('#closePlayerBtn').addEventListener('click', closePlayerModal);
$('#resetPlayerBtn').addEventListener('click', resetPlayerForm);
$('#savePlayerBtn').addEventListener('click', saveManualPlayer);
$('#playerModal').addEventListener('click', e => { if(e.target?.id === 'playerModal') closePlayerModal(); if(e.target?.dataset?.deletePlayer) deleteManualPlayer(e.target.dataset.deletePlayer); });
['playerBirth','playerTeam'].forEach(id => { $('#'+id)?.addEventListener('input', updateManualPlayerDerivedCategory); $('#'+id)?.addEventListener('change', updateManualPlayerDerivedCategory); });
['playerFirstName','playerLastName','playerPoste','playerNumero','playerFoot','playerNationalite','playerLeftClub'].forEach(id => $('#'+id)?.addEventListener('input', updatePlayerPreview));
$('#loginBtn').addEventListener('click', signInStaff);
$('#loginPassword').addEventListener('keydown', e => { if(e.key === 'Enter') signInStaff(); });
$('#logoutBtn').addEventListener('click', logout);
$('#staffLogout').addEventListener('click', logout);

window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredPrompt = e; installBtn.hidden = false; });
installBtn.addEventListener('click', async () => { if(!deferredPrompt) return; deferredPrompt.prompt(); await deferredPrompt.userChoice; deferredPrompt = null; installBtn.hidden = true; });

$('#saveNow').addEventListener('click', snapshotLocalData);
$('#exportBackup').addEventListener('click', () => { if(guardGlobalDataExportAction()) exportJson(buildPayload(), 'coachpulse_sauvegarde_locale_v6.json'); });
$('#exportGlobal').addEventListener('click', () => { if(guardGlobalDataExportAction()) exportJson(buildPayload(), 'coachpulse_export_global_v6.json'); });
$('#importBackupInput').addEventListener('change', async e => {
  if(!guardAdminAction()) { e.target.value=''; return; }
  const file = e.target.files?.[0]; if(!file) return;
  try{ const payload=JSON.parse(await file.text()); Object.entries(payload.items||{}).forEach(([k,v])=>storage.set(k, v, {recover:true})); snapshotLocalData(); notifySuccess('Sauvegarde restaurée. Recharge la page si besoin.'); }
  catch(err){ notifyError('Fichier de sauvegarde invalide.'); }
  e.target.value='';
});
$('#cloudBtn')?.addEventListener('click', openCloudPanel);
$('#cloudClose').addEventListener('click', () => routeTo('home'));
$('#saveFirebaseConfig').addEventListener('click', () => notifyUser('Firebase est déjà intégré dans CoachPulse V6.'));
$('#staffLogin').addEventListener('click', async () => { $('#loginEmail').value=$('#staffEmail').value.trim(); $('#loginPassword').value=$('#staffPassword').value; await signInStaff(); });
$('#openAdminFromCloud').addEventListener('click', () => { cloudPanel.classList.remove('open'); routeTo('admin'); });
$('#syncNow').addEventListener('click', () => { if(guardAdminAction()) syncCloud(true); });
$('#pullCloud').addEventListener('click', async () => { if(!guardAdminAction()) return; try{ await pullCloud(); notifySuccess('Données cloud récupérées.'); }catch(e){ notifyError('Récupération impossible : '+cleanError(e)); } });
$('#migrateCentral')?.addEventListener('click', () => migrateLocalDataToCentralFirestore(true));
$('#pullCentralPlayers')?.addEventListener('click', async () => { try{ await pullCentralPlayersToLocal(true); }catch(e){ notifyError('Récupération impossible : '+cleanError(e)); } });
$('#exportCentralJson')?.addEventListener('click', () => exportCentralFirestore('json'));
$('#exportCentralCsv')?.addEventListener('click', () => exportCentralFirestore('csv'));
$('#createMemberBtn').addEventListener('click', createMember);
$('#resetMemberFormBtn').addEventListener('click', () => resetMemberForm(true));
$('#refreshMembersBtn').addEventListener('click', async () => { adminAccessChoiceCache = null; await refreshAdminAccessPickers(); await loadMembers(); });
$('#membersTbody').addEventListener('click', adminTableClick);
adminView?.addEventListener('change', adminAccessPickerChange);

window.addEventListener('online', () => {
  loadingIndicator()?.clearError();
  updateSyncState('Retour Internet · sync...');
  syncCloud(false);
  refreshCentralPlayersFromCloud({reason:'online'}).catch(error => console.warn('Actualisation joueuses au retour Internet indisponible', error));
});
window.addEventListener('offline', () => {
  updateSyncState('Hors ligne · local actif');
  loadingIndicator()?.reportError('Données locales disponibles — synchronisation impossible tant que le réseau est indisponible.', {offline:true});
});
window.addEventListener('resize', () => { if(window.matchMedia('(max-width:1180px)').matches) shell.classList.remove('collapsed'); });
window.addEventListener('focus', () => {
  if(currentUser) refreshCentralPlayersFromCloud({reason:'focus'}).catch(error => console.warn('Actualisation joueuses au focus indisponible', error));
});
document.addEventListener('visibilitychange', () => {
  if(!document.hidden && currentUser) refreshCentralPlayersFromCloud({reason:'visible'}).catch(error => console.warn('Actualisation joueuses au retour app indisponible', error));
});
window.addEventListener('message', e => {
  if(e.data?.type === 'coachpulse-local-change'){
    scheduleSnapshotForLocalChange(e.data.key);
  }
  if(e.data?.type === 'coachpulse-open-module' && e.data.moduleId){
    if(e.data.playerId) storage.set('coachpulse:playerProfile:selectedPlayerId', e.data.playerId, {recover:true});
    routeTo(e.data.moduleId);
  }
});
frame.addEventListener('load', installFrameLocalStorageWatcher);
setInterval(() => { if(currentUser && storage.isPendingSync()) scheduleCloudSync(500); }, 5000);
setInterval(() => snapshotLocalData({fromCloud:true}), 60000);
window.addEventListener('pagehide', snapshotLocalData);
window.addEventListener('storage', event => scheduleSnapshotForLocalChange(event.key));

async function clearAppShellCache(reason='launch'){
  if(!('caches' in window)) return;
  try{
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(APP_SHELL_CACHE_PREFIX)).map(key => caches.delete(key)));
    navigator.serviceWorker?.controller?.postMessage({type:'COACHPULSE_CLEAR_APP_CACHE', reason});
  }catch(error){
    console.warn('Nettoyage cache application indisponible', error);
  }
}
async function requestServiceWorkerUpdate(){
  if(!('serviceWorker' in navigator)) return null;
  try{
    const registrations = navigator.serviceWorker.getRegistrations ? await navigator.serviceWorker.getRegistrations() : [];
    await Promise.all(registrations.map(registration => registration.update?.().catch(() => {})));
    return navigator.serviceWorker.ready.catch(() => null);
  }catch(error){
    console.warn('Actualisation service worker indisponible', error);
    return null;
  }
}
async function enforceFreshAppShellOnLaunch(){
  if(!navigator.onLine) return false;
  let previousVersion = '';
  try{ previousVersion = localStorage.getItem(APP_SHELL_VERSION_KEY) || ''; }catch(_error){}
  // Le Service Worker vérifie déjà les mises à jour. Purger tous ses assets à
  // chaque ouverture supprimait le bénéfice du cache PWA et forçait le réseau.
  if(previousVersion === APP_SHELL_VERSION){
    requestServiceWorkerUpdate().catch(() => {});
    return false;
  }
  await clearAppShellCache('launch');
  await requestServiceWorkerUpdate();
  try{ localStorage.setItem(APP_SHELL_VERSION_KEY, APP_SHELL_VERSION); }catch(_error){}
  try{
    if(sessionStorage.getItem(APP_SHELL_REFRESH_KEY) === APP_SHELL_VERSION) return false;
    sessionStorage.setItem(APP_SHELL_REFRESH_KEY, APP_SHELL_VERSION);
  }catch(_error){}
  window.__coachpulseShellReloading = true;
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set('coachpulseApp', APP_SHELL_VERSION);
  window.location.replace(nextUrl.toString());
  return true;
}
function ensureAppUpdatePromptStyles(){
  if($('#coachpulseAppUpdateStyles')) return;
  const style = document.createElement('style');
  style.id = 'coachpulseAppUpdateStyles';
  style.textContent = `
    .app-update-prompt{position:fixed;left:50%;bottom:max(18px,env(safe-area-inset-bottom));z-index:1500;display:flex;align-items:center;gap:12px;width:min(720px,calc(100vw - 28px));padding:14px 16px;border:1px solid rgba(205,183,137,.72);border-radius:20px;background:rgba(255,255,255,.98);box-shadow:0 22px 60px rgba(6,23,13,.24);transform:translateX(-50%);color:#06351f}
    .app-update-prompt strong{display:block;font-size:15px}
    .app-update-prompt span{display:block;color:#66756d;font-size:13px;font-weight:800}
    .app-update-prompt button{border:1px solid var(--line);border-radius:13px;padding:10px 12px;background:#f8fafc;color:#06351f;font-weight:1000;white-space:nowrap}
    .app-update-prompt .primary{background:linear-gradient(135deg,var(--green),#006936);border-color:#006936;color:#fff}
    @media(max-width:680px){.app-update-prompt{align-items:stretch;flex-direction:column}.app-update-prompt button{width:100%}}
  `;
  document.head.appendChild(style);
}
function showAppUpdatePrompt(message='Une nouvelle version de CoachPulse est disponible.'){
  ensureAppUpdatePromptStyles();
  let prompt = $('#coachpulseAppUpdatePrompt');
  if(!prompt){
    prompt = document.createElement('div');
    prompt.id = 'coachpulseAppUpdatePrompt';
    prompt.className = 'app-update-prompt';
    prompt.innerHTML = `
      <div>
        <strong>Mettre à jour CoachPulse</strong>
        <span id="coachpulseAppUpdateText"></span>
      </div>
      <button type="button" class="primary" id="coachpulseAppRefreshBtn">Mettre à jour</button>
      <button type="button" id="coachpulseAppUpdateLaterBtn">Plus tard</button>
    `;
    document.body.appendChild(prompt);
    $('#coachpulseAppRefreshBtn')?.addEventListener('click', () => refreshInstalledApp());
    $('#coachpulseAppUpdateLaterBtn')?.addEventListener('click', () => prompt.remove());
  }
  $('#coachpulseAppUpdateText').textContent = message;
}
async function refreshInstalledApp(){
  if(appRefreshInProgress) return;
  appRefreshInProgress = true;
  notifyWarning('Mise à jour CoachPulse en cours. Les saisies hors connexion sont conservées.', {durationMs:0});
  snapshotLocalData();
  if(currentUser && storage.isPendingSync()) await syncCloud(false).catch(error => console.warn('Synchronisation avant mise à jour indisponible', error));
  await clearAppShellCache('manual-refresh');
  if('serviceWorker' in navigator){
    const registration = await navigator.serviceWorker.ready.catch(() => null);
    await registration?.update?.().catch(() => {});
    if(registration?.waiting){
      registration.waiting.postMessage({type:'COACHPULSE_SKIP_WAITING'});
      setTimeout(() => window.location.reload(), 900);
      return;
    }
    navigator.serviceWorker.controller?.postMessage({type:'COACHPULSE_CLEAR_APP_CACHE'});
  }
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set('coachpulseRefresh', Date.now().toString());
  window.location.replace(nextUrl.toString());
}
function watchServiceWorkerUpdates(registration){
  if(!registration) return;
  if(registration.waiting && navigator.serviceWorker.controller) showAppUpdatePrompt();
  registration.addEventListener('updatefound', () => {
    const worker = registration.installing;
    if(!worker) return;
    worker.addEventListener('statechange', () => {
      if(worker.state === 'installed' && navigator.serviceWorker.controller) showAppUpdatePrompt();
    });
  });
}
async function registerServiceWorker(){
  if(!('serviceWorker' in navigator)) return;
  try{
    const registration = await navigator.serviceWorker.register('./sw.js', {updateViaCache:'none'});
    watchServiceWorkerUpdates(registration);
    registration.update?.().catch(() => {});
  }catch(error){
    console.error(error);
  }
}
if('serviceWorker' in navigator){
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if(appRefreshInProgress) window.location.reload();
  });
}
window.addEventListener('pageshow', event => {
  if(event.persisted) enforceFreshAppShellOnLaunch().catch(error => console.warn('Contrôle cache pageshow indisponible', error));
});
window.addEventListener('load', () => enforceFreshAppShellOnLaunch().then(reloading => {
  if(!reloading) return registerServiceWorker();
}).catch(error => {
  console.warn('Contrôle cache au démarrage indisponible', error);
  return registerServiceWorker();
}));
window.addEventListener('load', () => {
  if(window.__coachpulseShellReloading) return;
  storage.setJson('coachpulse:firebaseConfig', FIREBASE_CONFIG, {recover:true});
  setLocked(true);
  setTimeout(() => $('#splash').classList.add('hide'), 950);
  initFirebase();
  snapshotLocalData();
  renderCustomPlayers();
  syncTimer = setInterval(() => { if(storage.isPendingSync()) syncCloud(false); }, 15000);
});
