#!/usr/bin/env python3
"""SCM View 를 한 파일로 묶는다 (받는 PC 에 Python 이 없어도 된다).

    Windows: dist/SCMView.exe
    macOS:   dist/SCMView.app   (더블클릭으로 실행, 서버를 따로 띄울 필요 없음)

    python3 -m venv .venv && .venv/bin/pip install pywebview pyinstaller pillow   # Windows 는 .venv\\Scripts\\pip
    .venv/bin/python tools/build_exe.py
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

import PyInstaller.__main__

ROOT = Path(__file__).resolve().parent.parent
MAC = sys.platform == "darwin"
# bottle·pywebview 가 "깔려 있으면" 가져다 쓰는 선택 패키지들. SCM View 는 쓰지 않으므로 빼서 크기를 줄인다.
EXCLUDE = """numpy PIL pygments gevent greenlet zope setuptools _distutils_hack cryptography bcrypt
             jinja2 markupsafe mako yaml chardet charset_normalizer defusedxml psutil tkinter""".split()


def mac_icon(png, out_dir):
    """PNG → .icns (macOS 기본 도구 sips, iconutil 사용)."""
    iconset = out_dir / "SCMView.iconset"
    shutil.rmtree(iconset, ignore_errors=True)
    iconset.mkdir(parents=True)
    for size in (16, 32, 128, 256, 512):
        for scale, name in ((1, f"icon_{size}x{size}.png"), (2, f"icon_{size}x{size}@2x.png")):
            subprocess.run(["sips", "-z", str(size * scale), str(size * scale), str(png),
                            "--out", str(iconset / name)], check=True, capture_output=True)
    icns = out_dir / "SCMView.icns"
    subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(icns)], check=True)
    return icns


icon = ROOT / "static" / "icon-512.png"  # Windows 는 PyInstaller 가 PNG → ICO 를 pillow 로 변환한다
if MAC:
    icon = mac_icon(icon, ROOT / "build")

PyInstaller.__main__.run([
    "--noconfirm", "--clean", "--onefile", "--windowed", "--name", "SCMView",
    "--icon", str(icon),
    "--add-data", f"{ROOT / 'static'}{os.pathsep}static",  # 구분자: Windows ';', macOS/Linux ':'
    "--distpath", str(ROOT / "dist"),
    "--workpath", str(ROOT / "build" / "pyi"),
    "--specpath", str(ROOT / "build"),
    *(arg for mod in EXCLUDE for arg in ("--exclude-module", mod)),
    str(ROOT / "app.py"),
])
