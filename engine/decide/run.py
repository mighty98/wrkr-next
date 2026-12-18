"""Train, calibrate and evaluate the decision model on the gold set.

    python engine/decide/run.py all        # zero-shot, fine-tune, calibrate, evaluate
    python engine/decide/run.py zeroshot   # base checkpoint only
    python engine/decide/run.py train      # fine-tune, calibrate, evaluate (no zero-shot)
    python engine/decide/run.py latency    # per-question latency of the saved model

Protocol (nothing here looks at the held-out split until the final evaluation):
  1. bench/gold/gold.jsonl split=train is divided by page into fit / validation
     (a fixed hash order per question type and label, VAL_SHARE of the pages).
  2. Laya is fine-tuned on fit only.
  3. On validation: one temperature (NLL) and the "fail" level of the policy.
  4. Held-out test and the external (fail-only) set are scored once, with that
     model, temperature and level. Results -> engine/decide/results/.
"""
import hashlib
import json
import math
import os
import sys
import time

import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import laya_io as L  # noqa: E402
from laya.common import ece_score  # noqa: E402
from laya.train import TrainConfig, save_checkpoint, train_model  # noqa: E402

REPO = os.path.abspath(os.path.join(L.HERE, "..", ".."))
GOLD = os.path.join(REPO, "bench", "gold", "gold.jsonl")
RESULTS = os.path.join(L.HERE, "results")
VAL_SHARE = 0.25
# Precision the policy must keep for "fail": the deterministic checks' measured
# precision on the ACT suite (0 false alarms on passed/inapplicable cases, bench/SCOREBOARD.md).
TARGET_PRECISION = 1.0
# Training settings: Laya's published defaults (laya.train.TrainConfig) except the
# objective (soft cross-entropy; Laya #741 measured no gain from the RL term), and
# epochs/batch sized for a training set of a few dozen items on CPU.
TRAIN = dict(loss="soft-ce", epochs=8, micro_batch=4, grad_accum=2, log_every=0, seed=0)
ECE_BINS = 5  # few items per type: coarse bins, stated in RESULTS.md


def h(s):
    return hashlib.sha1(s.encode()).hexdigest()


def split_validation(train):
    pages = {}
    for r in train:
        pages.setdefault((r["type"], r["fails"]), [])
        if r["pageHash"] not in pages[(r["type"], r["fails"])]:
            pages[(r["type"], r["fails"])].append(r["pageHash"])
    val = set()
    taken = set()
    for k in sorted(pages, key=str):
        order = sorted(pages[k], key=lambda p: h(str(k) + p))
        want = max(1, round(len(order) * VAL_SHARE)) if len(order) > 1 else 0
        n = sum(1 for p in order if p in val)
        for p in order:
            if p in taken:
                continue
            taken.add(p)
            if n < want:
                val.add(p)
                n += 1
    return [r for r in train if r["pageHash"] not in val], [r for r in train if r["pageHash"] in val]


def wilson(k, n, z=1.96):
    if n == 0:
        return [None, None]
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    m = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(c - m, 3), round(c + m, 3)]


def metrics(rows, p_fail, level):
    """Accuracy at 0.5, precision/recall for 'fails' at 0.5 and at the policy level, ECE, Brier."""
    y = np.array([r["fails"] for r in rows], dtype=bool)
    p = np.asarray(p_fail)
    out = {"n": int(len(y)), "fails": int(y.sum())}
    for name, t in (("at_0.5", 0.5), ("at_level", level)):
        if t is None:
            continue
        pred = p >= t
        tp, fp, fn = int((pred & y).sum()), int((pred & ~y).sum()), int((~pred & y).sum())
        out[name] = {
            "threshold": round(float(t), 4), "accuracy": round(float((pred == y).mean()), 3) if len(y) else None,
            "tp": tp, "fp": fp, "fn": fn,
            "precision": round(tp / (tp + fp), 3) if tp + fp else None, "precision_ci95": wilson(tp, tp + fp),
            "recall": round(tp / (tp + fn), 3) if tp + fn else None, "recall_ci95": wilson(tp, tp + fn),
        }
    if len(y):
        conf = np.maximum(p, 1 - p)
        correct = (p >= 0.5) == y
        out["ece"] = round(ece_score(conf, correct.astype(float), bins=ECE_BINS), 3)
        out["brier"] = round(float(np.mean((p - y) ** 2)), 3)
        pos, neg = p[y], p[~y]
        if len(pos) and len(neg):
            out["auc"] = round(float(np.mean([(a > b) + 0.5 * (a == b) for a in pos for b in neg])), 3)
    return out


def report(rows, p_fail, level):
    by_type = {}
    for t in sorted({r["type"] for r in rows}):
        idx = [i for i, r in enumerate(rows) if r["type"] == t]
        by_type[t] = metrics([rows[i] for i in idx], [p_fail[i] for i in idx], level)
    return {"all": metrics(rows, p_fail, level), "by_type": by_type}


def choose_level(rows, p_fail):
    """Lowest level whose 'fail' calls on validation keep TARGET_PRECISION; None if none does."""
    y = np.array([r["fails"] for r in rows], dtype=bool)
    p = np.asarray(p_fail)
    best = None
    for t in sorted(set(p.tolist()), reverse=True):
        pred = p >= t
        if pred.sum() and (pred & y).sum() / pred.sum() >= TARGET_PRECISION:
            best = t
        else:
            break
    return best


def predictions(rows, p_fail):
    return [{"id": r["id"], "type": r["type"], "split": r["split"], "fails": r["fails"], "p_fail": round(float(p), 4)} for r, p in zip(rows, p_fail)]


