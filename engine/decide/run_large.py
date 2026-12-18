"""Train, calibrate and evaluate Laya on the large gold set (bench/gold/LABELING.md).

    python engine/decide/run_large.py <config> [--limit-train N]
        config: frozen  (encoder frozen, head trained, 3 epochs)
                full    (whole model, 1 epoch)
    python engine/decide/run_large.py zeroshot

Data (only items both labellers agreed on):
  train      = large set, split=train (non-held-out sites), plus ACT train
  validation = a fifth of the training *sites* (fixed hash order) + the ACT validation pages
               -> temperature, policy level, and the choice between configs (by validation AUC)
  held-out   = large set split=test (held-out sites), large set split=bench (GOV.UK + W3C BAD
               pages), ACT test; each reported separately, scored once.
Results -> engine/decide/results/large-<config>.json; model -> engine/decide/model-<config>/.
"""
import hashlib
import json
import os
import sys
import time

import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import laya_io as L  # noqa: E402
from run import GOLD, choose_level, predictions, report, save, split_validation, TARGET_PRECISION  # noqa: E402
from laya.train import TrainConfig, save_checkpoint, train_model  # noqa: E402

LARGE = os.path.join(L.HERE, "..", "..", "bench", "gold", "large", "gold.jsonl")
VAL_SITE_SHARE = 0.2
CONFIGS = {
    # Changed before any result, for compute: micro-batches of 8 padded every item to the longest
    # (about 15 h on the shared CPU); one item per micro-batch with 16-step accumulation keeps the
    # effective batch and pads nothing; 2 epochs instead of 3.
    "frozen": dict(loss="soft-ce", epochs=2, micro_batch=1, grad_accum=16, log_every=200, seed=0, freeze_encoder=True),
    "full": dict(loss="soft-ce", epochs=1, micro_batch=4, grad_accum=4, log_every=50, seed=0),
}


def h(s):
    return hashlib.sha1(s.encode()).hexdigest()


def data():
    large = L.read_jsonl(LARGE)
    act = L.read_jsonl(GOLD)
    act_fit, act_val = split_validation([r for r in act if r["split"] == "train"])
    sites = sorted({r["site"] for r in large if r["split"] == "train"}, key=lambda s: h("val:" + s))
    val_sites = set(sites[:max(1, round(len(sites) * VAL_SITE_SHARE))])
    train = [r for r in large if r["split"] == "train" and r["site"] not in val_sites] + act_fit
    val = [r for r in large if r["split"] == "train" and r["site"] in val_sites] + act_val
    held = {
        "large_test_sites": [r for r in large if r["split"] == "test"],
        "large_bench_pages": [r for r in large if r["split"] == "bench"],
        "act_test": [r for r in act if r["split"] == "test"],
        "act_external": [r for r in act if r["split"] == "external"],
    }
    return train, val, held, sorted(val_sites)


def evaluate(model, tok, cfg, questions, train, val, held, extra):
    z_val = L.logits_for(model, tok, cfg, questions, val)
    temp = L.fit_temperature(z_val, [not r["fails"] for r in val])
    p_val = 1 - L.p_yes(z_val, temp)
    level = choose_level(val, p_val)
    out = {**extra, "temperature": temp, "level": level, "target_precision": TARGET_PRECISION,
           "train": {"n": len(train), "fails": sum(r["fails"] for r in train)},
           "validation": report(val, p_val, level), "held_out": {}, "predictions": predictions(val, p_val)}
    for name, rows in held.items():
        z = L.logits_for(model, tok, cfg, questions, rows)
        p = 1 - L.p_yes(z, temp)
        out["held_out"][name] = report(rows, p, level)
        out["predictions"] += predictions(rows, p)
    return out, temp, level


def main():
    args = sys.argv[1:]
    name = args[0]
    questions = L.load_questions()
    train, val, held, val_sites = data()
    if "--limit-train" in args:
        train = sorted(train, key=lambda r: h(r["id"]))[:int(args[args.index("--limit-train") + 1])]
    L.log("train %d (%d fails), validation %d (%d fails), validation sites %s; held-out %s" % (
        len(train), sum(r["fails"] for r in train), len(val), sum(r["fails"] for r in val), val_sites,
        {k: (len(v), sum(r["fails"] for r in v)) for k, v in held.items()}))
    model, tok, cfg = L.load()
    extra = {"config": name, "validation_sites": val_sites}
    if name != "zeroshot":
        conf = CONFIGS[name]
        items = L.items_for(tok, cfg, questions, train)
        t0 = time.perf_counter()
        history = train_model(model, tok, items, TrainConfig(**conf), torch.device("cpu"), cfg.get("max_len", 512), cfg.get("head_max_len", 192))
        extra.update(train_config=conf, train_seconds=round(time.perf_counter() - t0, 1), loss_per_epoch=history)
        model.eval()
    res, temp, level = evaluate(model, tok, cfg, questions, train, val, held, extra)
    save("large-%s.json" % name, res)
    if name != "zeroshot":
        out_dir = os.path.join(L.HERE, "model-%s" % name)
        save_checkpoint(model, tok, cfg, out_dir)
        with open(os.path.join(out_dir, "wrkr_calibration.json"), "w", encoding="utf-8") as f:
            json.dump({"base": L.BASE, "temperature": temp, "level": level, "target_precision": TARGET_PRECISION,
                       "config": name, "validation_auc": res["validation"]["all"].get("auc")}, f, indent=1)
    L.log(json.dumps({"validation": res["validation"]["all"], **{k: v["all"] for k, v in res["held_out"].items()}}))


if __name__ == "__main__":
    main()
