(function(global){
  const Data = global.PlayerProfileData;
  const Filters = global.PlayerProfileFilters;
  const Stats = global.PlayerProfileStats;
  const Compare = global.PlayerProfileCompare;
  const Render = global.PlayerProfileRender;
  const root = document.getElementById('profileShell');
  const state = {
    players:[],
    selectedPlayerId:'',
    matchIndicatorChoice:null,
    payload:null,
    collections:null,
    collectionCache:{},
    filteredCollectionCache:{},
    seasons:[Data.currentSeason()],
    view:'overview',
    matchTypes:null,
    filters:{team:'', periodMode:'season', season:Data.currentSeason(), startDate:'', endDate:'', compareSeasonA:'', compareSeasonB:Data.currentSeason(), comparePlayerIds:[]},
    renderToken:0,
    loadingPlayerId:'',
    criticalError:null
  };
  function debugPerf(){ try{ return localStorage.getItem('coachpulse:debugPerf') === '1'; }catch(_e){ return false; } }
  function logPerf(label, start){ if(debugPerf()) console.info(`[CoachPulse perf] ${label}: ${Math.round(performance.now() - start)}ms`); }
  function displaySeason(){
    return state.filters.periodMode === 'season' ? state.filters.season : Data.currentSeason();
  }
  function player(){
    if(!state.selectedPlayerId) return {};
    const selected = state.players.find(p => p.playerId === state.selectedPlayerId) || {};
    return Data.playerForSeason(selected, displaySeason());
  }
  function firstText(){
    for(const value of arguments){
      const text = String(value ?? '').trim();
      if(text) return text;
    }
    return '';
  }
  function enrichPlayerFromCollections(player={}, collections={}){
    const aliases = Data.playerAliases(player);
    const candidates = [
      ...(collections.players || []),
      ...(collections.technicalTests || []),
      ...(collections.technicalTests || []).map(row => row.playerSnapshot || {}),
      ...(collections.technicalTests || []).map(row => row.player || {})
    ].filter(row => row && (!Data.rowMatchesPlayer || Data.rowMatchesPlayer(row, aliases) || aliases.includes(row.playerId || row.id)));
    const foot = firstText(
      player.foot, player.pied, player.meilleurPiedLabel, player.preferredFoot, player.strongFoot,
      ...candidates.flatMap(row => [row.foot, row.pied, row.meilleurPiedLabel, row.preferredFoot, row.strongFoot])
    );
    const nationalite = firstText(
      player.nationalite, player.nationalité, player.nationality, player.country, player.pays,
      ...candidates.flatMap(row => [row.nationalite, row.nationalité, row.nationality, row.country, row.pays])
    );
    return {
      ...player,
      foot:foot || player.foot || '',
      pied:firstText(player.pied, foot),
      meilleurPiedLabel:firstText(player.meilleurPiedLabel, foot),
      nationalite:nationalite || player.nationalite || '',
      nationality:firstText(player.nationality, nationalite)
    };
  }
  function playersForTeam(){
    return state.players.filter(p => !state.filters.team || Data.teamLabel(Data.playerForSeason(p, displaySeason())) === state.filters.team);
  }
  function emptyCollections(){
    return {
      players:[],
      sessions:[],
      attendance:[],
      matches:[],
      matchEvents:[],
      technicalTests:[],
      physicalTests:[],
      playerMeasurements:[],
      injuries:[],
      injuryUpdates:[],
      medicalAppointments:[],
      rehabRoutines:[],
      workloads:[],
      medicalFollowUps:[],
      convocations:[],
      individualReports:[]
    };
  }
  async function ensureSelectedPlayer(){
    const visible = playersForTeam();
    if(!visible.length || !state.selectedPlayerId) return;
    if(!visible.some(p => p.playerId === state.selectedPlayerId)) state.selectedPlayerId = '';
  }
  async function loadPlayerData(playerId){
    const selected = state.players.find(p => p.playerId === playerId) || {playerId};
    if(state.collectionCache[playerId]) return state.collectionCache[playerId];
    const payload = await Data.loadProfileData(selected);
    const collections = Data.normalizeCollections(payload);
    state.collectionCache[playerId] = {payload, collections};
    delete state.filteredCollectionCache[playerId];
    return state.collectionCache[playerId];
  }
  async function loadSelected(){
    const loaded = await loadPlayerData(state.selectedPlayerId);
    const payload = loaded.payload;
    state.payload = payload;
    state.collections = loaded.collections;
    const selected = state.players.find(p => p.playerId === state.selectedPlayerId);
    if(selected){
      const enriched = enrichPlayerFromCollections(selected, state.collections);
      state.players = state.players.map(player => player.playerId === state.selectedPlayerId ? enriched : player);
      state.collections.players = [
        enriched,
        ...(state.collections.players || []).filter(player => (player.playerId || player.id) !== state.selectedPlayerId)
      ];
      loaded.collections = state.collections;
    }
    delete state.filteredCollectionCache[state.selectedPlayerId];
    state.seasons = Filters.seasonsFromCollections(state.collections);
    if(!state.filters.compareSeasonA) state.filters.compareSeasonA = state.seasons[0] || Data.currentSeason();
    if(!state.filters.compareSeasonB) state.filters.compareSeasonB = Data.currentSeason();
  }
  async function refreshMeasurements(){
    if(!state.selectedPlayerId||!state.collections) return;
    const rows=await global.CoachPulsePlayerMeasurementsService.list(state.selectedPlayerId,{season:'all'});
    state.collections.playerMeasurements=rows;
    if(state.collectionCache[state.selectedPlayerId]) state.collectionCache[state.selectedPlayerId].collections.playerMeasurements=rows;
    delete state.filteredCollectionCache[state.selectedPlayerId];
  }
  async function selectPlayer(playerId, options={}){
    if(playerId !== state.selectedPlayerId) state.matchIndicatorChoice = null;
    if(!playerId){
      state.selectedPlayerId = '';
      state.payload = null;
      state.collections = null;
      state.loadingPlayerId = '';
      try{ localStorage.removeItem('coachpulse:playerProfile:selectedPlayerId'); }catch(_e){}
      await render();
      return;
    }
    state.selectedPlayerId = playerId;
    state.criticalError = null;
    try{ localStorage.setItem('coachpulse:playerProfile:selectedPlayerId', playerId); }catch(_e){}
    const alreadyLoaded = !!state.collectionCache[playerId];
    state.loadingPlayerId = alreadyLoaded ? '' : playerId;
    await render();
    if(!alreadyLoaded){
      try{
        await loadSelected();
      }catch(error){
        state.criticalError = error;
      }finally{
        state.loadingPlayerId = '';
        await render();
      }
    }else{
      const loaded = state.collectionCache[playerId];
      state.payload = loaded.payload;
      state.collections = loaded.collections;
      state.seasons = Filters.seasonsFromCollections(state.collections);
      await render();
    }
  }
  async function init(){
    try{
      state.players = await Data.listPlayers();
      state.selectedPlayerId = '';
      await render();
    }catch(error){
      root.innerHTML = `<div class="empty-state">Chargement impossible : ${Render.esc(error.message || error)}</div>`;
    }
  }
  function bind(){
    document.getElementById('teamFilter')?.addEventListener('change', async event => {
      state.filters.team = event.target.value;
      state.filters.comparePlayerIds = state.filters.comparePlayerIds.filter(id => playersForTeam().some(p => p.playerId === id));
      await ensureSelectedPlayer();
      await render();
    });
    document.getElementById('playerSelect')?.addEventListener('change', async event => { await selectPlayer(event.target.value, {userSelected:true}); });
    document.getElementById('periodMode')?.addEventListener('change', async event => { state.filters.periodMode = event.target.value; await render(); });
    document.getElementById('seasonSelect')?.addEventListener('change', async event => { state.filters.season = event.target.value; await render(); });
    document.getElementById('startDate')?.addEventListener('change', async event => { state.filters.startDate = event.target.value; await render(); });
    document.getElementById('endDate')?.addEventListener('change', async event => { state.filters.endDate = event.target.value; await render(); });
    document.querySelectorAll('[data-view]').forEach(btn => btn.addEventListener('click', async () => { state.view = btn.dataset.view; await render(); }));
    document.querySelectorAll('[data-sheet-target]').forEach(tab => tab.addEventListener('click', event => {
      event.preventDefault();
      const target = tab.dataset.sheetTarget;
      document.querySelectorAll('[data-sheet-target]').forEach(item => item.classList.toggle('active', item === tab));
      document.querySelectorAll('[data-sheet-section]').forEach(section => {
        section.hidden = section.dataset.sheetSection !== target;
      });
      document.getElementById(target)?.scrollIntoView({block:'nearest'});
    }));
    document.getElementById('compareSeasonA')?.addEventListener('change', async event => { state.filters.compareSeasonA = event.target.value; await render(); });
    document.getElementById('compareSeasonB')?.addEventListener('change', async event => { state.filters.compareSeasonB = event.target.value; await render(); });
    document.querySelectorAll('[data-compare-player]').forEach(input => input.addEventListener('change', async () => {
      state.filters.comparePlayerIds = [...document.querySelectorAll('[data-compare-player]:checked')].map(option => option.value);
      await render();
    }));
    const measurementForm=document.getElementById('measurementForm');
    const showMeasurementForm=(row={})=>{if(!measurementForm)return;measurementForm.hidden=false;document.getElementById('measurementId').value=row.measurementId||row.id||'';document.getElementById('measurementHeight').value=row.heightCm||'';document.getElementById('measurementWeight').value=row.weightKg||'';document.getElementById('measurementDate').value=row.measuredAt||new Date().toISOString().slice(0,10);document.getElementById('measurementMessage').textContent='';measurementForm.scrollIntoView({behavior:'smooth',block:'nearest'});};
    document.getElementById('addMeasurementBtn')?.addEventListener('click',()=>showMeasurementForm());
    document.getElementById('cancelMeasurementBtn')?.addEventListener('click',()=>{measurementForm.hidden=true;measurementForm.reset();});
    document.querySelectorAll('[data-edit-measurement]').forEach(button=>button.addEventListener('click',()=>showMeasurementForm((state.collections?.playerMeasurements||[]).find(row=>(row.measurementId||row.id)===button.dataset.editMeasurement)||{})));
    document.querySelectorAll('[data-delete-measurement]').forEach(button=>button.addEventListener('click',async()=>{if(!confirm('Supprimer définitivement cette mesure ?'))return;try{await global.CoachPulsePlayerMeasurementsService.remove(button.dataset.deleteMeasurement);await refreshMeasurements();await render();}catch(error){alert(error.message||error);}}));
    measurementForm?.addEventListener('submit',async event=>{event.preventDefault();const selected=player(),message=document.getElementById('measurementMessage'),id=document.getElementById('measurementId').value;const input={playerId:state.selectedPlayerId,teamId:selected.teamId||'',teamIds:selected.teamIds||[],heightCm:document.getElementById('measurementHeight').value,weightKg:document.getElementById('measurementWeight').value,measuredAt:document.getElementById('measurementDate').value};try{const validation=global.CoachPulsePlayerMeasurementsService.validate(input);if(!validation.success)throw new Error(Object.values(validation.errors)[0]);message.textContent='Enregistrement…';if(id)await global.CoachPulsePlayerMeasurementsService.update(id,input);else await global.CoachPulsePlayerMeasurementsService.add(input);await refreshMeasurements();await render();document.querySelector('[data-sheet-target="donnees-physiques"]')?.click();}catch(error){message.textContent=error.message||String(error);}});
  }
  function collectionsForPlayer(playerId){
    if(state.filteredCollectionCache[playerId]) return state.filteredCollectionCache[playerId];
    const hasLoadedCollections = !!state.collectionCache[playerId];
    const base = hasLoadedCollections ? state.collectionCache[playerId].collections : emptyCollections();
    const selected = state.players.find(p => p.playerId === playerId) || {};
    const aliases = Data.playerAliases(selected);
    const out = {
      players:(base.players || []).filter(row => Data.rowMatchesPlayer(row, aliases) || aliases.includes(row.playerId || row.id)),
      attendance:(base.attendance || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      matchEvents:(base.matchEvents || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      matchCompletionEvents:base.matchEvents || [],
      technicalTests:(base.technicalTests || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      physicalTests:(base.physicalTests || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      playerMeasurements:(base.playerMeasurements || []).filter(row => row.playerId === playerId),
      injuries:(base.injuries || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      injuryUpdates:(base.injuryUpdates || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      medicalAppointments:(base.medicalAppointments || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      rehabRoutines:(base.rehabRoutines || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      workloads:(base.workloads || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      medicalFollowUps:(base.medicalFollowUps || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      convocations:(base.convocations || []).filter(row => Data.rowMatchesPlayer(row, aliases)),
      individualReports:(base.individualReports || []).filter(row => Data.rowMatchesPlayer(row, aliases))
    };
    out.sessions = (base.sessions || []).slice();
    out.matches = (base.matches || []).filter(row => Data.matchHasPlayerParticipation(row, aliases));
    if(hasLoadedCollections) state.filteredCollectionCache[playerId] = out;
    return out;
  }
  async function render(){
    const renderToken = ++state.renderToken;
    const start = performance.now();
    if(!state.players.length){ root.innerHTML = '<div class="empty-state">Aucune joueuse disponible dans la base commune.</div>'; return; }
    await ensureSelectedPlayer();
    if(renderToken !== state.renderToken) return;
    const selectedPlayer = player();
    if(state.criticalError){
      root.innerHTML = Render.renderControls(state) + `<section class="panel"><div class="empty-state">Chargement impossible : ${Render.esc(state.criticalError.message || state.criticalError)}</div></section>`;
      bind();
      return;
    }
    const period = Filters.periodFromState(state);
    const selectedCollections = collectionsForPlayer(state.selectedPlayerId);
    const summary = Stats.summarize(selectedPlayer, selectedCollections, state);
    const matchInput = () => {
      const input = state.matchTypes === null ? summary : Stats.summarize(selectedPlayer, selectedCollections,
        {...state, filters:{...state.filters, matchTypes:state.matchTypes}});
      if(state.matchIndicatorChoice?.playerId !== state.selectedPlayerId || !input.goalkeeper.matches){
        state.matchIndicatorChoice = null;
      }
      const mode = state.matchIndicatorChoice?.mode ||
        (input.goalkeeper.matches && input.goalkeeper.mainPosition === 'GB' ? 'goalkeeper' : 'field');
      return {input, mode};
    };
    let {input, mode} = matchInput();
    const hasSelectedPlayer = !!state.selectedPlayerId;
    const hasSelectedData = hasSelectedPlayer && !!state.collectionCache[state.selectedPlayerId];
    const isLoadingSelected = state.loadingPlayerId === state.selectedPlayerId;
    let body = hasSelectedData
      ? Render.renderOverview(summary, mode, input, state.matchTypes)
      : `<section class="panel"><div class="empty-state">${isLoadingSelected ? 'Chargement complet de la fiche joueuse...' : 'Sélectionne une joueuse pour charger sa fiche complète.'}</div></section>`;
    if(hasSelectedData && state.view === 'timeline') body = `<section class="grid"><article class="panel"><h2>Présences et charge</h2>${summary.attendance.length ? Render.renderEvents(summary.attendance,'status','minutes') : '<div class="empty-state">Aucune présence sur cette période.</div>'}</article><article class="panel"><h2>Evolution saison</h2>${Render.renderEvents([...summary.physicalTests,...summary.technicalTests,...summary.matchEvents,...summary.injuries],'source','value')}</article></section>`;
    if(hasSelectedData && state.view === 'seasonCompare') body = Render.renderSeasonCompare(Compare.compareSeasons(selectedPlayer, selectedCollections, state), state);
    if(hasSelectedData && state.view === 'playerCompare'){
      if(!state.filters.comparePlayerIds.length) state.filters.comparePlayerIds = [state.selectedPlayerId];
      const teamIds = new Set(playersForTeam().map(p => p.playerId));
      const selectedIds = state.filters.comparePlayerIds.filter(id => teamIds.has(id) || id === state.selectedPlayerId);
      const comparePlayers = state.players.filter(p => selectedIds.includes(p.playerId));
      await Promise.all(comparePlayers.map(p => loadPlayerData(p.playerId)));
      if(renderToken !== state.renderToken) return;
      const collectionMap = Object.fromEntries(comparePlayers.map(p => [p.playerId, collectionsForPlayer(p.playerId)]));
      body = Render.renderPlayerCompare(Compare.comparePlayers(comparePlayers, collectionMap, state), state);
    }
    if(renderToken !== state.renderToken) return;
    const optionalNotice = state.payload?.readErrors?.length
      ? `<div class="notice">Certaines sections secondaires sont temporairement indisponibles (${state.payload.readErrors.length}).</div>`
      : '';
    root.innerHTML = Render.renderControls(state) + optionalNotice + Render.renderKpis(summary) + body;
    const matchBlock = root.querySelector('#matchs');
    matchBlock?.addEventListener('click', event => {
      const button = event.target.closest('[data-match-indicator-mode]');
      if(!button) return;
      mode = button.dataset.matchIndicatorMode;
      state.matchIndicatorChoice = {playerId:state.selectedPlayerId, mode};
      const block = button.closest('.match-summary-block');
      block.querySelectorAll('[data-match-indicator-mode]').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
      block.querySelector('.match-action-grid').innerHTML = Render.matchActionCells(input, mode);
      const coverage = block.querySelector('[data-match-indicator-coverage]');
      if(coverage) coverage.hidden = mode !== 'goalkeeper';
    });
    const typeGroup = matchBlock?.querySelector('[data-match-types]');
    const all = typeGroup?.querySelector('[data-match-all]');
    const options = typeGroup ? [...typeGroup.querySelectorAll('[data-match-type]')] : [];
    if(all) all.indeterminate = !all.checked && options.some(item => item.checked);
    typeGroup?.addEventListener('change', event => {
      if(event.target === all) options.forEach(item => { item.checked = all.checked; });
      all.checked = options.every(item => item.checked);
      all.indeterminate = !all.checked && options.some(item => item.checked);
      state.matchTypes = all.checked ? null : options.filter(item => item.checked).map(item => item.value);
      ({input, mode} = matchInput());
      matchBlock.querySelector('[data-match-summary]').innerHTML = Render.renderMatchSummary(input, mode);
    });
    document.getElementById('identityCard').innerHTML = Render.renderIdentity(selectedPlayer, period, summary);
    document.querySelectorAll('[data-view]').forEach(btn => btn.classList.toggle('active', btn.dataset.view === state.view));
    bind();
    logPerf('playerProfile.render', start);
  }
  init();
})(window);
