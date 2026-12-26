// Outlook KDE: Outlook web in una finestra Electron con contatore non lette (tutte le cartelle),
// icona nella tray, badge sulla barra delle applicazioni KDE, notifiche e impostazioni.
const { app, BaseWindow, BrowserWindow, WebContentsView, Tray, Menu, Notification, nativeImage, ipcMain, shell, session, dialog } = require("electron");
const dbus = require("dbus-next");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const crypto = require("crypto");

const START_URL = "https://outlook.office.com/mail/";
const DESKTOP_ID = "outlook-kde.desktop";
const BUNDLED_ICONS = path.join(__dirname, "icons");
const DEFAULT_ICON = path.join(BUNDLED_ICONS, "default.png");
const IN_APP_HOSTS = [
  "office.com", "office365.com", "office.net", "microsoft.com", "microsoftonline.com",
  "live.com", "cloud.microsoft", "msauth.net", "msftauth.net", "outlook.com",
];
const DEFAULT_CONFIG = {
  excludeFolders: [], // nomi delle cartelle da ignorare
  notifySubfolders: true, // notifica per nuove mail nelle cartelle diverse da Posta in arrivo
  customIcon: false, // true = usa l'icona scelta salvata in userData/icon.png
  iconSource: "", // file originale dell'icona scelta (per evidenziarla nelle impostazioni)
  onlyNumber: false, // nella tray mostra solo il numero quando ci sono non lette
  closeAction: "minimize", // "minimize" (resta nella barra) | "tray" (nasconde nella tray)
  autostart: false,
  personalExcludeFolders: [], // cartelle da ignorare nella casella personale
  personal: {
    enabled: false, // casella personale (Outlook.com / Hotmail) nella colonna a sinistra
    url: "https://outlook.live.com/mail/",
    open: false, // true = è attiva la casella personale, false = quella di lavoro
    inBadge: true, // conta nel numero sulla barra e nella tray
    notify: true,
  },
};

let win = null;
let settingsWin = null;
let tray = null;
let quitting = false;
let config = { ...DEFAULT_CONFIG };

if (!app.requestSingleInstanceLock()) app.quit();

const userFile = (name) => path.join(app.getPath("userData"), name);

function log(...args) {
  fs.appendFile(userFile("outlook-kde.log"), `${new Date().toISOString()} ${args.join(" ")}\n`, () => {});
}

// ------------------------------------------------------------------ configurazione
function loadConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(userFile("config.json"), "utf8"));
    config = { ...DEFAULT_CONFIG, ...saved, personal: { ...DEFAULT_CONFIG.personal, ...(saved.personal || {}) } };
  } catch {
    config = { ...DEFAULT_CONFIG, personal: { ...DEFAULT_CONFIG.personal } };
  }
  delete config._info;
}

function saveConfig() {
  fs.writeFileSync(userFile("config.json"), JSON.stringify(config, null, 2));
}

function iconPath() {
  const custom = userFile("icon.png");
  return config.customIcon && fs.existsSync(custom) ? custom : DEFAULT_ICON;
}

// Comando di avvio: pacchetto installato (/usr/bin/outlook-kde) oppure sorgente (electron <cartella>)
function launchCommand() {
  if (app.isPackaged) return fs.existsSync("/usr/bin/outlook-kde") ? "/usr/bin/outlook-kde" : process.execPath;
  return `"${process.execPath}" "${app.getAppPath()}"`;
}

function desktopEntry(icon, extra = "") {
  return [
    "[Desktop Entry]", "Type=Application", "Name=Outlook KDE",
    "Comment=Outlook web con contatore non lette e notifiche",
    `Exec=${launchCommand()}${extra}`, `Icon=${icon}`,
    "Categories=Network;Email;", "StartupWMClass=outlook-kde", "StartupNotify=true",
    ...(extra.includes("--hidden") ? [] : ["Actions=settings;about;", "",
      "[Desktop Action settings]", "Name=Impostazioni", `Exec=${launchCommand()} --settings`, "",
      "[Desktop Action about]", "Name=Informazioni", `Exec=${launchCommand()} --about`]),
    "",
  ].join("\n");
}

