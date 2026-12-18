"""Zero-shot image questions with a local open vision-language model (Ollama).

    python engine/decide/vision.py [--model qwen2.5vl:3b] [--split test,bench]

Ollama runs locally (Docker in WSL: `docker run -d -p 127.0.0.1:11434:11434
ollama/ollama` then `ollama pull qwen2.5vl:3b`); nothing leaves the machine.
For each labelled image item of the large gold set (bench/gold/large/gold.jsonl)
in the given splits, the model gets the question's written criteria
(LABELING.md wording), the same text input Laya sees, and the element
screenshot, and answers pass or fail. Results -> engine/decide/results/vision.json.
"""
import base64
import json
import os
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
LARGE = os.path.join(REPO, "bench", "gold", "large")
URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")

CRITERIA = {
    "image-name-descriptive": (
        "WCAG 1.1.1. The image below is exposed to screen readers with the text alternative shown as 'name'. "
        "PASS if the text alternative serves the same purpose or conveys the same information as the image in this context: "
        "for a link or button image it names the function or destination; for an image of text it contains that text; "
        "for a logo it names the organisation; for a photo it says what is relevant about it here. Short can pass. "
        "FAIL if it names something else, is a file name or placeholder, or leaves out information the image conveys "
        "that the surrounding text does not."),
    "image-decorative": (
        "WCAG 1.1.1. The image below is hidden from screen readers. PASS if it is purely decorative: it conveys nothing "
        "the surrounding text does not already say (ornament, spacer, styling, an icon beside text saying the same, "
        "atmosphere photo). FAIL if it conveys information or a function not available in nearby text (chart, image of "
        "text whose content is not repeated, meaningful photo in an article, icon-only control)."),
}


def ask(model, qtype, text, image_path):
    # Ollama's Qwen2.5-VL image processor panics on images under 28 px a side (its patch
    # factor): enlarge those, keeping the aspect ratio. Larger images are sent as captured.
    from io import BytesIO
    from PIL import Image
    im = Image.open(image_path).convert("RGB")
    if min(im.size) < 28:
        k = 28 / min(im.size)
        im = im.resize((max(28, round(im.width * k)), max(28, round(im.height * k))))
    buf = BytesIO()
    im.save(buf, format="PNG")
    img = base64.b64encode(buf.getvalue()).decode()
    prompt = ("%s\n\nFacts about the image and its page:\n%s\n\n"
              'Reply with JSON only: {"answer": "pass"} or {"answer": "fail"}.') % (CRITERIA[qtype], text)
    body = json.dumps({"model": model, "stream": False, "format": "json", "keep_alive": -1, "options": {"temperature": 0, "seed": 0},
                       "messages": [{"role": "user", "content": prompt, "images": [img]}]}).encode()
    req = urllib.request.Request(URL + "/api/chat", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=900) as r:
        out = json.loads(r.read())
    content = out["message"]["content"]
    try:
        ans = json.loads(content).get("answer", "").strip().lower()
    except json.JSONDecodeError:
        ans = content.strip().lower()
    return ans if ans in ("pass", "fail") else "unparsed:" + content[:60]


def main():
    args = sys.argv[1:]
    model = args[args.index("--model") + 1] if "--model" in args else "qwen2.5vl:3b"
    splits = (args[args.index("--split") + 1] if "--split" in args else "test,bench").split(",")
    gold = [json.loads(l) for l in open(os.path.join(LARGE, "gold.jsonl"), encoding="utf-8") if l.strip()]
    rows = [g for g in gold if g["type"] in CRITERIA and g["split"] in splits and g.get("image")]
    out = []
    # --retry-errors: keep answered items from the last run, re-ask only the ones that errored.
    prev_path = os.path.join(HERE, "results", "vision.json")
    if "--retry-errors" in args and os.path.exists(prev_path):
        prev = {r["id"]: r for r in json.load(open(prev_path, encoding="utf-8"))["items"]}
        out = [prev[g["id"]] for g in rows if g["id"] in prev and prev[g["id"]]["answer"] in ("pass", "fail")]
        done = {r["id"] for r in out}
        rows = [g for g in rows if g["id"] not in done]
    for i, g in enumerate(rows):
        t0 = time.perf_counter()
        try:
            ans = ask(model, g["type"], g["text"], os.path.join(LARGE, g["image"]))
        except Exception as e:  # keep going; record the error
            ans = "error:%s" % e
        out.append({"id": g["id"], "type": g["type"], "split": g["split"], "fails": g["fails"], "answer": ans,
                    "seconds": round(time.perf_counter() - t0, 1)})
        print("%d/%d %s %s fails=%s -> %s (%.0fs)" % (i + 1, len(rows), g["id"], g["type"], g["fails"], ans, out[-1]["seconds"]), flush=True)

    def score(rs):
        rs = [r for r in rs if r["answer"] in ("pass", "fail")]
        tp = sum(r["answer"] == "fail" and r["fails"] for r in rs)
        fp = sum(r["answer"] == "fail" and not r["fails"] for r in rs)
        fn = sum(r["answer"] == "pass" and r["fails"] for r in rs)
        return {"n": len(rs), "fails": sum(r["fails"] for r in rs), "tp": tp, "fp": fp, "fn": fn,
                "accuracy": round(sum((r["answer"] == "fail") == r["fails"] for r in rs) / len(rs), 3) if rs else None,
                "precision": round(tp / (tp + fp), 3) if tp + fp else None, "recall": round(tp / (tp + fn), 3) if tp + fn else None}

    res = {"model": model, "splits": splits, "unanswered": sum(r["answer"] not in ("pass", "fail") for r in out),
           "all": score(out), "by_type": {t: score([r for r in out if r["type"] == t]) for t in CRITERIA},
           "by_split": {s: score([r for r in out if r["split"] == s]) for s in splits},
           "seconds_median": sorted(r["seconds"] for r in out)[len(out) // 2] if out else None, "items": out}
    os.makedirs(os.path.join(HERE, "results"), exist_ok=True)
    with open(os.path.join(HERE, "results", "vision.json"), "w", encoding="utf-8") as f:
        json.dump(res, f, indent=1)
    print(json.dumps({k: v for k, v in res.items() if k != "items"}, indent=1))


if __name__ == "__main__":
    main()
