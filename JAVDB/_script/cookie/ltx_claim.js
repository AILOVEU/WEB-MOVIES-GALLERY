// LTX 新站「领取资源链接」批处理（2027-01-01 上线）
// 背景：2026-12-28 站方把 link 挪进 res: 资源系统；2027-01-01 逆出 POST /api/resources/claim
//   body: {items:[{code, resourceId}]}  走同款 ECDH 加密会话
//   resp: {results:[{code, resourceId, link}], newlyClaimed, quota, releaseToken}
// 配额：匿名 60/天，登录后 tier1 120/天（按 /api/auth/me 的 resourceQuota.remaining 控制）。
//
// 前置：带代理 + 已过 Turnstile 的 Chrome 开 CDP（端口 9334 或 9333），已打开 https://ltxlib.dpdns.org/
// 用法（Node 22+）：
//   node _script/cookie/ltx_claim.js <PORT> <PLAN_JSON> <OUT_JSON> [MAX_ITEMS]
//   PLAN_JSON: [{code, resourceId}...]（按优先级排好；resourceId 缺省时只传 code）
//   MAX_ITEMS: 本轮最多领多少条；缺省/0 = 用服务器 current remaining。
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.argv[2] || '9334';
const PLAN = process.argv[3];
const OUT = process.argv[4];
const MAX_ARG = parseInt(process.argv[5] || '0', 10);
const BATCH = 10;
const PACE_MS = 400;

function gj(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p, agent: false }, r => {
      let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}
