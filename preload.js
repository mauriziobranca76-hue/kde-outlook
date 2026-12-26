// Gira dentro la pagina di Outlook web (mondo isolato), per ogni account (lavoro / personale).
// 1) legge le non lette di tutte le cartelle dall'albero cartelle (italiano/inglese)
// 2) intercetta le notifiche web di Outlook per far lampeggiare la finestra
// 3) segnala le nuove mail nelle cartelle che Outlook web non notifica
const { ipcRenderer, webFrame } = require("electron");

const isOutlook = /^outlook\.(office\.com|office365\.com|cloud\.microsoft|live\.com)$/i
  .test(location.hostname);

// ---------------------------------------------------------------- notifiche (mondo principale)
const NOTIFY_HOOK = `(() => {
  const post = (m) => window.postMessage(Object.assign({ __okde: true }, m), location.origin);
  const Orig = window.Notification;
  if (Orig && !Orig.__okde) {
    class N extends Orig {
      constructor(title, opts) {
        if (opts && opts.requireInteraction) opts = Object.assign({}, opts, { requireInteraction: false });
        super(title, opts);
        post({ type: "notify", title: String(title || ""), body: String((opts && opts.body) || "") });
        this.addEventListener("click", () => post({ type: "focus" }));
      }
    }
    N.__okde = true;
    window.Notification = N;
  }
  const SWR = window.ServiceWorkerRegistration;
  if (SWR && SWR.prototype.showNotification && !SWR.prototype.showNotification.__okde) {
    const orig = SWR.prototype.showNotification;
    SWR.prototype.showNotification = function (title, opts) {
      if (opts && opts.requireInteraction) opts = Object.assign({}, opts, { requireInteraction: false });
      post({ type: "notify", title: String(title || ""), body: String((opts && opts.body) || "") });
      return orig.call(this, title, opts);
    };
    SWR.prototype.showNotification.__okde = true;
  }
})();`;

if (isOutlook) {
  webFrame.executeJavaScript(NOTIFY_HOOK).catch(() => {});
  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || e.data.__okde !== true) return;
    if (e.data.type === "notify") ipcRenderer.send("new-mail");
    if (e.data.type === "focus") ipcRenderer.send("focus-window");
  });
}

// ---------------------------------------------------------------- conteggio non lette
const INBOX = /^(posta in arrivo|inbox)(?![a-z])/i;
const norm = (s) => String(s || "").replace(/[-]/g, " ").replace(/\s+/g, " ").trim();

