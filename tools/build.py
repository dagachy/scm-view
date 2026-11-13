#!/usr/bin/env python3
"""SCM View 정적 자산 빌드.

    python tools/build.py --stitch <스티치 내보내기 폴더>   # 시안 → static/pages 변환 포함
    python tools/build.py                                   # 테마/Tailwind/폰트만 다시 빌드

1. 스티치 라이트 시안의 <main>을 페이지 조각(static/pages/*.html)으로 변환
2. 색 토큰을 CSS 변수(라이트/다크)로 내보내고 Tailwind 설정 생성
3. Tailwind CSS 컴파일 (npx tailwindcss@3)
4. 폰트(Geist, JetBrains Mono, Material Symbols 서브셋)를 static/fonts 로 내려받기
"""
import argparse
import json
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
TOOLS = ROOT / "tools"

# 페이지 이름 → 스티치 라이트 시안 폴더 (changes/gitlog/svnlog 는 app.js 가 실데이터로 그린다)
SAMPLE_PAGES = {
    "merge": "scm_view_light_2",
    "locks": "scm_view_svn_light_2",
    "branches": "scm_view_git_light_2",
    "config": "scm_view_light_3",
    "analytics": "scm_view_light_5",
    "stash": "scm_view_light_4",
    "cli": "scm_view_cli_light",
    "release": "scm_view_light_1",
}
CONFIG_SOURCE = "scm_view_git_svn_light"

# 다크 테마 값. 시안의 다크 DESIGN.md + GitHub Dark 기반 보조 토큰.
DARK = {
    "surface": "#0d1117", "background": "#0d1117", "surface-dim": "#0d1117",
    "surface-bright": "#30363d", "surface-container-lowest": "#0d1117",
    "surface-container-low": "#161b22", "surface-container": "#1c2128",
    "surface-container-high": "#21262d", "surface-container-highest": "#30363d",
    "surface-variant": "#30363d", "on-surface": "#dbe3ef", "on-background": "#dbe3ef",
    "on-surface-variant": "#c1c6d6", "inverse-surface": "#dbe3ef",
    "inverse-on-surface": "#29313a", "outline": "#8b909f", "outline-variant": "#414754",
    "surface-tint": "#acc7ff", "primary": "#acc7ff", "on-primary": "#002f68",
    "primary-container": "#498fff", "on-primary-container": "#00285b",
    "inverse-primary": "#005bbf", "secondary": "#c1c7d0", "on-secondary": "#2b3138",
    "secondary-container": "#30363d", "on-secondary-container": "#b0b5be",
    "tertiary": "#67df70", "on-tertiary": "#00390d", "tertiary-container": "#27a640",
    "on-tertiary-container": "#00320a", "error": "#ffb4ab", "on-error": "#690005",
    "error-container": "#93000a", "on-error-container": "#ffdad6",
    "primary-fixed": "#0c2d6b", "primary-fixed-dim": "#1f6feb",
    "on-primary-fixed": "#cae0ff", "on-primary-fixed-variant": "#a5c8ff",
    "secondary-fixed": "#21262d", "secondary-fixed-dim": "#30363d",
    "on-secondary-fixed": "#e6edf3", "on-secondary-fixed-variant": "#c9d1d9",
    "tertiary-fixed": "#0f2a17", "tertiary-fixed-dim": "#238636",
    "on-tertiary-fixed": "#aff5b4", "on-tertiary-fixed-variant": "#7ee787",
    "canvas-default": "#0d1117", "canvas-subtle": "#161b22", "canvas-inset": "#21262d",
    "fg-default": "#e6edf3", "fg-muted": "#8b949e", "fg-subtle": "#6e7681",
    "border-default": "#30363d", "border-muted": "#21262d",
    "diff-add-bg": "#12261e", "diff-add-text": "#3fb950", "diff-add-border": "#238636",
    "diff-delete-bg": "#2d1618", "diff-delete-text": "#f85149", "diff-delete-border": "#8e1519",
    "diff-modify-bg": "#2b2311", "diff-modify-text": "#d29922", "diff-modify-border": "#9e6a03",
    "svn-accent": "#a371f7", "svn-accent-subtle": "#221a35", "svn-accent-border": "#6e40c9",
    "git-accent-subtle": "#121d2f", "git-accent-border": "#1f6feb",
}
# 시안에 하드코딩된 파란/보라 틴트를 대체하는 토큰 (라이트 값)
EXTRA_LIGHT = {"git-accent-subtle": "#ddf4ff", "git-accent-border": "#54aeff"}

