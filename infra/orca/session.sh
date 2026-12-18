#!/bin/bash
# Bring up a headless desktop session for Orca, then hand stdin/stdout to the
# agent (JSON lines). Order matters: X server, session bus, AT-SPI bus, then
# Orca, which must be listening before the browser publishes its tree.
set -u
export XDG_RUNTIME_DIR=/tmp/xdg-sr
mkdir -p -m 700 "$XDG_RUNTIME_DIR" /tmp/sr
log=/tmp/sr

export DISPLAY=":${SR_DISPLAY:-99}"
Xvfb "$DISPLAY" -screen 0 1280x1024x24 -nolisten tcp >"$log/xvfb.log" 2>&1 &
for _ in $(seq 100); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.05; done

eval "$(dbus-launch --sh-syntax)"
export DBUS_SESSION_BUS_ADDRESS

# Without a window manager nothing marks a window active, and Orca follows
# window:activate events to find the document.
openbox >"$log/wm.log" 2>&1 &

/usr/libexec/at-spi-bus-launcher --launch-immediately >"$log/atspi.log" 2>&1 &
for _ in $(seq 100); do
  dbus-send --session --print-reply --dest=org.a11y.Bus /org/a11y/bus org.a11y.Bus.GetAddress >/dev/null 2>&1 && break
  sleep 0.05
done
# Tell toolkits an assistive technology is running (what GNOME does when the
# screen reader is switched on).
dbus-send --session --dest=org.a11y.Bus /org/a11y/bus org.freedesktop.DBus.Properties.Set \
  string:org.a11y.Status string:IsEnabled variant:boolean:true
dbus-send --session --dest=org.a11y.Bus /org/a11y/bus org.freedesktop.DBus.Properties.Set \
  string:org.a11y.Status string:ScreenReaderEnabled variant:boolean:true

: >"$log/speech.log"
PYTHONPATH=/sr/pyhook orca --replace --debug-file="$log/orca-debug.log" >"$log/orca.log" 2>&1 &

exec node /sr/agent.mjs
