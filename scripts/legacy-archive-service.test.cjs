const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const archiveService = require('../shared/services/legacy-archive-service.js');
const payloadService = require('../shared/utils/firestore-payload-service.js');

const appSource = fs.readFileSync('app.js', 'utf8');
function sourceBetween(source, start, end){
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Bloc introuvable: ${start}`);
  return source.slice(from, to);
}

function archiveTransactionContext(){
  const context = vm.createContext({
    Set, Date, Object,
    firestorePayloadService:payloadService,
    legacyArchiveService:archiveService,
    COMMON_BASE_MAX_BYTES:900 * 1024,
    CLIENT_ID:'test-client',
    db:{},
    firebaseFns:{doc:(_db, ...segments) => segments.join('/')}
  });
  vm.runInContext(sourceBetween(appSource, 'async function archiveLegacyItemsForBudget', 'async function loadLegacyArchiveForExport'), context);
  return context;
}

function snapshot(value){
  return value === undefined
    ? {exists:() => false, data:() => undefined}
    : {exists:() => true, data:() => structuredClone(value)};
}

function strictTransaction(documents){
  let writing = false;
  const operations = [];
  return {
    operations,
    async get(ref){
      assert.equal(writing, false, `transaction.get() après écriture: ${ref}`);
      operations.push(['get', ref]);
      return snapshot(documents.get(ref));
    },
    set(ref, value){ writing = true; operations.push(['set', ref]); documents.set(ref, structuredClone(value)); },
    update(ref, value){ writing = true; operations.push(['update', ref]); documents.set(ref, structuredClone(value)); }
  };
}

async function transactionArchive(uid, key, value){
  return archiveService.createArchive({uid, key, value});
}

function seedArchive(documents, archive, corrupt=false){
  const root = `coachpulse_legacy_archives/${archive.manifest.uid}/manifests/${archive.manifest.archiveId}`;
  documents.set(root, structuredClone(archive.manifest));
  archive.chunks.forEach((chunk, index) => documents.set(`${root}/chunks/${String(index).padStart(3, '0')}`, {
    ...structuredClone(chunk),
    ...(corrupt && index === 0 ? {data:`${chunk.data.slice(0, -4)}AAAA`} : {})
  }));
}

async function runArchiveTransaction({existingKeys=[], corruptKey=''}){
  const uid = 'uid-transaction';
  const values = {
    coachStatsV170:'Aé😀'.repeat(60000),
    coachStatsV13Rows:'Bé😀'.repeat(60000)
  };
  const archives = new Map();
  for(const [key, value] of Object.entries(values)) archives.set(key, await transactionArchive(uid, key, value));
  assert.ok([...archives.values()].every(archive => archive.chunks.length > 1), 'Le scénario doit lire plusieurs chunks.');
  const documents = new Map();
  existingKeys.forEach(key => seedArchive(documents, archives.get(key), key === corruptKey));
  const transaction = strictTransaction(documents);
  const context = archiveTransactionContext();
  const latestData = {items:{kept:'preserved', ...values}};
  const latestSnap = {exists:() => true, data:() => structuredClone(latestData)};
  const mainRef = `coachpulse_common_base/${uid}`;
  let result;
  try{
    result = await context.archiveLegacyItemsForBudget(transaction, latestSnap, latestData, {uid}, new Set(Object.keys(values)));
    transaction.update(mainRef, result.payload);
  }catch(error){
    return {error, transaction, documents, archives, mainRef};
  }
  return {result, transaction, documents, archives, mainRef};
}

async function transactionRegressionTests(){
  for(const existingKeys of [
    ['coachStatsV13Rows'],
    ['coachStatsV170'],
    ['coachStatsV170', 'coachStatsV13Rows']
  ]){
    const run = await runArchiveTransaction({existingKeys});
    assert.equal(run.error, undefined);
    assert.equal(run.documents.get(run.mainRef).items.kept, 'preserved');
    assert.equal(Object.hasOwn(run.documents.get(run.mainRef).items, 'coachStatsV170'), false);
    assert.equal(Object.hasOwn(run.documents.get(run.mainRef).items, 'coachStatsV13Rows'), false);
    const firstWrite = run.transaction.operations.findIndex(([operation]) => operation !== 'get');
    assert.ok(firstWrite >= 0);
    assert.ok(run.transaction.operations.slice(firstWrite).every(([operation]) => operation !== 'get'));
  }

  const corrupted = await runArchiveTransaction({existingKeys:['coachStatsV13Rows'], corruptKey:'coachStatsV13Rows'});
  assert.equal(corrupted.error?.code, 'chunk-corrupt');
  assert.equal(corrupted.transaction.operations.some(([operation]) => operation === 'set' || operation === 'update'), false, 'Une corruption doit échouer avant tout retrait ou écriture.');
  assert.equal(corrupted.documents.has(corrupted.mainRef), false);

  const first = await runArchiveTransaction({existingKeys:[]});
  assert.equal(first.error, undefined);
  const secondDocuments = new Map([...first.documents].filter(([ref]) => ref !== first.mainRef));
  const transaction = strictTransaction(secondDocuments);
  const context = archiveTransactionContext();
  const sourceItems = {kept:'preserved', coachStatsV170:'Aé😀'.repeat(60000), coachStatsV13Rows:'Bé😀'.repeat(60000)};
  const rerun = await context.archiveLegacyItemsForBudget(transaction, {exists:() => true, data:() => ({items:structuredClone(sourceItems)})}, {items:structuredClone(sourceItems)}, {uid:'uid-transaction'}, new Set(['coachStatsV170','coachStatsV13Rows']));
  transaction.update(first.mainRef, rerun.payload);
  assert.equal(transaction.operations.filter(([operation]) => operation === 'set').length, 0, 'La relance ne doit pas réécrire les archives immuables.');
}

async function main(){
  await transactionRegressionTests();
  const unicodeValue={current:'séance-été-😀',rawCategories:['U12','U13'],rows:[{date:'08/06/2026',score:17,deleted:false}],padding:'é😀'.repeat(40000)};
  const archive=await archiveService.createArchive({uid:'uid-a',key:'coachStatsV13Rows',value:unicodeValue,chunkBytes:65536});
  assert.ok(archive.chunks.length>1); assert.ok(archive.chunks.every(chunk=>chunk.byteLength<=65536));
  assert.deepEqual(await archiveService.restoreArchive(archive.manifest,archive.chunks,{uid:'uid-a',key:'coachStatsV13Rows'}),unicodeValue);
  assert.match(archiveService.exportArchive(archive.manifest,archive.chunks),/sourceSha256/);
  const same=await archiveService.createArchive({uid:'uid-a',key:'coachStatsV13Rows',value:unicodeValue,chunkBytes:65536});
  assert.equal(same.manifest.archiveId,archive.manifest.archiveId);
  const otherUid=await archiveService.createArchive({uid:'uid-b',key:'coachStatsV13Rows',value:unicodeValue,chunkBytes:65536});
  assert.notEqual(otherUid.manifest.archiveId,archive.manifest.archiveId);
  await assert.rejects(()=>archiveService.restoreArchive(archive.manifest,archive.chunks,{uid:'uid-b'}),error=>error.code==='uid-mismatch');
  await assert.rejects(()=>archiveService.createArchive({uid:'uid-a',key:'clé-arbitraire',value:'secret'}),error=>error.code==='key-not-allowed');
  await assert.rejects(()=>archiveService.restoreArchive(archive.manifest,archive.chunks.slice(1),{uid:'uid-a'}),error=>error.code==='chunk-missing');
  const corrupt=archive.chunks.map(chunk=>({...chunk})); corrupt[0].data=`${corrupt[0].data.slice(0,-4)}AAAA`;
  await assert.rejects(()=>archiveService.restoreArchive(archive.manifest,corrupt,{uid:'uid-a'}),error=>error.code==='chunk-corrupt');
  await assert.rejects(()=>archiveService.restoreArchive({...archive.manifest,sourceSha256:'0'.repeat(64)},archive.chunks,{uid:'uid-a'}),error=>error.code==='hash-mismatch');
  assert.equal(archiveService.MAX_CHUNKS,4);
  assert.equal(archiveService.DEFAULT_CHUNK_BYTES,262144);
  await assert.rejects(
    ()=>archiveService.createArchive({uid:'uid-a',key:'coachStatsV13Rows',value:'x'.repeat(1024*1024-100),chunkBytes:65536}),
    error=>error.code==='transaction-limit',
    'Une archive qui demanderait 16 chunks doit être refusée avant toute écriture.'
  );

  const targetBytes=995859;
  const document={items:{current:'kept',rawCategories:['U12','U13'],pendingWrites:'kept',tombstones:['deleted-a'],coachStatsV13Rows:''}};
  document.items.coachStatsV13Rows='x'.repeat(targetBytes-payloadService.inspectSize(document).bytes);
  while(payloadService.inspectSize(document).bytes!==targetBytes){
    const current=payloadService.inspectSize(document).bytes;
    document.items.coachStatsV13Rows=current<targetBytes?document.items.coachStatsV13Rows+'x':document.items.coachStatsV13Rows.slice(0,-1);
  }
  assert.equal(payloadService.validate(document,{maxBytes:921600}).valid,false);
  const largeArchive=await archiveService.createArchive({uid:'uid-a',key:'coachStatsV13Rows',value:document.items.coachStatsV13Rows});
  const reduced=structuredClone(document); delete reduced.items.coachStatsV13Rows;
  assert.ok(payloadService.inspectSize(reduced).bytes<921600);
  assert.equal(reduced.items.current,'kept'); assert.deepEqual(reduced.items.rawCategories,['U12','U13']);
  assert.equal(reduced.items.pendingWrites,'kept'); assert.deepEqual(reduced.items.tombstones,['deleted-a']);
  assert.equal(await archiveService.restoreArchive(largeArchive.manifest,largeArchive.chunks,{uid:'uid-a'}),document.items.coachStatsV13Rows);

  const cloud=structuredClone(document),localUnsynced={draft:'local-only',deletedIds:['no-resurrection']}; let committed=false;
  try{ await archiveService.createArchive({uid:'uid-a',key:'coachStatsV13Rows',value:cloud.items.coachStatsV13Rows,chunkBytes:999999}); committed=true; }catch(_error){}
  assert.equal(committed,false); assert.ok(Object.hasOwn(cloud.items,'coachStatsV13Rows'));
  assert.deepEqual(localUnsynced,{draft:'local-only',deletedIds:['no-resurrection']});
  console.log('Legacy archive service tests: OK (995859 ->',payloadService.inspectSize(reduced).bytes,'bytes)');
}
main().catch(error=>{ console.error(error); process.exitCode=1; });
