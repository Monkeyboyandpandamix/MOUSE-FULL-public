"""Entry point: `python3 scripts/companion/follow run ...` or `... serve ...`.

Running the directory puts it (not its parent) on sys.path, so the package is
imported by name from its parent directory here.
"""
import os
import sys

if __package__ in (None, ""):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    from follow.app import main  # noqa: E402
else:
    from .app import main  # noqa: E402

sys.exit(main())
