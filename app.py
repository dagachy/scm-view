#!/usr/bin/env python3
"""SCM View 데스크톱 앱 진입점: 내부 서버를 띄우고 자체 창(WebView2)으로 연다.

    python app.py [--debug]     # 개발 중 실행 (pip install pywebview). --debug 는 개발자 도구를 연다
    python tools/build_exe.py   # dist/SCMView.exe 한 파일로 묶기

서버를 따로 띄울 필요가 없고, 창을 닫으면 서버도 같이 끝난다.
"""
import os
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

import webview

import server


class Server(ThreadingHTTPServer):
    allow_reuse_address = False  # Windows 에서는 켜 두면 남이 쓰는 포트에도 바인딩되어 버린다


def listen():
    # 테마·구분선 위치 같은 저장값이 주소(포트)별로 남으므로 되도록 같은 포트를 잡는다
    for port in range(5103, 5113):
        try:
            return Server(("127.0.0.1", port), server.Handler)
        except OSError:
            continue
    return Server(("127.0.0.1", 0), server.Handler)


def window_geometry():
    """메인 화면 안에 창을 맞춘다. 화면보다 넓게 열리면 오른쪽 UI가 화면 밖으로 잘린다 (macOS)."""
    try:
        # 메뉴 바가 있는 메인 화면은 좌표 원점 (0, 0) 이다. 목록 순서는 믿을 수 없다.
        scr = next(s for s in webview.screens if s.x == 0 and s.y == 0)
    except Exception:  # 화면 정보를 못 읽으면 기본 크기
        return {"width": 1280, "height": 800}
    w = min(scr.width - 40, 1600)
    h = min(scr.height - 90, 1000)  # 메뉴 바·독 자리를 남긴다
    # x, y 는 지정한 화면 안의 좌표다 (화면 원점을 더하지 않는다)
    return {"width": w, "height": h, "x": (scr.width - w) // 2, "y": 40, "screen": scr}


def main():
    httpd = listen()
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    webview.settings["ALLOW_DOWNLOADS"] = True  # 스태시를 패치 파일로 내보내기
    webview.create_window(
        "SCM View", f"http://127.0.0.1:{httpd.server_address[1]}/",
        min_size=(960, 600), text_select=True, zoomable=True, **window_geometry(),
    )
    data = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "SCMView"
    webview.start(private_mode=False, storage_path=str(data), debug="--debug" in sys.argv)

    for proc in list(server.CLI_PROCS.values()):  # 콘솔에서 돌던 git/svn 을 남기지 않는다
        server.kill_tree(proc)


if __name__ == "__main__":
    main()
