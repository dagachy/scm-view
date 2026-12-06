#!/usr/bin/env python3
"""SCM View - Git + SVN 통합 소스 제어 PWA의 로컬 서버.

브라우저는 git/svn 명령을 실행할 수 없으므로 이 서버가 대신 실행하고
결과를 JSON으로 돌려준다. 표준 라이브러리만 사용한다.

    python server.py [--port 5103]
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

# exe 로 묶으면(PyInstaller) static 은 실행 때 풀리는 임시 폴더(_MEIPASS)에 있다
STATIC = (Path(getattr(sys, "_MEIPASS", Path(__file__).parent)) / "static").resolve()
NO_WINDOW = 0x08000000 if os.name == "nt" else 0
META_DIRS = {".git", ".svn"}
MAX_TEXT = 3 * 1024 * 1024  # diff/파일 표시 상한


def extend_path():
    """Finder 로 연 .app 은 PATH 가 /usr/bin:/bin 뿐이라 Homebrew·conda 로 깐 git/svn 을 못 찾는다.
    /usr/bin/git 은 Xcode CLT 스텁이라 설치 창만 띄우므로, macOS 에서는 사용자 설치 경로를 앞에 붙인다."""
    if sys.platform != "darwin":
        return
    extra = [os.path.expanduser("~/.local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]
    current = os.environ.get("PATH", "").split(os.pathsep)
    add = [p for p in extra if os.path.isdir(p) and p not in current]
    os.environ["PATH"] = os.pathsep.join(add + current)


extend_path()


def have(cmd):
    return shutil.which(cmd) is not None

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".webmanifest": "application/manifest+json",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
}


class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


# ---------------------------------------------------------------- 공통 유틸

def decode(data):
    """UTF-8 우선, 실패하면 CP949(한글 소스)로 디코딩."""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp949", errors="replace")


def run(cmd, cwd, check=True, timeout=60):
    # GIT_EDITOR=true: 편집기를 띄우는 명령(merge/rebase --continue 등)이 기본 메시지로 진행한다
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_EDITOR="true")
    try:
        proc = subprocess.run(
            cmd, cwd=cwd, env=env, timeout=timeout,
            stdin=subprocess.DEVNULL, capture_output=True, creationflags=NO_WINDOW,
        )
    except FileNotFoundError:
        raise ApiError(f"'{cmd[0]}' 명령을 찾을 수 없습니다. PATH를 확인하세요.", 500)
    if check and proc.returncode != 0:
        msg = (decode(proc.stderr).strip() or decode(proc.stdout).strip()
               or f"{cmd[0]} 실패 (exit {proc.returncode})")
        raise ApiError(msg)
    return proc.returncode, proc.stdout, decode(proc.stderr)


def git(root, *args, **kw):
    return run(["git", "-c", "core.quotepath=false", *args], root, **kw)


def svn(root, *args, **kw):
    return run(["svn", "--non-interactive", *args], root, **kw)


def is_meta(path):
    return any(seg.lower() in META_DIRS for seg in path.split("/"))


def peg(path):
    """svn은 경로의 '@'를 peg revision으로 해석하므로 끝에 '@'를 붙여 막는다."""
    return path + "@" if "@" in path else path


def repo_path(params):
    path = os.path.expanduser(params.get("path") or "")  # "~/works/..." 처럼 쓴 경로도 받는다
    if not os.path.isabs(path) or not os.path.isdir(path):
        raise ApiError("폴더를 찾을 수 없습니다: " + path, 404)
    return os.path.normpath(path)


def clean_files(root, files):
    """클라이언트가 보낸 상대 경로 검증: 작업 사본 밖이나 .git/.svn 내부는 거부."""
    if not isinstance(files, list) or not files:
        raise ApiError("대상 파일이 없습니다.")
    out = []
    real_root = os.path.realpath(root)
    for f in files:
        if not isinstance(f, str):
            raise ApiError("잘못된 파일 경로입니다.")
        f = f.replace("\\", "/").strip("/")
        segs = f.split("/")
        if not f or os.path.isabs(f) or ":" in f or ".." in segs or is_meta(f):
            raise ApiError("허용되지 않는 경로입니다: " + f)
        full = os.path.realpath(os.path.join(root, f))
        if os.path.commonpath([real_root, full]) != real_root:
            raise ApiError("작업 사본 밖의 경로입니다: " + f)
        out.append(f)
    return out


class Download:
    """JSON 대신 파일로 내려보낼 응답 (바이트를 그대로 보존해야 하는 패치 등)."""

    def __init__(self, data, filename):
        self.data, self.filename = data, filename


def with_message(message, fn):
    """커밋 메시지를 UTF-8 임시 파일로 넘긴다 (명령줄 인코딩 문제 회피)."""
    if not isinstance(message, str) or not message.strip():
        raise ApiError("커밋 메시지를 입력하세요.")
    fd, tmp = tempfile.mkstemp(prefix="scmview_", suffix=".txt")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fp:
            fp.write(message.strip() + "\n")
        return fn(tmp)
    finally:
        os.unlink(tmp)


def untracked_diff(root, rel):
    """버전 관리 밖의 새 파일을 '전부 추가된' diff로 만든다."""
    full = os.path.join(root, rel)
    if os.path.isdir(full):
        return {"diff": "", "note": "버전 관리되지 않는 폴더입니다."}
    try:
        if os.path.getsize(full) > MAX_TEXT:
            return {"diff": "", "note": "파일이 너무 커서 표시하지 않습니다."}
        with open(full, "rb") as fp:
            data = fp.read()
    except OSError as e:
        raise ApiError(str(e))
    if b"\0" in data[:8000]:
        return {"diff": "", "note": "바이너리 파일입니다."}
    lines = decode(data).splitlines()
    body = "\n".join("+" + ln for ln in lines)
    return {"diff": f"@@ -0,0 +1,{len(lines)} @@\n{body}\n" if lines else ""}


def diff_result(raw):
    res = {"diff": decode(raw[:MAX_TEXT])}
    if len(raw) > MAX_TEXT:
        res["note"] = "diff가 너무 커서 앞부분만 표시합니다."
    return res


# ---------------------------------------------------------------- Git

def git_root(path):
    code, out, _ = run(["git", "rev-parse", "--show-toplevel"], path, check=False)
    return os.path.normpath(decode(out).strip()) if code == 0 else None


def need_git(path):
    root = git_root(path)
    if not root:
        raise ApiError("Git 작업 사본이 아닙니다.")
    return root


CONFLICT = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}


def git_status(path):
    if not have("git"):  # 명령이 없으면 예외로 전체 상태 조회를 깨뜨리지 않는다
        return {"available": False, "missing": "git"}
    root = git_root(path)
    if not root:
        return {"available": False}
    # untracked-files=normal: 통째로 새 폴더는 한 줄로 접힌다 (.svn 전체 순회 방지)
    _, out, _ = git(root, "status", "--porcelain=v1", "-z", "--branch",
                    "--untracked-files=normal")
    parts = decode(out).split("\0")
    branch, staged, changes = "", [], []
    i = 0
    while i < len(parts):
        entry = parts[i]
        i += 1
        if len(entry) < 4:
            continue
        xy, p = entry[:2], entry[3:]
        if xy == "##":
            branch = entry[3:].replace("No commits yet on ", "").split("...")[0]
            continue
        orig = None
        if xy[0] in "RC":
            orig = parts[i] if i < len(parts) else None
            i += 1
        is_dir = p.endswith("/")
        p = p.rstrip("/")
        if is_meta(p) or xy == "!!":
            continue
        item = {"path": p, "dir": is_dir}
        if orig:
            item["orig"] = orig
        if xy == "??":
            changes.append({**item, "status": "?", "untracked": True})
        elif xy in CONFLICT:
            changes.append({**item, "status": "C", "code": xy})
        else:
            if xy[0] != " ":
                staged.append({**item, "status": xy[0]})
            if xy[1] != " ":
                changes.append({**item, "status": xy[1]})
    code, out, _ = git(root, "rev-parse", "--short", "HEAD", check=False)
    return {"available": True, "root": root, "branch": branch,
            "head": decode(out).strip() if code == 0 else "",
            "staged": staged, "changes": changes}


def git_untracked(root, files):
    _, out, _ = git(root, "status", "--porcelain=v1", "-z",
                    "--untracked-files=normal", "--", *files)
    return {e[3:].rstrip("/") for e in decode(out).split("\0") if e.startswith("??")}


def git_diff(path, p):
    root = need_git(path)
    f = clean_files(root, [p.get("file")])[0]
    if p.get("untracked") == "1":
        return untracked_diff(root, f)
    args = ["diff", "--no-color"]
    if p.get("staged") == "1":
        args.append("--cached")
    _, out, _ = git(root, *args, "--", f)
    return diff_result(out)


def git_op(path, op, body):
    root = need_git(path)
    if op == "commit":
        code, out, err = with_message(
            body.get("message"),
            lambda tmp: git(root, "commit", "-F", tmp, check=False, timeout=300))
        text = (decode(out).strip() + "\n" + err.strip()).strip()
        if code != 0:
            raise ApiError(text or "커밋 실패")
        return {"output": text}

    files = clean_files(root, body.get("files"))
    if op == "stage":
        git(root, "add", "-A", "--", *files)
    elif op == "unstage":
        code, _, _ = git(root, "rev-parse", "--verify", "-q", "HEAD", check=False)
        if code == 0:
            git(root, "reset", "-q", "--", *files)
        else:  # 첫 커밋 전
            git(root, "rm", "-r", "-q", "--cached", "--", *files)
    elif op == "discard":
        new = git_untracked(root, files)
        tracked = [f for f in files if f not in new]
        if tracked:
            git(root, "checkout", "--", *tracked)
        if new:
            git(root, "clean", "-f", "-d", "-q", "--", *sorted(new))
    else:
        raise ApiError("알 수 없는 작업: " + str(op))
    return {"ok": True}


def git_log(path, limit, ref=""):
    """ref: 빈 값은 현재 HEAD, "--all" 은 모든 브랜치·태그, 그 밖에는 전체 ref 이름 (예: refs/heads/main)."""
    root = need_git(path)
    if ref == "--all":
        target = ["--all"]
    elif ref:
        target = [known_ref(root, ref)]
    else:
        target = []
    code, out, _ = git(root, "log", f"-n{limit}", "--date=iso-strict",
                       "--pretty=format:%H%x1f%an%x1f%ad%x1f%D%x1f%B%x1e", *target, check=False)
    if code != 0:  # 커밋이 아직 없음
        return {"items": []}
    items = []
    for rec in decode(out).split("\x1e"):
        f = rec.strip("\n").split("\x1f")
        if len(f) == 5:
            items.append({"rev": f[0], "label": f[0][:7], "author": f[1],
                          "date": f[2], "refs": f[3], "message": f[4].strip()})
    return {"items": items}


def git_rev(p):
    rev = p.get("rev") or ""
    if not re.fullmatch(r"[0-9a-fA-F]{4,40}", rev):
        raise ApiError("잘못된 커밋입니다.")
    return rev


def git_commit_files(path, p):
    root = need_git(path)
    _, out, _ = git(root, "show", "--name-status", "-z", "--format=", git_rev(p))
    parts = [x for x in decode(out).split("\0") if x]
    files, i = [], 0
    while i < len(parts):
        st = parts[i]
        if st[0] in "RC" and i + 2 < len(parts):
            files.append({"status": st[0], "path": parts[i + 2]})
            i += 3
        elif i + 1 < len(parts):
            files.append({"status": st[0], "path": parts[i + 1]})
            i += 2
        else:
            break
    return {"files": files}


def git_commit_diff(path, p):
    root = need_git(path)
    f = (p.get("file") or "").replace("\\", "/")
    if not f or ".." in f.split("/"):
        raise ApiError("잘못된 파일 경로입니다.")
    _, out, _ = git(root, "show", "--no-color", "--format=", git_rev(p), "--", f)
    return diff_result(out)


# ---------------------------------------------------------------- Git 브랜치 & 태그

REF_FIELDS = ("refname", "refname:short", "objectname:short", "HEAD", "upstream:short",
              "upstream:track", "creatordate:iso-strict", "authorname", "taggername",
              "contents:subject", "symref")
REF_RE = re.compile(r"refs/(heads|remotes|tags)/[^\s~^:?*\[\\]+")


def known_ref(root, ref):
    """클라이언트가 보낸 전체 ref 이름 검증 (옵션 주입·임의 리비전 표현 차단)."""
    if (not isinstance(ref, str) or not REF_RE.fullmatch(ref) or ".." in ref
            or git(root, "show-ref", "--verify", "-q", ref, check=False)[0] != 0):
        raise ApiError("존재하지 않는 브랜치/태그입니다: " + str(ref))
    return ref


def new_ref_name(root, name, kind):
    name = name.strip() if isinstance(name, str) else ""
    if (not name or name.startswith("-")
            or git(root, "check-ref-format", f"refs/{kind}/{name}", check=False)[0] != 0):
        raise ApiError("사용할 수 없는 이름입니다: " + (name or "(비어 있음)"))
    return name


def git_text(result):
    """(code, stdout, stderr) → 화면에 보여줄 한 덩어리의 출력."""
    _, out, err = result
    return (decode(out).strip() + "\n" + err.strip()).strip()


def git_refs(path):
    root = need_git(path)
    fmt = "%1f".join(f"%({f})" for f in REF_FIELDS)
    _, out, _ = git(root, "for-each-ref", "--sort=-creatordate", "--format=" + fmt,
                    "refs/heads", "refs/remotes", "refs/tags")
    groups = {"heads": [], "remotes": [], "tags": []}
    current = ""
    for line in decode(out).split("\n"):
        f = line.split("\x1f")
        if len(f) != len(REF_FIELDS) or f[10]:  # symref(origin/HEAD)는 제외
            continue
        track = f[5].strip("[]")

        def count(word):
            hit = re.search(word + r" (\d+)", track)
            return int(hit.group(1)) if hit else 0

        item = {"ref": f[0], "name": f[1], "sha": f[2], "head": f[3] == "*",
                "upstream": f[4], "gone": track == "gone",
                "up": [count("ahead"), count("behind")],
                "date": f[6], "author": f[7] or f[8], "subject": f[9]}
        if item["head"]:
            current = item["name"]
        groups[f[0].split("/")[1]].append(item)

    # 비교 기준: origin 의 기본 브랜치 → main/master/trunk → 현재 브랜치
    heads = {b["name"] for b in groups["heads"]}
    code, out, _ = git(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD",
                       check=False)
    origin_default = decode(out).strip().split("/", 1)[-1] if code == 0 else ""
    base = next((n for n in (origin_default, "main", "master", "trunk", current)
                 if n and n in heads), "")
    if base:  # ahead-behind 는 Git 2.41 이상. 없으면 건너뛴다.
        code, out, _ = git(root, "for-each-ref",
                           f"--format=%(refname)%1f%(ahead-behind:refs/heads/{base})",
                           "refs/heads", "refs/remotes", check=False)
        counts = {}
        if code == 0:
            counts = dict(ln.split("\x1f") for ln in decode(out).split("\n") if "\x1f" in ln)
        for item in groups["heads"] + groups["remotes"]:
            ab = counts.get(item["ref"], "").split()
            if len(ab) == 2:
                item["ahead"], item["behind"] = int(ab[0]), int(ab[1])
    code, out, _ = git(root, "rev-parse", "--short", "HEAD", check=False)
    return {"current": current, "head": decode(out).strip() if code == 0 else "",
            "base": base, "baseRef": "refs/heads/" + base if base else "",
            "local": groups["heads"], "remote": groups["remotes"], "tags": groups["tags"]}


def git_ref_info(path, p):
    """선택한 브랜치/태그의 커밋 목록과 기준 브랜치 대비 변경 규모."""
    root = need_git(path)
    ref = known_ref(root, p.get("ref"))
    base = p.get("base")
    base = known_ref(root, base) if base and base != ref else None

    def commits(rng):
        _, out, _ = git(root, "log", "-n20", "--date=iso-strict",
                        "--pretty=format:%h%x1f%an%x1f%ad%x1f%s%x1e", rng, "--")
        return [dict(zip(("sha", "author", "date", "subject"), r.strip("\n").split("\x1f")))
                for r in decode(out).split("\x1e") if r.count("\x1f") == 3]

    res = {"unique": False, "commits": [], "files": None}
    if base:
        res["commits"] = commits(f"{base}..{ref}")
        res["unique"] = bool(res["commits"])
        code, out, _ = git(root, "diff", "--shortstat", f"{base}...{ref}", "--", check=False)
        if code == 0:
            m = re.search(r"(\d+) file", decode(out))
            res["files"] = int(m.group(1)) if m else 0
    if not res["commits"]:
        res["commits"] = commits(ref)
    return res


def git_push(root):
    """현재 브랜치를 원격에 올린다. 강제 푸시는 하지 않는다.
    업스트림이 없으면 origin(없으면 첫 원격)에 같은 이름으로 올리고 추적을 건다."""
    code, out, _ = git(root, "symbolic-ref", "--short", "-q", "HEAD", check=False)
    branch = decode(out).strip() if code == 0 else ""
    if not branch:
        raise ApiError("분리된 HEAD 에서는 푸시할 수 없습니다. 브랜치를 체크아웃한 뒤 다시 실행하세요.")
    remotes = decode(git(root, "remote", check=False)[1]).split()
    if not remotes:
        raise ApiError("등록된 원격 저장소가 없습니다.")
    has_upstream = git(root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}",
                       check=False)[0] == 0
    args = ["push"] if has_upstream else [
        "push", "-u", "origin" if "origin" in remotes else remotes[0], branch]
    res = git(root, *args, check=False, timeout=300)
    if res[0] != 0:
        raise ApiError(git_text(res) or "푸시 실패")
    return git_text(res) or "푸시했습니다."


def git_ref_op(path, body):
    root = need_git(path)
    op = body.get("op")

    if op == "fetch":
        return {"output": git_text(git(root, "fetch", "--all", "--prune", timeout=300))}
    if op == "push":
        return {"output": git_push(root)}
    if op in ("create", "tag"):
        name = new_ref_name(root, body.get("name"), "heads" if op == "create" else "tags")
        start = known_ref(root, body["start"]) if body.get("start") else "HEAD"
        message = body.get("message")
        if op == "create" and body.get("checkout") is True:
            res = git(root, "checkout", "-b", name, start, "--", timeout=300)
        elif op == "create":
            res = git(root, "branch", "--", name, start)
        elif isinstance(message, str) and message.strip():  # 주석 태그
            res = with_message(
                message, lambda tmp: git(root, "tag", "-a", "-F", tmp, "--", name, start))
        else:
            res = git(root, "tag", "--", name, start)
        return {"output": git_text(res)}

    ref = known_ref(root, body.get("ref"))
    _, kind, name = ref.split("/", 2)
    if op == "checkout":
        if kind == "tags":
            raise ApiError("태그는 체크아웃할 수 없습니다. 태그에서 브랜치를 만드세요.")
        # 원격 브랜치는 같은 이름의 로컬 추적 브랜치를 만들어 전환한다
        track = ["--track"] if kind == "remotes" else []
        return {"output": git_text(git(root, "checkout", *track, name, "--", timeout=300))}
    if op == "merge":
        res = git(root, "merge", "--no-edit", name, check=False, timeout=300)
        if res[0] != 0:
            raise ApiError(git_text(res) or "병합 실패")
        return {"output": git_text(res)}
    if op == "delete":
        if kind == "tags":
            return {"output": git_text(git(root, "tag", "-d", "--", name))}
        if kind != "heads":
            raise ApiError("원격 브랜치는 삭제할 수 없습니다 (푸시 미지원).")
        force = body.get("force") is True
        res = git(root, "branch", "-D" if force else "-d", "--", name, check=False)
        if res[0] != 0 and not force:
            # 병합되지 않은 브랜치 등: 화면에서 확인을 받은 뒤 force 로 다시 요청한다
            return {"needForce": True, "message": git_text(res)}
        if res[0] != 0:
            raise ApiError(git_text(res) or "브랜치 삭제 실패")
        return {"output": git_text(res)}
    raise ApiError("알 수 없는 작업: " + str(op))


# ---------------------------------------------------------------- Git 스태시

def git_stashes(path):
    root = need_git(path)
    # 레코드 앞에 구분자를 둬서, 뒤따르는 --shortstat 출력이 같은 레코드에 붙게 한다
    code, out, _ = git(root, "stash", "list", "--shortstat",
                       "--format=%x1e%H%x1f%P%x1f%cI%x1f%an%x1f%gs%x1f", check=False)
    items = []
    for i, rec in enumerate(decode(out).split("\x1e")[1:] if code == 0 else []):
        f = rec.split("\x1f")
        if len(f) < 6:
            continue
        m = re.match(r"(WIP on|On) ([^:]+): (.*)", f[4], re.S)
        parents = f[1].split()

        def num(word):
            hit = re.search(r"(\d+) " + word, f[5])
            return int(hit.group(1)) if hit else 0

        items.append({
            "index": i, "rev": f[0], "base": parents[0][:9] if parents else "",
            "untracked": len(parents) > 2, "date": f[2], "author": f[3], "subject": f[4],
            "branch": m.group(2) if m else "", "title": m.group(3) if m else f[4],
            "custom": bool(m) and m.group(1) == "On",
            "files": num("file"), "add": num("insertion"), "del": num("deletion")})
    return {"items": items}


def stash_entry(root, p):
    """index 와 해시가 지금의 스태시 목록과 일치하는지 확인한다.

    스태시 번호는 push/drop 때마다 밀리므로, 화면이 오래됐을 때 엉뚱한 항목을
    적용·삭제하지 않도록 해시까지 대조한다.
    """
    rev = git_rev(p)
    _, out, _ = git(root, "stash", "list", "--format=%H", check=False)
    hashes = decode(out).split()
    try:
        index = int(p.get("index"))
    except (TypeError, ValueError):
        index = -1
    if not 0 <= index < len(hashes) or hashes[index] != rev:
        raise ApiError("스태시 목록이 바뀌었습니다. 새로 고친 뒤 다시 시도하세요.", 409)
    return f"stash@{{{index}}}", rev


def has_untracked_part(root, rev):
    return git(root, "rev-parse", "-q", "--verify", rev + "^3", check=False)[0] == 0


def git_stash_files(path, p):
    root = need_git(path)
    _, rev = stash_entry(root, p)
    _, out, _ = git(root, "diff", "--no-renames", "--name-status", "-z", rev + "^1", rev)
    parts = decode(out).split("\0")
    files = {name: {"status": st[:1], "path": name}
             for st, name in zip(parts[0::2], parts[1::2]) if st and name}
    _, out, _ = git(root, "diff", "--no-renames", "--numstat", "-z", rev + "^1", rev)
    for rec in decode(out).split("\0"):
        f = rec.split("\t", 2)
        if len(f) == 3 and f[2] in files and f[0].isdigit() and f[1].isdigit():
            files[f[2]].update({"add": int(f[0]), "del": int(f[1])})
    result = list(files.values())
    if has_untracked_part(root, rev):
        _, out, _ = git(root, "ls-tree", "-r", "--name-only", "-z", rev + "^3")
        result += [{"status": "?", "path": f, "untracked": True}
                   for f in decode(out).split("\0") if f]
    return {"files": result}


def git_stash_diff(path, p):
    root = need_git(path)
    _, rev = stash_entry(root, p)
    f = (p.get("file") or "").replace("\\", "/")
    if not f or ".." in f.split("/"):
        raise ApiError("잘못된 파일 경로입니다.")
    if p.get("untracked") == "1":
        _, out, _ = git(root, "show", "--no-color", "--format=", rev + "^3", "--", f)
    else:
        _, out, _ = git(root, "diff", "--no-color", rev + "^1", rev, "--", f)
    return diff_result(out)


def git_stash_patch(path, p):
    root = need_git(path)
    name, rev = stash_entry(root, p)
    _, out, _ = git(root, "diff", "--binary", rev + "^1", rev)
    if has_untracked_part(root, rev):
        out += git(root, "show", "--binary", "--format=", rev + "^3")[1]
    return Download(out, f"stash-{name[7:-1]}-{rev[:7]}.patch")


def svn_meta_excludes(root, path):
    """`stash -u` 에서 .svn 을 빼기 위한 경로 지정.

    .svn 이 .gitignore 에 없으면 -u 가 SVN 메타데이터까지 스태시로 옮겨 작업 사본을
    망가뜨린다. 이미 무시되고 있으면 -u 가 건드리지 않으므로 지정하지 않는다
    (무시된 경로를 지정하면 git 이 스태시를 만든 뒤 정리 단계에서 실패한다).
    """
    info = svn_info(path)
    if not info:
        return []
    try:
        rel = os.path.relpath(os.path.join(info["root"], ".svn"), root).replace("\\", "/")
    except ValueError:  # 다른 드라이브
        return []
    if rel.startswith("..") or git(root, "check-ignore", "-q", "--", rel, check=False)[0] == 0:
        return []
    return ["--", ":/", f":(top,exclude){rel}"]


def git_stash_op(path, body):
    root = need_git(path)
    op = body.get("op")

    def done(result):
        if result[0] != 0:
            raise ApiError(git_text(result) or "스태시 작업 실패")
        return {"output": git_text(result)}

    if op == "push":
        args = ["stash", "push"]
        if body.get("keepIndex") is True:
            args.append("--keep-index")
        message = body.get("message")
        if isinstance(message, str) and message.strip():
            args += ["-m", message.strip()]
        if body.get("untracked") is True:
            args += ["--include-untracked", *svn_meta_excludes(root, path)]
        return done(git(root, *args, check=False, timeout=300))
    if op == "clear":
        return done(git(root, "stash", "clear", check=False))

    name, _ = stash_entry(root, body)
    if op in ("apply", "pop", "drop"):
        return done(git(root, "stash", op, name, check=False, timeout=300))
    if op == "branch":
        branch = new_ref_name(root, body.get("name"), "heads")
        return done(git(root, "stash", "branch", branch, name, check=False, timeout=300))
    raise ApiError("알 수 없는 작업: " + str(op))


# ---------------------------------------------------------------- SVN

def svn_info(path):
    code, out, _ = svn(path, "info", "--xml", check=False)
    if code != 0:
        return None
    try:
        entry = ET.fromstring(out).find("entry")
        return {
            "root": os.path.normpath(entry.findtext("wc-info/wcroot-abspath")),
            "url": entry.findtext("url"),
            "relUrl": entry.findtext("relative-url") or "",
            "repoRoot": entry.findtext("repository/root"),
            "revision": entry.get("revision"),
        }
    except (ET.ParseError, AttributeError, TypeError):
        return None


def need_svn(path):
    info = svn_info(path)
    if not info:
        raise ApiError("SVN 작업 사본이 아닙니다.")
    return info


SVN_CODE = {"modified": "M", "added": "A", "deleted": "D", "unversioned": "?",
            "missing": "!", "conflicted": "C", "replaced": "R", "obstructed": "~",
            "incomplete": "!"}


def svn_changes(root, target=None):
    _, out, _ = svn(root, "status", "--xml", *(["--", peg(target)] if target else []))
    changes = []
    for entry in ET.fromstring(out).iter("entry"):
        p = entry.get("path").replace("\\", "/")
        wc = entry.find("wc-status")
        if wc is None or p == "." or is_meta(p):
            continue
        item, props = wc.get("item"), wc.get("props")
        conflict = ("tree" if wc.get("tree-conflicted") == "true" else
                    "text" if item == "conflicted" else
                    "prop" if props == "conflicted" else None)
        if conflict:
            code = "C"
        elif item == "normal" and props == "modified":
            code = "M"
        else:
            code = SVN_CODE.get(item)
        if not code:
            continue
        change = {"path": p, "status": code,
                  "dir": os.path.isdir(os.path.join(root, p))}
        if code == "?":
            change["untracked"] = True
        if conflict:
            change["conflict"] = conflict
        if wc.find("lock") is not None:
            change["locked"] = True
        changes.append(change)
    return changes


def svn_status(path):
    if not have("svn"):  # svn 이 없는 PC 에서도 git 쪽 상태는 나와야 한다
        return {"available": False, "missing": "svn"}
    info = svn_info(path)
    if not info:
        return {"available": False}
    # 작업 사본 루트 전체가 아니라 연 폴더 아래만 본다 (경로 표기는 루트 기준 그대로)
    rel = os.path.relpath(os.path.realpath(path), os.path.realpath(info["root"]))
    target = None if rel == "." or rel.startswith("..") else rel.replace("\\", "/")
    return {"available": True, **info, "changes": svn_changes(info["root"], target)}


def svn_diff(path, p):
    root = need_svn(path)["root"]
    f = clean_files(root, [p.get("file")])[0]
    if p.get("untracked") == "1":
        return untracked_diff(root, f)
    _, out, _ = svn(root, "diff", "--", peg(f))
    return diff_result(out)


def svn_op(path, op, body):
    root = need_svn(path)["root"]
    files = clean_files(root, body.get("files"))
    state = {c["path"]: c["status"] for c in svn_changes(root)}
    new = [f for f in files if state.get(f) == "?"]

    if op == "add":
        if new:
            svn(root, "add", "--parents", "--", *map(peg, new))
    elif op == "revert":
        versioned = [f for f in files if f not in new]
        if versioned:
            svn(root, "revert", "--depth", "infinity", "--", *map(peg, versioned))
        for f in new:  # 버전 관리 밖 파일의 '되돌리기'는 삭제
            full = os.path.join(root, f)
            if os.path.isdir(full):
                shutil.rmtree(full)
            elif os.path.exists(full):
                os.remove(full)
    elif op == "commit":
        missing = [f for f in files if state.get(f) == "!"]

        def do(tmp):
            # TortoiseSVN 커밋 창처럼: 선택된 새 파일은 add, 사라진 파일은 delete 후 커밋
            if new:
                svn(root, "add", "--parents", "--", *map(peg, new))
            if missing:
                svn(root, "delete", "--force", "--", *map(peg, missing))
            return svn(root, "commit", "-F", tmp, "--encoding", "UTF-8", "--",
                       *map(peg, files), timeout=600)

        _, out, _ = with_message(body.get("message"), do)
        return {"output": decode(out).strip()}
    else:
        raise ApiError("알 수 없는 작업: " + str(op))
    return {"ok": True}


def svn_rev(p):
    rev = p.get("rev") or ""
    if not rev.isdigit():
        raise ApiError("잘못된 리비전입니다.")
    return rev


def svn_log_entries(root, *args):
    _, out, _ = svn(root, "log", "--xml", *args, timeout=120)
    return list(ET.fromstring(out).iter("logentry"))


def svn_log(path, limit):
    root = need_svn(path)["root"]
    items = []
    # -r HEAD:1 — 기본값(BASE)은 update 전까지 방금 커밋한 리비전을 빠뜨린다
    # 대상은 작업 사본 루트가 아니라 연 폴더 — 그 아래를 건드린 리비전만 나온다
    target = path + "@" if "@" in path else path
    for e in svn_log_entries(root, "-r", "HEAD:1", "-l", str(limit), target):
        items.append({"rev": e.get("revision"), "label": "r" + e.get("revision"),
                      "author": e.findtext("author") or "",
                      "date": e.findtext("date") or "", "refs": "",
                      "message": (e.findtext("msg") or "").strip()})
    return {"items": items}


def svn_commit_files(path, p):
    root = need_svn(path)["root"]
    files = []
    for e in svn_log_entries(root, "-v", "-r", svn_rev(p)):
        for node in e.iter("path"):
            files.append({"status": node.get("action"), "path": node.text})
    return {"files": files}


def svn_commit_diff(path, p):
    info = need_svn(path)
    rev = svn_rev(p)
    f = p.get("file") or ""
    if not f.startswith("/"):
        raise ApiError("잘못된 파일 경로입니다.")
    url = info["repoRoot"] + quote(f)
    code, out, err = svn(info["root"], "diff", "-c", rev, f"{url}@{rev}",
                         check=False, timeout=120)
    if code != 0:  # 해당 리비전에서 삭제된 경로는 직전 리비전을 기준으로 본다
        code, out, err = svn(info["root"], "diff", "-c", rev,
                             f"{url}@{int(rev) - 1}", check=False, timeout=120)
    if code != 0:
        raise ApiError(err.strip() or "diff를 가져올 수 없습니다.")
    return diff_result(out)


# ---------------------------------------------------------------- SVN 잠금

def lock_fields(node):
    return {"token": node.findtext("token") or "", "owner": node.findtext("owner") or "",
            "comment": (node.findtext("comment") or "").strip(),
            "created": node.findtext("created") or ""}


def svn_locks(path):
    """서버에 물어(`status -u`) 작업 사본 범위 안의 잠금을 모은다.

    state: mine   = 이 작업 사본이 토큰을 갖고 있고 서버 잠금과 일치
           other  = 서버에는 잠겨 있지만 이 작업 사본에는 토큰이 없음
           broken = 토큰은 있는데 서버 잠금이 사라짐
           stolen = 토큰은 있는데 서버 잠금이 다른 토큰으로 바뀜
    """
    info = need_svn(path)
    _, out, _ = svn(info["root"], "status", "-u", "--xml", timeout=300)
    tree = ET.fromstring(out)
    items = []
    for entry in tree.iter("entry"):
        p = entry.get("path").replace("\\", "/")
        wc = entry.find("wc-status")
        mine, repo = entry.find("wc-status/lock"), entry.find("repos-status/lock")
        if (mine is None and repo is None) or is_meta(p):
            continue
        item = lock_fields(repo if repo is not None else mine)
        if mine is None:
            item["state"] = "other"
        elif repo is None:
            item["state"] = "broken"
        else:
            item["state"] = ("mine" if mine.findtext("token") == repo.findtext("token")
                             else "stolen")
        item.update(path=p, wcRev=(wc.get("revision") if wc is not None else None) or "")
        items.append(item)
    against = tree.find(".//against")
    return {"url": info["url"], "relUrl": info["relUrl"],
            "head": against.get("revision") if against is not None else "",
            "items": sorted(items, key=lambda x: x["path"])}


def svn_lock_op(path, body):
    root = need_svn(path)["root"]
    op = body.get("op")
    targets = [peg(f) for f in clean_files(root, body.get("files"))]
    force = ["--force"] if body.get("force") is True else []
    if op == "lock":
        comment = body.get("comment")
        if isinstance(comment, str) and comment.strip():
            _, out, _ = with_message(comment, lambda tmp: svn(
                root, "lock", *force, "-F", tmp, "--encoding", "UTF-8", "--", *targets,
                timeout=300))
        else:
            _, out, _ = svn(root, "lock", *force, "--", *targets, timeout=300)
    elif op == "unlock":
        _, out, _ = svn(root, "unlock", *force, "--", *targets, timeout=300)
    else:
        raise ApiError("알 수 없는 작업: " + str(op))
    return {"output": decode(out).strip()}


# ---------------------------------------------------------------- 충돌 해결

MARKER = re.compile(rb"(<{7}|\|{7}|={7}|>{7})(?: (.*))?")
CTX_KEEP = 100  # 충돌 구간 앞뒤로 화면에 보내는 문맥 줄 수
GIT_CONFLICT_DESC = {
    "UU": "양쪽 모두 수정", "AA": "양쪽 모두 추가", "DD": "양쪽 모두 삭제",
    "AU": "우리 쪽(OURS)에서 추가", "UA": "상대 쪽(THEIRS)에서 추가",
    "UD": "우리 쪽은 수정, 상대 쪽(THEIRS)은 삭제",
    "DU": "우리 쪽(OURS)은 삭제, 상대 쪽은 수정",
}
SVN_CONFLICT_DESC = {"text": "내용 충돌", "prop": "속성(property) 충돌", "tree": "트리 충돌"}


def split_conflicts(lines):
    """줄 목록을 문맥과 충돌 구간으로 나눈다.

    반환: [("ctx", 시작, 끝) | ("conf", {start, end, ours, base, theirs, 라벨})] (끝은 미포함).
    짝이 맞지 않는 표식은 일반 줄로 취급한다.
    """
    def marker(j):
        m = MARKER.fullmatch(lines[j].rstrip(b"\r\n"))
        return (m.group(1)[:1], m.group(2) or b"") if m else (None, b"")

    segs, ctx_start, i, n = [], 0, 0, len(lines)
    while i < n:
        kind, label = marker(i)
        if kind != b"<":
            i += 1
            continue
        j, base, mid, end, end_label = i + 1, None, None, None, b""
        while j < n:
            kj, lj = marker(j)
            if kj == b"<":
                break
            if kj == b"|" and base is None and mid is None:
                base = j
            elif kj == b"=" and mid is None and not lj:
                mid = j
            elif kj == b">" and mid is not None:
                end, end_label = j, lj
                break
            j += 1
        if end is None:
            i += 1
            continue
        if ctx_start < i:
            segs.append(("ctx", ctx_start, i))
        segs.append(("conf", {
            "start": i, "end": end + 1,
            "ours": (i + 1, mid if base is None else base),
            "base": None if base is None else (base + 1, mid),
            "theirs": (mid + 1, end), "ours_label": label, "theirs_label": end_label}))
        i = ctx_start = end + 1
    if ctx_start < n:
        segs.append(("ctx", ctx_start, n))
    return segs


def read_text_file(full):
    """충돌 표식을 분석할 수 있는 텍스트 파일이면 (바이트, None), 아니면 (None, 이유)."""
    try:
        if os.path.getsize(full) > MAX_TEXT:
            return None, "파일이 너무 커서 구간별로 표시하지 않습니다."
        with open(full, "rb") as fp:
            data = fp.read()
    except OSError as e:
        return None, str(e)
    if b"\0" in data[:8000]:
        return None, "바이너리 파일입니다."
    return data, None


def text_encoding(data):
    try:
        data.decode("utf-8")
        return "utf-8"
    except UnicodeDecodeError:
        return "cp949"


def count_blocks(full):
    data, _ = read_text_file(full) if os.path.isfile(full) else (None, None)
    if data is None:
        return None
    return sum(1 for s in split_conflicts(data.splitlines(keepends=True)) if s[0] == "conf")


def conflict_segments(data):
    """작업 파일의 내용을 화면용 구간 목록으로 바꾼다."""
    enc = text_encoding(data)
    lines = data.splitlines(keepends=True)
    bom = bool(lines) and lines[0].startswith(b"\xef\xbb\xbf")

    def text(a, b):
        return [(lines[i][3:] if bom and i == 0 else lines[i])
                .rstrip(b"\r\n").decode(enc, errors="replace") for i in range(a, b)]

    out, num = [], 0
    for seg in split_conflicts(lines):
        if seg[0] == "ctx":
            _, a, b = seg
            item = {"t": "ctx", "start": a + 1}
            if b - a > CTX_KEEP * 2:  # 긴 문맥은 충돌 구간에 가까운 앞뒤만 보낸다
                item["lines"] = text(a, a + CTX_KEEP) + text(b - CTX_KEEP, b)
                item["gap"] = {"at": CTX_KEEP, "count": b - a - CTX_KEEP * 2}
            else:
                item["lines"] = text(a, b)
            out.append(item)
        else:
            c = seg[1]
            num += 1
            out.append({
                "t": "conf", "id": num, "start": c["start"] + 1,
                "oursStart": c["ours"][0] + 1, "theirsStart": c["theirs"][0] + 1,
                "ours": text(*c["ours"]), "theirs": text(*c["theirs"]),
                "base": text(*c["base"]) if c["base"] else None,
                "oursLabel": c["ours_label"].decode(enc, errors="replace"),
                "theirsLabel": c["theirs_label"].decode(enc, errors="replace")})
    return {"encoding": enc, "segments": out, "blocks": num,
            "hash": hashlib.sha1(data).hexdigest()}


def apply_choices(data, choices):
    """충돌 구간마다 고른 쪽으로 바꾼 (파일 내용, 남은 구간 수, 적용한 구간 수).

    고르지 않은 구간과 나머지 줄은 바이트 그대로 둔다 (인코딩·줄바꿈 보존).
    choices: {"구간 번호": "ours" | "theirs" | "both" | {"text": 직접 편집한 내용}}
    """
    enc = text_encoding(data)
    lines = data.splitlines(keepends=True)
    eol = b"\r\n" if sum(ln.endswith(b"\r\n") for ln in lines) * 2 > len(lines) else b"\n"
    out, num, remaining, applied = [], 0, 0, 0
    for seg in split_conflicts(lines):
        if seg[0] == "ctx":
            out += lines[seg[1]:seg[2]]
            continue
        c = seg[1]
        num += 1
        pick = choices.get(str(num))
        ours, theirs = lines[slice(*c["ours"])], lines[slice(*c["theirs"])]
        if pick == "ours":
            out += ours
        elif pick == "theirs":
            out += theirs
        elif pick == "both":
            out += ours + theirs
        elif isinstance(pick, dict) and isinstance(pick.get("text"), str):
            body = pick["text"].replace("\r\n", "\n")
            body = body[:-1] if body.endswith("\n") else body
            try:
                out += [ln.encode(enc) + eol for ln in body.split("\n")] if body else []
            except UnicodeEncodeError:
                raise ApiError(f"직접 편집한 내용에 이 파일의 인코딩({enc})으로 저장할 수 없는 문자가 있습니다.")
        else:
            out += lines[c["start"]:c["end"]]
            remaining += 1
            continue
        applied += 1
    return b"".join(out), remaining, applied


def git_stages(root, f):
    _, out, _ = git(root, "ls-files", "-u", "-z", "--", f)
    return {int(rec.split("\t")[0].split()[2]) for rec in decode(out).split("\0") if "\t" in rec}


def commit_brief(root, rev):
    code, out, _ = git(root, "log", "-1", "--format=%h%x1f%an%x1f%s", rev, "--", check=False)
    f = decode(out).strip().split("\x1f")
    if code != 0 or len(f) != 3:
        return None
    res = {"sha": f[0], "author": f[1], "subject": f[2]}
    code, out, _ = git(root, "name-rev", "--name-only", "--refs=refs/heads/*",
                       "--refs=refs/remotes/*", rev, check=False)
    name = decode(out).strip()
    if code == 0 and name and name != "undefined":
        res["name"] = name
    return res


def git_op_state(root):
    """진행 중인 병합/리베이스/체리픽/되돌리기. 없으면 None."""
    _, out, _ = git(root, "rev-parse", "--absolute-git-dir")
    gitdir = decode(out).strip()

    def head(name):
        try:
            with open(os.path.join(gitdir, name), encoding="ascii") as fp:
                sha = fp.read().split()[0]
            return sha if re.fullmatch(r"[0-9a-f]{40,64}", sha) else None
        except (OSError, IndexError, UnicodeDecodeError):
            return None

    if any(os.path.isdir(os.path.join(gitdir, d)) for d in ("rebase-merge", "rebase-apply")):
        op, sha = "rebase", head("REBASE_HEAD")
    else:
        op, sha = next(((o, head(n)) for o, n in (("merge", "MERGE_HEAD"),
                                                 ("cherry-pick", "CHERRY_PICK_HEAD"),
                                                 ("revert", "REVERT_HEAD")) if head(n)),
                       (None, None))
    if not op:
        return None
    listed = []
    try:  # 충돌이 났던 파일 목록은 git 이 MERGE_MSG 의 주석으로 남긴다
        with open(os.path.join(gitdir, "MERGE_MSG"), "rb") as fp:
            msg = decode(fp.read())
        tail = msg.split("# Conflicts:", 1)[1].splitlines()[1:] if "# Conflicts:" in msg else []
        for ln in tail:
            if not ln.startswith("#\t"):
                break
            name = ln[2:]
            if name.startswith('"'):  # 8진수로 이스케이프된 비ASCII 경로
                name = (name[1:-1].encode("latin-1").decode("unicode_escape")
                        .encode("latin-1").decode("utf-8"))
            listed.append(name)
    except (OSError, UnicodeError):
        pass
    return {"op": op, "theirs": commit_brief(root, sha) if sha else None,
            "ours": commit_brief(root, "HEAD"), "listed": listed}


def api_conflicts(p):
    """Git 과 SVN 의 충돌 파일 목록."""
    path = repo_path(p)
    res = {"git": None, "svn": None}
    st = git_status(path)
    if st["available"]:
        root = st["root"]
        files = [{"path": c["path"], "code": c["code"],
                  "desc": GIT_CONFLICT_DESC.get(c["code"], "충돌"),
                  "blocks": count_blocks(os.path.join(root, c["path"]))
                  if c["code"] in ("UU", "AA") else None}
                 for c in st["changes"] if c["status"] == "C"]
        state = git_op_state(root)
        open_paths = {f["path"] for f in files}
        resolved = [f for f in (state.pop("listed") if state else []) if f not in open_paths]
        res["git"] = {"branch": st["branch"], "head": st["head"], "state": state,
                      "files": files, "resolved": resolved}
    info = svn_info(path)
    if info:
        root = info["root"]
        files = [{"path": c["path"], "type": c["conflict"],
                  "desc": SVN_CONFLICT_DESC[c["conflict"]],
                  "blocks": count_blocks(os.path.join(root, c["path"]))
                  if c["conflict"] == "text" else None}
                 for c in svn_changes(root) if c.get("conflict")]
        res["svn"] = {"revision": info["revision"], "relUrl": info["relUrl"], "files": files}
    return res


def api_conflict(p):
    """충돌 파일 하나의 구간별 내용 (또는 파일 단위로만 해결할 수 있는 충돌의 설명)."""
    path = repo_path(p)
    scm = p.get("scm")
    if scm == "git":
        root = need_git(path)
        f = clean_files(root, [p.get("file")])[0]
        stages = git_stages(root, f)
        if not stages:
            raise ApiError("이 파일은 더 이상 충돌 상태가 아닙니다.", 409)
        res = {"sides": {"ours": 2 in stages, "theirs": 3 in stages},
               "options": ["ours", "theirs", "mark"]}
        textual = {2, 3} <= stages
    elif scm == "svn":
        root = need_svn(path)["root"]
        f = clean_files(root, [p.get("file")])[0]
        ctype = next((c.get("conflict") for c in svn_changes(root, f) if c["path"] == f), None)
        if not ctype:
            raise ApiError("이 파일은 더 이상 충돌 상태가 아닙니다.", 409)
        res = {"sides": {"ours": True, "theirs": True}, "type": ctype,
               "options": ["mark"] if ctype == "tree" else ["ours", "theirs", "mark"]}
        textual = ctype == "text"
    else:
        raise ApiError("scm은 git 또는 svn이어야 합니다.")

    full = os.path.join(root, f)
    data, why = read_text_file(full) if textual and os.path.isfile(full) else (None, None)
    if data is None:
        return {**res, "kind": "whole", "note": why or ""}
    return {**res, "kind": "text", **conflict_segments(data)}


def api_resolve(body):
    path = repo_path(body)
    scm, op = body.get("scm"), body.get("op")
    if scm == "git":
        root = need_git(path)
    elif scm == "svn":
        root = need_svn(path)["root"]
    else:
        raise ApiError("scm은 git 또는 svn이어야 합니다.")
    f = clean_files(root, [body.get("file")])[0]
    full = os.path.join(root, f)

    def mark():
        if scm == "git":
            git(root, "add", "--", f)
        else:
            svn(root, "resolve", "--accept", "working", "--", peg(f))

    if op == "apply":
        choices = body.get("choices")
        data, why = read_text_file(full) if os.path.isfile(full) else (None, "파일이 없습니다.")
        if data is None or not isinstance(choices, dict):
            raise ApiError(why or "선택한 충돌 구간이 없습니다.")
        if hashlib.sha1(data).hexdigest() != body.get("hash"):
            raise ApiError("파일이 화면을 연 뒤에 바뀌었습니다. 새로 고친 뒤 다시 선택하세요.", 409)
        merged, remaining, applied = apply_choices(data, choices)
        if not applied:
            raise ApiError("선택한 충돌 구간이 없습니다.")
        with open(full, "wb") as fp:
            fp.write(merged)
        if not remaining:
            mark()
        return {"remaining": remaining, "resolved": not remaining}

    if op == "mark":
        mark()
    elif op in ("ours", "theirs"):
        if scm == "svn":
            svn(root, "resolve", "--accept", "mine-full" if op == "ours" else "theirs-full",
                "--", peg(f))
        else:
            stages = git_stages(root, f)
            if not stages:
                raise ApiError("이 파일은 더 이상 충돌 상태가 아닙니다.", 409)
            if (2 if op == "ours" else 3) in stages:
                git(root, "checkout", "--" + op, "--", f)
                git(root, "add", "--", f)
            else:  # 고른 쪽에는 파일이 없다 = 삭제를 받아들인다
                git(root, "rm", "-q", "-f", "--", f)
    else:
        raise ApiError("알 수 없는 작업: " + str(op))
    return {"resolved": True}


def git_merge_op(path, body):
    """진행 중인 병합/리베이스 등을 중단하거나 마무리한다."""
    root = need_git(path)
    state, op = git_op_state(root), body.get("op")
    if not state:
        raise ApiError("진행 중인 병합이 없습니다.")
    cmd = state["op"]
    if op == "abort":
        args = [cmd, "--abort"]
    elif op == "continue":
        if git(root, "ls-files", "-u")[1].strip():
            raise ApiError("아직 해결되지 않은 충돌이 있습니다.")
        args = ["commit", "--no-edit"] if cmd == "merge" else [cmd, "--continue"]
    else:
        raise ApiError("알 수 없는 작업: " + str(op))
    res = git(root, *args, check=False, timeout=300)
    return {"ok": res[0] == 0, "output": git_text(res)}


# ---------------------------------------------------------------- CLI 콘솔

CLI_PROCS = {}  # 실행 id → Popen (중단 요청용)
SHELL_OPS = {"|", "||", "&", "&&", ";", ">", ">>", "<", "2>", "2>&1"}
GIT_VALUE_OPTS = {"-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"}


def cli_split(line):
    """공백으로 나누되 따옴표로 묶은 부분은 한 인자로 둔다. 반환: [(인자, 따옴표 사용 여부)]"""
    out, cur, quote, quoted, started = [], [], None, False, False
    for ch in line:
        if quote:
            if ch == quote:
                quote = None
            else:
                cur.append(ch)
        elif ch in "\"'":
            quote, quoted, started = ch, True, True
        elif ch.isspace():
            if started:
                out.append(("".join(cur), quoted))
            cur, quoted, started = [], False, False
        else:
            cur.append(ch)
            started = True
    if quote:
        raise ApiError("따옴표가 닫히지 않았습니다.")
    if started:
        out.append(("".join(cur), quoted))
    return out


def git_subcommand(args):
    """`git -c a=b -C dir log ...` 에서 하위 명령(log)을 찾는다."""
    skip = False
    for a in args:
        if skip:
            skip = False
        elif a in GIT_VALUE_OPTS:
            skip = True
        elif not a.startswith("-"):
            return a
    return ""


def cli_argv(line):
    """콘솔 입력 한 줄을 실행할 인자 목록으로 바꾼다. 셸을 거치지 않고 git/svn 만 실행한다."""
    tokens = cli_split(line) if isinstance(line, str) else []
    if not tokens:
        raise ApiError("명령을 입력하세요.")
    if any(tok in SHELL_OPS and not quoted for tok, quoted in tokens):
        raise ApiError("파이프·리다이렉트 같은 셸 기능은 지원하지 않습니다. git/svn 명령 하나만 실행합니다.")
    args = [tok for tok, _ in tokens]
    exe = re.sub(r"\.exe$", "", args[0].lower())
    if exe == "svn":
        return ["svn", "--non-interactive", *args[1:]]
    if exe != "git":
        raise ApiError("git 또는 svn 명령만 실행할 수 있습니다. ('help' 로 안내 보기)")
    if git_subcommand(args[1:]) == "push":
        raise ApiError("git push 는 이 앱에서 실행하지 않습니다 (푸시 미지원). "
                       "필요하면 별도 터미널에서 실행하세요.")
    return ["git", "-c", "core.quotepath=false", *args[1:]]


def kill_tree(proc):
    if os.name == "nt":  # git/svn 이 띄운 자식 프로세스까지 끝낸다
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                       capture_output=True, creationflags=NO_WINDOW)
    else:
        proc.kill()


def cli_stop(body):
    proc = CLI_PROCS.get(body.get("id"))
    if proc:
        kill_tree(proc)
    return {"ok": bool(proc)}


def cli_info(_p):
    def version(cmd):
        try:
            code, out, _ = run(cmd, None, check=False, timeout=15)
        except ApiError:
            return ""
        lines = decode(out).strip().splitlines()
        return lines[0].replace("git version ", "") if code == 0 and lines else ""
    return {"git": version(["git", "--version"]), "svn": version(["svn", "--version", "--quiet"])}


# ---------------------------------------------------------------- API 라우팅

def pick(p, git_fn, svn_fn):
    scm = p.get("scm")
    if scm == "git":
        return git_fn
    if scm == "svn":
        return svn_fn
    raise ApiError("scm은 git 또는 svn이어야 합니다.")


def log_limit(p):
    try:
        return max(1, min(int(p.get("limit", 100)), 1000))
    except ValueError:
        return 100


def api_status(p):
    path = repo_path(p)
    return {"path": path, "git": git_status(path), "svn": svn_status(path)}


def app_data_dir():
    """SCM View 데이터 폴더. Windows 는 %LOCALAPPDATA%\\SCMView, macOS 는 ~/Library/Application Support/SCMView."""
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "SCMView"
    return Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "SCMView"


# 최근에 연 경로. 브라우저 저장소는 주소(포트)마다 따로라서, 포트가 바뀌어도 남도록 서버가 파일로 기억한다.
RECENT_FILE = app_data_dir() / "recent.json"
RECENT_MAX = 15


def recent_load():
    try:
        items = json.loads(RECENT_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return [p for p in items if isinstance(p, str)] if isinstance(items, list) else []


def api_recent(body):
    """add: 맨 앞에 넣을 경로들, remove: 목록에서 지울 경로. 대소문자·끝의 \\ 만 다른 경로는 하나로 친다."""
    def key(p):
        return os.path.normcase(os.path.normpath(p))

    add = body.get("add") if isinstance(body.get("add"), list) else []
    add = [os.path.normpath(p) for p in add if isinstance(p, str) and os.path.isabs(p)]
    seen = {key(body["remove"])} if isinstance(body.get("remove"), str) else set()
    items = []
    for p in add + recent_load():
        if key(p) not in seen:
            seen.add(key(p))
            items.append(p)
    items = items[:RECENT_MAX]
    RECENT_FILE.parent.mkdir(parents=True, exist_ok=True)
    RECENT_FILE.write_text(json.dumps(items, ensure_ascii=False, indent=1), encoding="utf-8")
    return {"items": items}


def api_pick_dir(body):
    """OS 기본 폴더 선택 창(macOS 는 Finder)을 띄운다. 취소하면 path 는 None."""
    start = body.get("path") if isinstance(body.get("path"), str) else ""
    start = start if os.path.isdir(start) else str(Path.home())
    if sys.platform == "darwin":
        script = ('on run argv\n'
                  'return POSIX path of (choose folder with prompt "작업 사본 폴더를 선택하세요" '
                  'default location (POSIX file (item 1 of argv) as alias))\n'
                  'end run')
        code, out, err = run(["osascript", "-e", script, start], start, check=False, timeout=600)
        if code != 0:
            if "-128" in err:  # 사용자가 취소
                return {"path": None}
            raise ApiError(decode(err).strip() or "폴더 선택에 실패했습니다.")
        return {"path": os.path.normpath(decode(out).strip()) if out.strip() else None}
    if os.name == "nt":
        q = start.replace("'", "''")
        ps = ("Add-Type -AssemblyName System.Windows.Forms;"
              "$d=New-Object System.Windows.Forms.FolderBrowserDialog;"
              f"$d.SelectedPath='{q}';"
              "if($d.ShowDialog() -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}")
        code, out, err = run(["powershell", "-NoProfile", "-STA", "-Command", ps], start,
                             check=False, timeout=600)
        if code != 0:
            raise ApiError(decode(err).strip() or "폴더 선택에 실패했습니다.")
        return {"path": os.path.normpath(decode(out).strip()) if out.strip() else None}
    raise ApiError("이 OS에서는 폴더 선택 창을 지원하지 않습니다. 경로를 직접 입력하세요.")


GET_ROUTES = {
    "status": api_status,
    "diff": lambda p: pick(p, git_diff, svn_diff)(repo_path(p), p),
    "log": lambda p: pick(p, lambda path, lim: git_log(path, lim, p.get("ref") or ""), svn_log)(
        repo_path(p), log_limit(p)),
    "commit": lambda p: pick(p, git_commit_files, svn_commit_files)(repo_path(p), p),
    "commitdiff": lambda p: pick(p, git_commit_diff, svn_commit_diff)(repo_path(p), p),
    "locks": lambda p: svn_locks(repo_path(p)),
    "refs": lambda p: git_refs(repo_path(p)),
    "refinfo": lambda p: git_ref_info(repo_path(p), p),
    "stashes": lambda p: git_stashes(repo_path(p)),
    "stash": lambda p: git_stash_files(repo_path(p), p),
    "stashdiff": lambda p: git_stash_diff(repo_path(p), p),
    "stashpatch": lambda p: git_stash_patch(repo_path(p), p),
    "conflicts": api_conflicts,
    "conflict": api_conflict,
    "cliinfo": cli_info,
    "recent": lambda p: {"items": recent_load()},
}
POST_ROUTES = {
    "op": lambda p: pick(p, git_op, svn_op)(repo_path(p), p.get("op"), p),
    "lock": lambda p: svn_lock_op(repo_path(p), p),
    "gitref": lambda p: git_ref_op(repo_path(p), p),
    "stashop": lambda p: git_stash_op(repo_path(p), p),
    "resolve": api_resolve,
    "mergeop": lambda p: git_merge_op(repo_path(p), p),
    "clistop": cli_stop,
    "recent": api_recent,
    "pickdir": api_pick_dir,
}


class Handler(BaseHTTPRequestHandler):
    server_version = "SCMView/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _local_host(self):
        """DNS rebinding 방지: Host가 localhost일 때만 응답."""
        host = self.headers.get("Host") or ""
        return host.rsplit(":", 1)[0] in ("localhost", "127.0.0.1")

    def _send(self, status, body, ctype, download=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        if download:
            self.send_header("Content-Disposition", f'attachment; filename="{download}"')
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, status=200):
        self._send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _api(self, routes, name, params):
        fn = routes.get(name)
        if not fn:
            return self._json({"error": "알 수 없는 API"}, 404)
        try:
            res = fn(params)
            if isinstance(res, Download):
                return self._send(200, res.data, "application/octet-stream", res.filename)
            self._json(res)
        except ApiError as e:
            self._json({"error": str(e)}, e.status)
        except subprocess.TimeoutExpired:
            self._json({"error": "명령 실행 시간이 초과되었습니다."}, 504)
        except Exception as e:  # noqa: BLE001 - 서버를 죽이지 않고 원인을 화면에 보여준다
            self._json({"error": f"{type(e).__name__}: {e}"}, 500)

    def _cli(self, body):
        """콘솔 명령을 실행하며 출력을 한 줄에 JSON 하나씩(NDJSON) 흘려보낸다."""
        try:
            cwd, argv, cid = repo_path(body), cli_argv(body.get("cmd")), body.get("id")
            if not isinstance(cid, str) or not re.fullmatch(r"[A-Za-z0-9]{6,40}", cid):
                raise ApiError("잘못된 실행 id 입니다.")
            env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_EDITOR="true",
                       GIT_SEQUENCE_EDITOR="false", GIT_PAGER="cat", PAGER="cat")
            try:
                proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        creationflags=NO_WINDOW)
            except FileNotFoundError:
                raise ApiError(f"'{argv[0]}' 명령을 찾을 수 없습니다. PATH를 확인하세요.", 500)
        except ApiError as e:
            return self._json({"error": str(e)}, e.status)

        CLI_PROCS[cid] = proc
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.close_connection = True

        def emit(obj):
            data = json.dumps(obj, ensure_ascii=False).encode("utf-8") + b"\n"
            self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))

        def text(raw):  # git 은 UTF-8, svn 은 콘솔 코드페이지로 출력하므로 줄마다 판별한다
            return ("".join(decode(ln) for ln in raw.splitlines(keepends=True))
                    .replace("\r\n", "\n").replace("\r", "\n"))

        try:
            buf = b""
            while True:
                chunk = proc.stdout.read1(65536)
                if not chunk:
                    break
                buf += chunk
                cut = buf.rfind(b"\n") + 1
                if not cut and len(buf) < 65536:
                    continue
                cut = cut or len(buf)
                emit({"t": "out", "s": text(buf[:cut])})
                buf = buf[cut:]
            if buf:
                emit({"t": "out", "s": text(buf)})
            emit({"t": "exit", "code": proc.wait()})
            self.wfile.write(b"0\r\n\r\n")
        except OSError:  # 브라우저가 연결을 끊음: 명령도 끝낸다
            kill_tree(proc)
        finally:
            proc.stdout.close()
            proc.wait()
            CLI_PROCS.pop(cid, None)

    def do_GET(self):
        if not self._local_host():
            return self._json({"error": "forbidden"}, 403)
        u = urlparse(self.path)
        if u.path.startswith("/api/"):
            params = {k: v[0] for k, v in parse_qs(u.query).items()}
            return self._api(GET_ROUTES, u.path[5:], params)
        rel = "index.html" if u.path == "/" else u.path.lstrip("/")
        target = (STATIC / rel).resolve()
        if STATIC not in target.parents or not target.is_file():
            return self._send(404, b"not found", "text/plain")
        self._send(200, target.read_bytes(),
                   MIME.get(target.suffix, "application/octet-stream"))

    def do_POST(self):
        # CSRF 방지: 다른 사이트에서 보낸 요청과 JSON이 아닌 요청은 거부
        origin = self.headers.get("Origin")
        same_origin = not origin or urlparse(origin).netloc == self.headers.get("Host")
        is_json = (self.headers.get("Content-Type") or "").startswith("application/json")
        if not (self._local_host() and same_origin and is_json):
            return self._json({"error": "forbidden"}, 403)
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(body, dict):
                raise ValueError
        except ValueError:
            return self._json({"error": "잘못된 요청 본문"}, 400)
        name = urlparse(self.path).path[5:]
        if name == "cli":
            return self._cli(body)
        self._api(POST_ROUTES, name, body)


def main():
    ap = argparse.ArgumentParser(description="SCM View 로컬 서버")
    ap.add_argument("--port", type=int, default=5103)
    args = ap.parse_args()
    httpd = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"SCM View: http://localhost:{args.port}  (Ctrl+C로 종료)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
