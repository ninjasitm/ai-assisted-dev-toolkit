"""Run a command in a real pseudo-terminal and drive it. Usage: python3 -I pty.py <steps.json> <command...>

Steps, in order: {"expect": text, "send": text} waits for text in the new output, then types the answer;
{"expect": text, "write": [path, content], "send": text} changes a file before answering.
Prints the transcript and exits with the command's exit code, or 128 + the signal that ended it."""
import json
import os
import pty
import select
import sys

steps = json.load(open(sys.argv[1]))
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])

seen = b""
done = 0


def fill():
    global seen
    ready, _, _ = select.select([fd], [], [], 60)
    if not ready:
        os.kill(pid, 9)
        sys.stdout.write(seen.decode("utf8", "replace") + "\n[pty: timed out]\n")
        sys.exit(124)
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        return False
    seen += chunk
    return bool(chunk)


open_ = True
for step in steps:
    needle = step["expect"].encode()
    while open_ and needle not in seen[done:]:
        open_ = fill()
    if needle not in seen[done:]:
        sys.stdout.write(seen.decode("utf8", "replace") + "\n[pty: never saw " + step["expect"] + "]\n")
        sys.exit(125)
    done = seen.index(needle, done) + len(needle)
    if "write" in step:
        with open(step["write"][0], "w") as f:
            f.write(step["write"][1])
    os.write(fd, step["send"].encode())
while open_:
    open_ = fill()
status = os.waitpid(pid, 0)[1]
sys.stdout.write(seen.decode("utf8", "replace").replace("\r\n", "\n"))
sys.exit(128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status))