// aggiorna la cache dei lanciatori: KDE (kbuildsycoca) e GNOME/altri (update-desktop-database)
function refreshKdeCache() {
  for (const cmd of ["kbuildsycoca6", "kbuildsycoca5"]) execFile(cmd, [], () => {});
  execFile("update-desktop-database", [path.join(os.homedir(), ".local/share/applications")], () => {});
}

// La tray funziona se c'è un "StatusNotifierWatcher": sempre su KDE, su GNOME solo con
// l'estensione AppIndicator (attiva di default su Ubuntu, assente su GNOME "puro").
let trayAvailable = true;
async function checkTray() {
  try {
    if (!bus) bus = dbus.sessionBus();
    const obj = await bus.getProxyObject("org.freedesktop.DBus", "/org/freedesktop/DBus");
    const iface = obj.getInterface("org.freedesktop.DBus");
    trayAvailable = await iface.NameHasOwner("org.kde.StatusNotifierWatcher");
  } catch (err) {
    log("controllo tray fallito:", err.message);
    trayAvailable = true;
  }
  log("tray disponibile:", trayAvailable, "desktop:", process.env.XDG_CURRENT_DESKTOP || "?");
}
// senza tray "nascondi nella tray" renderebbe la finestra irraggiungibile
const closeToTray = () => config.closeAction === "tray" && trayAvailable;

// L'icona sulla barra delle applicazioni KDE viene dal file .desktop: per un'icona scelta
// dall'utente scriviamo un .desktop personale che sostituisce quello di sistema.
const OVERRIDE_MARK = "X-OutlookKDE-Override=true";
function applyDesktopIcon() {
  const file = path.join(os.homedir(), ".local/share/applications", DESKTOP_ID);
  if (config.customIcon) {
    const icon = iconPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, desktopEntry(icon, " %U") + OVERRIDE_MARK + "\n");
  } else if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(OVERRIDE_MARK)) {
    fs.unlinkSync(file); // torna al .desktop del pacchetto
  }
  refreshKdeCache();
}

function applyAutostart() {
  const file = path.join(os.homedir(), ".config/autostart", DESKTOP_ID);
  if (config.autostart) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, desktopEntry(app.isPackaged && !config.customIcon ? "outlook-kde" : iconPath(), " --hidden"));
  } else if (fs.existsSync(file)) {
    fs.unlinkSync(file);
  }
}

// ------------------------------------------------------------------ icone installate
const ICON_NAME_RE = /(mail|kmail|thunderbird|evolution|geary|kube|envelope|inbox|outlook|mailbox|message|post)/i;
function scanInstalledIcons() {
  const roots = ["/usr/share/icons", path.join(os.homedir(), ".local/share/icons"), path.join(os.homedir(), ".icons")];
  const best = new Map(); // "tema/nome" -> { file, score }
  const sizeScore = (p) => {
    if (/scalable/.test(p)) return 1000;
    const m = p.match(/\/(\d{2,3})(x\d{2,3})?(@2x)?\//);
    return m ? parseInt(m[1], 10) * (m[3] ? 2 : 1) : 48;
  };
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!/cursors|symbolic|actions|status|emblems|mimetypes|devices|animations|categories|stock/i.test(e.name)) walk(p, depth + 1);
      } else if (/\.(png|svg)$/i.test(e.name) && ICON_NAME_RE.test(e.name) && !/symbolic|-panel|-attachment/i.test(e.name)) {
        if (!/\/(apps|places|applications)\//.test(p) && !p.includes("/hicolor/")) continue;
        const theme = path.relative(roots.find((r) => p.startsWith(r)) || "/", p).split(path.sep)[0];
        const key = `${theme}/${e.name.replace(/\.(png|svg)$/i, "")}`;
        const score = sizeScore(p);
        if (score >= 32 && (!best.has(key) || best.get(key).score < score)) best.set(key, { file: p, score });
      }
    }
  };
  roots.forEach((r) => walk(r, 0));
  for (const f of fs.existsSync("/usr/share/pixmaps") ? fs.readdirSync("/usr/share/pixmaps") : []) {
    if (/\.(png|svg)$/i.test(f) && ICON_NAME_RE.test(f)) best.set(`pixmaps/${f}`, { file: path.join("/usr/share/pixmaps", f), score: 1 });
  }
  // stessa immagine in più temi/nomi: tienine una sola
  const seen = new Set();
  const out = [];
  for (const [key, { file }] of [...best].sort(([a], [b]) => a.localeCompare(b))) {
    let hash;
    try { hash = crypto.createHash("md5").update(fs.readFileSync(file)).digest("hex"); } catch { continue; }
    if (seen.has(hash)) continue;
    seen.add(hash);
    const [theme, ...rest] = key.split("/");
    out.push({ label: rest.join("/"), theme, file });
    if (out.length >= 400) break;
  }
  return out.sort((a, b) => a.label.localeCompare(b.label) || a.theme.localeCompare(b.theme));
}

