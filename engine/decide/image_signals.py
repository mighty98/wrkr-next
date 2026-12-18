"""Round 3: image questions from measurable signals plus a small calibrated classifier.

    python engine/decide/image_signals.py features   # CLIP, OCR, text embeddings -> large/image-features.jsonl
    python engine/decide/image_signals.py evaluate   # classifier, ablation, held-out -> results/image-signals.json

Signals, per image item (bench/gold/large/gold.jsonl, both image questions):
  clip      CLIP ViT-B/32 image-text match of the element screenshot against its text
            alternative and against alternatives: the other images' alt texts on the page,
            the file name, its caption, its block's text and generic descriptions
            (GENERIC_PROMPTS). Features: the alternative's rank among candidates, its margin
            over the best other alt, whether another alt fits better, margin of the best
            generic description and of the file name.
  ocr       Tesseract (container wrkr-tesseract): words inside the image and how many of them
            the text alternative (or, for hidden images, the nearby text) contains.
  link      Image links: all-MiniLM-L6-v2 similarity of the alt to the destination page's
            title/h1 (when the snapshot or mirror has it) and to the link's other text.
  usage     Rendered size and aspect, repetition of the same source on the page, inside a link
            or button, alt length, alt duplicating the nearby text (MiniLM similarity).
Classifier: L2 logistic regression per question type on standardized features. Protocol:
leave-one-site-out over the training + validation sites gives out-of-fold scores, on which
Platt scaling and the policy level are fitted and the signal ablation is measured; the final
model is fitted on all of those sites and scored once on the held-out sites and the
benchmark pages.
"""
import json
import math
import os
import re
import subprocess
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
LARGE = os.path.join(REPO, "bench", "gold", "large")
TYPES = ("image-name-descriptive", "image-decorative")
VAL_SITES_FROM = os.path.join(HERE, "results", "large-frozen.json")  # same validation sites as round 2
TARGET_PRECISION = 1.0
# Contrast descriptions for CLIP: what an image is when its text says nothing specific.
GENERIC_PROMPTS = ["an image", "a photo", "a picture", "a bullet point", "a logo", "an icon", "a spacer",
                   "a decorative pattern", "a banner", "a chart"]
WORD = re.compile(r"[^\W_]{2,}", re.UNICODE)


def words(s):
    return [w.lower() for w in WORD.findall(s or "")]


def file_words(src):
    name = os.path.basename((src or "").split("?")[0])
    name = re.sub(r"\.[a-z0-9]{2,5}$", "", name, flags=re.I)
    return " ".join(w for w in re.split(r"[-_.\s]+", name) if w)


def read_jsonl(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(l) for l in f if l.strip()]


# ------------------------------------------------------------------------------------ signals

class Clip:
    def __init__(self):
        import torch
        from transformers import CLIPModel, CLIPProcessor
        self.torch = torch
        self.model = CLIPModel.from_pretrained("openai/clip-vit-base-patch32").eval()
        self.proc = CLIPProcessor.from_pretrained("openai/clip-vit-base-patch32")

    def image(self, path):
        from PIL import Image
        im = Image.open(path).convert("RGB")
        with self.torch.no_grad():
            v = self.model.get_image_features(**self.proc(images=im, return_tensors="pt"))
        v = v.pooler_output if hasattr(v, "pooler_output") else v
        return (v / v.norm(dim=-1, keepdim=True))[0].numpy()

    def texts(self, texts):
        if not texts:
            return np.zeros((0, 512))
        with self.torch.no_grad():
            v = self.model.get_text_features(**self.proc(text=texts, return_tensors="pt", padding=True, truncation=True))
        v = v.pooler_output if hasattr(v, "pooler_output") else v
        return (v / v.norm(dim=-1, keepdim=True)).numpy()


