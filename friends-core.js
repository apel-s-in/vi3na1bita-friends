import { traceFriends } from '../scripts/core/friends-diagnostics.js';
// /Friends/friends-core.js
// Data + identity + network для модуля Друзья. Без DOM.
import { assertServerAvailable, registerServerBackoff } from '../scripts/core/social-session.js';
import { meteredJsonFetch, recordSuppressedCloudAttempt } from '../scripts/core/cloud-usage-meter.js';
import { FriendsCrypto } from './friends-crypto.js?v=9.6.55';
const SIGNALING_URL = 'https://functions.yandexcloud.net/d4e2epg33mkshjoar6av';
export const CHAT_E2EE_V2 = true;
const safe = v => String(v == null ? '' : v).trim();
const encoder = new TextEncoder();
const byteLength = value => encoder.encode(typeof value === 'string' ? value : JSON.stringify(value ?? null)).byteLength;
const jsonParse = raw => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};
const sha256Hex = async text => {
  if (!crypto?.subtle) {
    let h = 0x811c9dc5;
    const s = safe(text);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return `weak${(h >>> 0).toString(16).padStart(8, '0')}`;
  }
  const data = new TextEncoder().encode(safe(text));
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
};
export const makeChatRoomId = async (a, b) => {
  const pair = [safe(a), safe(b)].sort().join('|');
  return `c_${(await sha256Hex(`chat:${pair}`)).slice(0, 20)}`;
};
export class FriendsCore {
  constructor({ signalingUrl = SIGNALING_URL } = {}) {
    this.signalingUrl = signalingUrl;
    this.identity = null;
    this._snapshot = { revision: '', friends: [], presence: {}, at: 0, pending: null };
    this._profiles = new Map();
    this.onError = () => {};
    this._backgroundQueue = Promise.resolve();
    this._backgroundRequests = new Map();
    this._dialogs = new Map();
    this._receipts = new Map();
    this._inboxRevision = '';
    this.chatE2eeV2 = CHAT_E2EE_V2;
    this.crypto = new FriendsCrypto({ request: (action, data) => this._req(action, data) });
    if (typeof document !== 'undefined') {
      if (!FriendsCore._visibilityHandler) {
        FriendsCore._visibilityHandler = () => {
          if (document.hidden) return;
          for (const core of FriendsCore._instances || []) core._resumeVisibleChats();
        };
        document.addEventListener('visibilitychange', FriendsCore._visibilityHandler);
      }
      (FriendsCore._instances || (FriendsCore._instances = new Set())).add(this);
    }
  }
  _resumeVisibleChats() {
    if (!this.isReady() || typeof document === 'undefined' || document.hidden) return;
    for (const d of this._dialogs.values()) if (d.views.size && !d.task) this.wakeChat(d.id, 0);
  }
  // Identity приходит только от основного приложения.
  setIdentity(identity = {}) {
    const previousFriendId = safe(this.identity?.friendId);
    const previousSession = safe(this.identity?.socialSession);
    this.identity = {
      friendId: safe(identity.friendId),
      displayName: safe(identity.displayName || 'Слушатель'),
      avatar: safe(identity.avatar || ''),
      yandexLinked: !!identity.yandexLinked,
      deviceStableId: safe(identity.deviceStableId || ''),
      socialSession: safe(identity.socialSession || ''),
      sessionExpiresAt: Number(identity.sessionExpiresAt || 0)
    };
    if (previousFriendId !== this.identity.friendId || previousSession !== this.identity.socialSession) {
      this.invalidateFriendsSnapshot('identity_changed');
      this._gameRecoveryCache = null; this._gameRecoveryTask = null;
    }
    if (previousFriendId !== this.identity.friendId) {
      for(const d of this._dialogs.values()){ clearTimeout(d.timer); d.views.clear(); }
      for(const r of this._receipts.values()) clearTimeout(r.timer);
      this._dialogs.clear(); this._receipts.clear(); this._inboxRevision='';
      clearTimeout(this._chatOutboxTimer);
    }
    this.crypto.setIdentity(this.identity);
    if(this.isReady() && previousSession!==this.identity.socialSession) this._scheduleOutbox(700);
    return this.identity;
  }
  isReady() {
    return !!(this.identity?.friendId && this.identity?.yandexLinked && this.identity?.socialSession && Number(this.identity?.sessionExpiresAt || 0) > Date.now());
  }
  async _fetchRaw(action, data = {}, { signed = true } = {}) {
    // Same cooldown as the main application. Check again when queued work starts.
    assertServerAvailable(action);
    const requestBody = JSON.stringify({
      action,
      ...(signed ? { displayName: this.identity.displayName, avatarUrl: this.identity.avatar } : {}),
      ...data
    });
    let response;
    let result;
    try {
      ({ response, result } = await meteredJsonFetch(this.signalingUrl, {
        action, initiator: 'friends_core',
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json', Accept: 'application/json',
            ...(signed ? { 'X-Vi3-Session': this.identity.socialSession } : {})
          },
          credentials: 'omit', mode: 'cors', body: requestBody
        }
      }));
    } catch (error) {
      this.onError(error);
      throw error;
    }
    registerServerBackoff(response);
    if (!response.ok || result.ok === false) {
      const error = new Error(`${action}: ${result.errorCode || result.error || result.reason || result.code || `http_${response.status}`}`);
      error.status = response.status;
      error.action = action;
      this.onError(error);
      throw error;
    }
    return result;
  }
  async _fetch(action,data={},options={}) {
    const start=performance.now();
    traceFriends('rpc_start',{action,source:'friends_core'});
    try {const result=await this._fetchRaw(action,data,options);traceFriends('rpc_end',{action,source:'friends_core',outcome:'ok',durationMs:performance.now()-start});return result;}
    catch(error){traceFriends('rpc_end',{action,source:'friends_core',outcome:error.status===429?'backoff':'error',status:error.status,code:error.message,durationMs:performance.now()-start});throw error;}
  }
  async _req(action, data = {}) {
    if (!this.isReady()) throw new Error('friends_identity_required');
    const background = ['friends_snapshot', 'presence_heartbeat', 'push_poll'].includes(action);
    const coalescedRead = ['chat_poll','game_invite_list_v2','game_invite_get_v2','game_draft'].includes(action) && data.write !== true;
    if (!background && !coalescedRead) return this._fetch(action, data, { signed: true });
    if (coalescedRead) {
      const key = `${action}:${JSON.stringify(data)}`;
      const prior = this._backgroundRequests.get(key);
      if (prior?.identity === this.identity) { recordSuppressedCloudAttempt({action,reason:'single_flight_join'}); return prior.task; }
      const identity = this.identity;
      const task = this._fetch(action,data,{signed:true});
      const entry = {identity,task}; this._backgroundRequests.set(key,entry);
      try { return await task; } finally { if(this._backgroundRequests.get(key)===entry)this._backgroundRequests.delete(key); }
    }
    // Coalesce identical pending background reads; different reads run sequentially.
    if (this._backgroundRequests.has(action)) {
      traceFriends('rpc_coalesced',{action,source:'friends_core',outcome:'joined'});
      recordSuppressedCloudAttempt({ action, reason: 'single_flight_join' });
      return this._backgroundRequests.get(action);
    }
    const identity = this.identity;
    const run = () => {
      if (this.identity !== identity || !this.isReady()) throw new Error('friends_identity_changed');
      return this._fetch(action, data, { signed: true });
    };
    const request = this._backgroundQueue.then(run, run);
    this._backgroundQueue = request.catch(() => null);
    this._backgroundRequests.set(action, request);
    try { return await request; }
    finally {
      if (this._backgroundRequests.get(action) === request) this._backgroundRequests.delete(action);
    }
  }
  async register() {
    await this.crypto.ensureDevice();
    return true;
  }
  invalidateFriendsSnapshot(reason = 'manual') {
    this._snapshot = { revision: '', friends: [], presence: {}, at: 0, pending: null, reason };
    this._profiles.clear();
    return true;
  }
  async getFriendsSnapshot({ force = false } = {}) {
    if (!force && this._snapshot.at > 0) {
      return {
        version: 1,
        revision: this._snapshot.revision,
        items: this._snapshot.friends,
        presence: { ...this._snapshot.presence },
        generatedAt: this._snapshot.at,
        cached: true
      };
    }
    if (this._snapshot.pending) return this._snapshot.pending;

    this._snapshot.pending = this._req('friends_snapshot', {})
      .then(result => {
        const snapshot = result?.snapshot || {};
        const friends = Array.isArray(snapshot.items) ? snapshot.items : [];
        const presence = snapshot.presence && typeof snapshot.presence === 'object' ? snapshot.presence : {};
        friends.forEach(item => {
          if (item?.friendId && item?.profile) this._profiles.set(item.friendId, item.profile);
        });
        this._snapshot = {
          revision: safe(snapshot.revision),
          friends,
          presence,
          at: Number(snapshot.generatedAt || Date.now()),
          pending: null
        };
        return {
          version: 1,
          revision: this._snapshot.revision,
          items: friends,
          presence: { ...presence },
          generatedAt: this._snapshot.at,
          cached: false
        };
      })
      .finally(() => {
        this._snapshot.pending = null;
      });

    return this._snapshot.pending;
  }
  async getFriendList({ force = false } = {}) {
    return (await this.getFriendsSnapshot({ force })).items;
  }
  async heartbeat({ gameId = '', roomId = '' } = {}) {
    // Сервер подавляет push по чату и приглашениям, пока приложение открыто на экране.
    const foreground = typeof document === 'undefined' ? false : document.visibilityState !== 'hidden';
    return this._req('presence_heartbeat', { deviceId: this.identity.deviceStableId || 'web', gameId: safe(gameId), roomId: safe(roomId), foreground });
  }
  async getPresence(friendIds = [], { force = false } = {}) {
    const ids = [...new Set(friendIds.map(safe).filter(Boolean))].slice(0, 50);
    if (!ids.length) return {};
    const snapshot = await this.getFriendsSnapshot({ force });
    return Object.fromEntries(ids.map(id => [id, snapshot.presence[id] || { online: false }]));
  }
  async createChatEnvelope({ toFriendId, text, replyToMsgId = '', replyText = '', clientMsgId = '' }) {
    const cryptoPack = await this.crypto.encryptPayload({ friendId: toFriendId, clientMsgId, kind: 'message', payload: { type: 'message', text: safe(text).slice(0, 1000), replyToMsgId: safe(replyToMsgId), replyText: safe(replyText).slice(0, 160), reactions: {} } });
    return { friendId: safe(toFriendId), senderId: safe(this.identity?.friendId), clientMsgId: cryptoPack.clientMsgId, createdAt: Date.now(), cryptoVersion: 2, crypto: cryptoPack };
  }
  async registerChatPeer(peerId) { return this._req('chat_peer_register', { friendId: safe(peerId?.friendId), peerId: safe(peerId?.peerId) }); }
  async sendChatPeerSignal({friendId,fromPeerId,type,data}={}) { return this._req('chat_peer_signal_send',{friendId:safe(friendId),fromPeerId:safe(fromPeerId),type:safe(type),data}); }
  async pollChatPeerSignals({friendId,peerId}={}) { const r=await this._req('chat_peer_signal_poll',{friendId:safe(friendId),peerId:safe(peerId)}); return Array.isArray(r.messages)?r.messages:[]; }
  async ackChatPeerSignal({friendId,peerId,seq}={}) { return this._req('chat_peer_signal_ack',{friendId:safe(friendId),peerId:safe(peerId),seq:safe(seq)}); }
  async sendChatBatch(items = []) {
    const normalized = (Array.isArray(items) ? items : []).slice(0, 20).map(item => ({ toFriendId: safe(item?.toFriendId), clientMsgId: safe(item?.clientMsgId || item?.crypto?.clientMsgId), crypto: item?.crypto }));
    if (!normalized.length) return [];
    const result = await this._req('chat_send_batch_v2', { items: normalized });
    return Array.isArray(result.results) ? result.results : [];
  }
  _scheduleOutbox(ms){
    clearTimeout(this._chatOutboxTimer);
    this._chatOutboxTimer=setTimeout(()=>this.flushChatOutbox().catch(()=>{}),ms);
  }
  async _outbox(mode,operation){
    const db=await new Promise((resolve,reject)=>{
      const r=indexedDB.open('vi3-chat-outbox-v2',1);
      r.onupgradeneeded=()=>r.result.createObjectStore('outbox',{keyPath:'key'});
      r.onerror=()=>reject(r.error); r.onsuccess=()=>resolve(r.result);
    });
    try {
      return await new Promise((resolve,reject)=>{
        const tx=db.transaction('outbox',mode), request=operation(tx.objectStore('outbox'));
        tx.oncomplete=()=>resolve(request?.result); tx.onabort=()=>reject(tx.error);
      });
    } finally {db.close();}
  }
  async enqueueChatEnvelope(envelope){
    const {senderId,friendId,clientMsgId,crypto,createdAt}=envelope;
    if(!this.isReady()||senderId!==this.identity.friendId||!friendId||!clientMsgId||!crypto) throw new Error('chat_envelope_invalid');
    const key=JSON.stringify([senderId,friendId,clientMsgId]);
    await this._outbox('readwrite',store=>store.put({key,senderId,friendId,clientMsgId,crypto,createdAt}));
    traceFriends('outbox_enqueue',{action:'chat_outbox',source:'friends_core',trigger:'enqueue',mode:'queued'});
    this._scheduleOutbox(500);
    return true;
  }
  async sendChatMessage(args){
    const envelope=await this.createChatEnvelope(args);
    await this.enqueueChatEnvelope(envelope);
    const results=await this.flushChatOutbox();
    return results.find(x=>x.clientMsgId===envelope.clientMsgId)||{ok:false,queued:true};
  }
  async flushChatOutbox(){
    if(!this.isReady()||!globalThis.indexedDB)return [];
    clearTimeout(this._chatOutboxTimer);
    if(this._flushing){ this._again=true; return this._flushing; }
    const owner=this.identity.friendId;
    this._flushing=(async()=>{
      const results=[];
      do {
        this._again=false;
        const rows=(await this._outbox('readonly',s=>s.getAll())).filter(x=>{
          if(x.senderId)return x.senderId===owner;
          try {return JSON.parse(atob(x.crypto.aad.replace(/-/g,'+').replace(/_/g,'/'))).fromFriendId===owner;}catch{return false;}
        }).sort((a,b)=>a.createdAt-b.createdAt);
        traceFriends('outbox_flush_start',{action:'chat_outbox',source:'friends_core',trigger:'timer',mode:'flush',queueCount:rows.length});
        for(let i=0;i<rows.length;i+=20){
          if(owner!==this.identity?.friendId)throw new Error('friends_identity_changed');
          const batch=rows.slice(i,i+20);
          const reply=await this.sendChatBatch(batch.map(x=>({toFriendId:x.friendId,crypto:x.crypto,clientMsgId:x.clientMsgId})));
          const ack=batch.filter((x,k)=>reply[k]?.ok&&reply[k].msgId&&reply[k].clientMsgId===x.clientMsgId);
          traceFriends('outbox_batch_end',{action:'chat_send_batch_v2',source:'friends_core',trigger:'timer',mode:ack.length===batch.length?'ack':'error',batchSize:batch.length,items:ack.length});
          if(ack.length)await this._outbox('readwrite',s=>{for(const x of ack)s.delete(x.key);});
          if(owner!==this.identity?.friendId)throw new Error('friends_identity_changed');
          results.push(...reply);
          for(const id of new Set(ack.map(x=>x.friendId)))this.wakeChat(id,0);
          if(ack.length<batch.length){this._scheduleOutbox(60000);return results;}
        }
      }while(this._again);
      return results;
    })();
    try{return await this._flushing;}catch(error){traceFriends('outbox_flush_error',{action:'chat_outbox',source:'friends_core',trigger:'timer',mode:'error',code:error?.message||''});this._scheduleOutbox(30000);throw error;}
    finally{this._flushing=null;}
  }
  async sendChatEnvelope(envelope) {
    const toFriendId = safe(envelope?.recipientId || envelope?.friendId);
    if (!envelope || envelope.senderId !== safe(this.identity?.friendId) || !toFriendId || !envelope.crypto) throw new Error('chat_envelope_sender_mismatch');
    return this._req('chat_send_v2', { toFriendId, clientMsgId: safe(envelope.clientMsgId), crypto: envelope.crypto });
  }
  async decryptChatEnvelope(envelope) {
    const senderId = safe(envelope?.senderId || envelope?.fromFriendId);
    const recipientId = safe(envelope?.friendId || envelope?.toFriendId || this.identity?.friendId);
    if (!envelope || senderId === safe(this.identity?.friendId) || recipientId !== safe(this.identity?.friendId) || !envelope.crypto) throw new Error('chat_envelope_invalid');
    return this.crypto.decryptMessage({ msgId: safe(envelope.clientMsgId), clientMsgId: safe(envelope.clientMsgId), fromFriendId: senderId, toFriendId: recipientId, createdAt: Number(envelope.createdAt || Date.now()), cryptoVersion: 2, crypto: envelope.crypto });
  }
  async reactChatMessage({ friendId, msgId, emoji, message = null }) {
    if (Number(message?.cryptoVersion || 0) !== 2) {
      throw new Error('chat_e2ee_message_required');
    }
    let current = message;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (current.decryptFailed || current.deletedAt) {
        throw new Error('chat_message_not_editable');
      }
      const reactions = { ...(current.reactions || {}) };
      const me = this.identity.friendId;
      const value = safe(emoji).slice(0, 8);
      let mine = Array.isArray(reactions[me]) ? [...reactions[me]] : reactions[me] ? [reactions[me]] : [];
      mine = mine.includes(value) ? mine.filter(item => item !== value) : [...mine, value].slice(-3);
      if (mine.length) reactions[me] = mine;
      else delete reactions[me];
      const cryptoPack = await this.crypto.encryptPayload({ friendId, kind: 'reaction', subjectMsgId: msgId, payload: { type: 'message', text: safe(current.text).slice(0, 1000), replyToMsgId: safe(current.replyToMsgId), replyText: safe(current.replyText).slice(0, 160), reactions } });
      try {
        const result = await this._req('chat_update_v2', { friendId: safe(friendId), msgId: safe(msgId), expectedRevision: Number(current.revision || 1), crypto: cryptoPack });
        return { ...result, reactions };
      } catch (error) {
        if (!String(error?.message || '').includes('chat_revision_conflict') || attempt >= 2) {
          throw error;
        }
        current = await this.getChatMessage({ friendId, msgId });
        if (!current) throw new Error('chat_message_not_found');
      }
    }
    throw new Error('chat_revision_conflict');
  }
  async deleteChatMessage({ friendId, msgId, message = null }) {
    if (Number(message?.cryptoVersion || 0) !== 2) {
      throw new Error('chat_e2ee_message_required');
    }
    const deletedAt = Date.now();
    const cryptoPack = await this.crypto.encryptPayload({ friendId, kind: 'tombstone', subjectMsgId: msgId, payload: { type: 'tombstone', deletedAt } });
    return this._req('chat_delete_v2', { friendId: safe(friendId), msgId: safe(msgId), expectedRevision: Number(message?.revision || 1), deletedAt, crypto: cryptoPack });
  }
  // Адаптивный темп опроса открытого видимого чата: горячее окно 1 мин, затем 10 с, 30 с и 2 мин.
  // Любая активность (ввод, отправка, новое сообщение, возврат на вкладку) снова включает горячее окно.
  static _pollDelay(idleMs){ if(idleMs<60000)return 4000; if(idleMs<180000)return 15000; if(idleMs<300000)return 30000; return 120000; }
  _dialog(id){
    if(!this._dialogs.has(id))this._dialogs.set(id,{id,views:new Set(),rows:[],empty:0,full:0,at:0,active:Date.now()});
    return this._dialogs.get(id);
  }
  watchChat(id,view){
    const d=this._dialog(id);
    d.views.add(view); d.active=Date.now();
    if(d.at && this.isReady())view(this._liveRows(d));
    if(!d.task && !d.timer)this.wakeChat(id,0);
    return ()=>{
      d.views.delete(view);
      if(!d.views.size){clearTimeout(d.timer);d.timer=0;if(!d.task)this._dialogs.delete(id);}
    };
  }
  _liveRows(d){
    const cutoff=Date.now()+(d.delta||0)-(d.days||30)*86400000;
    return d.rows.filter(m=>m.createdAt>=cutoff);
  }
  wakeChat(id,delay=0){
    const d=this._dialogs.get(id);
    if(!d?.views.size)return false;
    d.active=Date.now(); d.empty=0;
    if(d.task){if(delay<15000)d.dirty=true;return true;}
    this._armChat(d,delay);return true;
  }
  _armChat(d,delay){
    if(!d.views.size||this._dialogs.get(d.id)!==d)return;
    if(typeof document!=='undefined'&&document.hidden){clearTimeout(d.timer);d.timer=0;d.due=0;return;}
    const due=Date.now()+delay;
    if(d.timer&&d.due<=due)return;
    clearTimeout(d.timer); d.due=due;
    d.timer=setTimeout(()=>{
      d.timer=0;
      if(typeof document!=='undefined'&&document.hidden)return;
      if(!d.views.size||this._dialogs.get(d.id)!==d)return;
      this.getChatMessages({friendId:d.id}).catch(()=>{});
    },delay);
  }
  async getChatMessages({friendId,after=0,cached=false,forceFull=false}={}){
    if(!this.isReady())throw new Error('friends_identity_required');
    const id=safe(friendId),d=this._dialog(id),owner=this.identity.friendId;
    if(cached && d.at && !forceFull)return this._liveRows(d);
    if(!d.task){
      clearTimeout(d.timer);d.timer=0;
      const syncStartedAt=performance.now();
      const syncTrigger=forceFull?'recovery':!d.cursor?'initial':d.dirty?'direct':'timer';
      const full=forceFull||!d.cursor||Date.now()-(d.full||0)>=900000;
      d.task=(async()=>{
        const generation=d.generation||0;
        traceFriends('chat_sync_start',{action:'chat_sync',source:'chat_manager',trigger:syncTrigger,mode:full?'snapshot':'delta'});
        const res=await this._req('chat_sync',full
          ?{friendId:id,snapshot:true}
          :{friendId:id,cursor:d.cursor||'',knownMsgRev:d.knownMsgRev||'',knownRcptRev:d.knownRcptRev||'',knownPrefRev:d.knownPrefRev||''});
        if(this._dialogs.get(id)!==d||owner!==this.identity?.friendId)throw new Error('friends_identity_changed');
        if((d.generation||0)!==generation)return;
        let changed=false;
        d.snapshotNoCursor=false;
        if(res.notModified){
          d.knownMsgRev=res.msgRev||d.knownMsgRev||''; d.knownRcptRev=res.rcptRev||d.knownRcptRev||''; d.knownPrefRev=res.prefRev||d.knownPrefRev||'';
          if(res.cursor)d.cursor=res.cursor;
          const cutoff=Number(res.cutoff||0);
          if(cutoff&&cutoff!==d.cutoff){
            d.cutoff=cutoff; d.days=res.retentionDays||d.days;
            const kept=d.rows.filter(m=>Number(m.createdAt||0)>=cutoff);
            if(kept.length!==d.rows.length){d.rows=kept;changed=true;}
          }
        }
        if(!res.notModified){
          const incoming=await this.crypto.decryptMessages(res.items||[]);
          if(this._dialogs.get(id)!==d||owner!==this.identity?.friendId)throw new Error('friends_identity_changed');
          if((d.generation||0)!==generation)return;
          d.days=res.retentionDays||30; d.delta=res.serverNow?res.serverNow-Date.now():0;
          const receipts=new Map((res.receipts||[]).map(r=>[r.msgId,r]));
          const merged=new Map((res.snapshot?[]:d.rows).map(m=>[m.msgId,m]));
          for(const m of incoming){
            const prev=merged.get(m.msgId);
            if(!prev||Number(m.revision||1)>=Number(prev.revision||1))merged.set(m.msgId,m);
          }
          for(const [msgId,r] of receipts){
            const m=merged.get(msgId);
            if(m)merged.set(msgId,{...m,deliveredAt:Math.max(Number(m.deliveredAt||0),Number(r.deliveredAt||0)),readAt:Math.max(Number(m.readAt||0),Number(r.readAt||0)),updatedAt:Math.max(Number(m.updatedAt||0),Number(r.updatedAt||0))});
          }
          const cutoff=Number(res.cutoff||0);
          const rows=[...merged.values()].filter(m=>!cutoff||Number(m.createdAt||0)>=cutoff).sort((a,b)=>Number(a.createdAt||0)-Number(b.createdAt||0));
          changed=!!res.snapshot||incoming.length>0||receipts.size>0||rows.length!==d.rows.length;
          d.rows=rows;
          d.cutoff=cutoff;
          d.cursor=res.cursor||d.cursor||'';
          d.knownMsgRev=res.msgRev||''; d.knownRcptRev=res.rcptRev||''; d.knownPrefRev=res.prefRev||'';
          d.snapshotNoCursor=res.snapshot===true&&!res.cursor;
          if(incoming.some(m=>m.decryptFailed)){d.cursor='';d.full=0;d.failures=2;d.cryptoBackoff=true;}
          else if(res.more){d.knownMsgRev='';d.knownRcptRev='';d.knownPrefRev='';d.dirty=true;}
          else if(full||res.snapshot)d.full=Date.now();
        }
        d.at=Date.now();d.empty=changed?0:d.empty+1;if(!d.cryptoBackoff)d.failures=0;d.cryptoBackoff=false;if(changed)d.active=Date.now();
        traceFriends('chat_sync_end',{action:'chat_sync',source:'chat_manager',trigger:syncTrigger,mode:res.notModified?'not_modified':res.snapshot?'snapshot':'delta',durationMs:performance.now()-syncStartedAt,items:changed?d.rows.length:0});
        if(changed)for(const view of d.views){try{view(this._liveRows(d));}catch(e){console.warn('chat_view_error',e.name);}}
      })().catch(err=>{
        d.failures=(d.failures||0)+1;
        traceFriends('chat_sync_error',{action:'chat_sync',source:'chat_manager',trigger:syncTrigger,mode:full?'snapshot':'delta',durationMs:performance.now()-syncStartedAt,code:err?.message||''});
        if(/friendship_required|player_not_registered/.test(err.message)){d.rows=[];d.cursor='';d.knownMsgRev='';d.knownRcptRev='';d.knownPrefRev='';d.full=0;for(const view of d.views)view([]);}
        throw err;
      }).finally(()=>{
        d.task=null;
        const visible=typeof document==='undefined'||!document.hidden;
        const active=!!d.views.size&&visible;
        // Пустые опросы (notModified) отодвигаются: каждый chat_sync — отдельные YDB-запросы,
        // а в отчётах 8 из 10 таких вызовов приходят без единого нового сообщения.
        const baseWait=d.snapshotNoCursor?10000:FriendsCore._pollDelay(Date.now()-(d.active||Date.now()));
        const adaptiveWait=d.empty>=4?Math.min(20000,baseWait*3):d.empty>=2?Math.min(15000,baseWait*2):baseWait;
        const wait=d.failures?Math.min(120000,15000*2**d.failures):d.dirty?150:(active?adaptiveWait:0);
        d.dirty=false;
        if(active)this._armChat(d,wait);
        if(!d.views.size&&this._dialogs.get(id)===d)this._dialogs.delete(id);
      });
    }
    await d.task;
    return this._liveRows(d).filter(m=>Math.max(m.createdAt||0,m.updatedAt||0,m.readAt||0,m.deliveredAt||0)>after);
  }
  async getChatMessage({ friendId, msgId } = {}) {
    const result = await this._req('chat_message_get', { friendId: safe(friendId), msgId: safe(msgId) });
    if (!result.message) return null;
    return this.crypto.decryptMessage(result.message);
  }
  async getOwnCryptoDevices() {
    const result = await this._req('crypto_device_self_list', {});
    return Array.isArray(result.items) ? result.items : [];
  }
  async getCryptoDevices(friendId) {
    return this.crypto.listDevices(friendId);
  }
  async getLocalCryptoDevice() {
    return this.crypto.getLocalDeviceInfo();
  }
  async revokeCryptoDevice(deviceId) {
    const local = await this.crypto.getLocalDeviceInfo();
    const result = await this._req('crypto_device_revoke', { deviceId: safe(deviceId) });
    if (local?.deviceId === safe(deviceId)) {
      await this.crypto.resetLocalDevice();
    }
    return result;
  }
  async resetCryptoDevices() {
    const result = await this._req('crypto_device_reset', {});
    await this.crypto.resetLocalDevice();
    await this.crypto.ensureDevice();
    return result;
  }
  async getSafetyNumber(friendId) {
    return this.crypto.buildSafetyNumber(friendId);
  }
  getSafetyVerification(friendId) {
    return this.crypto.getSafetyVerification(friendId);
  }
  setSafetyVerified(friendId, safety) {
    return this.crypto.setSafetyVerified(friendId, safety);
  }
  async clearChat(friendId) {
    const id=safe(friendId);
    const result=await this._req('chat_clear', { friendId:id });
    const d=this._dialogs.get(id);
    if(d){
      d.generation=(d.generation||0)+1;
      d.rows=[];d.known={};d.full=0;d.at=Date.now();d.empty=0;
      for(const view of d.views){try{view([]);}catch(e){console.warn('chat_view_error',e.name);}}
      this.wakeChat(id,0);
    }
    return result;
  }
  async getChatSettings(friendId) {
    const res = await this._req('chat_settings_get', { friendId: safe(friendId) });
    return res.settings || { retentionDays: 30, clearedBefore: 0 };
  }
  async setChatRetention(friendId, retentionDays) {
    return this._req('chat_settings_set', { friendId: safe(friendId), retentionDays: Number(retentionDays) });
  }
  async purgeChatForBoth(friendId) {
    const id=safe(friendId);
    const result=await this._req('chat_purge_both', { friendId:id });
    const d=this._dialogs.get(id);
    if(d){
      d.generation=(d.generation||0)+1;
      d.rows=[];d.known={};d.full=0;d.at=Date.now();d.empty=0;
      for(const view of d.views){try{view([]);}catch(e){console.warn('chat_view_error',e.name);}}
      this.wakeChat(id,800);
    }
    return result;
  }
  async markChatDelivered(args){return this._queueReceipt(args,false);}
  async markChatRead(args){return this._queueReceipt(args,true);}
  _queueReceipt({friendId,msgId,msgIds=[]},read){
    const ids=[...msgIds,msgId].filter(Boolean);
    if(!ids.length||!friendId||!this.isReady())return {queued:0};
    const r=this._receipts.get(friendId)||{pending:new Map(),sent:new Map()};
    this._receipts.set(friendId,r);
    for(const id of ids){
      if(r.sent.get(id)||(!read&&r.sent.has(id)))continue;
      r.pending.set(id,read||!!r.pending.get(id));
    }
    const drain=async()=>{
      if(this._receipts.get(friendId)!==r)return;
      let wait=1800;
      try{
        for(const mode of [true,false]){
          const ids=[...r.pending].filter(([,v])=>v===mode).slice(0,80).map(([k])=>k);
          if(!ids.length||this._receipts.get(friendId)!==r)continue;
          await this._req(mode?'chat_read':'chat_delivery',{friendId,msgIds:ids});
          for(const id of ids){if(r.pending.get(id)===mode)r.pending.delete(id);r.sent.set(id,mode);}
          while(r.sent.size>500)r.sent.delete(r.sent.keys().next().value);
        }
      }catch{wait=30000;}
      r.timer=r.pending.size&&this._receipts.get(friendId)===r?setTimeout(drain,wait):0;
    };
    if(!r.timer&&r.pending.size)r.timer=setTimeout(drain,1800);
    return {queued:r.pending.size};
  }
  async getRtcConfig() {
    return this._req('rtc_config', {});
  }
  async getVoiceHistory(friendId) {
    const res = await this._req('voice_history', { friendId: safe(friendId) });
    return Array.isArray(res.items) ? res.items : [];
  }
  async createVoiceCall({ toFriendId, peerId } = {}) {
    return this._req('voice_call_create', { toFriendId: safe(toFriendId), peerId: safe(peerId) });
  }
  async joinVoiceCall({ friendId, callId = '', roomId, roomSecret, peerId } = {}) {
    return this._req('voice_call_join', { friendId: safe(friendId), callId: safe(callId), roomId: safe(roomId), roomSecret: safe(roomSecret), peerId: safe(peerId) });
  }
  async endVoiceCall({ friendId, callId = '', roomId = '', roomSecret = '', status = 'ended', durationSec = 0 } = {}) {
    return this._req('voice_call_end', { friendId: safe(friendId), callId: safe(callId), roomId: safe(roomId), roomSecret: safe(roomSecret), status: safe(status), durationSec: Number(durationSec || 0) });
  }
  async getRoom(roomId, roomSecret = '') {
    return this._req('room_get', { roomId: safe(roomId), roomSecret: safe(roomSecret) });
  }
  async sendVoiceSignal({ roomId, roomSecret, fromPeerId, toPeerId, type, data } = {}) {
    return this._req('signal_send', { roomId: safe(roomId), roomSecret: safe(roomSecret), fromPeerId: safe(fromPeerId), toPeerId: safe(toPeerId), type: safe(type), payload: data });
  }
  async pollVoiceSignals({ roomId, roomSecret, peerId } = {}) {
    const res = await this._req('signal_poll', { roomId: safe(roomId), roomSecret: safe(roomSecret), peerId: safe(peerId) });
    return Array.isArray(res.messages) ? res.messages : [];
  }
  async removeFriend(friendId) {
    const result = await this._req('friend_remove', { targetId: safe(friendId) });
    this.invalidateFriendsSnapshot('friend_removed');
    return result;
  }
  async createInvite() {
    const res = await this._req('friend_invite_create', {});
    const url = `${location.origin}/?addFriend=${encodeURIComponent(res.inviteId)}&key=${encodeURIComponent(res.secret)}`;
    return { ...res, url, code: shortCode(res.inviteId) };
  }
  async acceptInvite({ inviteId, secret }) {
    const result = await this._req('friend_invite_accept', { inviteId: safe(inviteId), secret: safe(secret) });
    this.invalidateFriendsSnapshot('friend_invite_accepted');
    return result;
  }
  async getInviteInfo(inviteId, secret) {
    const result = await this._fetch('friend_invite_get', {
      inviteId: safe(inviteId),
      secret: safe(secret)
    }, { signed: false });
    return result.invite;
  }
  async sendPush({ toFriendId, kind = 'GENERIC', text = '', gameId = '' } = {}) {
    return this._req('push_send', { toFriendId: safe(toFriendId), kind: safe(kind || 'GENERIC').slice(0, 40), text: safe(text).slice(0, 300), gameId: safe(gameId) });
  }
  async getGameRecoveryState({force=false}={}) {
    const at=Date.now();
    if (!force && this._gameRecoveryCache?.until>at) return this._gameRecoveryCache.value;
    if (this._gameRecoveryTask) return this._gameRecoveryTask;
    const identity = this.identity;
    const task=this._req('game_draft',{gameId:'war_hearts',write:false,recoveryInfo:true})
      .then(value=>{if(this.identity!==identity)throw new Error('friends_identity_changed');this._gameRecoveryCache={until:Date.now()+15000,value};this.onGameRecoveryState?.(value);return value;});
    this._gameRecoveryTask=task;
    try{return await task;}finally{if(this._gameRecoveryTask===task)this._gameRecoveryTask=null;}
  }
  async resetWaitingGame({confirm=false,roomId=''}={}) { this._gameRecoveryCache=null; return this._req('game_reset_waiting',{confirm:!!confirm,roomId:safe(roomId),gameId:'war_hearts'}); }
  async createGameInvite({toFriendId,gameId='war_hearts',requestId}={}) { return this._req('game_invite_create_v2',{toFriendId:safe(toFriendId),gameId:safe(gameId),requestId:safe(requestId)}); }
  async getGameInvite(inviteId) { return this._req('game_invite_get_v2',{inviteId:safe(inviteId)}); }
  async listGameInvites({cursor='',revision=''}={}) { const result=await this._req('game_invite_list_v2',{cursor:safe(cursor),revision:safe(revision)}); return result; }
  async respondGameInvite(inviteId,response) { return this._req('game_invite_respond_v2',{inviteId:safe(inviteId),response:safe(response)}); }
  async connectGameInvite(inviteId,instanceId) { return this._req('game_invite_connect_v2',{inviteId:safe(inviteId),instanceId:safe(instanceId)}); }
  async listGameInviteBlocks({cursor=''}={}) { return this._req('game_invite_blocks_v2',{cursor:safe(cursor)}); }
  async setGameInviteBlock(friendId,blocked=true) { return this._req('game_invite_block_v2',{friendId:safe(friendId),blocked:!!blocked}); }
  async getPushes() {
    const device = await this.crypto.ensureDevice();
    const full=this._pushDevice!==device.deviceId||Date.now()-(this._pushFull||0)>=300000;
    const startedAt=performance.now();
    traceFriends('push_inbox_sync_start',{action:'push_poll',source:'friends_core',trigger:'timer',mode:full?'initial':this._inboxRevision?'revision':'recovery'});
    const res=await this._req('push_poll',{deviceId:device.deviceId,knownRev:full?'':this._inboxRevision});
    if(full)this._pushFull=Date.now();
    this._pushDevice=device.deviceId;
    this._inboxRevision=res.items?.length?'':safe(res.rev);
    const items=Array.isArray(res.items)?res.items:[];
    traceFriends('push_inbox_sync_end',{action:'push_poll',source:'friends_core',trigger:'timer',mode:res.notModified?'not_modified':items.length?'snapshot':'revision',durationMs:performance.now()-startedAt,items:items.length,notModified:res.notModified===true});
    return res?.notModified ? [] : items;
  }
  async ackPushes(pushIds = []) {
    const ids = [...new Set((Array.isArray(pushIds) ? pushIds : [pushIds]).map(safe).filter(Boolean))].slice(0, 100);
    if (!ids.length) return { ok: true, acked: 0 };
    const device = await this.crypto.ensureDevice();
    const result=await this._req('push_ack', { deviceId: device.deviceId, pushIds: ids });
    traceFriends('push_inbox_ack',{action:'push_ack',source:'friends_core',trigger:'push',mode:'ack',items:Math.min(ids.length,Number(result?.acked)||0)});
    return result;
  }
  async getProfile(targetId) {
    const id = safe(targetId);
    if (!id) return null;
    if (this._profiles.has(id)) return this._profiles.get(id);
    const res = await this._req('profile_get', { targetId: id });
    if (res.profile) this._profiles.set(id, res.profile);
    return res.profile || null;
  }
  async getWebPushConfig() {
    return this._req('webpush_config', {});
  }
  async subscribeWebPush(subscription) {
    return this._req('webpush_subscribe', { subscription, userAgent: navigator.userAgent || '' });
  }
  async unsubscribeWebPush(subscriptionOrEndpoint) {
    const endpoint = typeof subscriptionOrEndpoint === 'string' ? subscriptionOrEndpoint : subscriptionOrEndpoint?.endpoint || '';
    return this._req('webpush_unsubscribe', { endpoint });
  }
  async createNearbyFriendCode() {
    return this._req('nearby_friend_create', {});
  }
  async joinNearbyFriendCode(code) {
    const result = await this._req('nearby_friend_join', { code: safe(code).replace(/\D/g, '').slice(0, 6) });
    this.invalidateFriendsSnapshot('nearby_friend_joined');
    return result;
  }
  async ackVoiceSignals({ roomId, roomSecret, peerId, seqs = [] } = {}) {
    return this._req('signal_ack', { roomId: safe(roomId), roomSecret: safe(roomSecret), peerId: safe(peerId), seqs: [...new Set((Array.isArray(seqs) ? seqs : []).map(safe).filter(Boolean))].slice(0, 200) });
  }
}
const shortCode = inviteId =>
  safe(inviteId)
    .replace(/[^a-z0-9]/gi, '')
    .slice(-6)
    .toUpperCase();
export default FriendsCore;
