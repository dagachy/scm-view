/* SCM View 프런트엔드. 서버(server.py)의 /api 를 호출해 Git/SVN 상태를 보여주고 조작한다. */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (name, cls = '') => `<span class="material-symbols-outlined ${cls}">${name}</span>`;

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem('scmview.' + key); return v == null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) { try { localStorage.setItem('scmview.' + key, JSON.stringify(value)); } catch { /* 저장 불가 환경 */ } },
};

// 실데이터 페이지와, 시안을 그대로 보여주는 샘플 페이지
const PAGES = {
  changes: { render: renderChanges },
  gitlog: { render: () => renderLog('git'), reload: () => loadLog('git') },
  svnlog: { render: () => renderLog('svn'), reload: () => loadLog('svn') },
  // reload: 조작(act)과 새로 고침 뒤에 다시 불러올 페이지 데이터
  locks: { render: renderLocks, reload: loadLocks },
  branches: { render: renderRefs, reload: loadRefs },
  stash: { render: renderStash, reload: loadStashes },
  merge: { render: renderMerge, reload: loadMerge },
  cli: { render: renderCli },
  config: { sample: true }, analytics: { sample: true }, release: { sample: true },
};

const S = {
  path: store.get('path', ''),
  status: null,          // /api/status 응답
  page: 'changes',
  sel: null,             // 변경 목록에서 선택한 파일 {scm, file, staged, untracked}
  diffMode: store.get('diffMode', 'split'),
  vcs: store.get('vcs', null),   // 메뉴 필터: 'git' | 'svn' | null(전체). 상단 GIT/SVN 라벨로 고른다
  filter: '',
  svnPick: {},           // SVN 커밋 대상 선택 (파일 → bool). 기본값: 버전 관리 중인 파일만 선택
  fold: {},              // 변경 목록에서 접은 묶음·폴더 ('scm|group|폴더 경로' → true)
  recent: { items: [], open: false, q: '', hi: -1 },   // 최근에 연 경로 목록 (q: 입력으로 거르는 글자, hi: 방향키로 고른 줄)
  targetGit: true,
  targetSvn: true,
  busy: false,
  log: { git: newLog(), svn: newLog() },
  locks: newLocks(), refs: newRefs(), stash: newStash(), merge: newMerge(), cli: newCli(),
};

function newLog() { return { items: null, limit: 100, sel: null, files: null, file: null, q: '', error: null, ref: '', refs: null }; }  // ref: git 만 사용 (빈 값 = 현재 HEAD)

// ------------------------------------------------------------------ 공통

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'err' ? 9000 : 4500);
}

async function api(name, params, body) {
  const url = '/api/' + name + (params ? '?' + new URLSearchParams(params) : '');
  let res;
  try {
    res = await fetch(url, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } : undefined);
  } catch {
    throw new Error('로컬 서버에 연결할 수 없습니다. server.py 가 실행 중인지 확인하세요.');
  }
  const data = await res.json().catch(() => ({ error: '서버 응답을 해석할 수 없습니다.' }));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

const op = (scm, name, files, message) => api('op', null, { path: S.path, scm, op: name, files, message });

/** 조작 한 건을 실행하고 상태를 새로 읽는다. 실패하면 토스트로 알린다. */
async function act(fn, okMessage) {
  if (S.busy) return;
  S.busy = true;
  document.body.style.cursor = 'progress';
  try {
    const res = await fn();
    // fn 이 false 를 돌려주면 사용자가 도중에 취소한 것
    if (res !== false && okMessage) toast(typeof okMessage === 'function' ? okMessage(res) : okMessage, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
  // 화면이 새 상태를 다 읽을 때까지 busy 를 유지해 연속 클릭이 옛 목록에 대고 실행되지 않게 한다
  try {
    await reloadPage();
  } finally {
    S.busy = false;
    document.body.style.cursor = '';
  }
}

const STATUS_CLASS = {
  M: 'text-diff-modify-text', R: 'text-diff-modify-text', T: 'text-diff-modify-text',
  A: 'text-diff-add-text', D: 'text-diff-delete-text', C: 'text-diff-delete-text',
  '!': 'text-diff-delete-text', '~': 'text-diff-delete-text', '?': 'text-fg-subtle',
};
const STATUS_NOTE = { '?': '추적안됨', '!': '누락', C: '충돌', '~': '가려짐' };
const statusLetter = st =>
  `<span class="font-code-compact text-code-compact font-bold w-3 text-center shrink-0 ${STATUS_CLASS[st] || 'text-fg-muted'}">${esc(st)}</span>`;

function timeAgo(iso) {
  const t = Date.parse(iso);
  if (isNaN(t)) return '';
  const sec = (Date.now() - t) / 1000;
  if (sec < 60) return '방금 전';
  if (sec < 3600) return Math.floor(sec / 60) + '분 전';
  if (sec < 86400) return Math.floor(sec / 3600) + '시간 전';
  if (sec < 86400 * 30) return Math.floor(sec / 86400) + '일 전';
  return new Date(t).toLocaleDateString('ko-KR');
}
const fullDate = iso => { const t = Date.parse(iso); return isNaN(t) ? '' : new Date(t).toLocaleString('ko-KR'); };

// ------------------------------------------------------------------ diff

function parseDiff(text) {
  const rows = [];
  let oldNo = 0, newNo = 0, remOld = 0, remNew = 0, add = 0, del = 0;
  for (const line of text.split('\n')) {
    if (remOld > 0 || remNew > 0) {
      const c = line[0], body = line.slice(1).replace(/\r$/, '');
      if (c === '+') { rows.push({ type: 'add', n: newNo++, text: body }); remNew--; add++; }
      else if (c === '-') { rows.push({ type: 'del', o: oldNo++, text: body }); remOld--; del++; }
      else if (c !== '\\') { rows.push({ type: 'ctx', o: oldNo++, n: newNo++, text: body }); remOld--; remNew--; }
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      oldNo = +m[1]; newNo = +m[3];
      remOld = m[2] === undefined ? 1 : +m[2];
      remNew = m[4] === undefined ? 1 : +m[4];
      rows.push({ type: 'hunk', text: line });
    } else if (/^(Binary files|Cannot display|GIT binary patch)/.test(line)) {
      rows.push({ type: 'note', text: line });
    }
  }
  return { rows, add, del };
}

const MAX_ROWS = 4000;
const NUM = 'w-10 px-1 text-right select-none align-top';
const CODE = 'px-3 whitespace-pre-wrap break-all align-top';

function diffTable(parsed, mode) {
  const rows = parsed.rows.slice(0, MAX_ROWS);
  const cut = parsed.rows.length > MAX_ROWS
    ? `<div class="px-space-md py-1 text-fg-muted text-body-compact">표시 한도(${MAX_ROWS}줄)를 넘어 나머지는 생략했습니다.</div>` : '';
  const span = mode === 'split' ? 4 : 3;
  const wide = t => `<tr><td colspan="${span}" class="px-3 py-0.5 bg-git-accent-subtle text-fg-muted select-none">${esc(t)}</td></tr>`;
  const empty = `<td class="${NUM} bg-canvas-subtle/20"></td><td class="${CODE} bg-canvas-subtle/10"></td>`;
  const delCell = r => `<td class="${NUM} text-diff-delete-text bg-diff-delete-bg font-bold">${r.o}</td><td class="${CODE} text-diff-delete-text bg-diff-delete-bg"><span class="inline-block w-3 font-bold select-none">-</span>${esc(r.text)}</td>`;
  const addCell = r => `<td class="${NUM} text-diff-add-text bg-diff-add-bg font-bold">${r.n}</td><td class="${CODE} text-diff-add-text bg-diff-add-bg"><span class="inline-block w-3 font-bold select-none">+</span>${esc(r.text)}</td>`;
  const numCell = n => `<td class="${NUM} text-fg-subtle bg-canvas-subtle/40">${n ?? ''}</td>`;
  const out = [];

  if (mode === 'split') {
    let dels = [], adds = [];
    const flush = () => {
      for (let i = 0; i < Math.max(dels.length, adds.length); i++)
        out.push(`<tr>${dels[i] ? delCell(dels[i]) : empty}${adds[i] ? addCell(adds[i]) : empty}</tr>`);
      dels = []; adds = [];
    };
    for (const r of rows) {
      if (r.type === 'del') dels.push(r);
      else if (r.type === 'add') adds.push(r);
      else {
        flush();
        if (r.type === 'ctx') {
          const code = `<td class="${CODE} text-fg-default"><span class="inline-block w-3"></span>${esc(r.text)}</td>`;
          out.push(`<tr class="hover:bg-canvas-subtle/50">${numCell(r.o)}${code}${numCell(r.n)}${code}</tr>`);
        } else out.push(wide(r.text));
      }
    }
    flush();
    return `<div class="diff-split"><table class="w-full border-collapse table-fixed font-code-compact text-code-compact">
      <colgroup><col class="w-10"><col class="diff-col-a"><col class="w-10"><col></colgroup>
      <thead><tr class="bg-canvas-subtle text-fg-muted text-[11px] select-none text-left">
        <th class="px-1 py-1 font-normal text-right">#</th><th class="px-3 py-1 font-semibold">이전</th>
        <th class="px-1 py-1 font-normal text-right">#</th><th class="px-3 py-1 font-semibold">변경 후</th>
      </tr></thead><tbody>${out.join('')}</tbody></table>
      <div class="diff-bar" data-split="diffSplit" data-min="10" data-max="80" data-off="40" role="separator" aria-orientation="vertical" title="끌어서 좌우 비율 조절 · 두 번 눌러 초기화"></div></div>${cut}`;
  }

  for (const r of rows) {
    if (r.type === 'ctx') out.push(`<tr class="hover:bg-canvas-subtle/50">${numCell(r.o)}${numCell(r.n)}<td class="${CODE} text-fg-default"><span class="inline-block w-3"></span>${esc(r.text)}</td></tr>`);
    else if (r.type === 'del') out.push(`<tr>${numCell(r.o)}${numCell('')}<td class="${CODE} text-diff-delete-text bg-diff-delete-bg"><span class="inline-block w-3 font-bold select-none">-</span>${esc(r.text)}</td></tr>`);
    else if (r.type === 'add') out.push(`<tr>${numCell('')}${numCell(r.n)}<td class="${CODE} text-diff-add-text bg-diff-add-bg"><span class="inline-block w-3 font-bold select-none">+</span>${esc(r.text)}</td></tr>`);
    else out.push(wide(r.text));
  }
  return `<table class="w-full border-collapse table-fixed font-code-compact text-code-compact">
    <colgroup><col class="w-10"><col class="w-10"><col></colgroup><tbody>${out.join('')}</tbody></table>${cut}`;
}

/** diff API 응답을 표시용 HTML과 +/- 줄 수로 바꾼다. */
function diffView(res) {
  const parsed = parseDiff(res.diff || '');
  const note = res.note ? `<div class="px-space-md py-1 bg-diff-modify-bg text-diff-modify-text text-body-compact">${esc(res.note)}</div>` : '';
  let html;
  if (parsed.rows.length) html = diffTable(parsed, S.diffMode);
  else if ((res.diff || '').trim()) html = `<pre class="p-space-md font-code-compact text-code-compact text-fg-muted whitespace-pre-wrap">${esc(res.diff)}</pre>`;
  else html = res.note ? '' : placeholder('표시할 변경 내용이 없습니다.');
  return { html: note + html, add: parsed.add, del: parsed.del };
}

const placeholder = text =>
  `<div class="h-full min-h-[160px] flex items-center justify-center text-fg-subtle text-body-compact p-space-xl text-center whitespace-pre-line">${esc(text)}</div>`;

const modeToggle = () => `
  <div class="flex items-center bg-canvas-inset p-0.5 rounded">
    ${[['split', '나란히 (Split)'], ['unified', '통합 (Unified)']].map(([m, label]) =>
    `<button type="button" data-act="mode" data-mode="${m}" class="px-2 py-0.5 font-label-sm text-label-sm rounded ${S.diffMode === m
      ? 'bg-canvas-default text-fg-default shadow-sm font-semibold' : 'text-fg-muted hover:text-fg-default'}">${label}</button>`).join('')}
  </div>`;

const countBadges = (add, del) => `
  <span class="px-1.5 bg-diff-add-bg text-diff-add-text font-bold rounded font-code-compact text-[11px]">+${add}</span>
  <span class="px-1.5 bg-diff-delete-bg text-diff-delete-text font-bold rounded font-code-compact text-[11px]">-${del}</span>`;

// ------------------------------------------------------------------ 셸

function applyTheme() {
  const dark = document.documentElement.classList.contains('dark');
  const btn = $('#theme-toggle');
  $('.theme-icon', btn).textContent = dark ? 'dark_mode' : 'light_mode';
  $('.theme-icon', btn).className = 'material-symbols-outlined text-[16px] theme-icon ' + (dark ? 'text-primary' : 'text-amber-500');
  $('.theme-label', btn).textContent = dark ? '다크' : '라이트';
  btn.title = dark ? '테마 전환: 라이트 모드로 변경' : '테마 전환: 다크 모드로 변경';
}

// 메뉴 필터: GIT/SVN 라벨을 누르면 그 VCS 전용 메뉴만 보인다. 공용 메뉴(작업 변경 사항 등)는 항상 보인다.
function applyVcsFilter() {
  document.querySelectorAll('.nav-item[data-vcs]').forEach(a => a.classList.toggle('vcs-off', !!S.vcs && a.dataset.vcs !== S.vcs));
  for (const v of ['git', 'svn']) {
    const b = $('#badge-' + v);
    b.classList.toggle('vcs-on', S.vcs === v);
    b.setAttribute('aria-pressed', String(S.vcs === v));
  }
}

function isNavHidden(page) { return [...document.querySelectorAll('.nav-item.vcs-off')].some(a => a.dataset.page === page); }

function setVcsFilter(vcs) {
  S.vcs = S.vcs === vcs ? null : vcs;   // 같은 라벨을 다시 누르면 전체 메뉴로 돌아간다
  store.set('vcs', S.vcs);
  applyVcsFilter();
  if (isNavHidden(location.hash.replace(/^#\//, ''))) location.hash = '#/changes';
}

function updateShell() {
  const st = S.status, git = st?.git, svn = st?.svn;
  // 열어 둔 작업 사본에 해당 VCS 가 없으면 필터를 풀어, 빈 메뉴만 남지 않게 한다
  if (st && S.vcs && !(S.vcs === 'git' ? git?.available : svn?.available)) { S.vcs = null; store.set('vcs', null); applyVcsFilter(); }
  $('#badge-git').classList.toggle('opacity-30', !git?.available);
  $('#badge-svn').classList.toggle('opacity-30', !svn?.available);
  $('#foot-git').textContent = git?.available ? `Git: ${git.branch || '(브랜치 없음)'}` : 'Git: -';
  $('#foot-svn').textContent = svn?.available ? 'r' + svn.revision : '-';
  const total = (git?.staged?.length || 0) + (git?.changes?.length || 0) + (svn?.changes?.length || 0);
  const badge = $('#nav-count');
  badge.textContent = total;
  badge.classList.toggle('hidden', !total);
  const conflicts = [...(git?.changes || []), ...(svn?.changes || [])].filter(c => c.status === 'C').length;
  $('#nav-conflicts').textContent = conflicts;
  $('#nav-conflicts').classList.toggle('hidden', !conflicts);
  const found = [git?.available && 'Git', svn?.available && 'SVN'].filter(Boolean);
  $('#sync-dot').className = 'w-2 h-2 rounded-full ' + (found.length ? 'bg-diff-add-text' : 'bg-fg-subtle');
  $('#sync-text').textContent = !st ? '경로를 열어 주세요' : found.length ? found.join(' + ') + ' 감지됨' : '작업 사본이 아닙니다';
  $('#sync-time').textContent = st ? '· 갱신 ' + new Date().toLocaleTimeString('ko-KR') : '';
}

async function refresh() {
  if (!S.path) return;
  try {
    S.status = await api('status', { path: S.path });
  } catch (e) {
    S.status = null;
    toast(e.message, 'err');
  }
  updateShell();
  if (S.page === 'changes') updateChanges();
  else if (S.page === 'branches') updateRefs();   // 상단 띠의 작업 트리 상태
  else if (S.page === 'stash') updateStash();
  else if (S.page === 'cli') updateCli();       // 프롬프트의 브랜치·리비전
}

/** 작업 상태와 현재 화면의 데이터를 서버에서 다시 읽는다. 상단 새로 고침과 조작 뒤 갱신에 쓴다. */
async function reloadPage() {
  await refresh();
  await PAGES[S.page].reload?.();
}

async function openPath(path) {
  path = path.trim().replace(/^"|"$/g, '');
  if (!path) return;
  S.path = path;
  S.sel = null; S.svnPick = {}; S.fold = {};
  S.log = { git: newLog(), svn: newLog() };
  S.locks = newLocks(); S.refs = newRefs(); S.stash = newStash(); S.merge = newMerge();
  store.set('path', path);
  closeRecent();
  await refresh();
  if (S.status) recentApi({ add: [S.status.path] });   // 실제로 열린 폴더만 기억한다
  route();
}

// ------------------------------------------------------------------ 최근에 연 경로
// 목록은 서버가 파일로 기억한다. 브라우저 저장소는 주소(포트)마다 따로라서 exe 가 다른 포트를 잡으면 비어 보인다.

const samePath = (a, b) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

async function recentApi(body) {
  try { S.recent.items = (await api('recent', null, body)).items; }
  catch { return false; }   // 목록을 못 읽어도 경로를 여는 데는 지장이 없다
  drawRecent();
  return true;
}

function recentRows() {
  const q = S.recent.q.toLowerCase();
  return S.recent.items.filter(p => p.toLowerCase().includes(q));
}

function drawRecent() {
  const RC = S.recent, menu = $('#recent-menu'), rows = recentRows();
  // 글자를 쳐서 걸렀는데 맞는 경로가 없으면 닫아 둔다. ▼ 로 연 빈 목록에는 안내문을 보인다
  const show = RC.open && (rows.length > 0 || !RC.q);
  menu.classList.toggle('hidden', !show);
  $('#path').setAttribute('aria-expanded', show);
  if (!show) return;
  RC.hi = Math.min(RC.hi, rows.length - 1);
  menu.innerHTML = rows.map((p, i) => `
    <div class="recent-row font-code-compact text-code-compact${i === RC.hi ? ' hi' : ''}${samePath(p, S.path) ? ' cur' : ''}"
         role="option" aria-selected="${i === RC.hi}" data-act="recent-open" data-path="${esc(p)}" title="${esc(p)}">
      ${icon(samePath(p, S.path) ? 'check' : 'folder', 'text-[14px] shrink-0')}
      <span class="truncate flex-1">${esc(p)}</span>
      <button type="button" tabindex="-1" data-act="recent-remove" data-path="${esc(p)}" title="목록에서 지우기" class="recent-x shrink-0">${icon('close', 'text-[14px]')}</button>
    </div>`).join('') || '<div class="recent-empty">최근에 연 경로가 없습니다.</div>';
  $('.hi', menu)?.scrollIntoView({ block: 'nearest' });
}

function openRecent(q = '', hi = -1) { Object.assign(S.recent, { open: true, q, hi }); drawRecent(); }
function closeRecent() { S.recent.open = false; drawRecent(); }

function recentKey(e) {
  const RC = S.recent, shown = !$('#recent-menu').classList.contains('hidden');
  if (e.isComposing) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    if (!shown) return openRecent('', step > 0 ? 0 : S.recent.items.length - 1);   // 닫혀 있으면 전체 목록을 연다
    const count = recentRows().length;
    if (count) { RC.hi = (Math.max(RC.hi, step > 0 ? -1 : 0) + step + count) % count; drawRecent(); }
  } else if (e.key === 'Enter' && shown && RC.hi >= 0) {
    e.preventDefault();   // 고른 줄을 연다. 고른 줄이 없으면 입력한 경로 그대로 제출된다
    pickRecent(recentRows()[RC.hi]);
  } else if (e.key === 'Escape' && shown) {
    e.preventDefault();
    closeRecent();
  } else if (e.key === 'Tab') closeRecent();
}

function pickRecent(path) {
  $('#path').value = path;
  openPath(path);
}

function route() {
  const name = location.hash.replace(/^#\//, '');
  if (isNavHidden(name)) { location.hash = '#/changes'; return; }   // 필터로 가려진 메뉴 주소로 오면 작업 변경 사항으로
  S.page = PAGES[name] ? name : 'changes';
  document.querySelectorAll('.nav-item').forEach(a => a.classList.toggle('active', a.dataset.page === S.page));
  closeNav();
  const page = PAGES[S.page];
  if (page.sample) renderSample(S.page); else page.render();
  window.scrollTo(0, 0);
}

function closeNav() {
  $('#sidebar').classList.add('-translate-x-full');
  $('#nav-backdrop').classList.add('hidden');
}

async function renderSample(name) {
  const host = $('#page');
  try {
    const res = await fetch(`pages/${name}.html`);
    if (!res.ok) throw new Error('시안 페이지를 찾을 수 없습니다: ' + name);
    const html = await res.text();
    if (S.page !== name) return;
    host.innerHTML = html;
    const banner = document.createElement('div');
    banner.className = 'sample-banner';
    banner.innerHTML = icon('science', 'text-[15px]') + '<span>시안 화면입니다. 표시된 값은 샘플이며 아직 실제 저장소와 연동되지 않았습니다.</span>';
    $('main', host)?.prepend(banner);
  } catch (e) {
    host.innerHTML = `<main class="pt-12">${placeholder(e.message)}</main>`;
  }
}

// ------------------------------------------------------------------ 작업 변경 사항

const svnPicked = c => S.svnPick[c.path] ?? c.status !== '?';
const svnPicks = () => (S.status?.svn?.changes || []).filter(svnPicked).map(c => c.path);

function renderChanges() {
  $('#page').innerHTML = `
<main class="relative pt-12 bg-canvas-default min-h-screen w-full"><div class="flex flex-col w-full min-h-[calc(100vh-48px)]">
  <div class="bg-canvas-subtle px-space-md py-space-sm flex flex-wrap items-center justify-between gap-y-space-sm border-b border-border-muted">
    <div class="flex items-center gap-space-md flex-wrap">
      <div class="flex items-center gap-space-xs">
        <span class="font-headline-md text-headline-md text-fg-default font-semibold">작업 변경 사항</span>
        <span class="text-fg-muted font-body-compact text-body-compact">(Working Changes)</span>
      </div>
      <div id="chg-badges" class="flex items-center gap-space-xs flex-wrap"></div>
    </div>
    <div class="flex items-center gap-space-xs">
      <button type="button" data-act="stage-all" class="h-7 px-2.5 bg-canvas-default hover:bg-canvas-inset text-fg-default rounded font-label-sm text-label-sm shadow-sm flex items-center gap-1 transition-colors">
        ${icon('check_circle', 'text-[14px] text-tertiary')} 모두 스테이징</button>
      <button type="button" data-act="refresh" title="작업트리 새로고침" class="h-7 w-7 flex items-center justify-center bg-canvas-default hover:bg-canvas-inset text-fg-muted rounded shadow-sm">
        ${icon('sync', 'text-[16px]')}</button>
    </div>
  </div>

  <div id="chg-split" class="hsplit w-full flex-1 bg-canvas-default">
    <div class="hsplit-a bg-canvas-subtle/60 flex flex-col justify-between border-r border-border-muted min-w-0">
      <div class="flex flex-col min-w-0">
        <div class="p-space-sm bg-canvas-subtle">
          <div class="relative flex items-center w-full">
            ${icon('search', 'absolute left-2 text-fg-subtle text-[15px]')}
            <input id="chg-filter" type="text" value="${esc(S.filter)}" placeholder="변경된 파일명 또는 경로 필터..."
              class="w-full h-7 pl-7 pr-10 rounded bg-canvas-default text-fg-default font-body-compact text-body-compact focus:outline-none focus:ring-1 focus:ring-primary-container shadow-inner">
            <span id="chg-total" class="absolute right-2 text-[10px] font-code-meta text-fg-subtle"></span>
          </div>
        </div>
        <div id="chg-list" class="flex flex-col"></div>
      </div>
      <div id="chg-foot" class="p-space-sm bg-canvas-subtle mt-space-sm flex flex-col gap-1 text-[11px] font-code-compact text-fg-subtle"></div>
    </div>

    <div class="hsplit-bar over" data-split="chgSplit" data-min="12" data-max="70" role="separator" aria-orientation="vertical" title="끌어서 너비 조절 · 두 번 눌러 초기화"></div>
    <div class="hsplit-b flex flex-col bg-canvas-default min-w-0">
      <div id="chg-diffbar" class="bg-canvas-subtle px-space-md py-2 flex flex-wrap items-center justify-between gap-2 border-b border-border-muted"></div>
      <div id="chg-diff" class="flex-1 overflow-auto bg-canvas-default leading-5 select-text max-h-[calc(100vh-290px)] min-h-[240px]"></div>
    </div>
  </div>

  <div class="bg-canvas-subtle p-space-md shadow-md border-t border-border-default sticky bottom-0">
    <div class="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-space-md items-start">
      <div class="lg:col-span-7 flex flex-col gap-1.5">
        <label for="chg-msg" class="font-headline-sm text-headline-sm text-fg-default font-semibold flex items-center gap-1.5">
          ${icon('edit_note', 'text-[16px] text-primary')} 통합 커밋 &amp; SVN 제출 메시지</label>
        <textarea id="chg-msg" rows="3" placeholder="커밋 메시지 (Ctrl+Enter 로 통합 커밋)"
          class="w-full p-2 bg-canvas-default text-fg-default font-code-compact text-code-compact rounded shadow-sm focus:outline-none focus:ring-2 focus:ring-primary-container leading-relaxed resize-none"></textarea>
      </div>
      <div class="lg:col-span-5 flex flex-col justify-between h-full gap-2">
        <div id="chg-targets" class="grid grid-cols-2 gap-2 bg-canvas-default p-2 rounded shadow-inner"></div>
        <div class="flex items-center gap-space-sm pt-1">
          <button type="button" data-act="commit" class="flex-1 h-9 bg-primary-container hover:bg-primary text-canvas-default font-label-sm text-label-sm font-semibold rounded shadow flex items-center justify-center gap-2 transition-colors">
            ${icon('rocket_launch', 'text-[17px]')} 통합 커밋 &amp; SVN 제출</button>
          <button type="button" data-act="commit-git" title="SVN 에는 제출하지 않고 로컬 Git 에만 커밋합니다"
            class="h-9 px-3 bg-canvas-default hover:bg-canvas-inset text-fg-default font-label-sm text-label-sm rounded shadow-sm flex items-center gap-1 shrink-0 transition-colors">
            ${icon('call_split', 'text-[15px] text-fg-muted')} Git 로컬만 커밋</button>
        </div>
      </div>
    </div>
  </div>
</div></main>`;
  $('#chg-msg').value = store.get('draft', '');
  updateChanges();
}

// 접힘 여부. 필터로 찾는 중에는 결과가 가려지지 않게 모두 펼친다
const folded = key => !S.filter && !!S.fold[key];
const foldIcon = (shut, cls = '') => icon('expand_more', `fold-ic ${shut ? 'shut' : ''} text-[14px] ${cls}`);

/** 변경 항목을 폴더 트리로 묶는다. 노드: { dirs: Map(폴더 이름 → 노드), files: [항목], count: 하위 항목 수 } */
function buildTree(items) {
  const root = { dirs: new Map(), files: [], count: 0 };
  for (const c of items) {
    let node = root;
    for (const name of c.path.split('/').slice(0, -1)) {
      if (!node.dirs.has(name)) node.dirs.set(name, { dirs: new Map(), files: [], count: 0 });
      node = node.dirs.get(name);
      node.count++;
    }
    node.files.push(c);
  }
  return root;
}

function treeRows(node, base, depth, opts) {
  let html = '';
  for (let [name, dir] of node.dirs) {
    // 하위 폴더 하나만 가진 폴더는 한 줄로 합친다 (Src/Tools/Bundle)
    while (!dir.files.length && dir.dirs.size === 1) {
      const [sub, next] = dir.dirs.entries().next().value;
      name += '/' + sub; dir = next;
    }
    const path = base + name, key = `${opts.scm}|${opts.group}|${path}`, shut = folded(key);
    html += `
  <div class="flex items-center gap-1 h-7 pr-space-md cursor-pointer select-none border-l-[3px] border-transparent hover:bg-canvas-inset text-fg-muted" style="padding-left:calc(.5rem + ${depth * 14}px)"
    data-act="fold" data-key="${esc(key)}" title="${esc(path)}/ · 눌러서 접기 / 펴기">
    ${foldIcon(shut)}${icon('folder', 'text-[14px]')}
    <span class="font-code-body text-code-body truncate">${esc(name)}</span>
    <span class="ml-auto pl-1 font-code-compact text-[10px] text-fg-subtle shrink-0">${dir.count}</span>
  </div>` + (shut ? '' : treeRows(dir, path + '/', depth + 1, opts));
  }
  return html + node.files.map(c => fileRow(opts.scm, opts.group, c, depth)).join('');
}

function fileRow(scm, group, c, depth = 0) {
  const sel = S.sel && S.sel.scm === scm && S.sel.file === c.path && !!S.sel.staged === (group === 'staged');
  const data = `data-scm="${scm}" data-file="${esc(c.path)}" data-staged="${group === 'staged' ? 1 : 0}" data-untracked="${c.untracked ? 1 : 0}"`;
  const hoverBtn = (actName, ic, title) =>
    `<button type="button" data-act="${actName}" title="${title}" class="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 hover:bg-canvas-subtle rounded text-fg-muted hover:text-fg-default">${icon(ic, 'text-[13px]')}</button>`;
  let lead, buttons;
  if (group === 'staged') {
    lead = `<button type="button" data-act="unstage" title="언스테이지" class="w-3.5 h-3.5 rounded bg-primary-container text-canvas-default flex items-center justify-center text-[10px] shrink-0">✓</button>`;
    buttons = hoverBtn('unstage', 'remove', '언스테이지');
  } else if (scm === 'git') {
    lead = `<input type="checkbox" data-act="stage" title="스테이지에 추가" class="w-3.5 h-3.5 rounded shrink-0">`;
    buttons = hoverBtn('discard', 'undo', '변경 사항 폐기') + hoverBtn('stage', 'add', '스테이지에 추가');
  } else {
    lead = `<input type="checkbox" data-act="pick" title="커밋 대상에 포함" ${svnPicked(c) ? 'checked' : ''} class="w-3.5 h-3.5 rounded shrink-0">`;
    buttons = hoverBtn('revert', 'undo', '되돌리기 (revert)') + (c.status === '?' ? hoverBtn('svnadd', 'add', 'SVN 에 추가 (add)') : '');
  }
  const gone = c.status === 'D' || c.status === '!';
  const note = STATUS_NOTE[c.status] ? `<span class="text-fg-subtle">${STATUS_NOTE[c.status]}</span>` : '';
  return `
  <div class="group flex items-center justify-between h-7 px-space-md cursor-pointer transition-colors border-l-[3px] ${sel
      ? 'bg-canvas-inset border-primary-container' : 'border-transparent hover:bg-canvas-inset'}" style="padding-left:calc(.5rem + ${depth * 14}px)" data-act="select" ${data}>
    <div class="flex items-center gap-1.5 min-w-0">
      ${lead}${c.locked ? icon('lock', 'text-svn-accent text-[14px]') : ''}${statusLetter(c.status)}
      <span title="${esc(c.path)}" class="font-code-body text-code-body truncate ${gone ? 'text-fg-muted line-through' : c.untracked ? 'text-fg-muted' : 'text-fg-default'} ${sel ? 'font-medium' : ''}">${esc(c.path.split('/').pop())}${c.dir ? '/' : ''}</span>
    </div>
    <div class="flex items-center gap-1 font-code-compact text-[10px] shrink-0 pl-1">${note}${buttons}</div>
  </div>`;
}

function category(title, items, opts) {
  const { scm, group, accent, action } = opts;
  const head = accent
    ? ['bg-svn-accent-subtle/50', 'text-svn-accent', 'bg-svn-accent text-canvas-default']
    : ['bg-canvas-inset/60', 'text-fg-default', group === 'staged' ? 'bg-primary-fixed text-primary' : 'bg-canvas-subtle text-fg-muted'];
  const key = `${scm}|${group}|`, shut = folded(key);
  return `
  <div class="py-space-xs">
    <div class="px-space-md py-1 flex items-center justify-between cursor-pointer select-none ${head[0]}" data-act="fold" data-key="${key}" title="눌러서 접기 / 펴기">
      <div class="flex items-center gap-1.5 min-w-0">
        ${foldIcon(shut, accent ? 'text-svn-accent' : 'text-fg-muted')}
        <span class="font-section-title text-section-title uppercase font-semibold truncate ${head[1]}">${title}</span>
        <span class="px-1.5 rounded-full font-code-compact text-[10px] font-bold ${head[2]}">${items.length}</span>
      </div>
      ${action || ''}
    </div>
    ${shut ? '' : items.length ? treeRows(buildTree(items), '', 0, opts)
      : `<div class="px-space-md py-1.5 text-fg-subtle text-body-compact">변경 사항이 없습니다</div>`}
  </div>`;
}

function updateChanges() {
  if (!$('#chg-list')) return;
  const st = S.status, git = st?.git, svn = st?.svn;
  const match = c => !S.filter || c.path.toLowerCase().includes(S.filter.toLowerCase());
  const staged = (git?.staged || []).filter(match);
  const unstaged = (git?.changes || []).filter(match);
  const svnChanges = (svn?.changes || []).filter(match);
  const link = (actName, label, cls = 'text-primary') =>
    `<button type="button" data-act="${actName}" class="text-[11px] font-label-sm hover:underline shrink-0 ${cls}">${label}</button>`;

  // 상단 배지
  const badges = [];
  if (git?.available && svn?.available) badges.push(`<span class="inline-flex items-center gap-1 px-space-sm py-0.5 rounded bg-diff-add-bg text-diff-add-text font-label-sm text-label-sm"><span class="w-1.5 h-1.5 rounded-full bg-diff-add-text"></span>듀얼 VCS 감지 활성</span>`);
  if (git?.available) badges.push(`<span class="inline-flex items-center gap-1 px-space-sm py-0.5 rounded bg-primary-fixed text-primary font-code-compact text-code-compact">${icon('alt_route', 'text-[12px]')} Git ${git.staged.length + git.changes.length} (스테이징 ${git.staged.length} / 언스테이징 ${git.changes.length})</span>`);
  if (svn?.available) badges.push(`<span class="inline-flex items-center gap-1 px-space-sm py-0.5 rounded bg-svn-accent-subtle text-svn-accent font-code-compact text-code-compact">${icon('commit', 'text-[12px]')} SVN 변경 ${svn.changes.length}</span>`);
  $('#chg-badges').innerHTML = badges.join('');
  $('#chg-total').textContent = (staged.length + unstaged.length + svnChanges.length) + '개';

  // 목록
  const notice = text => `<div class="m-space-sm px-space-md py-2 rounded border-l-4 border-primary-container bg-canvas-default text-fg-muted text-body-compact">${text}</div>`;
  let list = '';
  if (!S.path) list = notice('상단에 작업 사본 경로를 입력하고 <b>열기</b>를 누르세요.');
  else if (!st) list = notice('저장소 상태를 읽지 못했습니다.');
  else {
    list += git.available
      ? category('Git 스테이지된 변경 사항', staged, { scm: 'git', group: 'staged', action: link('unstage-all', '모두 언스테이지') })
        + category('Git 언스테이지된 변경', unstaged, { scm: 'git', group: 'changes', action: link('stage-all', '전체 추가') })
      : notice('이 폴더는 Git 작업 사본이 아닙니다.');
    list += svn.available
      ? category('SVN 로컬 작업 복사본', svnChanges, { scm: 'svn', group: 'changes', accent: true, action: link('pick-all', '전체 선택/해제', 'text-svn-accent') })
      : notice('이 폴더는 SVN 작업 사본이 아닙니다.');
  }
  $('#chg-list').innerHTML = list;

  $('#chg-foot').innerHTML = st ? `
    <div class="flex justify-between gap-2"><span class="truncate">Git: ${git.available ? esc(`${git.head || '커밋 없음'} (${git.branch})`) : '-'}</span>
    <span class="shrink-0">SVN: ${svn.available ? 'r' + esc(svn.revision) : '-'}</span></div>
    ${svn.available ? `<div class="truncate" title="${esc(svn.url)}">${esc(svn.url)}</div>` : ''}` : '';

  // 커밋 대상
  const target = (key, on, dot, name, detail, enabled) => `
    <label class="flex items-start gap-2 p-1.5 rounded transition-colors ${enabled ? 'cursor-pointer hover:bg-canvas-subtle' : 'opacity-40'}">
      <input type="checkbox" data-act="target" data-key="${key}" ${on && enabled ? 'checked' : ''} ${enabled ? '' : 'disabled'} class="mt-0.5 rounded w-4 h-4">
      <div class="flex flex-col min-w-0">
        <span class="font-label-sm text-label-sm font-semibold text-fg-default flex items-center gap-1"><span class="w-2 h-2 rounded-full ${dot}"></span>${name}</span>
        <span class="text-[11px] font-code-compact text-fg-muted truncate">${detail}</span>
      </div></label>`;
  $('#chg-targets').innerHTML =
    target('targetGit', S.targetGit, 'bg-primary-container', 'Git 대상',
      git?.available ? `브랜치: <strong class="text-fg-default">${esc(git.branch)}</strong> · 스테이징 ${git.staged.length}개` : '작업 사본 아님', !!git?.available)
    + target('targetSvn', S.targetSvn, 'bg-svn-accent', 'SVN 대상',
      svn?.available ? `commit: <strong class="text-fg-default">${esc(svn.relUrl || svn.url)}</strong> · 선택 ${svnPicks().length}개` : '작업 사본 아님', !!svn?.available);

  // 선택한 파일이 사라졌으면 선택 해제
  if (S.sel) {
    const pool = S.sel.scm === 'svn' ? svn?.changes : S.sel.staged ? git?.staged : git?.changes;
    if (!(pool || []).some(c => c.path === S.sel.file)) S.sel = null;
  }
  // 선택이 없으면 첫 변경 파일을 보여준다
  if (!S.sel && st) {
    const first = (scm, isStaged, items) => items?.[0] && { scm, file: items[0].path, staged: isStaged, untracked: !!items[0].untracked };
    S.sel = first('git', true, git.staged) || first('git', false, git.changes) || first('svn', false, svn.changes) || null;
    if (S.sel) return updateChanges();
  }
  loadDiff();
}

let diffSeq = 0;
async function loadDiff() {
  const bar = $('#chg-diffbar'), box = $('#chg-diff');
  if (!bar) return;
  const sel = S.sel;
  if (!sel) {
    bar.innerHTML = `<span class="text-fg-muted text-body-compact">파일을 선택하면 변경 내용이 표시됩니다</span>${modeToggle()}`;
    box.innerHTML = placeholder('왼쪽 목록에서 파일을 선택하세요.');
    return;
  }
  const seq = ++diffSeq;
  let view;
  try {
    view = diffView(await api('diff', {
      path: S.path, scm: sel.scm, file: sel.file, staged: sel.staged ? 1 : 0, untracked: sel.untracked ? 1 : 0,
    }));
  } catch (e) {
    view = { html: placeholder(e.message), add: 0, del: 0 };
  }
  if (seq !== diffSeq || !$('#chg-diffbar')) return;
  const source = sel.scm === 'svn' ? 'SVN: 작업 사본 ⇄ BASE' : sel.staged ? 'Git: 스테이징됨 ⇄ HEAD' : 'Git: 작업 트리 ⇄ 인덱스';
  bar.innerHTML = `
    <div class="flex items-center gap-space-sm min-w-0 flex-wrap">
      <span class="font-code-body text-code-body font-semibold text-fg-default flex items-center gap-1 min-w-0">
        ${icon('description', 'text-[17px] text-tertiary')}<span class="truncate">${esc(sel.file)}</span></span>
      <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-code-compact ${sel.scm === 'svn' ? 'bg-svn-accent-subtle text-svn-accent' : 'bg-canvas-inset text-fg-muted'}">${source}</span>
      ${countBadges(view.add, view.del)}
    </div>
    <div class="flex items-center gap-space-xs">${modeToggle()}
      <button type="button" data-act="restore-sel" class="h-6 px-2 bg-canvas-default hover:bg-diff-delete-bg text-diff-delete-text rounded text-[11px] font-label-sm shadow-sm flex items-center gap-1 ${sel.staged ? 'hidden' : ''}">
        ${icon('replay', 'text-[13px]')} 복원</button>
    </div>`;
  box.innerHTML = view.html;
}

// 조작 --------------------------------------------------------------

function discardGit(files) {
  if (!confirm(`다음 Git 변경 사항을 폐기합니다. 되돌릴 수 없습니다.\n\n${files.join('\n')}`)) return;
  act(() => op('git', 'discard', files), '변경 사항을 폐기했습니다.');
}

function revertSvn(files) {
  const changes = S.status.svn.changes;
  const hasNew = files.some(f => changes.find(c => c.path === f)?.status === '?');
  const extra = hasNew ? '\n\n버전 관리되지 않는 파일은 디스크에서 삭제됩니다.' : '';
  if (!confirm(`다음 SVN 변경 사항을 되돌립니다(revert). 되돌릴 수 없습니다.${extra}\n\n${files.join('\n')}`)) return;
  act(() => op('svn', 'revert', files), '되돌렸습니다.');
}

async function commit(gitOnly) {
  const st = S.status;
  if (!st) return toast('먼저 작업 사본 경로를 여세요.', 'err');
  const message = $('#chg-msg').value.trim();
  if (!message) { $('#chg-msg').focus(); return toast('커밋 메시지를 입력하세요.', 'err'); }
  const doGit = st.git.available && (gitOnly || S.targetGit) && st.git.staged.length > 0;
  const picks = svnPicks();
  const doSvn = !gitOnly && st.svn.available && S.targetSvn && picks.length > 0;
  if (!doGit && !doSvn) return toast(gitOnly ? '스테이징된 Git 변경이 없습니다.' : '커밋할 대상이 없습니다. Git 은 스테이징, SVN 은 체크박스로 대상을 고르세요.', 'err');

  const plan = [];
  if (doGit) plan.push(`Git: 스테이징된 ${st.git.staged.length}개 파일 → ${st.git.branch} 에 커밋`);
  if (doSvn) plan.push(`SVN: 선택한 ${picks.length}개 파일 → ${st.svn.url} 에 제출 (서버에 즉시 반영)`);
  if (!confirm(plan.join('\n') + '\n\n진행할까요?')) return;

  await act(async () => {
    const done = [];
    if (doGit) { await op('git', 'commit', null, message); done.push('Git 커밋 완료'); }
    if (doSvn) {
      try {
        const res = await op('svn', 'commit', picks, message);
        done.push((res.output.match(/[^\n]*\d+[^\n]*$/) || ['SVN 제출 완료'])[0].trim());
      } catch (e) {
        throw new Error((done.length ? done.join('\n') + '\n' : '') + 'SVN 제출 실패: ' + e.message);
      }
    }
    $('#chg-msg').value = '';
    store.set('draft', '');
    S.log = { git: newLog(), svn: newLog() };
    return done.join('\n');
  }, text => text);
}

// ------------------------------------------------------------------ 로그 (Git / SVN)

const LOG_META = {
  git: { title: 'Git 커밋 그래프 & 히스토리', tag: 'COMMIT', tagCls: 'bg-git-accent-subtle text-primary-container border-git-accent-border', pill: 'bg-canvas-inset text-fg-muted' },
  svn: { title: 'SVN 커밋 리비전', tag: 'SVN Revision', tagCls: 'bg-svn-accent-subtle text-svn-accent border-svn-accent-border', pill: 'bg-svn-accent-subtle text-svn-accent' },
};

function renderLog(scm) {
  const L = S.log[scm], meta = LOG_META[scm];
  $('#page').innerHTML = `
