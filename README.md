# Outlook KDE

Outlook web (Microsoft 365) in una finestra dedicata per KDE Plasma e GNOME, con:

- numero di mail non lette di **tutte le cartelle** (non solo Posta in arrivo) nella tray e sulla barra delle applicazioni;
- notifica e lampeggio della finestra anche per le mail che finiscono nelle sottocartelle;
- finestra **Impostazioni** (menu della tray): icona a scelta tra quelle incluse e quelle installate sul PC,
  cartelle da escludere, "solo numero" nella tray, comportamento della X, avvio automatico.

Il login è quello web di Microsoft (con MFA): non serve nessuna registrazione su Azure.

## Installare il pacchetto

```bash
sudo apt install ./outlook-kde_1.4.1_amd64.deb
```

Si avvia dal menu applicazioni ("Outlook KDE") o con `outlook-kde`.
Disinstallare: `sudo apt remove outlook-kde`.

Dati utente (login, configurazione, log): `~/.config/Outlook KDE/`.

## GNOME

Lo stesso pacchetto funziona anche su GNOME (Ubuntu 22.04 e successive), con queste differenze:

| Funzione | KDE Plasma | Ubuntu (GNOME + Ubuntu Dock) | GNOME "puro" |
|---|---|---|---|
| Numero sul pulsante/dock | sì | sì (Ubuntu Dock) | solo con Dash to Dock |
| Icona nella tray con numero | sì | sì (AppIndicator già attivo) | serve l'estensione AppIndicator |
| Lampeggio della finestra | sì | sì | sì |
| Notifiche | sì | sì | sì |

Sulle sessioni Wayland (predefinite su Ubuntu) il lanciatore `/usr/bin/outlook-kde` avvia l'app
tramite XWayland (`--ozone-platform=x11`). In questo modo il dock riconosce la finestra come
"Outlook KDE" e mostra il pallino "in esecuzione" sotto l'icona.

Per la tray su GNOME senza AppIndicator:

```bash
sudo apt install gnome-shell-extension-appindicator
```

poi uscire e rientrare nella sessione e attivarla nell'app "Estensioni". Finché la tray non c'è,
l'opzione "La X nasconde nella tray" viene disattivata (altrimenti la finestra diventerebbe irraggiungibile)
e la finestra Impostazioni mostra un avviso.

## Costruire il pacchetto

Serve Node.js >= 18 (con npm), `dpkg-deb` e `fakeroot`:

```bash
./build-deb.sh
```

Il risultato è in `dist/`. Per provare dal sorgente senza installare: `npm install && npm start`.

## Come funziona

- `main.js`: finestra, tray, badge sulla barra (API Unity LauncherEntry via DBus), notifiche, impostazioni.
- `preload.js`: gira nella pagina di Outlook web, legge le non lette dall'albero cartelle
  (`title="Posta in arrivo - 7036 elementi (3 non letti)"`, anche in inglese) e intercetta le notifiche web.
  Se Microsoft cambia la pagina e il numero sparisce, il punto da correggere è `countFromItem`/`readFolders`.
- `settings.html` + `settings-preload.js`: finestra Impostazioni.

L'icona predefinita viene dal tema Breeze di KDE (LGPL); le altre tre incluse sono disegnate per questo progetto.
