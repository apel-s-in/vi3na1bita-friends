// /Friends/voice-direct-probe.js
// Предварительная проверка возможности прямого WebRTC-соединения без TURN.
// Только STUN: медиа идёт напрямую, сервер в проверке не участвует.
const STUN_SERVERS = ['stun:stun.sipnet.ru:3478', 'stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:19302'];
const CACHE_KEY = 'vf_voice_direct_probe_v1';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const readCache = () => {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (raw && raw.at && Date.now() - raw.at < CACHE_TTL_MS) return raw;
  } catch {}
  return null;
};
export const getCachedDirectVoiceProbe = () => {
  const cached = readCache();
  return cached ? { ok: cached.ok, mapped: cached.mapped || '', at: cached.at } : null;
};
export const probeDirectVoice = async ({ timeoutMs = 5000 } = {}) => {
  const cached = readCache();
  if (cached) return { ok: cached.ok, mapped: cached.mapped || '', at: cached.at, cached: true };
  if (typeof RTCPeerConnection !== 'function') return { ok: null, reason: 'webrtc_unavailable' };
  const result = await new Promise(resolve => {
    let pc = null;
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      try { pc?.close?.(); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'stun_timeout' }), timeoutMs);
    try {
      pc = new RTCPeerConnection({ iceServers: STUN_SERVERS.map(urls => ({ urls })) });
      pc.createDataChannel('probe');
      pc.onicecandidate = e => {
        const c = e.candidate;
        if (!c) return;
        if (c.type === 'srflx' || c.type === 'prflx') {
          clearTimeout(timer);
          finish({ ok: true, mapped: `${c.address || c.ip || ''}:${c.port || 0}`, candidateType: c.type });
        }
      };
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => finish({ ok: false, reason: 'offer_failed' }));
    } catch {
      finish({ ok: false, reason: 'probe_failed' });
    }
  });
  try {
    const record = { ok: result.ok === true, mapped: result.mapped || '', at: Date.now() };
    if (result.ok !== null) localStorage.setItem(CACHE_KEY, JSON.stringify(record));
  } catch {}
  return result;
};
export default { probeDirectVoice, getCachedDirectVoiceProbe };
