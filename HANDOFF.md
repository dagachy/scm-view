# HANDOFF

## Goal
SCM View 를 macOS(Finder 실행 `.app`)에서도 git/svn 이 정상 동작하게 하고, 앱 안에서 푸시와 브랜치별 커밋 히스토리를 쓸 수 있게 한다. 최종 배포 대상은 Windows exe 이고, Mac 은 검증용 `.app` 을 쓴다.

## Decisions
- 빌드 스크립트 `tools/build_exe.py` 는 수정하지 않았다. `/tmp/build_mac.py` 로 구분자를 `os.pathsep` 으로 바꿔 실행한다.
- 가상환경은 프로젝트 안 `.venv/` (uv 로 받은 독립 Python 3.12). token-guard 의 시스템 python3 (micromamba 3.15, libpython 없음) 은 빌드에 쓰지 않는다.
- Xcode CLT 가 없어서 conda-forge `cctools` 의 lipo/install_name_tool 을 `/tmp/mactools` 에 연결해 PATH 앞에 둔다.
- macOS 에서는 `server.py` 의 `extend_path()` 가 `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin` 을 PATH 앞에 붙인다. `/usr/bin/git` 은 CLT 스텁이므로 쓰지 않는다.
- git 은 `~/.local/bin/git` (micromamba, 2.56.1), svn 은 `~/.local/bin/svn` (micromamba `git` 환경, 1.15.0).
- `git_status` / `svn_status` 는 명령이 없으면 예외 대신 `available: False` 를 돌려준다.
- 푸시는 강제 푸시 없이 현재 브랜치만 올린다. 업스트림이 없으면 `origin` 에 `-u` 로 올린다. 앱 CLI 콘솔의 `git push` 는 여전히 차단된다.
- 실수로 푸시된 커밋 `577666e` 은 사용자가 그대로 두기로 했다 (되돌리지 않음).

## Done
- 커밋 `577666e`: macOS git/svn PATH 보강, `available: False` 처리, `~` 경로 확장, `.gitignore` 에 `.venv/`.
- 커밋 `403f469`: 브랜치 화면 상단 「푸시 (Push)」 버튼 (`git_push()`, `rf-push`).
- 커밋 `21e1c2d`: 커밋 히스토리를 브랜치별로 보기.
  - `server.py` `git_log(path, limit, ref)`: 빈 값=HEAD, `--all`=모든 브랜치, 그 밖은 `known_ref` 검증.
  - `static/app.js` 히스토리 헤더 `#log-ref` 드롭다운 (`drawLogRef`, `setLogRef`, `loadLogRefs`), 새로고침 시 선택 유지.
  - `static/app.js` 브랜치 인스펙터 「커밋 히스토리 보기」 (`rf-history`).
- origin/main 은 `21e1c2d` 와 동일하다. 작업 트리는 깨끗하다.
- `dist/SCMView.app` 은 최신 코드로 빌드됐다. 서버 API (`/api/log` 의 ref, `/api/refs`) 는 확인했다.
- JS 문법은 tree-sitter 로 검사해 통과했다 (esprima 는 `?.` 를 못 읽어서 쓰지 않는다).

## Next
1. 앱에서 실제 화면 확인: 히스토리 드롭다운 전환, 브랜치 화면의 「커밋 히스토리 보기」, 푸시 버튼 (인증 필요 시 GitHub 자격 증명).
2. 여러 브랜치가 있는 저장소에서 `--all` / 브랜치별 결과 차이를 확인한다. 이 저장소는 `main` 만 있다.
3. SVN 작업 사본에서 svn 상태/커밋을 아직 확인하지 않았다.
4. Windows exe 는 Windows PC 에서 `python tools/build_exe.py` 로 빌드한다 (Mac 에서는 `;` 구분자 때문에 실패).
5. 외부 배포 전에 Mac 공증/서명, Windows 코드 서명 여부를 정한다.

## Key files
- `server.py`: `extend_path()`, `have()`, `git_log()`, `git_push()`, `git_ref_op()`, `api_status()`, `api_pick_dir()`, GET 라우팅 (`"log"`, `"gitref"`). 모든 git/svn 호출이 여기 있다.
- `static/app.js`: `renderLog()`, `loadLog()`, `drawLogRef()`, `setLogRef()`, `renderRefs()` 상단 버튼, `ACTIONS` (`rf-push`, `rf-history`, `log-reload`).
- `tools/build_exe.py`: 원본 Windows 빌드 스크립트 (`;` 구분자는 Windows 전용).
- `/tmp/build_mac.py`, `/tmp/mactools`, `.venv/`: Mac 빌드용 임시 파일 (저장소 밖이거나 gitignore).
- `static/sw.js`: 네트워크 우선 캐시라 `app.js` 변경에 캐시 버전 올리기는 필요 없다.

## Open questions
- 이 저장소 외에 여러 브랜치가 있는 테스트용 저장소를 쓸지.
- Windows exe 배포와 Mac `.app` 배포 중 무엇을 우선할지.