// Formato reale (Outlook web, it): title="Posta in arrivo - 7036 elementi (3 non letti)",
// data-folder-name="posta in arrivo". In inglese: "Inbox - 7036 items (3 unread)".
function countFromItem(el) {
  for (const raw of [el.getAttribute("title"), el.getAttribute("aria-label"), el.textContent]) {
    const m = norm(raw).match(/\((\d{1,6})\s+(?:non\s+lett|unread)/i);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

// Cartelle di sistema che non contano come "posta da leggere".
const SYSTEM_FOLDERS = new Set([
  "posta inviata", "bozze", "posta eliminata", "elementi eliminati", "posta indesiderata",
  "archivio", "posta in uscita", "cronologia conversazioni", "note", "feed rss", "preferiti",
  "sent", "sent items", "drafts", "deleted items", "junk email", "archive", "outbox",
  "conversation history", "notes", "rss feeds", "favorites",
]);
let account = "work";
let configReady = false;
let excluded = new Set();

const folderTitle = (el) => norm(el.getAttribute("title") || "").replace(/\s+-\s+\d[\d.]*\s+(elementi|elemento|items?)\b.*$/i, "");

// Legge tutte le cartelle visibili nell'albero: { nome -> non lette }.
// Restituisce null se l'albero non è ancora caricato.
let allNames = new Set(); // tutte le cartelle non di sistema (per le impostazioni)
function readFolders() {
  const folders = new Map();
  allNames = new Set();
  let inboxSeen = false;
  for (const el of document.querySelectorAll('[role="treeitem"][data-folder-name]')) {
    const key = el.getAttribute("data-folder-name").toLowerCase();
    if (key === "posta in arrivo" || key === "inbox") inboxSeen = true;
    if (SYSTEM_FOLDERS.has(key) || key.includes("@")) continue;
    const n = countFromItem(el);
    if (n === null) continue;
    const name = folderTitle(el) || key;
    allNames.add(name);
    if (excluded.has(key) || excluded.has(name.toLowerCase())) continue;
    // la stessa cartella può comparire due volte (es. in Preferiti): tieni il valore più alto
    folders.set(name, Math.max(n, folders.get(name) || 0));
  }
  return inboxSeen ? folders : null;
}

let last = null; // totale precedente
let prev = null; // Map cartella -> non lette al giro precedente
let lastNames = "";
function publish() {
  if (!configReady) return;
  const folders = readFolders();
  if (!folders) return;

  // Nuove mail: Outlook web di lavoro notifica già la Posta in arrivo, quindi lì segnaliamo
  // solo le altre cartelle; per l'account personale segnaliamo tutto.
  // Le cartelle viste per la prima volta fanno solo da base.
  if (prev) {
    for (const [name, n] of folders) {
      const before = prev.get(name);
      if (before !== undefined && n > before && (account !== "work" || !INBOX.test(name))) {
        ipcRenderer.send("folder-new", { folder: name, delta: n - before, unread: n });
      }
    }
  }
  prev = folders;
  const names = [...allNames].sort().join("\n");
  if (names !== lastNames) {
    lastNames = names;
    ipcRenderer.send("folders-list", [...allNames]);
  }

  const total = [...folders.values()].reduce((a, b) => a + b, 0);
  if (total === last) return;
  last = total;
  const breakdown = [...folders].filter(([, n]) => n > 0).map(([name, n]) => ({ name, n }));
  ipcRenderer.send("unread-count", total, breakdown);
}

// ---------------------------------------------------------------- diagnostica (solo cartelle)
function diagnose() {
  const items = Array.from(document.querySelectorAll('[role="treeitem"]')).slice(0, 80).map((el) => ({
    ariaLabel: el.getAttribute("aria-label"),
    title: el.getAttribute("title"),
    text: norm(el.textContent).slice(0, 120),
    dataAttrs: Array.from(el.attributes).filter((a) => a.name.startsWith("data-")).map((a) => `${a.name}=${a.value}`.slice(0, 80)),
  }));
  ipcRenderer.send("diagnostic", {
    when: new Date().toISOString(),
    host: location.hostname,
    path: location.pathname,
    detected: readFolders() ? Object.fromEntries(readFolders()) : null,
    treeitems: items,
  });
}

if (isOutlook) {
  let timer = null;
  const applyConfig = (cfg) => {
    account = cfg.account || "work";
    const list = account === "personal" ? cfg.personalExcludeFolders : cfg.excludeFolders;
    excluded = new Set((list || []).map((s) => String(s).toLowerCase()));
    configReady = true;
  };
  ipcRenderer.invoke("get-config").then(applyConfig).catch(() => {});
  ipcRenderer.on("config-changed", (_e, cfg) => {
    applyConfig(cfg);
    last = null;
    prev = null; // nuova base: niente notifiche finte per cartelle appena incluse
    publish();
  });
  window.addEventListener("DOMContentLoaded", () => {
    new MutationObserver(() => {
      if (!timer) timer = setTimeout(() => { timer = null; publish(); }, 1000);
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["aria-label", "title"] });
    setInterval(publish, 15000);
    // se dopo un minuto non riconosco l'albero cartelle (es. Outlook.com diverso), salvo la diagnostica
    setTimeout(() => { if (!readFolders() && /\/mail/.test(location.pathname)) diagnose(); }, 60000);
  });
  ipcRenderer.on("diagnose", diagnose);
  ipcRenderer.on("open-folder", (_e, name) => {
    for (const el of document.querySelectorAll('[role="treeitem"][data-folder-name]')) {
      if (folderTitle(el) === name) { el.click(); break; }
    }
  });
}
