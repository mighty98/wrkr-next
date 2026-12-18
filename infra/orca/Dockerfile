# Headless Orca: Xvfb + D-Bus session bus + AT-SPI registry + Orca +
# speech-dispatcher (speech captured as text) + Chromium, driven by
# keystrokes through xdotool. Build:
#   docker build -t wrkr-orca infra/orca
# Debian trixie: Orca 48 and a Debian-packaged Chromium (Ubuntu ships
# Chromium only as a snap, which does not run in a container).
FROM node:24-trixie

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      xvfb x11-utils xdotool dbus dbus-x11 at-spi2-core \
      orca speech-dispatcher python3-speechd python3 \
      chromium fonts-dejavu-core fonts-liberation \
      openbox procps psmisc \
 && rm -rf /var/lib/apt/lists/*

# Unprivileged user: Orca, Chromium and the session bus run as `sr`.
RUN useradd -m -s /bin/bash sr
COPY speechd/ /etc/speech-dispatcher/
COPY orca/ /home/sr/.local/share/orca/
COPY capture.py /usr/lib/speech-dispatcher-modules/sd_capture
COPY agent.mjs session.sh /sr/
COPY pyhook/ /sr/pyhook/
RUN chmod +x /sr/session.sh /usr/lib/speech-dispatcher-modules/sd_capture && chown -R sr:sr /home/sr

USER sr
ENV HOME=/home/sr DISPLAY=:99 NO_AT_BRIDGE=0 GTK_MODULES=gail:atk-bridge
ENTRYPOINT ["/sr/session.sh"]