const sleep = ms => new Promise(s => setTimeout(s, ms));
(async () => {
  const plan = JSON.parse(fs.readFileSync(PLAN, 'utf8'));
  if (!Array.isArray(plan) || !plan.length) { console.error('ERR 计划为空'); process.exit(2); }
  const tabs = await gj('/json');
  const pg = tabs.find(x => x.type === 'page' && /ltxlib\.dpdns\.org/.test(x.url));
  if (!pg) { console.error('ERR 没有 ltxlib 标签页'); process.exit(1); }
  const ws = new WebSocket(pg.webSocketDebuggerUrl);
  let id = 0; const pend = {};
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend[m.id]) { pend[m.id](m); delete pend[m.id]; } };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const ev = async expr => {
    const i = ++id;
    const r = await new Promise((res, rej) => {
      pend[i] = m => m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const init = await ev(`(async()=>{
    if (window.__ltx && window.__ltx.call) return 'reuse';
    const TAG='ltx-api-response-v1';
    const b64u=s=>{s=s.replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';return Uint8Array.from(atob(s),c=>c.charCodeAt(0))};
    const b64enc=a=>{let s='';for(const b of a)s+=String.fromCharCode(b);return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')};
    const enc=new TextEncoder();
    const aad=(sid,rid,method,path,status,encoding)=>enc.encode(JSON.stringify([TAG,sid,rid,method.toUpperCase(),path,status,encoding]));
    async function session(){
      const kp=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
      const pub=b64enc(new Uint8Array(await crypto.subtle.exportKey('raw',kp.publicKey)));
      let r=await fetch('/api/crypto/session',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({v:1,publicKey:pub})});
      if(!r.ok)throw Error('session '+r.status+' '+(await r.text()).slice(0,120));
      const s=await r.json();
      const srv=await crypto.subtle.importKey('raw',b64u(s.publicKey),{name:'ECDH',namedCurve:'P-256'},false,[]);
      const bits=await crypto.subtle.deriveBits({name:'ECDH',public:srv},kp.privateKey,256);
      const hk=await crypto.subtle.importKey('raw',bits,'HKDF',false,['deriveKey']);
      const key=await crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:b64u(s.salt),info:enc.encode(TAG+':'+s.sid)},hk,{name:'AES-GCM',length:256},false,['decrypt']);
      window.__ltx={sess:{sid:s.sid,key,expiresAt:s.expiresAt}};
      return window.__ltx.sess;
    }
    async function call(method,path,body){
      let sess=window.__ltx&&window.__ltx.sess;
      if(!sess||(sess.expiresAt&&Date.now()>sess.expiresAt-5000))sess=await session();
      const rid=b64enc(crypto.getRandomValues(new Uint8Array(16)));
      const h={'X-LTX-Session':sess.sid,'X-LTX-Request':rid,Accept:'application/json'};
      const opt={method,credentials:'include',headers:h};
      if(body!==undefined){h['Content-Type']='application/json';opt.body=JSON.stringify(body);}
      let r=await fetch(path,opt);
      const ct=(r.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
      if(ct!=='application/vnd.ltx.encrypted+json')return {err:'HTTP '+r.status+' ct='+ct+' body='+(await r.text()).slice(0,300)};
      const e=await r.json();
      let plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64u(e.iv),additionalData:aad(e.sid,e.rid,method,path,r.status,e.encoding)},sess.key,b64u(e.body));
      if(e.encoding==='gzip')plain=await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      return JSON.parse(new TextDecoder().decode(plain));
    }
    await session();
    window.__ltx.call=call;
    return 'new';
  })()`);
  console.log('session:', init);

  const me = JSON.parse(await ev(`(async()=>JSON.stringify(await window.__ltx.call('GET','/api/auth/me',undefined)))()`));
  if (me.err) { console.error('ERR /api/auth/me:', me.err); process.exit(3); }
  const q0 = me.resourceQuota || {};
  console.log('auth:', me.authenticated, 'tier:', q0.tier, 'limit:', q0.limit, 'remaining:', q0.remaining);
  const bonus0 = q0.monthlyBonus ? (q0.monthlyBonus.remaining ?? 0) : 0;
  let budget = MAX_ARG > 0 ? MAX_ARG : ((q0.remaining ?? 0) + bonus0);
  if (budget <= 0) { console.log('配额为 0，未调用 claim'); fs.writeFileSync(OUT, JSON.stringify({quota_before: q0, claimed: [], newlyClaimed: [], errors: ['no_quota']})); ws.close(); process.exit(0); }
  // 逐批扫完整 plan，直到配额花完 / claimed 达到 budget / 计划扫完（有些条目 pending 不给链接且不扣配额）
  const todo = plan;
  const claimed = [], newly = [], errors = [], attempted = [];
  let lastQuota = q0;
  for (let off = 0; off < todo.length; off += BATCH) {
    if (claimed.length >= budget) break;
    const bonusLeft = lastQuota.monthlyBonus ? (lastQuota.monthlyBonus.remaining ?? 0) : 0;
    if (lastQuota.remaining != null && lastQuota.remaining <= 0 && bonusLeft <= 0) break;
    const chunk = todo.slice(off, off + BATCH);
    const before = claimed.length;
    const body = { items: chunk.map(x => x.resourceId ? { code: x.code, resourceId: x.resourceId } : { code: x.code }) };
    const out = JSON.parse(await ev(`(async()=>{try{return JSON.stringify(await window.__ltx.call('POST','/api/resources/claim',${JSON.stringify(body)}))}catch(e){return JSON.stringify({err:'EXC '+e.message})}})()`));
    if (out.err) { errors.push({offset: off, err: out.err}); console.error('ERR @', off, out.err); break; }
    if (out.error || out.reason) { errors.push({offset: off, error: out.error || '', reason: out.reason || ''}); console.error('ERR @', off, 'reason:', out.reason || out.error); break; }
    if (out.quota) lastQuota = out.quota;
    for (const x of chunk) if (x && x.code) attempted.push(x.code);
    for (const r of (out.results || [])) if (r && r.link) claimed.push({ code: r.code, resourceId: r.resourceId || '', link: r.link });
    for (const c of (out.newlyClaimed || [])) newly.push(c);
    console.log('progress', Math.min(off + chunk.length, todo.length), '/', todo.length, 'claimed:', claimed.length, 'remaining:', lastQuota.remaining);
    // 本批零收获且日配额已 0：说明月奖励没被放行/无可领，停止，避免空扫整张计划
    if (claimed.length === before && lastQuota.remaining != null && lastQuota.remaining <= 0) { console.log('配额已用尽且本批无收获，停止'); break; }
    await sleep(PACE_MS);
  }
  const doc = { at: new Date().toISOString(), quota_before: q0, quota_after: lastQuota, planned: todo.length, attempted, claimed, newlyClaimed: newly, errors };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(doc, null, 1));
  console.log('DONE claimed=' + claimed.length + ' newly=' + newly.length + ' -> ' + OUT);
  ws.close(); process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
