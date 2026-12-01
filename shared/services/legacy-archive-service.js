// Versioned, deterministic and bounded archive format for legacy common-base values.
(function(global){
  const FORMAT_VERSION = 1;
  // Firestore Rules may read at most 10 documents for the common-base update.
  // Four chunks also keep Rules evaluation below its 1,000-expression ceiling.
  const DEFAULT_CHUNK_BYTES = 256 * 1024;
  const MAX_CHUNKS = 4;
  const MAX_SOURCE_BYTES = 1024 * 1024;
  const MAX_TRANSACTION_WRITES = 40;
  const MAX_RULE_DOCUMENT_ACCESSES = 10;
  const ALLOWED_KEYS = Object.freeze(['presenceSeanceV3_6_Excel','coachStatsV170','coachpulse:athleticTests','coachStatsV13Rows','coachpulse:technicalPlayerFootHints']);
  const allowedKeySet = new Set(ALLOWED_KEYS);
  class LegacyArchiveError extends Error { constructor(message, code='archive-invalid'){ super(message); this.name='LegacyArchiveError'; this.code=code; } }
  function assertAllowedKey(key){ if(!allowedKeySet.has(key)) throw new LegacyArchiveError(`Clé legacy non autorisée: ${key}`, 'key-not-allowed'); }
  function utf8Bytes(text){ return new TextEncoder().encode(text); }
  function bytesToBase64(bytes){
    if(typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let binary=''; for(let offset=0; offset<bytes.length; offset+=0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset+0x8000));
    return btoa(binary);
  }
  function base64ToBytes(value){
    if(typeof Buffer !== 'undefined') return Uint8Array.from(Buffer.from(value, 'base64'));
    const binary=atob(value); return Uint8Array.from(binary, character => character.charCodeAt(0));
  }
  function bytesToHex(bytes){ return Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join(''); }
  async function sha256Bytes(bytes){
    const cryptoApi=global.crypto?.subtle ? global.crypto : (typeof require === 'function' ? require('node:crypto').webcrypto : null);
    if(!cryptoApi?.subtle) throw new LegacyArchiveError('SHA-256 indisponible.', 'crypto-unavailable');
    return bytesToHex(new Uint8Array(await cryptoApi.subtle.digest('SHA-256', bytes)));
  }
  function encodeValue(value, ancestors=new WeakSet()){
    if(value===null) return ['null'];
    const type=typeof value;
    if(type==='string') return ['string',value];
    if(type==='boolean') return ['boolean',value];
    if(type==='number'){
      if(!Number.isFinite(value)) throw new LegacyArchiveError('Nombre non fini non archivable.', 'unsupported-value');
      return ['number',Object.is(value,-0)?'-0':String(value)];
    }
    if(type!=='object') throw new LegacyArchiveError(`Type ${type} non archivable.`, 'unsupported-value');
    if(ancestors.has(value)) throw new LegacyArchiveError('Valeur cyclique non archivable.', 'unsupported-value');
    ancestors.add(value);
    try{
      if(Array.isArray(value)) return ['array',value.map(item => encodeValue(item,ancestors))];
      if(Object.getPrototypeOf(value)!==Object.prototype && Object.getPrototypeOf(value)!==null) throw new LegacyArchiveError(`Type ${value?.constructor?.name||'objet'} non archivable.`, 'unsupported-value');
      return ['object',Object.keys(value).map(key => [key,encodeValue(value[key],ancestors)])];
    }finally{ ancestors.delete(value); }
  }
  function decodeValue(encoded){
    if(!Array.isArray(encoded)||typeof encoded[0]!=='string') throw new LegacyArchiveError('Enveloppe de valeur invalide.');
    const [type,payload]=encoded;
    if(type==='null') return null;
    if(type==='string'||type==='boolean') return payload;
    if(type==='number') return payload==='-0'?-0:Number(payload);
    if(type==='array') return payload.map(decodeValue);
    if(type==='object') return Object.fromEntries(payload.map(([key,value]) => [key,decodeValue(value)]));
    throw new LegacyArchiveError(`Type encodé inconnu: ${type}`);
  }
  async function createArchive({uid,key,value,chunkBytes=DEFAULT_CHUNK_BYTES}){
    if(!uid||typeof uid!=='string') throw new LegacyArchiveError('UID requis.', 'uid-required');
    assertAllowedKey(key);
    if(!Number.isInteger(chunkBytes)||chunkBytes<1024||chunkBytes>DEFAULT_CHUNK_BYTES) throw new LegacyArchiveError('Taille de chunk invalide.', 'chunk-limit');
    const serialized=JSON.stringify({formatVersion:FORMAT_VERSION,value:encodeValue(value)});
    const sourceBytes=utf8Bytes(serialized);
    if(sourceBytes.length>MAX_SOURCE_BYTES) throw new LegacyArchiveError('Valeur source trop volumineuse.', 'source-limit');
    const sourceSha256=await sha256Bytes(sourceBytes);
    const archiveId=await sha256Bytes(utf8Bytes(`${FORMAT_VERSION}\u0000${uid}\u0000${key}\u0000${sourceSha256}`));
    const chunks=[];
    for(let offset=0; offset<sourceBytes.length; offset+=chunkBytes){
      const bytes=sourceBytes.slice(offset,offset+chunkBytes);
      chunks.push({index:chunks.length,byteLength:bytes.length,sha256:await sha256Bytes(bytes),data:bytesToBase64(bytes)});
    }
    if(!chunks.length) chunks.push({index:0,byteLength:0,sha256:await sha256Bytes(new Uint8Array()),data:''});
    if(chunks.length>MAX_CHUNKS||chunks.length+2>MAX_TRANSACTION_WRITES) throw new LegacyArchiveError('Limite transactionnelle dépassée.', 'transaction-limit');
    return {manifest:{archiveId,uid,key,formatVersion:FORMAT_VERSION,algorithm:'SHA-256',encoding:'tagged-json/base64',sourceSha256,sourceByteLength:sourceBytes.length,chunkCount:chunks.length,chunkBytes,immutable:true},chunks};
  }
  async function restoreArchive(manifest,chunks,expected={}){
    if(!manifest||manifest.formatVersion!==FORMAT_VERSION||manifest.algorithm!=='SHA-256'||manifest.encoding!=='tagged-json/base64'||manifest.immutable!==true) throw new LegacyArchiveError('Manifeste invalide.');
    assertAllowedKey(manifest.key);
    if(expected.uid&&manifest.uid!==expected.uid) throw new LegacyArchiveError('Archive hors contexte UID.', 'uid-mismatch');
    if(expected.key&&manifest.key!==expected.key) throw new LegacyArchiveError('Archive hors périmètre de clé.', 'key-mismatch');
    if(!Array.isArray(chunks)||chunks.length!==manifest.chunkCount||chunks.length>MAX_CHUNKS) throw new LegacyArchiveError('Chunk manquant.', 'chunk-missing');
    const ordered=chunks.slice().sort((left,right)=>left.index-right.index), parts=[];
    for(let index=0; index<ordered.length; index+=1){
      const chunk=ordered[index];
      if(chunk.index!==index) throw new LegacyArchiveError('Index de chunk invalide.', 'chunk-missing');
      const bytes=base64ToBytes(chunk.data);
      if(bytes.length!==chunk.byteLength||await sha256Bytes(bytes)!==chunk.sha256) throw new LegacyArchiveError('Chunk corrompu.', 'chunk-corrupt');
      parts.push(bytes);
    }
    const combined=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0)); let offset=0;
    parts.forEach(part=>{ combined.set(part,offset); offset+=part.length; });
    if(combined.length!==manifest.sourceByteLength||await sha256Bytes(combined)!==manifest.sourceSha256) throw new LegacyArchiveError('Hash global divergent.', 'hash-mismatch');
    const envelope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(combined));
    if(envelope.formatVersion!==FORMAT_VERSION) throw new LegacyArchiveError('Version d’enveloppe invalide.');
    return decodeValue(envelope.value);
  }
  function exportArchive(manifest,chunks){ return JSON.stringify({manifest,chunks},null,2); }
  const service={FORMAT_VERSION,DEFAULT_CHUNK_BYTES,MAX_CHUNKS,MAX_SOURCE_BYTES,MAX_TRANSACTION_WRITES,MAX_RULE_DOCUMENT_ACCESSES,ALLOWED_KEYS,LegacyArchiveError,createArchive,restoreArchive,exportArchive};
  global.CoachPulseLegacyArchive=service;
  if(typeof module!=='undefined'&&module.exports) module.exports=service;
})(typeof window!=='undefined'?window:globalThis);