<main class="relative pt-12 bg-surface min-h-screen w-full"><div id="log-split" class="p-space-md hsplit top">
  <section class="hsplit-a bg-canvas-default border border-border-default rounded-lg flex flex-col min-w-0">
    <div class="px-space-md py-2 flex items-center justify-between gap-2 border-b border-border-muted">
      <div class="flex items-center gap-1.5 min-w-0">
        ${icon('timeline', `text-[18px] ${scm === 'svn' ? 'text-svn-accent' : 'text-primary'}`)}
        <span class="font-headline-sm text-headline-sm font-semibold truncate">${meta.title}</span>
        <span id="log-count" class="px-1.5 rounded bg-canvas-inset text-fg-muted font-code-compact text-[11px] shrink-0"></span>
        ${scm === 'git' ? `<select id="log-ref" title="이 브랜치·태그의 커밋 히스토리 보기" class="h-7 max-w-[220px] px-2 rounded bg-canvas-default text-fg-default font-code-compact text-[11px] border border-border-default focus:outline-none focus:ring-1 focus:ring-primary-container"></select>` : ''}
      </div>
      <button type="button" data-act="log-reload" title="새로고침" class="p-1 text-fg-muted hover:text-fg-default hover:bg-canvas-inset rounded">${icon('refresh', 'text-[16px]')}</button>
    </div>
    <div class="p-space-sm border-b border-border-muted">
      <div class="relative flex items-center">
        ${icon('search', 'absolute left-2 text-fg-subtle text-[15px]')}
        <input id="log-filter" type="text" value="${esc(L.q)}" placeholder="${scm === 'svn' ? '리비전, 작성자, 메시지 검색' : '해시, 작성자, 메시지 검색'}"
          class="w-full h-7 pl-7 pr-2 rounded bg-canvas-default text-fg-default font-body-compact text-body-compact focus:outline-none focus:ring-1 focus:ring-primary-container">
      </div>
    </div>
    <div id="log-list" class="max-h-[calc(100vh-190px)] overflow-y-auto"></div>
  </section>
  <div class="hsplit-bar" data-split="logSplit" data-min="15" data-max="75" role="separator" aria-orientation="vertical" title="끌어서 너비 조절 · 두 번 눌러 초기화"></div>
  <section id="log-detail" class="hsplit-b vsplit min-w-0"></section>
