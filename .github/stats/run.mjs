// 統計タブの自動集計（GitHub Actionsから動かす）
// 公開中と同じ index.html を画面なしのブラウザで開き、サイトの集計処理（statRun）をそのまま動かす。
// Firebaseとのやり取りだけ、Googleログインの代わりに管理用の鍵（シークレット FIREBASE_SA）で行う。
import { chromium } from 'playwright';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const T0 = Date.now(), log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);

// ---- Firestore（管理用の鍵） ----
async function realStore() {
  const raw = process.env.FIREBASE_SA;
  if (!raw) throw new Error('シークレット FIREBASE_SA が設定されていません');
  const { initializeApp, cert } = await import('firebase-admin/app');
  const { getFirestore, Timestamp } = await import('firebase-admin/firestore');
  initializeApp({ credential: cert(JSON.parse(raw)) });
  const fs = getFirestore();
  // ページに渡すので、Firestoreの日時はミリ秒の数字に直す
  const plain = o => JSON.parse(JSON.stringify(o, (k, v) => v instanceof Timestamp ? v.toMillis() : v));
  return {
    async statGet(id) { const d = await fs.doc('stats/' + id).get(); return d.exists ? plain(d.data()) : null; },
    async statPut(id, data) { await fs.doc('stats/' + id).set(data); },
    async pubAll() {
      const q = await fs.collectionGroup('parts').get(), out = [];
      q.forEach(d => { const u = d.ref.parent.parent; if (u && u.parent && u.parent.id === 'pub') out.push({ uid: u.id, text: d.data().d || '' }); });
      return out;
    },
    async pubOutList() { const q = await fs.collection('pubout').get(); return q.docs.map(d => d.id); },
    async pubOutClear(ids) { if (!ids || !ids.length) return; const b = fs.batch(); ids.forEach(i => b.delete(fs.doc('pubout/' + i))); await b.commit(); },
    async statWrite(list, del, meta) {
      // サイトと同じく、1回の送信を300件・約3MBで区切る
      const ops = list.map(([id, v]) => ['set', id, v]).concat(del.map(id => ['del', id]));
      const szOf = o => o[0] === 'set' ? Buffer.byteLength(JSON.stringify(o[2])) + 200 : 100;
      let b = fs.batch(), cnt = 0, bytes = 0;
      for (const o of ops) {
        const sz = szOf(o);
        if (cnt && (cnt >= 300 || bytes + sz > 3000000)) { await b.commit(); b = fs.batch(); cnt = 0; bytes = 0; }
        if (o[0] === 'set') b.set(fs.doc('stats/' + o[1]), o[2]); else b.delete(fs.doc('stats/' + o[1]));
        cnt++; bytes += sz;
      }
      if (cnt) await b.commit();
      await fs.doc('stats/meta').set(meta);
      log(`書き込み：${list.length}件、削除：${del.length}件`);
    },
  };
}

const store = process.env.STAT_FAKE ? (await import(pathToFileURL(path.resolve(process.env.STAT_FAKE)).href)).default() : await realStore();
const html = path.resolve(process.env.STAT_HTML || path.join(process.env.GITHUB_WORKSPACE || '../..', 'index.html'));
log('開くページ：', html);

const browser = await chromium.launch();
let ok = false;
try {
  const ctx = await browser.newContext({ timezoneId: 'Asia/Tokyo', locale: 'ja-JP' });
  const page = await ctx.newPage();
  page.on('pageerror', e => log('ページのエラー：', e.message));
  for (const k of Object.keys(store)) await page.exposeFunction('__st_' + k, (...a) => store[k](...a));
  await page.addInitScript(keys => {
    window.__STAT_BOT = true;
    const m = { onUser() {} };   // ログインはしない（端末の記録の同期も動かない）
    for (const k of keys) m[k] = (...a) => window['__st_' + k](...a);
    window.__FB_MOCK = m;
  }, Object.keys(store));
  await page.goto(pathToFileURL(html).href, { waitUntil: 'load' });
  const r = await page.evaluate(async () => {
    await syncLoad();
    await statRun(true);
    return { msg: statS.msg, err: !!statS.merr, meta: statS.meta ? { p: statS.meta.p, n: statS.meta.n, t: statS.meta.t } : null, ver: typeof APP_VER === 'string' ? APP_VER : '' };
  });
  log('版：', r.ver);
  log(r.msg);
  ok = !r.err && !!r.meta;
} finally { await browser.close(); }
if (!ok) { console.error('集計できませんでした'); process.exit(1); }
