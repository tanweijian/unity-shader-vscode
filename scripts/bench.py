import ctypes as ct
import hashlib
import json
import math
import subprocess
import sys
import threading
import time
from ctypes import wintypes as wt
from pathlib import Path

root, lit, complex_lit = (Path(p).resolve() for p in sys.argv[1:4])
rounds = int(sys.argv[4]) if len(sys.argv) > 4 else 20
clock = time.perf_counter


class Counters(ct.Structure):
    _fields_ = [
        ("cb", wt.DWORD),
        ("PageFaultCount", wt.DWORD),
        ("PeakWorkingSetSize", ct.c_size_t),
        ("WorkingSetSize", ct.c_size_t),
        ("QuotaPeakPagedPoolUsage", ct.c_size_t),
        ("QuotaPagedPoolUsage", ct.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ct.c_size_t),
        ("QuotaNonPagedPoolUsage", ct.c_size_t),
        ("PagefileUsage", ct.c_size_t),
        ("PeakPagefileUsage", ct.c_size_t),
        ("PrivateUsage", ct.c_size_t),
    ]


def memory(p):
    mem = Counters()
    if not ct.windll.psapi.GetProcessMemoryInfo(
        wt.HANDLE(p._handle), ct.byref(mem), ct.sizeof(mem)
    ):
        return 0
    return mem.PrivateUsage / 2**20


def point(s, n):
    return {
        "line": s.count("\n", 0, n),
        "character": len(s[:n].rsplit("\n", 1)[-1].encode("utf-16-le")) // 2,
    }


def read(p):
    return p.read_bytes().decode("utf-8-sig")


class Client:
    def __init__(self):
        self.t = clock()
        self.p = subprocess.Popen(
            [str(Path("bin/shaderlab-lsp.exe").resolve())],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        self.call("initialize", {"rootUri": root.as_uri(), "capabilities": {}})
        self.start = (clock() - self.t) * 1000
        self.send("initialized", {})
        self.peak = 0
        self.finished = threading.Event()
        self.th = threading.Thread(target=self.sample, daemon=True)
        self.th.start()

    def sample(self):
        while not self.finished.wait(0.004):
            self.peak = max(self.peak, memory(self.p))

    def send(self, method, params, request=False):
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if request:
            message["id"] = 1
        data = json.dumps(
            message,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode()
        self.p.stdin.write(f"Content-Length: {len(data)}\r\n\r\n".encode() + data)
        self.p.stdin.flush()

    def receive(self):
        h = self.p.stdout.readline()
        if not h:
            raise RuntimeError("unexpected server exit")
        n = int(h.split(b":")[1])
        assert self.p.stdout.readline() == b"\r\n"
        return json.loads(self.p.stdout.read(n))

    def call(self, m, p):
        self.send(m, p, True)
        while True:
            data = self.receive()
            if data.get("id") == 1:
                return data["result"]

    def event(self, m, p, state=None):
        t = clock()
        self.send(m, p)
        while True:
            data = self.receive()
            if data.get("method") != "shaderlab/status":
                continue
            s = data["params"]
            if s["state"] == "failed":
                raise RuntimeError(s)
            if s["state"] == state or not state and s["state"] in ["ready", "partial"]:
                return (clock() - t) * 1000, s

    def open(self, p, s):
        return self.event(
            "textDocument/didOpen",
            {"textDocument": {"uri": p.as_uri(), "text": s, "version": 1}},
        )

    def close(self, p):
        return self.event(
            "textDocument/didClose", {"textDocument": {"uri": p.as_uri()}}, "closed"
        )[0]

    def stop(self):
        self.finished.set()
        self.th.join()
        t = clock()
        self.call("shutdown", None)
        self.send("exit", {})
        assert self.p.wait(timeout=5) == 0
        return (clock() - t) * 1000


def measure(path, other):
    s = read(path)
    row = {}
    c = Client()
    row["startup"] = c.start
    row["analysis"], info = c.open(path, s)
    row["first"] = (clock() - c.t) * 1000
    row.update(info["timing"])
    row["units"] = info["units"]
    row["files"] = info["files"]
    row["steadyMiB"] = memory(c.p)
    row["peakMiB"] = max(row["steadyMiB"], c.peak)
    doc = {"uri": path.as_uri(), "version": 1}
    n = s.index("#pragma vertex ") + len("#pragma vertex ")
    params = {"textDocument": doc, "position": point(s, n + 1)}
    for action in ["definition", "hover", "completion"]:
        t = clock()
        r = c.call("textDocument/" + action, params)
        row[action] = (clock() - t) * 1000
        assert r, (path, action)
    pt = point(s, n)
    row["edit"], _ = c.event(
        "textDocument/didChange",
        {
            "textDocument": {"uri": path.as_uri(), "version": 2},
            "contentChanges": [{"range": {"start": pt, "end": pt}, "text": " "}],
        },
    )
    kw = next(g[-1] for g in info["groups"] if "_" in g and g[-1] != "_")
    row["keyword"], _ = c.event(
        "shaderlab/configure", {"api": "VULKAN", "entries": {path.as_uri(): [kw]}}
    )
    row["close"] = c.close(path)
    assert not any(c.call("shaderlab/stats", {}).values())
    row["exit"] = c.stop()
    c = Client()
    c.open(path, s)
    row["reuse"], _ = c.open(other, read(other))
    c.stop()
    return row


def run():
    data = {
        "cache": "warm, no OS cache flush",
        "api": "VULKAN",
        "keywords": "defaults",
        "inputs": {
            p.name: hashlib.sha256(p.read_bytes()).hexdigest()
            for p in [lit, complex_lit]
        },
    }
    for p, q in [(lit, complex_lit), (complex_lit, lit)]:
        rows = [measure(p, q) for _ in range(rounds)]
        p95 = {
            k: round(sorted(r[k] for r in rows)[math.ceil(0.95 * rounds) - 1], 3)
            for k in rows[0]
        }
        print(p.name, p95, flush=True)
        data[p.name] = {
            "rows": rows,
            "p95": p95,
            "maxPeakMiB": max(row["peakMiB"] for row in rows),
        }
        assert data["inputs"][p.name] == hashlib.sha256(p.read_bytes()).hexdigest()
    ten = [lit, complex_lit] + [
        p for p in sorted(lit.parent.glob("*.shader")) if p not in (lit, complex_lit)
    ][:8]
    assert len(set(ten)) == 10, "Expected ten distinct shader entry files"
    c = Client()
    for p in ten:
        c.open(p, read(p))
    data["ten"] = {
        "files": [p.name for p in ten],
        "peakMiB": max(c.peak, memory(c.p)),
        "steadyMiB": memory(c.p),
        "live": c.call("shaderlab/stats", {}),
    }
    assert data["ten"]["live"]["opened"] == len(ten)
    for p in ten:
        c.close(p)
    data["ten"]["closed"] = c.call("shaderlab/stats", {})
    assert not any(data["ten"]["closed"].values())
    print(data["ten"], flush=True)
    c.stop()
    c = Client()
    data["cycles"] = []
    for i in range(30):
        c.open(lit, read(lit))
        c.close(lit)
        stats = c.call("shaderlab/stats", {})
        assert not any(stats.values()), stats
        data["cycles"].append(memory(c.p))
    print("cycles", data["cycles"][0], data["cycles"][-1], flush=True)
    c.stop()
    Path("results").mkdir(exist_ok=True)
    Path("results/benchmark.json").write_text(json.dumps(data, indent=2))


run()