</div></main>`;
  updateLogList(scm);
  updateLogDetail(scm);
  if (scm === 'git') drawLogRef();
  if (!L.items && !L.error) loadLog(scm);
}

async function loadLog(scm) {
  const L = S.log[scm];
  if (!S.path) { L.error = '먼저 작업 사본 경로를 여세요.'; return updateLogList(scm); }
  L.error = null; L.loading = true;
  updateLogList(scm);
  try {
    L.items = (await api('log', { path: S.path, scm, limit: L.limit, ref: L.ref || '' })).items;
  } catch (e) {
    L.error = e.message;
  }
  L.loading = false;
  if (S.page !== scm + 'log') return;
  updateLogList(scm);
  if (!L.sel && L.items?.length) selectCommit(scm, L.items[0].rev);
  if (scm === 'git') loadLogRefs();
}

// 히스토리 화면의 브랜치 선택 목록: 서버의 refs 로 채운다
async function loadLogRefs() {
  const L = S.log.git;
  try { L.refs = await api('refs', { path: S.path }); }
  catch { L.refs = null; }
  drawLogRef();
}

function drawLogRef() {
  const sel = $('#log-ref');
  if (!sel) return;
  const L = S.log.git, refs = L.refs || { local: [], remote: [], tags: [] };
  const all = [...refs.local, ...refs.remote, ...refs.tags];
  const opt = (value, label) => `<option value="${esc(value)}"${L.ref === value ? ' selected' : ''}>${esc(label)}</option>`;
  const group = (label, list) => list.length ? `<optgroup label="${label}">${list.map(r => opt(r.ref, r.name)).join('')}</optgroup>` : '';
  // 목록에 없는 ref(방금 지워진 브랜치 등)도 선택된 채로 보이게 한다
  const extra = L.ref && !['', '--all'].includes(L.ref) && !all.some(r => r.ref === L.ref)
    ? opt(L.ref, L.ref.replace(/^refs\/[^/]+\//, '')) : '';
  sel.innerHTML = opt('', '현재 HEAD') + opt('--all', '모든 브랜치 (--all)')
    + group('로컬 브랜치', refs.local) + group('원격 브랜치', refs.remote) + group('태그', refs.tags) + extra;
}

// 브랜치를 바꾸면 선택·파일·diff 를 비우고 그 ref 의 로그를 다시 받는다
function setLogRef(ref) {
  const L = S.log.git;
  Object.assign(L, { ref, items: null, sel: null, files: null, file: null, diff: null, error: null, limit: 100 });
  updateLogList('git');
  updateLogDetail('git');
  loadLog('git');
}

function updateLogList(scm) {
  const box = $('#log-list');
  if (!box) return;
  const L = S.log[scm], meta = LOG_META[scm];
  if (L.error) { box.innerHTML = placeholder(L.error); return; }
  if (!L.items) { box.innerHTML = placeholder('로그를 불러오는 중...'); return; }
  const q = L.q.toLowerCase();
  const items = L.items.filter(it => !q || `${it.label} ${it.rev} ${it.author} ${it.message}`.toLowerCase().includes(q));
  $('#log-count').textContent = `${items.length}건 표시`;
  if (!items.length) { box.innerHTML = placeholder(L.items.length ? '검색 결과가 없습니다.' : '커밋이 없습니다.'); return; }
  const refs = it => (it.refs || '').split(', ').filter(Boolean).map(r =>
    `<span class="px-1 rounded border border-git-accent-border bg-git-accent-subtle text-primary-container font-code-compact text-[10px]">${esc(r.replace('HEAD -> ', ''))}</span>`).join('');
  box.innerHTML = items.map(it => `
    <div class="log-item ${scm} pl-10 pr-space-md py-2 cursor-pointer border-b border-border-muted border-l-[3px] ${L.sel === it.rev
      ? 'bg-canvas-inset border-l-primary-container' : 'border-l-transparent hover:bg-canvas-subtle'}" data-act="log-select" data-rev="${esc(it.rev)}">
      <span class="log-dot"></span>
      <div class="flex items-start justify-between gap-2">
        <span class="font-body-default text-body-default font-semibold text-fg-default break-words min-w-0">${esc(it.message.split('\n')[0] || '(메시지 없음)')}</span>
        <span class="text-fg-subtle font-code-compact text-[11px] shrink-0" title="${esc(fullDate(it.date))}">${esc(timeAgo(it.date))}</span>
      </div>
      <div class="flex items-center gap-1.5 mt-1 flex-wrap text-body-compact text-fg-muted">
        <span>${esc(it.author)}</span>
        <span class="px-1.5 rounded font-code-compact text-[11px] ${meta.pill}">${esc(it.label)}</span>${refs(it)}
      </div>
    </div>`).join('')
    + (L.items.length >= L.limit ? `<button type="button" data-act="log-more" class="w-full py-2 text-primary text-body-compact hover:bg-canvas-subtle">더 불러오기</button>` : '');
}

async function selectCommit(scm, rev) {
  const L = S.log[scm];
  L.sel = rev; L.files = null; L.file = null; L.diff = null;
  updateLogList(scm);
  updateLogDetail(scm);
  try {
    const files = (await api('commit', { path: S.path, scm, rev })).files;
    if (L.sel !== rev) return;
    L.files = files;
    updateLogDetail(scm);
    if (files.length) selectLogFile(scm, files[0].path);
  } catch (e) {
    if (L.sel !== rev) return;
    L.files = []; L.filesError = e.message;
    updateLogDetail(scm);
  }
}

async function selectLogFile(scm, file) {
  const L = S.log[scm], rev = L.sel;
  L.file = file; L.diff = null;
  updateLogDetail(scm);
  let res;
  try { res = await api('commitdiff', { path: S.path, scm, rev, file }); }
  catch (e) { res = { diff: '', note: e.message }; }
  if (L.sel !== rev || L.file !== file) return;
  L.diff = res;
  updateLogDetail(scm);
}

function updateLogDetail(scm) {
  const box = $('#log-detail');
  if (!box) return;
  const L = S.log[scm], meta = LOG_META[scm];
  const it = L.items?.find(x => x.rev === L.sel);
  const card = 'bg-canvas-default border border-border-default rounded-lg';
  if (!it) { box.innerHTML = `<div class="${card}">${placeholder('왼쪽에서 커밋을 선택하세요.')}</div>`; return; }
  const [subject, ...rest] = it.message.split('\n');
  const body = rest.join('\n').trim();

  const files = L.files === null ? placeholder('변경 파일을 불러오는 중...')
    : !L.files.length ? placeholder(L.filesError || '변경된 파일이 없습니다. (병합 커밋일 수 있습니다)')
      : L.files.map(f => `
        <div class="flex items-center gap-2 h-8 px-space-md cursor-pointer border-b border-border-muted border-l-[3px] ${L.file === f.path
          ? 'bg-canvas-inset border-l-primary-container' : 'border-l-transparent hover:bg-canvas-subtle'}" data-act="log-file" data-file="${esc(f.path)}">
          <span class="w-5 h-5 rounded flex items-center justify-center bg-canvas-inset">${statusLetter(f.status)}</span>
          <span class="font-code-body text-code-body truncate ${f.status === 'D' ? 'line-through text-fg-muted' : 'text-fg-default'}" title="${esc(f.path)}">${esc(f.path)}</span>
        </div>`).join('');

  // 위아래 칸 사이의 구분선: 바로 위 칸의 높이 비율을 바꾼다
  const vbar = key => `<div class="vsplit-bar" data-split="${key}" data-min="8" data-max="80" role="separator" aria-orientation="horizontal" title="끌어서 높이 조절 · 두 번 눌러 초기화"></div>`;
  let diff = '';
  if (L.file) {
    const view = L.diff ? diffView(L.diff) : { html: placeholder('diff 를 불러오는 중...'), add: 0, del: 0 };
    diff = `${vbar('logFilesSplit')}
    <div class="vpane rest ${card} flex flex-col overflow-hidden">
      <div class="px-space-md py-2 bg-canvas-subtle flex flex-wrap items-center justify-between gap-2 border-b border-border-muted shrink-0">
        <div class="flex items-center gap-space-sm min-w-0">
          ${icon('description', 'text-[17px] text-tertiary')}
          <span class="font-code-body text-code-body font-semibold truncate">${esc(L.file)}</span>
          ${L.diff ? countBadges(view.add, view.del) : ''}
        </div>${modeToggle()}
      </div>
      <div class="flex-1 min-h-0 overflow-auto leading-5 select-text">${view.html}</div>
    </div>`;
  }

  // 같은 커밋을 다시 그릴 때(파일 선택, diff 도착)는 메시지·파일 목록의 스크롤 위치를 지킨다
  const scrollers = ['#log-msg', '#log-files'];
  const keep = box.dataset.rev === it.rev ? scrollers.map(s => $(s, box)?.scrollTop || 0) : [];
  box.dataset.rev = it.rev;
  box.innerHTML = `
  <div class="vpane vpane-msg ${card} p-space-xl flex flex-col gap-space-lg">
    <div class="flex items-start gap-space-md shrink-0">
      <span class="px-2 py-0.5 rounded border font-code-meta text-code-meta font-semibold shrink-0 ${meta.tagCls}">${meta.tag}${scm === 'svn' ? ' ' + esc(it.label) : ''}</span>
      <h1 class="font-headline-lg text-headline-lg font-semibold text-fg-default m-0 break-words min-w-0">${esc(subject || '(메시지 없음)')}</h1>
    </div>
    ${body ? `<pre id="log-msg" class="m-0 p-space-md rounded bg-canvas-subtle border border-border-muted font-code-compact text-code-compact text-fg-default whitespace-pre-wrap break-words">${esc(body)}</pre>` : ''}
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-space-md text-body-compact shrink-0">
      <div><div class="text-fg-muted font-section-title text-section-title uppercase">작성자</div><div class="text-fg-default font-medium">${esc(it.author || '-')}</div></div>
      <div><div class="text-fg-muted font-section-title text-section-title uppercase">일시</div><div class="text-fg-default font-code-compact">${esc(fullDate(it.date))}</div></div>
      <div class="min-w-0"><div class="text-fg-muted font-section-title text-section-title uppercase">${scm === 'svn' ? '리비전' : '커밋 해시'}</div><div class="text-primary font-code-compact truncate" title="${esc(it.rev)}">${esc(scm === 'svn' ? it.label : it.rev)}</div></div>
    </div>
  </div>
  ${vbar('logMsgSplit')}
  <div class="vpane vpane-files ${card} flex flex-col overflow-hidden">
    <div class="px-space-md py-2 flex items-center gap-2 border-b border-border-muted shrink-0">
      ${icon('checklist', 'text-[17px] text-fg-muted')}
      <span class="font-headline-sm text-headline-sm font-semibold">변경된 파일</span>
      <span class="px-1.5 rounded bg-canvas-inset text-fg-muted font-code-compact text-[11px]">${L.files ? L.files.length + '개 파일' : '...'}</span>
    </div>
    <div id="log-files" class="flex-1 min-h-0 overflow-y-auto">${files}</div>
  </div>${diff}`;
  scrollers.forEach((s, i) => { if (keep[i]) $(s, box).scrollTop = keep[i]; });
}

// ------------------------------------------------------------------ 대화 상자

/**
 * 입력 폼 모달. 확인하면 {필드명: 값}, 취소하면 null 로 끝나는 Promise 를 돌려준다.
 * fields: [{ name, label, type: 'text'|'checkbox', value, placeholder, hint, required, options }]
 */
function formDialog({ title, ic, fields, submit, note }) {
  return new Promise(resolve => {
    const field = f => f.type === 'checkbox' ? `
      <label class="flex items-center gap-2 text-body-compact text-fg-default cursor-pointer">
        <input type="checkbox" name="${f.name}" ${f.value ? 'checked' : ''} class="w-3.5 h-3.5 rounded"><span>${esc(f.label)}</span>
      </label>` : `
      <div>
        <label class="block font-label-sm text-label-sm text-fg-default mb-1 font-semibold">${esc(f.label)}</label>
        <input type="text" name="${f.name}" value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}" autocomplete="off" ${f.options ? `list="dlg-${f.name}"` : ''}
          class="w-full h-8 px-2.5 bg-canvas-default rounded text-body-default font-body-default text-fg-default placeholder:text-fg-subtle focus:outline-none focus:ring-1 focus:ring-primary-container">
        ${f.options ? `<datalist id="dlg-${f.name}">${f.options.map(o => `<option value="${esc(o)}">`).join('')}</datalist>` : ''}
        ${f.hint ? `<p class="mt-1 text-[11px] text-fg-muted">${esc(f.hint)}</p>` : ''}
      </div>`;
    const wrap = document.createElement('div');
    wrap.className = 'fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4';
    wrap.innerHTML = `
    <form class="bg-canvas-default border border-border-default rounded-lg shadow-xl w-full max-w-lg overflow-hidden">
      <div class="px-space-lg py-space-md bg-canvas-subtle border-b border-border-default flex items-center justify-between">
        <div class="flex items-center gap-2 font-headline-md text-headline-md text-fg-default min-w-0">${icon(ic, 'text-primary text-[20px]')}<span class="truncate">${esc(title)}</span></div>
        <button type="button" data-close class="text-fg-muted hover:text-fg-default">${icon('close', 'text-[18px]')}</button>
      </div>
      <div class="p-space-lg flex flex-col gap-space-md text-body-default">
        ${fields.map(field).join('')}
        ${note ? `<p class="m-0 p-space-sm rounded bg-canvas-subtle text-[11px] text-fg-muted">${esc(note)}</p>` : ''}
      </div>
      <div class="px-space-lg py-space-md bg-canvas-subtle border-t border-border-default flex items-center justify-end gap-space-sm">
        <button type="button" data-close class="h-8 px-3 rounded bg-canvas-default hover:bg-canvas-inset border border-border-default text-fg-default font-label-sm text-label-sm">취소</button>
        <button type="submit" class="h-8 px-3.5 rounded bg-primary-container hover:bg-primary text-on-primary font-label-sm text-label-sm shadow-sm">${esc(submit)}</button>
      </div>
    </form>`;
    const form = $('form', wrap);
    const close = result => { document.removeEventListener('keydown', onKey); wrap.remove(); resolve(result); };
    const onKey = e => { if (e.key === 'Escape') close(null); };
    wrap.addEventListener('mousedown', e => { if (e.target === wrap || e.target.closest('[data-close]')) close(null); });
    form.addEventListener('submit', e => {
      e.preventDefault();
      const values = {};
      for (const f of fields) {
        const el = form.elements[f.name];
        values[f.name] = f.type === 'checkbox' ? el.checked : el.value.trim();
        if (f.required && !values[f.name]) return el.focus();
      }
      close(values);
    });
    document.addEventListener('keydown', onKey);
    document.body.append(wrap);
    $('input[type="text"]', form)?.focus();
  });
}

const pill = (html, cls) => `<span class="px-space-xs py-0.5 rounded font-code-compact text-code-compact ${cls}">${html}</span>`;
const lastLine = text => (text || '').trim().split('\n').pop();
const needPathMsg = '먼저 작업 사본 경로를 여세요.';

// ------------------------------------------------------------------ SVN 잠금 검사기

function newLocks() { return { data: null, error: null, loading: false, q: '', tab: 'all', sel: null }; }

const lockHeld = l => l.state !== 'other';   // 이 작업 사본이 토큰을 가진 잠금
const lockStale = l => Date.now() - Date.parse(l.created) > 86400e3;
const lockKind = l => (l.state === 'other' && lockStale(l) ? 'stale' : l.state);
const LOCK_KIND = {
  mine: ['bg-diff-add-bg text-diff-add-text', 'bg-diff-add-text', '내 잠금 (토큰 보유)'],
  other: ['bg-svn-accent-subtle text-svn-accent', 'bg-svn-accent', '외부 점유'],
  stale: ['bg-diff-delete-bg text-diff-delete-text font-medium', 'bg-diff-delete-text', '24시간 초과 점유'],
  broken: ['bg-diff-modify-bg text-diff-modify-text', 'bg-diff-modify-text', '토큰 무효 (서버에서 해제됨)'],
  stolen: ['bg-diff-modify-bg text-diff-modify-text', 'bg-diff-modify-text', '탈취됨 (토큰 교체)'],
};
const FILE_ICON = [
  [/\.(png|jpe?g|gif|bmp|psd|tga|dds|ico|webp)$/i, 'image'], [/\.(wav|mp3|ogg|flac)$/i, 'audio_file'],
  [/\.(xlsx?|csv)$/i, 'table_chart'], [/\.(dll|exe|lib|so|bin|pdb)$/i, 'extension'],
  [/\.(c|cc|cpp|h|hpp|cs|py|js|ts|java|go|rs|lua)$/i, 'code'],
];
const fileIcon = path => (FILE_ICON.find(([re]) => re.test(path)) || [0, 'description'])[1];
const shortDate = iso => { const t = Date.parse(iso); return isNaN(t) ? '' : new Date(t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }); };
const splitPath =path => { const i = path.lastIndexOf('/'); return [path.slice(i + 1), i < 0 ? '' : path.slice(0, i)]; };

async function loadLocks() {
  const L = S.locks;
  if (!S.path) { L.error = needPathMsg; return updateLocks(); }
  L.loading = true; L.error = null;
  updateLocks();
  try { L.data = await api('locks', { path: S.path }); }
  catch (e) { L.error = e.message; L.data = null; }
  L.loading = false;
  updateLocks();
}

function renderLocks() {
  const L = S.locks;
  $('#page').innerHTML = `
<main class="relative pt-14 w-full px-space-md lg:px-8 bg-surface min-h-screen"><div class="flex flex-col w-full pb-12">
  <div class="flex flex-col gap-space-lg mb-space-lg">
    <div id="lk-top" class="flex flex-col gap-space-lg"></div>
    <div class="bg-canvas-default p-space-sm rounded-lg shadow-sm flex flex-wrap items-center justify-between gap-space-md">
      <div class="flex flex-1 min-w-[240px] items-center gap-space-xs bg-canvas-subtle px-space-md py-1 rounded">
        ${icon('filter_list', 'text-fg-muted text-[16px]')}
        <input id="lk-filter" type="text" value="${esc(L.q)}" placeholder="경로, 소유자, 사유 또는 토큰 검색..."
          class="bare w-full bg-transparent font-body-compact text-body-compact text-fg-default placeholder-fg-subtle focus:outline-none">
      </div>
      <div class="flex items-center gap-space-sm flex-wrap">
        <div id="lk-tabs" class="flex items-center bg-canvas-subtle p-0.5 rounded"></div>
        <button type="button" data-act="lk-reload" title="서버에 잠금 상태를 다시 묻습니다 (svn status -u)" class="h-7 px-space-sm flex items-center gap-space-xs bg-canvas-subtle hover:bg-canvas-inset text-fg-default rounded text-label-sm font-label-sm">
          ${icon('refresh', 'text-[15px]')}<span>SVN 상태 동기화</span></button>
      </div>
    </div>
  </div>
  <div class="grid grid-cols-1 xl:grid-cols-12 gap-space-lg items-start">
    <div class="xl:col-span-8 flex flex-col bg-canvas-default rounded-lg shadow-sm overflow-hidden min-w-0">
      <div class="bg-canvas-subtle px-space-md py-space-sm flex items-center justify-between gap-2">
        <div class="flex items-center gap-space-sm font-section-title text-section-title uppercase text-fg-muted">
          ${icon('table_rows', 'text-[16px]')}<span>저장소 잠금 테이블 (Repository Lock Table)</span></div>
        <div id="lk-meta" class="font-code-compact text-code-compact text-svn-accent shrink-0"></div>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-left border-collapse">
          <thead><tr class="bg-canvas-subtle/50 text-fg-muted font-label-sm text-label-sm">
            ${['파일 경로 (File Path)', '소유자 (Owner)', '토큰 (Token)', '잠금 시각', '사유 (Comment)', '상태'].map(h => `<th class="py-space-sm px-space-md font-medium">${h}</th>`).join('')}
            <th class="py-space-sm px-space-md font-medium text-right">작업</th>
          </tr></thead>
          <tbody id="lk-rows" class="text-body-compact font-body-compact"></tbody>
        </table>
      </div>
      <div id="lk-foot" class="bg-canvas-subtle px-space-md py-space-sm flex flex-wrap items-center gap-space-md font-code-compact text-code-compact text-fg-muted"></div>
    </div>
    <div id="lk-detail" class="xl:col-span-4 flex flex-col gap-space-md min-w-0"></div>
  </div>
</div></main>`;
  updateLocks();
  if (!L.data && !L.error && !L.loading) loadLocks();
}

function updateLocks() {
  if (!$('#lk-rows')) return;
  const L = S.locks, d = L.data, all = d?.items || [];
  const held = all.filter(lockHeld), others = all.filter(l => !lockHeld(l));
  const stale = all.filter(lockStale), invalid = held.filter(l => l.state !== 'mine');
  const releasable = all.filter(l => l.state === 'mine');
  const svn = S.status?.svn;

  // 상단: 경로, 버튼, 요약 카드
  const url = d?.url || svn?.url || '', rel = (d?.relUrl ?? svn?.relUrl ?? '').replace(/^\^\//, '');
  const rootUrl = rel && url.endsWith(rel) ? url.slice(0, -rel.length).replace(/\/$/, '') : url;
  const card = (title, ic, icCls, value, valueCls, unit, foot, danger) => `
    <div class="${danger ? 'bg-diff-delete-bg' : 'bg-canvas-default'} p-space-md rounded-lg shadow-sm flex flex-col justify-between">
      <div class="flex items-center justify-between ${danger ? 'text-diff-delete-text' : 'text-fg-muted'}">
        <span class="font-section-title text-section-title uppercase">${title}</span>${icon(ic, `text-[18px] ${danger ? '' : icCls}`)}
      </div>
      <div class="flex items-baseline gap-space-sm mt-space-sm">
        <span class="font-headline-lg text-[22px] font-semibold leading-none ${danger ? 'text-diff-delete-text' : valueCls}">${value}</span>
        <span class="font-code-compact text-code-compact ${danger ? 'text-diff-delete-text' : 'text-fg-muted'}">${unit}</span>
      </div>
      <div class="mt-space-sm text-label-sm font-label-sm truncate ${danger ? 'text-diff-delete-text font-medium' : 'text-fg-muted'}">${foot}</div>
    </div>`;
  const owners = [...new Set(others.map(l => l.owner))];
  const n = v => (d ? v : '-');
  $('#lk-top').innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-space-sm pt-space-md">
      <div class="flex items-center gap-space-xs font-code-meta text-code-meta text-fg-muted min-w-0 flex-wrap">
        <span class="truncate">${esc(rootUrl || 'SVN 작업 사본 없음')}</span>
        ${rel ? `<span>/</span><span class="text-svn-accent font-semibold">${esc(rel)}</span>` : ''}
      </div>
      <div class="flex items-center gap-space-md flex-wrap">
        <button type="button" data-act="lk-release-mine" class="h-7 px-space-md flex items-center gap-space-xs bg-canvas-default hover:bg-canvas-inset text-diff-delete-text rounded shadow-sm text-label-sm font-label-sm transition-all ${releasable.length ? '' : 'opacity-40 pointer-events-none'}">
          ${icon('lock_open', 'text-[15px]')}<span>내 잠금 일괄 해제 (${releasable.length})</span></button>
        <button type="button" data-act="lk-new" class="h-7 px-space-md flex items-center gap-space-xs bg-primary-container hover:bg-primary text-on-primary rounded shadow-sm text-label-sm font-label-sm transition-all">
          ${icon('add_moderator', 'text-[15px]')}<span>새 잠금 획득 (Lock File)</span></button>
      </div>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-space-md">
      ${card('전체 잠긴 파일', 'lock', 'text-fg-subtle', n(all.length), 'text-fg-default', '작업 사본 범위',
        L.loading ? '서버 조회 중...' : d ? `r${esc(d.head)} 기준으로 조회` : '조회되지 않음')}
      ${card('내 소유 잠금', 'person_check', 'text-primary', n(held.length), 'text-primary', '이 작업 사본이 토큰 보유',
        invalid.length ? `무효가 된 토큰 ${invalid.length}건` : '모든 토큰이 유효합니다')}
      ${card('타 사용자 점유', 'group', 'text-svn-accent', n(others.length), 'text-svn-accent', `소유자 ${owners.length}명`,
        owners.length ? esc(owners.slice(0, 4).join(', ')) : '외부 점유 없음')}
      ${card('24시간 초과 경고', 'warning', 'text-fg-subtle', n(stale.length), 'text-fg-default', '장기 점유건',
        stale.length ? '소유자 확인 또는 잠금 탈취 검토' : '장기 점유 없음', stale.length > 0)}
    </div>`;

  const tabs = [['all', '전체', all], ['mine', '내 잠금', held], ['stale', '24시간 초과', stale]];
  $('#lk-tabs').innerHTML = tabs.map(([key, label, items]) =>
    `<button type="button" data-act="lk-tab" data-tab="${key}" class="px-space-md py-1 text-label-sm font-label-sm rounded ${L.tab === key
      ? 'bg-canvas-default text-fg-default shadow-sm' : 'text-fg-muted hover:text-fg-default'}">${label} (${items.length})</button>`).join('');
  $('#lk-meta').textContent = d ? `r${d.head} HEAD` : '';

  // 표
  const q = L.q.toLowerCase();
  const rows = tabs.find(t => t[0] === L.tab)[2]
    .filter(l => !q || `${l.path} ${l.owner} ${l.comment} ${l.token}`.toLowerCase().includes(q));
  if (!rows.some(l => l.path === L.sel)) L.sel = rows[0]?.path || null;
  const message = text => `<tr><td colspan="7">${placeholder(text)}</td></tr>`;
  const rowBtn = (actName, label, title) =>
    `<button type="button" data-act="${actName}" title="${title}" class="h-6 px-space-sm bg-canvas-default hover:bg-diff-delete-bg text-diff-delete-text rounded text-label-sm font-label-sm transition-colors shadow-sm">${label}</button>`;
  $('#lk-rows').innerHTML = L.error ? message(L.error)
    : !d ? message('서버에서 잠금 상태를 조회하는 중...')
      : !rows.length ? message(all.length ? '조건에 맞는 잠금이 없습니다.' : '이 작업 사본 범위에 잠긴 파일이 없습니다.')
        : rows.map(l => {
          const [name, dir] = splitPath(l.path), kind = LOCK_KIND[lockKind(l)], mine = lockHeld(l);
          return `
          <tr class="group transition-colors cursor-pointer border-l-[3px] ${L.sel === l.path ? 'bg-canvas-inset/60 border-primary-container' : 'hover:bg-canvas-subtle border-transparent'}" data-act="lk-select" data-file="${esc(l.path)}">
            <td class="py-space-sm px-space-md"><div class="flex items-center gap-space-sm min-w-0">
              ${icon(fileIcon(l.path), 'text-tertiary text-[16px] shrink-0')}
              <div class="flex flex-col min-w-0">
                <span class="font-medium text-fg-default truncate max-w-[220px]" title="${esc(l.path)}">${esc(name)}</span>
                <span class="font-code-compact text-code-compact text-fg-subtle truncate max-w-[220px]">${esc(dir ? '/' + dir : '/')}</span>
              </div></div></td>
            <td class="py-space-sm px-space-md whitespace-nowrap"><div class="flex items-center gap-space-xs">
              <div class="w-5 h-5 rounded-full ${mine ? 'bg-primary' : 'bg-svn-accent'} flex items-center justify-center text-on-primary font-label-sm text-[10px]">${esc((l.owner[0] || '?').toUpperCase())}</div>
              <span class="${mine ? 'text-primary font-medium' : 'text-fg-default'}">${esc(l.owner)}</span></div></td>
            <td class="py-space-sm px-space-md font-code-compact text-code-compact text-fg-muted whitespace-nowrap"><span class="bg-canvas-subtle px-1 rounded">${esc(l.token.replace('opaquelocktoken:', '').slice(0, 8))}...</span></td>
            <td class="py-space-sm px-space-md whitespace-nowrap"><div class="flex flex-col">
              <span class="${lockStale(l) ? 'text-diff-delete-text font-semibold' : 'text-fg-default'}">${esc(timeAgo(l.created))}</span>
              <span class="font-code-compact text-code-compact text-fg-subtle">${esc(shortDate(l.created))}</span></div></td>
            <td class="py-space-sm px-space-md max-w-[150px]"><p class="m-0 truncate text-fg-muted" title="${esc(l.comment)}">${esc(l.comment || '-')}</p></td>
            <td class="py-space-sm px-space-md whitespace-nowrap"><span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-label-sm font-label-sm ${kind[0]}"><span class="w-1.5 h-1.5 rounded-full ${kind[1]}"></span>${kind[2]}</span></td>
            <td class="py-space-sm px-space-md text-right whitespace-nowrap">
              ${l.state === 'mine' ? rowBtn('lk-unlock', '해제', '잠금 해제 (svn unlock)') : l.state === 'other' ? rowBtn('lk-steal', '탈취', '잠금 탈취 (svn lock --force)') : ''}</td>
          </tr>`;
        }).join('');
  $('#lk-foot').innerHTML = d ? `<span>표시 ${rows.length}건</span><span class="text-diff-add-text">내 잠금 ${held.length}건</span>
    <span class="text-svn-accent">외부 점유 ${others.length}건</span><span class="text-diff-delete-text">24시간 초과 ${stale.length}건</span>` : '';

  // 상세
  const l = all.find(x => x.path === L.sel);
  const cardCls = 'bg-canvas-default rounded-lg shadow-sm overflow-hidden';
  if (!l) { $('#lk-detail').innerHTML = `<div class="${cardCls}">${placeholder('잠금을 선택하면 상세 정보가 표시됩니다.')}</div>`; return; }
  const [name] = splitPath(l.path), kind = LOCK_KIND[lockKind(l)], mine = lockHeld(l);
  const meta = (label, value) => `<div class="py-space-xs flex justify-between items-center gap-space-md"><span class="text-fg-muted shrink-0">${label}</span>${value}</div>`;
  const wideBtn = (actName, ic, label, cls) =>
    `<button type="button" data-act="${actName}" class="w-full h-8 flex items-center justify-center gap-space-xs bg-canvas-subtle hover:bg-canvas-inset rounded text-label-sm font-label-sm transition-colors shadow-sm ${cls}">${icon(ic, 'text-[16px]')}<span>${label}</span></button>`;
  $('#lk-detail').innerHTML = `
  <div class="${cardCls}" data-file="${esc(l.path)}">
    <div class="bg-canvas-subtle px-space-md py-space-sm flex items-center justify-between gap-2">
      <div class="flex items-center gap-space-sm">${icon('verified_user', 'text-primary text-[18px]')}<span class="font-headline-sm text-headline-sm text-fg-default">잠금 인스펙터 상세</span></div>
      <span class="px-space-xs py-0.5 rounded font-code-compact text-code-compact ${kind[0]}">${kind[2]}</span>
    </div>
    <div class="p-space-md flex flex-col gap-space-md">
      <div class="flex items-start gap-space-md p-space-sm bg-canvas-subtle rounded">
        ${icon(fileIcon(l.path), 'text-tertiary text-[24px] shrink-0 mt-0.5')}
        <div class="flex flex-col min-w-0">
          <span class="font-headline-sm text-headline-sm text-fg-default truncate">${esc(name)}</span>
          <span class="font-code-compact text-code-compact text-fg-muted break-all">${esc(l.path)}</span>
        </div>
      </div>
      <div class="flex flex-col gap-space-xs">
        <span class="font-section-title text-section-title uppercase text-fg-muted">작업 사본 vs 저장소 상태</span>
        <div class="grid grid-cols-2 gap-space-xs bg-canvas-subtle p-space-sm rounded">
          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="font-label-sm text-label-sm text-fg-muted">이 작업 사본 (WC)</span>
            <div class="flex items-center gap-1 font-code-body text-code-body text-fg-default">
              ${mine ? icon('lock', 'text-diff-add-text text-[15px]') : icon('lock_open', 'text-fg-subtle text-[15px]')}
              <span class="font-semibold">${mine ? '잠금 토큰 보유' : '토큰 없음'}</span></div>
            <span class="font-code-compact text-code-compact text-fg-subtle">리비전: ${l.wcRev ? 'r' + esc(l.wcRev) : '-'}</span>
          </div>
          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="font-label-sm text-label-sm text-fg-muted">중앙 저장소 (Repo)</span>
            <div class="flex items-center gap-1 font-code-body text-code-body">
              ${icon(l.state === 'broken' ? 'key_off' : 'vpn_key', 'text-svn-accent text-[15px]')}
              <span class="font-semibold text-svn-accent">${l.state === 'broken' ? '잠금 없음' : '배타적 점유 중'}</span></div>
            <span class="font-code-compact text-code-compact text-fg-subtle truncate">${l.state === 'broken' ? '서버에서 해제됨' : '소유자: ' + esc(l.owner)}</span>
          </div>
        </div>
      </div>
      <div class="flex flex-col gap-space-xs">
        <span class="font-section-title text-section-title uppercase text-fg-muted">잠금 메타데이터</span>
        <div class="flex flex-col text-body-compact font-body-compact">
          ${meta('소유자 ID', `<span class="font-code-compact text-code-compact text-fg-default font-semibold truncate">${esc(l.owner)}</span>`)}
          ${meta('잠금 토큰', `<div class="flex items-center gap-1 min-w-0"><span class="font-code-compact text-code-compact bg-canvas-subtle px-1.5 py-0.5 rounded text-fg-default truncate" title="${esc(l.token)}">${esc(l.token)}</span>
            <button type="button" data-act="lk-copy" title="토큰 복사" class="material-symbols-outlined text-[14px] text-fg-muted hover:text-fg-default shrink-0">content_copy</button></div>`)}
          ${meta('잠금 생성 일시', `<span class="font-code-compact text-code-compact text-fg-default">${esc(fullDate(l.created))} (${esc(timeAgo(l.created))})</span>`)}
          <div class="py-space-xs flex flex-col gap-1"><span class="text-fg-muted">사유 (Comment)</span>
            <div class="p-space-sm bg-canvas-subtle rounded text-fg-default whitespace-pre-wrap break-words">${esc(l.comment || '(사유 없음)')}</div></div>
        </div>
      </div>
      ${l.state === 'broken' || l.state === 'stolen' ? `<p class="m-0 p-space-sm rounded bg-diff-modify-bg text-diff-modify-text text-body-compact">이 작업 사본의 토큰은 더 이상 유효하지 않습니다. <b>svn update</b> 를 실행하면 무효 토큰이 정리됩니다.</p>` : ''}
      <div class="flex flex-col gap-space-xs pt-space-xs">
        ${l.state === 'mine' ? wideBtn('lk-unlock', 'lock_open', '선택 파일 잠금 해제 (svn unlock)', 'text-diff-delete-text') : ''}
        ${l.state === 'other' ? `<div class="grid grid-cols-2 gap-space-xs">
          ${wideBtn('lk-steal', 'security_update_warning', '잠금 탈취 (Steal)', 'text-svn-accent')}
          ${wideBtn('lk-break', 'key_off', '강제 해제 (Break)', 'text-diff-delete-text')}</div>` : ''}
      </div>
    </div>
  </div>`;
}