function bundledIcons() {
  const names = { "default.png": "Breeze Kube (predefinita)", "blu.png": "Blu", "cerchio.png": "Cerchio", "busta-scura.png": "Busta scura" };
  return Object.entries(names)
    .filter(([f]) => fs.existsSync(path.join(BUNDLED_ICONS, f)))
    .map(([f, label]) => ({ label, file: path.join(BUNDLED_ICONS, f), bundled: true }));
}

// ------------------------------------------------------------------ finestra principale e tray
// Layout: [colonna account 52px][casella attiva: Lavoro oppure Personale, a tutta larghezza]
// Le due caselle restano entrambe caricate e larghe: quella non attiva è solo nascosta,
// così continua a contare le non lette e a ricevere la posta.
const STRIP_W = 52;
const ACCOUNT_LABEL = { work: "Lavoro", personal: "Personale" };
const views = {}; // work, personal, strip -> WebContentsView
const counts = { work: { n: 0, folders: [] }, personal: { n: 0, folders: [] } };
const knownFolders = { work: [], personal: [] };
const titles = { work: "Outlook", personal: "Outlook" };

function isInAppUrl(url) {
  try {
    const host = new URL(url).hostname;
    return IN_APP_HOSTS.some((h) => host === h || host.endsWith("." + h));
  } catch {
    return false;
  }
}

// a quale account appartiene un webContents (le finestre figlie aperte da Outlook non contano)
function accountOf(wc) {
  if (views.work && wc === views.work.webContents) return "work";
  if (views.personal && wc === views.personal.webContents) return "personal";
  return null;
}
const isCounting = (acc) => acc === "work" || acc === "personal";
const fromStrip = (wc) => views.strip && wc === views.strip.webContents;

const personalEnabled = () => !!config.personal.enabled;
const activeAccount = () => (personalEnabled() && config.personal.open ? "personal" : "work");

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  const v = views[activeAccount()];
  if (v) v.webContents.focus();
}

// Badge sulla barra delle applicazioni: KDE Plasma e Ubuntu Dock ascoltano l'API Unity LauncherEntry.
// Il segnale deve partire da una connessione DBus che resta aperta.
let bus = null;
function setTaskbarBadge(count) {
  try {
    if (!bus) bus = dbus.sessionBus();
    bus.send(new dbus.Message({
      type: dbus.MessageType.SIGNAL,
      path: "/com/canonical/unity/launcherentry/outlookkde",
      interface: "com.canonical.Unity.LauncherEntry",
      member: "Update",
      signature: "sa{sv}",
      body: [`application://${DESKTOP_ID}`, {
        "count": new dbus.Variant("x", count),
        "count-visible": new dbus.Variant("b", count > 0),
      }],
    }));
  } catch (err) {
    log("badge DBus fallito:", err.message);
    bus = null;
  }
}

