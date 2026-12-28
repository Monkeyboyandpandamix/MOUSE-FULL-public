#!/usr/bin/env python3
import importlib
import json
import subprocess
import sys
from typing import Dict, List


REQUIRED_PACKAGES: Dict[str, str] = {
    "pymavlink": "pymavlink",
    "PIL": "Pillow",
    "piexif": "piexif",
}


def can_import(module_name: str) -> bool:
    try:
        importlib.import_module(module_name)
        return True
    except Exception:
        return False


def run(cmd: List[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True)


def ensure_pip() -> bool:
    probe = run([sys.executable, "-m", "pip", "--version"])
    if probe.returncode == 0:
        return True
    ensure = run([sys.executable, "-m", "ensurepip", "--upgrade"])
    return ensure.returncode == 0


def main(argv=None):
    """Report which Python packages the bridges need are missing.

    By default this only checks. Installing (unpinned, from PyPI, into whatever
    interpreter runs this) happens only with --install, which the server passes
    when MOUSE_AUTO_INSTALL_PY_DEPS=1. Otherwise install them yourself:
    pip install -r requirements.txt
    """
    install_missing = "--install" in (sys.argv[1:] if argv is None else argv)
    installed = []
    already = []
    missing = []
    failed = []

    for module_name, package_name in REQUIRED_PACKAGES.items():
        if can_import(module_name):
            already.append(package_name)
        else:
            missing.append(package_name)

    if missing and install_missing:
        if not ensure_pip():
            print(json.dumps({"success": False, "error": "pip is unavailable", "installed": [], "already": already, "missing": missing, "failed": missing}))
            sys.exit(1)
        for module_name, package_name in REQUIRED_PACKAGES.items():
            if package_name not in missing:
                continue
            install = run([sys.executable, "-m", "pip", "install", package_name])
            if install.returncode == 0 and can_import(module_name):
                installed.append(package_name)
            else:
                failed.append({"package": package_name, "stderr": install.stderr[-500:]})
        missing = [p for p in missing if p not in installed]

    result = {"success": not missing and not failed, "installed": installed, "already": already, "missing": missing, "failed": failed}
    if missing and not install_missing:
        result["hint"] = "pip install -r requirements.txt (or set MOUSE_AUTO_INSTALL_PY_DEPS=1)"
    print(json.dumps(result))
    if missing or failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