const lockApi = (opName, files, extra) => api('lock', null, { path: S.path, op: opName, files, ...extra });
const lockOf = file => S.locks.data?.items.find(l => l.path === file);

function lockSteal(file) {
  const l = lockOf(file);
  if (!confirm(`'${file}' 의 잠금을 탈취합니다 (svn lock --force).\n\n현재 소유자 ${l?.owner || '?'} 의 잠금은 무효가 되고 이 작업 사본이 잠금을 갖습니다. 진행할까요?`)) return;
  act(() => lockApi('lock', [file], { force: true }), '잠금을 탈취했습니다.');
}

function lockBreak(file) {
  const l = lockOf(file);
  if (!confirm(`'${file}' 의 잠금을 강제로 해제합니다 (svn unlock --force).\n\n소유자 ${l?.owner || '?'} 의 잠금이 사라지고 누구나 커밋할 수 있게 됩니다. 진행할까요?`)) return;
  act(() => lockApi('unlock', [file], { force: true }), '잠금을 강제 해제했습니다.');
}

async function lockNew() {
  if (!S.status?.svn?.available) return toast('SVN 작업 사본이 아닙니다.', 'err');
  const v = await formDialog({
    title: '새 잠금 획득 (svn lock)', ic: 'add_moderator', submit: '잠금 획득',
    fields: [
      { name: 'file', label: '파일 경로 (작업 사본 기준 상대 경로)', placeholder: '예: assets/data/table.xlsx', required: true,
        options: S.status.svn.changes.filter(c => !c.dir && c.status !== '?').map(c => c.path) },
      { name: 'comment', label: '사유 (선택 사항)', placeholder: '예: 밸런스 수치 조정 중', hint: '다른 사용자가 잠금 목록에서 보게 되는 설명입니다.' },
      { name: 'force', type: 'checkbox', label: '이미 다른 사용자가 잠갔다면 탈취 (--force)' },
    ],
  });
  if (!v) return;
  S.locks.sel = v.file.replace(/\\/g, '/');
  act(() => lockApi('lock', [v.file], { comment: v.comment, force: v.force }), '잠금을 획득했습니다.');
}

// ------------------------------------------------------------------ Git 브랜치 & 태그

function newRefs() { return { data: null, error: null, loading: false, q: '', tab: 'local', sel: null, info: null }; }

const refKind = ref => ref.split('/')[1];   // heads | remotes | tags
const findRef = ref => { const d = S.refs.data; return d && [...d.local, ...d.remote, ...d.tags].find(r => r.ref === ref); };
const refOp = (opName, extra) => api('gitref', null, { path: S.path, op: opName, ...extra });

async function loadRefs() {
  const R = S.refs;
  if (!S.path) { R.error = needPathMsg; return updateRefs(); }
  R.loading = true; R.error = null;
  updateRefs();
  try { R.data = await api('refs', { path: S.path }); }
  catch (e) { R.error = e.message; R.data = null; }
  R.loading = false;
  if (R.data && !findRef(R.sel)) R.sel = (R.data.local.find(r => r.head) || R.data[R.tab][0] || R.data.local[0])?.ref || null;
  updateRefs();
  loadRefInfo();
}

let refSeq = 0;
async function loadRefInfo() {
  const R = S.refs, ref = R.sel, seq = ++refSeq;
  R.info = null;
  updateRefDetail();
  if (!ref || !R.data) return;
  let info;
  try { info = await api('refinfo', { path: S.path, ref, base: refKind(ref) === 'tags' ? '' : R.data.baseRef }); }
  catch (e) { info = { error: e.message, commits: [] }; }
  if (seq !== refSeq) return;
  R.info = info;
  updateRefDetail();
}

function renderRefs() {
  const R = S.refs;
  const topBtn = (actName, ic, label, cls) =>
    `<button type="button" data-act="${actName}" class="h-8 px-space-md rounded font-headline-sm text-headline-sm shadow-sm flex items-center gap-space-xs transition-colors ${cls}">${icon(ic, 'text-[16px]')}<span>${label}</span></button>`;
  $('#page').innerHTML = `
<main class="relative pt-14 w-full px-space-md lg:px-8 bg-surface min-h-screen"><div class="flex flex-col w-full pb-12 pt-space-md">
  <div class="w-full bg-canvas-subtle p-space-md rounded-xl shadow-sm mb-space-lg flex flex-col gap-space-md">
    <div class="flex flex-wrap items-center justify-between gap-space-md">
      <div class="flex items-center gap-space-sm flex-1 min-w-[300px] flex-wrap">
        <div class="relative flex-1 max-w-md min-w-[200px]">
          ${icon('filter_list', 'absolute left-space-md top-1/2 -translate-y-1/2 text-fg-muted text-[18px]')}
          <input id="rf-filter" type="text" value="${esc(R.q)}" placeholder="브랜치 또는 태그 필터..."
            class="w-full h-8 pl-9 pr-space-md bg-canvas-default rounded text-fg-default font-body-compact text-body-compact placeholder-fg-subtle focus:outline-none focus:ring-1 focus:ring-primary shadow-sm">
        </div>
        <div id="rf-tabs" class="flex items-center bg-canvas-inset p-space-xs rounded-lg shadow-sm"></div>
      </div>
      <div class="flex items-center gap-space-sm flex-wrap">
        ${topBtn('rf-fetch', 'cloud_sync', '원격 가져오기 (Fetch)', 'bg-canvas-default hover:bg-canvas-inset text-fg-default')}
        ${topBtn('rf-push', 'arrow_upward', '푸시 (Push)', 'bg-canvas-default hover:bg-canvas-inset text-fg-default')}
        ${topBtn('rf-new-tag', 'sell', '새 태그', 'bg-canvas-default hover:bg-canvas-inset text-fg-default')}
        ${topBtn('rf-new', 'add', '새 브랜치 생성', 'bg-primary-container hover:bg-primary text-on-primary')}
      </div>
    </div>
    <div id="rf-ribbon" class="flex flex-wrap items-center justify-between gap-space-sm px-space-sm pt-space-xs text-code-compact font-code-compact text-fg-muted"></div>
  </div>
  <div id="rf-split" class="hsplit top items-start">
    <div id="rf-list" class="hsplit-a flex flex-col gap-space-md min-w-0"></div>
    <div class="hsplit-bar over" data-split="refSplit" data-min="30" data-max="80" role="separator" aria-orientation="vertical" title="끌어서 너비 조절 · 두 번 눌러 초기화"></div>
    <div id="rf-detail" class="hsplit-b flex flex-col gap-space-md min-w-0"></div>
  </div>
</div></main>`;
  updateRefs();
  updateRefDetail();
  if (!R.data && !R.error && !R.loading) loadRefs();
}

const REF_GROUP = { feature: 'auto_fix_high', feat: 'auto_fix_high', fix: 'bug_report', bugfix: 'bug_report', hotfix: 'healing', release: 'rocket_launch' };
const aheadBehind = (r, base) => r.ahead === undefined ? '' : `
  <div class="flex items-center gap-1">
    ${pill(`${r.ahead} ahead`, `font-medium ${r.ahead ? 'bg-diff-add-bg text-diff-add-text' : 'bg-canvas-inset text-fg-subtle'}" title="${esc(base)} 보다 앞선 커밋`)}
    ${pill(`${r.behind} behind`, `font-medium ${r.behind ? 'bg-diff-delete-bg text-diff-delete-text' : 'bg-canvas-inset text-fg-subtle'}" title="${esc(base)} 보다 뒤처진 커밋`)}
  </div>`;

function refRow(r) {
  const R = S.refs, d = R.data, kind = refKind(r.ref), sel = R.sel === r.ref;
  const pills = [];
  if (r.head) pills.push(pill(icon('check', 'text-[12px]') + '현재 브랜치', 'bg-diff-add-bg text-diff-add-text flex items-center gap-0.5'));
  if (r.upstream) pills.push(pill(esc(r.upstream) + (r.gone ? ' (원격에서 삭제됨)' : r.up[0] || r.up[1] ? ` ↑${r.up[0]} ↓${r.up[1]}` : ''),
    r.gone ? 'bg-diff-delete-bg text-diff-delete-text' : 'bg-canvas-inset text-fg-muted'));
  else if (kind === 'heads') pills.push(pill('로컬 전용', 'bg-canvas-inset text-fg-muted'));
  const btn = (actName, ic, label, cls = 'text-fg-default') =>
    `<button type="button" data-act="${actName}" class="h-7 px-space-sm bg-canvas-default hover:bg-canvas-subtle rounded text-label-sm font-label-sm shadow-sm flex items-center gap-1 ${cls}">${icon(ic, 'text-[14px]')}${label}</button>`;
  const buttons = kind === 'tags' ? btn('rf-delete', 'delete', '삭제', 'text-diff-delete-text')
    : r.head ? `<span class="h-7 px-space-sm bg-canvas-subtle text-fg-muted rounded text-label-sm font-label-sm flex items-center gap-1">${icon('check', 'text-[14px]')}현재 활성</span>`
      : btn('rf-checkout', 'swap_horiz', '체크아웃') + btn('rf-merge', 'call_merge', '머지');
  return `
  <div class="p-space-md flex flex-wrap items-center justify-between gap-space-sm group relative cursor-pointer transition-colors ${sel ? 'bg-canvas-inset/60' : 'hover:bg-canvas-subtle'}" data-act="rf-select" data-ref="${esc(r.ref)}">
    ${sel ? '<div class="absolute left-0 top-0 bottom-0 w-1 bg-primary-container rounded-l"></div>' : ''}
    <div class="flex items-start gap-space-md min-w-0 pl-1">
      ${icon(kind === 'tags' ? 'sell' : 'fork_right', `text-[20px] mt-0.5 shrink-0 ${r.head ? 'text-diff-add-text' : 'text-primary-container'}`)}
      <div class="flex flex-col min-w-0 gap-1">
        <div class="flex items-center gap-space-sm flex-wrap">
          <span class="font-headline-md text-headline-md text-primary break-all ${sel ? 'font-semibold' : ''}">${esc(r.name)}</span>${pills.join('')}
        </div>
        <div class="flex items-center gap-space-sm text-body-compact font-body-compact text-fg-muted min-w-0">
          <span class="font-code-compact text-code-compact bg-surface-container-high px-1 rounded text-fg-default shrink-0">${esc(r.sha)}</span>
          <span class="truncate max-w-[340px] text-fg-default">${esc(r.subject || '(메시지 없음)')}</span>
          <span class="text-fg-subtle">•</span><span class="text-fg-default shrink-0">${esc(r.author)}</span>
          <span class="text-fg-subtle shrink-0" title="${esc(fullDate(r.date))}">${esc(timeAgo(r.date))}</span>
        </div>
      </div>
    </div>
    <div class="flex items-center gap-space-md shrink-0 ml-auto">
      ${r.ref === d.baseRef ? '' : aheadBehind(r, d.base)}
      <div class="flex items-center gap-space-xs">${buttons}</div>
    </div>
  </div>`;
}

function updateRefs() {
  if (!$('#rf-list')) return;
  const R = S.refs, d = R.data, git = S.status?.git, svn = S.status?.svn;
  const tabs = [['local', '로컬 브랜치'], ['remote', '원격 브랜치'], ['tags', '태그']];
  $('#rf-tabs').innerHTML = tabs.map(([key, label]) => `
    <button type="button" data-act="rf-tab" data-tab="${key}" class="px-space-md py-1 rounded flex items-center gap-space-xs transition-colors ${R.tab === key
      ? 'bg-canvas-default text-primary font-headline-sm text-headline-sm shadow-sm' : 'text-fg-muted hover:text-fg-default font-body-compact text-body-compact'}">
      <span>${label}</span><span class="px-space-xs rounded text-code-compact font-code-compact ${R.tab === key ? 'bg-secondary-container text-fg-default' : 'bg-surface-container-high text-fg-subtle'}">${d ? d[key].length : '-'}</span>
    </button>`).join('');

  const dirty = git?.available ? git.staged.length + git.changes.length : 0;
  $('#rf-ribbon').innerHTML = `
    <div class="flex items-center gap-space-lg flex-wrap">
      <div class="flex items-center gap-space-xs"><span class="w-2 h-2 rounded-full ${dirty ? 'bg-diff-modify-text' : 'bg-diff-add-text'}"></span>
        <span>Git 워킹 트리: ${!git?.available ? '-' : dirty ? `변경 ${dirty}건` : '깨끗함 (Clean)'}</span></div>
      <div class="flex items-center gap-space-xs">${icon('fork_right', 'text-primary text-[14px]')}
        <span>현재: <span class="text-fg-default">${esc(d ? d.current || `분리된 HEAD (${d.head || '커밋 없음'})` : '-')}</span></span></div>
      ${svn?.available ? `<div class="flex items-center gap-space-xs">${icon('cable', 'text-svn-accent text-[14px]')}
        <span>SVN 작업 사본: <span class="text-fg-default">${esc(svn.relUrl || svn.url)}</span> r${esc(svn.revision)}</span></div>` : ''}
    </div>
    <div class="flex items-center gap-space-md text-fg-subtle">
      <span>정렬: <strong class="text-fg-default font-headline-sm">최근 커밋순</strong></span>
      <span>비교 기준: <strong class="text-fg-default font-headline-sm">${esc(d?.base || '-')}</strong></span>
    </div>`;

  const box = $('#rf-list');
  const note = text => `<div class="bg-canvas-default rounded-xl shadow-sm">${placeholder(text)}</div>`;
  if (R.error) { box.innerHTML = note(R.error); return; }
  if (!d) { box.innerHTML = note('브랜치 정보를 불러오는 중...'); return; }
  const q = R.q.toLowerCase();
  const items = d[R.tab].filter(r => !q || `${r.name} ${r.subject} ${r.author} ${r.sha}`.toLowerCase().includes(q));
  if (!items.length) {
    box.innerHTML = note(d[R.tab].length ? '검색 결과가 없습니다.' : { local: '브랜치가 없습니다. 첫 커밋을 만들면 표시됩니다.', remote: '원격 브랜치가 없습니다. 원격 저장소가 있다면 「원격 가져오기」를 실행하세요.', tags: '태그가 없습니다.' }[R.tab]);
    return;
  }
  // 묶음: 기본 브랜치 → 접두사(feature/, fix/ …)별 → 나머지
  const groups = new Map();
  for (const r of items) {
    const key = R.tab === 'tags' ? '\u0001tags' : r.ref === d.baseRef ? '\u0000base' : r.name.includes('/') ? r.name.split('/')[0] : '￿';
    groups.set(key, [...(groups.get(key) || []), r]);
  }
  box.innerHTML = [...groups.keys()].sort().map(key => {
    const list = groups.get(key);
    const [ic, title] = key === '\u0000base' ? ['star', '기본 브랜치 (DEFAULT)'] : key === '\u0001tags' ? ['sell', '태그 (TAGS)']
      : key === '￿' ? ['fork_right', '기타 브랜치'] : R.tab === 'remote' ? ['cloud_sync', `원격 ${key}`]
        : [REF_GROUP[key.toLowerCase()] || 'fork_right', `${key}/* 브랜치`];
    return `
    <div class="bg-canvas-default rounded-xl shadow-sm overflow-hidden">
      <div class="px-space-lg py-space-sm bg-canvas-subtle flex items-center justify-between">
        <div class="flex items-center gap-space-xs">${icon(ic, 'text-fg-muted text-[16px]')}
          <span class="font-section-title text-section-title text-fg-muted uppercase">${esc(title)}</span></div>
        <span class="font-code-compact text-code-compact text-fg-subtle">${list.length}개</span>
      </div>
      <div>${list.map(refRow).join('')}</div>
    </div>`;
  }).join('');
}

