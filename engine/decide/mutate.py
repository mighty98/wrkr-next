"""Round 4: image mutations with known labels (bench/gold/MUTATIONS.md), and their signals.

    python engine/decide/mutate.py      # -> large/mutations.jsonl, large/mutations/*.png, large/mutation-features.jsonl

Base items: image-name items both labellers judged pass. Every mutation stays in its base item's
split (training sites / held-out sites / benchmark pages). Features come from image_signals.Signals,
the same code as the real items.
"""
import hashlib
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from image_signals import LARGE, Signals, ocr_all, read_jsonl, words  # noqa: E402

PLACEHOLDERS = ["image", "img", "photo", "picture", "graphic"]  # LABELING.md's own failing examples
FONTS = ["arial.ttf", "times.ttf", "verdana.ttf", "georgia.ttf", "cour.ttf", "calibri.ttf", "comic.ttf", "impact.ttf"]
FONT_DIR = os.path.join(os.environ.get("WINDIR", "C:/Windows"), "Fonts")
# (text, background) at contrast about 12:1, 4.5:1 and 2:1, each also inverted.
COLOURS = [((51, 51, 51), (255, 255, 255)), ((118, 118, 118), (255, 255, 255)), ((170, 170, 170), (255, 255, 255)),
           ((255, 255, 255), (51, 51, 51)), ((255, 255, 255), (118, 118, 118)), ((255, 255, 255), (170, 170, 170))]
SIZES = [18, 24, 32, 40, 48]


def h(s):
    return int(hashlib.sha1(s.encode()).hexdigest(), 16)


def content_words(s):
    return {w for w in words(s) if len(w) > 3}


def unrelated(a, b):
    return not (content_words(a) & content_words(b))


def basename(src):
    return os.path.basename((src or "").split("?")[0].split("#")[0])


