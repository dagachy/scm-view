#!/usr/bin/env python3
"""SCM View 를 exe 한 파일로 묶는다 → dist/SCMView.exe (받는 PC 에 Python 이 없어도 된다).

    pip install pyinstaller pywebview pillow
    python tools/build_exe.py
"""
from pathlib import Path

import PyInstaller.__main__

ROOT = Path(__file__).resolve().parent.parent
# bottle·pywebview 가 "깔려 있으면" 가져다 쓰는 선택 패키지들. SCM View 는 쓰지 않으므로 빼서 크기를 줄인다.
EXCLUDE = """numpy PIL pygments gevent greenlet zope setuptools _distutils_hack cryptography bcrypt
             jinja2 markupsafe mako yaml chardet charset_normalizer defusedxml psutil tkinter""".split()

PyInstaller.__main__.run([
    "--noconfirm", "--clean", "--onefile", "--windowed", "--name", "SCMView",
    "--icon", str(ROOT / "static" / "icon-512.png"),  # PNG → ICO 변환에 pillow 가 필요하다
    "--add-data", f"{ROOT / 'static'};static",
    "--distpath", str(ROOT / "dist"),
    "--workpath", str(ROOT / "build" / "pyi"),
    "--specpath", str(ROOT / "build"),
    *(arg for mod in EXCLUDE for arg in ("--exclude-module", mod)),
    str(ROOT / "app.py"),
])