function updateRefDetail() {
  const box = $('#rf-detail');
  if (!box) return;
  const R = S.refs, d = R.data, r = findRef(R.sel);
  const cardCls = 'bg-canvas-default rounded-xl shadow-sm p-space-lg flex flex-col gap-space-md';
  if (!r) { box.innerHTML = `<div class="${cardCls}">${placeholder(d ? '브랜치나 태그를 선택하세요.' : '')}</div>`; return; }
  const kind = refKind(r.ref), info = R.info, isBase = r.ref === d.baseRef;
  const kindLabel = { heads: r.head ? '현재 체크아웃된 로컬 브랜치' : '로컬 브랜치', remotes: '원격 추적 브랜치', tags: '태그' }[kind];
  const stat = (value, cls, label) => `<div class="flex-1 bg-canvas-default p-space-sm rounded shadow-sm text-center">
    <span class="block font-headline-lg text-headline-lg font-bold ${cls}">${value}</span><span class="text-code-compact font-code-compact text-fg-muted">${label}</span></div>`;
  const compare = kind === 'tags' || isBase || r.ahead === undefined ? '' : `
    <div class="p-space-md bg-canvas-subtle rounded-lg flex flex-col gap-space-xs shadow-sm">
      <div class="flex items-center justify-between gap-2">
        <span class="font-headline-sm text-headline-sm text-fg-default">브랜치 비교 (Compare with ${esc(d.base)})</span>
        <span class="font-code-compact text-code-compact text-fg-muted shrink-0">차이 ${r.ahead + r.behind} 커밋</span>
      </div>
      <div class="flex items-center gap-space-md mt-1">
        ${stat('+' + r.ahead, 'text-diff-add-text', 'Commits Ahead')}${stat('-' + r.behind, 'text-diff-delete-text', 'Commits Behind')}
        ${stat(info?.files ?? '…', 'text-fg-default', '수정된 파일')}
      </div>
      ${!r.ahead && r.behind ? `<span class="font-code-compact text-code-compact text-fg-muted">${esc(d.base)} 에 이미 모두 병합된 브랜치입니다.</span>` : ''}
    </div>`;
  const commits = !info ? placeholder('커밋을 불러오는 중...') : info.error ? placeholder(info.error)
    : info.commits.map(c => `
      <div class="flex items-start gap-space-sm py-1.5 border-b border-border-muted last:border-0">
        <span class="font-code-compact text-code-compact bg-surface-container-high px-1 rounded text-fg-default shrink-0">${esc(c.sha)}</span>
        <div class="flex flex-col min-w-0">
          <span class="text-body-compact text-fg-default truncate" title="${esc(c.subject)}">${esc(c.subject)}</span>
          <span class="text-[11px] text-fg-subtle">${esc(c.author)} · ${esc(timeAgo(c.date))}</span>
        </div>
      </div>`).join('') || placeholder('커밋이 없습니다.');
  const btn = (actName, ic, label, cls) =>
    `<button type="button" data-act="${actName}" class="h-8 rounded shadow-sm flex items-center justify-center gap-1 px-space-sm transition-colors ${cls}">${icon(ic, 'text-[15px]')}<span class="truncate">${label}</span></button>`;
  const primary = 'w-full bg-primary-container hover:bg-primary text-on-primary font-headline-sm text-headline-sm';
  const plain = 'bg-canvas-subtle hover:bg-canvas-inset text-fg-default font-body-compact text-body-compact';
  const danger = 'bg-canvas-subtle hover:bg-diff-delete-bg text-diff-delete-text font-body-compact text-body-compact';
  const actions = [];
  if (kind !== 'tags' && !r.head) actions.push(btn('rf-checkout', 'swap_horiz', kind === 'remotes' ? '체크아웃 (로컬 추적 브랜치 생성)' : '이 브랜치로 체크아웃', primary));
  const second = [btn('rf-history', 'timeline', '커밋 히스토리 보기', plain), btn('rf-new', 'add', '여기서 새 브랜치', plain), btn('rf-new-tag', 'sell', '여기에 태그', plain)];
  if (kind !== 'tags' && !r.head) second.push(btn('rf-merge', 'call_merge', `${esc(d.current || 'HEAD')} 에 머지`, plain));
  if (kind === 'tags' || (kind === 'heads' && !r.head)) second.push(btn('rf-delete', 'delete', kind === 'tags' ? '태그 삭제' : '브랜치 삭제', danger));
  box.innerHTML = `
  <div class="${cardCls}" data-ref="${esc(r.ref)}">
    <div class="flex items-start justify-between gap-2 bg-surface-container-low p-space-md rounded-lg">
      <div class="flex flex-col min-w-0">
        <span class="font-section-title text-section-title text-fg-muted uppercase">선택된 ${kind === 'tags' ? '태그' : '브랜치'} 인스펙터</span>
        <div class="flex items-center gap-space-xs mt-1 min-w-0">${icon(kind === 'tags' ? 'sell' : 'fork_right', 'text-primary text-[20px] shrink-0')}
          <span class="font-headline-lg text-headline-lg text-fg-default font-semibold break-all">${esc(r.name)}</span></div>
        <span class="font-code-compact text-code-compact text-fg-subtle mt-0.5">${kindLabel}${r.upstream ? ' · 업스트림 ' + esc(r.upstream) : ''}</span>
      </div>
      ${isBase ? `<span class="px-space-xs py-1 bg-diff-add-bg text-diff-add-text rounded font-label-sm text-label-sm font-medium shrink-0">비교 기준</span>` : ''}
    </div>
    ${compare}
    <div class="flex flex-col gap-space-xs">
      <span class="font-section-title text-section-title text-fg-muted uppercase">${info?.unique ? `${esc(d.base)} 에 없는 커밋` : '최근 커밋'}${info?.commits.length === 20 ? ' (최근 20개)' : ''}</span>
      <div class="flex flex-col max-h-80 overflow-y-auto">${commits}</div>
    </div>
    <div class="pt-space-sm flex flex-col gap-space-xs">
      ${actions.join('')}<div class="grid grid-cols-2 gap-space-xs">${second.join('')}</div>
    </div>
  </div>`;
}

function refCheckout(ref) {
  const r = findRef(ref);
  const svnNote = S.status?.svn?.available ? '\n\n작업 폴더의 파일이 브랜치 내용으로 바뀌므로, SVN 에서는 그 차이가 로컬 변경으로 보입니다.' : '';
  if (!confirm(`'${r.name}' (으)로 체크아웃합니다.${svnNote}\n\n진행할까요?`)) return;
  act(() => refOp('checkout', { ref }), `'${r.name}' (으)로 전환했습니다.`);
}

function refMerge(ref) {
  const r = findRef(ref), cur = S.refs.data.current || 'HEAD';
  if (!confirm(`'${r.name}' 을(를) 현재 브랜치 '${cur}' 에 병합합니다.\n\n진행할까요?`)) return;
  act(async () => {
    try { return await refOp('merge', { ref }); }
    catch (e) {
      if (!/CONFLICT/.test(e.message)) throw e;
      setTimeout(() => { location.hash = '#/merge'; });   // 충돌 해결 화면으로 이동
      throw new Error(e.message + '\n\n충돌이 발생했습니다. 「교차 병합 & 충돌 해결」 화면에서 해결하세요.');
    }
  }, res => lastLine(res.output) || '병합했습니다.');
}

function refDelete(ref) {
  const r = findRef(ref), what = refKind(ref) === 'tags' ? '태그' : '브랜치';
  if (!confirm(`${what} '${r.name}' 을(를) 삭제합니다.\n\n진행할까요?`)) return;
  act(async () => {
    let res = await refOp('delete', { ref });
    if (res.needForce) {
      if (!confirm(`${res.message}\n\n병합되지 않은 커밋을 잃을 수 있습니다. 강제로 삭제할까요?`)) return false;
      res = await refOp('delete', { ref, force: true });
    }
    return res;
  }, `${what}를 삭제했습니다.`);
}

/** 새 브랜치/태그. 시작점은 목록에서 선택한 항목(없으면 현재 HEAD). */
async function refCreate(tag, startRef) {
  if (!S.refs.data) return toast('Git 작업 사본이 아닙니다.', 'err');
  const start = findRef(startRef), from = start ? start.name : `현재 HEAD (${S.refs.data.current || S.refs.data.head})`;
  const v = await formDialog(tag ? {
    title: '새 태그 (git tag)', ic: 'sell', submit: '태그 생성', note: `대상: ${from}`,
    fields: [
      { name: 'name', label: '태그 이름', placeholder: '예: v1.2.0', required: true },
      { name: 'message', label: '메시지 (선택 사항)', placeholder: '예: 1.2.0 릴리즈', hint: '입력하면 주석 태그(annotated)로, 비우면 가벼운 태그로 만듭니다.' },
    ],
  } : {
    title: '새 브랜치 생성 (git branch)', ic: 'fork_right', submit: '브랜치 생성', note: `시작점: ${from}`,
    fields: [
      { name: 'name', label: '브랜치 이름', placeholder: '예: feature/login', required: true },
      { name: 'checkout', type: 'checkbox', label: '만든 뒤 바로 체크아웃', value: true },
    ],
  });
  if (!v) return;
  const extra = { name: v.name, start: start?.ref };
  if (tag) S.refs.tab = 'tags'; else S.refs.tab = 'local';
  S.refs.sel = `refs/${tag ? 'tags' : 'heads'}/${v.name}`;
  act(() => refOp(tag ? 'tag' : 'create', tag ? { ...extra, message: v.message } : { ...extra, checkout: v.checkout }),
    `${tag ? '태그' : '브랜치'} '${v.name}' 을(를) 만들었습니다.`);
}

// ------------------------------------------------------------------ 패치 & 스태시 관리자

function newStash() { return { items: null, error: null, loading: false, q: '', sel: null, files: null, file: null, diff: null }; }

const curStash = () => S.stash.items?.find(s => s.rev === S.stash.sel);
const stashOp = (opName, extra) => api('stashop', null, { path: S.path, op: opName, ...extra });
const stashKey = s => ({ index: s.index, rev: s.rev });

async function loadStashes() {
  const T = S.stash;
  if (!S.path) { T.error = needPathMsg; return updateStash(); }
  T.loading = true; T.error = null;
  updateStash();
  try { T.items = (await api('stashes', { path: S.path })).items; }
  catch (e) { T.error = e.message; T.items = null; }
  T.loading = false;
  if (T.items && !curStash()) T.sel = T.items[0]?.rev || null;
  updateStash();
  loadStashFiles();
}

async function loadStashFiles() {
  const T = S.stash, s = curStash();
  T.files = null; T.file = null; T.diff = null; T.filesError = null;
  updateStashDetail();
  if (!s) return;
  let files = [];
  try { files = (await api('stash', { path: S.path, ...stashKey(s) })).files; }
  catch (e) { T.filesError = e.message; }
  if (T.sel !== s.rev) return;
  T.files = files;
  updateStashDetail();
  if (files.length) selectStashFile(files[0].path);
}

async function selectStashFile(file) {
  const T = S.stash, s = curStash(), f = T.files?.find(x => x.path === file);
  if (!s || !f) return;
  T.file = file; T.diff = null;
  updateStashDetail();
  let res;
  try { res = await api('stashdiff', { path: S.path, ...stashKey(s), file, untracked: f.untracked ? 1 : 0 }); }
  catch (e) { res = { diff: '', note: e.message }; }
  if (T.sel !== s.rev || T.file !== file) return;
  T.diff = res;
  updateStashDetail();
}

function renderStash() {
  const T = S.stash;
  $('#page').innerHTML = `
<main class="relative pt-12 bg-canvas-default min-h-screen w-full"><div class="flex flex-col w-full">
  <div id="st-bar" class="w-full bg-canvas-subtle border-b border-border-default px-space-md py-space-sm flex flex-wrap items-center justify-between gap-space-sm text-body-compact"></div>
  <div class="w-full grid grid-cols-12 min-h-[calc(100vh-88px)] bg-canvas-default">
    <section class="col-span-12 xl:col-span-4 lg:col-span-5 flex flex-col bg-canvas-subtle border-r border-border-default min-w-0">
      <div class="p-space-md border-b border-border-default bg-canvas-subtle flex flex-col gap-space-sm">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-1.5">${icon('archive', 'text-primary text-[18px]')}
            <h1 class="m-0 font-headline-md text-headline-md text-fg-default tracking-tight">패치 &amp; 스태시 관리자</h1></div>
          <span class="px-1.5 py-0.5 rounded text-[10px] font-code-meta bg-canvas-inset text-fg-muted border border-border-default">Git 스태시</span>
        </div>
        <button type="button" data-act="st-new" class="h-7 px-2.5 rounded bg-primary-container hover:bg-primary text-on-primary font-label-sm text-label-sm flex items-center justify-center gap-1 shadow-sm transition-colors">
          ${icon('add', 'text-[15px]')}<span>새 스태시 저장</span></button>
        <div class="relative mt-0.5">
          ${icon('search', 'absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle text-[15px]')}
          <input id="st-filter" type="text" value="${esc(T.q)}" placeholder="스태시 메시지, 브랜치, 해시 검색"
            class="w-full h-7 pl-8 pr-2 bg-canvas-default rounded text-body-compact font-body-compact text-fg-default placeholder:text-fg-subtle focus:outline-none focus:ring-1 focus:ring-primary-container">
        </div>
      </div>
      <div id="st-list" class="flex-1 overflow-y-auto divide-y divide-border-default bg-canvas-default max-h-[calc(100vh-290px)]"></div>
      <div id="st-foot" class="p-space-sm border-t border-border-default bg-canvas-subtle flex items-center justify-between text-body-compact text-fg-muted"></div>
    </section>
    <section id="st-detail" class="col-span-12 xl:col-span-8 lg:col-span-7 flex flex-col bg-canvas-default min-w-0"></section>
  </div>
</div></main>`;
  updateStash();
  updateStashDetail();
  if (!T.items && !T.error && !T.loading) loadStashes();
}

function updateStash() {
  if (!$('#st-list')) return;
  const T = S.stash, git = S.status?.git, svn = S.status?.svn, items = T.items || [];
  const dirty = git?.available ? git.staged.length + git.changes.length : 0;
  $('#st-bar').innerHTML = `
    <div class="flex items-center gap-space-sm min-w-0 flex-wrap">
      <div class="flex items-center gap-1.5 font-code-meta text-code-meta text-fg-muted min-w-0">
        ${icon('inventory_2', 'text-[15px] text-primary')}
        <span class="text-fg-default font-semibold truncate">${esc(S.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '-')}</span>
        <span class="text-fg-subtle">/</span>
        <span class="px-1.5 py-0.5 rounded bg-canvas-default border border-border-default text-fg-default font-code-compact text-code-compact">${esc(git?.available ? git.branch || '(브랜치 없음)' : 'Git 아님')}</span>
      </div>
      ${svn?.available ? `<span class="text-fg-subtle">|</span><div class="flex items-center gap-1 text-code-compact text-fg-muted">
        ${icon('lock_clock', 'text-[14px] text-svn-accent')}<span>SVN Base: <strong class="text-fg-default font-mono">r${esc(svn.revision)}</strong></span></div>` : ''}
      <span class="text-fg-subtle">|</span>
      <span class="text-[11px] font-code-meta text-fg-muted">작업 트리 변경 <strong class="text-fg-default font-semibold">${dirty}건</strong></span>
    </div>
    <div class="flex items-center gap-space-md">
      <span class="text-[11px] font-code-meta text-fg-muted">총 보관 항목: <strong class="text-fg-default font-semibold">${T.items ? items.length + '개' : '-'}</strong></span>
      <button type="button" data-act="st-reload" class="flex items-center gap-1 px-2 py-0.5 rounded bg-canvas-default hover:bg-canvas-inset border border-border-default text-fg-default text-label-sm font-label-sm transition-colors shadow-sm">
        ${icon('sync', 'text-[14px] text-fg-muted')}<span>스택 갱신</span></button>
    </div>`;

  const q = T.q.toLowerCase();
  const shown = items.filter(s => !q || `stash@{${s.index}} ${s.subject} ${s.branch} ${s.rev}`.toLowerCase().includes(q));
  $('#st-list').innerHTML = T.error ? placeholder(T.error)
    : !T.items ? placeholder('스태시를 불러오는 중...')
      : !shown.length ? placeholder(items.length ? '검색 결과가 없습니다.' : '보관된 스태시가 없습니다.\n「새 스태시 저장」으로 작업 중인 변경을 잠시 치워 둘 수 있습니다.')
        : shown.map(s => {
          const sel = s.rev === T.sel;
          return `
          <div class="p-space-md cursor-pointer transition-colors border-l-[3px] group ${sel ? 'bg-canvas-inset border-primary-container' : 'hover:bg-canvas-subtle border-transparent'}" data-act="st-select" data-rev="${s.rev}">
            <div class="flex items-start justify-between gap-1 mb-1">
              <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                <span class="font-code-meta text-code-meta px-1.5 rounded border ${sel ? 'bg-primary-fixed text-primary font-semibold border-primary-container/30' : 'bg-canvas-subtle text-fg-muted border-border-default'}">stash@{${s.index}}</span>
                ${s.branch ? `<span class="px-1.5 rounded text-[10px] font-code-compact bg-git-accent-subtle text-primary-container border border-git-accent-border">${esc(s.branch)}</span>` : ''}
                <span class="text-[10px] text-fg-subtle">·</span>
                <span class="text-[11px] font-code-meta text-fg-muted" title="${esc(fullDate(s.date))}">${esc(timeAgo(s.date))}</span>
              </div>
              ${sel ? icon('check_circle', 'text-primary text-[16px] shrink-0') : `<span class="font-mono text-[10px] text-fg-subtle">${s.rev.slice(0, 7)}</span>`}
            </div>
            <h2 class="m-0 font-headline-sm text-headline-sm text-fg-default truncate" title="${esc(s.subject)}">${s.custom ? '' : '<span class="text-fg-subtle">WIP · </span>'}${esc(s.title)}</h2>
            <div class="flex items-center justify-between mt-2 text-[11px] font-code-meta text-fg-muted">
              <div class="flex items-center gap-2">
                <span class="text-diff-add-text font-medium font-mono">+${s.add}</span><span class="text-diff-delete-text font-medium font-mono">-${s.del}</span>
                <span class="text-fg-subtle">/ ${s.files} 파일</span>
              </div>
              ${s.untracked ? '<span class="text-fg-subtle font-sans">Untracked 포함</span>' : ''}
            </div>
          </div>`;
        }).join('');
  $('#st-foot').innerHTML = `
    <span class="text-[11px] font-code-meta">스택: ${T.items ? items.length + '개 보관 중' : '-'}</span>
    <button type="button" data-act="st-clear" class="px-2 py-1 rounded hover:bg-diff-delete-bg text-[11px] text-diff-delete-text font-label-sm ${items.length ? '' : 'opacity-40 pointer-events-none'}">스택 정리 (Clear)</button>`;
}

function updateStashDetail() {
  const box = $('#st-detail');
  if (!box) return;
  const T = S.stash, s = curStash();
  if (!s) { box.innerHTML = placeholder(T.items?.length === 0 ? '보관된 스태시가 없습니다.' : '왼쪽에서 스태시를 선택하세요.'); return; }
  const btn = (actName, ic, label, cls = 'bg-canvas-default hover:bg-canvas-inset border border-border-default text-fg-default', icCls = 'text-fg-muted') =>
    `<button type="button" data-act="${actName}" class="h-7 px-2.5 rounded font-label-sm text-label-sm flex items-center gap-1.5 shadow-sm transition-colors ${cls}">${icon(ic, `text-[16px] ${icCls}`)}<span>${label}</span></button>`;
  const badge = (text, cls) => `<span class="px-2 py-1 rounded font-code-meta text-code-meta font-semibold border ${cls}">${text}</span>`;
  const files = T.files === null ? '<span class="text-fg-subtle">불러오는 중...</span>'
    : !T.files.length ? `<span class="text-fg-subtle">${esc(T.filesError || '변경된 파일이 없습니다.')}</span>`
      : T.files.map(f => `
        <button type="button" data-act="st-file" data-file="${esc(f.path)}" title="${esc(f.path)}" class="flex items-center gap-1.5 px-2 py-1 rounded border font-code-compact text-code-compact transition-colors shrink-0 ${T.file === f.path
          ? 'bg-canvas-default border-primary-container text-fg-default font-medium' : 'bg-canvas-subtle hover:bg-canvas-inset border-border-default text-fg-muted hover:text-fg-default'}">
          ${statusLetter(f.status)}<span>${esc(f.path)}</span>
          ${f.add === undefined ? (f.untracked ? '<span class="ml-1 text-[10px] text-fg-subtle">(새 파일)</span>' : '')
          : `<span class="ml-1 text-[10px] text-diff-add-text font-semibold">+${f.add}</span><span class="text-[10px] text-diff-delete-text font-semibold">-${f.del}</span>`}
        </button>`).join('');
  const view = T.diff ? diffView(T.diff) : { html: placeholder(T.file ? 'diff 를 불러오는 중...' : '파일을 선택하면 변경 내용이 표시됩니다.') };
  box.innerHTML = `
  <div class="p-space-md border-b border-border-default bg-canvas-default">
    <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-space-sm pb-space-sm">
      <div class="flex flex-col gap-1 min-w-0">
        <div class="flex items-center gap-2 min-w-0">
          <span class="font-code-meta text-code-meta px-2 py-0.5 rounded bg-primary-fixed text-primary font-bold border border-primary-container/30 shrink-0">stash@{${s.index}}</span>
          <h2 class="m-0 font-headline-lg text-headline-lg text-fg-default tracking-tight truncate" title="${esc(s.subject)}">${esc(s.subject)}</h2>
        </div>
        <div class="flex items-center gap-2 text-body-compact font-body-compact text-fg-muted flex-wrap">
          <span class="flex items-center gap-1">${icon('schedule', 'text-[15px] text-fg-subtle')}${esc(fullDate(s.date))} (${esc(timeAgo(s.date))} 생성)</span>
          <span class="text-fg-subtle">•</span>
          <span class="flex items-center gap-1">${icon('account_circle', 'text-[15px] text-fg-subtle')}작업자: <strong>${esc(s.author)}</strong></span>
          <span class="text-fg-subtle">•</span>
          <span class="font-code-meta text-code-meta text-fg-default">기준 커밋: ${esc(s.base)}</span>
        </div>
      </div>
      <div class="flex items-center gap-1.5 self-start lg:self-center shrink-0">
        ${badge(`총 ${s.files}개 파일 변경`, 'bg-canvas-subtle border-border-default text-fg-default')}
        ${badge(`+${s.add} 줄`, 'bg-diff-add-bg text-diff-add-text border-diff-add-border')}
        ${badge(`-${s.del} 줄`, 'bg-diff-delete-bg text-diff-delete-text border-diff-delete-border')}
      </div>
    </div>
    <div class="pt-space-sm border-t border-border-default/80 flex flex-wrap items-center justify-between gap-space-sm">
      <div class="flex items-center gap-1.5 flex-wrap">
        ${btn('st-pop', 'unarchive', '스태시 적용 (Pop)', 'bg-primary-container hover:bg-primary text-on-primary', '')}
        ${btn('st-apply', 'play_arrow', '스태시 적용만 (Apply)', undefined, 'text-primary')}
        ${btn('st-branch', 'call_split', '브랜치로 추출 (Branch)')}
        ${btn('st-export', 'download', '패치로 내보내기')}
      </div>
      ${btn('st-drop', 'delete', '스태시 삭제 (Drop)', 'bg-canvas-default hover:bg-diff-delete-bg border border-border-default text-diff-delete-text', '')}
    </div>
  </div>
  <div class="px-space-md py-space-sm bg-canvas-subtle border-b border-border-default flex flex-col md:flex-row md:items-center justify-between gap-2">
    <div class="flex items-center gap-1.5 overflow-x-auto text-body-compact font-body-compact min-w-0">
      <span class="font-section-title text-section-title text-fg-muted uppercase mr-1 shrink-0">변경 파일:</span>${files}
    </div>
    <div class="flex items-center gap-2 self-end md:self-auto shrink-0">${T.diff ? countBadges(view.add, view.del) : ''}${modeToggle()}</div>
  </div>
  <div class="flex-1 overflow-auto leading-5 select-text bg-canvas-default max-h-[calc(100vh-300px)] min-h-[240px]">${view.html}</div>`;
}

async function stashNew() {
  const git = S.status?.git;
  if (!git?.available) return toast('Git 작업 사본이 아닙니다.', 'err');
  const v = await formDialog({
    title: '새 Git 스태시 저장 (git stash push)', ic: 'archive', submit: '스태시 생성',
    note: '스태시하면 작업 폴더의 변경이 치워집니다.' + (S.status.svn?.available ? ' 같은 폴더를 쓰는 SVN 변경 목록에서도 함께 사라졌다가, 스태시를 적용하면 돌아옵니다. .svn 폴더는 스태시에 넣지 않습니다.' : ''),
    fields: [
      { name: 'message', label: '스태시 메시지 (선택 사항)', placeholder: '예: [WIP] 리팩토링 중 임시 저장', hint: '비워 두면 최근 커밋 제목이 자동으로 붙습니다.' },
      { name: 'untracked', type: 'checkbox', label: '추적되지 않는 파일 포함 (--include-untracked)' },
      { name: 'keepIndex', type: 'checkbox', label: '인덱스(스테이징) 상태 유지 (--keep-index)' },
    ],
  });
  if (!v) return;
  S.stash.sel = null;   // 새로 만든 항목(stash@{0})을 선택
  act(() => stashOp('push', v), res => (/No local changes/.test(res.output) ? '저장할 변경 사항이 없습니다.' : '스태시에 저장했습니다.'));
}

function stashRun(opName, okMessage, confirmText) {
  const s = curStash();
  if (!s || (confirmText && !confirm(confirmText(s)))) return;
  act(async () => {
    try { return await stashOp(opName, stashKey(s)); }
    catch (e) { throw new Error(e.message + (/conflict/i.test(e.message) ? '\n\n충돌한 파일은 「교차 병합 & 충돌 해결」 화면에서 해결하세요. 스태시는 삭제되지 않고 남아 있습니다.' : '')); }
  }, okMessage);
}

async function stashBranch() {
  const s = curStash();
  if (!s) return;
  const v = await formDialog({
    title: `stash@{${s.index}} 을 브랜치로 추출 (git stash branch)`, ic: 'call_split', submit: '브랜치 생성',
    note: `기준 커밋 ${s.base} 에서 새 브랜치를 만들어 체크아웃하고 이 스태시를 적용합니다. 성공하면 스태시는 목록에서 제거됩니다.`,
    fields: [{ name: 'name', label: '브랜치 이름', placeholder: '예: wip/refactor', required: true }],
  });
  if (v) act(() => stashOp('branch', { ...stashKey(s), name: v.name }), `브랜치 '${v.name}' (으)로 추출했습니다.`);
}

