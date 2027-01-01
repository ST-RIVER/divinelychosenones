(function () {
  "use strict";

  const LANG_KEY = "divinelychosenones_lang_live";

  // Initialize Supabase client (public publishable key only)
  const sbCfg = window.DCO_SUPABASE || {};
  const sb = (window.supabase && sbCfg.url && sbCfg.publishableKey)
    ? window.supabase.createClient(sbCfg.url, sbCfg.publishableKey)
    : null;
  const BUCKET = sbCfg.bucket || "dco-media";

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }
  function slug(s) {
    return (s || "file").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "file";
  }

  // ====== Live Cloud Data Store ======
  let db = clone(window.DEFAULT_HUB_DATA);
  let lang = localStorage.getItem(LANG_KEY) === "ml" ? "ml" : "en";
  let syncReady = false;

  let state = {
    auth: false,
    role: "member",
    memberId: null,
    view: "today",
    selectedWeek: 1,
    selectedDay: 1,
    classWeek: 1,
    tarotWeek: 1,
    medSection: null,     // null = 4 Section Cards page; 'relationship' | 'health' | 'healing' | 'career-money' = dedicated section page
    hostMedSection: null, // null = 4 Section Cards inside Host -> Library; id = dedicated section editor page
    hostTab: "weeks",
    hostAttWeek: 1,
    editTopicDay: 1
  };

  const MED_CATEGORIES = [
    { id: "relationship", icon: "♥", key: "catRelationship", cls: "rel" },
    { id: "health", icon: "☀", key: "catHealth", cls: "hlt" },
    { id: "healing", icon: "✿", key: "catHealing", cls: "heal" },
    { id: "career-money", icon: "✦", key: "catCareerMoney", cls: "car" }
  ];

  let player = {
    activeId: null,
    title: "",
    sub: "",
    url: "",
    durationSec: 300,
    playing: false,
    elapsed: 0,
    timer: null,
    ctx: null,
    o1: null,
    o2: null,
    htmlAudio: null,
    wavCache: {}
  };

  function t(key) {
    return (window.I18N[lang] && window.I18N[lang][key]) || window.I18N.en[key] || key;
  }
  function pick(obj, enKey, mlKey) {
    if (!obj) return "";
    return lang === "ml" ? (obj[mlKey] || obj[enKey] || "") : (obj[enKey] || obj[mlKey] || "");
  }
  function member() { return db.members.find((m) => m.id === state.memberId) || null; }
  function isWeekOpen(wk) { return (db.settings.unlockedWeeks || []).includes(wk); }
  function dayEntry(m, d) { return (m && m.days && m.days[d]) ? m.days[d] : { med: false, grat: false, note: "" }; }
  function dayStatus(m, d) {
    const e = dayEntry(m, d);
    if (e.med && e.grat) return "both";
    if (e.med || e.grat) return "part";
    return "none";
  }
  function totalDoneDays(m) {
    let c = 0;
    for (let d = 1; d <= 28; d++) if (dayStatus(m, d) === "both") c++;
    return c;
  }

  function setSyncLabel(msg) {
    const el = document.getElementById("sync-status-text");
    if (el) el.textContent = msg;
  }

  // Upload real Audio / Video / Image file to Supabase Storage (50 MB max)
  async function uploadToStorage(file, folder) {
    if (!sb) throw new Error("Cloud storage not connected.");
    if (file.size > 50 * 1024 * 1024) {
      throw new Error("File is larger than 50 MB. Please compress or paste a YouTube/Drive link.");
    }
    const ext = (file.name.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "");
    const path = `${folder}/${Date.now()}-${slug(file.name.replace(/\.[^.]+$/, ""))}.${ext}`;
    const { error } = await sb.storage.from(BUCKET).upload(path, file, {
      cacheControl: "3600",
      upsert: true,
      contentType: file.type || undefined
    });
    if (error) throw error;
    const { data } = sb.storage.from(BUCKET).getPublicUrl(path);
    return data.publicUrl;
  }

  // Fetch full live state from Supabase tables
  async function refreshFromCloud() {
    if (!sb) return;
    setSyncLabel(lang === "ml" ? "● അപ്‌ഡേറ്റ് ചെയ്യുന്നു..." : "● Syncing...");
    const [settingsRes, membersRes, progressRes, topicsRes, medsRes, classesRes, tarotRes] = await Promise.all([
      sb.from("dco_settings").select("*").eq("id", 1).maybeSingle(),
      sb.from("dco_members").select("*").order("sort_order", { ascending: true }).order("created_at", { ascending: true }),
      sb.from("dco_daily_progress").select("*"),
      sb.from("dco_daily_topics").select("*").order("day", { ascending: true }),
      sb.from("dco_meditations").select("*").order("sort_order", { ascending: true }).order("created_at", { ascending: true }),
      sb.from("dco_classes").select("*").order("week", { ascending: true }).order("created_at", { ascending: true }),
      sb.from("dco_tarot_weeks").select("*").order("week", { ascending: true })
    ]);

    if (settingsRes.data) {
      const s = settingsRes.data;
      db.settings = {
        currentDay: s.current_day || 1,
        unlockedWeeks: Array.isArray(s.unlocked_weeks) ? s.unlocked_weeks : [],
        tarotOpen: Boolean(s.tarot_open),
        meditationsOpen: Boolean(s.meditations_open),
        memberPasscode: s.member_passcode || "",
        hostPasscode: s.host_passcode || ""
      };
    }

    const progMap = {};
    (progressRes.data || []).forEach((p) => {
      if (!progMap[p.member_id]) progMap[p.member_id] = {};
      progMap[p.member_id][p.day] = {
        med: Boolean(p.med_done),
        grat: Boolean(p.grat_done),
        note: p.note || ""
      };
    });

    if (Array.isArray(membersRes.data)) {
      db.members = membersRes.data.map((m) => ({
        id: m.id,
        name: m.name,
        days: progMap[m.id] || {},
        pickedPiles: m.picked_piles || {},
        watchedClasses: Array.isArray(m.watched_classes) ? m.watched_classes : []
      }));
      if (!gateMemberId && db.members[0]) gateMemberId = db.members[0].id;
    }

    if (Array.isArray(topicsRes.data) && topicsRes.data.length) {
      db.dailyTopics = topicsRes.data.map((x) => ({
        day: x.day,
        week: x.week,
        en: x.title_en || "",
        ml: x.title_ml || "",
        promptEn: x.prompt_en || "",
        promptMl: x.prompt_ml || ""
      }));
    }

    if (Array.isArray(medsRes.data)) {
      db.meditations = medsRes.data.map((x) => ({
        id: x.id,
        category: x.category || "healing",
        titleEn: x.title_en,
        titleMl: x.title_ml || x.title_en,
        subEn: x.sub_en || "",
        subMl: x.sub_ml || x.sub_en || "",
        durationSec: x.duration_sec || 600,
        audioUrl: x.audio_url || "",
        scriptEn: x.script_en || "",
        scriptMl: x.script_ml || "",
        downloads: x.downloads || 0
      }));
    }

    if (Array.isArray(classesRes.data)) {
      db.classes = classesRes.data.map((x) => ({
        id: x.id,
        week: x.week,
        titleEn: x.title_en,
        titleMl: x.title_ml || x.title_en,
        infoEn: x.info_en || "",
        infoMl: x.info_ml || x.info_en || "",
        videoUrl: x.video_url || "",
        downloadUrl: x.download_url || x.video_url || "",
        summaryEn: x.summary_en || "",
        summaryMl: x.summary_ml || x.summary_en || ""
      }));
    }

    if (Array.isArray(tarotRes.data)) {
      db.tarotWeeks = tarotRes.data.map((x) => ({
        week: x.week,
        titleEn: x.title_en || "",
        titleMl: x.title_ml || x.title_en || "",
        audioTitleEn: x.audio_title_en || "",
        audioTitleMl: x.audio_title_ml || x.audio_title_en || "",
        audioUrl: x.audio_url || "",
        bannerUrl: x.banner_url || "",
        messageEn: x.message_en || "",
        messageMl: x.message_ml || x.message_en || "",
        piles: Array.isArray(x.piles) ? x.piles : []
      }));
    }

    syncReady = true;
    setSyncLabel(lang === "ml" ? "● ലൈവ് സിങ്ക് സജീവമാണ്" : "● Live sync connected");
    renderGateChips();
    if (state.auth) {
      renderHeader();
      renderView();
    }
  }

  function applyLang() {
    document.body.classList.toggle("lang-ml", lang === "ml");
    document.documentElement.lang = lang;
    const label = lang === "ml" ? "English ✓ | മലയാളം" : "EN | മലയാളം";
    const g = document.getElementById("gate-lang-toggle");
    const a = document.getElementById("app-lang-toggle");
    if (g) g.textContent = label;
    if (a) a.textContent = label;
    document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
    if (syncReady) setSyncLabel(lang === "ml" ? "● ലൈവ് സിങ്ക് സജീവമാണ്" : "● Live sync connected");
  }

  function toggleLang() {
    lang = lang === "en" ? "ml" : "en";
    localStorage.setItem(LANG_KEY, lang);
    applyLang();
    if (state.auth) { renderHeader(); renderNav(); renderView(); }
  }

  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2700);
  }

  function openModal(eyebrow, title, html) {
    document.getElementById("modal-eyebrow").textContent = eyebrow;
    document.getElementById("modal-title").textContent = title;
    document.getElementById("modal-body").innerHTML = html;
    document.getElementById("modal-overlay").classList.remove("hidden");
  }
  function closeModal() { document.getElementById("modal-overlay").classList.add("hidden"); }

  // ====== Audio Chime + Cloud URL / Preview Tone ======
  function getCtx() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!player.ctx) player.ctx = new Ctx();
    if (player.ctx.state === "suspended") player.ctx.resume();
    return player.ctx;
  }

  function chime(freq = 528) {
    try {
      const ctx = getCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine"; o.frequency.setValueAtTime(freq, now);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.exponentialRampToValueAtTime(0.075, now + 0.04);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.5);
      o.connect(g); g.connect(ctx.destination);
      o.start(now); o.stop(now + 0.55);
    } catch (_) {}
  }

  function stopSound() {
    if (player.htmlAudio) { try { player.htmlAudio.pause(); } catch (_) {} player.htmlAudio = null; }
    if (player.o1) { try { player.o1.stop(); } catch (_) {} player.o1 = null; }
    if (player.o2) { try { player.o2.stop(); } catch (_) {} player.o2 = null; }
  }

  function startSound(resolvedUrl) {
    stopSound();
    if (resolvedUrl) {
      player.htmlAudio = new Audio(resolvedUrl);
      player.htmlAudio.addEventListener("loadedmetadata", () => {
        if (player.htmlAudio && isFinite(player.htmlAudio.duration) && player.htmlAudio.duration > 0) {
          player.durationSec = Math.round(player.htmlAudio.duration);
          updateAudioBar();
        }
      });
      player.htmlAudio.addEventListener("ended", () => { pauseTrack(); player.elapsed = 0; updateAudioBar(); });
      player.htmlAudio.play().catch(() => toast(lang === "ml" ? "ഓഡിയോ പ്ലേ ചെയ്യാനായില്ല" : "Could not auto-play audio."));
      return;
    }
    try {
      const ctx = getCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(0.04, now + 1);
      const o1 = ctx.createOscillator(), o2 = ctx.createOscillator();
      o1.type = "sine"; o2.type = "triangle";
      o1.frequency.setValueAtTime(216, now); o2.frequency.setValueAtTime(324, now);
      const f = ctx.createBiquadFilter(); f.type = "lowpass"; f.frequency.setValueAtTime(460, now);
      o1.connect(f); o2.connect(f); f.connect(g); g.connect(ctx.destination);
      o1.start(now); o2.start(now);
      player.o1 = o1; player.o2 = o2;
    } catch (_) {}
  }

  function makeSampleWav(key) {
    if (player.wavCache[key]) return player.wavCache[key];
    const sr = 22050, dur = 6, n = sr * dur;
    const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); ws(8, "WAVE");
    ws(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    ws(36, "data"); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const tt = i / sr, env = Math.sin(Math.PI * (tt / dur));
      const val = (0.65 * Math.sin(2 * Math.PI * 216 * tt) + 0.35 * Math.sin(2 * Math.PI * 324 * tt)) * env * 0.24;
      v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, val)) * 32767, true);
    }
    const url = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
    player.wavCache[key] = url;
    return url;
  }

  function playTrack({ id, title, sub, url = "", durationSec = 300 }) {
    if (player.activeId === id && player.playing) { pauseTrack(); return; }
    if (player.activeId !== id) { player.activeId = id; player.elapsed = 0; }
    player.title = title; player.sub = sub; player.url = url;
    player.durationSec = durationSec || 300; player.playing = true;
    startSound(url);
    clearInterval(player.timer);
    player.timer = setInterval(() => {
      if (!player.playing) return;
      if (player.htmlAudio && isFinite(player.htmlAudio.currentTime)) player.elapsed = Math.floor(player.htmlAudio.currentTime);
      else player.elapsed++;
      if (player.elapsed >= player.durationSec) { pauseTrack(); player.elapsed = 0; }
      updateAudioBar();
    }, 500);
    document.getElementById("audio-bar").classList.remove("hidden");
    updateAudioBar();
    renderView();
  }

  function pauseTrack() {
    player.playing = false;
    stopSound();
    clearInterval(player.timer);
    updateAudioBar();
    renderView();
  }

  function stopAndHidePlayer() {
    pauseTrack();
    player.activeId = null;
    document.getElementById("audio-bar").classList.add("hidden");
  }

  function updateAudioBar() {
    if (!player.activeId) return;
    document.getElementById("audio-bar-title").textContent = player.title;
    document.getElementById("audio-bar-sub").textContent = player.url ? player.sub : (lang === "ml" ? "ശാന്തമായ പ്രിവ്യൂ ടോൺ" : "Calm 432Hz preview tone");
    document.getElementById("audio-time").textContent = fmtTime(player.elapsed);
    document.getElementById("audio-progress").value = Math.min(100, Math.round((player.elapsed / (player.durationSec || 1)) * 100));
    document.getElementById("audio-play-btn").textContent = player.playing ? "❚❚" : "▶";
  }

  async function downloadAudio({ id, title, url = "" }, isMed = false) {
    if (isMed && sb) {
      const m = db.meditations.find((x) => x.id === id);
      if (m) {
        m.downloads = (m.downloads || 0) + 1;
        await sb.from("dco_meditations").update({ downloads: m.downloads }).eq("id", id);
      }
    }
    const a = document.createElement("a");
    if (url) { a.href = url; a.target = "_blank"; a.download = `${slug(title)}.mp3`; }
    else { a.href = makeSampleWav(id); a.download = `${slug(title)}-preview.wav`; }
    document.body.appendChild(a); a.click(); a.remove();
    toast(lang === "ml" ? "ഡൗൺലോഡ് ആരംഭിച്ചു" : `Downloading "${title}"`);
  }

  // ====== Gate ======
  let gateMemberId = db.members[0]?.id || null;

  function renderGateChips() {
    const wrap = document.getElementById("gate-member-chips");
    if (!wrap) return;
    wrap.innerHTML = db.members
      .map((m) => `<button type="button" class="member-chip ${m.id === gateMemberId ? "selected" : ""}" data-id="${esc(m.id)}">${esc(m.name)}</button>`)
      .join("");
    wrap.querySelectorAll(".member-chip").forEach((b) => {
      b.addEventListener("click", () => {
        gateMemberId = b.dataset.id;
        document.getElementById("new-member-name").value = "";
        renderGateChips();
      });
    });
  }

  function initGate() {
    renderGateChips();
    document.querySelectorAll(".gate-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const mode = tab.dataset.gateMode;
        document.querySelectorAll(".gate-tab").forEach((x) => x.classList.toggle("active", x.dataset.gateMode === mode));
        document.getElementById("member-gate-form").classList.toggle("hidden", mode !== "member");
        document.getElementById("host-gate-form").classList.toggle("hidden", mode !== "host");
      });
    });

    document.getElementById("member-gate-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = document.getElementById("member-gate-error");
      if (!syncReady) await refreshFromCloud();
      const pass = document.getElementById("member-passcode").value.trim();
      const newName = document.getElementById("new-member-name").value.trim();
      if (!db.settings.memberPasscode || pass.toUpperCase() !== db.settings.memberPasscode.toUpperCase()) {
        err.textContent = lang === "ml" ? "പാസ്‌കോഡ് ശരിയല്ല. വീണ്ടും ശ്രമിക്കുക." : "Incorrect passcode. Please try again.";
        return;
      }
      err.textContent = "";
      let id = gateMemberId;
      if (newName) {
        const found = db.members.find((m) => m.name.toLowerCase() === newName.toLowerCase());
        if (found) id = found.id;
        else {
          const newId = "m_" + Date.now();
          const { error } = await sb.from("dco_members").insert({ id: newId, name: newName, sort_order: db.members.length + 1 });
          if (error) { err.textContent = error.message; return; }
          db.members.push({ id: newId, name: newName, days: {}, pickedPiles: {}, watchedClasses: [] });
          id = newId;
        }
      }
      if (!id && db.members[0]) id = db.members[0].id;
      state.auth = true; state.role = "member"; state.memberId = id; state.view = "today";
      state.selectedDay = db.settings.currentDay || 1;
      state.selectedWeek = Math.ceil(state.selectedDay / 7);
      enterApp();
    });

    document.getElementById("host-gate-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = document.getElementById("host-gate-error");
      if (!syncReady) await refreshFromCloud();
      const pass = document.getElementById("host-passcode").value.trim();
      if (!db.settings.hostPasscode || pass.toUpperCase() !== db.settings.hostPasscode.toUpperCase()) {
        err.textContent = lang === "ml" ? "ഹോസ്റ്റ് കോഡ് ശരിയല്ല." : "Incorrect host passcode.";
        return;
      }
      err.textContent = "";
      state.auth = true; state.role = "host"; state.view = "host";
      enterApp();
    });
  }

  function enterApp() {
    document.getElementById("gate-screen").classList.add("hidden");
    document.getElementById("app-shell").classList.remove("hidden");
    renderHeader(); renderNav(); renderView();
  }

  function lockApp() {
    stopAndHidePlayer();
    state.auth = false;
    document.getElementById("app-shell").classList.add("hidden");
    document.getElementById("gate-screen").classList.remove("hidden");
    refreshFromCloud();
  }

  function renderHeader() {
    const wk = Math.ceil((db.settings.currentDay || 1) / 7);
    document.getElementById("header-meta").textContent = `${t("week")} ${wk} · ${t("day")} ${db.settings.currentDay || 1}`;
    const m = member();
    const isHost = state.role === "host";
    const nm = isHost ? (lang === "ml" ? "ഹോസ്റ്റ്" : "Host") : (m ? m.name : "Member");
    document.getElementById("header-name").textContent = nm;
    const av = document.getElementById("header-avatar");
    av.textContent = isHost ? "H" : nm.slice(0, 1).toUpperCase();
    av.classList.toggle("host", isHost);
  }

  function navItems() {
    const list = [
      { id: "today", ico: "☀", label: t("navToday") },
      { id: "med", ico: "♪", label: t("navMed") },
      { id: "classes", ico: "▶", label: t("navClasses") },
      { id: "tarot", ico: "✦", label: t("navTarot") },
      { id: "progress", ico: "✓", label: t("navProgress") }
    ];
    if (state.role === "host") list.push({ id: "host", ico: "♛", label: t("navHost"), host: true });
    return list;
  }

  function renderNav() {
    const items = navItems();
    document.getElementById("desktop-nav").innerHTML = items
      .map((i) => `<button class="dnav-btn ${i.host ? "host-tab" : ""} ${state.view === i.id ? "active" : ""}" data-nav="${i.id}"><span>${i.ico}</span>${esc(i.label)}</button>`)
      .join("");
    document.getElementById("bottom-nav").innerHTML = items
      .map((i) => `<button class="bnav-btn ${i.host ? "host-tab" : ""} ${state.view === i.id ? "active" : ""}" data-nav="${i.id}"><span class="ico">${i.ico}</span><span>${esc(i.label)}</span></button>`)
      .join("");
    document.querySelectorAll("[data-nav]").forEach((b) => {
      b.addEventListener("click", async () => {
        state.view = b.dataset.nav;
        if (state.view === "med") state.medSection = null;
        if (state.view === "host") state.hostMedSection = null;
        renderNav(); renderView(); window.scrollTo({ top: 0, behavior: "smooth" });
        refreshFromCloud();
      });
    });
  }

  function renderView() {
    const root = document.getElementById("view-container");
    if (state.view === "today") renderToday(root);
    else if (state.view === "med") renderMedLibrary(root);
    else if (state.view === "classes") renderClasses(root);
    else if (state.view === "tarot") renderTarot(root);
    else if (state.view === "progress") renderProgress(root);
    else if (state.view === "host") renderHost(root);
  }

  // ====== MEDITATION READ SCRIPT MODAL ======
  function openScriptModal(medId) {
    const med = db.meditations.find((x) => x.id === medId);
    if (!med) return;
    let readerLang = lang;
    const renderReader = () => {
      const text = readerLang === "ml"
        ? (med.scriptMl || med.scriptEn || "No reading script added yet.")
        : (med.scriptEn || med.scriptMl || "No reading script added yet.");
      openModal(
        readerLang === "ml" ? "വായിക്കാനുള്ള ധ്യാനം" : "Meditation Reading Script",
        readerLang === "ml" ? (med.titleMl || med.titleEn) : med.titleEn,
        `
          <div class="between" style="margin-bottom:12px;">
            <span class="badge badge-sage">${esc(readerLang === "ml" ? (med.subMl || med.subEn) : med.subEn)}</span>
            <button id="reader-lang-btn" class="lang-toggle" type="button">${readerLang === "ml" ? "English ✓ | മലയാളം" : "EN | മലയാളം"}</button>
          </div>
          <div class="script-body">${esc(text)}</div>
          <div class="row" style="margin-top:14px;justify-content:space-between;">
            <button id="reader-play-btn" class="btn btn-primary btn-sm">▶ ${readerLang === "ml" ? "കേൾക്കുക" : "Listen Audio"}</button>
            <button id="reader-close-btn" class="btn btn-soft btn-sm">${readerLang === "ml" ? "അടയ്ക്കുക" : "Done"}</button>
          </div>
        `
      );
      document.getElementById("reader-lang-btn").addEventListener("click", () => { readerLang = readerLang === "en" ? "ml" : "en"; renderReader(); });
      document.getElementById("reader-play-btn").addEventListener("click", () => {
        playTrack({ id: med.id, title: pick(med, "titleEn", "titleMl"), sub: pick(med, "subEn", "subMl"), url: med.audioUrl, durationSec: med.durationSec });
      });
      document.getElementById("reader-close-btn").addEventListener("click", closeModal);
    };
    renderReader();
  }

  // ====== VIEW 1: TODAY ======
  function renderToday(root) {
    const m = member();
    const wk = state.selectedWeek;
    const unlocked = isWeekOpen(wk);
    const startDay = (wk - 1) * 7 + 1;
    if (state.selectedDay < startDay || state.selectedDay > startDay + 6) state.selectedDay = startDay;
    const d = state.selectedDay;
    const topic = db.dailyTopics.find((x) => x.day === d) || { day: d, week: wk, en: "", ml: "", promptEn: "", promptMl: "" };
    const topicTitle = pick(topic, "en", "ml").trim();
    const topicScript = pick(topic, "promptEn", "promptMl").trim();
    const entry = dayEntry(m, d);
    const wkDone = m ? Array.from({ length: 7 }, (_, i) => dayStatus(m, startDay + i) === "both").filter(Boolean).length : 0;

    root.innerHTML = `
      <div class="week-strip">
        ${[1, 2, 3, 4].map((w) => {
          const open = isWeekOpen(w);
          return `<button class="week-pill ${wk === w ? "active" : ""} ${open ? "" : "locked"}" data-wk="${w}">${t("week")} ${w} ${open ? "" : "🔒"}</button>`;
        }).join("")}
      </div>

      ${!unlocked ? `
        <section class="card card-gold" style="text-align:center;padding:30px 20px;margin-bottom:16px;">
          <div style="font-size:32px;margin-bottom:6px;">🔒</div>
          <h2 style="font-size:1.45rem;margin-bottom:6px;">${esc(t("weekLockedTitle"))}</h2>
          <p style="margin:0 0 14px;color:var(--ink-soft);font-size:14px;">${esc(t("weekLockedDesc"))}</p>
          <button class="btn btn-primary btn-sm" id="locked-goto-med">♪ ${esc(t("navMed"))}</button>
        </section>
      ` : `
        <div class="day-strip">
          ${Array.from({ length: 7 }, (_, i) => {
            const dn = startDay + i, st = m ? dayStatus(m, dn) : "none";
            const cls = st === "both" ? "done-both" : st === "part" ? "done-part" : "";
            return `<button class="day-pill ${cls} ${d === dn ? "selected" : ""}" data-day="${dn}"><span>${t("day").slice(0, 1)}${dn}</span><span class="dp-status">${st === "both" ? "✓" : st === "part" ? "•" : "○"}</span></button>`;
          }).join("")}
        </div>
        <p style="font-size:12px;color:var(--ink-muted);margin:-6px 0 12px;text-align:center;">${esc(t("missedNote"))}</p>

        ${m ? `
          <div class="card" style="padding:13px 16px;margin-bottom:14px;">
            <div class="between" style="font-size:13px;font-weight:600;"><span>${t("week")} ${wk}</span><span style="color:var(--sage-dark);">${wkDone} / 7 ${t("doneCount")}</span></div>
            <div class="prog-track"><div class="prog-fill" style="width:${Math.round((wkDone / 7) * 100)}%;"></div></div>
          </div>
        ` : ""}

        <section class="card card-gold" style="margin-bottom:14px;">
          <div class="between">
            <span class="badge badge-gold">${t("day")} ${d} · ${esc(t("futureGratitude"))}</span>
            ${entry.grat ? `<span class="badge badge-sage">✓ ${esc(t("gratDone"))}</span>` : ""}
          </div>
          <h2 class="topic-title">${topicTitle ? esc(topicTitle) : `${t("day")} ${d}`}</h2>
          ${topicScript ? `<p class="eyebrow" style="margin-top:8px;">${esc(t("scriptLabel"))}</p><div class="starter-box" style="white-space:pre-line;">${esc(topicScript)}</div>` : `<div class="starter-box" style="color:var(--ink-muted);">${esc(t("topicComingSoon"))}</div>`}
          <p style="font-size:12.5px;color:var(--ink-soft);margin:6px 0 8px;">${esc(t("gratBookHint"))}</p>
          ${m ? `
            <textarea id="grat-note" class="field-textarea" style="min-height:60px;" placeholder="${esc(t("notePlaceholder"))}">${esc(entry.note || "")}</textarea>
            <button id="toggle-grat-btn" class="btn ${entry.grat ? "btn-done" : "btn-gold"} btn-lg" style="margin-top:10px;">${entry.grat ? `✓ ${t("gratDone")}` : `✓ ${t("markGratDone")}`}</button>
          ` : ""}
        </section>
      `}

      ${!db.settings.meditationsOpen ? `
        <section class="card card-sage" style="text-align:center;padding:28px 18px;">
          <div style="font-size:28px;margin-bottom:6px;">♪</div>
          <h3 style="font-size:1.3rem;margin-bottom:4px;">${esc(t("medClosedTitle"))}</h3>
          <p style="margin:0;font-size:13.5px;color:var(--ink-soft);">${esc(t("medClosedDesc"))}</p>
        </section>
      ` : `
      <section class="card card-sage">
        <div class="between" style="margin-bottom:4px;">
          <span class="badge badge-sage">${esc(t("dailyMedTitle"))}</span>
          ${unlocked && entry.med ? `<span class="badge badge-sage">✓ ${esc(t("medDone"))}</span>` : ""}
        </div>
        <p style="margin:6px 0 12px;font-size:13.5px;color:var(--ink-soft);">${esc(t("dailyMedDesc"))}</p>
        <div class="section-grid" style="margin-bottom:12px;">
          ${MED_CATEGORIES.map((c) => {
            const count = db.meditations.filter((x) => (x.category || "healing") === c.id).length;
            return `
              <button type="button" class="section-tile ${c.cls}" data-today-sec="${c.id}">
                <span class="tile-icon">${c.icon}</span>
                <span class="tile-title">${esc(t(c.key))}</span>
                <span class="tile-meta"><span>${esc(medCountLabel(count))}</span><span>${esc(t("openSection"))} →</span></span>
              </button>
            `;
          }).join("")}
        </div>
        ${unlocked && m ? `<button id="toggle-med-btn" class="btn ${entry.med ? "btn-done" : "btn-primary"} btn-lg">${entry.med ? `✓ ${t("medDone")}` : `✓ ${t("markMedDone")}`}</button>` : ""}
      </section>
      `}
    `;

    root.querySelectorAll("[data-wk]").forEach((b) => b.addEventListener("click", () => { state.selectedWeek = Number(b.dataset.wk); state.selectedDay = (state.selectedWeek - 1) * 7 + 1; renderToday(root); }));
    root.querySelectorAll("[data-day]").forEach((b) => b.addEventListener("click", () => { state.selectedDay = Number(b.dataset.day); renderToday(root); }));
    const gotoMed = document.getElementById("locked-goto-med");
    if (gotoMed) gotoMed.addEventListener("click", () => { state.view = "med"; state.medSection = null; renderNav(); renderView(); });
    root.querySelectorAll("[data-today-sec]").forEach((b) => b.addEventListener("click", () => {
      state.view = "med";
      state.medSection = b.dataset.todaySec;
      renderNav(); renderView(); window.scrollTo({ top: 0, behavior: "smooth" });
    }));
    bindMedButtons(root);

    const gBtn = document.getElementById("toggle-grat-btn");
    if (gBtn && m) {
      gBtn.addEventListener("click", async () => {
        if (!m.days) m.days = {};
        const cur = dayEntry(m, d);
        const updated = { med: Boolean(cur.med), grat: !cur.grat, note: document.getElementById("grat-note").value.trim() };
        m.days[d] = updated;
        await sb.from("dco_daily_progress").upsert({ member_id: m.id, day: d, med_done: updated.med, grat_done: updated.grat, note: updated.note, updated_at: new Date().toISOString() });
        chime(528); toast(updated.grat ? `✓ ${t("gratDone")} (${t("day")} ${d})` : "Updated");
        renderToday(root);
      });
    }
    const mBtn = document.getElementById("toggle-med-btn");
    if (mBtn && m) {
      mBtn.addEventListener("click", async () => {
        if (!m.days) m.days = {};
        const cur = dayEntry(m, d);
        const noteEl = document.getElementById("grat-note");
        const updated = { med: !cur.med, grat: Boolean(cur.grat), note: noteEl ? noteEl.value.trim() : cur.note };
        m.days[d] = updated;
        await sb.from("dco_daily_progress").upsert({ member_id: m.id, day: d, med_done: updated.med, grat_done: updated.grat, note: updated.note, updated_at: new Date().toISOString() });
        chime(432); toast(updated.med ? `✓ ${t("medDone")} (${t("day")} ${d})` : "Updated");
        renderToday(root);
      });
    }
  }

  function bindMedButtons(root) {
    root.querySelectorAll("[data-play-med]").forEach((b) => b.addEventListener("click", () => {
      const med = db.meditations.find((x) => x.id === b.dataset.playMed);
      if (med) playTrack({ id: med.id, title: pick(med, "titleEn", "titleMl"), sub: pick(med, "subEn", "subMl"), url: med.audioUrl, durationSec: med.durationSec });
    }));
    root.querySelectorAll("[data-dl-med]").forEach((b) => b.addEventListener("click", () => {
      const med = db.meditations.find((x) => x.id === b.dataset.dlMed);
      if (med) downloadAudio({ id: med.id, title: med.titleEn, url: med.audioUrl }, true);
    }));
    root.querySelectorAll("[data-script-med]").forEach((b) => b.addEventListener("click", () => openScriptModal(b.dataset.scriptMed)));
  }

  // ====== VIEW 2: MEDITATIONS (Grouped into Relationship, Health, Healing, Career/Money) ======
  function renderMedCardHtml(med) {
    const isPlaying = player.activeId === med.id && player.playing;
    return `
      <article class="card med-row ${isPlaying ? "active-playing" : ""}" style="flex-direction:column;align-items:stretch;">
        <div class="med-row-info"><div class="med-row-title" style="font-size:15.5px;">${esc(pick(med, "titleEn", "titleMl"))}</div><div class="med-row-sub">${esc(pick(med, "subEn", "subMl"))} ${med.audioUrl ? "· Audio Ready" : ""}</div></div>
        <div class="row" style="margin-top:8px;">
          <button class="btn ${isPlaying ? "btn-gold" : "btn-primary"} btn-sm" data-play-med="${esc(med.id)}">${isPlaying ? `❚❚ ${t("pause")}` : `▶ ${t("listen")}`}</button>
          <button class="btn btn-soft btn-sm" data-script-med="${esc(med.id)}">📖 ${esc(t("readScript"))}</button>
          <button class="btn btn-soft btn-sm" data-dl-med="${esc(med.id)}">↓ ${esc(t("download"))}</button>
        </div>
      </article>
    `;
  }

  function medCountLabel(n) {
    return `${n} ${n === 1 ? t("medCountOne") : t("medCountMany")}`;
  }

  function renderMedLibrary(root) {
    if (!db.settings.meditationsOpen) {
      root.innerHTML = `
        <div style="margin-bottom:14px;"><h1 style="font-size:1.95rem;">${esc(t("medPageTitle"))}</h1></div>
        <section class="card card-sage" style="text-align:center;padding:38px 20px;">
          <div style="font-size:34px;margin-bottom:8px;">🔒</div>
          <h2 style="font-size:1.5rem;margin-bottom:6px;">${esc(t("medClosedTitle"))}</h2>
          <p style="margin:0;color:var(--ink-soft);font-size:14px;">${esc(t("medClosedDesc"))}</p>
        </section>
      `;
      return;
    }

    // Dedicated section page when user taps a section card
    if (state.medSection) {
      const cat = MED_CATEGORIES.find((c) => c.id === state.medSection) || MED_CATEGORIES[0];
      const items = db.meditations.filter((m) => (m.category || "healing") === cat.id);
      root.innerHTML = `
        <button class="back-btn" id="med-back-btn" type="button">← ${esc(t("backToSections"))}</button>
        <div style="margin-bottom:14px;">
          <p class="eyebrow">Ho'oponopono · ${esc(medCountLabel(items.length))}</p>
          <h1 style="font-size:1.95rem;">${cat.icon} ${esc(t(cat.key))}</h1>
        </div>
        <div class="stack" style="gap:10px;">
          ${items.length ? items.map(renderMedCardHtml).join("") : `<div class="card" style="padding:24px;text-align:center;color:var(--ink-muted);font-size:14px;">${esc(t("noMedsInCat"))}</div>`}
        </div>
      `;
      document.getElementById("med-back-btn").addEventListener("click", () => {
        state.medSection = null;
        renderMedLibrary(root);
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      bindMedButtons(root);
      return;
    }

    // Main Meditations landing page: 4 clean section cards
    root.innerHTML = `
      <div style="margin-bottom:10px;">
        <p class="eyebrow">Ho'oponopono</p>
        <h1 style="font-size:1.95rem;">${esc(t("medPageTitle"))}</h1>
        <p style="margin:4px 0 0;font-size:14px;color:var(--ink-soft);">${esc(t("tapSectionHint"))}</p>
      </div>
      <div class="section-grid">
        ${MED_CATEGORIES.map((c) => {
          const count = db.meditations.filter((m) => (m.category || "healing") === c.id).length;
          return `
            <button type="button" class="section-tile ${c.cls}" data-open-sec="${c.id}">
              <span class="tile-icon">${c.icon}</span>
              <span class="tile-title">${esc(t(c.key))}</span>
              <span class="tile-meta"><span>${esc(medCountLabel(count))}</span><span>${esc(t("openSection"))} →</span></span>
            </button>
          `;
        }).join("")}
      </div>
    `;
    root.querySelectorAll("[data-open-sec]").forEach((b) => b.addEventListener("click", () => {
      state.medSection = b.dataset.openSec;
      renderMedLibrary(root);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }));
  }

  // ====== VIEW 3: CLASSES & VIDEOS ======
  function toEmbedUrl(url) {
    if (!url) return "";
    const yt = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
    if (yt) return `https://www.youtube.com/embed/${yt[1]}`;
    const vm = url.match(/vimeo\.com\/(\d+)/);
    if (vm) return `https://player.vimeo.com/video/${vm[1]}`;
    return "";
  }

  function openVideoModal(clsId) {
    const cls = (db.classes || []).find((x) => x.id === clsId);
    if (!cls) return;
    const m = member();
    const watched = m && (m.watchedClasses || []).includes(cls.id);
    const playUrl = cls.videoUrl || "";
    const embed = toEmbedUrl(playUrl);
    const isDirect = playUrl && /\.(mp4|webm|mov|m4v)(\?|$)/i.test(playUrl);
    const playerHtml = embed
      ? `<iframe src="${esc(embed)}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`
      : isDirect
        ? `<video src="${esc(playUrl)}" controls playsinline preload="metadata"></video>`
        : `<div class="video-placeholder"><div style="font-size:30px;margin-bottom:6px;">▶</div><div>${lang === "ml" ? "ഹോസ്റ്റ് വീഡിയോ അപ്‌ലോഡ് ചെയ്താൽ ഇവിടെ കാണാം." : "Once the host uploads a video or pastes a link, it plays right here."}</div></div>`;

    openModal(`${t("week")} ${cls.week} · ${pick(cls, "infoEn", "infoMl")}`, pick(cls, "titleEn", "titleMl"), `
      <div class="video-frame">${playerHtml}</div>
      <p style="font-size:14px;color:var(--ink-soft);margin:0 0 14px;">${esc(pick(cls, "summaryEn", "summaryMl"))}</p>
      <div class="row" style="justify-content:space-between;">
        <button id="vid-dl-btn" class="btn btn-soft btn-sm">↓ ${esc(t("downloadVideo"))}</button>
        ${m ? `<button id="vid-watched-btn" class="btn ${watched ? "btn-done" : "btn-primary"} btn-sm">${watched ? `✓ ${t("watchedDone")}` : `✓ ${t("markWatched")}`}</button>` : ""}
      </div>
    `);
    document.getElementById("vid-dl-btn").addEventListener("click", () => downloadClassVideo(cls));
    const wb = document.getElementById("vid-watched-btn");
    if (wb && m) wb.addEventListener("click", async () => {
      if (!m.watchedClasses) m.watchedClasses = [];
      if (!m.watchedClasses.includes(cls.id)) {
        m.watchedClasses.push(cls.id);
        await sb.from("dco_members").update({ watched_classes: m.watchedClasses }).eq("id", m.id);
      }
      chime(528); toast(lang === "ml" ? "വീഡിയോ കണ്ടു എന്ന് സേവ് ചെയ്തു ✓" : "Marked watched ✓");
      closeModal(); renderClasses(document.getElementById("view-container"));
    });
  }

  function downloadClassVideo(cls) {
    const link = cls.downloadUrl || cls.videoUrl;
    const a = document.createElement("a");
    if (link) { a.href = link; a.target = "_blank"; a.download = `${slug(cls.titleEn)}.mp4`; }
    else {
      const notes = `${cls.titleEn}\n${cls.titleMl}\n\n${cls.summaryEn}\n${cls.summaryMl}`;
      a.href = URL.createObjectURL(new Blob([notes], { type: "text/plain;charset=utf-8" }));
      a.download = `${slug(cls.titleEn)}-notes.txt`;
    }
    document.body.appendChild(a); a.click(); a.remove();
    toast(link ? (lang === "ml" ? "ഡൗൺലോഡ് തുടങ്ങി" : "Opening download...") : (lang === "ml" ? "ക്ലാസ്സ് നോട്ട്സ് ഡൗൺലോഡ് ചെയ്തു" : "No video yet — downloaded notes instead."));
  }

  function renderClasses(root) {
    const m = member();
    const wk = state.classWeek;
    const list = (db.classes || []).filter((c) => c.week === wk);
    const open = wk === 1 || isWeekOpen(wk);

    root.innerHTML = `
      <div style="margin-bottom:14px;">
        <p class="eyebrow">${esc(t("navClasses"))}</p>
        <h1 style="font-size:1.95rem;">${esc(t("classesTitle"))}</h1>
        <p style="margin:4px 0 0;font-size:14px;color:var(--ink-soft);">${esc(t("classesSub"))}</p>
      </div>
      <div class="week-strip">
        ${[1, 2, 3, 4].map((w) => {
          const canView = w === 1 || isWeekOpen(w);
          return `<button class="week-pill ${wk === w ? "active" : ""} ${canView ? "" : "locked"}" data-cwk="${w}">${t("week")} ${w} ${canView ? "" : "🔒"}</button>`;
        }).join("")}
      </div>
      ${!open ? `<section class="card card-gold" style="text-align:center;padding:30px 18px;"><div style="font-size:28px;margin-bottom:6px;">🔒</div><h2 style="font-size:1.4rem;">${esc(t("weekLockedTitle"))}</h2></section>`
      : list.length === 0 ? `<section class="card" style="text-align:center;padding:28px 18px;"><p style="margin:0;color:var(--ink-soft);">${esc(t("noClassesYet"))}</p></section>`
      : `<div class="stack" style="gap:12px;">
          ${list.map((cls) => {
            const watched = m && (m.watchedClasses || []).includes(cls.id);
            return `
              <article class="card card-sage">
                <div class="between" style="margin-bottom:4px;"><span class="badge badge-gold">${t("week")} ${cls.week}</span>${watched ? `<span class="badge badge-sage">✓ ${esc(t("watchedDone"))}</span>` : ""}</div>
                <h2 style="font-size:1.4rem;margin:4px 0;">${esc(pick(cls, "titleEn", "titleMl"))}</h2>
                <div style="font-size:12.5px;color:var(--ink-muted);margin-bottom:6px;">${esc(pick(cls, "infoEn", "infoMl"))} ${cls.videoUrl ? "· Video Ready" : ""}</div>
                <p style="margin:0 0 12px;font-size:14px;color:var(--ink-soft);">${esc(pick(cls, "summaryEn", "summaryMl"))}</p>
                <div class="row">
                  <button class="btn btn-primary btn-sm" data-watch-cls="${esc(cls.id)}">▶ ${esc(t("watchVideo"))}</button>
                  <button class="btn btn-soft btn-sm" data-dl-cls="${esc(cls.id)}">↓ ${esc(t("downloadVideo"))}</button>
                  ${m ? `<button class="btn ${watched ? "btn-done" : "btn-soft"} btn-sm" data-mark-cls="${esc(cls.id)}">${watched ? `✓ ${t("watchedDone")}` : `✓ ${t("markWatched")}`}</button>` : ""}
                </div>
              </article>
            `;
          }).join("")}
        </div>`}
    `;

    root.querySelectorAll("[data-cwk]").forEach((b) => b.addEventListener("click", () => { state.classWeek = Number(b.dataset.cwk); renderClasses(root); }));
    root.querySelectorAll("[data-watch-cls]").forEach((b) => b.addEventListener("click", () => openVideoModal(b.dataset.watchCls)));
    root.querySelectorAll("[data-dl-cls]").forEach((b) => b.addEventListener("click", () => { const c = (db.classes || []).find((x) => x.id === b.dataset.dlCls); if (c) downloadClassVideo(c); }));
    root.querySelectorAll("[data-mark-cls]").forEach((b) => b.addEventListener("click", async () => {
      if (!m) return;
      if (!m.watchedClasses) m.watchedClasses = [];
      const id = b.dataset.markCls;
      if (m.watchedClasses.includes(id)) m.watchedClasses = m.watchedClasses.filter((x) => x !== id);
      else m.watchedClasses.push(id);
      await sb.from("dco_members").update({ watched_classes: m.watchedClasses }).eq("id", m.id);
      chime(528); renderClasses(root);
    }));
  }

  // ====== VIEW 4: TAROT (Closed by default until Host opens) ======
  function renderTarot(root) {
    if (!db.settings.tarotOpen) {
      root.innerHTML = `
        <div style="margin-bottom:14px;"><h1 style="font-size:1.95rem;">${esc(t("tarotPageTitle"))}</h1></div>
        <section class="card card-gold" style="text-align:center;padding:38px 20px;">
          <div style="font-size:34px;margin-bottom:8px;">🔒</div>
          <h2 style="font-size:1.5rem;margin-bottom:6px;">${esc(t("tarotClosedTitle"))}</h2>
          <p style="margin:0;color:var(--ink-soft);font-size:14px;">${esc(t("tarotClosedDesc"))}</p>
        </section>
      `;
      return;
    }

    const m = member();
    const wk = state.tarotWeek;
    const reading = db.tarotWeeks.find((r) => r.week === wk);
    const pickedIdx = m && m.pickedPiles ? m.pickedPiles[wk] : undefined;

    root.innerHTML = `
      <div style="margin-bottom:14px;"><h1 style="font-size:1.95rem;">${esc(t("tarotPageTitle"))}</h1><p style="margin:4px 0 0;font-size:14px;color:var(--ink-soft);">${esc(t("tarotPageSub"))}</p></div>
      <div class="week-strip">${[1, 2, 3, 4].map((w) => `<button class="week-pill ${wk === w ? "active" : ""}" data-twk="${w}">${t("week")} ${w}</button>`).join("")}</div>
      ${!reading ? `<section class="card" style="text-align:center;padding:30px 18px;"><p style="margin:0;color:var(--ink-soft);">${esc(t("noTarotYet"))}</p></section>`
      : `<div class="stack">
          <section class="card card-sage">
            ${reading.bannerUrl ? `<img src="${esc(reading.bannerUrl)}" class="tarot-banner-img" alt="Tarot spread" />` : ""}
            <p class="eyebrow">${esc(t("guidanceAudio"))}</p>
            <h2 style="font-size:1.4rem;margin-bottom:6px;">${esc(pick(reading, "titleEn", "titleMl"))}</h2>
            ${pick(reading, "messageEn", "messageMl") ? `<p style="font-size:14px;color:var(--ink-soft);white-space:pre-line;margin:0 0 12px;">${esc(pick(reading, "messageEn", "messageMl"))}</p>` : ""}
            <div class="row">
              <button class="btn ${player.activeId === "tarot-w" + wk && player.playing ? "btn-gold" : "btn-primary"} btn-sm" id="play-tarot-audio">${player.activeId === "tarot-w" + wk && player.playing ? `❚❚ ${t("pause")}` : `▶ ${t("listen")}`}</button>
              <button class="btn btn-soft btn-sm" id="dl-tarot-audio">↓ ${esc(t("download"))}</button>
            </div>
          </section>
          <section class="card">
            <p class="eyebrow">${esc(t("pickAPile"))}</p>
            <p style="margin:2px 0 8px;font-size:13.5px;color:var(--ink-soft);">${esc(t("pickHint"))}</p>
            <div class="piles-grid">
              ${reading.piles.map((p) => `<button type="button" class="pile-card ${pickedIdx === p.id ? "picked" : ""}" data-pile="${p.id}"><span class="pile-icon">${esc(p.icon)}</span><span class="pile-name">${esc(pick(p, "labelEn", "labelMl"))}</span><span class="pile-sub">${pickedIdx === p.id ? "✓" : "Tap"}</span></button>`).join("")}
            </div>
            ${pickedIdx !== undefined && reading.piles[pickedIdx] ? `
              <div class="pile-reveal">
                ${reading.piles[pickedIdx].imgUrl ? `<img src="${esc(reading.piles[pickedIdx].imgUrl)}" class="pile-img" alt="Pile" />` : ""}
                <p class="eyebrow">${esc(t("yourPile"))} · ${esc(pick(reading.piles[pickedIdx], "labelEn", "labelMl"))}</p>
                <p style="margin:6px 0 0;font-size:14.5px;color:var(--ink);white-space:pre-line;">${esc(pick(reading.piles[pickedIdx], "msgEn", "msgMl") || (lang === "ml" ? "സന്ദേശം ഉടൻ ചേർക്കും." : "Message will be updated soon."))}</p>
              </div>
            ` : ""}
          </section>
        </div>`}
    `;

    root.querySelectorAll("[data-twk]").forEach((b) => b.addEventListener("click", () => { state.tarotWeek = Number(b.dataset.twk); renderView(); }));
    const playBtn = document.getElementById("play-tarot-audio");
    if (playBtn && reading) playBtn.addEventListener("click", () => playTrack({ id: "tarot-w" + wk, title: pick(reading, "audioTitleEn", "audioTitleMl"), sub: t("guidanceAudio"), url: reading.audioUrl, durationSec: 420 }));
    const dlBtn = document.getElementById("dl-tarot-audio");
    if (dlBtn && reading) dlBtn.addEventListener("click", () => downloadAudio({ id: "tarot-w" + wk, title: reading.audioTitleEn, url: reading.audioUrl }, false));
    root.querySelectorAll("[data-pile]").forEach((b) => b.addEventListener("click", async () => {
      if (m) {
        if (!m.pickedPiles) m.pickedPiles = {};
        m.pickedPiles[wk] = Number(b.dataset.pile);
        await sb.from("dco_members").update({ picked_piles: m.pickedPiles }).eq("id", m.id);
      }
      chime(528); renderView();
    }));
  }

  // ====== VIEW 5: PROGRESS ======
  function renderProgress(root) {
    const m = member();
    const openWeeks = [1, 2, 3, 4].filter(isWeekOpen);
    const notes = [];
    if (m && m.days) {
      Object.entries(m.days).forEach(([day, e]) => { if (e.note) notes.push({ day: Number(day), note: e.note }); });
      notes.sort((a, b) => b.day - a.day);
    }
    root.innerHTML = `
      <div style="margin-bottom:14px;"><h1 style="font-size:1.95rem;">${esc(t("progressTitle"))}</h1><p style="margin:4px 0 0;font-size:14px;color:var(--ink-soft);">${esc(t("progressSub"))}</p></div>
      ${!openWeeks.length ? `<section class="card card-gold" style="text-align:center;padding:28px 18px;margin-bottom:14px;"><p style="margin:0;color:var(--ink-soft);">${esc(t("weekLockedDesc"))}</p></section>`
      : openWeeks.map((wk) => {
          const start = (wk - 1) * 7 + 1;
          return `<section class="card" style="margin-bottom:14px;"><h2 style="font-size:1.35rem;margin-bottom:10px;">${t("week")} ${wk}</h2><div class="stack" style="gap:8px;">
            ${Array.from({ length: 7 }, (_, i) => {
              const dn = start + i, topic = db.dailyTopics.find((x) => x.day === dn);
              const tt = pick(topic, "en", "ml").trim(), st = m ? dayStatus(m, dn) : "none";
              const lbl = st === "both" ? t("bothDone") : st === "part" ? t("oneDone") : t("notDone");
              return `<div class="catchup-row" data-jump-day="${dn}" data-jump-wk="${wk}"><div><div style="font-weight:600;font-size:14px;">${t("day")} ${dn}${tt ? ` · ${esc(tt)}` : ""}</div><div style="font-size:12px;color:${st === "both" ? "var(--sage-dark)" : "var(--ink-muted)"};">${esc(lbl)}</div></div><span class="badge ${st === "both" ? "badge-sage" : st === "part" ? "badge-gold" : ""}">${st === "both" ? "✓" : t("openDay")}</span></div>`;
            }).join("")}
          </div></section>`;
        }).join("")}
      <section class="card card-gold">
        <h2 style="font-size:1.35rem;margin-bottom:8px;">${esc(t("savedNotes"))}</h2>
        ${notes.length ? notes.map((n) => `<p style="margin:6px 0;font-size:13.5px;background:rgba(255,255,255,0.75);padding:10px 12px;border-radius:10px;"><strong>${t("day")} ${n.day}:</strong> “${esc(n.note)}”</p>`).join("") : `<p style="margin:0;font-size:13.5px;color:var(--ink-muted);">${esc(t("noNotesYet"))}</p>`}
      </section>
    `;
    root.querySelectorAll("[data-jump-day]").forEach((row) => row.addEventListener("click", () => { state.selectedWeek = Number(row.dataset.jumpWk); state.selectedDay = Number(row.dataset.jumpDay); state.view = "today"; renderNav(); renderView(); }));
  }

  // ====== VIEW 6: HOST CONTROL PANEL ======
  function renderHost(root) {
    if (state.role !== "host") return;
    const today = db.settings.currentDay || 1;
    const doneToday = db.members.filter((m) => dayStatus(m, today) === "both").length;
    root.innerHTML = `
      <div style="margin-bottom:14px;"><p class="eyebrow">Host · Live Cloud Sync</p><h1 style="font-size:1.95rem;">${esc(t("hostTitle"))}</h1><p style="margin:4px 0 0;font-size:14px;color:var(--ink-soft);">${esc(t("hostSub"))}</p></div>
      <div class="kpi-grid">
        <div class="kpi"><div class="kpi-num">${db.members.length}</div><div class="kpi-lbl">${esc(t("noMembersDone"))}</div></div>
        <div class="kpi"><div class="kpi-num">${doneToday}</div><div class="kpi-lbl">${esc(t("completedToday"))}</div></div>
        <div class="kpi"><div class="kpi-num">${db.settings.unlockedWeeks.length}/4</div><div class="kpi-lbl">${esc(t("openWeeksStat"))}</div></div>
      </div>
      <div class="host-subtabs">
        <button class="host-subtab ${state.hostTab === "weeks" ? "active" : ""}" data-ht="weeks">${esc(t("htWeeks"))}</button>
        <button class="host-subtab ${state.hostTab === "attendance" ? "active" : ""}" data-ht="attendance">${esc(t("htAttendance"))}</button>
        <button class="host-subtab ${state.hostTab === "classes" ? "active" : ""}" data-ht="classes">${esc(t("htClasses"))}</button>
        <button class="host-subtab ${state.hostTab === "tarot" ? "active" : ""}" data-ht="tarot">${esc(t("htTarot"))}</button>
        <button class="host-subtab ${state.hostTab === "library" ? "active" : ""}" data-ht="library">${esc(t("htLibrary"))}</button>
      </div>
      <div id="host-body"></div>
    `;
    root.querySelectorAll("[data-ht]").forEach((b) => b.addEventListener("click", () => { state.hostTab = b.dataset.ht; renderHost(root); }));
    const body = document.getElementById("host-body");
    if (state.hostTab === "weeks") renderHostWeeks(body);
    else if (state.hostTab === "attendance") renderHostAttendance(body);
    else if (state.hostTab === "classes") renderHostClasses(body);
    else if (state.hostTab === "tarot") renderHostTarot(body);
    else if (state.hostTab === "library") renderHostLibrary(body);
  }

  function renderHostWeeks(body) {
    body.innerHTML = `
      <section class="card">
        <h2 style="font-size:1.4rem;margin-bottom:4px;">${esc(t("unlockWeeksTitle"))}</h2>
        <p style="margin:0 0 12px;font-size:13.5px;color:var(--ink-soft);">${esc(t("unlockWeeksDesc"))}</p>
        <div class="stack" style="gap:8px;margin-bottom:14px;">
          ${[1, 2, 3, 4].map((w) => {
            const open = isWeekOpen(w);
            return `<div class="week-switch-row"><div><strong>${t("week")} ${w}</strong><div style="font-size:12px;color:var(--ink-muted);">${t("day")} ${(w - 1) * 7 + 1} – ${w * 7}</div></div><button class="switch-btn ${open ? "on" : ""}" data-toggle-wk="${w}">${open ? `✓ ${t("unlocked")}` : `🔒 ${t("locked")}`}</button></div>`;
          }).join("")}
          <div class="week-switch-row" style="background:var(--sage-bg);border-color:var(--sage-border);">
            <div><strong>♪ ${esc(t("navMed"))}</strong><div style="font-size:12px;color:var(--ink-muted);">${lang === "ml" ? "ധ്യാനങ്ങൾ തയ്യാറാകുമ്പോൾ തുറക്കുക" : "Open when meditations are ready"}</div></div>
            <button class="switch-btn ${db.settings.meditationsOpen ? "on" : ""}" id="toggle-med-open">${db.settings.meditationsOpen ? `✓ ${t("unlocked")}` : `🔒 ${t("locked")}`}</button>
          </div>
          <div class="week-switch-row" style="background:var(--gold-bg);border-color:var(--gold-border);">
            <div><strong>✦ ${esc(t("navTarot"))}</strong><div style="font-size:12px;color:var(--ink-muted);">${lang === "ml" ? "ടാരോട്ട് വിഭാഗം തുറക്കാനും അടയ്ക്കാനും" : "Show or hide Tarot for all members"}</div></div>
            <button class="switch-btn ${db.settings.tarotOpen ? "on" : ""}" id="toggle-tarot-open">${db.settings.tarotOpen ? `✓ ${t("unlocked")}` : `🔒 ${t("locked")}`}</button>
          </div>
        </div>
        <div class="divider"></div>
        <label class="field-label">${esc(t("currentDayLabel"))}</label>
        <div class="row">
          <input id="host-day-input" type="number" min="1" max="28" class="field-input" style="max-width:110px;" value="${db.settings.currentDay}" />
          <button id="host-save-day-btn" class="btn btn-gold btn-sm">${esc(t("saveDayBtn"))}</button>
        </div>
      </section>
    `;
    body.querySelectorAll("[data-toggle-wk]").forEach((b) => b.addEventListener("click", async () => {
      const w = Number(b.dataset.toggleWk);
      if (isWeekOpen(w)) db.settings.unlockedWeeks = db.settings.unlockedWeeks.filter((x) => x !== w);
      else { db.settings.unlockedWeeks.push(w); db.settings.unlockedWeeks.sort(); }
      await sb.from("dco_settings").update({ unlocked_weeks: db.settings.unlockedWeeks, updated_at: new Date().toISOString() }).eq("id", 1);
      toast(`${t("week")} ${w}: ${isWeekOpen(w) ? t("unlocked") : t("locked")}`);
      renderHost(document.getElementById("view-container"));
    }));
    document.getElementById("toggle-med-open").addEventListener("click", async () => {
      db.settings.meditationsOpen = !db.settings.meditationsOpen;
      await sb.from("dco_settings").update({ meditations_open: db.settings.meditationsOpen, updated_at: new Date().toISOString() }).eq("id", 1);
      toast(db.settings.meditationsOpen ? "Meditations opened live ✓" : "Meditations closed live 🔒");
      renderHostWeeks(body);
    });
    document.getElementById("toggle-tarot-open").addEventListener("click", async () => {
      db.settings.tarotOpen = !db.settings.tarotOpen;
      await sb.from("dco_settings").update({ tarot_open: db.settings.tarotOpen, updated_at: new Date().toISOString() }).eq("id", 1);
      toast(db.settings.tarotOpen ? "Tarot section opened ✓" : "Tarot section closed 🔒");
      renderHostWeeks(body);
    });
    document.getElementById("host-save-day-btn").addEventListener("click", async () => {
      db.settings.currentDay = Math.max(1, Math.min(28, Number(document.getElementById("host-day-input").value) || 1));
      await sb.from("dco_settings").update({ current_day: db.settings.currentDay, updated_at: new Date().toISOString() }).eq("id", 1);
      renderHeader(); toast(`Current day saved: Day ${db.settings.currentDay}`);
    });
  }

  function renderHostAttendance(body) {
    const wk = state.hostAttWeek, start = (wk - 1) * 7 + 1;
    body.innerHTML = `
      <div class="between" style="margin-bottom:10px;">
        <div class="row" style="gap:6px;">${[1, 2, 3, 4].map((w) => `<button class="btn ${wk === w ? "btn-gold" : "btn-soft"} btn-sm" data-hwk="${w}">W${w}</button>`).join("")}</div>
        <button id="host-csv-btn" class="btn btn-soft btn-sm">↓ ${esc(t("exportCsv"))}</button>
      </div>
      <form id="host-add-member-form" class="card" style="padding:12px 14px;margin-bottom:12px;">
        <div class="row" style="gap:8px;flex-wrap:nowrap;">
          <input id="host-new-member-input" class="field-input" placeholder="${esc(t("addMemberPlaceholder"))}" required />
          <button type="submit" class="btn btn-gold btn-sm" style="white-space:nowrap;">+ ${esc(t("addMemberBtn"))}</button>
        </div>
      </form>
      <div class="stack" style="gap:10px;">
        ${db.members.map((m) => `
          <div class="host-member-card" data-hm="${esc(m.id)}">
            <div class="between"><strong>${esc(m.name)}</strong><span class="badge badge-sage">${totalDoneDays(m)} / 28</span></div>
            <div class="mini-days">${Array.from({ length: 7 }, (_, i) => { const dn = start + i, st = dayStatus(m, dn); return `<span class="mini-day ${st === "both" ? "both" : st === "part" ? "part" : ""}">${dn}</span>`; }).join("")}</div>
            <div class="row" style="margin-top:10px;">
              <button type="button" class="btn btn-soft btn-sm" data-nudge-en="${esc(m.name)}">${esc(t("copyMsgEn"))}</button>
              <button type="button" class="btn btn-soft btn-sm" data-nudge-ml="${esc(m.name)}">${esc(t("copyMsgMl"))}</button>
            </div>
          </div>
        `).join("")}
      </div>
    `;
    body.querySelectorAll("[data-hwk]").forEach((b) => b.addEventListener("click", () => { state.hostAttWeek = Number(b.dataset.hwk); renderHostAttendance(body); }));
    document.getElementById("host-add-member-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = document.getElementById("host-new-member-input").value.trim();
      if (!name || db.members.some((x) => x.name.toLowerCase() === name.toLowerCase())) return;
      const id = "m_" + Date.now();
      const { error } = await sb.from("dco_members").insert({ id, name, sort_order: db.members.length + 1 });
      if (error) { toast(error.message); return; }
      db.members.push({ id, name, days: {}, pickedPiles: {}, watchedClasses: [] });
      toast(`Added ${name} ✓`); renderHost(document.getElementById("view-container"));
    });
    body.querySelectorAll("[data-nudge-en]").forEach((b) => b.addEventListener("click", (e) => {
      e.stopPropagation();
      navigator.clipboard?.writeText(`Hi ${b.dataset.nudgeEn} 💛 Gentle reminder — listen to your Ho'oponopono meditation & write today's gratitude in your book inside divinelychosenones!`).catch(() => {});
      toast(`Copied EN message for ${b.dataset.nudgeEn}`);
    }));
    body.querySelectorAll("[data-nudge-ml]").forEach((b) => b.addEventListener("click", (e) => {
      e.stopPropagation();
      navigator.clipboard?.writeText(`ഹലോ ${b.dataset.nudgeMl} 💛 ഒരു ചെറിയ ഓർമ്മപ്പെടുത്തൽ! ഇന്നത്തെ ധ്യാനവും കൃതജ്ഞതയും സമാധാനത്തോടെ ചെയ്യാം.`).catch(() => {});
      toast(`Copied ML message for ${b.dataset.nudgeMl}`);
    }));
    body.querySelectorAll("[data-hm]").forEach((card) => card.addEventListener("click", () => {
      const m = db.members.find((x) => x.id === card.dataset.hm);
      if (!m) return;
      const rows = [];
      for (let d = 1; d <= 28; d++) {
        const e = dayEntry(m, d);
        if (e.med || e.grat || e.note) rows.push(`<div style="padding:9px 11px;background:var(--bg);border-radius:10px;font-size:13px;"><strong>${t("day")} ${d}:</strong> ${e.med ? "Med ✓" : "Med ○"} · ${e.grat ? "Grat ✓" : "Grat ○"}${e.note ? `<div style="color:var(--ink-soft);margin-top:3px;">“${esc(e.note)}”</div>` : ""}</div>`);
      }
      openModal("Member Details", m.name, `<p style="font-size:13px;color:var(--ink-soft);margin:0 0 10px;"><strong>Videos watched:</strong> ${(m.watchedClasses || []).length}</p><div class="stack" style="gap:8px;">${rows.length ? rows.join("") : "<p>No activity yet.</p>"}</div>`);
    }));
    document.getElementById("host-csv-btn").addEventListener("click", () => {
      const header = ["Name", "Days Both Done", ...Array.from({ length: 28 }, (_, i) => `Day ${i + 1}`)];
      const rows = db.members.map((m) => [`"${m.name}"`, totalDoneDays(m), ...Array.from({ length: 28 }, (_, i) => { const e = dayEntry(m, i + 1); return e.med && e.grat ? "BOTH" : e.med ? "MED" : e.grat ? "GRAT" : ""; })]);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([[header.join(","), ...rows.map((r) => r.join(","))].join("\n")], { type: "text/csv" }));
      a.download = "divinelychosenones-attendance.csv"; a.click(); toast("CSV downloaded!");
    });
  }

  function renderHostClasses(body) {
    const list = db.classes || [];
    body.innerHTML = `
      <div class="stack">
        <section class="card">
          <h2 style="font-size:1.35rem;margin-bottom:8px;">${esc(t("addClassTitle"))}</h2>
          <form id="hc-form">
            <div class="form-2">
              <div><label class="field-label">Week (1–4)</label><select id="hc-wk" class="field-select"><option value="1">Week 1</option><option value="2">Week 2</option><option value="3">Week 3</option><option value="4">Week 4</option></select></div>
              <div><label class="field-label">Duration</label><input id="hc-info" class="field-input" value="25 min" required /></div>
            </div>
            <div class="form-2">
              <input id="hc-ten" class="field-input" style="margin-top:8px;" placeholder="Class title (EN)" required />
              <input id="hc-tml" class="field-input" style="margin-top:8px;" placeholder="ക്ലാസ്സ് പേര് (മലയാളം)" />
            </div>
            <div class="upload-box"><strong>🎥 ${esc(t("uploadVideoLabel"))}</strong><input id="hc-file" type="file" accept="video/*" /></div>
            <input id="hc-url" class="field-input" style="margin-top:8px;" placeholder="Or paste video link (YouTube / MP4 URL)" />
            <textarea id="hc-sen" class="field-textarea" style="min-height:54px;margin-top:8px;" placeholder="Short note (EN)"></textarea>
            <textarea id="hc-sml" class="field-textarea" style="min-height:54px;margin-top:6px;" placeholder="ചെറിയ കുറിപ്പ് (മലയാളം)"></textarea>
            <button type="submit" id="hc-submit-btn" class="btn btn-gold btn-sm" style="margin-top:10px;">+ ${esc(t("addClassTitle"))}</button>
          </form>
        </section>
        <section class="card">
          <h2 style="font-size:1.35rem;margin-bottom:8px;">${esc(t("classesTitle"))} (${list.length})</h2>
          <div class="stack" style="gap:8px;">
            ${list.map((cls) => `<div class="between" style="padding:10px 12px;background:var(--bg);border-radius:12px;font-size:13.5px;"><div><strong>W${cls.week}: ${esc(pick(cls, "titleEn", "titleMl"))}</strong><div style="font-size:11.5px;color:var(--ink-muted);">${cls.videoUrl ? "Video ready ✓" : "No video yet"}</div></div><button class="text-btn" data-del-cls="${esc(cls.id)}" style="color:var(--rose);">Remove</button></div>`).join("")}
          </div>
        </section>
      </div>
    `;

    document.getElementById("hc-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("hc-submit-btn");
      btn.disabled = true; btn.textContent = "Uploading...";
      try {
        const f = document.getElementById("hc-file").files[0];
        let vurl = document.getElementById("hc-url").value.trim();
        if (f) vurl = await uploadToStorage(f, "videos");
        const id = "cls_" + Date.now();
        const ten = document.getElementById("hc-ten").value.trim();
        const rec = {
          id, week: Number(document.getElementById("hc-wk").value) || 1,
          title_en: ten, title_ml: document.getElementById("hc-tml").value.trim() || ten,
          info_en: document.getElementById("hc-info").value.trim(),
          info_ml: document.getElementById("hc-info").value.trim(),
          video_url: vurl, download_url: vurl,
          summary_en: document.getElementById("hc-sen").value.trim(),
          summary_ml: document.getElementById("hc-sml").value.trim() || document.getElementById("hc-sen").value.trim()
        };
        const { error } = await sb.from("dco_classes").insert(rec);
        if (error) throw error;
        await refreshFromCloud();
        toast(f ? "Video uploaded live for all members ✓" : "Class saved live ✓");
        renderHostClasses(body);
      } catch (err) {
        toast(err.message || "Upload failed.");
        btn.disabled = false; btn.textContent = `+ ${t("addClassTitle")}`;
      }
    });
    body.querySelectorAll("[data-del-cls]").forEach((b) => b.addEventListener("click", async () => {
      await sb.from("dco_classes").delete().eq("id", b.dataset.delCls);
      await refreshFromCloud(); renderHostClasses(body);
    }));
  }

  function renderHostTarot(body) {
    body.innerHTML = `
      <div class="stack">
        <section class="card card-gold">
          <div class="between">
            <div><strong>${db.settings.tarotOpen ? esc(t("tarotOpenBtn")) : esc(t("tarotClosedBtn"))}</strong><div style="font-size:12px;color:var(--ink-soft);">${esc(t("hostTarotHint"))}</div></div>
            <button class="switch-btn ${db.settings.tarotOpen ? "on" : ""}" id="ht-open-switch">${db.settings.tarotOpen ? `✓ ${t("unlocked")}` : `🔒 ${t("locked")}`}</button>
          </div>
        </section>
        <section class="card">
          <h2 style="font-size:1.35rem;margin-bottom:8px;">${esc(t("postTarotTitle"))}</h2>
          <form id="ht-form">
            <div class="form-2">
              <div><label class="field-label">Week</label><select id="ht-wk" class="field-select"><option value="1">Week 1</option><option value="2">Week 2</option><option value="3">Week 3</option><option value="4">Week 4</option></select></div>
              <div><label class="field-label">Title</label><input id="ht-ten" class="field-input" value="Weekly Guidance" required /></div>
            </div>
            <div class="upload-box"><strong>♪ ${esc(t("uploadAudioLabel"))}</strong><input id="ht-audio-file" type="file" accept="audio/*" /></div>
            <div class="upload-box"><strong>🖼 Banner ${esc(t("uploadImageLabel"))}</strong><input id="ht-banner-file" type="file" accept="image/*" /></div>
            <textarea id="ht-msg-en" class="field-textarea" style="min-height:54px;margin-top:8px;" placeholder="Overall guidance message (EN, optional)"></textarea>
            <textarea id="ht-msg-ml" class="field-textarea" style="min-height:54px;margin-top:6px;" placeholder="സന്ദേശം (മലയാളം, optional)"></textarea>
            <div class="divider"></div>
            ${[0, 1, 2].map((i) => `
              <div style="background:var(--bg);padding:12px;border-radius:12px;margin-bottom:10px;">
                <strong style="font-size:13px;">Pile ${i + 1}</strong>
                <div class="upload-box" style="margin-top:6px;"><span>🖼 Pile ${i + 1} image</span><input id="hp-${i}-img" type="file" accept="image/*" /></div>
                <textarea id="hp-${i}-men" class="field-textarea" style="min-height:50px;margin-top:6px;" placeholder="Pile ${i + 1} message (EN)"></textarea>
                <textarea id="hp-${i}-mml" class="field-textarea" style="min-height:50px;margin-top:6px;" placeholder="Pile ${i + 1} സന്ദേശം (ML)"></textarea>
              </div>
            `).join("")}
            <button type="submit" id="ht-submit-btn" class="btn btn-gold btn-full">Save Weekly Tarot ✦</button>
          </form>
        </section>
      </div>
    `;
    document.getElementById("ht-open-switch").addEventListener("click", async () => {
      db.settings.tarotOpen = !db.settings.tarotOpen;
      await sb.from("dco_settings").update({ tarot_open: db.settings.tarotOpen, updated_at: new Date().toISOString() }).eq("id", 1);
      toast(db.settings.tarotOpen ? "Tarot opened live ✓" : "Tarot closed live 🔒");
      renderHostTarot(body);
    });
    document.getElementById("ht-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("ht-submit-btn");
      btn.disabled = true; btn.textContent = "Uploading & saving...";
      try {
        const wk = Number(document.getElementById("ht-wk").value);
        const existing = db.tarotWeeks.find((r) => r.week === wk) || {};
        const af = document.getElementById("ht-audio-file").files[0];
        const bf = document.getElementById("ht-banner-file").files[0];
        const audio_url = af ? await uploadToStorage(af, "tarot") : (existing.audioUrl || "");
        const banner_url = bf ? await uploadToStorage(bf, "tarot") : (existing.bannerUrl || "");
        const icons = ["☾", "✦", "✿"];
        const piles = [];
        for (let i = 0; i < 3; i++) {
          const pf = document.getElementById(`hp-${i}-img`).files[0];
          const prevP = (existing.piles || [])[i] || {};
          const imgUrl = pf ? await uploadToStorage(pf, "tarot") : (prevP.imgUrl || "");
          const men = document.getElementById(`hp-${i}-men`).value.trim();
          piles.push({
            id: i, icon: icons[i],
            labelEn: `Pile ${i + 1}`, labelMl: `പൈൽ ${i + 1}`,
            titleEn: `Pile ${i + 1}`, titleMl: `പൈൽ ${i + 1}`,
            msgEn: men || prevP.msgEn || "",
            msgMl: document.getElementById(`hp-${i}-mml`).value.trim() || men || prevP.msgMl || "",
            imgUrl
          });
        }
        const title = document.getElementById("ht-ten").value.trim();
        const men = document.getElementById("ht-msg-en").value.trim();
        const { error } = await sb.from("dco_tarot_weeks").upsert({
          week: wk, title_en: title, title_ml: title,
          audio_title_en: `Week ${wk} Guidance Audio`, audio_title_ml: `ആഴ്ച ${wk} ഗൈഡൻസ് ഓഡിയോ`,
          audio_url, banner_url,
          message_en: men, message_ml: document.getElementById("ht-msg-ml").value.trim() || men,
          piles, updated_at: new Date().toISOString()
        });
        if (error) throw error;
        await refreshFromCloud();
        toast(`Week ${wk} Tarot saved live ✓`);
      } catch (err) {
        toast(err.message || "Failed to save Tarot.");
      } finally {
        btn.disabled = false; btn.textContent = "Save Weekly Tarot ✦";
      }
    });
  }

  function renderHostLibrary(body) {
    // Dedicated Host Section Page (add/upload/move/delete multiple meditations inside one section)
    if (state.hostMedSection) {
      const cat = MED_CATEGORIES.find((c) => c.id === state.hostMedSection) || MED_CATEGORIES[0];
      const items = db.meditations.filter((m) => (m.category || "healing") === cat.id);
      body.innerHTML = `
        <button class="back-btn" id="host-med-back-btn" type="button">← ${esc(t("backToSections"))}</button>
        <section class="card" style="margin-bottom:14px;">
          <div class="between" style="margin-bottom:8px;">
            <h2 style="font-size:1.4rem;">${cat.icon} ${esc(t(cat.key))}</h2>
            <span class="badge badge-sage">${esc(medCountLabel(items.length))}</span>
          </div>
          <div class="stack" style="gap:8px;">
            ${items.length ? items.map((med) => `
              <div style="padding:12px;background:var(--bg);border:1px solid var(--border);border-radius:12px;">
                <div class="between" style="font-size:13.5px;gap:8px;">
                  <strong>${esc(pick(med, "titleEn", "titleMl"))}</strong>
                  <div class="row" style="gap:6px;">
                    <span class="badge ${med.audioUrl ? "badge-sage" : ""}">${med.audioUrl ? "Audio ✓" : "Preview"}</span>
                    <button type="button" class="text-btn" data-del-med="${esc(med.id)}" style="color:var(--rose);font-weight:600;">${esc(t("deleteBtn"))}</button>
                  </div>
                </div>
                <div class="row" style="margin-top:7px;">
                  <select class="field-select" style="width:auto;padding:5px 10px;font-size:12.5px;" data-cat-change="${esc(med.id)}" aria-label="${esc(t("medCategoryLabel"))}">
                    ${MED_CATEGORIES.map((opt) => `<option value="${opt.id}" ${(med.category || "healing") === opt.id ? "selected" : ""}>${opt.icon} ${esc(t(opt.key))}</option>`).join("")}
                  </select>
                </div>
                <div class="upload-box" style="margin-top:6px;"><span>♪ ${esc(t("uploadAudioLabel"))}</span><input type="file" accept="audio/*" data-med-upload="${esc(med.id)}" /></div>
              </div>
            `).join("") : `<p style="margin:4px 0;font-size:13px;color:var(--ink-muted);">${esc(t("noMedsInCat"))}</p>`}
          </div>
        </section>

        <section class="card card-gold">
          <h3 style="font-size:1.25rem;margin-bottom:8px;">+ ${esc(t("addToSectionPrefix"))} ${cat.icon} ${esc(t(cat.key))}</h3>
          <form id="hm-form">
            <input type="hidden" id="hm-cat" value="${cat.id}" />
            <div class="form-2"><input id="hm-en" class="field-input" placeholder="Title (EN)" required /><input id="hm-ml" class="field-input" placeholder="പേര് (മലയാളം)" /></div>
            <div class="upload-box"><strong>♪ ${esc(t("uploadAudioLabel"))}</strong><input id="hm-file" type="file" accept="audio/*" /></div>
            <textarea id="hm-sen" class="field-textarea" style="min-height:54px;margin-top:8px;" placeholder="Read Script (EN, optional)"></textarea>
            <textarea id="hm-sml" class="field-textarea" style="min-height:54px;margin-top:6px;" placeholder="വായനാ സ്ക്രിപ്റ്റ് (ML, optional)"></textarea>
            <button type="submit" id="hm-submit-btn" class="btn btn-gold btn-sm" style="margin-top:10px;">+ ${esc(t("addMedTitle"))}</button>
          </form>
        </section>
      `;

      document.getElementById("host-med-back-btn").addEventListener("click", () => { state.hostMedSection = null; renderHostLibrary(body); });
      bindHostMedControls(body);
      return;
    }

    const topic = db.dailyTopics.find((x) => x.day === state.editTopicDay) || db.dailyTopics[0];
    body.innerHTML = `
      <div class="stack">
        <section class="card card-sage">
          <div class="between">
            <div><strong>${db.settings.meditationsOpen ? esc(t("medOpenBtn")) : esc(t("medClosedBtn"))}</strong><div style="font-size:12px;color:var(--ink-soft);">${lang === "ml" ? "എല്ലാം റെഡിയാകുമ്പോൾ തുറക്കുക" : "Keep closed while preparing, open with one tap"}</div></div>
            <button class="switch-btn ${db.settings.meditationsOpen ? "on" : ""}" id="lib-med-switch">${db.settings.meditationsOpen ? `✓ ${t("unlocked")}` : `🔒 ${t("locked")}`}</button>
          </div>
        </section>

        <section class="card">
          <h2 style="font-size:1.35rem;margin-bottom:4px;">Meditations (${db.meditations.length})</h2>
          <p style="margin:0 0 8px;font-size:13px;color:var(--ink-soft);">Tap a section to add multiple meditations, upload audio, move, or delete.</p>
          <div class="section-grid">
            ${MED_CATEGORIES.map((c) => {
              const count = db.meditations.filter((m) => (m.category || "healing") === c.id).length;
              return `
                <button type="button" class="section-tile ${c.cls}" data-host-open-sec="${c.id}">
                  <span class="tile-icon">${c.icon}</span>
                  <span class="tile-title">${esc(t(c.key))}</span>
                  <span class="tile-meta"><span>${esc(medCountLabel(count))}</span><span>Manage →</span></span>
                </button>
              `;
            }).join("")}
          </div>
        </section>

        <section class="card card-gold">
          <h2 style="font-size:1.35rem;margin-bottom:6px;">${esc(t("editTopicTitle"))}</h2>
          <select id="edit-topic-day" class="field-select">
            ${db.dailyTopics.map((tp) => `<option value="${tp.day}" ${tp.day === state.editTopicDay ? "selected" : ""}>Day ${tp.day}${tp.en ? " — " + esc(tp.en) : ""}</option>`).join("")}
          </select>
          <form id="topic-edit-form">
            <label class="field-label">Topic (EN, optional)</label>
            <input id="tp-en" class="field-input" value="${esc(topic.en)}" placeholder="Leave blank for just Day ${topic.day}" />
            <label class="field-label">വിഷയം (Malayalam, optional)</label>
            <input id="tp-ml" class="field-input" value="${esc(topic.ml)}" />
            <label class="field-label">Script to Write in Book (EN)</label>
            <textarea id="tp-pen" class="field-textarea" style="min-height:68px;" placeholder="Write the gratitude lines for members to copy into their book...">${esc(topic.promptEn)}</textarea>
            <label class="field-label">ബുക്കിൽ എഴുതാനുള്ള സ്ക്രിപ്റ്റ് (Malayalam)</label>
            <textarea id="tp-pml" class="field-textarea" style="min-height:68px;">${esc(topic.promptMl)}</textarea>
            <button type="submit" class="btn btn-primary btn-sm" style="margin-top:10px;">Save Day ${topic.day}</button>
          </form>
        </section>
      </div>
    `;

    document.getElementById("lib-med-switch").addEventListener("click", async () => {
      db.settings.meditationsOpen = !db.settings.meditationsOpen;
      await sb.from("dco_settings").update({ meditations_open: db.settings.meditationsOpen, updated_at: new Date().toISOString() }).eq("id", 1);
      toast(db.settings.meditationsOpen ? "Meditations opened live ✓" : "Meditations closed live 🔒");
      renderHostLibrary(body);
    });
    body.querySelectorAll("[data-host-open-sec]").forEach((b) => b.addEventListener("click", () => {
      state.hostMedSection = b.dataset.hostOpenSec;
      renderHostLibrary(body);
    }));
    document.getElementById("edit-topic-day").addEventListener("change", (e) => { state.editTopicDay = Number(e.target.value); renderHostLibrary(body); });
    document.getElementById("topic-edit-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const row = {
        day: topic.day, week: topic.week,
        title_en: document.getElementById("tp-en").value.trim(),
        title_ml: document.getElementById("tp-ml").value.trim(),
        prompt_en: document.getElementById("tp-pen").value.trim(),
        prompt_ml: document.getElementById("tp-pml").value.trim(),
        updated_at: new Date().toISOString()
      };
      const { error } = await sb.from("dco_daily_topics").upsert(row);
      if (error) { toast(error.message); return; }
      await refreshFromCloud(); toast(`Day ${topic.day} saved live for everyone ✓`);
    });
  }

  function bindHostMedControls(body) {
    body.querySelectorAll("[data-del-med]").forEach((btn) => btn.addEventListener("click", async () => {
      if (!window.confirm(t("confirmDeleteMed"))) return;
      const id = btn.dataset.delMed;
      const { error } = await sb.from("dco_meditations").delete().eq("id", id);
      if (error) { toast(error.message); return; }
      await refreshFromCloud(); toast("Meditation deleted."); renderHostLibrary(body);
    }));
    body.querySelectorAll("[data-cat-change]").forEach((sel) => sel.addEventListener("change", async () => {
      const id = sel.dataset.catChange;
      const cat = sel.value;
      const { error } = await sb.from("dco_meditations").update({ category: cat }).eq("id", id);
      if (error) { toast(error.message); return; }
      await refreshFromCloud(); toast("Moved to new section ✓"); renderHostLibrary(body);
    }));
    body.querySelectorAll("[data-med-upload]").forEach((inp) => inp.addEventListener("change", async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const med = db.meditations.find((x) => x.id === inp.dataset.medUpload); if (!med) return;
      toast("Uploading audio...");
      try {
        const audioUrl = await uploadToStorage(f, "audio");
        const { error } = await sb.from("dco_meditations").update({ audio_url: audioUrl }).eq("id", med.id);
        if (error) throw error;
        await refreshFromCloud(); toast(`Uploaded audio for ${med.titleEn} ✓`); renderHostLibrary(body);
      } catch (err) { toast(err.message || "Audio upload failed."); }
    }));
    document.getElementById("hm-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("hm-submit-btn");
      btn.disabled = true; btn.textContent = "Uploading...";
      try {
        const f = document.getElementById("hm-file").files[0];
        const audio_url = f ? await uploadToStorage(f, "audio") : "";
        const ten = document.getElementById("hm-en").value.trim();
        const cat = document.getElementById("hm-cat").value || "healing";
        const { error } = await sb.from("dco_meditations").insert({
          id: "med_" + Date.now(), sort_order: db.meditations.length + 1,
          category: cat,
          title_en: ten, title_ml: document.getElementById("hm-ml").value.trim() || ten,
          sub_en: f ? f.name : "Audio & Script", sub_ml: f ? f.name : "ഓഡിയോയും സ്ക്രിപ്റ്റും",
          duration_sec: 600, audio_url, downloads: 0,
          script_en: document.getElementById("hm-sen").value.trim(),
          script_ml: document.getElementById("hm-sml").value.trim()
        });
        if (error) throw error;
        await refreshFromCloud(); toast("Meditation added live ✓"); renderHostLibrary(body);
      } catch (err) {
        toast(err.message || "Failed."); btn.disabled = false; btn.textContent = `+ ${t("addMedTitle")}`;
      }
    });
  }

  // ====== Global Bindings & Boot ======
  document.getElementById("gate-lang-toggle").addEventListener("click", toggleLang);
  document.getElementById("app-lang-toggle").addEventListener("click", toggleLang);
  document.getElementById("account-btn").addEventListener("click", lockApp);
  document.getElementById("close-strip-btn").addEventListener("click", () => document.getElementById("preview-strip").classList.add("hidden"));
  document.getElementById("modal-close-btn").addEventListener("click", closeModal);
  document.getElementById("modal-overlay").addEventListener("click", (e) => { if (e.target.id === "modal-overlay") closeModal(); });
  document.getElementById("audio-play-btn").addEventListener("click", () => {
    if (!player.activeId) return;
    if (player.playing) pauseTrack();
    else playTrack({ id: player.activeId, title: player.title, sub: player.sub, url: player.url, durationSec: player.durationSec });
  });
  document.getElementById("audio-dl-btn").addEventListener("click", () => {
    if (player.activeId) downloadAudio({ id: player.activeId, title: player.title, url: player.url }, player.activeId.startsWith("med"));
  });
  document.getElementById("audio-close-btn").addEventListener("click", stopAndHidePlayer);
  document.getElementById("audio-progress").addEventListener("input", (e) => {
    player.elapsed = Math.round((Number(e.target.value) / 100) * player.durationSec);
    if (player.htmlAudio) player.htmlAudio.currentTime = player.elapsed;
    updateAudioBar();
  });

  applyLang();
  initGate();
  refreshFromCloud();
})();
