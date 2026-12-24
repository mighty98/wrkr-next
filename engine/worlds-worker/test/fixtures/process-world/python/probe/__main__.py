import os
import sys
import time


def main():
    # A comment that mentions os.getenv("IGNORED") is not a boundary.
    args = sys.argv[1:]
    name = os.environ.get("PW_NAME", "-")
    stdin_text = sys.stdin.read()
    try:
        with open("input.txt") as stream:
            content = stream.read()
    except FileNotFoundError:
        content = "-"
    with open("result.txt", "w") as stream:
        stream.write(name + ":" + content.strip())
    now = int(time.time() * 1000)
    noise = os.urandom(8).hex()
    print("args=" + ",".join(args))
    print("name=" + name)
    print("stdin=" + stdin_text.strip())
    print("file=" + content.strip())
    print("now=" + str(now))
    print("random=" + noise)
    print("probe done", file=sys.stderr)
    sys.exit(3 if args and args[0] == "fail" else 0)


if __name__ == "__main__":
    main()