FIXED_HEX = {  # 그대로 두거나 지정 토큰으로 바꾸는 예외
    "#ff5f56": None, "#ffbd2e": None, "#27c93f": None,   # 터미널 창 버튼
    "#1f883d": None, "#1a7f37": None,                    # 초록 기본 버튼
    "#aceebb": "diff-add-border", "#dafbe1": "diff-add-bg",
}
FALLBACK_SANS = ["Geist", "Segoe UI", "Pretendard", "Malgun Gothic", "sans-serif"]
FALLBACK_MONO = ["JetBrains Mono", "Consolas", "D2Coding", "Malgun Gothic", "monospace"]
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")


def rgb(hex_):
    h = hex_.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def tokenize_hex(match):
    """bg-[#ddf4ff] 같은 하드코딩 색을 테마 토큰 클래스로 바꾼다."""
    prefix, prop, hex_, alpha = match.group(1), match.group(2), match.group(3).lower(), match.group(4) or ""
    if hex_ in FIXED_HEX:
        token = FIXED_HEX[hex_]
        if token is None or prop == "text":
            if prop == "text" and hex_ == "#1a7f37":
                return f"{prefix}text-diff-add-text{alpha}"
            return match.group(0)
        return f"{prefix}{prop}-{token}{alpha}"
    if prop == "text":
        return f"{prefix}text-primary-container{alpha}"
    r, g, b = rgb(hex_)
    family = "svn-accent" if (g < r and g < b) else "git-accent"
    kind = "border" if prop == "border" else "subtle"
    return f"{prefix}{prop}-{family}-{kind}{alpha}"


def convert_pages(stitch):
    out = STATIC / "pages"
    out.mkdir(parents=True, exist_ok=True)
    for name, folder in SAMPLE_PAGES.items():
        html = (stitch / folder / "code.html").read_text(encoding="utf-8")
        body = html[html.find("<body"):]
        frag = body[body.find("<main"):body.rfind("</main>") + len("</main>")]
        frag = re.sub(r"<script.*?</script>", "", frag, flags=re.S)
        frag = re.sub(r"\son\w+=\"[^\"]*\"", "", frag)  # 인라인 이벤트 핸들러 제거
        frag = re.sub(r"((?:[\w-]+:)*)(bg|text|border)-\[(#[0-9a-fA-F]{3,8})\](/\d+)?",
                      tokenize_hex, frag)
        (out / f"{name}.html").write_text(frag, encoding="utf-8")
        print(f"page  {name:10s} <- {folder} ({len(frag)} bytes)")


def load_config(stitch):
    cache = TOOLS / "stitch.config.json"
    if stitch:
        html = (stitch / CONFIG_SOURCE / "code.html").read_text(encoding="utf-8")
        raw = re.search(r"tailwind\.config\s*=\s*(\{.*?\})\s*</script>", html, re.S).group(1)
        cache.write_text(json.dumps(json.loads(raw), indent=1, ensure_ascii=False), encoding="utf-8")
    return json.loads(cache.read_text(encoding="utf-8"))


