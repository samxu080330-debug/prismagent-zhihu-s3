"""Run each scale in a fresh process. The single profile is a local approximation only."""
import argparse
import ctypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import psutil

ROOT = Path(__file__).resolve().parents[3]
LIMIT = 4 * 1024 ** 3


def limit_windows_job():
    from ctypes import wintypes as w

    class Basic(ctypes.Structure):
        _fields_ = [
            ("per_process", ctypes.c_int64), ("per_job", ctypes.c_int64),
            ("flags", w.DWORD), ("min_ws", ctypes.c_size_t), ("max_ws", ctypes.c_size_t),
            ("active", w.DWORD), ("affinity", ctypes.c_size_t), ("priority", w.DWORD), ("cls", w.DWORD),
        ]

    class Extended(ctypes.Structure):
        _fields_ = [
            ("basic", Basic), ("io", ctypes.c_uint64 * 6), ("process_limit", ctypes.c_size_t),
            ("job_limit", ctypes.c_size_t), ("peak_process", ctypes.c_size_t), ("peak_job", ctypes.c_size_t),
        ]

    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.CreateJobObjectW.argtypes = [w.LPVOID, w.LPCWSTR]
    api.CreateJobObjectW.restype = w.HANDLE
    api.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, w.LPVOID, w.DWORD]
    api.GetCurrentProcess.restype = w.HANDLE
    api.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    job = api.CreateJobObjectW(None, None)
    limits = Extended()
    limits.basic.flags = 0x200  # JOB_OBJECT_LIMIT_JOB_MEMORY, includes the launcher
    limits.job_limit = LIMIT
    if not job or not api.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not api.AssignProcessToJobObject(job, api.GetCurrentProcess()):
        raise ctypes.WinError(ctypes.get_last_error())
    # Handle remains live through the launcher. Children inherit job membership.
    return job


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("profile", choices=["normal", "single"])
    parser.add_argument("--sizes", type=int, nargs="+", choices=(4000, 10000, 30000, 100000),
                        default=[4000, 10000, 30000, 100000])
    args = parser.parse_args()
    folder = args.directory.resolve()
    if folder.is_relative_to(ROOT) or not (folder / "calibration.json").is_file():
        raise ValueError("use_completed_calibration_outside_checkout")
    exe = shutil.which("node")
    flags = []
    machine = {"simulated": args.profile == "single", "node": Path(exe).name, "platform": sys.platform}
    if args.profile == "single":
        process = psutil.Process()
        if not hasattr(process, "cpu_affinity"):
            raise RuntimeError("pin_one_logical_cpu_manually_on_this_platform")
        process.cpu_affinity([process.cpu_affinity()[0]])
        machine["affinity"] = process.cpu_affinity()
        if len(machine["affinity"]) != 1:
            raise RuntimeError("affinity_not_applied")
        if os.name == "nt":
            limit_windows_job()
            machine["windowsJobLimitBytes"] = LIMIT
        flags = ["--single-threaded", "--v8-pool-size=1", "--max-old-space-size=2048"]
        os.environ["UV_THREADPOOL_SIZE"] = "1"
    machine["nodeOptions"] = flags
    (folder / f"{args.profile}-machine.json").write_text(json.dumps(machine, indent=2), encoding="utf8")
    for size in args.sizes:
        cmd = [exe, *flags, "packages/eval/src/retrieval/stress.ts", str(folder), str(size), args.profile, "--manual"]
        result = subprocess.run(cmd, cwd=ROOT)
        if result.returncode != 0:
            raise RuntimeError(f"{args.profile}/{size} exited {result.returncode}")


if __name__ == "__main__":
    main()