async function stashExport() {
  const s = curStash();
  if (!s) return;
  try {
    const res = await fetch('/api/stashpatch?' + new URLSearchParams({ path: S.path, ...stashKey(s) }));
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || '패치를 만들 수 없습니다.');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || 'stash.patch';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`${a.download} 로 내보냈습니다.`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

// ------------------------------------------------------------------ 교차 병합 & 충돌 해결

function newMerge() {
  return { data: null, error: null, sel: null, file: null, fileError: null, fileKey: '',
    picks: {},            // 파일 키 → { hash, c: { 구간 번호: 'ours'|'theirs'|'both'|{text} } }
    open: {}, edit: null, editText: '', cur: -1, done: [], view: store.get('mergeView', '3way') };
}

const MERGE_OP = { merge: '병합', rebase: '리베이스', 'cherry-pick': '체리픽', revert: '되돌리기' };
const MERGE_OBJ = { merge: '병합을', rebase: '리베이스를', 'cherry-pick': '체리픽을', revert: '되돌리기를' };   // 목적격 조사
const PICK_LABEL = { ours: 'Ours 수락됨', theirs: 'Theirs 수락됨', both: '양쪽 모두 반영됨' };
const MG_KEEP = 4;   // 충돌 구간 앞뒤로 펼쳐 두는 문맥 줄 수
const MG_NUM = 'w-10 px-1 text-right text-fg-subtle select-none bg-canvas-subtle border-r border-border-muted shrink-0';

const mergeItems = () => {
  const d = S.merge.data;
  return d ? ['git', 'svn'].flatMap(scm => (d[scm]?.files || []).map(f => ({ ...f, scm, key: scm + ':' + f.path }))) : [];
};
const curMergeItem = () => mergeItems().find(i => i.key === S.merge.sel);
const mergePicks = () => S.merge.picks[S.merge.sel]?.c || {};
const mergeConfs = () => (S.merge.file?.segments || []).filter(s => s.t === 'conf');
const scmPill = scm => `<span class="px-1 rounded text-[10px] font-code-meta border ${scm === 'git'
  ? 'bg-git-accent-subtle text-primary-container border-git-accent-border' : 'bg-svn-accent-subtle text-svn-accent border-svn-accent-border'}">${scm.toUpperCase()}</span>`;

/** 이미 해결한 파일: Git 이 기록해 둔 목록 + 이 화면에서 방금 해결한 파일. */
function mergeResolved() {
  const open = new Set(mergeItems().map(i => i.key));
  const keys = [...(S.merge.data?.git?.resolved || []).map(p => 'git:' + p), ...S.merge.done];
  return [...new Set(keys)].filter(k => !open.has(k));
}

let mergeSeq = 0;
async function loadMerge() {
  const T = S.merge;
  if (!S.path) { T.error = needPathMsg; T.data = null; return updateMerge(); }
  const seq = ++mergeSeq;
  T.error = null;
  updateMerge();
  let data = null;
  try { data = await api('conflicts', { path: S.path }); }
  catch (e) { T.error = e.message; }
  if (seq !== mergeSeq) return;
  T.data = data;
  const items = mergeItems();
  if (!items.length && !data?.git?.state) T.done = [];
  if (!curMergeItem()) { T.sel = items[0]?.key || null; T.edit = null; }
  await loadMergeFile();
}

async function loadMergeFile() {
  const T = S.merge, it = curMergeItem(), seq = mergeSeq;
  T.fileError = null;
  if (!it) { T.file = null; return updateMerge(); }
  let file = null;
  try { file = await api('conflict', { path: S.path, scm: it.scm, file: it.path }); }
  catch (e) { T.fileError = e.message; }
  if (seq !== mergeSeq || T.sel !== it.key) return;
  // 파일 내용이 바뀌었으면 구간 번호가 달라졌을 수 있으므로 선택을 버린다
  if (T.picks[it.key] && T.picks[it.key].hash !== file?.hash) { delete T.picks[it.key]; T.edit = null; }
  const fileKey = it.key + '@' + (file?.hash || '');
  if (T.fileKey !== fileKey) { T.fileKey = fileKey; T.open = {}; T.cur = -1; }
  T.file = file;
  updateMerge();
}

function renderMerge() {
  $('#page').innerHTML = `
<main class="relative pt-14 w-full px-4 lg:px-8 bg-surface min-h-screen"><div class="flex flex-col w-full pb-8">
  <div id="mg-banner"></div><div id="mg-tabs"></div><div id="mg-editor"></div><div id="mg-dock"></div>
</div></main>`;
  updateMerge();
  loadMerge();
}

function updateMerge() {
  if (!$('#mg-banner')) return;
  const T = S.merge, d = T.data, items = mergeItems(), done = mergeResolved(), it = curMergeItem();
  const state = d?.git?.state, total = items.length + done.length;
  const btn = (actName, ic, label, cls = 'text-fg-default hover:bg-canvas-inset') =>
    `<button type="button" data-act="${actName}" class="h-7 px-space-sm bg-canvas-default border border-border-default rounded flex items-center gap-space-xs font-label-sm text-label-sm transition-colors ${cls}">${icon(ic, 'text-[15px]')}<span>${label}</span></button>`;

  // 상단 알림 띠
  const tone = items.length ? ['bg-diff-modify-bg border-diff-modify-border', 'warning', 'text-diff-modify-text']
    : state ? ['bg-diff-add-bg border-diff-add-border', 'check_circle', 'text-diff-add-text']
      : ['bg-canvas-subtle border-border-default', d ? 'check_circle' : 'sync', 'text-fg-muted'];
  const title = !d ? (T.error || '충돌 상태를 확인하는 중...')
    : items.length ? '3-Way 병합 충돌 발생'
      : state ? `모든 충돌을 해결했습니다. ${MERGE_OBJ[state.op]} 마무리하세요.` : '해결할 충돌이 없습니다';
  const facts = [];
  if (total) {
    facts.push(`<span class="inline-flex items-center px-space-xs py-[2px] rounded bg-diff-delete-bg text-diff-delete-text font-code-compact font-medium text-code-compact">${total}개 파일 중 ${items.length}개 미해결</span>`);
    facts.push(`<span class="inline-flex items-center px-space-xs py-[2px] rounded bg-diff-add-bg text-diff-add-text font-code-compact font-medium text-code-compact">${done.length}개 해결 완료</span>`);
  }
  if (state) facts.push(`<span class="font-code-compact text-code-compact text-fg-muted">Git ${MERGE_OP[state.op]}: ${esc(state.theirs?.name || state.theirs?.sha || '?')} → ${esc(d.git.branch || 'HEAD')}</span>`);
  if (d?.svn?.files.length) facts.push(`<span class="font-code-compact text-code-compact text-fg-muted">SVN ${esc(d.svn.relUrl)} r${esc(d.svn.revision)}</span>`);
  $('#mg-banner').innerHTML = `
  <div class="${tone[0]} border rounded-lg p-space-md mb-space-md flex flex-col md:flex-row md:items-center justify-between gap-space-md shadow-sm">
    <div class="flex items-start md:items-center gap-space-md min-w-0">
      ${icon(tone[1], `${tone[2]} text-[22px] shrink-0`)}
      <div class="flex flex-col gap-y-space-xs min-w-0">
        <div class="flex flex-col sm:flex-row sm:items-center gap-x-space-md gap-y-space-xs flex-wrap">
          <span class="font-headline-sm text-headline-sm text-fg-default font-semibold">${esc(title)}</span>
          <div class="flex items-center gap-space-xs flex-wrap text-body-compact font-body-compact text-fg-muted">${facts.join('<span class="mx-0.5">•</span>')}</div>
        </div>
        ${state?.op === 'rebase' ? '<span class="text-[11px] text-fg-muted">리베이스 중에는 OURS 가 새 기준 브랜치 쪽, THEIRS 가 옮겨 적용하는 내 커밋입니다.</span>' : ''}
      </div>
    </div>
    <div class="flex items-center gap-space-sm self-end md:self-auto shrink-0">
      ${btn('mg-reload', 'sync', '새로 고침')}
      ${state ? btn('mg-abort', 'close', `${MERGE_OP[state.op]} 중단 (Abort)`, 'text-diff-delete-text hover:bg-diff-delete-bg') : ''}
    </div>
  </div>`;

  // 파일 탭 + 보기 전환
  const tab = i => {
    const sel = i.key === T.sel;
    return `<button type="button" data-act="mg-select" data-key="${esc(i.key)}" title="${esc(i.desc)}" class="flex items-center gap-space-sm px-space-md py-space-xs rounded border font-body-compact text-body-compact shrink-0 transition-colors ${sel
      ? 'bg-canvas-default border-border-default shadow-sm text-fg-default font-medium' : 'hover:bg-canvas-inset border-transparent text-fg-muted'}">
      <span class="w-2 h-2 rounded-full bg-diff-delete-text shrink-0 ${sel ? 'animate-pulse' : ''}"></span>
      ${scmPill(i.scm)}<span class="font-code-body text-code-body">${esc(i.path)}</span>
      <span class="px-space-xs py-[1px] bg-diff-delete-bg text-diff-delete-text text-[10px] font-code-compact rounded border border-diff-delete-border">${i.blocks ? `충돌 ${i.blocks}건` : esc(i.desc)}</span>
    </button>`;
  };
  const doneTab = key => `
    <span class="flex items-center gap-space-sm px-space-md py-space-xs rounded border border-transparent text-fg-muted font-body-compact text-body-compact shrink-0">
      ${icon('check_circle', 'text-diff-add-text text-[16px]')}${scmPill(key.slice(0, 3))}
      <span class="font-code-body text-code-body">${esc(key.slice(4))}</span>
      <span class="px-space-xs py-[1px] bg-diff-add-bg text-diff-add-text text-[10px] font-code-compact rounded">해결됨</span>
    </span>`;
  $('#mg-tabs').innerHTML = total ? `
  <div class="bg-canvas-subtle border border-border-default rounded-t-lg flex flex-col md:flex-row items-stretch md:items-center justify-between px-space-md py-space-xs gap-space-sm">
    <div class="flex items-center gap-space-xs overflow-x-auto py-space-xs min-w-0">
      <span class="font-section-title text-section-title uppercase text-fg-muted mr-space-xs shrink-0 flex items-center gap-1">${icon('rule', 'text-[14px]')}파일 목록:</span>
      ${items.map(tab).join('')}${done.map(doneTab).join('')}
    </div>
    <div class="flex items-center bg-canvas-default border border-border-default rounded p-[2px] self-end md:self-auto shrink-0">
      ${[['3way', '3-Way Split'], ['result', '결과만']].map(([v, label]) => `<button type="button" data-act="mg-view" data-view="${v}" class="px-space-sm py-[2px] font-label-sm text-label-sm rounded transition-colors ${T.view === v
    ? 'bg-canvas-inset text-fg-default font-medium' : 'text-fg-muted hover:text-fg-default'}">${label}</button>`).join('')}
    </div>
  </div>` : '';

  // 편집 영역
  const f = T.file;
  const box = html => `<div class="border border-border-default ${total ? 'border-t-0' : 'rounded-lg'} bg-canvas-default">${html}</div>`;
  $('#mg-editor').innerHTML = !d ? (T.error ? '' : box(placeholder('불러오는 중...')))
    : !it ? box(placeholder(state ? '남은 충돌이 없습니다. 아래 버튼으로 마무리하세요.'
      : 'Git 병합·리베이스·스태시 적용이나 SVN 업데이트에서 충돌이 생기면 여기에 표시됩니다.\nSVN 업데이트는 「CLI 콘솔」에서 svn update 로 실행할 수 있습니다.'))
      : T.fileError ? box(placeholder(T.fileError))
        : !f ? box(placeholder('파일을 불러오는 중...'))
          : box(f.kind === 'whole' ? mergeWholeHtml(it, f) : mergeTextHtml(it, f));

  // 하단 도크
  const confs = mergeConfs(), picked = confs.filter(c => mergePicks()[c.id]).length;
  const pct = total ? Math.round(done.length / total * 1000) / 10 : 0;
  const primary = 'h-8 px-space-lg bg-primary-container hover:bg-primary text-on-primary font-label-sm text-label-sm font-semibold rounded flex items-center gap-space-xs shadow-sm transition-colors shrink-0';
  const navBtn = (actName, ic, label) => `<button type="button" data-act="${actName}" class="h-8 px-space-md bg-canvas-default hover:bg-canvas-inset border border-border-default rounded text-fg-default font-label-sm text-label-sm flex items-center gap-space-xs transition-colors">${icon(ic, 'text-[16px]')}<span>${label}</span></button>`;
  let action = '';
  if (f?.kind === 'text' && confs.length) {
    action = `<button type="button" data-act="mg-apply" class="${primary} ${picked ? '' : 'opacity-50 pointer-events-none'}">${icon(picked === confs.length ? 'done_all' : 'save', 'text-[16px]')}
      <span>${picked === confs.length ? '이 파일 해결 완료 (저장)' : `선택한 ${picked}/${confs.length}개 구간 저장`}</span></button>`;
  } else if (f?.kind === 'text') {
    action = `<button type="button" data-act="mg-whole" data-op="mark" class="${primary}">${icon('check', 'text-[16px]')}<span>충돌 표식 없음 — 해결됨으로 표시</span></button>`;
  } else if (!items.length && state) {
    action = `<button type="button" data-act="mg-continue" class="${primary}">${icon('done_all', 'text-[16px]')}
      <span>${state.op === 'merge' ? '모든 충돌 해결 완료 및 병합 커밋 생성' : `${MERGE_OP[state.op]} 계속 진행 (--continue)`}</span></button>`;
  }
  $('#mg-dock').innerHTML = !d || !(total || state) ? '' : `
  <div class="mt-space-md bg-canvas-subtle border border-border-default rounded-lg p-space-md flex flex-col lg:flex-row items-center justify-between gap-space-md shadow-sm">
    <div class="flex flex-col sm:flex-row items-center gap-space-lg w-full lg:w-auto">
      <div class="flex items-center gap-space-md">
        <div class="w-9 h-9 rounded-full bg-diff-modify-bg border border-diff-modify-border flex items-center justify-center shrink-0">${icon('merge_type', 'text-diff-modify-text text-[20px]')}</div>
        <div class="flex flex-col">
          <div class="flex items-center gap-space-xs">
            <span class="font-headline-sm text-headline-sm text-fg-default font-semibold">전체 해결 진척도</span>
            <span class="font-code-compact text-code-compact text-primary font-bold">${pct}% (${done.length}/${total} 파일)</span>
          </div>
          <span class="font-body-compact text-body-compact text-fg-muted">${confs.length ? `이 파일: 충돌 구간 ${confs.length}개 중 ${picked}개 선택됨` : items.length ? `남은 충돌 파일 ${items.length}개` : '남은 충돌 없음'}</span>
        </div>
      </div>
      <div class="w-full sm:w-48 bg-border-default h-2 rounded-full overflow-hidden shrink-0"><div class="bg-primary-container h-full rounded-full transition-all duration-300" style="width:${pct}%"></div></div>
    </div>
    ${confs.length ? `<div class="flex items-center gap-space-xs">${navBtn('mg-prev', 'arrow_upward', '이전 충돌 (Alt+↑)')}${navBtn('mg-next', 'arrow_downward', '다음 충돌 (Alt+↓)')}</div>` : ''}
    <div class="flex flex-col sm:flex-row items-center gap-space-md w-full lg:w-auto justify-end">${action}</div>
  </div>`;
}

/** 구간으로 나눌 수 없는 충돌(바이너리, 한쪽 삭제, 트리 충돌 등): 파일 단위로 정한다. */
function mergeWholeHtml(it, f) {
  const label = {
    ours: f.sides.ours ? 'Ours 수락 — 현재 작업 사본 쪽 파일 사용' : 'Ours 수락 — 파일 삭제',
    theirs: f.sides.theirs ? 'Theirs 수락 — 가져오는 쪽 파일 사용' : 'Theirs 수락 — 파일 삭제',
    mark: '지금 파일 상태 그대로 해결 표시',
  };
  const cls = { ours: 'text-svn-accent hover:bg-svn-accent-subtle', theirs: 'text-primary hover:bg-git-accent-subtle', mark: 'text-fg-default hover:bg-canvas-inset' };
  const guide = f.type === 'tree' ? 'SVN 트리 충돌은 작업 사본을 원하는 상태로 맞춘 뒤 해결 표시만 할 수 있습니다.'
    : '구간별로 고를 수 없는 충돌입니다. 파일 단위로 어느 쪽을 쓸지 정하세요.';
  return `
  <div class="p-space-xl flex flex-col items-center gap-space-md text-center">
    ${icon('rule', 'text-diff-modify-text text-[28px]')}
    <div class="flex items-center gap-space-sm">${scmPill(it.scm)}<span class="font-code-body text-code-body text-fg-default font-semibold break-all">${esc(it.path)}</span></div>
    <div class="text-body-compact text-fg-muted max-w-xl">${esc(it.desc)}${f.note ? ' · ' + esc(f.note) : ''}<br>${guide}</div>
    <div class="flex flex-wrap items-center justify-center gap-space-sm">
      ${f.options.map(o => `<button type="button" data-act="mg-whole" data-op="${o}" class="h-8 px-space-md bg-canvas-default border border-border-default rounded font-label-sm text-label-sm transition-colors ${cls[o]}">${label[o]}</button>`).join('')}
    </div>
  </div>`;
}

const pickLines = (seg, p) => p === 'ours' ? seg.ours : p === 'theirs' ? seg.theirs : p === 'both' ? [...seg.ours, ...seg.theirs]
  : p.text ? p.text.replace(/\n$/, '').split('\n') : [];

/** 3-Way 편집기. 구간(문맥/충돌)마다 한 행을 만들어 세 칸의 높이가 저절로 맞게 한다. */
function mergeTextHtml(it, f) {
  const T = S.merge, three = T.view === '3way', picks = mergePicks(), segs = f.segments;
  const git = T.data.git, state = it.scm === 'git' ? git.state : null;
  const first = segs.find(s => s.t === 'conf');
  const sideCls = three ? 'hidden xl:block min-w-0' : 'hidden';
  const row = (l, c, r, cls = '') => `<div class="grid ${three ? 'xl:grid-cols-3' : ''} ${cls}">
    <div class="${sideCls} bg-git-accent-subtle xl:border-r border-border-default">${three ? l : ''}</div>
    <div class="min-w-0 bg-canvas-default">${c}</div>
    <div class="${sideCls} bg-svn-accent-subtle xl:border-l border-border-default">${three ? r : ''}</div></div>`;
  const line = (no, text, rowCls = 'hover:bg-canvas-inset') =>
    `<div class="flex min-h-[20px] ${rowCls}"><span class="${MG_NUM}">${no}</span><span class="px-space-md text-fg-default whitespace-pre-wrap break-all min-w-0">${esc(text)}</span></div>`;
  const sline = text => `<div class="min-h-[20px] px-space-md text-fg-default whitespace-pre-wrap break-all">${esc(text)}</div>`;
  const note = text => `<div class="px-space-md py-0.5 text-fg-subtle italic select-none">${text}</div>`;

  // 머리글
  const head = (ic, tint, title, extra) => `<div class="h-10 px-space-md border-b border-border-default flex items-center justify-between gap-space-sm">
    <div class="flex items-center gap-space-sm min-w-0">${icon(ic, `${tint} text-[18px] shrink-0`)}<span class="font-headline-sm text-headline-sm ${tint} font-semibold truncate">${title}</span></div>
    <div class="flex items-center gap-space-xs shrink-0 min-w-0">${extra}</div></div>`;
  const sub = html => `<div class="px-space-md py-space-xs border-b border-border-muted flex items-center justify-between gap-space-sm text-code-compact font-code-compact text-fg-muted min-h-[28px]">${html}</div>`;
  const who = c => c ? `<span class="truncate">commit <strong class="text-fg-default font-semibold">${esc(c.sha)}</strong> (${esc(c.author)}) ${esc(c.subject)}</span>` : '';
  const tag = (text, cls) => text ? `<span class="px-space-xs py-[2px] font-code-compact text-code-compact rounded border truncate max-w-[180px] ${cls}">${esc(text)}</span>` : '';
  const pickedCount = segs.filter(s => s.t === 'conf' && picks[s.id]).length;
  const bulk = (p, label, cls) => `<button type="button" data-act="mg-pick-all" data-pick="${p}" class="underline hover:no-underline ${cls}">${label}</button>`;
  const header = row(
    head('fork_right', 'text-primary-container', 'THEIRS (가져오는 변경)', tag(first?.theirsLabel, 'bg-primary-fixed text-primary border-primary-fixed-dim'))
    + sub(state ? who(state.theirs) : it.scm === 'svn' ? '<span>서버에서 받은 변경</span>' : '<span>적용하려던 변경</span>'),
    `<div class="bg-canvas-subtle">${head('edit_document', 'text-diff-modify-text', '<span class="text-fg-default">병합 결과 (작업 파일)</span>',
      '<span class="w-2 h-2 rounded-full bg-diff-modify-text"></span><span class="font-label-sm text-label-sm text-fg-muted font-medium">편집 가능</span>')}
     ${sub(`<span>${esc(f.encoding.toUpperCase())} · 충돌 ${f.blocks}구간 중 ${pickedCount}개 선택</span>
       ${f.blocks > 1 ? `<span class="flex items-center gap-2 shrink-0">${bulk('theirs', '모두 Theirs', 'text-primary')}${bulk('ours', '모두 Ours', 'text-svn-accent')}</span>` : ''}`)}</div>`,
    head('history_edu', 'text-svn-accent', 'OURS (현재 작업 사본)', tag(first?.oursLabel, 'bg-canvas-default text-svn-accent border-svn-accent-border'))
    + sub(it.scm === 'svn' ? '<span>내 로컬 수정</span>' : who(state?.ours) || `<span>HEAD ${esc(git.head)}</span>`),
    'sticky top-12 z-10 shadow-sm');

  // 문맥 구간: 충돌에 가까운 몇 줄만 보이고 나머지는 접는다
  const ctxHtml = (seg, idx, numbered) => {
    const n = seg.lines.length, before = idx > 0, after = idx < segs.length - 1;
    const all = T.open[idx] || n <= MG_KEEP * 2 + 2;
    const shown = i => all || (before && i < MG_KEEP) || (after && i >= n - MG_KEEP);
    const fold = count => `<button type="button" data-act="mg-open" data-idx="${idx}" class="w-full px-space-md py-0.5 text-left text-fg-subtle hover:text-fg-default bg-canvas-subtle/60 hover:bg-canvas-inset select-none">··· ${count}줄 숨김 (펼치기)</button>`;
    let html = '', hidden = 0;
    for (let i = 0; i < n; i++) {
      const gap = seg.gap && i === seg.gap.at ? seg.gap.count : 0;
      if (!shown(i)) { hidden += gap + 1; continue; }
      if (hidden + gap && (hidden || !all)) { html += fold(hidden + gap); hidden = 0; }
      else if (gap) html += note(`··· ${gap}줄 생략 (긴 문맥은 표시하지 않습니다) ···`);
      const no = seg.start + i + (seg.gap && i >= seg.gap.at ? seg.gap.count : 0);
      html += numbered ? line(no, seg.lines[i]) : sline(seg.lines[i]);
    }
    return html + (hidden ? fold(hidden) : '');
  };

  // 충돌 구간
  const confCenter = seg => {
    const p = picks[seg.id], editing = T.edit === seg.id;
    const tb = (label, actName, cls, pick) => `<button type="button" data-act="${actName}" data-id="${seg.id}" ${pick ? `data-pick="${pick}"` : ''} class="h-6 px-space-xs bg-canvas-default border border-border-default rounded font-label-sm text-label-sm flex items-center gap-1 transition-colors ${cls}">${label}</button>`;
    const plain = 'text-fg-default hover:bg-canvas-inset';
    const tools = editing ? tb('적용', 'mg-edit-ok', 'text-primary hover:bg-git-accent-subtle') + tb('취소', 'mg-edit-cancel', plain)
      : (p ? tb('다시 선택', 'mg-unpick', plain)
        : tb('Theirs 수락', 'mg-pick', 'text-primary hover:bg-git-accent-subtle', 'theirs') + tb('Ours 수락', 'mg-pick', 'text-svn-accent hover:bg-svn-accent-subtle', 'ours') + tb('양쪽 모두 반영', 'mg-pick', plain, 'both'))
      + tb('직접 편집', 'mg-edit', plain);
    const bar = `<div class="px-space-md py-space-xs border-b flex flex-wrap items-center justify-between gap-space-xs ${p ? 'bg-diff-add-bg border-diff-add-border' : 'bg-diff-modify-bg border-diff-modify-border'}">
      <span class="font-label-sm text-label-sm font-semibold flex items-center gap-1 ${p ? 'text-diff-add-text' : 'text-diff-modify-text'}">${icon(p ? 'check_circle' : 'call_split', 'text-[15px]')}충돌 구간 #${seg.id}${p ? ' · ' + (PICK_LABEL[p] || '직접 편집됨') : ''}</span>
      <div class="flex items-center gap-space-xs">${tools}</div></div>`;
    let body;
    if (editing) {
      body = `<textarea id="mg-edit" spellcheck="false" rows="${Math.min(30, T.editText.split('\n').length + 1)}" class="block w-full px-space-md py-1 bg-canvas-default font-code-body text-code-body leading-[20px] text-fg-default focus:outline-none focus:ring-1 focus:ring-primary-container resize-y">${esc(T.editText)}</textarea>`;
    } else if (p) {
      const lines = pickLines(seg, p);
      body = lines.length ? lines.map(t => line('', t, 'bg-diff-add-bg/40')).join('') : note('(이 구간은 비워집니다)');
    } else {
      const mark = (text, cls) => `<div class="flex px-space-md py-[2px] font-label-sm text-label-sm font-semibold ${cls}">${text}</div>`;
      body = mark(`&lt;&lt;&lt;&lt;&lt;&lt;&lt; ${esc(seg.oursLabel)} (OURS)`, 'bg-svn-accent-subtle text-svn-accent border-b border-svn-accent-border')
        + seg.ours.map((t, i) => line(seg.oursStart + i, t, 'bg-svn-accent-subtle')).join('')
        + (seg.base ? mark('||||||| 공통 조상 (BASE)', 'bg-canvas-subtle text-fg-muted')
          + seg.base.map((t, i) => line(seg.oursStart + seg.ours.length + 1 + i, t, 'bg-canvas-subtle opacity-70')).join('') : '')
        + mark('=======', 'bg-diff-modify-bg text-diff-modify-text border-y border-diff-modify-border')
        + seg.theirs.map((t, i) => line(seg.theirsStart + i, t, 'bg-git-accent-subtle')).join('')
        + mark(`&gt;&gt;&gt;&gt;&gt;&gt;&gt; ${esc(seg.theirsLabel)} (THEIRS)`, 'bg-git-accent-subtle text-primary-container border-t border-git-accent-border');
    }
    return `<div id="mg-c${seg.id}" class="scroll-mt-36 border-y-2 bg-diff-modify-bg/30 ${p ? 'border-diff-add-border' : 'border-diff-modify-text'}">${bar}${body}</div>`;
  };
  const confSide = (seg, side) => {
    const theirs = side === 'theirs', lines = seg[side], p = picks[seg.id], on = p === side || p === 'both';
    const tint = theirs ? 'text-primary-container' : 'text-svn-accent';
    return `<div class="h-full border-y-2 ${theirs ? 'border-git-accent-border' : 'border-svn-accent-border'}">
      <div class="flex px-space-md py-space-xs font-label-sm text-label-sm font-semibold justify-between items-center gap-2 min-h-[33px] ${tint}">
        <span class="truncate">#${seg.id} ${theirs ? 'THEIRS' : 'OURS'} · ${esc(theirs ? seg.theirsLabel : seg.oursLabel)}</span>
        ${on ? `<span class="flex items-center gap-1 shrink-0">${icon('check', 'text-[14px]')}선택됨</span>`
        : `<button type="button" data-act="mg-pick" data-id="${seg.id}" data-pick="${side}" class="text-[11px] underline hover:no-underline font-medium shrink-0">이 블록 선택</button>`}
      </div>
      ${lines.length ? lines.map(sline).join('') : note('(이 쪽에는 줄이 없습니다)')}</div>`;
  };

  const rows = segs.map((seg, idx) => seg.t === 'ctx'
    ? row(three ? ctxHtml(seg, idx, false) : '', ctxHtml(seg, idx, true), three ? ctxHtml(seg, idx, false) : '')
    : row(confSide(seg, 'theirs'), confCenter(seg), confSide(seg, 'ours')));
  return header + `<div class="font-code-body text-code-body leading-[20px] select-text">${rows.join('')}</div>`;
}

// 조작 --------------------------------------------------------------

function mergePick(id, value) {
  const T = S.merge;
  if (!T.file?.hash) return;
  (T.picks[T.sel] ||= { hash: T.file.hash, c: {} }).c[id] = value;
  if (T.edit === id) T.edit = null;
  updateMerge();
}

function mergeEdit(id) {
  const T = S.merge, seg = mergeConfs().find(c => c.id === id);
  if (!seg) return;
  const p = mergePicks()[id];
  T.edit = id;
  T.editText = (p ? pickLines(seg, p) : [...seg.ours, ...seg.theirs]).join('\n');
  updateMerge();
  $('#mg-edit')?.focus();
}

function mergeJump(dir) {
  const T = S.merge, confs = mergeConfs();
  if (!confs.length) return;
  T.cur = (Math.max(T.cur, dir > 0 ? -1 : 0) + dir + confs.length) % confs.length;
  $('#mg-c' + confs[T.cur].id)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

const resolveApi = (it, extra) => api('resolve', null, { path: S.path, scm: it.scm, file: it.path, ...extra });

function mergeApply() {
  const T = S.merge, it = curMergeItem(), choices = mergePicks();
  if (!it || !T.file || !Object.keys(choices).length) return;
  act(async () => {
    const res = await resolveApi(it, { op: 'apply', hash: T.file.hash, choices });
    delete T.picks[it.key];
    if (res.resolved) T.done.push(it.key);
    return res;
  }, res => res.resolved ? `${it.path} 을(를) 해결했습니다.` : `저장했습니다. 이 파일에 충돌 구간이 ${res.remaining}개 남았습니다.`);
}

function mergeWhole(opName) {
  const T = S.merge, it = curMergeItem(), f = T.file;
  if (!it || !f) return;
  const what = opName === 'mark' ? '지금 작업 폴더에 있는 파일 상태 그대로 해결된 것으로 표시합니다.'
    : `${opName === 'ours' ? 'OURS (현재 작업 사본)' : 'THEIRS (가져오는 변경)'} 쪽으로 파일 전체를 정합니다. `
    + (f.sides[opName] ? '작업 폴더의 파일을 그쪽 내용으로 덮어씁니다.' : '그쪽에는 파일이 없으므로 파일을 삭제합니다.');
  if (!confirm(`${it.path}\n\n${what}\n\n진행할까요?`)) return;
  act(async () => {
    const res = await resolveApi(it, { op: opName });
    delete T.picks[it.key];
    T.done.push(it.key);
    return res;
  }, `${it.path} 을(를) 해결했습니다.`);
}

function mergeFinish(opName) {
  const T = S.merge, state = T.data?.git?.state;
  if (!state) return;
  const name = MERGE_OP[state.op], obj = MERGE_OBJ[state.op];
  if (!confirm(opName === 'abort'
    ? `진행 중인 ${obj} 중단하고 시작하기 전 상태로 되돌립니다.\n지금까지 해결한 내용은 사라집니다.\n\n진행할까요?`
    : state.op === 'merge' ? `'${state.theirs?.name || state.theirs?.sha || ''}' 병합 커밋을 만듭니다.\n\n진행할까요?`
      : `${obj} 계속 진행합니다 (--continue).\n\n진행할까요?`)) return;
  act(async () => {
    const res = await api('mergeop', null, { path: S.path, op: opName });
    if (!res.ok) throw new Error(res.output || `${name} 작업에 실패했습니다.`);
    T.picks = {}; T.done = [];
    return res;
  }, res => opName === 'abort' ? `${obj} 중단했습니다.` : lastLine(res.output) || `${obj} 마쳤습니다.`);
}

// ------------------------------------------------------------------ CLI 콘솔 & 명령 팔레트

function newCli() { return { entries: [], running: null, auto: true, full: false, info: null, q: '', hi: -1, sugOff: false }; }

// [명령, 설명, 바로 실행해도 되는 조회 명령인가]
const CLI_CATALOG = [
  ['git status', '작업 트리 상태', 1],
  ['git log --graph --oneline -n 20', '최근 커밋 그래프', 1],
  ['git diff --stat', '변경 규모 요약', 1],
  ['git branch -vv', '브랜치와 추적 상태', 1],
  ['git remote -v', '원격 저장소 목록', 1],
  ['git stash list', '스태시 목록', 1],
  ['git fetch --all --prune', '원격 변경 가져오기', 0],
  ['git stash pop', '최근 스태시 적용', 0],
  ['git merge --abort', '진행 중인 병합 중단', 0],
  ['git rebase --continue', '리베이스 계속', 0],
  ['svn status', '로컬 변경 목록', 1],
  ['svn status -u', '서버와 비교 (원격 변경 검사)', 1],
  ['svn info', '작업 사본 정보', 1],
  ['svn log -l 10', '최근 리비전 10개', 1],
  ['svn diff --summarize', '변경 파일 요약', 1],
  ['svn update', '서버 최신 리비전으로 갱신', 0],
  ['svn cleanup', '작업 사본 잠금 정리', 0],
  ['svn resolve --accept working <path>', '충돌 해결 표시', 0],
  ['svn lock <path>', '파일 잠금 획득', 0],
  ['svn unlock <path>', '파일 잠금 해제', 0],
  ['svn revert <path>', '로컬 변경 되돌리기', 0],
];
const CLI_QUICK = ['git status', 'svn status -u', 'git log --graph --oneline -n 20', 'svn info', 'svn update', 'git stash list'];
const CLI_HELP = `SCM View CLI 콘솔
  · 열려 있는 작업 사본 폴더에서 git / svn 명령을 그대로 실행합니다.
  · 셸이 아니므로 파이프(|), 리다이렉트(>), && 는 쓸 수 없습니다. 공백이 든 인자는 따옴표로 묶으세요.
  · 입력을 기다리는 명령은 쓸 수 없습니다 (편집기, 비밀번호 입력, rebase -i 등). 커밋은 -m "메시지" 를 붙이세요.
  · git push 는 실행하지 않습니다.
  · 내장 명령: help, clear
  · 단축키: ↑/↓ 히스토리, Tab 자동 완성, Ctrl+\` 입력란, Ctrl+P 명령 검색
`;
const CLI_MAX_CHARS = 400000;   // 명령 하나의 출력 보관 한도. 넘으면 앞부분을 버린다

const cliDir = () => S.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '-';
const cliContext = () => {
  const git = S.status?.git, svn = S.status?.svn;
  return { dir: cliDir(), git: git?.available ? 'git:' + (git.branch || 'HEAD') : '', svn: svn?.available ? `svn:${svn.relUrl || '^/'}@r${svn.revision}` : '' };
};
const cliScm = cmd => (/^svn\b/.test(cmd) ? 'svn' : 'git');

function renderCli() {
  const T = S.cli;
  $('#page').innerHTML = `
<main class="relative pt-12 bg-canvas-default min-h-screen w-full"><div class="flex flex-col w-full">
  <div id="cli-ribbon" class="bg-canvas-subtle px-space-xl py-space-sm shadow-sm flex flex-wrap items-center justify-between gap-space-md"></div>
  <div class="p-space-lg flex flex-col gap-space-md max-w-full">
    <div id="cli-card" class="bg-canvas-default border border-border-default rounded-xl shadow-md p-space-md flex flex-col gap-space-sm relative overflow-hidden">
      <div class="absolute top-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary-container via-svn-accent to-diff-add-text"></div>
      <div class="flex items-center justify-between gap-space-md pt-1">
        <div class="flex items-center gap-2 text-fg-muted font-section-title text-section-title uppercase tracking-wider">
          ${icon('terminal', 'text-[16px] text-primary-container')}<span>SCM 하이브리드 명령 팔레트</span>
          <span class="px-1.5 rounded font-code-meta text-code-meta bg-secondary-fixed text-on-secondary-fixed">Git · SVN</span>
        </div>
        <div class="flex items-center gap-2 font-code-compact text-code-compact text-fg-subtle">${icon('keyboard', 'text-[14px]')}<span>(Ctrl+P)</span></div>
      </div>
      <div class="relative flex items-center bg-canvas-subtle rounded-lg px-space-md py-1.5 shadow-sm focus-within:bg-canvas-default focus-within:shadow-md transition-all">
        <span class="font-code-meta text-code-meta font-bold text-primary-container mr-2">&gt;</span>
        <input id="cli-palette" type="text" autocomplete="off" spellcheck="false" value="${esc(T.q)}" placeholder="명령을 검색하거나, 실행할 git / svn 명령을 입력하세요..."
          class="bare w-full bg-transparent font-code-body text-code-body text-fg-default placeholder:text-fg-subtle focus:outline-none">
        <button type="button" data-act="cli-palette-run" class="px-2 py-1 rounded bg-primary-container hover:bg-primary text-on-primary font-label-sm text-label-sm font-medium shadow-sm transition-colors flex items-center gap-1 shrink-0">
          <span>실행</span><kbd class="px-1 rounded bg-on-primary/20 text-[10px] font-code-compact">↵</kbd></button>
      </div>
      <div id="cli-chips" class="flex items-center gap-1.5 flex-wrap pt-0.5"></div>
    </div>
    <div class="bg-canvas-default border border-border-default rounded-xl shadow-md flex flex-col overflow-hidden">
      <div id="cli-bar" class="bg-canvas-subtle px-space-md py-1.5 flex flex-wrap items-center justify-between gap-space-sm select-none"></div>
      <div id="cli-body" class="bg-surface font-code-body text-code-body text-fg-default p-space-md overflow-y-auto min-h-[240px] leading-relaxed selection:bg-primary-container selection:text-on-primary"></div>
      <div class="bg-canvas-subtle p-space-md flex flex-col gap-2 relative">
        <div id="cli-sug" class="hidden absolute bottom-full left-4 right-4 mb-2 bg-canvas-default border border-border-default rounded-lg shadow-xl p-2 z-20 flex-col gap-1 max-w-xl"></div>
        <div class="flex items-center gap-2 bg-canvas-default rounded-lg px-space-md py-1.5 shadow-sm focus-within:shadow-md transition-shadow">
          <div id="cli-prompt" class="flex items-center gap-1 font-code-compact text-code-compact select-none whitespace-nowrap"></div>
          <input id="cli-input" type="text" autocomplete="off" spellcheck="false" placeholder="명령어 입력 (예: git status, svn update, help)..."
            class="bare w-full bg-transparent font-code-body text-code-body text-fg-default placeholder:text-fg-subtle focus:outline-none">
          <div class="flex items-center gap-2 select-none shrink-0">
            <div class="hidden sm:flex items-center gap-1 font-code-compact text-[10px] text-fg-subtle">
              <kbd class="px-1 py-0.5 rounded bg-canvas-inset">↑</kbd><kbd class="px-1 py-0.5 rounded bg-canvas-inset">↓</kbd><span>히스토리</span>
            </div>
            <span id="cli-state"></span>
          </div>
        </div>
        <div id="cli-foot" class="flex items-center justify-between font-label-sm text-label-sm text-fg-muted px-1"></div>
      </div>
    </div>
  </div>
</div></main>`;
  updateCli();
  renderCliLog();
  if (!T.info) api('cliinfo', {}).then(info => { T.info = info; updateCli(); }, () => { /* 버전 표시는 선택 사항 */ });
  $('#cli-input').focus();
}

function updateCli() {
  if (!$('#cli-ribbon')) return;
  const T = S.cli, ctx = cliContext(), info = T.info;
  const tools = info ? [info.git && 'Git ' + info.git, info.svn && 'SVN ' + info.svn].filter(Boolean) : null;
  $('#cli-ribbon').innerHTML = `
    <div class="flex items-center gap-space-md min-w-0 flex-wrap">
      <div class="flex items-center gap-1.5 font-body-compact text-body-compact text-fg-muted">
        ${icon('lan', 'text-[15px] text-fg-subtle')}<span class="font-medium text-fg-default">통합 콘솔</span><span class="text-fg-subtle">/</span>
        <span class="font-code-compact text-code-compact px-1.5 py-0.5 rounded bg-canvas-inset text-fg-default">CLI 인터랙티브 &amp; 명령 팔레트</span>
      </div>
      <div class="h-3 w-px bg-outline-variant"></div>
      ${!tools ? '' : tools.length
    ? `<div class="flex items-center gap-2 px-2 py-0.5 rounded bg-diff-add-bg text-diff-add-text font-code-meta text-code-meta font-medium"><span class="w-2 h-2 rounded-full bg-diff-add-text"></span><span>${esc(tools.join(' · '))}</span></div>`
    : '<div class="px-2 py-0.5 rounded bg-diff-delete-bg text-diff-delete-text font-code-meta text-code-meta font-medium">git / svn 을 PATH 에서 찾을 수 없습니다</div>'}
      <div class="hidden xl:flex items-center gap-1.5 text-fg-muted font-code-compact text-code-compact min-w-0">${icon('folder', 'text-[14px]')}<span class="truncate">${esc(S.path || '경로를 열어 주세요')}</span></div>
    </div>
    <div class="flex items-center gap-space-xs font-code-compact text-code-compact">
      <span class="text-fg-subtle px-2">단축키:</span>
      <kbd class="px-1.5 py-0.5 bg-canvas-default shadow-sm rounded text-fg-default font-code-compact">Ctrl+\`</kbd><span class="text-fg-muted text-[11px]">터미널 포커스</span>
      <kbd class="ml-2 px-1.5 py-0.5 bg-canvas-default shadow-sm rounded text-fg-default font-code-compact">Ctrl+P</kbd><span class="text-fg-muted text-[11px]">명령 검색</span>
    </div>`;

  const q = T.q.trim().toLowerCase();
  const list = q ? CLI_CATALOG.filter(([cmd, desc]) => (cmd + ' ' + desc).toLowerCase().includes(q)).slice(0, 8)
    : CLI_QUICK.map(c => CLI_CATALOG.find(x => x[0] === c));
  $('#cli-chips').innerHTML = `<span class="text-fg-subtle font-section-title text-section-title mr-1 uppercase">${q ? '검색 결과:' : '추천 작업:'}</span>`
    + (list.length ? list.map(([cmd, desc, safe]) => `
      <button type="button" data-act="cli-chip" data-cmd="${esc(cmd)}" data-safe="${safe}" title="${esc(desc)}${safe ? '' : ' — 입력란에 채웁니다'}" class="flex items-center gap-1 px-2 py-1 rounded-full font-code-compact text-code-compact transition-colors shadow-sm ${cliScm(cmd) === 'svn'
    ? 'bg-svn-accent-subtle hover:bg-secondary-fixed text-svn-accent' : 'bg-canvas-subtle hover:bg-canvas-inset text-fg-default'}">
        ${safe ? `<span class="w-1.5 h-1.5 rounded-full ${cliScm(cmd) === 'svn' ? 'bg-svn-accent' : 'bg-primary-container'}"></span>` : icon('edit', 'text-[12px]')}
        <span>${esc(cmd)}</span>${q ? `<span class="text-fg-subtle font-sans">${esc(desc)}</span>` : ''}
      </button>`).join('') : '<span class="text-fg-subtle text-code-compact">일치하는 명령이 없습니다. Enter 를 누르면 입력한 그대로 실행합니다.</span>');
  $('#cli-card').classList.toggle('hidden', T.full);

  $('#cli-bar').innerHTML = `
    <div class="flex items-center gap-1 min-w-0">
      <div class="flex items-center gap-1 mr-3"><span class="w-2.5 h-2.5 rounded-full bg-[#ff5f56]"></span><span class="w-2.5 h-2.5 rounded-full bg-[#ffbd2e]"></span><span class="w-2.5 h-2.5 rounded-full bg-[#27c93f]"></span></div>
      <div class="flex items-center gap-1.5 px-2.5 py-1 rounded-t-md bg-canvas-default text-primary-container font-headline-sm text-headline-sm font-semibold shadow-sm min-w-0">
        ${icon('terminal', 'text-[15px] text-primary-container')}<span class="truncate">${esc(ctx.dir)}</span>
        <span class="w-1.5 h-1.5 rounded-full ml-1 shrink-0 ${T.running ? 'bg-diff-modify-text animate-pulse' : 'bg-diff-add-text'}"></span>
      </div>
    </div>
    <div class="flex items-center gap-space-sm font-label-sm text-label-sm">
      <button type="button" data-act="cli-auto" class="flex items-center gap-1 px-2 py-0.5 rounded bg-canvas-inset text-fg-default hover:bg-secondary-fixed transition-colors">
        <span class="w-1.5 h-1.5 rounded-full ${T.auto ? 'bg-diff-add-text' : 'bg-fg-subtle'}"></span><span>자동 스크롤: ${T.auto ? '켜짐' : '꺼짐'}</span></button>
      <button type="button" data-act="cli-copy" title="버퍼 복사" class="flex items-center gap-1 px-2 py-0.5 rounded bg-canvas-default hover:bg-canvas-inset text-fg-muted hover:text-fg-default shadow-sm transition-colors">${icon('content_copy', 'text-[14px]')}<span>복사</span></button>
      <button type="button" data-act="cli-clear" title="화면 비우기" class="flex items-center gap-1 px-2 py-0.5 rounded bg-canvas-default hover:bg-canvas-inset text-fg-muted hover:text-fg-default shadow-sm transition-colors">${icon('delete_sweep', 'text-[14px]')}<span>비우기</span></button>
      <div class="h-3 w-px bg-outline-variant"></div>
      <button type="button" data-act="cli-full" title="${T.full ? '원래 크기로' : '터미널 크게 보기'}" class="p-1 rounded hover:bg-canvas-inset ${T.full ? 'text-primary-container' : 'text-fg-muted hover:text-fg-default'}">${icon('fullscreen', 'text-[15px]')}</button>
    </div>`;
  $('#cli-body').style.maxHeight = T.full ? 'calc(100vh - 250px)' : '580px';

  $('#cli-prompt').innerHTML = `<span class="text-tertiary font-bold">${esc(ctx.dir)}</span><span class="text-fg-subtle">$</span>`;
  $('#cli-state').outerHTML = T.running
    ? `<button id="cli-state" type="button" data-act="cli-stop" title="실행 중인 명령 중단" class="flex items-center gap-1 px-2 py-0.5 rounded bg-diff-delete-bg text-diff-delete-text font-code-meta text-code-meta font-semibold hover:opacity-80">${icon('cancel', 'text-[13px]')}중단</button>`
    : '<span id="cli-state" class="px-2 py-0.5 rounded bg-diff-add-bg text-diff-add-text font-code-meta text-code-meta font-semibold">READY</span>';
  const lines = T.entries.reduce((n, e) => n + e.lines, 0);
  $('#cli-foot').innerHTML = `
    <div class="flex items-center gap-3 flex-wrap">
      <span class="flex items-center gap-1"><span class="w-1.5 h-1.5 rounded-full bg-primary-container"></span><span>Git ${esc(info?.git ? 'v' + info.git : '-')}</span></span>
      <span class="flex items-center gap-1"><span class="w-1.5 h-1.5 rounded-full bg-svn-accent"></span><span>SVN ${esc(info?.svn ? 'v' + info.svn : '-')}</span></span>
      <span class="text-fg-subtle">|</span>
      <span class="text-fg-subtle font-code-compact text-[11px]">터미널 버퍼: ${lines.toLocaleString('ko-KR')} 라인</span>
    </div>
    <div class="hidden md:flex items-center gap-2 text-fg-subtle"><span>'help' 입력 시 사용 안내</span></div>`;
}

const cliStatusHtml = e => e.running ? `<span class="text-diff-modify-text">● 실행 중...</span>`
  : e.error ? `<span class="text-diff-delete-text whitespace-pre-wrap">✗ ${esc(e.error)}</span>`
    : `<span class="${e.code ? 'text-diff-delete-text font-semibold' : 'text-fg-subtle'}">${e.stopped ? '중단됨 · ' : ''}exit ${e.code}${e.ms == null ? '' : ` · ${(e.ms / 1000).toFixed(2)}s`}</span>`;
const cliOutText = e => (e.cut ? '··· (출력이 길어 앞부분을 생략했습니다) ···\n' : '') + e.out;

function renderCliLog() {
  const body = $('#cli-body');
  if (!body) return;
  const T = S.cli, sep = '<span class="text-fg-subtle">|</span>';
  body.innerHTML = `
    <div class="mb-4 text-fg-muted">
      <div class="flex items-center gap-2 text-primary-container font-semibold"><span>[SCM View CLI]</span>${sep}<span class="font-normal text-fg-default">git · svn 명령을 작업 사본에서 직접 실행합니다</span></div>
      <div class="text-[11px] text-fg-subtle mt-0.5 font-code-compact break-all">작업 폴더: ${esc(S.path || '(열린 경로 없음)')}</div>
    </div>` + T.entries.map((e, i) => `
    <div class="mb-4" data-entry="${i}">
      <div class="flex items-baseline flex-wrap gap-x-1.5 text-fg-muted">
        <span class="text-tertiary font-semibold">${esc(e.ctx.dir)}</span>
        ${e.ctx.git || e.ctx.svn ? `<span class="text-fg-subtle">[</span>${[e.ctx.git && `<span class="text-primary-container font-medium">${esc(e.ctx.git)}</span>`,
    e.ctx.svn && `<span class="text-svn-accent font-medium">${esc(e.ctx.svn)}</span>`].filter(Boolean).join(sep)}<span class="text-fg-subtle">]</span>` : ''}
        <span class="text-fg-default font-bold">$</span>
        <span class="text-fg-default font-semibold ml-1 break-all">${esc(e.cmd)}</span>
        <span class="ml-auto text-fg-subtle text-[10px]">${esc(e.time)}</span>
      </div>
      <pre class="cli-out m-0 mt-1 pl-3 pr-2 bg-canvas-default/60 rounded py-1.5 text-fg-default font-code-body text-code-body whitespace-pre-wrap break-all ${e.out ? '' : 'hidden'}">${esc(cliOutText(e))}</pre>
      <div class="cli-status mt-0.5 pl-3 text-[11px] font-code-compact">${cliStatusHtml(e)}</div>
    </div>`).join('');
  if (T.auto) body.scrollTop = body.scrollHeight;
}

/** 실행 중인 항목의 출력만 갈아 끼운다 (전체를 다시 그리지 않는다). */
function cliPatch(e) {
  const T = S.cli, el = $(`#cli-body [data-entry="${T.entries.indexOf(e)}"]`);
  if (!el) return;
  const pre = $('.cli-out', el), body = $('#cli-body');
  pre.textContent = cliOutText(e);
  pre.classList.toggle('hidden', !e.out);
  $('.cli-status', el).innerHTML = cliStatusHtml(e);
  if (T.auto) body.scrollTop = body.scrollHeight;
}

function cliAppend(e, text) {
  e.out += text;
  if (e.out.length > CLI_MAX_CHARS) {
    e.out = e.out.slice(e.out.indexOf('\n', e.out.length - CLI_MAX_CHARS * 0.75) + 1);
    e.cut = true;
  }
  e.lines = e.out.split('\n').length - 1;
  if (e.frame) return;
  e.frame = requestAnimationFrame(() => { e.frame = 0; cliPatch(e); });
}

async function cliRun(cmd) {
  const T = S.cli;
  cmd = cmd.trim();
  if (!cmd) return;
  if (T.running) return toast('실행 중인 명령이 끝난 뒤에 실행하세요.', 'err');
  store.set('cliHistory', [cmd, ...store.get('cliHistory', []).filter(c => c !== cmd)].slice(0, 100));
  T.hi = -1;
  if (cmd === 'clear' || cmd === 'cls') { T.entries = []; updateCli(); return renderCliLog(); }

  const e = { cmd, ctx: cliContext(), time: new Date().toTimeString().slice(0, 8), out: '', lines: 0, code: null, running: true };
  T.entries.push(e);
  if (T.entries.length > 200) T.entries.shift();
  const finish = () => { e.running = false; T.running = null; updateCli(); renderCliLog(); };
  if (cmd === 'help') { e.out = CLI_HELP; e.lines = CLI_HELP.split('\n').length - 1; e.code = 0; return finish(); }
  if (!S.path) { e.error = needPathMsg; return finish(); }

  const id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  T.running = { id, entry: e };
  updateCli();
  renderCliLog();
  const t0 = performance.now();
  try {
    let res;
    try {
      res = await fetch('/api/cli', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: S.path, cmd, id }) });
    } catch { throw new Error('로컬 서버에 연결할 수 없습니다. server.py 가 실행 중인지 확인하세요.'); }
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        let msg;
        try { msg = JSON.parse(buf.slice(0, i)); } catch { continue; }
        if (msg.t === 'out') cliAppend(e, msg.s); else if (msg.t === 'exit') e.code = msg.code;
      }
    }
    if (e.code == null) throw new Error('명령이 끝나기 전에 서버와의 연결이 끊어졌습니다.');
  } catch (err) {
    e.error = err.message;
  }
  e.ms = performance.now() - t0;
  finish();
  refresh();   // 명령이 작업 사본을 바꿨을 수 있다
}

