#!/usr/bin/env bash
# Costruisce dist/outlook-kde_<versione>_amd64.deb
# Requisiti: Node.js >= 18 (npm), dpkg-deb, fakeroot. Nessun sudo richiesto.
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$PWD"
NAME=outlook-kde
VERSION=$(node -p "require('./package.json').version")
ARCH=amd64
STAGE="$ROOT/build/${NAME}_${VERSION}_${ARCH}"
APPDIR="$STAGE/opt/$NAME"

command -v node >/dev/null || { echo "Serve Node.js >= 18 nel PATH" >&2; exit 1; }
[ -d node_modules/electron/dist ] || npm install
# alcune versioni di npm non scaricano il binario di Electron durante l'install
[ -d node_modules/electron/dist ] || node node_modules/electron/install.js

echo "==> Preparo $STAGE"
rm -rf "$ROOT/build"
mkdir -p "$APPDIR" "$STAGE/DEBIAN" "$STAGE/usr/bin" "$STAGE/usr/share/applications" \
  "$STAGE/usr/share/icons/hicolor/256x256/apps" "$STAGE/usr/share/doc/$NAME"

# runtime di Electron, con l'eseguibile rinominato
cp -a node_modules/electron/dist/. "$APPDIR/"
mv "$APPDIR/electron" "$APPDIR/$NAME"
rm -f "$APPDIR/resources/default_app.asar"

# codice dell'app + sole dipendenze di produzione
APP="$APPDIR/resources/app"
mkdir -p "$APP"
cp -a package.json package-lock.json main.js preload.js settings.html settings-preload.js strip.html strip-preload.js icons "$APP/"
(cd "$APP" && npm ci --omit=dev --no-audit --no-fund --loglevel=error && rm -f package-lock.json)

# lanciatore: su GNOME Wayland forza XWayland, così la finestra ha WM_CLASS=outlook-kde e il
# dock la associa al .desktop (pallino "in esecuzione" e contatore sull'icona giusta)
cat > "$STAGE/usr/bin/$NAME" <<LAUNCHER
#!/bin/sh
if [ -n "\$WAYLAND_DISPLAY" ] || [ "\$XDG_SESSION_TYPE" = wayland ]; then
  exec /opt/$NAME/$NAME --ozone-platform=x11 "\$@"
fi
exec /opt/$NAME/$NAME "\$@"
LAUNCHER
chmod 0755 "$STAGE/usr/bin/$NAME"
cp icons/default.png "$STAGE/usr/share/icons/hicolor/256x256/apps/$NAME.png"
cp README.md "$STAGE/usr/share/doc/$NAME/" 2>/dev/null || true

cat > "$STAGE/usr/share/applications/$NAME.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Outlook KDE
Comment=Outlook web con contatore non lette e notifiche
Exec=/usr/bin/$NAME %U
Icon=$NAME
Categories=Network;Email;
StartupWMClass=$NAME
StartupNotify=true
Actions=settings;about;

[Desktop Action settings]
Name=Impostazioni
Exec=/usr/bin/$NAME --settings

[Desktop Action about]
Name=Informazioni
Exec=/usr/bin/$NAME --about
EOF

SIZE=$(du -sk "$STAGE" | cut -f1)
cat > "$STAGE/DEBIAN/control" <<EOF
Package: $NAME
Version: $VERSION
Architecture: $ARCH
Maintainer: Outlook KDE <noreply@localhost>
Installed-Size: $SIZE
Depends: libgtk-3-0, libnss3, libnotify4, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0, libgbm1, libasound2 | libasound2t64
Suggests: gnome-shell-extension-appindicator
Section: mail
Priority: optional
Description: Outlook web per KDE e GNOME con contatore non lette e notifiche
 Apre Outlook web (Microsoft 365) in una finestra dedicata, mostra il numero
 di mail non lette di tutte le cartelle nella tray e sulla barra delle
 applicazioni (KDE Plasma) o sul dock (Ubuntu Dock / Dash to Dock), fa
 lampeggiare la finestra e notifica le nuove mail anche nelle sottocartelle.
 Su GNOME l'icona nella tray richiede l'estensione AppIndicator.
EOF

cat > "$STAGE/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
# sandbox di Chromium: deve essere setuid root
chown root:root /opt/outlook-kde/chrome-sandbox
chmod 4755 /opt/outlook-kde/chrome-sandbox
command -v update-desktop-database >/dev/null && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
exit 0
EOF

cat > "$STAGE/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
command -v update-desktop-database >/dev/null && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
exit 0
EOF
chmod 0755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/postrm"

mkdir -p "$ROOT/dist"
OUT="$ROOT/dist/${NAME}_${VERSION}_${ARCH}.deb"
echo "==> Creo $OUT"
fakeroot dpkg-deb --build -Zxz "$STAGE" "$OUT" >/dev/null
rm -rf "$ROOT/build"
ls -lh "$OUT"
