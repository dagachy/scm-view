# HANDOFF

## Goal
SCM View 를 macOS(Finder 실행 `.app`)에서도 git/svn 이 정상 동작하게 하고, 앱 안에서 푸시·브랜치별 커밋 히스토리를 쓸 수 있게 한다. 최종 배포 대상은 Windows exe 이고, Mac 은 검증용 `.app` 을 쓴다.

## Decisions
- `tools/build_exe.py` 는 수정하지 않았다. Mac 빌드는 `/tmp/build_mac.py` (구분자 `os.pathsep`) 로 한다.
- Mac 빌드: `PATH=/tmp/mactools:$PATH .venv/bin/python /tmp/build_mac.py`. `.venv/` 는 uv 의 Python 3.12.
- git 은 `~/.local/bin/git`, svn 은 `~/.local/bin/svn` (micromamba). `/usr/bin/git` 은 CLT 스텁이라 쓰지 않는다.
- 푸시는 강제 푸시 없이 현재 브랜치만 올린다. CLI 콘솔의 `git push` 는 여전히 차단한다.
- 상단 새로 고침과 조작 뒤 갱신은 `reloadPage()` (상태 + 현재 화면 데이터) 를 쓴다. 창 포커스 갱신은 `refresh()` 만 쓴다 (잠금의 `svn status -u` 부담 회피).
- 히스토리 새로고침은 고른 커밋을 유지한 채 목록만 다시 받는다.
- `HANDOFF.md` 는 `.gitignore` 에서 뺐고 저장소에 추적한다 (사용자 요청).
- 실수로 푸시된 커밋 `577666e` 은 그대로 둔다.

## Done
- `577666e`: macOS git/svn PATH 보강, `available: False`, `~` 확장, `.gitignore` 에 `.venv/`.
- `403f469`: 브랜치 화면 「푸시」 버튼 (`git_push()`, `rf-push`).
- `21e1c2d`: 커밋 히스토리 브랜치별 보기 (`git_log(path, limit, ref)`, `#log-ref`).
- `f4a24bc`: `HANDOFF.md` 추가. `139522f`: `.gitignore` 에서 `HANDOFF.md` 줄 제거.
- `5bb8e33`: 새로 고침 버그 수정. `static/app.js` 의 `reloadPage()`, `PAGES.gitlog/svnlog.reload`, `ACTIONS.refresh`, `ACTIONS['log-reload']`. 전에는 상태만 갱신해서 히스토리·잠금·브랜치 등이 안 바뀌었다.
- `dist/SCMView.app` 을 `5bb8e33` 코드로 23:55 에 빌드했다. 번들 안 JS 는 압축돼서 직접 확인하지 못했고, 빌드 시점 기준으로만 맞는다.
- JS 문법은 tree-sitter 로 확인했다 (`/tmp/jscheck` venv). 브라우저 동작은 아직 확인하지 않았다.

## Next
1. 앱 실행 후 확인: 상단 새로 고침이 히스토리·잠금·브랜치·스태시·병합 화면을 갱신하는지, 커밋 뒤 히스토리가 자동으로 바뀌는지.
2. 앱에서 푸시 버튼 확인 (인증 필요 시 GitHub 자격 증명).
3. 메모리 `scmview-no-git-push.md` 가 푸시 미지원이라고 적혀 있다. 실제로는 `403f469` 로 푸시 버튼이 있으니 갱신한다.
4. 여러 브랜치가 있는 저장소에서 `--all` 과 브랜치별 결과 차이 확인 (이 저장소는 `main` 만 있다).
5. SVN 작업 사본에서 svn 상태/커밋 확인 (아직 안 함).
6. Windows exe 는 Windows PC 에서 `python tools/build_exe.py` 로 빌드한다 (Mac 에서는 `;` 구분자 때문에 실패).
7. 외부 배포 전 Mac 공증/서명, Windows 코드 서명 여부 결정.

## Key files
- `static/app.js`: `reloadPage()`, `refresh()`, `act()`, `PAGES`, `ACTIONS` (`refresh`, `log-reload`, `rf-push`, `rf-history`), `loadLog()`, `drawLogRef()`.
- `static/index.html`: 상단 새로 고침 버튼 (`data-act="refresh"`), 테마 버튼.
- `server.py`: `extend_path()`, `have()`, `git_log()`, `git_push()`, `git_ref_op()`, `api_status()`. 모든 git/svn 호출.
- `tools/build_exe.py`: Windows 빌드 원본 (`;` 구분자는 Windows 전용).
- `static/sw.js`: 네트워크 우선 캐시. `app.js` 변경에 캐시 버전 올리기는 필요 없다.
- `/tmp/build_mac.py`, `/tmp/mactools`, `.venv/`: Mac 빌드용 임시 파일 (저장소 밖이거나 gitignore).

## Open questions
- 여러 브랜치가 있는 테스트용 저장소를 따로 만들지.
- Windows exe 배포와 Mac `.app` 배포 중 무엇을 우선할지.