class MiniLM:
    def __init__(self):
        import torch
        from transformers import AutoModel, AutoTokenizer
        self.torch = torch
        self.tok = AutoTokenizer.from_pretrained("sentence-transformers/all-MiniLM-L6-v2")
        self.model = AutoModel.from_pretrained("sentence-transformers/all-MiniLM-L6-v2").eval()

    def embed(self, texts):
        with self.torch.no_grad():
            b = self.tok(texts, return_tensors="pt", padding=True, truncation=True, max_length=256)
            h = self.model(**b).last_hidden_state
            m = b["attention_mask"].unsqueeze(-1).float()
            v = (h * m).sum(1) / m.sum(1).clamp(min=1e-9)
        return (v / v.norm(dim=-1, keepdim=True)).numpy()

    def sim(self, a, b):
        if not a or not b:
            return 0.0
        e = self.embed([a, b])
        return float(e[0] @ e[1])


def ocr_all(rel_paths):
    """Tesseract over images under LARGE (paths relative to it), in the container; {stem: text}."""
    win = subprocess.run(["wsl", "-e", "wslpath", "-a", LARGE.replace("\\", "/")], capture_output=True, text=True).stdout.strip()
    todo = [p for p in rel_paths if not os.path.exists(os.path.join(LARGE, "ocr", os.path.splitext(os.path.basename(p))[0] + ".txt"))]
    for i in range(0, len(todo), 200):  # bound the shell command length
        names = " ".join(p.replace("\\", "/") for p in todo[i:i + 200])
        script = ("mkdir -p /data/ocr; for f in %s; do s=$(basename $f .png); tesseract /data/$f /data/ocr/$s -l eng+fra+nor >/dev/null 2>&1 || : > /data/ocr/$s.txt; done" % names)
        subprocess.run(["wsl", "-e", "docker", "run", "--rm", "-v", "%s:/data" % win, "--entrypoint", "sh", "wrkr-tesseract", "-c", script], check=True)
    out = {}
    for p in rel_paths:
        stem = os.path.splitext(os.path.basename(p))[0]
        t = os.path.join(LARGE, "ocr", stem + ".txt")
        out[stem] = open(t, encoding="utf-8", errors="replace").read() if os.path.exists(t) else ""
    return out


class Signals:
    """Feature computation shared by real and mutated items."""

    def __init__(self):
        self.clip, self.lm = Clip(), MiniLM()
        self.g_vec = self.clip.texts(GENERIC_PROMPTS)

    def features(self, image_path, qtype, alt, file_hint, c, ocr_text):
        clip, lm = self.clip, self.lm
        img = clip.image(image_path)
        alt = (alt or "").strip() if qtype == "image-name-descriptive" else ""
        fname = file_words(c.get("src")) or file_words(file_hint)
        others = c["otherAlts"][:64]  # nearest 64 alts in document order bound CLIP's batch
        near = (c["blockText"] or "").replace(alt, " ") if alt else (c["blockText"] or "")
        cand = {"alt": alt, "file": fname, "caption": c["caption"], "near": near[:300]}
        keys = [k for k, v in cand.items() if v]
        tv = clip.texts([cand[k] for k in keys] + others)
        s = dict(zip(keys, (tv[: len(keys)] @ img).tolist()))
        s_oth = (tv[len(keys):] @ img) if others else np.zeros(0)
        s_gen = self.g_vec @ img
        ow = [w for w in words(ocr_text) if len(w) > 2]
        ref = alt if alt else near
        cover = (sum(w in set(words(ref)) for w in ow) / len(ow)) if ow else 1.0
        area = max(1, c["rendered"][0] * c["rendered"][1])
        dest = c.get("destination") or {}
        dest_text = " ".join(x for x in (dest.get("title"), dest.get("h1")) if x)
        link_other = (c["linkText"] or "").replace(alt, " ").strip() if c["inLink"] else ""
        return {
            # clip
            "clip_alt": s.get("alt", 0.0),
            "clip_rank": (1 + int((s_oth > s.get("alt", -1)).sum())) / (1 + len(s_oth)) if alt else 0.0,
            "clip_margin_other": (s.get("alt", 0.0) - float(s_oth.max())) if (alt and len(s_oth)) else 0.0,
            "clip_other_better": float(bool(alt and len(s_oth) and s_oth.max() > s["alt"])),
            "clip_generic_margin": float(s_gen.max()) - s.get("alt", s.get("near", 0.0)),
            "clip_file_margin": s.get("file", 0.0) - s.get("alt", s.get("near", 0.0)),
            "clip_near": s.get("near", 0.0),
            "clip_chart": float(s_gen[GENERIC_PROMPTS.index("a chart")]), "clip_logo": float(s_gen[GENERIC_PROMPTS.index("a logo")]),
            "clip_icon": float(s_gen[GENERIC_PROMPTS.index("an icon")]), "clip_pattern": float(s_gen[GENERIC_PROMPTS.index("a decorative pattern")]),
            # ocr
            "ocr_words": math.log1p(len(ow)), "ocr_uncovered": (1 - cover) * math.log1p(len(ow)),
            # link
            "in_link": float(c["inLink"]), "dest_known": float(bool(dest_text)),
            "dest_sim": lm.sim(alt or near, dest_text) if dest_text else 0.0,
            "link_other_words": math.log1p(len(words(link_other))),
            "link_other_sim": lm.sim(alt, link_other) if (alt and link_other) else 0.0,
            # usage
            "area_log": math.log(area), "aspect_log": abs(math.log(max(1, c["rendered"][0]) / max(1, c["rendered"][1]))),
            "same_src_log": math.log1p(c["sameSrc"]), "in_control": float(c["inControl"]),
            "alt_words_log": math.log1p(len(words(alt))), "alt_near_sim": lm.sim(alt, near[:500]) if (alt and near) else 0.0,
            "alt_file_sim": lm.sim(alt, fname) if (alt and fname) else 0.0,
        }


