# HANDOFF

## Goal
- 상단 GIT/SVN 라벨을 누르면 그 VCS 전용 메뉴만 보이게 한다 (구현·적용 완료).
- 앱 데이터 폴더를 맥 표준 위치(`~/Library/Application Support/SCMView`)로 옮기고, 최신 맥 앱을 빌드한다 (완료).

## Decisions (다시 열지 않는다)
- 메뉴 필터: 공용 메뉴(작업 변경 사항, 교차 병합, 패치·스태시, CLI, 배포, 통계, 설정)는 항상 보인다. 전용 메뉴만 가린다.
  - git 전용: `branches`, `gitlog` (`data-vcs="git"`)
  - svn 전용: `svnlog`, `locks` (`data-vcs="svn"`)
- 필터 스타일은 `static/app.css` 에 둔다 (Tailwind 재빌드 불필요).
- 데이터 폴더: 맥은 `~/Library/Application Support/SCMView`, Windows 는 `%LOCALAPPDATA%\SCMView`. 경로는 `server.app_data_dir()` 한 곳에서 정한다.
- 기존 `~/SCMView` 는 자동 이전하지 않는다 (사용자가 나중에 직접 지우기로 함).
- 맥 빌드는 repo 밖 `/tmp/build_mac.py` 래퍼로 한다. 이 맥의 CLT 가 불완전해서 `lipo` 가 멈추므로, 래퍼가 부트로더 arm64 슬라이스를 파이썬으로 잘라낸다. `/tmp/mactools` 방식은 더 이상 쓰지 않는다.

## Done
- `static/index.html`: GIT/SVN 라벨을 `<button data-act="vcs-filter">` 로 바꿈. 메뉴 항목에 `data-vcs` 추가.
- `static/app.js`: `applyVcsFilter`, `setVcsFilter`, `isNavHidden`, `vcs-filter` 액션, 필터로 가려진 화면이면 `#/changes` 로 이동, 해당 VCS 가 없으면 필터 해제.
- `static/app.css`: `.nav-item.vcs-off`, `.vcs-badge`, 선택된 라벨 색상.
- `server.py`: `app_data_dir()` 추가, `RECENT_FILE` 이 이 경로를 씀.
- `app.py`: `server.app_data_dir()` 사용, 안 쓰는 `os`, `Path` import 제거.
- 빌드: `dist/SCMView.app` (arm64, codesign 검증 통과). 현재 `/Applications/SCMView.app` 으로 옮겨져 있음 (서명 OK).
- `dist/SCMView` 폴더와 `build/` 는 삭제함.
- 메모리: `observations/_inbox/2026-12-07-mac-build-clt-lipo-hang.md` 기록.

## Next
1. `/Applications/SCMView.app` 을 실행해 GIT/SVN 라벨 필터, 최근 경로(`recent.json`), 테마 저장이 새 위치에서 동작하는지 확인. GUI 는 아직 실제로 띄워 보지 않았다.
2. 확인되면 `~/SCMView` 삭제 여부 결정.
3. 변경 파일(app.py, server.py, static/*)을 커밋할지 결정. 커밋 메시지 스타일은 `git log --oneline` 참고.
4. 이전 HANDOFF 의 vault 문서 작업, git push 정책 상태는 커밋 `ded5a51` 의 HANDOFF.md 에서 확인 가능.

## Key files
- `static/app.js`: 메뉴 필터 로직 (`applyVcsFilter` 근처, `route()` 가드, `ACTIONS['vcs-filter']`).
- `static/index.html`: 상단 GIT/SVN 버튼과 사이드바 `data-vcs` 항목 (약 30~62행).
- `static/app.css`: `.nav-item.vcs-off`, `.vcs-badge` 스타일 (약 7~25행).
- `server.py`: `app_data_dir()` 과 `RECENT_FILE` (약 1375행 부근).
- `app.py`: `webview.start(... storage_path=...)` 가 같은 데이터 폴더를 쓴다.
- `/tmp/build_mac.py` (repo 밖): 맥 빌드 래퍼. 재빌드가 필요하면 `.venv/bin/python /tmp/build_mac.py` 실행 후 `dist/SCMView.app` 을 `/Applications` 로 옮긴다. 기존 번들은 먼저 지운다.

## Open questions
- 공용 메뉴도 필터에서 숨길지 (지금은 항상 보임).
- 변경 사항 커밋 여부.
- `~/SCMView` 삭제 여부.
- 맥 CLT 재설치 여부 (재설치하면 래퍼의 lipo 우회는 필요 없지만 그대로 두어도 된다).