def render(text, key, path):
    from PIL import Image, ImageDraw, ImageFont
    font = ImageFont.truetype(os.path.join(FONT_DIR, FONTS[h(key + "f") % len(FONTS)]), SIZES[h(key + "s") % len(SIZES)])
    fg, bg = COLOURS[h(key + "c") % len(COLOURS)]
    ws = text.split()
    lines = [text] if (h(key + "l") % 2 == 0 or len(ws) < 4) else [" ".join(ws[: len(ws) // 2]), " ".join(ws[len(ws) // 2:])]
    probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    boxes = [probe.textbbox((0, 0), ln, font=font) for ln in lines]
    pad = font.size // 2
    w = max(b[2] - b[0] for b in boxes) + 2 * pad
    lh = max(b[3] - b[1] for b in boxes) + font.size // 3
    im = Image.new("RGB", (w, lh * len(lines) + 2 * pad), bg)
    d = ImageDraw.Draw(im)
    centred = h(key + "a") % 2 == 0
    for i, (ln, b) in enumerate(zip(lines, boxes)):
        x = (w - (b[2] - b[0])) // 2 if centred else pad
        d.text((x - b[0], pad + i * lh - b[1]), ln, font=font, fill=fg)
    im.save(path)
    return im.size


def build():
    gold = read_jsonl(os.path.join(LARGE, "gold.jsonl"))
    ctx = {c["id"]: c for c in read_jsonl(os.path.join(LARGE, "image-context.jsonl"))}
    base = [g for g in gold if g["type"] == "image-name-descriptive" and not g["fails"] and g.get("image") and g["id"] in ctx]
    alt = lambda g: (g["fields"].get("name") or "").strip()
    out = []

    def add(kind, b, qtype, new_alt, c, fails, image=None, extra=None):
        out.append({"id": "M%s:%s" % (kind, b["id"] if isinstance(b, dict) else b), "kind": kind, "type": qtype, "fails": fails,
                    "split": extra["split"] if extra else b["split"], "site": extra["site"] if extra else b["site"],
                    "image": image or b["image"], "alt": new_alt, "file_hint": (b["fields"].get("file") if isinstance(b, dict) else ""),
                    "ctx": c, "base": b["id"] if isinstance(b, dict) else None})

    by_page, by_split = {}, {}
    for b in base:
        by_page.setdefault(b["page"], []).append(b)
        by_split.setdefault(b["split"], []).append(b)
    # Text read from the base image (round 3 OCR): a donor alt naming words printed in the image
    # could describe it after all (MUTATIONS.md, deviation 1).
    def ocr_of(g):
        p = os.path.join(LARGE, "ocr", os.path.splitext(os.path.basename(g["image"]))[0] + ".txt")
        return open(p, encoding="utf-8", errors="replace").read() if os.path.exists(p) else ""
    differ = lambda a, b: (a["id"] != b["id"] and ctx[a["id"]]["src"] != ctx[b["id"]]["src"] and unrelated(alt(a), alt(b))
                           and unrelated(ocr_of(a), alt(b)))
    for b in base:
        c = ctx[b["id"]]
        # M1: alt of another image on the same page; the page's other alts follow the swap.
        same = sorted([x for x in by_page[b["page"]] if differ(b, x)], key=lambda x: h(b["id"] + x["id"]))
        if same:
            d = same[0]
            others = [alt(b) if o == alt(d) else o for o in c["otherAlts"]]
            add("1", b, "image-name-descriptive", alt(d), dict(c, otherAlts=others), True)
        # M2: alt of an image on another page of the same split.
        cross = sorted([x for x in by_split[b["split"]] if x["page"] != b["page"] and differ(b, x)], key=lambda x: h(b["id"] + x["id"]))
        if cross:
            add("2", b, "image-name-descriptive", alt(cross[0]), c, True)
        # M3: the file name as served.
        fn = basename(c["src"])
        if fn and fn.lower() != alt(b).lower():
            add("3", b, "image-name-descriptive", fn, c, True)
        # M4: a placeholder word.
        add("4", b, "image-name-descriptive", PLACEHOLDERS[h(b["id"]) % len(PLACEHOLDERS)], c, True)
        # M5: hidden image that is a link's only content (image-decorative question).
        if c["inLink"] and not (c["linkText"] or "").replace(alt(b), " ").strip():
            add("5", b, "image-decorative", "", dict(c, linkText=""), True)

    # M6: rendered images of text, pass/fail pairs with identical image and context.
    os.makedirs(os.path.join(LARGE, "mutations"), exist_ok=True)
    phrases = {}
    for g in gold:
        t = g["fields"].get("heading") if g["type"] == "heading-descriptive" else g["fields"].get("link") if g["type"] == "link-in-context-descriptive" else None
        if t and 2 <= len(t.split()) <= 8 and len(t) <= 60:
            phrases.setdefault(g["split"], {}).setdefault(t, g["site"])
    for split, ph in phrases.items():
        items = sorted(ph.items(), key=lambda kv: h(split + kv[0]))
        for i, (text, site) in enumerate(items):
            key = "%s:%s" % (split, text)
            stem = "r%x" % (h(key) % (1 << 40))
            rel = "mutations/%s.png" % stem
            w_, h_ = render(text, key, os.path.join(LARGE, rel))
            c = {"src": "", "rendered": [w_, h_], "sameSrc": 1, "inLink": False, "linkText": "", "inControl": False,
                 "controlText": "", "caption": "", "blockText": "", "otherAlts": [], "destination": None}
            meta = {"split": split, "site": site}
            add("6p", stem, "image-name-descriptive", text, c, False, rel, meta)
            other = next((t for t, _ in items[i + 1:] + items[:i] if unrelated(t, text)), None)
            wrong = other if (other and h(key + "w") % 2 == 0) else PLACEHOLDERS[h(key) % len(PLACEHOLDERS)]
            add("6f", stem, "image-name-descriptive", wrong, c, True, rel, meta)
    return out


def main():
    items = build()
    with open(os.path.join(LARGE, "mutations.jsonl"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(json.dumps({k: v for k, v in it.items() if k != "ctx"}) for it in items) + "\n")
    ocr = ocr_all(sorted({it["image"] for it in items}))
    sig = Signals()
    rows = []
    for it in items:
        o = ocr.get(os.path.splitext(os.path.basename(it["image"]))[0], "")
        f = sig.features(os.path.join(LARGE, it["image"]), it["type"], it["alt"], it["file_hint"], it["ctx"], o)
        rows.append({"id": it["id"], "kind": it["kind"], "type": it["type"], "split": it["split"], "site": it["site"],
                     "fails": it["fails"], "base": it["base"], "ocr_text": o.strip()[:200], "f": f})
    with open(os.path.join(LARGE, "mutation-features.jsonl"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(json.dumps(r) for r in rows) + "\n")
    from collections import Counter
    print(json.dumps(sorted(Counter((r["kind"], r["split"]) for r in rows).items())))


if __name__ == "__main__":
    main()
