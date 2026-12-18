"""Shared Laya plumbing for training, evaluation and the server.

One scoring path everywhere: a question is turned into a Laya item with the
package's own encoder (laya.train.to_internal / make_item), the model returns
raw logits for the two noul slots [false, true], and the probability of "yes"
is softmax(logits / T)[1] with T fitted by us (temperature scaling). Eval and
production therefore compute the same number for the same input.
"""
import json
import os
import subprocess
import sys

import numpy as np
import torch

from laya.train import (
    calibration_records,
    encode_state,
    load_checkpoint,
    make_item,
    to_internal,
    target_from_expected,
)

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.environ.get("WRKR_LAYA_BASE", "convaiinnovations/laya")
MODEL_DIR = os.environ.get("WRKR_LAYA_MODEL", os.path.join(HERE, "model"))

def load_questions():
    """Question definitions from questions.js (single source of truth)."""
    script = "import('%s').then(m => console.log(JSON.stringify(m.QUESTIONS)))" % (
        "file:///" + os.path.join(HERE, "questions.js").replace("\\", "/"))
    out = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)

def laya_question(qdef):
    return {"type": "noul", "instructions": qdef["instructions"], "criteria": qdef["criteria"]}

def load(model_dir=None):
    model, tok, cfg = load_checkpoint(model_dir or BASE)
    model.eval()
    return model, tok, cfg

def items_for(tok, cfg, questions, rows):
    """rows: [{type, text, fails?}] -> laya items (same order). The target is a placeholder when unlabelled."""
    max_len, head_max_len = cfg.get("max_len", 512), cfg.get("head_max_len", 192)
    out = []
    for r in rows:
        q = to_internal(r["type"], laya_question(questions[r["type"]]))
        target = target_from_expected(q, not r.get("fails", False))
        item, reason = make_item(tok, q, target, encode_state(tok, r["text"], max_len), head_max_len, max_len)
        if item is None:
            raise ValueError("cannot encode %s: %s" % (r["type"], reason))
        out.append(item)
    return out

def logits_for(model, tok, cfg, questions, rows, batch_size=8):
    """Raw [false, true] logits per row."""
    items = items_for(tok, cfg, questions, rows)
    # Batch items of similar length together (less padding); results go back in input order.
    order = sorted(range(len(items)), key=lambda i: len(items[i]["state_ids"]))
    recs = calibration_records(model, tok, [items[i] for i in order], torch.device("cpu"),
                               cfg.get("max_len", 512), cfg.get("head_max_len", 192), batch_size=batch_size)
    out = np.zeros((len(items), 2))
    for i, r in zip(order, recs):
        out[i] = np.asarray(r[1], dtype=np.float64)[:2]
    return out

def p_yes(logits, temperature=1.0):
    z = logits / temperature
    z = z - z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e[:, 1] / e.sum(axis=1)

def fit_temperature(logits, yes):
    """Temperature minimising negative log-likelihood (grid in log space, then refined)."""
    yes = np.asarray(yes, dtype=bool)

    def nll(t):
        p = np.clip(p_yes(logits, t), 1e-12, 1 - 1e-12)
        return -np.mean(np.where(yes, np.log(p), np.log(1 - p)))

    grid = np.exp(np.linspace(np.log(0.05), np.log(50), 400))
    best = grid[int(np.argmin([nll(t) for t in grid]))]
    fine = np.linspace(best * 0.9, best * 1.1, 200)
    return float(fine[int(np.argmin([nll(t) for t in fine]))])

def read_jsonl(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]

def log(*a):
    print(*a, file=sys.stderr, flush=True)
