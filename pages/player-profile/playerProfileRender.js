(function(global){
  const Data = global.PlayerProfileData;
  const Filters = global.PlayerProfileFilters;
  function esc(value){ return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function option(value, label, selected){ return `<option value="${esc(value)}" ${String(value) === String(selected) ? 'selected' : ''}>${esc(label || value)}</option>`; }
  function formatDate(rowOrValue){
    const raw = typeof rowOrValue === 'object' && rowOrValue !== null ? Filters.dateOf(rowOrValue) : String(rowOrValue || '').slice(0,10);
    if(!raw) return '-';
    const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if(iso) return `${String(Number(iso[3])).padStart(2,'0')}/${String(Number(iso[2])).padStart(2,'0')}/${iso[1]}`;
    const fr = raw.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/);
    if(fr) return `${String(Number(fr[1])).padStart(2,'0')}/${String(Number(fr[2])).padStart(2,'0')}/${fr[3]}`;
    return raw;
  }
  function formatDuration(seconds=0){
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    return hours ? `${hours} h ${String(minutes).padStart(2,'0')} min` : `${String(minutes).padStart(2,'0')}:${String(secs).padStart(2,'0')}`;
  }
  function playerFoot(player={}){
    const value = String(player.foot || player.pied || player.meilleurPiedLabel || player.piedFort || player.preferredFoot || player.strongFoot || '').trim();
    if(!value) return '';
    const normalized = value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if(normalized.includes('droit') || normalized === 'right' || normalized === 'r') return 'Droit';
    if(normalized.includes('gauch') || normalized === 'left' || normalized === 'l') return 'Gauche';
    return value;
  }
  function nationalityFlag(value=''){
    const normalized = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const flags = {
      france:'🇫🇷', francaise:'🇫🇷', francais:'🇫🇷', french:'🇫🇷', fr:'🇫🇷',
      espagne:'🇪🇸', espagnole:'🇪🇸', espagnol:'🇪🇸', spain:'🇪🇸', es:'🇪🇸',
      portugal:'🇵🇹', portugaise:'🇵🇹', portugais:'🇵🇹', pt:'🇵🇹',
      italie:'🇮🇹', italienne:'🇮🇹', italien:'🇮🇹', italy:'🇮🇹', it:'🇮🇹',
      algerie:'🇩🇿', algerienne:'🇩🇿', algerien:'🇩🇿', dz:'🇩🇿',
      maroc:'🇲🇦', marocaine:'🇲🇦', marocain:'🇲🇦', ma:'🇲🇦',
      tunisie:'🇹🇳', tunisienne:'🇹🇳', tunisien:'🇹🇳', tn:'🇹🇳',
      belgique:'🇧🇪', belge:'🇧🇪', be:'🇧🇪',
      suisse:'🇨🇭', ch:'🇨🇭'
    };
    return flags[normalized] || '🏳️';
  }
  function playerNationality(player={}){
    const value = String(player.nationalite || player.nationalité || player.nationality || player.country || player.pays || '').trim();
    return value ? `${nationalityFlag(value)} ${value}` : '';
  }
  function playerId(player={}){
    return player.playerId || player.id || '';
  }
  function catRank(value){
    const text = String(value || '').toUpperCase();
    if(text.includes('SÉNIOR') || text.includes('SENIOR')) return 999;
    const match = text.match(/(\d+)/);
    return match ? Number(match[1]) : 998;
  }
  function playerForDropdown(player, season){
    const seasonal = Data.playerForSeason(player, season) || player;
    const id = playerId(player) || playerId(seasonal);
    return {...player, ...seasonal, id, playerId:id};
  }
  function filteredPlayers(state){
    const team = state.filters.team || '';
    const displaySeason = state.filters.periodMode === 'season' ? state.filters.season : Data.currentSeason();
    return state.players
      .map(player => playerForDropdown(player, displaySeason))
      .filter(player => !team || Data.teamLabel(player) === team)
      .slice()
      .sort((a,b) => catRank(Data.teamLabel(a) || a.categorie || a.category) - catRank(Data.teamLabel(b) || b.categorie || b.category) || Data.displayName(a).localeCompare(Data.displayName(b), 'fr', {numeric:true}));
  }
  function groupedPlayerOptions(players, selected){
    const groups = [...new Set(players.map(player => Data.teamLabel(player) || player.categorie || player.category || 'Sans catégorie'))];
    return groups.map(group => {
      const options = players
        .filter(player => (Data.teamLabel(player) || player.categorie || player.category || 'Sans catégorie') === group)
        .map(player => option(playerId(player), Data.displayName(player), selected))
        .join('');
      return `<optgroup label="${esc(group)}">${options}</optgroup>`;
    }).join('');
  }
  function renderControls(state){
    const displaySeason = state.filters.periodMode === 'season' ? state.filters.season : Data.currentSeason();
    const teams = [...new Set(state.players.map(player => Data.teamLabel(playerForDropdown(player, displaySeason))).filter(Boolean))].sort((a,b) => catRank(a) - catRank(b) || a.localeCompare(b, 'fr', {numeric:true}));
    const players = filteredPlayers(state);
    const seasons = state.seasons;
    const selected = state.selectedPlayerId || '';
    return `<section class="profile-topbar">
      <div class="identity" id="identityCard"></div>
      <div class="filters">
        <h2>Filtres de fiche</h2>
        <div class="filter-grid">
          <div class="field"><label>Équipe</label><select id="teamFilter">${option('','Toutes',state.filters.team || '')}${teams.map(team => option(team, team, state.filters.team || '')).join('')}</select></div>
          <div class="field"><label>Joueuse</label><select id="playerSelect">${option('','Sélectionner une joueuse',selected)}${groupedPlayerOptions(players, selected)}</select></div>
          <div class="field"><label>Période</label><select id="periodMode">${option('season','Saison',state.filters.periodMode)}${option('all','Toutes saisons',state.filters.periodMode)}${option('custom','Période personnalisée',state.filters.periodMode)}</select></div>
          <div class="field"><label>Saison</label><select id="seasonSelect">${seasons.map(s => option(s,s,state.filters.season)).join('')}</select></div>
          <div class="field"><label>Début</label><input id="startDate" type="date" value="${esc(state.filters.startDate || '')}"></div>
          <div class="field"><label>Fin</label><input id="endDate" type="date" value="${esc(state.filters.endDate || '')}"></div>
        </div>
        <div class="tabs">
          <button class="tab active" data-view="overview">Synthèse</button>
          <button class="tab" data-view="timeline">Historique</button>
          <button class="tab" data-view="seasonCompare">Comparer saisons</button>
          <button class="tab" data-view="playerCompare">Comparer joueuses</button>
        </div>
      </div>
    </section>`;
  }
  function formatBmi(summary={}){
    return summary.medicalProfile?.hasBmi ? Number(summary.kpis.bmi).toLocaleString('fr-FR', {minimumFractionDigits:1, maximumFractionDigits:2}) : '-';
  }
  function renderIdentity(player={}, period, summary={}){
    if(!player.playerId && !player.id){
      return `<div class="avatar">?</div>
        <div class="identity-main">
          <p class="eyebrow">Fiche individuelle</p>
          <h1>Aucune joueuse sélectionnée</h1>
          <div class="identity-meta">
            <span><b>Equipe</b>-</span>
            <span><b>Categorie</b>-</span>
            <span><b>Sous-cat.</b>-</span>
            <span><b>Poste</b>-</span>
            <span><b>IMC</b>-</span>
            <span><b>Saison</b>${esc(period.label)}</span>
          </div>
          <div class="player-id-line">Sélectionne une joueuse pour charger sa fiche complète.</div>
        </div>`;
    }
    const photo = player.photo || player.avatar || player.photoUrl || '';
    const initials = Data.displayName(player).split(/\s+/).map(x => x[0]).join('').slice(0,2) || '?';
    const meta = [
      ['Equipe', Data.teamLabel(player)],
      ['Categorie', player.categorie || player.category || '-'],
      ['Sous-cat.', player.subCategory || player.sousCategorie || '-'],
      ['Poste', player.poste || player.position || '-'],
      ['Pied fort', playerFoot(player) || 'À remplir'],
      ['Nationalité', playerNationality(player) || 'À remplir'],
      ['IMC', formatBmi(summary)],
      ['Saison', period.label]
    ];
    return `<div class="avatar">${photo ? `<img src="${esc(photo)}" alt="">` : esc(initials)}</div>
      <div class="identity-main">
        <p class="eyebrow">Fiche individuelle</p>
        <h1>${esc(Data.displayName(player) || 'Joueuse')}</h1>
        <div class="identity-meta">${meta.map(([label,value]) => `<span><b>${esc(label)}</b>${esc(value || '-')}</span>`).join('')}</div>
        <div class="player-id-line">playerId <strong>${esc(player.playerId || player.id || '-')}</strong></div>
      </div>`;
  }
  function renderKpis(summary){
    const items = [
      ['Présence', `${summary.kpis.presenceRate}%`],
      ['Séances', summary.kpis.sessions],
      ['Charge', `${summary.kpis.minutes} min`],
      ['Matchs', summary.kpis.matches],
      ['Blessures', summary.kpis.injuries],
      ['Suivi médical', summary.kpis.medical]
    ];
    return `<section class="kpis">${items.map(([label,value,className]) => `<article class="kpi ${esc(className || '')}"><span>${esc(label)}</span><b>${esc(value)}</b></article>`).join('')}</section>`;
  }
  function bar(label, value, max, suffix=''){
    const pct = max ? Math.min(100, Math.round(value / max * 100)) : 0;
    return `<div class="bar-row"><b>${esc(label)}</b><div class="bar-bg"><div class="bar-fill" style="width:${pct}%"></div></div><span>${esc(value)}${esc(suffix)}</span></div>`;
  }
  function renderMeasurements(summary={}){
    const measurements=summary.playerMeasurements||[],latest=measurements[0]||null,caps=global.CoachPulsePlayerMeasurementsService?.capabilities?.()||{};
    const rows=measurements.map(row=>`<tr><td>${formatDate(row.measuredAt)}</td><td>${esc(Number(row.heightCm).toLocaleString('fr-FR',{maximumFractionDigits:1}))} cm</td><td>${esc(Number(row.weightKg).toLocaleString('fr-FR',{minimumFractionDigits:1,maximumFractionDigits:1}))} kg</td><td class="measurement-actions">${caps.canWrite?`<button type="button" data-edit-measurement="${esc(row.measurementId||row.id)}">Modifier</button>`:''}${caps.canDelete?`<button type="button" class="danger" data-delete-measurement="${esc(row.measurementId||row.id)}">Supprimer</button>`:''}</td></tr>`);
    return `<div class="measurement-current"><span><small>Taille actuelle</small><b>${latest?`${esc(Number(latest.heightCm).toLocaleString('fr-FR',{maximumFractionDigits:1}))} cm`:'-'}</b></span><span><small>Poids actuel</small><b>${latest?`${esc(Number(latest.weightKg).toLocaleString('fr-FR',{minimumFractionDigits:1,maximumFractionDigits:1}))} kg`:'-'}</b></span><span><small>Dernière mesure</small><b>${latest?formatDate(latest.measuredAt):'-'}</b></span></div>
    ${caps.canWrite?'<button type="button" class="primary" id="addMeasurementBtn">Ajouter une mesure</button>':'<p class="readonly-note">Consultation seule selon vos permissions.</p>'}
    <form id="measurementForm" class="measurement-form" hidden novalidate><input type="hidden" id="measurementId"><div class="field"><label for="measurementHeight">Taille (cm)</label><input id="measurementHeight" type="number" inputmode="decimal" min="80" max="230" step="0.1" required></div><div class="field"><label for="measurementWeight">Poids (kg)</label><input id="measurementWeight" type="number" inputmode="decimal" min="15" max="200" step="0.1" required></div><div class="field"><label for="measurementDate">Date de la mesure</label><input id="measurementDate" type="date" required></div><div class="measurement-form-actions"><button type="submit" class="primary">Enregistrer</button><button type="button" id="cancelMeasurementBtn">Annuler</button></div><p id="measurementMessage" class="form-message" role="status"></p></form>
    ${table(['Date','Taille','Poids','Actions'],rows,'Aucune mesure physique enregistrée.')}`;
  }
  function renderOverview(summary, matchMode, matchInput=summary, matchTypes=null){
    const actionMax = Math.max(1, ...Object.values(summary.actions));
    return `<section class="player-sheet">
      <nav class="sheet-tabs" aria-label="Sections fiche">
        <a href="#resume" class="active" data-sheet-target="resume">Résumé</a>
        <a href="#presences" data-sheet-target="presences">Présences</a>
        <a href="#matchs" data-sheet-target="matchs">Matchs</a>
        <a href="#technique" data-sheet-target="technique">Tests techniques</a>
        <a href="#athletique" data-sheet-target="athletique">Tests athlétiques</a>
        <a href="#donnees-physiques" data-sheet-target="donnees-physiques">Données physiques</a>
        <a href="#blessures" data-sheet-target="blessures">Blessures</a>
        <a href="#evolution" data-sheet-target="evolution">Évolution</a>
      </nav>
      <section id="resume" class="sheet-layout sheet-section" data-sheet-section="resume">
        <article class="panel season-summary">
          <div>
            <p class="eyebrow">Résumé de saison</p>
            <h2>${esc(summary.player?.categorie || summary.player?.category || 'Saison')}</h2>
          </div>
          <div class="season-grid">
            <span><b>${esc(summary.kpis.presenceRate)}%</b>Présence</span>
            <span><b>${esc(summary.kpis.sessions)}</b>Séances</span>
            <span><b>${esc(summary.kpis.matches)}</b>Matchs</span>
            <span><b>${esc(summary.technicalTests.length)}</b>Tests techniques</span>
            <span><b>${esc(summary.physicalTests.length)}</b>Tests athlétiques</span>
          </div>
        </article>
        <article class="panel">
          <h2>Présences</h2>
          ${renderAttendanceSummary(summary)}
        </article>
        <article class="panel">
          <h2>Statistiques de match</h2>
          <div class="bar-list">${Object.keys(summary.actions).length ? Object.entries(summary.actions).map(([k,v]) => bar(k,v,actionMax)).join('') : '<div class="empty-state">Aucune statistique match sur cette période.</div>'}</div>
        </article>
      </section>
      <section class="sheet-grid">
        <article id="presences" class="panel stat-section wide sheet-section" data-sheet-section="presences" hidden><h2>Présences</h2>${renderAttendanceSummary(summary)}${renderAttendanceTable(summary.attendance)}</article>
        <article id="matchs" class="panel stat-section wide sheet-section" data-sheet-section="matchs" hidden><div class="match-type-heading"><h2>Matchs</h2>${renderMatchTypeFilter(summary.matches, matchTypes)}</div><div data-match-summary>${renderMatchSummary(matchInput, matchMode)}</div></article>
        <article id="technique" class="panel stat-section wide sheet-section" data-sheet-section="technique" hidden><h2>Tests techniques</h2>${summary.technicalTests.length ? renderTechnicalTests(summary.technicalTests) : '<div class="empty-state">Aucun test technique sur cette période.</div>'}</article>
        <article id="athletique" class="panel stat-section wide sheet-section" data-sheet-section="athletique" hidden><h2>Tests athlétiques</h2>${summary.physicalTests.length ? renderPhysicalTests(summary.physicalTests) : '<div class="empty-state">Aucun test athlétique sur cette période.</div>'}</article>
        <article id="donnees-physiques" class="panel stat-section wide sheet-section" data-sheet-section="donnees-physiques" hidden><h2>Données physiques</h2>${renderMeasurements(summary)}</article>
        <article id="blessures" class="panel stat-section sheet-section" data-sheet-section="blessures" hidden><h2>Blessures</h2>${renderInjuryTable(summary.injuries)}</article>
        <article id="evolution" class="panel stat-section sheet-section" data-sheet-section="evolution" hidden><h2>Évolution</h2>${renderEvolution(summary)}</article>
      </section>
    </section>`;
  }
  function table(headers=[], rows=[], empty='Aucune donnée sur cette période.'){
    if(!rows.length) return `<div class="empty-state">${esc(empty)}</div>`;
    return `<div class="table-wrap"><table class="data-table"><thead><tr>${headers.map(header => `<th>${esc(header)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  }
  function attendanceStatusLabel(value=''){
    const status = String(value || '').trim().toUpperCase();
    return {
      P:'Présente',
      PRESENT:'Présente',
      PRESENTE:'Présente',
      'PRÉSENTE':'Présente',
      R:'Retard',
      RETARD:'Retard',
      LATE:'Retard',
      A:'Absence non justifiée',
      ANJ:'Absence non justifiée',
      AJ:'Absence justifiée',
      M:'Malade',
      B:'Blessée',
      PO:'Pôle Espoir',
      D:'Sélection',
      S:'Sélection',
      D2:'Groupe pro'
    }[status] || value || '-';
  }
  function renderAttendanceSummary(summary={}){
    const stats = summary.attendanceSummary || {};
    const counts = stats.statusCounts || {};
    const main = [
      ['Séances catégorie', stats.totalCategorySessions || 0, ''],
      ['Séances comptées', stats.countedSessions || 0, ''],
      ['Présences', stats.presentSessions || 0, ''],
      ['Retards', stats.lateSessions || 0, ''],
      ['Absences', stats.absenceTotal || 0, ''],
      ['Taux de présence', `${stats.presenceRate || 0}%`, 'attendance-summary-highlight'],
      ['Charge totale', `${summary.kpis?.minutes || 0} min`, 'attendance-summary-highlight']
    ];
    const details = [
      ['Abs. non justifiées', counts.absenceNonJustifiee || 0],
      ['Abs. justifiées', counts.absenceJustifiee || 0],
      ['Malade', counts.malade || 0],
      ['Blessée', counts.blessee || 0],
      ['Pôle Espoir', counts.poleEspoir || 0],
      ['Sélection', counts.selection || 0],
      ['Groupe pro', counts.groupePro || 0],
      ['Autres', counts.autresAbsences || 0],
      ['Non convoquée', stats.nonConvokedSessions || 0],
      ['Statut manquant', stats.missingSessions || 0]
    ];
    return `<div class="attendance-summary">
      <div class="attendance-summary-main">
        ${main.map(([label,value,className]) => `<article class="${esc(className)}"><span>${esc(label)}</span><b>${esc(value)}</b></article>`).join('')}
      </div>
      <div class="attendance-summary-detail" aria-label="Détail des motifs d'absence">
        ${details.map(([label,value]) => `<span><b>${esc(value)}</b>${esc(label)}</span>`).join('')}
      </div>
    </div>`;
  }
  function renderAttendanceTable(rows=[]){
    const sorted = rows.slice().sort((a,b) => Filters.dateOf(b).localeCompare(Filters.dateOf(a)));
    const body = sorted.map(row => `<tr><td>${esc(formatDate(row))}</td><td>${esc(attendanceStatusLabel(row.status || row.code || row.statusCode || '-'))}</td><td>${esc(row.minutes || row.duration || '-')}</td></tr>`).join('');
    if(!body) return '<div class="empty-state">Aucune présence sur cette période.</div>';
    return `<div class="table-wrap attendance-table-scroll"><table class="data-table"><thead><tr><th>Date</th><th>Statut</th><th>Minutes</th></tr></thead><tbody>${body}</tbody></table></div>`;
  }
  function renderMatchStats(rows=[]){
    const grouped = Object.entries(rows.reduce((out,row) => {
      const key = row.action || row.type || row.eventType || 'Action';
      out[key] = (out[key] || 0) + 1;
      return out;
    }, {})).sort((a,b) => b[1] - a[1]);
    return table(['Action','Total'], grouped.map(([label,total]) => `<tr><td>${esc(label)}</td><td>${esc(total)}</td></tr>`), 'Aucune statistique match sur cette période.');
  }
  function matchActionCells(summary, mode){
    const stats = summary.matchSummary || {};
    const gb = summary.goalkeeper;
    const available = value => gb.usable ? value : 'N/D';
    const faced = gb ? gb.saves + gb.goals : 0;
    const actions = mode === 'goalkeeper' && gb?.matches ? [
      ['Arrêts gardien', available(gb.saves)], ['Buts encaissés', available(gb.goals)],
      ['Tirs cadrés subis', available(faced)], ['Tirs non cadrés subis', available(gb.wide)],
      ["Taux d’arrêts", faced ? `${Math.round(100 * gb.saves / faced)} %` : 'N/D'],
      ['Clean sheets', gb.cleanSheetEligible ? gb.cleanSheets : 'N/D'],
      ['Matchs gardienne', gb.matches], ['Temps de jeu GB', formatDuration(gb.seconds)],
      ['Arrêts / match', gb.usable ? (gb.saves / gb.usable).toFixed(1) : 'N/D'],
      ['Buts encaissés / match', gb.usable ? (gb.goals / gb.usable).toFixed(1) : 'N/D']
    ] : [
      ['Buts', stats.but || 0], ['Passes décisives', stats.passe || 0], ['Tirs cadrés', stats.tirCadre || 0],
      ['Tirs non cadrés', stats.tirNonCadre || 0], ['Centres', stats.centre || 0], ['Progressions', stats.progression || 0],
      ['Entrées dans les 20 m', stats.entree20 || 0], ['Récupérations', stats.recup || 0],
      ['Duels gagnés', stats.duelWon || 0], ['Duels perdus', stats.duelLost || 0]
    ];
    return actions.map(([label,value]) => `<span><b>${esc(value)}</b>${esc(label)}</span>`).join('');
  }
  function renderMatchTypeFilter(matches=[], types=null){
    const keys = ['championship','tournament','futsal','friendly'];
    if(matches.some(match => !Filters.matchTypeOf(match))) keys.push('');
    return `<div data-match-types role="group" aria-label="Types de match"><label><input type="checkbox" data-match-all ${!types || keys.every(key => types.includes(key)) ? 'checked' : ''}> Tous les types</label>${keys.map(key =>
      `<label><input type="checkbox" data-match-type value="${key}" ${!types || types.includes(key) ? 'checked' : ''}> ${esc(Filters.matchTypeLabel({matchType:key}))}</label>`).join(' ')}</div>`;
  }
  function renderMatchSummary(summary={}, mode='field'){
    const stats = summary.matchSummary || {};
    if(!stats.matches) return '<div class="empty-state">Aucune donnée individuelle de match sur cette période.</div>';
    const gb = summary.goalkeeper;
    const selector = gb?.matches ? `<div class="match-indicator-modes" role="group" aria-label="Mode des indicateurs cumulés">${[['field','Joueuse de champ'],['goalkeeper','Gardienne']].map(([value,label]) =>
      `<button type="button" data-match-indicator-mode="${value}" aria-pressed="${mode === value}">${label}</button>`).join('')}</div>` : '';
    const coverage = gb?.matches && (gb.usable < gb.matches || gb.cleanSheetEligible < gb.usable)
      ? `<small data-match-indicator-coverage ${mode === 'goalkeeper' ? '' : 'hidden'}>${gb.usable}/${gb.matches} matchs exploitables${gb.cleanSheetEligible < gb.usable ? ` · ${gb.cleanSheetEligible} pour les clean sheets` : ''}</small>` : '';
    const positions = Object.entries(stats.positionSeconds || {}).sort((a,b) => b[1] - a[1]);
    const maxPosition = Math.max(1, ...positions.map(([,seconds]) => Number(seconds) || 0));
    const history = (stats.history || []).map(row => `<tr><td>${esc(formatDate(row.date))}</td><td>${esc(row.opponent)}</td><td>${esc(row.matchTypeLabel || 'Non renseigné')}</td><td>${esc(row.score)}</td><td>${esc(formatDuration(row.seconds))}</td><td>${esc(Object.entries(row.positions || {}).sort((a,b) => b[1] - a[1]).map(([position,seconds]) => `${position} ${formatDuration(seconds)}`).join(' · ') || '-')}</td><td>${esc(row.but)}</td><td>${esc(row.passe)}</td><td>${esc(row.tirCadre)}</td><td>${esc(row.recup)}</td></tr>`);
    return `<div class="match-summary-kpis">
      <article><span>Matchs joués</span><b>${esc(stats.matches)}</b></article>
      <article><span>Temps total</span><b>${esc(formatDuration(stats.seconds))}</b></article>
      <article><span>Temps moyen</span><b>${esc(formatDuration(stats.averageSeconds))}</b></article>
      <article><span>Poste principal</span><b>${esc(stats.mainPosition || '-')}</b></article>
      <article class="match-summary-highlight"><span>Buts</span><b>${esc(stats.but || 0)}</b></article>
      <article class="match-summary-highlight"><span>Passes décisives</span><b>${esc(stats.passe || 0)}</b></article>
    </div>
    <div class="match-summary-grid">
      <section class="match-summary-block"><h3>Indicateurs cumulés</h3>${selector}<div class="match-action-grid">${matchActionCells(summary, mode)}</div>${coverage}</section>
      <section class="match-summary-block"><h3>Temps par poste</h3><div class="match-position-list">${positions.length ? positions.map(([position,seconds]) => `<div><b>${esc(position)}</b><span><i style="width:${Math.round((Number(seconds) || 0) / maxPosition * 100)}%"></i></span><strong>${esc(formatDuration(seconds))}</strong></div>`).join('') : '<div class="empty-state">Aucun temps par poste enregistré.</div>'}</div></section>
    </div>
    <section class="match-history"><h3>Détail par match</h3>${table(['Date','Adversaire','Type','Score','Temps','Postes','Buts','PD','Tirs C.','Récup.'], history, 'Aucun match sur cette période.')}</section>`;
  }
  function renderInjuryTable(rows=[]){
    const sorted = rows.slice().sort((a,b) => Filters.dateOf(b).localeCompare(Filters.dateOf(a))).slice(0,6);
    return table(['Date','Type','Statut'], sorted.map(row => `<tr><td>${esc(formatDate(row))}</td><td>${esc(row.injuryType || row.bodyZone || '-')}</td><td>${esc(row.status || row.availability || '-')}</td></tr>`), 'Aucune blessure sur cette période.');
  }
  function renderEvolution(summary){
    const items = [
      ['Présence', summary.kpis.presenceRate, '%'],
      ['Charge', summary.kpis.minutes, 'min'],
      ['VMI', summary.latest.vmi || 0, ''],
      ['CMJ', summary.latest.cmj || 0, '']
    ];
    const max = Math.max(1, ...items.map(([,value]) => Number(value) || 0));
    return `<div class="bar-list">${items.map(([label,value,suffix]) => bar(label, Number(value) || 0, max, suffix)).join('')}</div>`;
  }
  function renderEvents(rows=[], titleKey='type', valueKey='status'){
    function valueText(row){
      const value = row[valueKey] ?? row.note ?? row.tests ?? row.objectifs ?? '';
      return typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
    }
    return `<div class="timeline">${rows.slice().sort((a,b) => Filters.dateOf(b).localeCompare(Filters.dateOf(a))).slice(0,12).map(row => `<div class="event"><b>${esc(row[titleKey] || row.theme || row.testName || row.action || row.source || 'Donnée')}</b><small>${esc(formatDate(row))} · ${esc(valueText(row))}</small></div>`).join('')}</div>`;
  }
  function renderTechnicalTests(rows=[]){
    const labels = [
      ['max_pfp','Max pied fort','Maximum'],
      ['max_pfm','Max pied faible','Maximum'],
      ['max_alt','Max alterné','Maximum'],
      ['max_tete','Max tête','Maximum'],
      ['reg_pfp','Régularité pied fort','Régularité'],
      ['reg_pfm','Régularité pied faible','Régularité'],
      ['reg_alt','Régularité alterné','Régularité'],
      ['reg_tete','Régularité tête','Régularité'],
      ['mouv_pfp','Libre pied fort','Libre'],
      ['mouv_pfm','Libre pied faible','Libre'],
      ['mouv_alt','Libre alterné','Libre']
    ];
    function technicalValue(row={}, key){
      if(row.tests && row.tests[key] != null && row.tests[key] !== '') return Number(row.tests[key]);
      if((row.testName === key || row.testType === key) && row.value != null) return Number(row.value);
      return null;
    }
    function bestFor(key){
      return rows.reduce((best,row) => {
        const value = technicalValue(row, key);
        if(!Number.isFinite(value)) return best;
        if(!best || value > best.value) return {value, date:Filters.dateOf(row)};
        return best;
      }, null);
    }
    const highlights = labels.map(([key,label,group]) => ({key,label,group,...(bestFor(key) || {})})).filter(item => Number.isFinite(item.value)).slice(0,6);
    const sorted = rows.slice().sort((a,b) => Filters.dateOf(b).localeCompare(Filters.dateOf(a))).slice(0,10);
    const primaryKeys = ['max_pfp','max_pfm','max_alt','reg_pfp','reg_pfm','reg_alt','mouv_pfp','mouv_pfm','mouv_alt'];
    const labelMap = Object.fromEntries(labels.map(([key,label]) => [key,label]));
    return `<div class="technical-board">
      <div class="technical-summary">${highlights.map(item => `<div class="technical-score">
        <span>${esc(item.group)}</span>
        <b>${esc(item.value)}</b>
        <small>${esc(item.label)}${item.date ? ` · ${esc(formatDate(item.date))}` : ''}</small>
      </div>`).join('')}</div>
      <div class="table-wrap"><table class="data-table technical-table">
        <thead><tr><th>Date</th>${primaryKeys.map(key => `<th>${esc(labelMap[key])}</th>`).join('')}</tr></thead>
        <tbody>${sorted.map(row => `<tr><td><b>${esc(formatDate(row))}</b></td>${primaryKeys.map(key => {
          const value = technicalValue(row, key);
          return `<td>${Number.isFinite(value) ? esc(value) : '<span class="muted-dash">-</span>'}</td>`;
        }).join('')}</tr>`).join('')}</tbody>
      </table></div>
    </div>`;
  }
  const physicalLabels = {
    vma:{label:'VMA', unit:'km/h', direction:'high'},
    vmi:{label:'VMI', unit:'km/h', direction:'high'},
    illinois:{label:'Illinois', unit:'s', direction:'low'},
    v10s:{label:'10m', unit:'s', direction:'low'},
    v10kmh:{label:'10m', unit:'km/h', direction:'high'},
    v40s:{label:'40m', unit:'s', direction:'low'},
    v40kmh:{label:'40m', unit:'km/h', direction:'high'},
    cmj:{label:'CMJ', unit:'cm', direction:'high'}
  };
  function physicalValue(row={}, key){
    if(row.tests && row.tests[key] != null && row.tests[key] !== '') return Number(row.tests[key]);
    const metric = Array.isArray(row.metrics) ? row.metrics.find(item => item.type === key) : null;
    const value = metric ? Number(metric.result ?? metric.value) : NaN;
    return Number.isFinite(value) ? value : null;
  }
  function metricSummary(rows=[], key){
    const meta = physicalLabels[key];
    const values = rows
      .map(row => ({row, value:physicalValue(row, key), date:Filters.dateOf(row)}))
      .filter(item => Number.isFinite(item.value))
      .sort((a,b) => a.date.localeCompare(b.date));
    if(!values.length) return null;
    const latest = values[values.length - 1];
    const previous = values[values.length - 2] || null;
    const best = values.reduce((out, item) => {
      if(!out) return item;
      return meta.direction === 'low' ? (item.value < out.value ? item : out) : (item.value > out.value ? item : out);
    }, null);
    const average = values.reduce((sum, item) => sum + item.value, 0) / values.length;
    const diff = previous ? latest.value - previous.value : 0;
    const good = previous ? (meta.direction === 'low' ? diff < 0 : diff > 0) : false;
    return {meta, count:values.length, latest, previous, best, average, diff, trend:previous ? (diff === 0 ? 'stable' : (good ? 'progression' : 'régression')) : 'premier test'};
  }
  function formatMetric(value, unit){
    return `${Number(value).toLocaleString('fr-FR', {maximumFractionDigits:2})}${unit ? ' '+unit : ''}`;
  }
  function renderPhysicalTests(rows=[]){
    const summaries = Object.keys(physicalLabels).map(key => metricSummary(rows, key)).filter(Boolean);
    const history = rows.slice().sort((a,b) => Filters.dateOf(b).localeCompare(Filters.dateOf(a))).slice(0,8);
    return `<div class="physical-tests">
      <div class="metric-grid">${summaries.map(item => `<div class="metric-card">
        <h3>${esc(item.meta.label)}</h3>
        <div class="metric-main">${esc(formatMetric(item.latest.value, item.meta.unit))}</div>
        <div class="metric-row"><span>Meilleur</span><b>${esc(formatMetric(item.best.value, item.meta.unit))}</b></div>
        <div class="metric-row"><span>Moyenne</span><b>${esc(formatMetric(item.average, item.meta.unit))}</b></div>
        <div class="metric-row"><span>Progression</span><b>${esc(item.trend)}${item.previous ? ` (${esc(formatMetric(item.diff, item.meta.unit))})` : ''}</b></div>
      </div>`).join('')}</div>
      <div class="timeline">${history.map(row => {
        const entries = Object.entries(physicalLabels)
          .map(([key, meta]) => [meta, physicalValue(row, key)])
          .filter(([,value]) => Number.isFinite(value));
        const note = row.comment || row.commentaire || row.note || '';
        return `<div class="event technical-event"><div class="event-head"><b>${esc(formatDate(row))}</b><span class="mini-source">${esc(row.season || row.saison || row.source || 'Tests athlétiques')}</span></div><div class="chips">${entries.map(([meta,value]) => `<span class="chip">${esc(meta.label)} <strong>${esc(formatMetric(value, meta.unit))}</strong></span>`).join('')}${note ? `<span class="chip">${esc(note)}</span>` : ''}</div></div>`;
      }).join('')}</div>
    </div>`;
  }
  function renderSeasonCompare(rows, state){
    return `<section class="panel"><h2>Comparaison entre saisons</h2><div class="filter-grid"><div class="field"><label>Saison A</label><select id="compareSeasonA">${state.seasons.map(s => option(s,s,state.filters.compareSeasonA)).join('')}</select></div><div class="field"><label>Saison B</label><select id="compareSeasonB">${state.seasons.map(s => option(s,s,state.filters.compareSeasonB)).join('')}</select></div></div><table class="compare-table"><thead><tr><th>Indicateur</th><th>Saison A</th><th>Saison B</th><th>Tendance</th></tr></thead><tbody>${rows.map(row => `<tr><td>${esc(row.label)}</td><td>${esc(row.a)} ${esc(row.unit)}</td><td>${esc(row.b)} ${esc(row.unit)}</td><td class="${row.trend.className}">${esc(row.trend.label)} (${esc(row.trend.diff)})</td></tr>`).join('')}</tbody></table></section>`;
  }
  function renderPlayerCompare(rows, state){
    const selected = new Set(state.filters.comparePlayerIds || []);
    const candidates = filteredPlayers(state);
    return `<section class="panel"><h2>Comparaison entre joueuses</h2><div class="notice">Période utilisée : ${esc(Filters.periodFromState(state).label)}</div><div class="compare-picker">${candidates.map(p => `<label class="compare-choice"><input type="checkbox" data-compare-player value="${esc(p.playerId)}" ${selected.has(p.playerId) ? 'checked' : ''}> <span>${esc(Data.displayName(p))}</span></label>`).join('')}</div><table class="compare-table"><thead><tr><th>Joueuse</th><th>Présence</th><th>Charge</th><th>Matchs</th><th>Tests athlétiques</th><th>Blessures</th></tr></thead><tbody>${rows.length ? rows.map(row => `<tr><td>${esc(Data.displayName(row.player))}</td><td>${row.summary.kpis.presenceRate}%</td><td>${row.summary.kpis.minutes} min</td><td>${row.summary.kpis.matches}</td><td>${row.summary.physicalTests.length}</td><td>${row.summary.kpis.injuries}</td></tr>`).join('') : '<tr><td colspan="6">Sélectionne une ou plusieurs joueuses.</td></tr>'}</tbody></table></section>`;
  }
  global.PlayerProfileRender = {esc, renderControls, renderIdentity, renderKpis, renderOverview, renderMatchTypeFilter, renderMatchSummary, matchActionCells, renderEvents, renderTechnicalTests, renderPhysicalTests, renderSeasonCompare, renderPlayerCompare};
})(window);
