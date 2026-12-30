(function(global){
  const Filters = global.PlayerProfileFilters;
  const Data = global.PlayerProfileData;
  function n(value){ const out = Number(value); return Number.isFinite(out) ? out : 0; }
  function latest(rows=[]){ return rows.slice().sort((a,b) => Filters.dateOf(b).localeCompare(Filters.dateOf(a)))[0] || null; }
  function text(value){ return String(value ?? '').trim(); }
  function calculateBmi(heightCm, weightKg){
    const height = Number(heightCm || 0) / 100;
    const weight = Number(weightKg || 0);
    return height && weight ? Number((weight / (height * height)).toFixed(2)) : null;
  }
  function valueFrom(row={}, keys=[]){
    for(const key of keys){
      const value = row[key] ?? row.profile?.[key] ?? row.morphology?.[key] ?? row.measurements?.[key] ?? row.medicalProfile?.[key];
      if(value != null && text(value) !== '') return value;
    }
    return '';
  }
  function teamMatches(row={}, player={}){
    const rowTeamId = text(row.teamId || row.playerSnapshot?.teamId || row.profile?.teamId || row.morphology?.teamId || row.medicalProfile?.teamId);
    const playerTeamId = text(player.teamId || player.playerSnapshot?.teamId);
    return !rowTeamId || !playerTeamId || rowTeamId === playerTeamId;
  }
  function normalizeMedicalProfile(row={}, player={}){
    const explicitBmi = valueFrom(row, ['imc','bmi']);
    const heightCm = valueFrom(row, ['heightCm','tailleCm','taille','height']);
    const weightKg = valueFrom(row, ['weightKg','poidsKg','poids','weight']);
    const computed = calculateBmi(heightCm, weightKg);
    const value = Number(explicitBmi || computed);
    if(!Number.isFinite(value) || !teamMatches(row, player)) return null;
    return {
      value,
      heightCm,
      weightKg,
      teamId:text(row.teamId || row.profile?.teamId || row.playerSnapshot?.teamId || player.teamId),
      season:text(row.season || row.saison || row.profile?.season || row.medicalProfile?.season),
      date:text(row.measuredAt || row.date || row.updatedAtIso)
    };
  }
  function medicalProfileBmi(player={}, collections={}, state={}){
    const playerId = text(player.playerId || player.id);
    const rows = (collections.playerMeasurements || []).filter(row => text(row.playerId) === playerId);
    const normalized = rows.map(row => normalizeMedicalProfile(row, player)).filter(Boolean);
    return latest(normalized);
  }
  function countActions(events=[]){
    const out = {};
    events.forEach(row => {
      const key = String(row.action || row.type || row.eventType || 'Action').trim() || 'Action';
      out[key] = (out[key] || 0) + 1;
    });
    return out;
  }
  function normalizedName(value){
    return text(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  }
  function matchTypeOf(match={}){
    if(typeof Filters.matchTypeOf === 'function') return Filters.matchTypeOf(match);
    const raw = text(match.matchType || match.match_type).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if(['championship','championnat','league'].includes(raw)) return 'championship';
    if(['tournament','tournoi'].includes(raw)) return 'tournament';
    if(raw === 'futsal') return 'futsal';
    if(['friendly','amical','match amical'].includes(raw)) return 'friendly';
    return '';
  }
  function matchTypeLabel(match={}){
    return {championship:'Championnat', tournament:'Tournoi', futsal:'Futsal', friendly:'Match amical'}[matchTypeOf(match)] || 'Non renseigné';
  }
  function matchPlayer(match={}, player={}){
    const aliases = new Set((Data?.playerAliases?.(player) || [player.playerId, player.id, player.displayName, player.name]).map(text).filter(Boolean));
    const nameAliases = new Set([...aliases].map(normalizedName).filter(Boolean));
    for(const [playerName, raw] of Object.entries(match.players || {})){
      const row = raw || {};
      const ids = [row.playerId, row.playerSnapshot?.playerId].map(text).filter(Boolean);
      const names = [playerName, row.playerName, row.name, row.playerSnapshot?.playerName, row.playerSnapshot?.displayName].map(normalizedName).filter(Boolean);
      if(ids.some(id => aliases.has(id)) || names.some(name => nameAliases.has(name))) return {playerName, ...row};
    }
    return null;
  }
  function normalizedPositionSeconds(positionSeconds={}, totalSeconds=0){
    const rows = Object.entries(positionSeconds || {}).map(([position, seconds]) => [position, Math.max(0, n(seconds))]).filter(([,seconds]) => seconds > 0);
    const positionTotal = rows.reduce((total,[,seconds]) => total + seconds, 0);
    const target = Math.max(0, n(totalSeconds)) || positionTotal;
    const ratio = positionTotal > target && target > 0 ? target / positionTotal : 1;
    return Object.fromEntries(rows.map(([position,seconds]) => [position, Math.round(seconds * ratio)]));
  }
  function matchPerformance(player={}, matches=[]){
    const totals = {matches:0, seconds:0, but:0, passe:0, tirCadre:0, tirNonCadre:0, centre:0, progression:0, entree20:0, recup:0, duelWon:0, duelLost:0, positionSeconds:{}, history:[]};
    matches.forEach(match => {
      const stats = matchPlayer(match, player);
      if(!stats) return;
      const seconds = Math.max(0, n(stats.seconds || stats.playingSeconds || stats.tempsSecondes));
      const positions = normalizedPositionSeconds(stats.positionSeconds || stats.positions || {}, seconds);
      totals.matches += 1;
      totals.seconds += seconds;
      ['but','passe','tirCadre','tirNonCadre','centre','progression','entree20','recup','duelWon','duelLost'].forEach(key => { totals[key] += n(stats[key]); });
      Object.entries(positions).forEach(([position,value]) => { totals.positionSeconds[position] = (totals.positionSeconds[position] || 0) + value; });
      totals.history.push({
        matchId:match.matchId || match.id || '',
        date:Filters.dateOf(match),
        opponent:match.opponent || match.adversaire || 'Adversaire',
        matchType:matchTypeOf(match),
        matchTypeLabel:matchTypeLabel(match),
        score:`${n(match.scoreUs ?? match.goalsFor)}-${n(match.scoreThem ?? match.goalsAgainst)}`,
        seconds,
        positions,
        but:n(stats.but), passe:n(stats.passe), tirCadre:n(stats.tirCadre), recup:n(stats.recup)
      });
    });
    totals.averageSeconds = totals.matches ? Math.round(totals.seconds / totals.matches) : 0;
    totals.mainPosition = Object.entries(totals.positionSeconds).sort((a,b) => b[1] - a[1])[0]?.[0] || '-';
    totals.history.sort((a,b) => String(b.date).localeCompare(String(a.date)));
    return totals;
  }
  function matchCompletionConfirmed(match, events){
    if(match.matchEnded === false) return false;
    if(match.matchEnded === true) return true;
    const active = event => event && !event.deleted && !event.deletedAt && !event.obsolete && !event.supersededBy;
    const clock = event => {
      const parts = text(event.t).match(/^(\d+):([0-5]\d)$/);
      return parts ? Number(parts[1]) * 60 + Number(parts[2]) : null;
    };
    const latest = events.filter(active).reduce((time, event) => Math.max(time, n(event.ts)), 0);
    const last = events.filter(event => active(event) && n(event.ts) === latest);
    return latest > 0 && last.length === 1 && last.some(event => event.system === true
      && event.player === 'Match' && event.action === 'Fin du match'
      && clock(event) === Math.round(n(match.elapsed)));
  }
  function goalkeeperPerformance(player, matches, events){
    const total = {matches:0, seconds:0, usable:0, saves:0, goals:0, wide:0, cleanSheets:0, cleanSheetEligible:0};
    const eventsByMatch = new Map();
    for(const event of events){
      const id = text(event?.matchId);
      if(!id) continue;
      if(!eventsByMatch.has(id)) eventsByMatch.set(id, []);
      eventsByMatch.get(id).push(event);
    }
    const count = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()))
      && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
    for(const match of matches){
      const keeper = matchPlayer(match, player);
      if(!keeper) continue;
      const positions = keeper.positionSeconds || keeper.positions || {};
      const played = n(keeper.seconds ?? keeper.playingSeconds ?? keeper.tempsSecondes);
      const gb = normalizedPositionSeconds(positions, played).GB || 0;
      if(!gb) continue;
      total.matches++;
      total.seconds += gb;
      const elapsed = n(match.elapsed);
      if(Object.hasOwn(match, 'goalkeeperSummary')){
        const summary = match.goalkeeperSummary;
        const id = keeper.playerId || keeper.playerSnapshot?.playerId;
        const row = Array.isArray(summary?.keepers) && summary.keepers.find(item => item?.id === id);
        const opp = match.opp || match.opponent;
        if(!row || summary.version !== 1 || summary.revision !== match.revision ||
          summary.eventsRevision !== match.eventsRevision || summary.elapsed !== match.elapsed ||
          summary.score !== (match.scoreThem ?? null) || row.seconds !== gb ||
          ![row.saves, row.goals, row.wide].every(value => Number.isSafeInteger(value) && value >= 0) ||
          JSON.stringify(summary.totals) !== JSON.stringify([opp?.tirCadreAdv ?? null, opp?.tirNonCadreAdv ?? null, opp?.butAdv ?? null])) continue;
        if(summary.shotsComplete){
          total.usable++;
          total.saves += row.saves;
          total.goals += row.goals;
          total.wide += row.wide;
        }
        if(summary.finished && summary.goalsComplete && match.matchEnded !== false && elapsed > 0){
          total.cleanSheetEligible++;
          if(gb * 4 >= elapsed && row.goals === 0) total.cleanSheets++;
        }
        continue;
      }
      const otherPosition = Object.entries(positions).some(([position, seconds]) => position !== 'GB' && n(seconds) > 0);
      const otherKeeper = Object.entries(match.players || {}).some(([name, row]) =>
        name !== keeper.playerName && n((row?.positionSeconds || row?.positions)?.GB) > 0);
      if(elapsed <= 0 || played <= 0 || Math.abs(played - elapsed) > 1 ||
        Math.abs(n(positions.GB) - elapsed) > 1 || otherPosition || otherKeeper) continue;
      const opponent = match.opp || match.opponent;
      const saves = count(opponent?.tirCadreAdv);
      const goals = count(opponent?.butAdv);
      const wide = count(opponent?.tirNonCadreAdv);
      if(saves === null || goals === null || wide === null) continue;
      total.usable++;
      total.saves += saves;
      total.goals += goals;
      total.wide += wide;
      const score = count(match.scoreThem ?? match.goalsAgainst);
      const linked = eventsByMatch.get(text(match.matchId || match.id)) || [];
      if(score === goals && matchCompletionConfirmed(match, linked)){
        total.cleanSheetEligible++;
        if(goals === 0) total.cleanSheets++;
      }
    }
    return total;
  }
  function testValue(row={}, keys=[]){
    for(const key of keys){
      if(row.tests && row.tests[key] != null) return n(row.tests[key]);
      if(row[key] != null) return n(row[key]);
      if(row.testName === key || row.testType === key) return n(row.value);
    }
    return 0;
  }
  function attendanceStatus(row={}){
    return String(row.status || row.code || row.statusCode || '').trim().toUpperCase();
  }
  function isCountedAttendance(row={}){
    return !!attendanceStatus(row) && !['NC','NOT-CONVOKED','NON CONVOQUEE','NON CONVOQUÉE'].includes(attendanceStatus(row));
  }
  function isPresentAttendance(row={}){
    return ['P','PRESENT','PRÉSENT','PRESENTE','PRÉSENTE','R','RETARD','LATE'].includes(attendanceStatus(row));
  }
  function attendanceBreakdown(attendance=[], sessions=[]){
    const statusCounts = {
      present:0,
      late:0,
      absenceNonJustifiee:0,
      absenceJustifiee:0,
      malade:0,
      blessee:0,
      poleEspoir:0,
      selection:0,
      groupePro:0,
      autresAbsences:0
    };
    const sessionIds = new Set(sessions.map(row => String(row.sessionId || row.id || '')).filter(Boolean));
    const sessionsById = new Map(sessions.map(row => [String(row.sessionId || row.id || ''), row]));
    const teamIds = row => [row.teamId, ...(Array.isArray(row.teamIds) ? row.teamIds : [])].filter(Boolean);
    const attendanceBySession = new Map();
    const legacyMatches = new Map();
    attendance.forEach(row => {
      const sessionId = String(row.sessionId || row.sessionSnapshot?.sessionId || '').trim();
      if(sessionIds.size && !sessionIds.has(sessionId)){
        const legacy = /^presence-event-(.+)$/.exec(sessionId);
        if(!legacy) return;
        const canonicalId = `presence-session-${legacy[1]}`;
        const session = sessionsById.get(canonicalId);
        if(!session) return;
        const attendanceTeams = teamIds(row);
        const sessionTeams = teamIds(session);
        if(attendanceTeams.length && sessionTeams.length && !attendanceTeams.some(id => sessionTeams.includes(id))) return;
        legacyMatches.set(canonicalId, row);
        return;
      }
      if(sessionId) attendanceBySession.set(sessionId, row);
    });
    legacyMatches.forEach((row, id) => {
      if(!attendanceBySession.has(id)) attendanceBySession.set(id, row);
    });
    attendanceBySession.forEach(row => {
      const status = attendanceStatus(row);
      if(!isCountedAttendance(row)) return;
      if(['P','PRESENT','PRÉSENT','PRESENTE','PRÉSENTE'].includes(status)) statusCounts.present += 1;
      else if(['R','RETARD','LATE'].includes(status)){
        statusCounts.present += 1;
        statusCounts.late += 1;
      }else if(['A','ANJ','ABSENT','ABSENTE','ABSENCE NON JUSTIFIEE','ABSENCE NON JUSTIFIÉE'].includes(status)) statusCounts.absenceNonJustifiee += 1;
      else if(['AJ','EXCUSED','ABSENCE JUSTIFIEE','ABSENCE JUSTIFIÉE'].includes(status)) statusCounts.absenceJustifiee += 1;
      else if(['M','MALADE','SICK'].includes(status)) statusCounts.malade += 1;
      else if(['B','BLESSEE','BLESSÉE','INJURED'].includes(status)) statusCounts.blessee += 1;
      else if(['PO','POLE','PÔLE','PÔLE ESPOIR','POLE ESPOIR'].includes(status)) statusCounts.poleEspoir += 1;
      else if(['D','S','DISTRICT','SELECTION','SÉLECTION'].includes(status)) statusCounts.selection += 1;
      else if(['D2','GROUPE PRO','ENTRAINEMENT GROUPE PRO','ENTRAÎNEMENT GROUPE PRO'].includes(status)) statusCounts.groupePro += 1;
      else if(status) statusCounts.autresAbsences += 1;
    });
    const absenceTotal = statusCounts.absenceNonJustifiee
      + statusCounts.absenceJustifiee
      + statusCounts.malade
      + statusCounts.blessee
      + statusCounts.poleEspoir
      + statusCounts.selection
      + statusCounts.groupePro
      + statusCounts.autresAbsences;
    const totalCategorySessions = sessionIds.size || sessions.length;
    const nonConvokedSessions = [...attendanceBySession.values()].filter(row => ['NC','NOT-CONVOKED','NON CONVOQUEE','NON CONVOQUÉE'].includes(attendanceStatus(row))).length;
    const countedSessions = statusCounts.present + absenceTotal;
    const missingSessions = Math.max(0, totalCategorySessions - attendanceBySession.size);
    return {
      totalCategorySessions,
      countedSessions,
      nonConvokedSessions,
      missingSessions,
      presentSessions:statusCounts.present,
      lateSessions:statusCounts.late,
      absenceTotal,
      statusCounts,
      presenceRate:countedSessions ? Math.round((statusCounts.present / countedSessions) * 100) : 0
    };
  }
  function summarize(player, collections, state){
    const allAttendance = Filters.filterRows(collections.attendance, state);
    const attendance = allAttendance.filter(isCountedAttendance);
    const sessions = Filters.filterRows(collections.sessions, state);
    const matchEvents = Filters.filterRows(collections.matchEvents, state);
    const matches = typeof Filters.filterMatches === 'function'
      ? Filters.filterMatches(collections.matches || [], state)
      : Filters.filterRows(collections.matches || [], state);
    const technicalTests = Filters.filterRows(collections.technicalTests, state);
    const physicalTests = Filters.filterRows(collections.physicalTests, state);
    const injuries = Filters.filterRows(collections.injuries, state);
    const medical = Filters.filterRows([...(collections.injuryUpdates || []), ...(collections.medicalAppointments || []), ...(collections.rehabRoutines || []), ...(collections.medicalFollowUps || [])], state);
    const convocations = Filters.filterRows(collections.convocations || [], state);
    const individualReports = Filters.filterRows(collections.individualReports || [], state);
    const playerMeasurements = (collections.playerMeasurements || []).slice().sort((a,b)=>text(b.measuredAt).localeCompare(text(a.measuredAt)));
    const bmi = medicalProfileBmi(player, collections, state);
    const minutes = attendance.reduce((sum,row) => sum + n(row.minutes || row.duration || row.charge), 0);
    const latestPhysical = latest(physicalTests);
    const latestTechnical = latest(technicalTests);
    const actions = countActions(matchEvents);
    const matchSummary = matchPerformance(player, matches);
    const team = state.filters?.team;
    const keeperMatches = team ? matches.filter(match =>
      [match.team, match.teamSnapshot?.name, Data?.teamLabel?.(match), match.teamId,
        ...(Array.isArray(match.teamIds) ? match.teamIds : [])].includes(team)) : matches;
    const goalkeeper = goalkeeperPerformance(player, keeperMatches, collections.matchCompletionEvents || collections.matchEvents || []);
    goalkeeper.mainPosition = keeperMatches === matches ? matchSummary.mainPosition : matchPerformance(player, keeperMatches).mainPosition;
    const attendanceSummary = attendanceBreakdown(allAttendance, sessions);
    const linkedCounts = {
      presences:attendance.length,
      seances:sessions.length,
      matchs:matchSummary.matches,
      testsTechniques:technicalTests.length,
      testsAthletiques:physicalTests.length,
      blessures:injuries.length,
      suiviMedical:medical.length,
      convocations:convocations.length,
      bilansIndividuels:individualReports.length
    };
    return {
      player,
      attendance, sessions, matches, matchEvents, matchSummary, goalkeeper, technicalTests, physicalTests, playerMeasurements, injuries, medical, convocations, individualReports,
      linkedCounts,
      kpis:{
        presenceRate:attendanceSummary.presenceRate,
        sessions:attendanceSummary.totalCategorySessions,
        minutes,
        matches:matchSummary.matches,
        injuries:injuries.length,
        medical:medical.length,
        bmi:bmi?.value || null
      },
      attendanceSummary,
      medicalProfile:{
        bmi,
        hasBmi:!!bmi
      },
      latest:{
        physical:latestPhysical,
        technical:latestTechnical,
        vmi:testValue(latestPhysical || {}, ['vmi','VMI']),
        cmj:testValue(latestPhysical || {}, ['cmj','CMJ']),
        technicalScore:testValue(latestTechnical || {}, ['score','global','note'])
      },
      actions
    };
  }
  function trend(current=0, previous=0, lowerIsBetter=false){
    const diff = current - previous;
    const good = lowerIsBetter ? diff < 0 : diff > 0;
    return {diff, label:diff === 0 ? 'stable' : (good ? 'progression' : 'régression'), className:diff === 0 ? 'trend-flat' : (good ? 'trend-up' : 'trend-down')};
  }
  global.PlayerProfileStats = {n, latest, countActions, matchPlayer, normalizedPositionSeconds, matchPerformance, testValue, attendanceStatus, attendanceBreakdown, isCountedAttendance, isPresentAttendance, summarize, trend};
})(window);