const personalInBadge = () => (personalEnabled() && config.personal.inBadge ? counts.personal.n : 0);
const totalUnread = () => counts.work.n + personalInBadge();

function updateCounters() {
  setTaskbarBadge(totalUnread());
  updateTrayMenu();
  if (views.strip) {
    views.strip.webContents.send("state", {
      enabled: personalEnabled(),
      active: activeAccount(),
      work: counts.work.n,
      personal: personalEnabled() ? counts.personal.n : 0,
      trayWork: counts.work.n,
      trayPersonal: personalInBadge(),
      onlyNumber: config.onlyNumber,
    });
  }
}

function updateTrayMenu() {
  if (!tray) return;
  const total = totalUnread();
  const accounts = personalEnabled() ? ["work", "personal"] : ["work"];
  const items = [];
  for (const acc of accounts) {
    const { n, folders } = counts[acc];
    if (accounts.length > 1) items.push({ label: `${acc === "work" ? "🔴" : "🔵"} ${ACCOUNT_LABEL[acc]}: ${n}`, click: () => openFolder(acc, null) });
    for (const { name, n: fn } of folders) items.push({ label: `   ${name}: ${fn}`, click: () => openFolder(acc, name) });
  }
  const other = activeAccount() === "work" ? "personal" : "work";
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: total > 0 ? `${total} non lette` : "Nessuna non letta", enabled: false },
    ...items,
    { type: "separator" },
    { label: "Mostra Outlook", click: showWindow },
    ...(personalEnabled() ? [{ label: `Passa a ${ACCOUNT_LABEL[other]}`, click: () => { selectAccount(other); showWindow(); } }] : []),
    { label: "Impostazioni…", click: openSettings },
    { label: "Ricarica", click: () => ["work", "personal"].forEach((a) => views[a] && views[a].webContents.reload()) },
    { type: "separator" },
    { label: `Informazioni su Outlook KDE (v${app.getVersion()})`, click: showAbout },
    { label: "Esci", click: () => { quitting = true; app.quit(); } },
  ]));
  tray.setToolTip(total > 0
    ? `Outlook: ${total} non lette\n` + accounts.map((a) => `${ACCOUNT_LABEL[a]}: ${counts[a].n}`).join("\n")
    : "Outlook");
}

function applyIcon() {
  const img = nativeImage.createFromPath(iconPath());
  if (win) win.setIcon(img);
  if (tray) tray.setImage(img.resize({ width: 64, height: 64 }));
  if (views.strip) views.strip.webContents.send("icon-changed");
  updateCounters(); // ridisegna il badge della tray sulla nuova icona
}

function layout() {
  if (!win) return;
  const { width, height } = win.getContentBounds();
  const stripW = personalEnabled() ? STRIP_W : 0;
  const active = activeAccount();
  views.strip.setVisible(stripW > 0);
  views.strip.setBounds({ x: 0, y: 0, width: stripW, height });
  for (const acc of ["work", "personal"]) {
    if (!views[acc]) continue;
    views[acc].setBounds({ x: stripW, y: 0, width: Math.max(0, width - stripW), height });
    views[acc].setVisible(acc === active);
  }
  win.setTitle(titles[active]);
}

