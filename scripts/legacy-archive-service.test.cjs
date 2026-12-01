const assert = require('node:assert/strict');
const archiveService = require('../shared/services/legacy-archive-service.js');
const payloadService = require('../shared/utils/firestore-payload-service.js');

async function main(){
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
