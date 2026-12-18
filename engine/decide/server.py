"""Decision server: loads the fine-tuned model once and answers JSON lines.

stdin : {"id": .., "type": "<question type>", "text": "<rendered input>",
         "instructions": .., "criteria": {"false": .., "true": ..}}
stdout: {"id": .., "p_yes": <calibrated P(meets requirement)>} or {"id": .., "error": ..}
First line written is {"ready": true, "temperature": T, "level": L} once loaded.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import laya_io as L  # noqa: E402


def main():
    with open(os.path.join(L.MODEL_DIR, "wrkr_calibration.json"), encoding="utf-8") as f:
        calib = json.load(f)
    # A zero-shot calibration uses the published base checkpoint, not weights in MODEL_DIR.
    model, tok, cfg = L.load(calib["base"] if calib.get("zero_shot") else L.MODEL_DIR)
    temp = calib["temperature"]
    print(json.dumps({"ready": True, "temperature": temp, "level": calib.get("level")}), flush=True)
    for line in sys.stdin:
        if not line.strip():
            continue
        req = json.loads(line)
        try:
            questions = {req["type"]: {"instructions": req["instructions"], "criteria": req["criteria"]}}
            z = L.logits_for(model, tok, cfg, questions, [{"type": req["type"], "text": req["text"]}], batch_size=1)
            out = {"id": req.get("id"), "p_yes": float(L.p_yes(z, temp)[0])}
        except Exception as e:  # one bad request must not stop the server
            out = {"id": req.get("id"), "error": "%s: %s" % (type(e).__name__, e)}
        print(json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