function makeOutlookView(account) {
  const partition = account === "work" ? "persist:outlook" : "persist:outlook-personal";
  const ses = session.fromPartition(partition);
  // User agent di Chrome "pulito": alcuni servizi Microsoft trattano male il token "Electron".
  ses.setUserAgent(ses.getUserAgent().replace(/\s*Electron\/\S+/, "").replace(/\s*outlook-kde\/\S+/, ""));
  ses.setSpellCheckerLanguages(["it-IT", "en-US"]);
  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false, // la casella nascosta deve continuare ad aggiornarsi
    },
  });
  view.webContents.setWindowOpenHandler(({ url }) => {
    // Dalla pagina di presentazione o di login (es. "Accedi" su outlook.live.com) Microsoft apre
    // una nuova scheda: la apriamo nella stessa casella.
    let inMailApp = false;
    try {
      const cur = new URL(view.webContents.getURL());
      inMailApp = /^outlook\./.test(cur.hostname) && /^\/mail(\/|$)/.test(cur.pathname);
    } catch { /* pagina vuota */ }
    if (isInAppUrl(url) && !inMailApp) {
      view.webContents.loadURL(url);
      return { action: "deny" };
    }
    if (isInAppUrl(url)) {
      return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: iconPath() } };
    }
    shell.openExternal(url);
    return { action: "deny" };
  });
  view.webContents.on("before-input-event", (e, input) => {
    // Ctrl+Maiusc+H: passa da Lavoro a Personale e viceversa
    if (input.type === "keyDown" && input.control && input.shift && input.key.toLowerCase() === "h" && personalEnabled()) {
      e.preventDefault();
      selectAccount(activeAccount() === "work" ? "personal" : "work");
    }
  });
  view.webContents.on("page-title-updated", (_e, title) => {
    titles[account] = title;
    if (win && activeAccount() === account) win.setTitle(title);
  });
  view.webContents.loadURL(account === "work" ? START_URL : config.personal.url);
  win.contentView.addChildView(view);
  return view;
}

function ensurePersonalView() {
  if (personalEnabled() && !views.personal) {
    views.personal = makeOutlookView("personal");
    win.contentView.addChildView(views.strip); // la colonna resta sopra
  }
  if (!personalEnabled() && views.personal) {
    win.contentView.removeChildView(views.personal);
    views.personal.webContents.close();
    delete views.personal;
    counts.personal = { n: 0, folders: [] };
  }
}

function selectAccount(acc) {
  if (acc === "personal" && !personalEnabled()) return;
  config.personal.open = acc === "personal";
  saveConfig();
  layout();
  updateCounters();
  if (views[acc]) views[acc].webContents.focus();
}

function createWindow() {
  const startHidden = process.argv.includes("--hidden");
  win = new BaseWindow({
    width: config.windowWidth || 1400,
    height: config.windowHeight || 880,
    icon: iconPath(),
    title: "Outlook",
    show: !startHidden,
    autoHideMenuBar: true,
  });
  views.work = makeOutlookView("work");
  views.strip = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, "strip-preload.js"), contextIsolation: true, sandbox: true },
  });
  views.strip.webContents.loadFile(path.join(__dirname, "strip.html"));
  win.contentView.addChildView(views.strip);
  ensurePersonalView();
  layout();
  if (startHidden && !closeToTray()) { win.showInactive(); win.minimize(); }

  views.strip.webContents.on("did-finish-load", updateCounters);
  win.on("resize", layout);
  win.on("resized", () => {
    const [w, h] = win.getSize();
    config.windowWidth = w;
    config.windowHeight = h;
    saveConfig();
  });
  win.on("focus", () => win.flashFrame(false));
  win.on("blur", () => { lastBlur = Date.now(); });
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    hideWindow(); // nella tray oppure ridotta a icona, come scelto nelle Impostazioni
  });
}

// Clic sull'icona della tray: se la finestra è in primo piano la toglie di mezzo
// con lo stesso comportamento scelto per la X (nascondi nella tray oppure riduci a icona),
// altrimenti la mostra. Cliccando la tray KDE toglie il fuoco alla finestra un attimo prima
// del clic, quindi consideriamo "in primo piano" anche se l'ha perso da meno di mezzo secondo.
let lastBlur = 0;
function hideWindow() {
  if (closeToTray()) win.hide();
  else win.minimize();
}
function toggleFromTray() {
  if (!win) return;
  const front = win.isVisible() && !win.isMinimized() && (win.isFocused() || Date.now() - lastBlur < 500);
  if (front) hideWindow();
  else showWindow();
}