def save(name, obj):
    os.makedirs(RESULTS, exist_ok=True)
    with open(os.path.join(RESULTS, name), "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=1)


def main(cmd):
    questions = L.load_questions()
    gold = L.read_jsonl(GOLD)
    train = [r for r in gold if r["split"] == "train"]
    test = [r for r in gold if r["split"] == "test"]
    ext = [r for r in gold if r["split"] == "external"]
    fit, val = split_validation(train)
    L.log("fit %d, validation %d, test %d, external %d" % (len(fit), len(val), len(test), len(ext)))

    if cmd in ("zeroshot", "all"):
        # Zero-shot trains on nothing, so besides the validation-only protocol
        # (comparable with the fine-tuned model) it can be calibrated on the
        # whole train split (fit + validation): more items for T and the level.
        model, tok, cfg = L.load()
        t0 = time.perf_counter()
        z_fit, z_val, z_test, z_ext = (L.logits_for(model, tok, cfg, questions, rs) for rs in (fit, val, test, ext))
        L.log("zero-shot scored in %.1fs" % (time.perf_counter() - t0))
        temp = L.fit_temperature(z_val, [not r["fails"] for r in val])
        level = choose_level(val, 1 - L.p_yes(z_val, temp))
        z_train, train_rows = np.vstack([z_fit, z_val]), fit + val
        temp_tr = L.fit_temperature(z_train, [not r["fails"] for r in train_rows])
        level_tr = choose_level(train_rows, 1 - L.p_yes(z_train, temp_tr))
        calib_tr = {"base": L.BASE, "zero_shot": True, "temperature": temp_tr, "level": level_tr, "target_precision": TARGET_PRECISION,
                    "calibration_set": {"n": len(train_rows), "fails": sum(r["fails"] for r in train_rows)}}
        save("zeroshot.json", {
            "model": L.BASE, "temperature_fitted_on_validation": temp, "level_from_validation": level,
            "validation_calibrated": report(val, 1 - L.p_yes(z_val, temp), level),
            "test_raw": report(test, 1 - L.p_yes(z_test, 1.0), None),
            "test_calibrated": report(test, 1 - L.p_yes(z_test, temp), level),
            "external_calibrated": report(ext, 1 - L.p_yes(z_ext, temp), level),
            "calibrated_on_train": {**calib_tr,
                                    "train": report(train_rows, 1 - L.p_yes(z_train, temp_tr), level_tr),
                                    "test": report(test, 1 - L.p_yes(z_test, temp_tr), level_tr),
                                    "external": report(ext, 1 - L.p_yes(z_ext, temp_tr), level_tr)},
            "predictions": predictions(train_rows + test + ext, 1 - L.p_yes(np.vstack([z_train, z_test, z_ext]), temp_tr)),
        })
        save("calibration_zeroshot.json", calib_tr)
        del model

    if cmd in ("train", "all"):
        model, tok, cfg = L.load()
        items = L.items_for(tok, cfg, questions, fit)
        config = TrainConfig(**TRAIN)
        t0 = time.perf_counter()
        history = train_model(model, tok, items, config, torch.device("cpu"), cfg.get("max_len", 512), cfg.get("head_max_len", 192))
        train_s = time.perf_counter() - t0
        model.eval()
        z_fit, z_val, z_test, z_ext = (L.logits_for(model, tok, cfg, questions, rs) for rs in (fit, val, test, ext))
        temp = L.fit_temperature(z_val, [not r["fails"] for r in val])
        p_val = 1 - L.p_yes(z_val, temp)
        level = choose_level(val, p_val)
        calib = {"base": L.BASE, "temperature": temp, "level": level, "target_precision": TARGET_PRECISION,
                 "validation": {"n": len(val), "fails": sum(r["fails"] for r in val)}, "train": TRAIN}
        save_checkpoint(model, tok, cfg, L.MODEL_DIR)
        with open(os.path.join(L.MODEL_DIR, "wrkr_calibration.json"), "w", encoding="utf-8") as f:
            json.dump(calib, f, indent=1)
        save("calibration.json", calib)
        save("finetuned.json", {
            "train_seconds": round(train_s, 1), "loss_per_epoch": history, **calib,
            "fit_raw": report(fit, 1 - L.p_yes(z_fit, 1.0), None),
            "validation_calibrated": report(val, p_val, level),
            "test_raw": report(test, 1 - L.p_yes(z_test, 1.0), None),
            "test_calibrated": report(test, 1 - L.p_yes(z_test, temp), level),
            "external_calibrated": report(ext, 1 - L.p_yes(z_ext, temp), level),
            "predictions": predictions(val + test + ext, 1 - L.p_yes(np.vstack([z_val, z_test, z_ext]), temp)),
        })

    if cmd in ("latency", "train", "all"):
        model, tok, cfg = L.load(L.MODEL_DIR)
        rows = test + ext
        L.logits_for(model, tok, cfg, questions, rows[:2], batch_size=1)  # warm-up
        times = []
        for r in rows:
            t0 = time.perf_counter()
            L.logits_for(model, tok, cfg, questions, [r], batch_size=1)
            times.append((time.perf_counter() - t0) * 1000)
        save("latency.json", {"questions": len(times), "threads": torch.get_num_threads(), "cpu": os.environ.get("PROCESSOR_IDENTIFIER", ""),
                              "ms_median": round(float(np.median(times)), 1), "ms_p90": round(float(np.percentile(times, 90)), 1), "ms_max": round(float(max(times)), 1)})


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "all")
