#!/usr/bin/env python3
"""speech-dispatcher output module `sd_capture`: records speech as text.

Implements speech-dispatcher's output-module protocol (stdin/stdout, the
replies libspeechd_module sends) without synthesising audio and without a
shell: every SPEAK/CHAR/KEY/SOUND_ICON message is appended to
/tmp/sr/speech.log as `epoch-seconds<TAB>text`, then reported spoken at once
(BEGIN, each SSML index mark, END), so Orca's say-all advances immediately.
"""
import html
import re
import sys
import time

LOG = "/tmp/sr/speech.log"
MARK = re.compile(r'<mark\s+name="([^"]*)"\s*/>')
TAG = re.compile(r"<[^>]+>")


def reply(*lines):
    sys.stdout.write("\n".join(lines) + "\n")
    sys.stdout.flush()


def read_block():
    """Lines up to a lone '.', with the protocol's dot-stuffing undone."""
    lines = []
    for line in sys.stdin:
        line = line.rstrip("\n")
        if line == ".":
            break
        lines.append(line[1:] if line.startswith("..") else line)
    return lines


def record(kind, text):
    text = " ".join(html.unescape(TAG.sub(" ", text)).split())
    if not text:
        return
    if kind != "SPEAK":
        text = f"[{kind.lower()}] {text}"
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(f"{time.time():.3f}\t{text}\n")


def main():
    for line in sys.stdin:
        cmd = line.strip()
        word = cmd.split(" ")[0].upper()
        if word == "INIT":
            reply("299-capture: speech is recorded as text", "299 OK LOADED SUCCESSFULLY")
        elif word == "AUDIO":
            reply("207 OK RECEIVING AUDIO SETTINGS")
            read_block()
            reply("203 OK AUDIO INITIALIZED")
        elif word == "LOGLEVEL":
            reply("207 OK RECEIVING LOGLEVEL SETTINGS")
            read_block()
            reply("203 OK LOGLEVEL SET")
        elif word == "SET":
            reply("203 OK RECEIVING SETTINGS")
            read_block()
            reply("203 OK SETTINGS RECEIVED")
        elif word in ("SPEAK", "CHAR", "KEY", "SOUND_ICON"):
            reply("202 OK RECEIVING MESSAGE")
            data = "\n".join(read_block())
            record(word, data)
            reply("200 OK SPEAKING", "701 BEGIN")
            for name in MARK.findall(data):
                reply(f"700-{name}", "700 INDEX MARK")
            reply("702 END")
        elif word == "LIST":
            reply("200-capture\ten\tnone", "200 OK VOICE LIST SENT")
        elif word == "DEBUG":
            reply("200 OK DEBUGGING ON")
        elif word in ("STOP", "PAUSE"):
            pass  # messages finish immediately; nothing is ever in progress
        elif word == "QUIT":
            reply("210 OK QUIT")
            return
        else:
            reply("300 ERR UNKNOWN COMMAND")


if __name__ == "__main__":
    main()