def features():
    gold = [g for g in read_jsonl(os.path.join(LARGE, "gold.jsonl")) if g["type"] in TYPES and g.get("image")]
    ctx = {c["id"]: c for c in read_jsonl(os.path.join(LARGE, "image-context.jsonl"))}
    gold = [g for g in gold if g["id"] in ctx]
    sig = Signals()
    t0 = time.perf_counter()
    ocr = ocr_all(sorted({g["image"] for g in gold}))
    ocr_s = (time.perf_counter() - t0) / max(1, len(gold))
    rows, timings = [], []
    for g in gold:
        t1 = time.perf_counter()
        ocr_text = ocr.get(os.path.splitext(os.path.basename(g["image"]))[0], "")
        f = sig.features(os.path.join(LARGE, g["image"]), g["type"], g["fields"].get("name"), g["fields"].get("file"), ctx[g["id"]], ocr_text)
        timings.append(time.perf_counter() - t1)
        rows.append({"id": g["id"], "type": g["type"], "split": g["split"], "site": g["site"], "fails": g["fails"],
                     "ocr_text": ocr_text.strip()[:200], "f": f})
    with open(os.path.join(LARGE, "image-features.jsonl"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(json.dumps(r) for r in rows) + "\n")
    lat = {"items": len(rows), "clip_minilm_ms_median": round(1000 * float(np.median(timings)), 1),
           "ocr_ms_mean": round(1000 * ocr_s, 1)}
    with open(os.path.join(HERE, "results", "image-signals-latency.json"), "w") as fh:
        json.dump(lat, fh, indent=1)
    print(json.dumps(lat))


# -------------------------------------------------------------------------------- classifier

GROUPS = {
    "clip": lambda k: k.startswith("clip_"),
    "ocr": lambda k: k.startswith("ocr_"),
    "link": lambda k: k in ("in_link", "dest_known", "dest_sim", "link_other_words", "link_other_sim"),
    "usage": lambda k: k in ("area_log", "aspect_log", "same_src_log", "in_control", "alt_words_log", "alt_near_sim", "alt_file_sim"),
}
L2 = 1.0  # ridge strength on standardized features (fixed, not tuned)


def fit_lr(X, y):
    mu, sd = X.mean(0), X.std(0) + 1e-9
    Z = np.hstack([(X - mu) / sd, np.ones((len(X), 1))])
    w = np.zeros(Z.shape[1])
    for _ in range(100):  # Newton steps
        p = 1 / (1 + np.exp(-Z @ w))
        g = Z.T @ (p - y) + L2 * np.r_[w[:-1], 0]
        H = Z.T @ (Z * (p * (1 - p))[:, None]) + L2 * np.diag(np.r_[np.ones(len(w) - 1), 0]) + 1e-9 * np.eye(len(w))
        step = np.linalg.solve(H, g)
        w -= step
        if np.abs(step).max() < 1e-8:
            break
    return lambda Xn: 1 / (1 + np.exp(-(np.hstack([(Xn - mu) / sd, np.ones((len(Xn), 1))]) @ w)))


def platt(s, y):
    z = np.log(np.clip(s, 1e-6, 1 - 1e-6) / np.clip(1 - s, 1e-6, 1))
    f = fit_lr(z[:, None], y)
    return lambda sn: f(np.log(np.clip(sn, 1e-6, 1 - 1e-6) / np.clip(1 - sn, 1e-6, 1))[:, None])


def auc(p, y):
    pos, neg = p[y == 1], p[y == 0]
    if not len(pos) or not len(neg):
        return None
    return round(float(np.mean([(a > b) + 0.5 * (a == b) for a in pos for b in neg])), 3)


def wilson_low(k, n, z=1.96):
    if n == 0:
        return None
    p = k / n
    d = 1 + z * z / n
    return round((p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d, 3)


def at(p, y, t):
    pred = p >= t
    tp, fp = int((pred & (y == 1)).sum()), int((pred & (y == 0)).sum())
    fn = int((~pred & (y == 1)).sum())
    return {"threshold": round(float(t), 4), "tp": tp, "fp": fp, "fn": fn,
            "precision": round(tp / (tp + fp), 3) if tp + fp else None, "precision_low95": wilson_low(tp, tp + fp),
            "recall": round(tp / (tp + fn), 3) if tp + fn else None}


def choose_level(p, y):
    best = None
    for t in sorted(set(p.tolist()), reverse=True):
        pred = p >= t
        if pred.sum() and (pred & (y == 1)).sum() / pred.sum() >= TARGET_PRECISION:
            best = t
        else:
            break
    return best


def ece(p, y, bins=5):
    conf = np.maximum(p, 1 - p)
    correct = ((p >= 0.5) == (y == 1)).astype(float)
    e, edges = 0.0, np.linspace(0.5, 1, bins + 1)
    for i, (lo, hi) in enumerate(zip(edges[:-1], edges[1:])):
        sel = (conf >= lo if i == 0 else conf > lo) & (conf <= hi)
        if sel.any():
            e += sel.mean() * abs(conf[sel].mean() - correct[sel].mean())
    return round(float(e), 3)


def evaluate():
    rows = read_jsonl(os.path.join(LARGE, "image-features.jsonl"))
    val_sites = set(json.load(open(VAL_SITES_FROM))["validation_sites"])
    res = {"protocol": __doc__.split("Classifier:")[1].strip(), "by_type": {}}
    # vegaml's zero-shot P(fail) (vega_images.py), when present: one more signal group.
    vega_path = os.path.join(LARGE, "vega-scores.jsonl")
    vega = {r["id"]: r for r in read_jsonl(vega_path) if "p_fail" in r} if os.path.exists(vega_path) else {}
    if vega:
        rows = [r for r in rows if r["id"] in vega]
        for r in rows:
            r["f"]["vega_p_fail"] = vega[r["id"]]["p_fail"]
        GROUPS["vega"] = lambda k: k == "vega_p_fail"
        secs = [v["seconds"] for v in vega.values()]
        res["vega"] = {"scored": len(vega), "seconds_median": round(float(np.median(secs)), 1), "seconds_p90": round(float(np.percentile(secs, 90)), 1)}
    for qt in TYPES:
        R = [r for r in rows if r["type"] == qt]
        keys = sorted(R[0]["f"])
        dev = [r for r in R if r["split"] == "train"]  # training + validation sites
        held = {"large_test_sites": [r for r in R if r["split"] == "test"], "large_bench_pages": [r for r in R if r["split"] == "bench"]}
        X = lambda rs, ks: np.array([[r["f"][k] for k in ks] for r in rs])
        y = lambda rs: np.array([int(r["fails"]) for r in rs])
        sites = sorted({r["site"] for r in dev})

        def oof(ks):
            s = np.zeros(len(dev))
            for site in sites:
                tr = [i for i, r in enumerate(dev) if r["site"] != site]
                te = [i for i, r in enumerate(dev) if r["site"] == site]
                ytr = y([dev[i] for i in tr])
                if ytr.sum() == 0:
                    s[te] = 0.0
                    continue
                s[te] = fit_lr(X([dev[i] for i in tr], ks), ytr)(X([dev[i] for i in te], ks))
            return s

        yd = y(dev)
        out = {"n_dev": len(dev), "fails_dev": int(yd.sum()), "dev_sites": len(sites), "validation_sites_round2": sorted(val_sites)}
        # Each signal alone, no fitting: direction from the training sites, AUC on all held-out items.
        hr_all = held["large_test_sites"] + held["large_bench_pages"]
        yh_all = y(hr_all)
        single = {}
        for k in keys:
            a = auc(X(dev, [k])[:, 0], yd)
            sign = -1 if (a is not None and a < 0.5) else 1
            single[k] = {"dev_auc": a, "direction": sign, "held_out_auc": auc(sign * X(hr_all, [k])[:, 0], yh_all) if hr_all else None}
        out["single_signal"] = single
        out["held_out_all"] = {"n": len(hr_all), "fails": int(yh_all.sum())}
        if vega:  # vegaml alone, as it comes (no fitting): ranking, calibration, decisions at 0.5
            pv = lambda rs: np.array([r["f"]["vega_p_fail"] for r in rs])
            out["vega_alone"] = {name: {"n": len(rs), "fails": int(y(rs).sum()), "auc": auc(pv(rs), y(rs)), "ece": ece(pv(rs), y(rs)),
                                        "at_0.5": at(pv(rs), y(rs), 0.5)}
                                 for name, rs in (("dev", dev), *held.items()) if rs}
        if yd.sum() < 2:
            out["note"] = "fewer than 2 failing items on training sites: no classifier"
            res["by_type"][qt] = out
            continue
        # Ablation on out-of-fold scores: each group alone, and all minus each group.
        abl = {"all": auc(oof(keys), yd)}
        for gname, sel in GROUPS.items():
            only = [k for k in keys if sel(k)]
            rest = [k for k in keys if not sel(k)]
            abl["only_" + gname] = auc(oof(only), yd) if only else None
            abl["without_" + gname] = auc(oof(rest), yd) if rest else None
        out["ablation_oof_auc"] = abl
        s_oof = oof(keys)
        cal = platt(s_oof, yd)
        p_oof = cal(s_oof)
        level = choose_level(p_oof, yd)
        model = fit_lr(X(dev, keys), yd)
        out.update({"level_from_oof": level, "oof": {"auc": auc(p_oof, yd), "at_0.5": at(p_oof, yd, 0.5)}})
        out["held_out"] = {}
        for name, hr in held.items():
            if not hr:
                continue
            p = cal(model(X(hr, keys)))
            yh = y(hr)
            out["held_out"][name] = {"n": len(hr), "fails": int(yh.sum()), "auc": auc(p, yh), "at_0.5": at(p, yh, 0.5),
                                     "at_level": at(p, yh, level) if level is not None else None,
                                     "top": sorted([{"id": r["id"], "fails": r["fails"], "p": round(float(q), 3), "ocr": r["ocr_text"][:60]} for r, q in zip(hr, p)], key=lambda d: -d["p"])[:8]}
        res["by_type"][qt] = out
    with open(os.path.join(HERE, "results", "image-signals.json"), "w", encoding="utf-8") as fh:
        json.dump(res, fh, indent=1)
    print(json.dumps({k: {kk: vv for kk, vv in v.items() if kk not in ("held_out",)} | {"held_out": {h: {x: y_ for x, y_ in d.items() if x != "top"} for h, d in v.get("held_out", {}).items()}} for k, v in res["by_type"].items()}, indent=1))


def evaluate_mutations():
    """Round 4 (bench/gold/MUTATIONS.md): models trained on (A) real training items, (B) real +
    training-split mutations; scored on held-out mutated items per kind and, separately, on the
    real held-out items. Only the real held-out items can earn a fail."""
    real = read_jsonl(os.path.join(LARGE, "image-features.jsonl"))
    mut = read_jsonl(os.path.join(LARGE, "mutation-features.jsonl"))
    res = {"note": evaluate_mutations.__doc__.strip(), "counts": {}, "by_type": {}}
    for qt in TYPES:
        R = [r for r in real if r["type"] == qt]
        M = [m for m in mut if m["type"] == qt]
        keys = sorted(R[0]["f"])
        X = lambda rs, ks: np.array([[r["f"][k] for k in ks] for r in rs])
        y = lambda rs: np.array([int(r["fails"]) for r in rs])
        held_real = [r for r in R if r["split"] != "train"]
        held_mut = [m for m in M if m["split"] != "train"]
        res["counts"][qt] = {"real_train": [len([r for r in R if r["split"] == "train"]), int(sum(r["fails"] for r in R if r["split"] == "train"))],
                             "mut_train": [len([m for m in M if m["split"] == "train"]), int(sum(m["fails"] for m in M if m["split"] == "train"))],
                             "real_held": [len(held_real), int(y(held_real).sum())], "mut_held": [len(held_mut), int(y(held_mut).sum())]}

        def train_eval(train, ks):
            sites = sorted({r["site"] for r in train})
            yt = y(train)
            if yt.sum() < 2:
                return None
            s = np.zeros(len(train))
            for site in sites:
                tr = [i for i, r in enumerate(train) if r["site"] != site]
                te = [i for i, r in enumerate(train) if r["site"] == site]
                ytr = y([train[i] for i in tr])
                s[te] = fit_lr(X([train[i] for i in tr], ks), ytr)(X([train[i] for i in te], ks)) if 0 < ytr.sum() < len(ytr) else ytr.mean()
            cal = platt(s, yt)
            level = choose_level(cal(s), yt)
            model = fit_lr(X(train, ks), yt)
            score = lambda rs: cal(model(X(rs, ks))) if rs else np.zeros(0)
            out = {"train": {"n": len(train), "fails": int(yt.sum()), "oof_auc": auc(cal(s), yt)}, "level_from_oof": level}
            pr, yr = score(held_real), y(held_real)
            out["real_held_out"] = {"n": len(held_real), "fails": int(yr.sum()), "auc": auc(pr, yr), "at_0.5": at(pr, yr, 0.5),
                                    "at_level": at(pr, yr, level) if level is not None else None}
            # Mutated held-out failures of each kind, ranked against the passing items they would be
            # mixed with: real held-out passes (kinds 1-5), the paired rendered passes (kind 6).
            pos_real = [r for r in held_real if not r["fails"]]
            kinds = {}
            for kind in sorted({m["kind"] for m in held_mut if m["fails"]}):
                fails = [m for m in held_mut if m["kind"] == kind]
                neg = [m for m in held_mut if m["kind"] == "6p"] if kind == "6f" else pos_real
                pf, pn = score(fails), score(neg)
                yy = np.r_[np.ones(len(pf)), np.zeros(len(pn))]
                kinds[kind] = {"fails": len(fails), "against_passes": len(neg), "auc": auc(np.r_[pf, pn], yy),
                               "recall_at_0.5": round(float((pf >= 0.5).mean()), 3) if len(pf) else None,
                               "recall_at_level": round(float((pf >= level).mean()), 3) if (len(pf) and level is not None) else None}
            out["mutated_held_out"] = kinds
            return out

        dev_real = [r for r in R if r["split"] == "train"]
        dev_mut = [m for m in M if m["split"] == "train"]
        t = {"A_real_only": train_eval(dev_real, keys), "B_real_plus_mutations": train_eval(dev_real + dev_mut, keys)}
        # Signal groups in model B: each alone.
        t["B_only"] = {g: (lambda o: o and {"oof_auc": o["train"]["oof_auc"], "real_held_auc": o["real_held_out"]["auc"],
                                             "mutated_auc": {k: v["auc"] for k, v in o["mutated_held_out"].items()}})(train_eval(dev_real + dev_mut, [k for k in keys if sel(k)]))
                       for g, sel in GROUPS.items() if g != "vega" and any(sel(k) for k in keys)}
        res["by_type"][qt] = t
    with open(os.path.join(HERE, "results", "image-mutations.json"), "w", encoding="utf-8") as fh:
        json.dump(res, fh, indent=1)
    print(json.dumps(res, indent=1)[:6000])


if __name__ == "__main__":
    {"features": features, "evaluate": evaluate, "mutations": evaluate_mutations}[sys.argv[1]]()
