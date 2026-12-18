"""vegaml (Apache-2.0) on the image items, zero-shot, as typed yes/no questions.

    engine/decide/.venv-vega/Scripts/python engine/decide/vega_images.py

Reader: the package default (vega-U 0.8B on Qwen3.5-0.8B, whose frozen vision tower gives the
image path), on CPU. The image is the state; the question carries the text alternative (or, for a
hidden image, the text around it). Output: bench/gold/large/vega-scores.jsonl with P(fail) per
item and its latency; image_signals.py evaluates it alone and as a feature.
"""
import json
import os
import time

import vegaml

HERE = os.path.dirname(os.path.abspath(__file__))
LARGE = os.path.join(HERE, "..", "..", "bench", "gold", "large")


def question(g, ctx):
    if g["type"] == "image-name-descriptive":
        alt = (g["fields"].get("name") or "").strip()
        where = " It is inside a link whose text is \"%s\"." % ctx["linkText"][:120] if ctx.get("inLink") and ctx.get("linkText") else ""
        return {"type": "boolean", "instructions":
                "The text alternative of this image is \"%s\".%s Does the text alternative describe what the image shows, or what it is for here?" % (alt[:200], where)}
    near = (ctx.get("blockText") or "")[:200]
    return {"type": "boolean", "instructions":
            "This image is hidden from screen readers. The text next to it reads: \"%s\". Is the image purely decorative, adding no information that text does not already give?" % near}


def main():
    gold = {g["id"]: g for g in map(json.loads, open(os.path.join(LARGE, "gold.jsonl"), encoding="utf-8"))}
    ctx = [json.loads(l) for l in open(os.path.join(LARGE, "image-context.jsonl"), encoding="utf-8")]
    rows = [(gold[c["id"]], c) for c in ctx if c["id"] in gold and gold[c["id"]].get("image")]
    v = vegaml.load(device="cpu")
    out_path = os.path.join(LARGE, "vega-scores.jsonl")
    done = set()
    if os.path.exists(out_path):
        done = {json.loads(l)["id"] for l in open(out_path, encoding="utf-8")}
    with open(out_path, "a", encoding="utf-8") as fh:
        for i, (g, c) in enumerate(rows):
            if g["id"] in done:
                continue
            t0 = time.perf_counter()
            try:
                r = v.decide_image(os.path.join(LARGE, g["image"]), {"q": question(g, c)})
                p_yes = r["answers"]["q"]["boolean"]
                rec = {"id": g["id"], "p_fail": 1.0 - p_yes, "abstain": r["answers"]["q"].get("abstain"),
                       "seconds": round(time.perf_counter() - t0, 2)}
            except Exception as e:  # record and continue
                rec = {"id": g["id"], "error": "%s: %s" % (type(e).__name__, str(e)[:200]), "seconds": round(time.perf_counter() - t0, 2)}
            fh.write(json.dumps(rec) + "\n")
            fh.flush()
            print("%d/%d %s fails=%s %s" % (i + 1, len(rows), g["id"], g["fails"], rec.get("p_fail", rec.get("error"))), flush=True)


if __name__ == "__main__":
    main()