function cliStop() {
  const run = S.cli.running;
  if (!run) return;
  run.entry.stopped = true;
  api('clistop', null, { id: run.id }).catch(e => toast(e.message, 'err'));
}

function cliSuggest(value) {
  const v = value.trimStart().toLowerCase();
  if (!v) return [];
  const seen = new Set();
  return [...store.get('cliHistory', []).map(c => [c, '최근 실행']), ...CLI_CATALOG]
    .filter(([cmd]) => cmd.toLowerCase().startsWith(v) && cmd.toLowerCase() !== v && !seen.has(cmd) && seen.add(cmd)).slice(0, 6);
}

function cliSugUpdate() {
  const pop = $('#cli-sug'), box = $('#cli-input');
  if (!pop) return;
  const list = S.cli.sugOff ? [] : cliSuggest(box.value);
  pop.classList.toggle('hidden', !list.length);
  pop.classList.toggle('flex', !!list.length);
  pop.innerHTML = '<div class="text-[10px] font-section-title uppercase text-fg-subtle px-2 py-0.5">자동 완성 제안 (Tab 으로 선택)</div>'
    + list.map(([cmd, desc], i) => `
    <div data-act="cli-sug" data-cmd="${esc(cmd)}" class="flex items-center justify-between gap-2 px-2 py-1 rounded font-code-compact text-code-compact cursor-pointer ${i ? 'hover:bg-canvas-inset text-fg-muted hover:text-fg-default' : 'bg-canvas-inset text-fg-default'}">
      <div class="flex items-center gap-2 min-w-0"><span class="font-semibold truncate ${cliScm(cmd) === 'svn' ? 'text-svn-accent' : 'text-primary-container'}">${esc(cmd)}</span><span class="text-fg-muted text-[11px] shrink-0">- ${esc(desc)}</span></div>
      ${i ? '<span class="text-[10px] text-fg-subtle shrink-0">선택</span>' : '<kbd class="text-[10px] text-fg-subtle shrink-0">Tab</kbd>'}
    </div>`).join('');
}

