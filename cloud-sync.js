// 自作アプリ共通のクラウド同期モジュール(Supabase)。単一HTMLのアプリから使う。
// 使い方(アプリ側):
//   <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
//   <script src="cloud-sync.js"></script>
//   const sync = CloudSync.init({
//     appName: "貸出台帳",              // クラウド上でのアプリ名
//     key: "data-v1",                   // 保存キー
//     getData: () => ({ ... }),         // 同期したいデータ(JSON化できるオブジェクト)を返す
//     applyData: (obj) => { ... },      // クラウドのデータを画面と端末内の保存先へ反映する
//     hasData: () => true/false,        // 端末に記録があるか(空の端末でクラウドを上書きしないため)
//     trustEmpty: () => true/false,     // (任意)今の空の状態が、読み込み失敗ではなく本当に空か。false なら空をクラウドへ送らない
//     isNewer: (obj) => true/false,      // (任意)クラウドのデータが、このアプリより新しい版か。true なら送らず取り込まない
//     onNewer: () => {},                 // (任意)新しい版を見つけたときの通知
//   });
//   // 端末内へ保存した直後に sync.notifyChanged() を呼ぶ
// supabase-js を読み込めない場合(オフライン等)は何もせず、アプリは従来どおり端末内だけで動く。
(function () {
  const CFG = {
    url: "https://kcadsiwjxlmhzremgzet.supabase.co",
    // 公開しても問題ない anon キーのみ。service_role キーは絶対に入れないこと。
    key: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtjYWRzaXdqeGxtaHpyZW1nemV0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk4ODgzNzAsImV4cCI6MjEwNTQ2NDM3MH0.ZOm5zNFazsLKFl8N-oLhBeUxZcYscPNdOpYPOwq8d9M",
  };
  const TABLE = "app_kv";
  const DELAY_MS = 5000; // 編集が止まってからクラウドへ送るまでの待ち時間

  // 文字列の簡易ハッシュ(同期済みかどうかの比較用。暗号用途ではない)。cyrb53 の53ビット版
  const hash = (s) => {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return "2:" + s.length + ":" + (4294967296 * (2097151 & h2) + (h1 >>> 0));
  };
  // 旧形式（保存済みの meta.hash との照合用）
  const hashOld = (s) => {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return s.length + ":" + h;
  };
  const hm = () => new Date().toTimeString().slice(0, 5);
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* 容量不足などは無視 */ } };

  function init(opts) {
    const noop = { notifyChanged() {} };
    if (!window.supabase) return noop;
    let sb;
    try { sb = window.supabase.createClient(CFG.url, CFG.key); } catch (e) { return noop; }

    const { appName, key, getData, applyData, hasData } = opts;
    const META_KEY = "cloudsync-meta::" + appName + "::" + key;
    const BACKUP_KEY = "cloudsync-backup::" + appName + "::" + key;
    let meta = { hash: null, at: null, ever: false, uid: null };
    try { meta = Object.assign(meta, JSON.parse(lsGet(META_KEY) || "{}")); } catch (e) { /* 壊れていたら未同期扱い */ }

    let user = null, uid = null, status = "", conflict = null, msg = "", open = false;
    let askUpload = false, hold = false, conflictNote = "", stEl = null; // askUpload: 別アカウントのデータを送るか確認中／hold: 確認の結果、送らない間は同期を止める
    let busy = false, again = false, timer = null;
    let edited = false; // この画面を開いてから、端末内への保存があったか(読み込み時の一時的な空を、全件削除と取り違えないため)

    // 同期の記録が端末に保存できているか(容量不足で保存できなかった場合と、外から消された場合を見分ける)
    let stored = lsGet(META_KEY) !== null;
    // 保存容量チェッカーなどで記録が消されたら、この画面の記憶も捨てる。
    // 残すと「同期済みの端末で全件消した」と取り違えて、空でクラウドを上書きする
    const forgetIfRemoved = () => {
      if (!stored || lsGet(META_KEY) !== null) return false;
      stored = false; edited = false; conflict = null; conflictNote = ""; askUpload = false; hold = false;
      meta = { hash: null, at: null, ever: false, uid: null };
      return true;
    };

    // ever: この端末が、記録のある状態で同期したことがある印（全部消した操作と、空の新しい端末を見分ける）
    const saveMeta = (h, at, nonEmpty) => { meta = { hash: h, at, ever: !!(meta.ever || nonEmpty), uid: uid || meta.uid || null }; lsSet(META_KEY, JSON.stringify(meta)); stored = lsGet(META_KEY) !== null; };
    // meta と一致するか（旧形式のハッシュでも一致とみなす）
    const sameAsMeta = (json) => meta.hash === hash(json) || meta.hash === hashOld(json);
    // 上書きされる側のデータを1世代だけ端末内に退避する。退避できないときは例外にして、上書きを止める
    const backup = (reason, data) => {
      try { localStorage.setItem(BACKUP_KEY, JSON.stringify({ at: new Date().toLocaleString("ja-JP"), reason, data })); }
      catch (e) { throw new Error("端末に退避できないため、上書きを中止しました"); }
    };

    // ---- 通信 ----
    const pull = () => sb.from(TABLE).select("value, updated_at").eq("app_name", appName).eq("key", key).maybeSingle();
    async function push(value, expectedAt) {
      if (expectedAt) {
        const { data, error } = await sb.from(TABLE).update({ value })
          .eq("app_name", appName).eq("key", key).eq("updated_at", expectedAt).select("updated_at");
        if (error) return { error };
        if (!data || !data.length) return { conflict: true }; // 他の端末が先に更新していた
        return { updatedAt: data[0].updated_at };
      }
      const { data, error } = await sb.from(TABLE).insert({ app_name: appName, key, value }).select("updated_at");
      if (error) return error.code === "23505" ? { conflict: true } : { error };
      return { updatedAt: data[0].updated_at };
    }

    // ---- 同期 ----
    async function applyRemote(remote, localJson) {
      const parsed = JSON.parse(remote.value);
      if (hasData()) backup("同期前の端末データ", localJson);
      applyData(parsed);
      // 反映後の実際の状態を「同期済み」として記録する(往復で更新し合わないため)
      saveMeta(hash(JSON.stringify(getData())), remote.updated_at, hasData());
    }

    async function sync(attempt) {
      attempt = attempt || 0;
      forgetIfRemoved();
      if (!user || conflict || askUpload || hold) return;
      if (busy) { again = true; return; }
      busy = true;
      let retry = false;
      try {
        setStatus("同期中…");
        const { data: remote, error } = await pull();
        if (error) throw error;
        forgetIfRemoved(); // 通信中に消された場合
        // 新しい版のデータは、古いアプリで上書きしない（読めない値は、従来どおりの扱いにする）
        let newer = false;
        if (remote && opts.isNewer) { try { newer = opts.isNewer(JSON.parse(remote.value)); } catch (e) { newer = false; } }
        if (newer) {
          hold = true; conflict = null;
          if (opts.onNewer) opts.onNewer();
          setStatus("同期を止めています(アプリが古いため。再読み込みしてください)");
          return;
        }
        const localJson = JSON.stringify(getData());
        const lh = hash(localJson);
        const has = hasData();
        // 端末のデータが、別のアカウントで同期されたものか（切り替えたとき、前の人のデータを混ぜないため）
        const foreign = !!(meta.uid && uid && meta.uid !== uid);
        const pushLocal = async (expectedAt) => {
          const r = await push(localJson, expectedAt);
          if (r.error) throw r.error;
          if (r.conflict) { retry = true; return; }
          saveMeta(lh, r.updatedAt, has);
        };
        if (foreign && has && (!remote || hash(remote.value) !== lh)) {
          if (remote) { conflict = remote; conflictNote = "この端末のデータは、別のアカウントで同期されたものです。"; }
          else askUpload = true; // 空のクラウドへ、別アカウントのデータを黙って送らない
          open = true;
        } else if (!remote) {
          if (has) await pushLocal(null); // クラウドが空のときだけ初回アップロード
        } else if (hash(remote.value) === lh) {
          saveMeta(lh, remote.updated_at, has);
        } else if (!has) {
          if (!foreign && meta.ever && edited && (!opts.trustEmpty || opts.trustEmpty()) && !sameAsMeta(localJson) && remote.updated_at === meta.at) {
            // 同期済みの端末で全件を消した場合は、クラウドから復活させず、空の状態を送る
            backup("空にする前のクラウドデータ", remote.value);
            await pushLocal(remote.updated_at);
          } else await applyRemote(remote, localJson); // この端末が空なら、クラウドを取り込む
        } else {
          const localChanged = !sameAsMeta(localJson);
          const remoteChanged = remote.updated_at !== meta.at;
          if (!localChanged && remoteChanged) await applyRemote(remote, localJson);
          else if (localChanged && !remoteChanged) await pushLocal(remote.updated_at);
          else if (localChanged && remoteChanged) { conflict = remote; open = true; } // 両方変更: 上書きせず選んでもらう
        }
        if (askUpload || conflict) setStatus("確認が必要です");
        else if (!retry) setStatus("同期済み " + hm());
      } catch (e) {
        console.error("クラウド同期に失敗しました", e);
        setStatus("同期できません(オフライン?端末内には保存されています)");
      } finally {
        busy = false;
      }
      render();
      if ((retry && attempt < 2) || again) {
        again = false;
        await sync(retry ? attempt + 1 : 0);
      }
    }

    async function resolveWithCloud() {
      const remote = conflict;
      conflict = null;
      try { await applyRemote(remote, JSON.stringify(getData())); setStatus("クラウドの内容を反映しました " + hm()); }
      catch (e) { conflict = remote; setStatus(e && e.message ? e.message : "クラウドのデータを読み込めませんでした"); }
      render();
    }
    async function resolveWithLocal() {
      if (forgetIfRemoved()) { sync(); return; } // 選ぶ前にデータが消されていたら、送らずに同期し直す
      const remote = conflict;
      conflict = null;
      try { backup("同期前のクラウドデータ", remote.value); }
      catch (e) { conflict = remote; setStatus(e.message); render(); return; }
      const json = JSON.stringify(getData());
      const r = await push(json, remote.updated_at);
      if (r.updatedAt) { saveMeta(hash(json), r.updatedAt, hasData()); setStatus("この端末の内容を送信しました " + hm()); }
      else sync();
      render();
    }
    // 別アカウントのデータを、空のクラウドへ送る（確認のあとだけ）
    async function uploadForeign() {
      if (forgetIfRemoved()) { sync(); return; }
      askUpload = false;
      const json = JSON.stringify(getData());
      const r = await push(json, null);
      if (r.updatedAt) { saveMeta(hash(json), r.updatedAt, hasData()); setStatus("この端末の内容を送信しました " + hm()); }
      else sync();
      render();
    }

    // ---- 画面(右下の ☁ ボタンとパネル) ----
    const css = document.createElement("style");
    // 色は各アプリのテーマ変数（--paper / --ink など）に合わせる。無いアプリは従来の色のまま。位置は iPhone の安全領域を避ける
    css.textContent =
      "#cs-btn{position:fixed;right:calc(12px + env(safe-area-inset-right,0px));bottom:calc(12px + env(safe-area-inset-bottom,0px));z-index:99998;width:44px;height:44px;border-radius:50%;border:1px solid var(--line,#888);background:var(--paper,var(--surface,#fff));color:var(--ink,var(--text,#333));font-size:20px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25)}" +
      "#cs-btn.on{background:#2c4d66;color:#fff;border-color:#2c4d66}" +
      "#cs-panel{position:fixed;right:calc(12px + env(safe-area-inset-right,0px));bottom:calc(64px + env(safe-area-inset-bottom,0px));z-index:99999;width:min(320px,calc(100vw - 24px));box-sizing:border-box;padding:12px;border-radius:10px;background:var(--paper,var(--surface,#fff));color:var(--ink,var(--text,#222));border:1px solid var(--line,#bbb);box-shadow:0 4px 16px rgba(0,0,0,.3);font:14px/1.5 sans-serif;display:none}" +
      "#cs-panel.open{display:block}#cs-panel *{box-sizing:border-box;font-family:inherit}" +
      "#cs-panel input{display:block;width:100%;margin:6px 0;padding:8px;font-size:16px;background:var(--surface-2,#fff);color:var(--ink,var(--text,#222));border:1px solid var(--line,#bbb);border-radius:6px}" +
      "#cs-panel button{margin:4px 4px 0 0;padding:8px 10px;font-size:14px;cursor:pointer;background:var(--surface-2,#efefef);color:var(--ink,var(--text,#222));border:1px solid var(--line,#bbb);border-radius:6px}" +
      "#cs-panel .cs-msg{color:var(--danger,var(--bad,#c00));font-size:13px}#cs-panel .cs-st{color:var(--ink-soft,var(--text-2,#555));font-size:13px}";
    document.head.appendChild(css);
    const btn = document.createElement("button");
    btn.id = "cs-btn";
    btn.type = "button";
    btn.textContent = "☁";
    const panel = document.createElement("div");
    panel.id = "cs-panel";
    document.body.append(btn, panel);
    btn.onclick = () => { open = !open; render(); };

    const el = (tag, text, props) => Object.assign(document.createElement(tag), text != null ? { textContent: text } : {}, props || {});
    function button(label, fn) { const b = el("button", label, { type: "button" }); b.onclick = fn; return b; }
    // 状態の文言だけが変わるときは、パネルを作り直さない（入力中の文字やフォーカスを失わないため）
    function setStatus(s) {
      status = s;
      btn.title = user ? "クラウド同期: " + (status || "ログイン中") : btn.title;
      if (open && stEl && stEl.isConnected && user && !conflict && !askUpload) { stEl.textContent = s; return; }
      if (open && !user && !conflict && !askUpload) return; // ログイン前の画面は状態を表示しない
      render();
    }

    function render() {
      btn.classList.toggle("on", !!user);
      btn.title = user ? "クラウド同期: " + (status || "ログイン中") : "クラウド同期(ログインすると端末間でデータが同期されます)";
      panel.classList.toggle("open", open);
      if (!open) return;
      panel.replaceChildren();
      stEl = null;
      panel.append(el("b", "☁ クラウド同期"));
      if (askUpload) {
        panel.append(el("p", "この端末のデータは、別のアカウントで同期されたものです。いまのアカウント(" + user + ")のクラウドは空です。この端末のデータを、このアカウントへ送りますか?"));
        panel.append(button("送る", uploadForeign), button("送らない", () => { askUpload = false; hold = true; setStatus("同期を止めています(送らない)"); render(); }));
        return;
      }
      if (conflict) {
        panel.append(el("p", (conflictNote ? conflictNote : "") + "この端末とクラウドの両方でデータが変更されています。どちらを使いますか?(選ばなかった方は端末内に1世代だけ退避されます)"));
        if (status) panel.append(el("p", status, { className: "cs-msg" }));
        panel.append(button("クラウドの内容を使う", resolveWithCloud), button("この端末の内容を使う", resolveWithLocal));
        return;
      }
      if (user) {
        panel.append(el("p", "ログイン中: " + user));
        stEl = el("p", status, { className: "cs-st" });
        panel.append(stEl);
        panel.append(button("今すぐ同期", () => sync()), button("ログアウト", () => { sb.auth.signOut(); status = ""; hold = false; }));
      } else {
        panel.append(el("p", "ログインすると、PCとスマホでデータが同期されます(データは端末内にも保存されます)。"));
        const em = el("input", null, { type: "email", placeholder: "メールアドレス" });
        const pw = el("input", null, { type: "password", placeholder: "パスワード(6文字以上)" });
        const m = el("p", msg, { className: "cs-msg" });
        const go = async (signUp) => {
          msg = "";
          const r = signUp ? await sb.auth.signUp({ email: em.value, password: pw.value }) : await sb.auth.signInWithPassword({ email: em.value, password: pw.value });
          msg = r.error ? r.error.message : (signUp ? "登録しました。確認メールが届いた場合はリンクを開いてからログインしてください。" : "");
          if (r.error || signUp) render();
        };
        panel.append(em, pw, button("ログイン", () => go(false)), button("新規登録", () => go(true)), m);
      }
      const bk = lsGet(BACKUP_KEY);
      if (bk) {
        panel.append(el("p", null), button("退避データを保存(JSON)", () => {
          const b = JSON.parse(bk);
          const a = el("a", null, { href: URL.createObjectURL(new Blob([b.data], { type: "application/json" })), download: appName + "_退避_" + b.at.replace(/[\/: ]/g, "") + ".json" });
          document.body.append(a); a.click(); a.remove();
        }));
      }
    }

    // ---- 起動 ----
    sb.auth.getSession().then(({ data }) => { user = data && data.session ? data.session.user.email : null; uid = data && data.session ? data.session.user.id : null; render(); sync(); });
    sb.auth.onAuthStateChange((_e, session) => {
      const next = session ? session.user.email : null;
      if (next === user) return;
      user = next;
      uid = session ? session.user.id : null;
      hold = false; askUpload = false; conflict = null; conflictNote = "";
      render();
      sync();
    });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
    window.addEventListener("online", () => sync());
    render();

    return {
      // 端末内へ保存した直後に呼ぶ。編集が落ち着いてからクラウドへ送る。
      notifyChanged() {
        edited = true;
        if (!user) return;
        clearTimeout(timer);
        timer = setTimeout(() => sync(), DELAY_MS);
      },
    };
  }

  window.CloudSync = { init };
})();
