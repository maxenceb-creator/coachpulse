const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {initializeTestEnvironment, assertSucceeds, assertFails} = require('@firebase/rules-unit-testing');
const {Timestamp, collection, deleteDoc, deleteField, doc, documentId, getDoc, getDocs, limit, orderBy, query, runTransaction, serverTimestamp, setDoc, where, writeBatch} = require('firebase/firestore');

async function main() {
  const playerSnapshotScopedCollections = [
    'injuries', 'injuryUpdates', 'medicalAppointments', 'rehabRoutines', 'medicalFollowUps'
  ];
  const environment = await initializeTestEnvironment({
    projectId: 'demo-coachpulse-rules',
    firestore: {rules: fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8')}
  });
  try {
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'staff_members', 'coach'), {
        status: 'ACTIVE', role: 'COACH', permissionLevel: 'SAISIE',
        allowedModules: ['database', 'playerProfile', 'stats', 'presences', 'tests', 'medical'],
        authorizedTeamIds: ['U11']
      });
      await setDoc(doc(db, 'staff_members', 'reader'), {
        status: 'ACTIVE', role: 'LECTURE', permissionLevel: 'LECTEUR',
        allowedModules: ['database', 'playerProfile', 'stats', 'presences', 'tests', 'medical'],
        authorizedTeamIds: ['U11']
      });
      await setDoc(doc(db, 'staff_members', 'assistant'), {
        status: 'ACTIVE', role: 'ENTRAINEUR_ADJOINT', permissionLevel: 'SAISIE',
        allowedModules: ['players', 'presences'], authorizedTeamIds: ['U11']
      });
      await setDoc(doc(db, 'staff_members', 'statsAssistant'), {
        status: 'ACTIVE', role: 'ENTRAINEUR_ADJOINT', permissionLevel: 'SAISIE',
        allowedModules: ['stats'], authorizedTeamIds: ['U11']
      });
      await setDoc(doc(db, 'staff_members', 'realAssistant'), {
        status: 'ACTIVE', role: 'ENTRAINEUR_ADJOINT', permissionLevel: 'EDITEUR',
        allowedModules: [
          'stats', 'presences', 'tests', 'tests-athletiques',
          'methodologie', 'medical', 'playerProfile', 'teamProfile'
        ],
        authorizedTeamIds: ['team-u11-a'],
        teamIds: ['team-u11-a'],
        allowedTeamIds: ['team-u11-a']
      });
      await setDoc(doc(db, 'staff_members', 'foreignTeamStats'), {
        status: 'ACTIVE', role: 'ENTRAINEUR_ADJOINT', permissionLevel: 'EDITEUR',
        allowedModules: ['stats'], authorizedTeamIds: ['team-u13-a'],
        teamIds: ['team-u13-a'], allowedTeamIds: ['team-u13-a']
      });
      await setDoc(doc(db, 'staff_members', 'teamMedicalCoach'), {
        status: 'ACTIVE', role: 'ENTRAINEUR', permissionLevel: 'EDITEUR',
        allowedModules: ['medical', 'teamProfile'],
        authorizedTeamIds: ['team-u13-b'], teamIds: ['team-u13-b'], allowedTeamIds: ['team-u13-b']
      });
      await setDoc(doc(db, 'staff_members', 'profileCoach'), {
        status:'ACTIVE', role:'ENTRAINEUR', permissionLevel:'EDITEUR',
        allowedModules:['playerProfile', 'teamProfile', 'medical', 'stats', 'tests', 'presences'],
        authorizedTeamIds:['team-u13-a', 'team-u13-b'],
        teamIds:['team-u13-a', 'team-u13-b'], allowedTeamIds:['team-u13-a', 'team-u13-b']
      });
      await setDoc(doc(db, 'staff_members', 'editor'), {
        status: 'ACTIVE', role: 'RESPONSABLE', permissionLevel: 'EDITEUR',
        allowedModules: ['stats', 'presences', 'tests'], authorizedTeamIds: ['U11']
      });
      await setDoc(doc(db, 'staff_members', 'databaseEditor'), {
        status: 'ACTIVE', role: 'RESPONSABLE', permissionLevel: 'EDITEUR',
        allowedModules: ['database'], authorizedTeamIds: ['U11']
      });
      await setDoc(doc(db, 'staff_members', 'adminModuleEditor'), {
        status: 'ACTIVE', role: 'RESPONSABLE', permissionLevel: 'EDITEUR',
        allowedModules: ['admin'], authorizedTeamIds: ['U11']
      });
      await setDoc(doc(db, 'staff_members', 'editorNoModules'), {
        status: 'ACTIVE', role: 'RESPONSABLE', permissionLevel: 'EDITEUR'
      });
      await setDoc(doc(db, 'staff_members', 'editorEmptyModules'), {
        status: 'ACTIVE', role: 'RESPONSABLE', permissionLevel: 'EDITEUR', allowedModules: []
      });
      await setDoc(doc(db, 'staff_members', 'responsablePoleAdmin'), {
        status: 'ACTIVE', role: 'RESPONSABLE_POLE', permissionLevel: 'ADMIN'
      });
      await setDoc(doc(db, 'staff_members', 'trainerAdmin'), {
        status: 'ACTIVE', role: 'ENTRAINEUR', permissionLevel: 'ADMIN'
      });
      await setDoc(doc(db, 'staff_members', 'roleAdminNoLevel'), {
        status: 'ACTIVE', role: 'ADMIN'
      });
      await setDoc(doc(db, 'staff_members', 'noTests'), {
        status: 'ACTIVE', role: 'COACH', permissionLevel: 'SAISIE',
        allowedModules: ['presences'], authorizedTeamIds: ['U11']
      });
      await setDoc(doc(db, 'staff_members', 'admin'), {
        status: 'ACTIVE', role: 'ADMIN', permissionLevel: 'ADMIN'
      });
      await setDoc(doc(db, 'staff_members', 'limited'), {
        status: 'ACTIVE', role: 'COACH', permissionLevel: 'SAISIE',
        allowedModules: ['database', 'tests'], authorizedTeamIds: ['U11'], playerIds: ['pU11']
      });
      await setDoc(doc(db, 'staff_members', 'allPlayers'), {
        status: 'ACTIVE', role: 'COACH', permissionLevel: 'SAISIE',
        allowedModules: ['tests'], authorizedTeamIds: ['U11'],
        moduleScopes: {tests: {allPlayers: true}}
      });
      for (const moduleId of ['players', 'stats', 'teamProfile', 'playerProfile', 'tests', 'presences']) {
        await setDoc(doc(db, 'staff_members', `assistantAllPlayers-${moduleId}`), {
          status: 'ACTIVE', role: 'ENTRAINEUR_ADJOINT', permissionLevel: 'SAISIE',
          allowedModules: [moduleId], authorizedTeamIds: ['U11'],
          moduleScopes: {[moduleId]: {allPlayers: true}}
        });
      }
      await setDoc(doc(db, 'staff_members', 'assistantUnsupportedAllPlayers'), {
        status: 'ACTIVE', role: 'ENTRAINEUR_ADJOINT', permissionLevel: 'SAISIE',
        allowedModules: ['workload'], authorizedTeamIds: ['U11'],
        moduleScopes: {workload: {allPlayers: true}}
      });
      await setDoc(doc(db, 'staff_members', 'inactive'), {
        status: 'INACTIVE', role: 'ADMIN', permissionLevel: 'ADMIN'
      });
      await setDoc(doc(db, 'staff_members', 'selfMaintainer'), {
        status: 'ACTIVE', role: 'ENTRAINEUR', permissionLevel: 'SAISIE',
        email: 'self-maintainer@example.test', lastLoginAt: Timestamp.fromMillis(1),
        allowedModules: ['presences'], authorizedTeamIds: ['U11'],
        modulePermissions: {presences: 'write'}, moduleScopes: {presences: {allPlayers: false}}
      });
      for (const uid of [
        'selfRole', 'selfLevel', 'selfModules', 'selfAuthorizedTeams', 'selfTeamIds',
        'selfAllowedTeamIds', 'selfScopes', 'selfModulePermissions', 'selfUnknown',
        'selfPromotion', 'selfWrongEmail', 'selfWrongTimestamp', 'selfDeleteSensitive'
      ]) {
        await setDoc(doc(db, 'staff_members', uid), {
          status: 'ACTIVE', role: 'ENTRAINEUR', permissionLevel: 'SAISIE',
          email: `${uid}@example.test`, lastLoginAt: Timestamp.fromMillis(1),
          allowedModules: ['presences'], authorizedTeamIds: ['U11'],
          modulePermissions: {presences: 'write'}, moduleScopes: {presences: {allPlayers: false}}
        });
      }
      await setDoc(doc(db, 'staff_members', 'presenceBatchCoach'), {
        status: 'ACTIVE', role: 'ENTRAINEUR', permissionLevel: 'EDITEUR',
        allowedModules: ['presences'],
        authorizedTeamIds: ['team-u13-a'], teamIds: ['team-u13-a'], allowedTeamIds: ['team-u13-a']
      });
      for (const attendanceCount of [0, 1, 5, 10, 15, 20, 22]) {
        const sessionId = `presence-batch-${attendanceCount}`;
        await setDoc(doc(db, 'sessions', sessionId), {
          sessionId, teamId: 'team-u13-a', teamIds: ['team-u13-a'],
          source: 'Présences', createdFromPresenceModule: true, updatedBy: 'presenceBatchCoach'
        });
        for (let index = 1; index <= attendanceCount; index += 1) {
          const attendanceId = `presence-batch-${attendanceCount}-attendance-${index}`;
          await setDoc(doc(db, 'attendance', attendanceId), {
            attendanceId, sessionId, teamId: 'team-u13-a', teamIds: ['team-u13-a'], status: 'P'
          });
        }
      }
      await setDoc(doc(db, 'sessions', 'presence-batch-team-b'), {
        sessionId: 'presence-batch-team-b', teamId: 'team-u13-b', teamIds: ['team-u13-b'],
        source: 'Présences', createdFromPresenceModule: true
      });
      await setDoc(doc(db, 'sessions', 'presence-batch-legacy-owned'), {
        sessionId: 'presence-batch-legacy-owned', source: 'Présences',
        createdFromPresenceModule: true, updatedBy: 'presenceBatchCoach'
      });
      await setDoc(doc(db, 'sessions', 'presence-batch-legacy-other'), {
        sessionId: 'presence-batch-legacy-other', source: 'Présences',
        createdFromPresenceModule: true, updatedBy: 'otherCoach'
      });
      for (const teamId of ['U11', 'U13']) {
        await setDoc(doc(db, 'teams', teamId), {teamId, name:teamId});
        await setDoc(doc(db, 'players', `p${teamId}`), {playerId: `p${teamId}`, teamId, status: 'ACTIVE'});
        await setDoc(doc(db, 'matches', `m${teamId}`), {matchId: `m${teamId}`, teamId, revision: 0, eventsRevision: 0});
        await setDoc(doc(db, 'sessions', `s${teamId}`), {sessionId: `s${teamId}`, teamId, teamIds: [teamId], source: 'Présences', createdFromPresenceModule: true});
        await setDoc(doc(db, 'matchEvents', `e${teamId}`), {eventId: `e${teamId}`, matchId: `m${teamId}`, teamId, teamIds: [teamId]});
        await setDoc(doc(db, 'attendance', `a${teamId}`), {attendanceId: `a${teamId}`, sessionId: `s${teamId}`, teamId});
        await setDoc(doc(db, 'technicalTests', `t${teamId}`), {testId: `t${teamId}`, playerId: `p${teamId}`});
        await setDoc(doc(db, 'injuries', `i${teamId}`), {injuryId: `i${teamId}`, playerId: `p${teamId}`});
      }
      await setDoc(doc(db, 'matches', 'mTeamIdsOnly'), {matchId: 'mTeamIdsOnly', teamIds: ['U11']});
      await setDoc(doc(db, 'matchEvents', 'eTeamIdsOnly'), {
        eventId: 'eTeamIdsOnly', matchId: 'mTeamIdsOnly', teamIds: ['U11']
      });
      await setDoc(doc(db, 'matches', 'mHistorical'), {matchId:'mHistorical', teamId:'U11'});
      await setDoc(doc(db, 'matchEvents', 'eHistorical'), {eventId:'eHistorical', matchId:'mHistorical', teamId:'U11'});
      await setDoc(doc(db, 'matches', 'mHistoricalVersioned'), {matchId:'mHistoricalVersioned', teamId:'U11', revision:4});
      await setDoc(doc(db, 'matches', 'mHistoricalInvalid'), {matchId:'mHistoricalInvalid', teamId:'U11', revision:'4'});
      await setDoc(doc(db, 'matches', 'mHistoricalForeign'), {matchId:'mHistoricalForeign', teamId:'U13'});
      await setDoc(doc(db, 'matches', 'mAssistant'), {matchId:'mAssistant', teamId:'U11', revision:0, eventsRevision:0});
      await setDoc(doc(db, 'players', 'pDual'), {
        playerId: 'pDual', teamId: 'U13', teamIds: ['U13', 'U11'], status: 'ACTIVE'
      });
      await setDoc(doc(db, 'players', 'pTeamIdsOnly'), {
        playerId: 'pTeamIdsOnly', teamIds: ['U11'], status: 'ACTIVE'
      });
      await setDoc(doc(db, 'players', 'pRosterOnly'), {
        playerId: 'pRosterOnly', rosterTeamIds: ['U11'], status: 'ACTIVE'
      });
      await setDoc(doc(db, 'players', 'pSeveralScopes'), {
        playerId: 'pSeveralScopes', teamId: 'U11', teamIds: ['U11'], rosterTeamIds: ['U11'], status: 'ACTIVE'
      });
      await setDoc(doc(db, 'technicalTests', 'tDual'), {testId: 'tDual', playerId: 'pDual'});
      await setDoc(doc(db, 'players', 'pLegacy'), {playerId: 'pLegacy', teamId: 'U11', status: 'ACTIVE'});
      await setDoc(doc(db, 'sessions', 'sLegacy'), {sessionId: 'sLegacy', teamId: 'U11', source: 'Présences'});
      await setDoc(doc(db, 'attendance', 'aLegacy'), {attendanceId: 'aLegacy', sessionId: 'sLegacy'});
      await setDoc(doc(db, 'attendance', 'aDual'), {
        attendanceId: 'aDual', sessionId: 'sU11', playerId: 'pDual', teamId: 'U13', teamIds: ['U13', 'U11']
      });
      await setDoc(doc(db, 'teams', 'team-u11-a'), {teamId: 'team-u11-a', name: 'U11 A'});
      await setDoc(doc(db, 'teams', 'team-u13-a'), {teamId: 'team-u13-a', name: 'U13 A'});
      await setDoc(doc(db, 'players', 'real-team-id'), {
        playerId: 'real-team-id', teamId: 'team-u11-a', status: 'ACTIVE'
      });
      await setDoc(doc(db, 'players', 'real-team-ids'), {
        playerId: 'real-team-ids', teamIds: ['team-u11-a'], status: 'ACTIVE'
      });
      await setDoc(doc(db, 'players', 'real-roster-team-ids'), {
        playerId: 'real-roster-team-ids', rosterTeamIds: ['team-u11-a'], status: 'ACTIVE'
      });
      await setDoc(doc(db, 'players', 'real-history-mixed'), {
        playerId: 'real-history-mixed', teamId: 'team-u11-a', status: 'ACTIVE'
      });
      await setDoc(doc(db, 'matches', 'real-match'), {
        matchId: 'real-match', teamId: 'team-u11-a', teamIds: ['team-u11-a']
      });
      await setDoc(doc(db, 'matches', 'real-match-team-ids'), {
        matchId: 'real-match-team-ids', teamIds: ['team-u11-a']
      });
      await setDoc(doc(db, 'matchEvents', 'real-event'), {
        eventId: 'real-event', matchId: 'real-match', playerId: 'real-team-id',
        teamId: 'team-u11-a', teamIds: ['team-u11-a']
      });
      await setDoc(doc(db, 'sessions', 'real-session'), {
        sessionId: 'real-session', teamId: 'team-u11-a', teamIds: ['team-u11-a'],
        date: '2026-11-10', source: 'Présences', createdFromPresenceModule: true
      });
      await setDoc(doc(db, 'attendance', 'real-attendance'), {
        attendanceId: 'real-attendance', sessionId: 'real-session', playerId: 'real-team-id',
        teamId: 'team-u11-a', teamIds: ['team-u11-a']
      });
      await setDoc(doc(db, 'attendance', 'real-attendance-history'), {
        attendanceId: 'real-attendance-history', sessionId: 'real-session', playerId: 'real-history-mixed',
        teamId: 'team-u11-a'
      });
      await setDoc(doc(db, 'technicalTests', 'real-technical-test'), {
        testId: 'real-technical-test', playerId: 'real-team-id', teamId: 'team-u11-a'
      });
      await setDoc(doc(db, 'physicalTests', 'real-physical-test'), {
        testId: 'real-physical-test', playerId: 'real-team-id', teamId: 'team-u11-a', teamIds: ['team-u11-a']
      });
      await setDoc(doc(db, 'injuries', 'real-injury'), {
        injuryId: 'real-injury', playerId: 'real-team-id', teamId: 'team-u11-a', teamIds: ['team-u11-a']
      });
      for (const collectionName of playerSnapshotScopedCollections) {
        await setDoc(doc(db, collectionName, `${collectionName}-snapshot-team-allowed`), {
          playerSnapshot: {teamId: 'team-u11-a'}
        });
        await setDoc(doc(db, collectionName, `${collectionName}-snapshot-team-denied`), {
          playerSnapshot: {teamId: 'team-u13-a'}
        });
        await setDoc(doc(db, collectionName, `${collectionName}-snapshot-teams-allowed`), {
          playerSnapshot: {teamIds: ['team-u11-a', 'team-u19']}
        });
        await setDoc(doc(db, collectionName, `${collectionName}-snapshot-teams-denied`), {
          playerSnapshot: {teamIds: ['team-u13-a']}
        });
      }
      await setDoc(doc(db, 'injuries', 'snapshot-guard-no-snapshot'), {
        teamId: 'team-u11-a'
      });
      await setDoc(doc(db, 'injuries', 'snapshot-guard-empty-snapshot'), {
        teamId: 'team-u11-a', playerSnapshot: {}
      });
      await setDoc(doc(db, 'injuries', 'snapshot-guard-no-team-id'), {
        playerSnapshot: {teamIds: ['team-u11-a']}
      });
      await setDoc(doc(db, 'injuries', 'snapshot-guard-no-team-ids'), {
        playerSnapshot: {teamId: 'team-u11-a'}
      });
      await setDoc(doc(db, 'injuries', 'snapshot-guard-team-ids-wrong-type'), {
        teamId: 'team-u11-a', playerSnapshot: {teamIds: 'team-u11-a'}
      });
      await setDoc(doc(db, 'injuries', 'snapshot-guard-snapshot-wrong-type'), {
        teamId: 'team-u11-a', playerSnapshot: 'team-u11-a'
      });
      await setDoc(doc(db, 'injuries', 'snapshot-guard-foreign-team'), {
        teamId: 'team-u13-a', playerSnapshot: {}
      });
      for (const playerId of Array.from({length:10}, (_value, index) => `player-team-u13-b-${index + 1}`)) {
        await setDoc(doc(db, 'players', playerId), {playerId, teamId:'team-u13-b', teamIds:['team-u13-b'], status:'ACTIVE'});
      }
      await setDoc(doc(db, 'players', 'player-team-u16-a-1'), {
        playerId:'player-team-u16-a-1', teamId:'team-u16-a', teamIds:['team-u16-a'], status:'ACTIVE'
      });
      for (const collectionName of ['medicalFollowUps', 'rehabRoutines']) {
        await setDoc(doc(db, collectionName, `${collectionName}-team-u13-b-1`), {
          playerId:'player-team-u13-b-1', teamId:'team-u13-b', teamIds:['team-u13-b']
        });
        await setDoc(doc(db, collectionName, `${collectionName}-team-u13-b-2`), {
          playerId:'player-team-u13-b-2', teamId:'team-u13-b', teamIds:['team-u13-b']
        });
        await setDoc(doc(db, collectionName, `${collectionName}-team-u16-a-1`), {
          playerId:'player-team-u16-a-1', teamId:'team-u16-a', teamIds:['team-u16-a']
        });
      }
      await setDoc(doc(db, 'players', 'player-lila-ouadah-19-09-2014'), {
        playerId:'player-lila-ouadah-19-09-2014', teamId:'team-u13-a', teamIds:['team-u13-a', 'team-u13-b'], status:'ACTIVE'
      });
      await setDoc(doc(db, 'players', 'player-outside-u16'), {
        playerId:'player-outside-u16', teamId:'team-u16-a', teamIds:['team-u16-a'], status:'ACTIVE'
      });
      for (const collectionName of ['workloads', 'individualReports', 'convocations']) {
        await setDoc(doc(db, collectionName, `${collectionName}-lila`), {playerId:'player-lila-ouadah-19-09-2014'});
        await setDoc(doc(db, collectionName, `${collectionName}-outside`), {playerId:'player-outside-u16'});
      }
      await setDoc(doc(db, 'matches', 'match-team-u13-a-profile'), {matchId:'match-team-u13-a-profile', teamId:'team-u13-a', teamIds:['team-u13-a']});
      await setDoc(doc(db, 'matches', 'match-team-u13-b-profile'), {matchId:'match-team-u13-b-profile', teamId:'team-u13-b', teamIds:['team-u13-b']});
      await setDoc(doc(db, 'matches', 'match-team-u16-profile'), {matchId:'match-team-u16-profile', teamId:'team-u16-a', teamIds:['team-u16-a']});
      await setDoc(doc(db, 'technicalTests', 'tLegacy'), {testId: 'tLegacy', playerId: 'pLegacy'});
      await setDoc(doc(db, 'sessions', 'xlsx-2026-05-old'), {sessionId: 'xlsx-2026-05-old', teamId: 'U11', source: 'Import présence'});
      await setDoc(doc(db, 'players', 'pOrphan'), {playerId: 'pOrphan', status: 'ACTIVE'});
      await setDoc(doc(db, 'sessions', 'sOrphan'), {sessionId: 'sOrphan', source: 'Présences'});
      await setDoc(doc(db, 'sessions', 'sOwnedLegacy'), {sessionId: 'sOwnedLegacy', source: 'Présences', createdFromPresenceModule:true, updatedBy:'coach'});
      await setDoc(doc(db, 'sessions', 'sOwnedLegacyCross'), {sessionId: 'sOwnedLegacyCross', source: 'Présences', createdFromPresenceModule:true, updatedBy:'coach'});
      await setDoc(doc(db, 'sessions', 'sForeignLegacy'), {sessionId: 'sForeignLegacy', source: 'Présences', createdFromPresenceModule:true, updatedBy:'other-coach'});
      for (let sessionIndex = 1; sessionIndex <= 12; sessionIndex += 1) {
        const sessionId = `sVolume${sessionIndex}`;
        await setDoc(doc(db, 'sessions', sessionId), {
          sessionId, teamId: 'U11', teamIds: ['U11'], source: 'Présences', createdFromPresenceModule: true
        });
        for (let attendanceIndex = 1; attendanceIndex <= 3; attendanceIndex += 1) {
          const attendanceId = `aVolume${sessionIndex}-${attendanceIndex}`;
          await setDoc(doc(db, 'attendance', attendanceId), {
            attendanceId, sessionId, teamId: 'U11', teamIds: ['U11'], playerId: 'pU11'
          });
        }
      }
    });

    const db = environment.authenticatedContext('coach').firestore();
    if (process.env.RULES_MATCH_EVENT_LOAD) {
      const loadDb = environment.authenticatedContext('realAssistant').firestore();
      for (const count of process.env.RULES_MATCH_EVENT_LOAD.split(',').map(Number)) {
        const matchId = `load-match-${count}`;
        const batch = writeBatch(loadDb);
        batch.set(doc(loadDb, 'matches', matchId), {
          matchId, teamId:'team-u11-a', teamIds:['team-u11-a'],
          revision:1, eventsRevision:count > 0 ? 1 : 0, entryMode:'FULL_POST_MATCH'
        });
        for (let index = 0; index < count; index += 1) {
          const eventId = `load-event-${count}-${index}`;
          batch.set(doc(loadDb, 'matchEvents', eventId), {
            eventId, matchId, teamId:'team-u11-a', teamIds:['team-u11-a']
          });
        }
        try {
          await batch.commit();
          process.stdout.write(`MATCH_EVENT_LOAD ${count} PASS\n`);
        } catch (error) {
          process.stdout.write(`MATCH_EVENT_LOAD ${count} FAIL ${error.code || 'unknown'} ${String(error.message || '').includes('1000 expressions') ? 'EXPRESSION_LIMIT' : 'OTHER'}\n`);
        }
      }
      return;
    }
    if (process.env.RULES_MATCH_AUTHORIZED_READ_ONLY === '1') {
      process.stdout.write('Checking matches authorized read\n');
      await assertSucceeds(getDoc(doc(db, 'matches', 'mU11')));
      process.stdout.write('Match authorized read check passed\n');
      return;
    }
    for (const [collection, prefix] of [
      ['players', 'p'], ['matches', 'm'], ['sessions', 's'], ['matchEvents', 'e'],
      ['attendance', 'a'], ['technicalTests', 't'], ['injuries', 'i']
    ]) {
      process.stdout.write(`Checking ${collection} authorized read\n`);
      await assertSucceeds(getDoc(doc(db, collection, `${prefix}U11`)));
      process.stdout.write(`Checking ${collection} denied read\n`);
      await assertFails(getDoc(doc(db, collection, `${prefix}U13`)));
    }
    await assertSucceeds(getDoc(doc(db, 'players', 'pDual')));
    await assertSucceeds(getDoc(doc(db, 'technicalTests', 'tDual')));
    await assertFails(getDoc(doc(environment.unauthenticatedContext().firestore(), 'players', 'pU11')));
    await assertFails(getDoc(doc(db, 'unexpected', 'record')));
    const readerDb = environment.authenticatedContext('reader').firestore();
    const assistantDb = environment.authenticatedContext('assistant').firestore();
    const statsAssistantDb = environment.authenticatedContext('statsAssistant').firestore();
    const realAssistantDb = environment.authenticatedContext('realAssistant').firestore();
    const foreignTeamStatsDb = environment.authenticatedContext('foreignTeamStats').firestore();
    const editorDb = environment.authenticatedContext('editor').firestore();
    const databaseEditorDb = environment.authenticatedContext('databaseEditor').firestore();
    const adminModuleEditorDb = environment.authenticatedContext('adminModuleEditor').firestore();
    const editorNoModulesDb = environment.authenticatedContext('editorNoModules').firestore();
    const editorEmptyModulesDb = environment.authenticatedContext('editorEmptyModules').firestore();
    const responsablePoleAdminDb = environment.authenticatedContext('responsablePoleAdmin').firestore();
    const trainerAdminDb = environment.authenticatedContext('trainerAdmin').firestore();
    const roleAdminNoLevelDb = environment.authenticatedContext('roleAdminNoLevel').firestore();
    const noTestsDb = environment.authenticatedContext('noTests').firestore();
    const adminDb = environment.authenticatedContext('admin').firestore();
    const limitedDb = environment.authenticatedContext('limited').firestore();
    const allPlayersDb = environment.authenticatedContext('allPlayers').firestore();
    const unsupportedAllPlayersDb = environment.authenticatedContext('assistantUnsupportedAllPlayers').firestore();
    const inactiveDb = environment.authenticatedContext('inactive').firestore();
    const selfMaintainerDb = environment.authenticatedContext('selfMaintainer', {
      email: 'self-maintainer@example.test'
    }).firestore();
    const presenceBatchDb = environment.authenticatedContext('presenceBatchCoach').firestore();
    process.stdout.write('Checking legacy archive atomicity and isolation\n');
    const archiveDb = environment.authenticatedContext('archiveOwner').firestore();
    const archiveCommonRef = doc(archiveDb, 'coachpulse_common_base', 'archiveOwner');
    await assertSucceeds(setDoc(archiveCommonRef, {items:{coachStatsV13Rows:'historical', current:'kept'}}));
    await assertFails(setDoc(archiveCommonRef, {items:{current:'kept'}}));
    const archiveId = 'a'.repeat(64), sourceHash = 'b'.repeat(64);
    const archiveManifestRef = doc(archiveDb, 'coachpulse_legacy_archives', 'archiveOwner', 'manifests', archiveId);
    const archiveChunkRef = doc(archiveDb, 'coachpulse_legacy_archives', 'archiveOwner', 'manifests', archiveId, 'chunks', '000');
    const archiveBatch = writeBatch(archiveDb);
    archiveBatch.set(archiveManifestRef, {
      archiveId, uid:'archiveOwner', key:'coachStatsV13Rows', formatVersion:1,
      algorithm:'SHA-256', encoding:'tagged-json/base64', immutable:true,
      sourceSha256:sourceHash, sourceByteLength:10, chunkCount:1, chunkBytes:262144
    });
    archiveBatch.set(archiveChunkRef, {
      archiveId, uid:'archiveOwner', formatVersion:1, immutable:true,
      index:0, byteLength:10, sha256:'c'.repeat(64), data:'aGlzdG9yaWNhbA=='
    });
    archiveBatch.update(archiveCommonRef, {
      items:{current:'kept'}, legacyArchives:{coachStatsV13Rows:{archiveId, sourceSha256:sourceHash, formatVersion:1}}
    });
    await assertSucceeds(archiveBatch.commit());
    await assertFails(setDoc(archiveCommonRef, {items:{current:'kept'}}));
    await assertFails(setDoc(archiveCommonRef, {items:{current:'kept', coachStatsV13Rows:'old-pwa'}, legacyArchives:{coachStatsV13Rows:{archiveId, sourceSha256:sourceHash, formatVersion:1}}}));
    await assertFails(setDoc(archiveManifestRef, {sourceByteLength:11}, {merge:true}));
    await assertFails(deleteDoc(archiveManifestRef));
    await assertFails(deleteDoc(archiveCommonRef));
    const foreignArchiveDb = environment.authenticatedContext('archiveForeign').firestore();
    await assertFails(getDoc(doc(foreignArchiveDb, 'coachpulse_legacy_archives', 'archiveOwner', 'manifests', archiveId)));

    await environment.withSecurityRulesDisabled(async context => {
      const transactionDb = context.firestore(), uid = 'archiveReadBeforeWrite';
      const commonRef = doc(transactionDb, 'coachpulse_common_base', uid);
      const missingRef = doc(transactionDb, 'coachpulse_legacy_archives', uid, 'manifests', '3'.repeat(64));
      const existingRef = doc(transactionDb, 'coachpulse_legacy_archives', uid, 'manifests', '4'.repeat(64));
      const existingChunks = [0, 1].map(index => doc(transactionDb, 'coachpulse_legacy_archives', uid, 'manifests', '4'.repeat(64), 'chunks', String(index).padStart(3, '0')));
      await setDoc(commonRef, {items:{coachStatsV170:'first-source', coachStatsV13Rows:'second-source', current:'kept'}});
      await setDoc(existingRef, {archiveId:'4'.repeat(64), uid, key:'coachStatsV13Rows', chunkCount:2});
      await Promise.all(existingChunks.map((chunkRef, index) => setDoc(chunkRef, {index, data:index ? 'ZA==' : 'YQ=='})));

      let orderingError;
      try{
        await runTransaction(transactionDb, async transaction => {
          assert.equal((await transaction.get(missingRef)).exists(), false);
          transaction.set(missingRef, {archiveId:'3'.repeat(64), uid, key:'coachStatsV170', chunkCount:1});
          await transaction.get(existingRef);
        });
      }catch(error){ orderingError = error; }
      assert.ok(orderingError, 'L’émulateur doit reproduire le get() interdit après le premier set().');
      assert.equal((await getDoc(missingRef)).exists(), false, 'La transaction refusée ne doit rien écrire.');
      assert.equal((await getDoc(commonRef)).data().items.coachStatsV170, 'first-source', 'La transaction refusée ne doit retirer aucune donnée.');

      await runTransaction(transactionDb, async transaction => {
        const missing = await transaction.get(missingRef);
        const existing = await transaction.get(existingRef);
        const chunks = [];
        for(const chunkRef of existingChunks) chunks.push(await transaction.get(chunkRef));
        assert.equal(missing.exists(), false);
        assert.equal(existing.exists(), true);
        assert.ok(chunks.every(chunk => chunk.exists()));
        transaction.set(missingRef, {archiveId:'3'.repeat(64), uid, key:'coachStatsV170', chunkCount:1});
        transaction.set(doc(transactionDb, 'coachpulse_legacy_archives', uid, 'manifests', '3'.repeat(64), 'chunks', '000'), {index:0, data:'Yg=='});
        transaction.update(commonRef, {items:{current:'kept'}});
      });
      assert.deepEqual((await getDoc(commonRef)).data().items, {current:'kept'});
    });

    const archiveFixture = async ({uid, keys, chunkCounts, expectedSuccess=true}) => {
      const fixtureDb = environment.authenticatedContext(uid).firestore();
      const commonRef = doc(fixtureDb, 'coachpulse_common_base', uid);
      const initialItems = {current:'kept'};
      keys.forEach(key => { initialItems[key] = `legacy-${key}`; });
      await assertSucceeds(setDoc(commonRef, {items:initialItems}));
      const batch = writeBatch(fixtureDb), refs = {}, nextItems = {current:'kept'};
      keys.forEach((key, archiveIndex) => {
        const id = String(archiveIndex + 1).repeat(64).slice(0, 64);
        const hash = String(archiveIndex + 6).repeat(64).slice(0, 64);
        refs[key] = {archiveId:id, sourceSha256:hash, formatVersion:1};
        batch.set(doc(fixtureDb, 'coachpulse_legacy_archives', uid, 'manifests', id), {
          archiveId:id, uid, key, formatVersion:1, algorithm:'SHA-256', encoding:'tagged-json/base64', immutable:true,
          sourceSha256:hash, sourceByteLength:chunkCounts[archiveIndex], chunkCount:chunkCounts[archiveIndex], chunkBytes:262144
        });
        for(let index=0; index<chunkCounts[archiveIndex]; index+=1){
          batch.set(doc(fixtureDb, 'coachpulse_legacy_archives', uid, 'manifests', id, 'chunks', String(index).padStart(3, '0')), {
            archiveId:id, uid, formatVersion:1, immutable:true, index, byteLength:1, sha256:'c'.repeat(64), data:'YQ=='
          });
        }
      });
      batch.update(commonRef, {items:nextItems, legacyArchives:refs});
      if(expectedSuccess) await assertSucceeds(batch.commit());
      else {
        await assertFails(batch.commit());
        assert.deepEqual((await getDoc(commonRef)).data().items, initialItems, 'Un refus ne doit jamais retirer les clés sources.');
      }
      return {fixtureDb,commonRef,refs};
    };

    await archiveFixture({uid:'archiveOneChunk', keys:['coachStatsV13Rows'], chunkCounts:[1]});
    await archiveFixture({uid:'archiveTwoChunks', keys:['coachStatsV13Rows'], chunkCounts:[2]});
    await archiveFixture({uid:'archiveFourChunks', keys:['coachStatsV13Rows'], chunkCounts:[4]});
    await archiveFixture({uid:'archiveTwoArchives', keys:['coachStatsV13Rows','coachStatsV170'], chunkCounts:[1,1]});
    await archiveFixture({
      uid:'archiveAccessLimit',
      keys:['coachStatsV13Rows','coachStatsV170','presenceSeanceV3_6_Excel','coachpulse:athleticTests','coachpulse:technicalPlayerFootHints'],
      chunkCounts:[4,4,4,4,4],
      expectedSuccess:false
    });

    const sixteenDb = environment.authenticatedContext('archiveSixteenChunks').firestore();
    const sixteenManifest = doc(sixteenDb, 'coachpulse_legacy_archives', 'archiveSixteenChunks', 'manifests', 'd'.repeat(64));
    await assertFails(setDoc(sixteenManifest, {
      archiveId:'d'.repeat(64), uid:'archiveSixteenChunks', key:'coachStatsV13Rows', formatVersion:1,
      algorithm:'SHA-256', encoding:'tagged-json/base64', immutable:true,
      sourceSha256:'e'.repeat(64), sourceByteLength:16, chunkCount:16, chunkBytes:262144
    }));

    const missingDb = environment.authenticatedContext('archiveMissingChunk').firestore();
    const missingCommon = doc(missingDb, 'coachpulse_common_base', 'archiveMissingChunk');
    await assertSucceeds(setDoc(missingCommon, {items:{coachStatsV13Rows:'source'}}));
    const missingBatch = writeBatch(missingDb), missingId = 'e'.repeat(64), missingHash = 'f'.repeat(64);
    missingBatch.set(doc(missingDb, 'coachpulse_legacy_archives', 'archiveMissingChunk', 'manifests', missingId), {
      archiveId:missingId, uid:'archiveMissingChunk', key:'coachStatsV13Rows', formatVersion:1,
      algorithm:'SHA-256', encoding:'tagged-json/base64', immutable:true,
      sourceSha256:missingHash, sourceByteLength:2, chunkCount:2, chunkBytes:262144
    });
    missingBatch.set(doc(missingDb, 'coachpulse_legacy_archives', 'archiveMissingChunk', 'manifests', missingId, 'chunks', '000'), {
      archiveId:missingId, uid:'archiveMissingChunk', formatVersion:1, immutable:true, index:0, byteLength:1, sha256:'a'.repeat(64), data:'YQ=='
    });
    missingBatch.update(missingCommon, {items:{}, legacyArchives:{coachStatsV13Rows:{archiveId:missingId,sourceSha256:missingHash,formatVersion:1}}});
    await assertFails(missingBatch.commit());
    assert.equal((await getDoc(missingCommon)).data().items.coachStatsV13Rows, 'source');

    await environment.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore(), uid = 'archiveIncompleteExisting', id = '1'.repeat(64);
      await setDoc(doc(adminDb, 'coachpulse_common_base', uid), {items:{coachStatsV13Rows:'source'}});
      await setDoc(doc(adminDb, 'coachpulse_legacy_archives', uid, 'manifests', id), {
        archiveId:id, uid, key:'coachStatsV13Rows', formatVersion:1, algorithm:'SHA-256', encoding:'tagged-json/base64', immutable:true,
        sourceSha256:'2'.repeat(64), sourceByteLength:2, chunkCount:2, chunkBytes:262144
      });
      await setDoc(doc(adminDb, 'coachpulse_legacy_archives', uid, 'manifests', id, 'chunks', '000'), {
        archiveId:id, uid, formatVersion:1, immutable:true, index:0, byteLength:1, sha256:'3'.repeat(64), data:'YQ=='
      });
    });
    const incompleteDb = environment.authenticatedContext('archiveIncompleteExisting').firestore();
    const incompleteCommon = doc(incompleteDb, 'coachpulse_common_base', 'archiveIncompleteExisting');
    await assertFails(setDoc(incompleteCommon, {items:{}, legacyArchives:{coachStatsV13Rows:{archiveId:'1'.repeat(64),sourceSha256:'2'.repeat(64),formatVersion:1}}}));
    assert.equal((await getDoc(incompleteCommon)).data().items.coachStatsV13Rows, 'source');

    const compatible = await archiveFixture({uid:'archiveCompatibility', keys:['coachStatsV13Rows'], chunkCounts:[1]});
    await assertSucceeds(setDoc(compatible.commonRef, {items:{current:'ordinary', another:true}, legacyArchives:compatible.refs}));
    await assertFails(setDoc(compatible.commonRef, {items:{current:'old-client-no-field'}}));
    await assertFails(setDoc(compatible.commonRef, {items:{current:'old-full', coachStatsV13Rows:'reintroduced'}}));
    await assertFails(setDoc(compatible.commonRef, {items:{current:'reintroduced', coachStatsV13Rows:'old'}, legacyArchives:compatible.refs}));
    await assertFails(setDoc(compatible.commonRef, {items:{current:'modified-ref'}, legacyArchives:{coachStatsV13Rows:{...compatible.refs.coachStatsV13Rows,sourceSha256:'0'.repeat(64)}}}));
    await assertFails(deleteDoc(compatible.commonRef));
    const noArchiveDb = environment.authenticatedContext('archiveNoReferences').firestore();
    const noArchiveRef = doc(noArchiveDb, 'coachpulse_common_base', 'archiveNoReferences');
    await assertSucceeds(setDoc(noArchiveRef, {items:{current:'old-client'}}));
    await assertSucceeds(setDoc(noArchiveRef, {items:{current:'old-client-updated'}}));
    const fakeReferenceDb = environment.authenticatedContext('freshWithFakeReference').firestore();
    await assertFails(setDoc(doc(fakeReferenceDb, 'coachpulse_common_base', 'freshWithFakeReference'), {items:{}, legacyArchives:{coachStatsV13Rows:{archiveId:'a'.repeat(64),sourceSha256:'b'.repeat(64),formatVersion:1}}}));
    process.stdout.write('Legacy archive guards passed\n');
    process.stdout.write('Checking staff privilege-escalation guards\n');
    const selfProvisionCases = [
      ['selfNoProfile', {role:'ENTRAINEUR', permissionLevel:'LECTEUR', status:'ACTIVE'}],
      ['selfEditorAdmin', {role:'ENTRAINEUR', permissionLevel:'EDITEUR', status:'ACTIVE', allowedModules:['admin']}],
      ['selfNoModules', {role:'ENTRAINEUR', permissionLevel:'SAISIE', status:'ACTIVE'}],
      ['selfArbitraryTeams', {role:'ENTRAINEUR', permissionLevel:'SAISIE', status:'ACTIVE', authorizedTeamIds:['team-arbitrary']}]
    ];
    for (const [uid, profile] of selfProvisionCases) {
      const selfProvisionDb = environment.authenticatedContext(uid, {email:`${uid}@example.test`}).firestore();
      await assertFails(setDoc(doc(selfProvisionDb, 'staff_members', uid), {
        uid, email:`${uid}@example.test`, ...profile
      }));
    }
    const assertSelfUpdateFails = async (uid, patch) => {
      const selfDb = environment.authenticatedContext(uid, {email:`${uid}@example.test`}).firestore();
      await assertFails(setDoc(doc(selfDb, 'staff_members', uid), patch, {merge:true}));
    };
    await assertSelfUpdateFails('selfRole', {role:'ADMIN'});
    await assertSelfUpdateFails('selfLevel', {permissionLevel:'ADMIN'});
    await assertSelfUpdateFails('selfModules', {allowedModules:['admin']});
    await assertSelfUpdateFails('selfAuthorizedTeams', {authorizedTeamIds:['team-arbitrary']});
    await assertSelfUpdateFails('selfTeamIds', {teamIds:['team-arbitrary']});
    await assertSelfUpdateFails('selfAllowedTeamIds', {allowedTeamIds:['team-arbitrary']});
    await assertSelfUpdateFails('selfScopes', {moduleScopes:{admin:{allPlayers:true}}});
    await assertSelfUpdateFails('selfModulePermissions', {modulePermissions:{admin:'write'}});
    await assertSelfUpdateFails('selfUnknown', {unknownPrivilege:true});
    await assertSelfUpdateFails('selfPromotion', {role:'ADMIN', permissionLevel:'ADMIN'});
    await assertSelfUpdateFails('selfDeleteSensitive', {allowedModules:deleteField()});
    await assertSelfUpdateFails('selfWrongEmail', {email:'other@example.test', lastLoginAt:Timestamp.fromMillis(2)});
    await assertSelfUpdateFails('selfWrongTimestamp', {email:'selfWrongTimestamp@example.test', lastLoginAt:'not-a-timestamp'});
    await assertSucceeds(setDoc(doc(selfMaintainerDb, 'staff_members', 'selfMaintainer'), {
      email:'self-maintainer@example.test', lastLoginAt:Timestamp.fromMillis(2)
    }, {merge:true}));
    await assertFails(setDoc(doc(adminModuleEditorDb, 'staff_members', 'managedByEditor'), {
      role:'ENTRAINEUR', permissionLevel:'LECTEUR', status:'ACTIVE'
    }));
    await assertFails(setDoc(doc(editorNoModulesDb, 'staff_members', 'managedByEditorNoModules'), {
      role:'ENTRAINEUR', permissionLevel:'LECTEUR', status:'ACTIVE'
    }));
    await assertFails(setDoc(doc(editorEmptyModulesDb, 'staff_members', 'managedByEditorEmptyModules'), {
      role:'ENTRAINEUR', permissionLevel:'LECTEUR', status:'ACTIVE'
    }));
    await assertFails(setDoc(doc(roleAdminNoLevelDb, 'staff_members', 'managedByHistoricalRole'), {
      role:'ENTRAINEUR', permissionLevel:'LECTEUR', status:'ACTIVE'
    }));
    await assertFails(setDoc(doc(inactiveDb, 'staff_members', 'managedByInactiveAdmin'), {
      role:'ENTRAINEUR', permissionLevel:'LECTEUR', status:'ACTIVE'
    }));
    await assertSucceeds(setDoc(doc(adminDb, 'staff_members', 'managedByStrictAdmin'), {
      role:'ENTRAINEUR', permissionLevel:'LECTEUR', status:'ACTIVE'
    }));
    await assertSucceeds(setDoc(doc(adminDb, 'staff_members', 'managedByStrictAdmin'), {
      role:'ENTRAINEUR', permissionLevel:'SAISIE', status:'ACTIVE', allowedModules:['presences']
    }));
    await assertSucceeds(setDoc(doc(responsablePoleAdminDb, 'staff_members', 'managedByResponsablePoleAdmin'), {
      role:'ENTRAINEUR', permissionLevel:'LECTEUR', status:'ACTIVE'
    }));
    await assertSucceeds(setDoc(doc(trainerAdminDb, 'staff_members', 'managedByResponsablePoleAdmin'), {
      role:'ENTRAINEUR_ADJOINT', permissionLevel:'SAISIE', status:'ACTIVE', allowedModules:['presences']
    }));
    for (const attendanceCount of [0, 1, 5, 10, 15, 20, 22]) {
      const sessionId = `presence-batch-${attendanceCount}`;
      const batch = writeBatch(presenceBatchDb);
      batch.set(doc(presenceBatchDb, 'sessions', sessionId), {
        teamId: 'team-u13-a', teamIds: ['team-u13-a'], source: 'Présences',
        createdFromPresenceModule: true, updatedBy: 'presenceBatchCoach', diagnosticRun: attendanceCount
      }, {merge: true});
      for (let index = 1; index <= attendanceCount; index += 1) {
        batch.set(doc(presenceBatchDb, 'attendance', `presence-batch-${attendanceCount}-attendance-${index}`), {
          teamId: 'team-u13-a', teamIds: ['team-u13-a'], status: 'P', diagnosticRun: attendanceCount
        }, {merge: true});
      }
      await assertSucceeds(batch.commit());
      process.stdout.write(`PRESENCE_BATCH_FIXED 1+${attendanceCount} PASS\n`);
    }
    await assertFails(setDoc(doc(presenceBatchDb, 'sessions', 'presence-batch-team-b'), {diagnosticDenied: true}, {merge: true}));
    await assertFails(setDoc(doc(presenceBatchDb, 'sessions', 'presence-batch-team-b'), {
      teamId: 'team-u13-a', teamIds: ['team-u13-a'], diagnosticRecovery: true
    }, {merge: true}));
    await assertFails(setDoc(doc(presenceBatchDb, 'sessions', 'presence-batch-legacy-other'), {
      teamId: 'team-u13-a', teamIds: ['team-u13-a']
    }, {merge: true}));
    await assertFails(setDoc(doc(presenceBatchDb, 'sessions', 'presence-batch-legacy-owned'), {
      teamId: 'team-u13-b', teamIds: ['team-u13-b']
    }, {merge: true}));
    await assertSucceeds(setDoc(doc(presenceBatchDb, 'sessions', 'presence-batch-legacy-owned'), {
      teamId: 'team-u13-a', teamIds: ['team-u13-a']
    }, {merge: true}));
    process.stdout.write('PRESENCE_BATCH_SECURITY_GUARDS PASS\n');
    process.stdout.write('Checking dashboard team synchronization scope\n');
    await assertSucceeds(getDocs(collection(adminDb, 'teams')));
    await assertSucceeds(getDocs(query(collection(db, 'teams'), where(documentId(), 'in', ['U11']))));
    await assertFails(getDocs(collection(db, 'teams')));
    await assertFails(getDocs(query(collection(db, 'teams'), where(documentId(), 'in', ['U13']))));
    process.stdout.write('Checking assistant attendance query scope at realistic volume\n');
    const authorizedSessionIds = new Set(['sU11', ...Array.from({length:12}, (_, index) => `sVolume${index + 1}`)]);
    const [assistantAttendanceByTeamId, assistantAttendanceByTeamIds] = await Promise.all([
      assertSucceeds(getDocs(query(collection(assistantDb, 'attendance'), where('teamId', 'in', ['U11'])))),
      assertSucceeds(getDocs(query(collection(assistantDb, 'attendance'), where('teamIds', 'array-contains-any', ['U11']))))
    ]);
    const scopedAttendance = new Map();
    for (const result of [assistantAttendanceByTeamId, assistantAttendanceByTeamIds]) result.forEach(snapshot => {
      if (authorizedSessionIds.has(snapshot.data().sessionId)) scopedAttendance.set(snapshot.id, snapshot.data());
    });
    assert.equal(scopedAttendance.size, 38);
    assert.equal([...scopedAttendance.values()].every(row => authorizedSessionIds.has(row.sessionId)), true);
    await assertFails(getDocs(query(collection(assistantDb, 'attendance'), where('teamId', 'in', ['U13']))));
    await assertFails(getDocs(query(collection(assistantDb, 'attendance'), where('teamIds', 'array-contains-any', ['U13']))));
    await assertFails(getDocs(query(collection(assistantDb, 'attendance'), where('teamId', 'in', ['U11', 'U13']))));
    await assertFails(getDocs(query(collection(assistantDb, 'attendance'), where('teamIds', 'array-contains-any', ['U11', 'U13']))));
    process.stdout.write('Checking assistant historical player scope formats\n');
    const assistantPlayers = await assertSucceeds(getDocs(query(
      collection(assistantDb, 'players'),
      where('teamId', 'in', ['U11'])
    )));
    assert.deepEqual(assistantPlayers.docs.map(snapshot => snapshot.id).sort(), ['pLegacy', 'pSeveralScopes', 'pU11']);
    const assistantPlayersByTeamIds = await assertSucceeds(getDocs(query(collection(assistantDb, 'players'), where('teamIds', 'array-contains-any', ['U11']))));
    assert.deepEqual(assistantPlayersByTeamIds.docs.map(snapshot => snapshot.id).sort(), ['pDual', 'pSeveralScopes', 'pTeamIdsOnly']);
    const assistantPlayersByRoster = await assertSucceeds(getDocs(query(collection(assistantDb, 'players'), where('rosterTeamIds', 'array-contains-any', ['U11']))));
    assert.deepEqual(assistantPlayersByRoster.docs.map(snapshot => snapshot.id).sort(), ['pRosterOnly', 'pSeveralScopes']);
    await assertFails(getDocs(query(collection(assistantDb, 'players'), where('teamId', 'in', ['U13']))));
    await assertFails(getDocs(query(collection(assistantDb, 'players'), where('teamIds', 'array-contains-any', ['U13']))));
    await assertFails(getDocs(query(collection(assistantDb, 'players'), where('rosterTeamIds', 'array-contains-any', ['U13']))));
    await assertFails(getDocs(query(collection(assistantDb, 'players'), where('teamId', 'in', ['U11', 'U13']))));
    await assertFails(getDocs(query(collection(assistantDb, 'players'), where('teamIds', 'array-contains-any', ['U11', 'U13']))));
    await assertFails(getDocs(query(collection(assistantDb, 'players'), where('rosterTeamIds', 'array-contains-any', ['U11', 'U13']))));
    await assertSucceeds(getDocs(collection(adminDb, 'attendance')));
    await assertSucceeds(getDocs(collection(adminDb, 'players')));
    process.stdout.write('Checking real assistant runtime query flows\n');
    const mergeSnapshots = snapshots => {
      const rows = new Map();
      snapshots.forEach(snapshot => snapshot.forEach(item => rows.set(item.id, item.data())));
      return rows;
    };
    const realPlayerSnapshots = await Promise.all([
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'players'), where('teamId', 'in', ['team-u11-a'])))),
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'players'), where('teamIds', 'array-contains-any', ['team-u11-a'])))),
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'players'), where('rosterTeamIds', 'array-contains-any', ['team-u11-a']))))
    ]);
    const realPlayers = mergeSnapshots(realPlayerSnapshots);
    assert.deepEqual([...realPlayers.keys()].sort(), ['real-history-mixed', 'real-roster-team-ids', 'real-team-id', 'real-team-ids']);

    const realMatchSnapshots = await Promise.all([
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'matches'), where('teamId', '==', 'team-u11-a')))),
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'matches'), where('teamIds', 'array-contains', 'team-u11-a'))))
    ]);
    const realMatches = mergeSnapshots(realMatchSnapshots);
    assert.deepEqual([...realMatches.keys()].sort(), ['real-match', 'real-match-team-ids']);
    const realEventSnapshots = await Promise.all([
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'matchEvents'), where('teamId', '==', 'team-u11-a')))),
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'matchEvents'), where('teamIds', 'array-contains', 'team-u11-a'))))
    ]);
    assert.deepEqual([...mergeSnapshots(realEventSnapshots).keys()], ['real-event']);

    const realSessionSnapshots = await Promise.all([
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'sessions'), where('createdFromPresenceModule', '==', true), where('teamId', 'in', ['team-u11-a'])))),
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'sessions'), where('source', '==', 'Présences'), where('teamIds', 'array-contains-any', ['team-u11-a']))))
    ]);
    assert.deepEqual([...mergeSnapshots(realSessionSnapshots).keys()], ['real-session']);
    process.stdout.write('Checking bounded home dashboard session queries\n');
    await Promise.all([
      assertSucceeds(getDocs(query(
        collection(realAssistantDb, 'sessions'), where('createdFromPresenceModule', '==', true),
        where('teamId', 'in', ['team-u11-a']), where('date', '>=', '2026-11-10'), orderBy('date', 'asc'), limit(6)
      ))),
      assertSucceeds(getDocs(query(
        collection(realAssistantDb, 'sessions'), where('source', '==', 'Présences'),
        where('teamIds', 'array-contains-any', ['team-u11-a']), where('date', '<=', '2026-11-10'), orderBy('date', 'desc'), limit(6)
      )))
    ]);
    await assertFails(getDocs(query(collection(realAssistantDb, 'sessions'), where('createdFromPresenceModule', '==', true), where('teamId', 'in', ['team-u13-a']), where('date', '>=', '2026-11-10'), orderBy('date', 'asc'), limit(6))));
    const realAttendanceSnapshots = await Promise.all([
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'attendance'), where('teamId', 'in', ['team-u11-a'])))),
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'attendance'), where('teamIds', 'array-contains-any', ['team-u11-a']))))
    ]);
    assert.deepEqual([...mergeSnapshots(realAttendanceSnapshots).keys()].sort(), ['real-attendance', 'real-attendance-history']);
    await Promise.all([
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'attendance'), where('sessionId', '==', 'real-session'), where('teamId', 'in', ['team-u11-a'])))),
      assertSucceeds(getDocs(query(collection(realAssistantDb, 'attendance'), where('sessionId', '==', 'real-session'), where('teamIds', 'array-contains-any', ['team-u11-a']))))
    ]);

    await assertSucceeds(getDocs(query(collection(realAssistantDb, 'teams'), where(documentId(), 'in', ['team-u11-a']))));
    await assertFails(getDocs(query(collection(realAssistantDb, 'players'), where('playerId', 'in', ['real-team-id']))));
    await assertFails(getDocs(query(collection(realAssistantDb, 'matchEvents'), where('matchId', 'in', ['real-match']))));
    await assertSucceeds(getDocs(query(collection(realAssistantDb, 'attendance'), where('sessionId', 'in', ['real-session']))));
    await assertSucceeds(getDocs(query(collection(realAssistantDb, 'attendance'), where('playerId', 'in', ['real-team-id']))));
    await assertSucceeds(getDocs(query(collection(realAssistantDb, 'technicalTests'), where('playerId', 'in', ['real-team-id']))));
    await assertSucceeds(getDocs(query(collection(realAssistantDb, 'physicalTests'), where('playerId', 'in', ['real-team-id']))));
    await assertSucceeds(getDocs(query(collection(realAssistantDb, 'injuries'), where('playerId', 'in', ['real-team-id']))));
    process.stdout.write('Checking playerSnapshot team scopes across profile collections\n');
    for (const collectionName of playerSnapshotScopedCollections) {
      await assertSucceeds(getDocs(query(collection(realAssistantDb, collectionName), where('playerSnapshot.teamId', '==', 'team-u11-a'))));
      await assertFails(getDocs(query(collection(realAssistantDb, collectionName), where('playerSnapshot.teamId', '==', 'team-u13-a'))));
      await assertSucceeds(getDocs(query(collection(realAssistantDb, collectionName), where('playerSnapshot.teamIds', 'array-contains', 'team-u11-a'))));
      await assertFails(getDocs(query(collection(realAssistantDb, collectionName), where('playerSnapshot.teamIds', 'array-contains', 'team-u13-a'))));
    }
    process.stdout.write('Checking incomplete playerSnapshot guards\n');
    for (const documentId of [
      'snapshot-guard-no-snapshot',
      'snapshot-guard-empty-snapshot',
      'snapshot-guard-no-team-id',
      'snapshot-guard-no-team-ids',
      'snapshot-guard-team-ids-wrong-type',
      'snapshot-guard-snapshot-wrong-type'
    ]) {
      await assertSucceeds(getDoc(doc(realAssistantDb, 'injuries', documentId)));
    }
    await assertFails(getDoc(doc(realAssistantDb, 'injuries', 'snapshot-guard-foreign-team')));
    const teamMedicalDb = environment.authenticatedContext('teamMedicalCoach').firestore();
    process.stdout.write('Checking team-scoped medical profile queries\n');
    for (const collectionName of ['medicalFollowUps', 'rehabRoutines']) {
      const allowed = await assertSucceeds(getDocs(query(collection(teamMedicalDb, collectionName), where('teamId', '==', 'team-u13-b'))));
      assert.deepEqual(allowed.docs.map(snapshot => snapshot.data().playerId).sort(), ['player-team-u13-b-1', 'player-team-u13-b-2']);
      await assertFails(getDocs(query(collection(teamMedicalDb, collectionName), where('teamId', '==', 'team-u16-a'))));
      await assertFails(getDocs(query(collection(teamMedicalDb, collectionName), where('playerId', 'in', Array.from({length:10}, (_value, index) => `player-team-u13-b-${index + 1}`)))));
    }
    const profileCoachDb = environment.authenticatedContext('profileCoach').firestore();
    process.stdout.write('Checking real coach profile query model\n');
    await assertSucceeds(getDoc(doc(profileCoachDb, 'players', 'player-lila-ouadah-19-09-2014')));
    await assertFails(getDoc(doc(profileCoachDb, 'players', 'OUADAH')));
    await assertFails(getDoc(doc(profileCoachDb, 'players', 'player-outside-u16')));
    await assertFails(getDocs(collection(profileCoachDb, 'players')));
    for (const collectionName of ['workloads', 'individualReports', 'convocations']) {
      await assertSucceeds(getDocs(query(collection(profileCoachDb, collectionName), where('playerId', 'in', ['player-lila-ouadah-19-09-2014']))));
      await assertFails(getDocs(query(collection(profileCoachDb, collectionName), where('playerId', 'in', ['player-outside-u16']))));
    }
    await assertSucceeds(getDocs(query(collection(profileCoachDb, 'matches'), where('teamId', '==', 'team-u13-a'))));
    await assertSucceeds(getDocs(query(collection(profileCoachDb, 'matches'), where('teamId', '==', 'team-u13-b'))));
    await assertFails(getDocs(query(collection(profileCoachDb, 'matches'), where('teamId', '==', 'team-u16-a'))));
    await assertFails(getDocs(collection(realAssistantDb, 'players')));
    await assertFails(getDocs(collection(realAssistantDb, 'matches')));
    await assertFails(getDocs(query(collection(realAssistantDb, 'matches'), where('teamId', '==', 'team-u13-a'))));
    process.stdout.write('Checking module all-player list scope matrix\n');
    for (const moduleId of ['players', 'stats', 'teamProfile', 'playerProfile', 'tests', 'presences']) {
      const moduleDb = environment.authenticatedContext(`assistantAllPlayers-${moduleId}`).firestore();
      await assertSucceeds(getDocs(collection(moduleDb, 'players')));
    }
    await assertFails(getDocs(collection(unsupportedAllPlayersDb, 'players')));
    process.stdout.write('Checking team-scoped match and event queries\n');
    const matchesByTeamId = await assertSucceeds(getDocs(query(collection(db, 'matches'), where('teamId', '==', 'U11'))));
    assert.deepEqual(matchesByTeamId.docs.map(snapshot => snapshot.id).sort(), [
      'mAssistant', 'mHistorical', 'mHistoricalInvalid', 'mHistoricalVersioned', 'mU11'
    ]);
    const matchesByTeamIds = await assertSucceeds(getDocs(query(collection(db, 'matches'), where('teamIds', 'array-contains', 'U11'))));
    assert.deepEqual(matchesByTeamIds.docs.map(snapshot => snapshot.id), ['mTeamIdsOnly']);
    await assertFails(getDocs(query(collection(db, 'matches'), where('teamId', 'in', ['U11', 'U13']))));
    await assertFails(getDocs(collection(db, 'matches')));
    const eventsByTeamId = await assertSucceeds(getDocs(query(collection(db, 'matchEvents'), where('teamId', '==', 'U11'))));
    assert.deepEqual(eventsByTeamId.docs.map(snapshot => snapshot.id).sort(), ['eHistorical', 'eU11']);
    const eventsByTeamIds = await assertSucceeds(getDocs(query(collection(db, 'matchEvents'), where('teamIds', 'array-contains', 'U11'))));
    assert.deepEqual(eventsByTeamIds.docs.map(snapshot => snapshot.id).sort(), ['eTeamIdsOnly', 'eU11']);
    await assertFails(getDocs(query(collection(db, 'matchEvents'), where('teamId', 'in', ['U11', 'U13']))));
    await assertFails(getDocs(collection(db, 'matchEvents')));
    await assertSucceeds(getDocs(collection(adminDb, 'matches')));
    await assertSucceeds(getDocs(collection(adminDb, 'matchEvents')));
    process.stdout.write('Checking retired presence synchronization scope\n');
    const retiredPresenceQuery = query(collection(db, 'sessions'), where('source', '==', 'Import présence'));
    await assertSucceeds(getDocs(query(collection(adminDb, 'sessions'), where('source', '==', 'Import présence'))));
    await assertFails(getDocs(retiredPresenceQuery));
    await assertFails(getDocs(query(collection(limitedDb, 'sessions'), where('source', '==', 'Import présence'))));
    process.stdout.write('Checking role and player scope reads\n');
    await assertSucceeds(getDoc(doc(readerDb, 'players', 'pU11')));
    await assertFails(getDoc(doc(readerDb, 'players', 'pU13')));
    await assertSucceeds(getDoc(doc(adminDb, 'players', 'pU13')));
    await assertSucceeds(getDoc(doc(limitedDb, 'players', 'pU11')));
    await assertFails(getDoc(doc(limitedDb, 'players', 'pDual')));
    await assertSucceeds(getDoc(doc(allPlayersDb, 'players', 'pU13')));
    await assertSucceeds(getDoc(doc(allPlayersDb, 'technicalTests', 'tU13')));
    await assertFails(getDoc(doc(inactiveDb, 'players', 'pU11')));
    await assertFails(getDoc(doc(noTestsDb, 'technicalTests', 'tU11')));
    process.stdout.write('Checking historical scope formats\n');
    for (const [name, id] of [
      ['players', 'pLegacy'], ['sessions', 'sLegacy'], ['attendance', 'aLegacy'],
      ['technicalTests', 'tLegacy'], ['sessions', 'xlsx-2026-05-old']
    ]) await assertSucceeds(getDoc(doc(db, name, id)));
    await assertFails(getDoc(doc(db, 'players', 'pOrphan')));
    await assertFails(getDoc(doc(db, 'sessions', 'sOrphan')));
    process.stdout.write('Checking read-only role cannot write\n');
    await assertFails(setDoc(doc(readerDb, 'technicalTests', 'readerTest'), {testId: 'readerTest', playerId: 'pU11'}));
    await assertFails(setDoc(doc(readerDb, 'matches', 'readerMatch'), {matchId: 'readerMatch', teamId: 'U11'}));
    await assertFails(setDoc(doc(noTestsDb, 'technicalTests', 'noModuleTest'), {testId: 'noModuleTest', playerId: 'pU11'}));
    process.stdout.write('Checking editor and admin writes\n');
    await assertSucceeds(setDoc(doc(editorDb, 'technicalTests', 'editorTest'), {testId: 'editorTest', playerId: 'pU11'}));
    await assertSucceeds(setDoc(doc(adminDb, 'matches', 'adminMatch'), {matchId: 'adminMatch', teamId: 'U13'}));
    process.stdout.write('Checking player management permissions and team isolation\n');
    await environment.withSecurityRulesDisabled(async context => {
      const seedDb = context.firestore();
      for (const [playerId, teamId] of [
        ['pDeleteSaisie', 'U11'], ['pDeleteTestsEditor', 'U11'],
        ['pDeleteDatabaseEditor', 'U11'], ['pDeleteForeign', 'U13'],
        ['pDeleteAdmin', 'U13']
      ]) {
        await setDoc(doc(seedDb, 'players', playerId), {playerId, teamId, status: 'ACTIVE'});
      }
    });
    await assertFails(deleteDoc(doc(db, 'players', 'pDeleteSaisie')));
    await assertFails(deleteDoc(doc(allPlayersDb, 'players', 'pDeleteForeign')));
    await assertFails(deleteDoc(doc(editorDb, 'players', 'pDeleteTestsEditor')));
    await assertFails(deleteDoc(doc(databaseEditorDb, 'players', 'pDeleteForeign')));
    await assertSucceeds(deleteDoc(doc(databaseEditorDb, 'players', 'pDeleteDatabaseEditor')));
    await assertSucceeds(deleteDoc(doc(adminDb, 'players', 'pDeleteAdmin')));
    process.stdout.write('Checking authorized match update\n');
    await assertSucceeds(setDoc(doc(db, 'matches', 'mU11'), {score: '1-0'}, {merge:true}));
    process.stdout.write('Checking scoped first match creation\n');
    assert.equal((await assertSucceeds(getDoc(doc(realAssistantDb, 'matches', 'new-real-empty')))).exists(), false);
    await assertFails(getDoc(doc(readerDb, 'matches', 'new-reader-empty')));
    await assertFails(getDoc(doc(realAssistantDb, 'matches', 'mU13')));
    await assertSucceeds(setDoc(doc(realAssistantDb, 'matches', 'new-real-no-events'), {
      matchId:'new-real-no-events', teamId:'team-u11-a', teamIds:['team-u11-a'],
      revision:1, eventsRevision:0, entryMode:'FULL_POST_MATCH'
    }));
    await assertFails(setDoc(doc(realAssistantDb, 'matches', 'new-real-foreign'), {
      matchId:'new-real-foreign', teamId:'team-u13-a', teamIds:['team-u13-a'],
      revision:1, eventsRevision:0, entryMode:'FULL_POST_MATCH'
    }));
    const firstMatchWithEvents = writeBatch(realAssistantDb);
    firstMatchWithEvents.set(doc(realAssistantDb, 'matches', 'new-real-with-events'), {
      matchId:'new-real-with-events', teamId:'team-u11-a', teamIds:['team-u11-a'],
      revision:1, eventsRevision:1, entryMode:'FULL_POST_MATCH'
    });
    firstMatchWithEvents.set(doc(realAssistantDb, 'matchEvents', 'new-real-event'), {
      eventId:'new-real-event', matchId:'new-real-with-events', teamId:'team-u11-a', teamIds:['team-u11-a']
    });
    await assertSucceeds(firstMatchWithEvents.commit());
    const mismatchedFirstEvent = writeBatch(realAssistantDb);
    mismatchedFirstEvent.set(doc(realAssistantDb, 'matches', 'new-real-mismatch'), {
      matchId:'new-real-mismatch', teamId:'team-u11-a', teamIds:['team-u11-a'], revision:1, eventsRevision:1
    });
    mismatchedFirstEvent.set(doc(realAssistantDb, 'matchEvents', 'new-real-mismatch-event'), {
      eventId:'new-real-mismatch-event', matchId:'other-match', teamId:'team-u11-a', teamIds:['team-u11-a']
    });
    await assertFails(mismatchedFirstEvent.commit());
    const wrongTeamFirstEvent = writeBatch(realAssistantDb);
    wrongTeamFirstEvent.set(doc(realAssistantDb, 'matches', 'new-real-wrong-event-team'), {
      matchId:'new-real-wrong-event-team', teamId:'team-u11-a', teamIds:['team-u11-a'], revision:1, eventsRevision:1
    });
    wrongTeamFirstEvent.set(doc(realAssistantDb, 'matchEvents', 'new-real-wrong-event-team-event'), {
      eventId:'new-real-wrong-event-team-event', matchId:'new-real-wrong-event-team', teamId:'team-u13-a', teamIds:['team-u13-a']
    });
    await assertFails(wrongTeamFirstEvent.commit());
    const noStatsFirstEvent = writeBatch(assistantDb);
    noStatsFirstEvent.set(doc(assistantDb, 'matches', 'new-no-stats-match'), {
      matchId:'new-no-stats-match', teamId:'U11', teamIds:['U11'], revision:1, eventsRevision:1
    });
    noStatsFirstEvent.set(doc(assistantDb, 'matchEvents', 'new-no-stats-event'), {
      eventId:'new-no-stats-event', matchId:'new-no-stats-match', teamId:'U11', teamIds:['U11']
    });
    await assertFails(noStatsFirstEvent.commit());
    const unauthenticatedDb = environment.unauthenticatedContext().firestore();
    const unauthenticatedFirstEvent = writeBatch(unauthenticatedDb);
    unauthenticatedFirstEvent.set(doc(unauthenticatedDb, 'matches', 'new-unauthenticated-match'), {
      matchId:'new-unauthenticated-match', teamId:'team-u11-a', teamIds:['team-u11-a'], revision:1, eventsRevision:1
    });
    unauthenticatedFirstEvent.set(doc(unauthenticatedDb, 'matchEvents', 'new-unauthenticated-event'), {
      eventId:'new-unauthenticated-event', matchId:'new-unauthenticated-match', teamId:'team-u11-a', teamIds:['team-u11-a']
    });
    await assertFails(unauthenticatedFirstEvent.commit());
    await assertFails(setDoc(doc(realAssistantDb, 'matchEvents', 'new-event-without-match'), {
      eventId:'new-event-without-match', matchId:'missing-match', teamId:'team-u11-a', teamIds:['team-u11-a']
    }));
    await assertSucceeds(setDoc(doc(adminDb, 'matches', 'new-admin-match'), {
      matchId:'new-admin-match', teamId:'team-u13-a', teamIds:['team-u13-a'], revision:1, eventsRevision:0
    }));
    process.stdout.write('Checking missing match event reads in atomic first-match transactions\n');
    for(const [suffix, writer, allowed] of [['admin',adminDb,true],['adjoint',realAssistantDb,true],['foreign',realAssistantDb,false]]){
      const matchId = `goalkeeper-contract-${suffix}`;
      const teamId = allowed ? 'team-u11-a' : 'team-u13-a';
      const matchRef = doc(writer,'matches',matchId);
      const shot = doc(writer,'matchEvents',matchId+'-shot');
      const transition = doc(writer,'matchEvents',matchId+'-transition');
      const batch = writeBatch(writer);
      batch.set(matchRef,{matchId,teamId,teamIds:[teamId],revision:1,eventsRevision:1,
        goalkeeperSummary:{version:1,revision:1,eventsRevision:1}});
      batch.set(shot,{eventId:shot.id,matchId,teamId,key:'tirCadreAdv',goalkeeperPlayerId:'fixture-gb',eventOrder:1});
      batch.set(transition,{eventId:transition.id,matchId,teamId,matchEventType:'goalkeeper-change',
        previousGoalkeeperPlayerId:'fixture-gb',goalkeeperPlayerId:'fixture-next',eventOrder:2});
      if(!allowed){await assertFails(batch.commit());continue;}
      await assertSucceeds(batch.commit());
      assert.equal((await assertSucceeds(getDoc(matchRef))).data().goalkeeperSummary.version,1);
      const edit = writeBatch(writer);
      edit.update(matchRef,{revision:2,eventsRevision:2});
      edit.update(shot,{goalkeeperPlayerId:null});
      edit.delete(transition);
      await assertSucceeds(edit.commit());
    }
    const createFirstMatchInTransaction = (transactionDb, suffix, eventCount, overrides = {}) => runTransaction(transactionDb, async transaction => {
      const matchId = `transaction-match-${suffix}`;
      const eventRefs = Array.from({length:eventCount}, (_value, index) =>
        doc(transactionDb, 'matchEvents', `transaction-event-${suffix}-${index + 1}`));
      const snapshots = await Promise.all(eventRefs.map(eventRef => transaction.get(eventRef)));
      assert.equal(snapshots.every(snapshot => !snapshot.exists()), true);
      const matchTeamId = overrides.matchTeamId || 'team-u11-a';
      transaction.set(doc(transactionDb, 'matches', matchId), {
        matchId, teamId:matchTeamId, teamIds:[matchTeamId], revision:1,
        eventsRevision:eventCount > 0 ? 1 : 0, entryMode:'FULL_POST_MATCH'
      });
      eventRefs.forEach((eventRef, index) => {
        const eventMatchId = overrides.eventMatchId || matchId;
        const eventTeamId = overrides.eventTeamId || matchTeamId;
        transaction.set(eventRef, {
          eventId:eventRef.id, matchId:eventMatchId, teamId:eventTeamId, teamIds:[eventTeamId], minute:index + 1
        });
      });
    });
    for (const eventCount of [0, 1, 20]) {
      await assertSucceeds(createFirstMatchInTransaction(realAssistantDb, `allowed-${eventCount}`, eventCount));
    }
    await assertFails(createFirstMatchInTransaction(foreignTeamStatsDb, 'foreign-team-rights', 1));
    for (const [label, deniedDb] of [
      ['unauthenticated', unauthenticatedDb], ['inactive', inactiveDb],
      ['reader', readerDb], ['without-stats', assistantDb]
    ]) {
      await assertFails(createFirstMatchInTransaction(deniedDb, label, 1));
    }
    const missingWithoutWrite = await assertSucceeds(runTransaction(realAssistantDb, transaction =>
      transaction.get(doc(realAssistantDb, 'matchEvents', 'transaction-event-read-only'))));
    assert.equal(missingWithoutWrite.exists(), false);
    await assertFails(runTransaction(realAssistantDb, async transaction => {
      await transaction.get(doc(realAssistantDb, 'matchEvents', 'eU13'));
    }));
    await assertFails(createFirstMatchInTransaction(realAssistantDb, 'mismatched-match', 1, {
      eventMatchId:'another-match'
    }));
    await assertFails(createFirstMatchInTransaction(realAssistantDb, 'mismatched-team', 1, {
      eventTeamId:'team-u13-a'
    }));
    await assertFails(runTransaction(realAssistantDb, async transaction => {
      const eventRef = doc(realAssistantDb, 'matchEvents', 'transaction-event-missing-match-write');
      assert.equal((await transaction.get(eventRef)).exists(), false);
      transaction.set(eventRef, {
        eventId:eventRef.id, matchId:'transaction-match-not-written',
        teamId:'team-u11-a', teamIds:['team-u11-a']
      });
    }));
    await assertFails(runTransaction(realAssistantDb, async transaction => {
      const validEventRef = doc(realAssistantDb, 'matchEvents', 'transaction-event-mixed-valid');
      const invalidEventRef = doc(realAssistantDb, 'matchEvents', 'transaction-event-mixed-invalid');
      await Promise.all([transaction.get(validEventRef), transaction.get(invalidEventRef)]);
      transaction.set(doc(realAssistantDb, 'matches', 'transaction-match-mixed'), {
        matchId:'transaction-match-mixed', teamId:'team-u11-a', teamIds:['team-u11-a'],
        revision:1, eventsRevision:1
      });
      transaction.set(validEventRef, {
        eventId:validEventRef.id, matchId:'transaction-match-mixed', teamId:'team-u11-a', teamIds:['team-u11-a']
      });
      transaction.set(invalidEventRef, {
        eventId:invalidEventRef.id, matchId:'transaction-match-mixed', teamId:'team-u13-a', teamIds:['team-u13-a']
      });
    }));
    await assertFails(createFirstMatchInTransaction(realAssistantDb, 'missing-match', 1, {
      eventMatchId:'absent-match'
    }));
    await assertFails(createFirstMatchInTransaction(realAssistantDb, 'inter-team-match', 1, {
      matchTeamId:'team-u13-a'
    }));
    process.stdout.write('Checking match event revision protocol\n');
    await assertFails(setDoc(doc(db, 'matchEvents', 'legacyCreate'), {eventId:'legacyCreate', matchId:'mU11', teamId:'U11'}));
    await assertFails(setDoc(doc(db, 'matchEvents', 'eU11'), {type:'legacy-update'}, {merge:true}));
    const legacyDelete = writeBatch(db);
    legacyDelete.delete(doc(db, 'matchEvents', 'eU11'));
    await assertFails(legacyDelete.commit());
    await assertFails(setDoc(doc(db, 'matches', 'mU11'), {eventsRevision:deleteField()}, {merge:true}));
    await assertFails(setDoc(doc(db, 'matches', 'mU11'), {eventsRevision:-1}, {merge:true}));

    await assertFails(setDoc(doc(db, 'matches', 'mHistorical'), {
      matchId:'mHistorical', revision:1, eventsRevision:0,
      eventsRevisionInitializedAt:serverTimestamp(), updatedAt:serverTimestamp(),
      opponent:'Unauthorized initialization change'
    }, {merge:true}));
    for (const forbiddenPatch of [
      {teamId:'U13'},
      {teamIds:['U13']},
      {matchId:'changed-match-id'}
    ]) {
      await assertFails(setDoc(doc(db, 'matches', 'mHistorical'), {
        matchId:'mHistorical', revision:1, eventsRevision:0,
        eventsRevisionInitializedAt:serverTimestamp(), updatedAt:serverTimestamp(),
        ...forbiddenPatch
      }, {merge:true}));
    }
    const initializeHistoricalWithEvent = writeBatch(db);
    initializeHistoricalWithEvent.set(doc(db, 'matches', 'mHistorical'), {
      matchId:'mHistorical', revision:1, eventsRevision:1,
      eventsRevisionInitializedAt:serverTimestamp(), updatedAt:serverTimestamp()
    }, {merge:true});
    initializeHistoricalWithEvent.set(doc(db, 'matchEvents', 'eHistoricalDuringInitialization'), {
      eventId:'eHistoricalDuringInitialization', matchId:'mHistorical', teamId:'U11'
    });
    await assertFails(initializeHistoricalWithEvent.commit());

    const addEvent = writeBatch(db);
    addEvent.set(doc(db, 'matches', 'mU11'), {revision:1, eventsRevision:1}, {merge:true});
    addEvent.set(doc(db, 'matchEvents', 'newU11'), {eventId:'newU11', matchId:'mU11', teamId:'U11'});
    await assertSucceeds(addEvent.commit());
    const updateEvent = writeBatch(db);
    updateEvent.set(doc(db, 'matches', 'mU11'), {revision:2, eventsRevision:2}, {merge:true});
    updateEvent.set(doc(db, 'matchEvents', 'newU11'), {type:'goal'}, {merge:true});
    await assertSucceeds(updateEvent.commit());
    const multipleEvents = writeBatch(db);
    multipleEvents.set(doc(db, 'matches', 'mU11'), {revision:3, eventsRevision:3}, {merge:true});
    multipleEvents.set(doc(db, 'matchEvents', 'newU11'), {minute:12}, {merge:true});
    multipleEvents.set(doc(db, 'matchEvents', 'secondU11'), {eventId:'secondU11', matchId:'mU11', teamId:'U11'});
    await assertSucceeds(multipleEvents.commit());
    const deleteEvent = writeBatch(db);
    deleteEvent.set(doc(db, 'matches', 'mU11'), {revision:4, eventsRevision:4}, {merge:true});
    deleteEvent.delete(doc(db, 'matchEvents', 'newU11'));
    await assertSucceeds(deleteEvent.commit());
    const adminDeleteEvent = writeBatch(adminDb);
    adminDeleteEvent.set(doc(adminDb, 'matches', 'mU11'), {matchId:'mU11', revision:5, eventsRevision:5}, {merge:true});
    adminDeleteEvent.delete(doc(adminDb, 'matchEvents', 'secondU11'));
    await assertSucceeds(adminDeleteEvent.commit());
    const accessLimitBatch = writeBatch(db);
    accessLimitBatch.set(doc(db, 'matches', 'mU11'), {revision:6, eventsRevision:6}, {merge:true});
    for(let index = 1; index <= 20; index += 1){
      const eventId = `accessLimitEvent${index}`;
      accessLimitBatch.set(doc(db, 'matchEvents', eventId), {eventId, matchId:'mU11', teamId:'U11'});
    }
    await assertSucceeds(accessLimitBatch.commit());

    await assertSucceeds(getDoc(doc(db, 'matches', 'mHistorical')));
    const initializeHistorical = writeBatch(db);
    initializeHistorical.set(doc(db, 'matches', 'mHistorical'), {
      matchId:'mHistorical', revision:1, eventsRevision:0,
      eventsRevisionInitializedAt:serverTimestamp(), updatedAt:serverTimestamp()
    }, {merge:true});
    await assertSucceeds(initializeHistorical.commit());
    assert.equal((await getDoc(doc(db, 'matches', 'mHistorical'))).data().matchId, 'mHistorical');
    assert.equal((await assertSucceeds(getDoc(doc(db, 'matchEvents', 'eHistorical')))).exists(), true);
    await assertFails(setDoc(doc(db, 'matches', 'mHistorical'), {
      revision:deleteField(), eventsRevision:deleteField()
    }, {merge:true}));
    await assertSucceeds(setDoc(doc(db, 'matches', 'mHistoricalVersioned'), {
      matchId:'mHistoricalVersioned', revision:5, eventsRevision:0,
      eventsRevisionInitializedAt:serverTimestamp(), updatedAt:serverTimestamp()
    }, {merge:true}));
    await assertFails(setDoc(doc(db, 'matches', 'mHistoricalInvalid'), {
      matchId:'mHistoricalInvalid', revision:1, eventsRevision:0,
      eventsRevisionInitializedAt:serverTimestamp(), updatedAt:serverTimestamp()
    }, {merge:true}));
    await assertFails(setDoc(doc(db, 'matches', 'mHistoricalForeign'), {
      matchId:'mHistoricalForeign', revision:1, eventsRevision:0,
      eventsRevisionInitializedAt:serverTimestamp(), updatedAt:serverTimestamp()
    }, {merge:true}));
    await assertFails(setDoc(doc(readerDb, 'matches', 'mHistorical'), {
      matchId:'mHistorical', revision:2, eventsRevision:0,
      eventsRevisionInitializedAt:serverTimestamp(), updatedAt:serverTimestamp()
    }, {merge:true}));

    const assistantEvent = writeBatch(statsAssistantDb);
    assistantEvent.set(doc(statsAssistantDb, 'matches', 'mAssistant'), {revision:1, eventsRevision:1}, {merge:true});
    assistantEvent.set(doc(statsAssistantDb, 'matchEvents', 'assistantEvent'), {eventId:'assistantEvent', matchId:'mAssistant', teamId:'U11'});
    await assertSucceeds(assistantEvent.commit());
    const outsideTeamEvent = writeBatch(db);
    outsideTeamEvent.set(doc(db, 'matches', 'mU13'), {revision:1, eventsRevision:1}, {merge:true});
    outsideTeamEvent.set(doc(db, 'matchEvents', 'outsideTeamEvent'), {eventId:'outsideTeamEvent', matchId:'mU13', teamId:'U13'});
    await assertFails(outsideTeamEvent.commit());
    process.stdout.write('Checking authorized attendance create\n');
    await assertSucceeds(setDoc(doc(db, 'attendance', 'newU11'), {attendanceId: 'newU11', sessionId: 'sU11', teamId: 'U11'}));
    process.stdout.write('Checking authorized attendance update\n');
    await assertSucceeds(setDoc(doc(db, 'attendance', 'aU11'), {attendanceId: 'aU11', sessionId: 'sU11', teamId: 'U11', status: 'P'}));
    process.stdout.write('Checking authorized atomic repair of owned legacy presence session\n');
    const legacyRepair = writeBatch(db);
    legacyRepair.set(doc(db, 'sessions', 'sOwnedLegacy'), {sessionId:'sOwnedLegacy', teamId:'U11', teamIds:['U11'], source:'Présences', createdFromPresenceModule:true}, {merge:true});
    legacyRepair.set(doc(db, 'attendance', 'aOwnedLegacy'), {attendanceId:'aOwnedLegacy', sessionId:'sOwnedLegacy', teamId:'U11', teamIds:['U11']}, {merge:true});
    await assertSucceeds(legacyRepair.commit());
    const foreignLegacyRepair = writeBatch(db);
    foreignLegacyRepair.set(doc(db, 'sessions', 'sForeignLegacy'), {sessionId:'sForeignLegacy', teamId:'U11', teamIds:['U11'], source:'Présences', createdFromPresenceModule:true}, {merge:true});
    foreignLegacyRepair.set(doc(db, 'attendance', 'aForeignLegacy'), {attendanceId:'aForeignLegacy', sessionId:'sForeignLegacy', teamId:'U11', teamIds:['U11']}, {merge:true});
    await assertFails(foreignLegacyRepair.commit());
    const crossTeamRepair = writeBatch(db);
    crossTeamRepair.set(doc(db, 'sessions', 'sOwnedLegacyCross'), {sessionId:'sOwnedLegacyCross', teamId:'U13', teamIds:['U13'], source:'Présences', createdFromPresenceModule:true}, {merge:true});
    crossTeamRepair.set(doc(db, 'attendance', 'aOwnedLegacyU13'), {attendanceId:'aOwnedLegacyU13', sessionId:'sOwnedLegacyCross', teamId:'U13', teamIds:['U13']}, {merge:true});
    await assertFails(crossTeamRepair.commit());
    const scopedForeignRecovery = writeBatch(db);
    scopedForeignRecovery.set(doc(db, 'sessions', 'sU13'), {sessionId:'sU13', teamId:'U11', teamIds:['U11'], source:'Présences', createdFromPresenceModule:true}, {merge:true});
    scopedForeignRecovery.set(doc(db, 'attendance', 'aScopedForeignRecovery'), {attendanceId:'aScopedForeignRecovery', sessionId:'sU13', teamId:'U11', teamIds:['U11']}, {merge:true});
    await assertFails(scopedForeignRecovery.commit());
    process.stdout.write('Checking authorized technical test create\n');
    await assertSucceeds(setDoc(doc(db, 'technicalTests', 'newU11'), {testId: 'newU11', playerId: 'pU11'}));
    process.stdout.write('Checking authorized technical test update\n');
    await assertSucceeds(setDoc(doc(db, 'technicalTests', 'tU11'), {testId: 'tU11', playerId: 'pU11', finalized: true}));
    process.stdout.write('Checking rejected cross-team match update\n');
    await assertFails(setDoc(doc(db, 'matches', 'mU11'), {matchId: 'mU11', teamId: 'U13'}));
    process.stdout.write('Checking rejected cross-team writes\n');
    await assertFails(setDoc(doc(db, 'matchEvents', 'newU13'), {eventId: 'newU13', matchId: 'mU13'}));
    await assertFails(setDoc(doc(db, 'matchEvents', 'eU11'), {eventId: 'eU11', matchId: 'mU13'}));
    await assertFails(setDoc(doc(db, 'attendance', 'newU13'), {attendanceId: 'newU13', sessionId: 'sU13'}));
    await assertFails(setDoc(doc(db, 'attendance', 'aU11'), {attendanceId: 'aU11', sessionId: 'sU13'}));
    await assertFails(setDoc(doc(db, 'technicalTests', 'newU13'), {testId: 'newU13', playerId: 'pU13'}));
    await assertFails(setDoc(doc(db, 'technicalTests', 'tU11'), {testId: 'tU11', playerId: 'pU13'}));
    await assertFails(setDoc(doc(limitedDb, 'matchEvents', 'limitedEvent'), {eventId: 'limitedEvent', matchId: 'mU11'}));
    await assertFails(setDoc(doc(inactiveDb, 'matches', 'inactiveMatch'), {matchId: 'inactiveMatch', teamId: 'U11'}));
    process.stdout.write('Checking atomic presence deletion and tombstone\n');
    const sessionQueries = [
      query(collection(db, 'sessions'), where('source', '==', 'Présences'), where('teamId', '==', 'U11')),
      query(collection(db, 'sessions'), where('source', '==', 'Présences'), where('teamIds', 'array-contains', 'U11')),
      query(collection(db, 'sessions'), where('createdFromPresenceModule', '==', true), where('teamId', '==', 'U11')),
      query(collection(db, 'sessions'), where('createdFromPresenceModule', '==', true), where('teamIds', 'array-contains', 'U11'))
    ];
    for (const sessionQuery of sessionQueries) {
      assert.equal((await assertSucceeds(getDocs(sessionQuery))).docs.some(snapshot => snapshot.id === 'sU11'), true);
    }
    const directAttendanceQuery = query(collection(db, 'attendance'), where('teamId', '==', 'U11'));
    const dualAttendanceQuery = query(collection(db, 'attendance'), where('teamIds', 'array-contains', 'U11'));
    const [directAttendance, dualAttendance] = await Promise.all([
      assertSucceeds(getDocs(directAttendanceQuery)), assertSucceeds(getDocs(dualAttendanceQuery))
    ]);
    const matchingAttendance = new Map();
    for (const result of [directAttendance, dualAttendance]) result.forEach(snapshot => {
      if (snapshot.data().sessionId === 'sU11') matchingAttendance.set(snapshot.id, snapshot.ref);
    });
    assert.equal(matchingAttendance.size, 3);
    const deletion = writeBatch(db);
    matchingAttendance.forEach(ref => deletion.delete(ref));
    deletion.delete(doc(db, 'sessions', 'sU11'));
    deletion.set(doc(db, 'presenceDeletionLogs', 'sU11'), {
      deletionId: 'sU11', sessionId: 'sU11', teamId: 'U11', source: 'Présences'
    });
    await assertSucceeds(deletion.commit());
    assert.equal((await getDoc(doc(db, 'sessions', 'sU11'))).exists(), false);
    assert.equal((await getDocs(directAttendanceQuery)).docs.some(snapshot => snapshot.data().sessionId === 'sU11'), false);
    assert.equal((await getDocs(dualAttendanceQuery)).docs.some(snapshot => snapshot.data().sessionId === 'sU11'), false);
    await assertFails(setDoc(doc(db, 'sessions', 'sU11'), {sessionId: 'sU11', teamId: 'U11', source: 'Présences'}));
    await assertFails(setDoc(doc(db, 'attendance', 'recreatedU11'), {attendanceId: 'recreatedU11', sessionId: 'sU11'}));
    const foreignDeletion = writeBatch(db);
    foreignDeletion.delete(doc(db, 'sessions', 'sU13'));
    foreignDeletion.set(doc(db, 'presenceDeletionLogs', 'sU13'), {
      deletionId: 'sU13', sessionId: 'sU13', teamId: 'U13', source: 'Présences'
    });
    await assertFails(foreignDeletion.commit());
    assert.equal((await getDoc(doc(adminDb, 'sessions', 'sU13'))).exists(), true);
    assert.equal((await getDoc(doc(db, 'matches', 'mU11'))).data().teamId, 'U11');
    process.stdout.write('Firestore rules emulator guards OK\n');
  } finally {
    await environment.cleanup();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