function cliFill(cmd) {
  const box = $('#cli-input');
  box.value = cmd;
  S.cli.sugOff = true;
  cliSugUpdate();
  box.focus();
}

function cliKey(e) {
  const T = S.cli, id = e.target.id;
  if (e.isComposing) return;
  if (e.ctrlKey && e.key === '`') { e.preventDefault(); return $('#cli-input')?.focus(); }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
    e.preventDefault();
    if (T.full) { T.full = false; updateCli(); }
    return $('#cli-palette')?.focus();
  }
  if (id === 'cli-palette' && e.key === 'Enter') { e.preventDefault(); return ACTIONS['cli-palette-run'](); }
  if (id !== 'cli-input') return;
  const box = e.target;
  if (e.key === 'Enter') {
    e.preventDefault();
    const cmd = box.value;
    if (!cmd.trim() || T.running) return cmd.trim() ? toast('실행 중인 명령이 끝난 뒤에 실행하세요.', 'err') : undefined;
    box.value = '';
    cliSugUpdate();
    cliRun(cmd);
  } else if (e.key === 'Tab') {
    const list = T.sugOff ? [] : cliSuggest(box.value);
    if (!list.length) return;
    e.preventDefault();
    box.value = list[0][0];
    cliSugUpdate();
  } else if (e.key === 'Escape') {
    T.sugOff = true;
    cliSugUpdate();
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const hist = store.get('cliHistory', []);
    if (!hist.length) return;
    e.preventDefault();
    T.hi = Math.max(-1, Math.min(hist.length - 1, T.hi + (e.key === 'ArrowUp' ? 1 : -1)));
    box.value = T.hi < 0 ? '' : hist[T.hi];
    T.sugOff = true;
    cliSugUpdate();
  }
}

// ------------------------------------------------------------------ 이벤트

const rowData = el => { const r = el.closest('[data-file]'); return r ? { ...r.dataset } : null; };

const ACTIONS = {
  theme() {
    const dark = document.documentElement.classList.toggle('dark');
    // index.html 의 선행 스크립트가 읽는 값이라 JSON 이 아닌 원문으로 저장
    try { localStorage.setItem('scmview.theme', dark ? 'dark' : 'light'); } catch { /* 무시 */ }
    applyTheme();
  },
  // 상단 GIT/SVN 라벨: 작업 사본이 없는 VCS 는 고를 수 없다
  'vcs-filter'(el) {
    const v = el.dataset.vcs;
    if (!S.status?.[v]?.available) return toast(v === 'git' ? 'Git 작업 사본이 아닙니다.' : 'SVN 작업 사본이 아닙니다.', 'err');
    setVcsFilter(v);
  },
  // 넓은 화면: 메뉴를 숨기거나 다시 보인다(기억함). 좁은 화면: 덮어 띄우는 메뉴를 연다
  'nav-toggle'() {
    if (matchMedia('(min-width: 768px)').matches) store.set('navOff', document.documentElement.classList.toggle('nav-off'));
    else { $('#sidebar').classList.remove('-translate-x-full'); $('#nav-backdrop').classList.remove('hidden'); }
  },
  'nav-close': closeNav,
  async 'pick-folder'() {
    try {
      const { path } = await api('pickdir', null, { path: S.path });
      if (path) { $('#path').value = path; openPath(path); }
    } catch (e) { toast(e.message, 'err'); }
  },
  'recent-toggle'() {
    if ($('#recent-menu').classList.contains('hidden')) openRecent(); else closeRecent();
    $('#path').focus();
  },
  'recent-open'(el) { pickRecent(el.dataset.path); },
  'recent-remove'(el) { recentApi({ remove: el.dataset.path }); },
  fold(el) { const k = el.dataset.key; if (S.fold[k]) delete S.fold[k]; else S.fold[k] = true; updateChanges(); },
  refresh() { reloadPage().then(() => toast('새로 고쳤습니다.'), e => toast(e.message, 'err')); },
  mode(el) {
    S.diffMode = el.dataset.mode;
    store.set('diffMode', S.diffMode);
    if (S.page === 'changes') loadDiff();
    else if (S.page === 'stash') updateStashDetail();
    else updateLogDetail(S.page.replace('log', ''));
  },

  select(el) {
    const d = rowData(el);
    S.sel = { scm: d.scm, file: d.file, staged: d.staged === '1', untracked: d.untracked === '1' };
    updateChanges();
  },
  stage(el) { act(() => op('git', 'stage', [rowData(el).file])); },
  unstage(el) { act(() => op('git', 'unstage', [rowData(el).file])); },
  discard(el) { discardGit([rowData(el).file]); },
  revert(el) { revertSvn([rowData(el).file]); },
  svnadd(el) { act(() => op('svn', 'add', [rowData(el).file]), 'SVN 에 추가했습니다.'); },
  pick(el) { S.svnPick[rowData(el).file] = el.checked; updateChanges(); },
  'pick-all'() {
    const changes = S.status?.svn?.changes || [];
    const on = !changes.every(svnPicked);
    changes.forEach(c => { S.svnPick[c.path] = on; });
    updateChanges();
  },
  'stage-all'() {
    const files = (S.status?.git?.changes || []).map(c => c.path);
    if (files.length) act(() => op('git', 'stage', files)); else toast('스테이징할 Git 변경이 없습니다.');
  },
  'unstage-all'() {
    const files = (S.status?.git?.staged || []).map(c => c.path);
    if (files.length) act(() => op('git', 'unstage', files));
  },
  'restore-sel'() {
    if (!S.sel) return;
    if (S.sel.scm === 'svn') revertSvn([S.sel.file]); else discardGit([S.sel.file]);
  },
  target(el) { S[el.dataset.key] = el.checked; },
  commit() { commit(false); },
  'commit-git'() { commit(true); },

  'log-select'(el) { selectCommit(S.page.replace('log', ''), el.dataset.rev); },
  'log-file'(el) { selectLogFile(S.page.replace('log', ''), el.dataset.file); },
  'log-more'() { const scm = S.page.replace('log', ''); S.log[scm].limit += 200; loadLog(scm); },
  'log-reload'() { reloadPage().then(() => toast('새로 고쳤습니다.'), e => toast(e.message, 'err')); },

  'lk-reload'() { loadLocks(); },
  'lk-tab'(el) { S.locks.tab = el.dataset.tab; updateLocks(); },
  'lk-select'(el) { S.locks.sel = el.dataset.file; updateLocks(); },
  'lk-unlock'(el) { act(() => lockApi('unlock', [rowData(el).file]), '잠금을 해제했습니다.'); },
  'lk-steal'(el) { lockSteal(rowData(el).file); },
  'lk-break'(el) { lockBreak(rowData(el).file); },
  'lk-new': lockNew,
  'lk-copy'(el) {
    navigator.clipboard.writeText(lockOf(rowData(el).file)?.token || '')
      .then(() => toast('토큰을 복사했습니다.'), () => toast('클립보드에 복사할 수 없습니다.', 'err'));
  },
  'lk-release-mine'() {
    const files = (S.locks.data?.items || []).filter(l => l.state === 'mine').map(l => l.path);
    if (!files.length || !confirm(`이 작업 사본이 가진 잠금 ${files.length}건을 모두 해제합니다.\n\n${files.join('\n')}`)) return;
    act(() => lockApi('unlock', files), `잠금 ${files.length}건을 해제했습니다.`);
  },

  'rf-tab'(el) { S.refs.tab = el.dataset.tab; updateRefs(); },
  'rf-select'(el) { S.refs.sel = el.dataset.ref; updateRefs(); loadRefInfo(); },
  'rf-checkout'(el) { refCheckout(el.closest('[data-ref]').dataset.ref); },
  'rf-merge'(el) { refMerge(el.closest('[data-ref]').dataset.ref); },
  'rf-delete'(el) { refDelete(el.closest('[data-ref]').dataset.ref); },
  // 인스펙터 안의 버튼은 선택한 항목을 시작점으로, 상단 버튼은 현재 HEAD 를 시작점으로 쓴다
  'rf-new'(el) { refCreate(false, el.closest('[data-ref]')?.dataset.ref); },
  'rf-new-tag'(el) { refCreate(true, el.closest('[data-ref]')?.dataset.ref); },
  'rf-fetch'() { act(() => refOp('fetch'), res => lastLine(res.output) || '원격 저장소에서 가져왔습니다.'); },
  'rf-history'(el) {
    S.log.git = { ...newLog(), ref: el.closest('[data-ref]').dataset.ref };   // 그 ref 기준으로 히스토리 화면을 연다
    location.hash = '#/gitlog';
  },
  'rf-push'() {
    const cur = S.refs.data?.current;
    if (!cur) return toast('분리된 HEAD 에서는 푸시할 수 없습니다.', 'err');
    if (!confirm(`현재 브랜치 '${cur}' 을(를) 원격에 푸시합니다.\n강제 푸시는 하지 않습니다.\n\n진행할까요?`)) return;
    act(() => refOp('push'), res => lastLine(res.output) || '원격에 푸시했습니다.');
  },

  'st-reload'() { loadStashes(); },
  'st-select'(el) { S.stash.sel = el.dataset.rev; updateStash(); loadStashFiles(); },
  'st-file'(el) { selectStashFile(el.dataset.file); },
  'st-new': stashNew,
  'st-pop'() { stashRun('pop', '스태시를 적용하고 목록에서 제거했습니다.'); },
  'st-apply'() { stashRun('apply', '스태시를 적용했습니다. (목록에는 그대로 남습니다)'); },
  'st-drop'() { stashRun('drop', '스태시를 삭제했습니다.', s => `stash@{${s.index}} 을(를) 삭제합니다. 되돌릴 수 없습니다.\n\n${s.subject}`); },
  'st-branch': stashBranch,
  'st-export': stashExport,
  'st-clear'() {
    const count = S.stash.items?.length;
    if (!count || !confirm(`스태시 ${count}개를 모두 삭제합니다. 되돌릴 수 없습니다.\n\n진행할까요?`)) return;
    act(() => stashOp('clear'), '스태시를 모두 삭제했습니다.');
  },

  'mg-reload'() { loadMerge(); },
  'mg-select'(el) { const T = S.merge; T.sel = el.dataset.key; T.file = null; T.edit = null; updateMerge(); loadMergeFile(); },
  'mg-view'(el) { S.merge.view = el.dataset.view; store.set('mergeView', S.merge.view); updateMerge(); },
  'mg-pick'(el) { mergePick(+el.dataset.id, el.dataset.pick); },
  'mg-pick-all'(el) { mergeConfs().forEach(c => { mergePicks()[c.id] || mergePick(c.id, el.dataset.pick); }); },
  'mg-unpick'(el) { delete mergePicks()[el.dataset.id]; updateMerge(); },
  'mg-edit'(el) { mergeEdit(+el.dataset.id); },
  'mg-edit-ok'() { mergePick(S.merge.edit, { text: S.merge.editText }); },
  'mg-edit-cancel'() { S.merge.edit = null; updateMerge(); },
  'mg-open'(el) { S.merge.open[el.dataset.idx] = true; updateMerge(); },
  'mg-prev'() { mergeJump(-1); },
  'mg-next'() { mergeJump(1); },
  'mg-apply': mergeApply,
  'mg-whole'(el) { mergeWhole(el.dataset.op); },
  'mg-abort'() { mergeFinish('abort'); },
  'mg-continue'() { mergeFinish('continue'); },

  'cli-palette-run'() {
    const box = $('#cli-palette'), cmd = box.value.trim();
    if (!cmd || S.cli.running) return cmd ? toast('실행 중인 명령이 끝난 뒤에 실행하세요.', 'err') : box.focus();
    box.value = ''; S.cli.q = '';
    cliRun(cmd);
  },
  'cli-chip'(el) { if (el.dataset.safe === '1') cliRun(el.dataset.cmd); else cliFill(el.dataset.cmd); },
  'cli-sug'(el) { cliFill(el.dataset.cmd); },
  'cli-auto'() { S.cli.auto = !S.cli.auto; updateCli(); },
  'cli-full'() { S.cli.full = !S.cli.full; updateCli(); },
  'cli-clear'() { S.cli.entries = S.cli.entries.filter(e => e.running); updateCli(); renderCliLog(); },
  'cli-stop': cliStop,
  'cli-copy'() {
    const text = S.cli.entries.map(e => `$ ${e.cmd}\n${e.out}`).join('\n');
    navigator.clipboard.writeText(text).then(() => toast('터미널 내용을 복사했습니다.'), () => toast('클립보드에 복사할 수 없습니다.', 'err'));
  },
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const fn = ACTIONS[el.dataset.act];
  if (!fn) return;
  // 행 안의 버튼/체크박스를 누를 때 행 선택까지 일어나지 않도록, 가장 안쪽 data-act 만 처리
  if (el.tagName === 'INPUT' && el.type === 'checkbox' && el.dataset.act === 'stage') e.preventDefault();
  fn(el);
});

document.addEventListener('change', e => {
  if (e.target.id === 'log-ref') setLogRef(e.target.value);
});

document.addEventListener('input', e => {
  const id = e.target.id;
  if (id === 'chg-filter') { S.filter = e.target.value; updateChanges(); $('#chg-filter').focus(); }
  else if (id === 'chg-msg') store.set('draft', e.target.value);
  else if (id === 'log-filter') { const scm = S.page.replace('log', ''); S.log[scm].q = e.target.value; updateLogList(scm); }
  else if (id === 'lk-filter') { S.locks.q = e.target.value; updateLocks(); }
  else if (id === 'rf-filter') { S.refs.q = e.target.value; updateRefs(); }
  else if (id === 'st-filter') { S.stash.q = e.target.value; updateStash(); }
  else if (id === 'mg-edit') S.merge.editText = e.target.value;
  else if (id === 'cli-palette') { S.cli.q = e.target.value; updateCli(); }
  else if (id === 'cli-input') { S.cli.sugOff = false; S.cli.hi = -1; cliSugUpdate(); }
});

document.addEventListener('keydown', e => {
  if (e.target.id === 'chg-msg' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(false); }
  else if (S.page === 'cli') cliKey(e);
  else if (S.page === 'merge' && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); mergeJump(e.key === 'ArrowDown' ? 1 : -1); }
});

$('#open-form').addEventListener('submit', e => { e.preventDefault(); openPath($('#path').value); });
$('#path').addEventListener('keydown', recentKey);
$('#path').addEventListener('input', e => openRecent(e.target.value.trim()));   // 치는 글자가 들어간 경로만 보인다
$('#recent-menu').addEventListener('mousedown', e => e.preventDefault());       // 목록을 눌러도 입력칸의 포커스를 지킨다
document.addEventListener('pointerdown', e => { if (S.recent.open && !e.target.closest('#open-form')) closeRecent(); });
// 분할 구분선([data-split]): 끌어서 비율 조절, 두 번 눌러 초기화. 값은 CSS 변수(--키)와 localStorage 에 둔다.
// .vsplit-bar 는 위아래 칸 사이의 구분선(바로 위 칸의 높이), 나머지는 좌우 칸 사이의 구분선(왼쪽 칸의 너비)이다.
const SPLIT_KEYS = ['logSplit', 'chgSplit', 'refSplit', 'diffSplit', 'logMsgSplit', 'logFilesSplit'];
const setSplit = (key, pct) => {
  if (pct == null) document.documentElement.style.removeProperty('--' + key);
  else document.documentElement.style.setProperty('--' + key, pct + '%');
};
SPLIT_KEYS.forEach(k => setSplit(k, store.get(k, null)));
document.addEventListener('pointerdown', e => {
  const bar = e.target.closest('[data-split]');
  if (!bar || e.button) return;
  e.preventDefault();
  const key = bar.dataset.split, min = +bar.dataset.min, off = +bar.dataset.off || 0;
  const vert = bar.classList.contains('vsplit-bar'), busy = vert ? 'row-resizing' : 'col-resizing';
  const box = bar.parentElement, cs = getComputedStyle(box);
  let max = +bar.dataset.max, start, size;
  if (vert) {
    const prev = bar.previousElementSibling, rest = box.querySelector(':scope > .vpane.rest');
    start = prev.getBoundingClientRect().top + bar.offsetHeight / 2;
    size = box.clientHeight;
    // 맨 아래 칸(diff)이 최소 높이 밑으로 눌리지 않는 데까지만 늘린다
    if (rest) max = Math.max(min, Math.min(max, (prev.offsetHeight + rest.offsetHeight - 120) / size * 100));
  } else {
    start = box.getBoundingClientRect().left + parseFloat(cs.paddingLeft) + off;
    size = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  }
  let pct = null;
  const move = ev => {
    pct = Math.round(Math.min(max, Math.max(min, ((vert ? ev.clientY : ev.clientX) - start) / size * 100)) * 10) / 10;
    setSplit(key, pct);
  };
  // 끄는 도중 화면이 다시 그려져 구분선이 바뀌어도 끝낼 수 있게 document 에서 받는다
  const up = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', up);
    bar.classList.remove('drag');
    document.body.classList.remove(busy);
    if (pct != null) store.set(key, pct);
  };
  bar.setPointerCapture(e.pointerId);
  bar.classList.add('drag');
  document.body.classList.add(busy);
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', up);
});
document.addEventListener('dblclick', e => {
  const bar = e.target.closest('[data-split]');
  if (!bar) return;
  setSplit(bar.dataset.split, null);
  store.set(bar.dataset.split, null);
});
window.addEventListener('hashchange', route);
window.addEventListener('focus', () => {
  if (S.busy) return;
  refresh();
  // 다른 도구에서 충돌을 고쳤을 수 있다. 직접 편집 중에는 입력을 지키기 위해 건너뛴다
  if (S.page === 'merge' && S.merge.edit == null) loadMerge();
});

// ------------------------------------------------------------------ 시작

applyTheme();
// http://localhost:5103/?path=C:\works\project 처럼 열 경로를 주소로 지정할 수 있다
const urlPath = new URLSearchParams(location.search).get('path');
if (urlPath) { S.path = urlPath; store.set('path', urlPath); }
$('#path').value = S.path;
applyVcsFilter();
route();
refresh();
// 예전 버전이 브라우저 저장소에 두던 최근 경로는 서버 목록으로 옮긴다
const oldRecent = store.get('recent', []);
recentApi(oldRecent.length ? { add: oldRecent } : undefined).then(ok => {
  if (ok && oldRecent.length) store.set('recent', []);
  // 포트가 바뀌어 저장값이 없는 채로 떴으면 마지막에 열었던 경로로 시작한다
  if (!S.path && S.recent.items.length) pickRecent(S.recent.items[0]);
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { /* 오프라인 캐시는 선택 사항 */ });