def write_theme(cfg):
    ext = cfg["theme"]["extend"]
    light = {**ext["colors"], **EXTRA_LIGHT}
    missing = sorted(set(light) - set(DARK))
    if missing:
        sys.exit("다크 값이 없는 토큰: " + ", ".join(missing))

    def block(values):
        return "\n".join(f"  --c-{k}: {' '.join(map(str, rgb(v)))};" for k, v in sorted(values.items()))

    (STATIC / "theme.css").write_text(
        "/* tools/build.py 가 생성. 직접 수정하지 말 것. */\n"
        f":root {{\n  color-scheme: light;\n{block(light)}\n}}\n"
        f"html.dark {{\n  color-scheme: dark;\n{block({k: DARK[k] for k in light})}\n}}\n",
        encoding="utf-8")

    fonts = {k: (FALLBACK_MONO if "Mono" in v[0] else FALLBACK_SANS)
             for k, v in ext["fontFamily"].items()}
    tw = {
        "darkMode": "class",
        "content": ["./static/index.html", "./static/app.js", "./static/pages/*.html"],
        "theme": {"extend": {
            "colors": {k: f"rgb(var(--c-{k}) / <alpha-value>)" for k in light},
            "borderRadius": ext["borderRadius"], "spacing": ext["spacing"],
            "fontFamily": fonts, "fontSize": ext["fontSize"],
        }},
    }
    (TOOLS / "tailwind.config.js").write_text(
        "// tools/build.py 가 생성.\nmodule.exports = " + json.dumps(tw, indent=1) + ";\n",
        encoding="utf-8")
    (TOOLS / "input.css").write_text(
        "@tailwind base;\n@tailwind components;\n@tailwind utilities;\n", encoding="utf-8")
    print(f"theme {len(light)} tokens")


def build_tailwind():
    cmd = ["npx", "-y", "tailwindcss@3.4.17", "-c", "tools/tailwind.config.js",
           "-i", "tools/input.css", "-o", "static/tailwind.css", "--minify"]
    subprocess.run(cmd, cwd=ROOT, check=True, shell=(sys.platform == "win32"))
    print("tailwind", (STATIC / "tailwind.css").stat().st_size, "bytes")


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as res:
        return res.read()


def used_icons():
    names = {"dark_mode", "light_mode"}  # app.js 가 textContent 로 넣어 정규식에 안 잡히는 아이콘
    for f in [STATIC / "index.html", STATIC / "app.js", *(STATIC / "pages").glob("*.html")]:
        text = f.read_text(encoding="utf-8")
        names.update(re.findall(r"material-symbols-outlined[^>]*>\s*([a-z0-9_]+)\s*<", text))
        names.update(re.findall(r"icon\('([a-z0-9_]+)'", text))
    return sorted(names)


def build_fonts():
    fonts = STATIC / "fonts"
    fonts.mkdir(exist_ok=True)
    icons = used_icons()
    sources = {
        "geist": "https://fonts.googleapis.com/css2?family=Geist:wght@100..900&display=swap",
        "jetbrains-mono": "https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400..700&display=swap",
        "material-symbols": ("https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined"
                             ":opsz,wght,FILL,GRAD@20..48,100..700,0..1,-50..200&icon_names="
                             + urllib.parse.quote(",".join(icons), safe=",")),
    }
    css_out = ["/* tools/build.py 가 생성. */"]
    for name, url in sources.items():
        css = fetch(url).decode("utf-8")
        # 라틴 서브셋만 사용 (한글은 시스템 글꼴로 대체)
        blocks = re.findall(r"(?:/\*\s*([\w-]+)\s*\*/\s*)?(@font-face\s*\{.*?\})", css, re.S)
        keep = [b for label, b in blocks if label in ("", "latin")]
        for i, block in enumerate(keep):
            src = re.search(r"url\((https://[^)]+)\)", block).group(1)
            fname = f"{name}{'' if i == 0 else i}.woff2"
            (fonts / fname).write_bytes(fetch(src))
            css_out.append(block.replace(src, f"fonts/{fname}"))
        print(f"font  {name}: {len(keep)} file(s)")
    css_out.append(
        ".material-symbols-outlined{font-family:'Material Symbols Outlined';font-weight:normal;"
        "font-style:normal;font-size:24px;line-height:1;letter-spacing:normal;text-transform:none;"
        "display:inline-block;white-space:nowrap;word-wrap:normal;direction:ltr;"
        "-webkit-font-feature-settings:'liga';-webkit-font-smoothing:antialiased;user-select:none}")
    (STATIC / "fonts.css").write_text("\n".join(css_out) + "\n", encoding="utf-8")
    print(f"icons {len(icons)}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--stitch", type=Path, help="스티치 내보내기 폴더 (code.html 들이 있는 곳)")
    ap.add_argument("--skip-fonts", action="store_true")
    args = ap.parse_args()
    if args.stitch:
        convert_pages(args.stitch)
    write_theme(load_config(args.stitch))
    build_tailwind()
    if not args.skip_fonts:
        build_fonts()


if __name__ == "__main__":
    main()