function showAbout() {
  const opts = {
    type: "info",
    title: "Informazioni su Outlook KDE",
    icon: nativeImage.createFromPath(iconPath()).resize({ width: 64, height: 64 }),
    message: `Outlook KDE ${app.getVersion()}`,
    detail: [
      "Outlook web con contatore delle non lette, tray e notifiche per KDE e GNOME.",
      "",
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
      `Desktop: ${process.env.XDG_CURRENT_DESKTOP || "?"} (${process.env.XDG_SESSION_TYPE || "?"}) · Tray: ${trayAvailable ? "sì" : "no"}`,
      `Casella personale: ${personalEnabled() ? config.personal.url : "disattivata"}`,
      `Dati utente: ${app.getPath("userData")}`,
    ].join("\n"),
    buttons: ["Chiudi"],
  };
  return win && win.isVisible() && !win.isMinimized() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts);
}

function openFolder(account, name) {
  if (!views[account]) return;
  selectAccount(account);
  showWindow();
  if (name) views[account].webContents.send("open-folder", name);
}

// ------------------------------------------------------------------ impostazioni
function openSettings() {
  if (settingsWin) { settingsWin.show(); settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 820,
    height: 760,
    title: "Impostazioni – Outlook KDE",
    icon: iconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "settings-preload.js"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  settingsWin.loadFile(path.join(__dirname, "settings.html"));
  settingsWin.on("closed", () => { settingsWin = null; });
}

const folderList = (known, excluded) => [...new Set([...known, ...excluded])].sort((a, b) => a.localeCompare(b));

ipcMain.handle("settings:get", () => ({
  config,
  trayAvailable,
  desktop: process.env.XDG_CURRENT_DESKTOP || "",
  folders: folderList(knownFolders.work, config.excludeFolders),
  personalFolders: folderList(knownFolders.personal, config.personalExcludeFolders),
  current: iconPath(),
  bundled: bundledIcons(),
  installed: scanInstalledIcons(),
}));

ipcMain.handle("settings:save", (_e, newConfig, iconDataUrl) => {
  const next = { ...DEFAULT_CONFIG, ...config, personal: { ...config.personal } };
  if (Array.isArray(newConfig.excludeFolders)) next.excludeFolders = newConfig.excludeFolders.map(String);
  if (Array.isArray(newConfig.personalExcludeFolders)) next.personalExcludeFolders = newConfig.personalExcludeFolders.map(String);
  next.notifySubfolders = !!newConfig.notifySubfolders;
  next.onlyNumber = !!newConfig.onlyNumber;
  next.autostart = !!newConfig.autostart;
  next.closeAction = newConfig.closeAction === "tray" ? "tray" : "minimize";
  if (newConfig.personal && typeof newConfig.personal === "object") {
    next.personal.enabled = !!newConfig.personal.enabled;
    next.personal.inBadge = !!newConfig.personal.inBadge;
    next.personal.notify = !!newConfig.personal.notify;
    if (typeof newConfig.personal.url === "string" && /^https:\/\//.test(newConfig.personal.url)) next.personal.url = newConfig.personal.url;
  }
  if (iconDataUrl === null) {
    next.customIcon = false; // icona predefinita
  } else if (typeof iconDataUrl === "string" && iconDataUrl.startsWith("data:image/png;base64,")) {
    fs.writeFileSync(userFile("icon.png"), Buffer.from(iconDataUrl.split(",")[1], "base64"));
    next.customIcon = true;
    if (typeof newConfig.iconSource === "string") next.iconSource = newConfig.iconSource;
  }
  config = next;
  saveConfig();
  ensurePersonalView();
  layout();
  for (const acc of ["work", "personal"]) {
    if (views[acc]) views[acc].webContents.send("config-changed", { ...config, account: acc });
  }
  applyIcon();
  applyDesktopIcon();
  applyAutostart();
  log("impostazioni salvate");
  return true;
});

ipcMain.handle("settings:icon-data", (_e, file) => {
  // legge un'icona (png/svg) per l'anteprima: solo file immagine
  if (typeof file !== "string" || !/\.(png|svg)$/i.test(file) || !fs.existsSync(file)) return null;
  const mime = file.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "image/png";
  return `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
});

// ------------------------------------------------------------------ messaggi dalle pagine di Outlook
ipcMain.on("unread-count", (e, count, folders) => {
  const acc = accountOf(e.sender);
  if (!isCounting(acc) || !Number.isInteger(count) || count < 0) return;
  counts[acc] = { n: count, folders: Array.isArray(folders) ? folders.slice(0, 20) : [] };
  log(`non lette ${acc}:`, count, counts[acc].folders.map(({ name, n }) => `${name}=${n}`).join(" "));
  updateCounters();
});

ipcMain.on("folders-list", (e, names) => {
  const acc = accountOf(e.sender);
  if (isCounting(acc) && Array.isArray(names)) knownFolders[acc] = names.map(String).slice(0, 500);
});

ipcMain.on("new-mail", (e) => {
  if (!accountOf(e.sender)) return;
  log("nuova notifica ricevuta");
  if (win && !win.isFocused()) win.flashFrame(true);
});

ipcMain.on("folder-new", (e, { folder, delta, unread: n } = {}) => {
  const acc = accountOf(e.sender);
  if (!isCounting(acc) || typeof folder !== "string") return;
  if (acc === "work" && !config.notifySubfolders) return;
  if (acc === "personal" && !config.personal.notify) return;
  log(`nuove mail ${acc} in`, folder, "+" + delta);
  if (win && !win.isFocused()) win.flashFrame(true);
  if (Notification.isSupported()) {
    const prefix = acc === "personal" ? "Personale: " : "";
    const notif = new Notification({
      title: `${prefix}nuova mail in ${folder}`.replace(/^./, (c) => c.toUpperCase()),
      body: `${delta} ${delta === 1 ? "nuovo messaggio" : "nuovi messaggi"} (${n} non lette nella cartella)`,
      icon: iconPath(),
    });
    notif.on("click", () => openFolder(acc, folder));
    notif.show();
  }
});

ipcMain.on("focus-window", (e) => {
  const acc = accountOf(e.sender);
  if (acc) openFolder(acc, null);
});

ipcMain.on("diagnostic", (e, data) => {
  const acc = accountOf(e.sender) || "unknown";
  const file = userFile(`diagnostic-${acc}.json`);
  fs.writeFile(file, JSON.stringify(data, null, 2), () => log("diagnostica salvata in", file));
});

ipcMain.handle("get-config", (e) => ({ ...config, account: accountOf(e.sender) || "work" }));
ipcMain.handle("base-icon", () => nativeImage.createFromPath(iconPath()).toDataURL());

// ------------------------------------------------------------------ colonna account
ipcMain.on("strip:select", (e, acc) => {
  if (fromStrip(e.sender) && (acc === "work" || acc === "personal")) selectAccount(acc);
});
ipcMain.on("tray-icon", (e, dataUrl) => {
  if (tray && fromStrip(e.sender) && typeof dataUrl === "string" && dataUrl.startsWith("data:image/png")) {
    tray.setImage(nativeImage.createFromDataURL(dataUrl));
  }
});

app.on("second-instance", (_e, argv) => {
  if (argv.includes("--settings")) openSettings();
  else if (argv.includes("--about")) showAbout();
  else showWindow();
});
app.on("before-quit", () => { quitting = true; });

app.whenReady().then(async () => {
  loadConfig();
  await checkTray();
  tray = new Tray(nativeImage.createFromPath(iconPath()).resize({ width: 64, height: 64 }));
  tray.on("click", toggleFromTray);
  createWindow();
  updateCounters();
  if (process.argv.includes("--settings")) openSettings();
  if (process.argv.includes("--about")) showAbout();
});
