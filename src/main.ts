import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { $, input, el, icon, button, initIcons, brief, setGuides, renderRow, details,
  toggle, notice, type Guide, type Icon, type Page, type Row, type Baseline } from './ui';
import { bindTimeline, discardTimeline, resumeTimeline, showTimeline, type Anchor, type Source } from './timeline';
import { review } from './share';
import { hasCredential } from './privacy';

type Search = { text: string; exact: boolean; regex: boolean };
type Rule = Search & { label: string };
type Library = { saved: Rule[]; history: Rule[]; editor: string; days: number };
type Pin = Anchor & { label:string };
type Tab = Source & Search & { filter: number; follow: boolean; top: number; pins:Pin[] };
type Progress = { counts: number[]; shown: number; size: number; scanned: number; generation: number; clipped: number };
type Update = { progress: Progress; error: string | null };
const initial = (): Progress => ({ counts:[0,0,0,0,0], shown:0, size:0, scanned:0, generation:0, clipped:0 });
const viewport = $('#viewport'), rows = $('#rows'), query = input('#query');
const tabs: Tab[] = [];
const filters: [Icon,string][] = [['List','全部日志'],['CircleAlert','错误'],['TriangleAlert','警告'],
  ['ArrowLeftRight','请求与回包'],['CodeXml','Lua']];
const MAX_HEIGHT = 8_000_000;
let library: Library = {saved:[],history:[],editor:'',days:30};
let current: Tab | undefined;
let progress = initial(), epoch = 0, selection = -1, pendingDetail = 0;
let height = 32, debounce = 0, restoring = 0, raf = 0, revision = 0;
let pageBusy = false, requested = false, lastRender = '';
let origin: { top:number; follow:boolean; selection:number; timeline:boolean } | undefined;
let pendingJump: { target:Anchor; timeline:boolean } | undefined;
let ready = false, problem = false;
let activePage:Page|undefined;
let baseline:Baseline|undefined;
const lengthOfView = () => origin ? progress.counts[0] : progress.shown;

function same(a: Search,b: Search) {
  return a.text === b.text && a.exact === b.exact && a.regex === b.regex;
}
function mode() {
  const follow = !!current?.follow;
  $('#follow').textContent = !current ? '未打开' : follow ? '跟随中' : '已暂停';
  $('#follow').classList.toggle('paused', !follow);
  const b = $<HTMLButtonElement>('#pause');
  b.replaceChildren(icon(follow ? 'Pause' : 'Play'));
  b.disabled = !current;
  b.title = follow ? '暂停跟随' : '跟随最新日志';
  b.setAttribute('aria-label', b.title);
}
function syncSearch() {
  const tab = current;
  toggle('#case',!!tab?.exact);
  toggle('#regex',!!tab?.regex);
  toggle('#star',!!tab && library.saved.some(r => same(r,tab)));
  $<HTMLButtonElement>('#compare').disabled = !tab;
  $<HTMLButtonElement>('#goto').disabled = !tab;
  query.disabled = !tab;
  navigation();
  for (const [i,b] of [...$('#filters').children].entries()) {
    b.classList.toggle('on',i === (tab?.filter ?? 0));
    b.setAttribute('aria-pressed', String(b.classList.contains('on')));
  }
}
function navigation() {
  $('#matches').hidden = !!origin || (!current?.text && !current?.filter);
  $('#matchCount').textContent = `${selection < 0 ? 0 : selection+1} / ${progress.shown}`;
  $<HTMLButtonElement>('#previous').disabled = $<HTMLButtonElement>('#next').disabled = !progress.shown || problem;
  $('#contextBar').hidden = !origin;
  if (origin) {
    $('#return span').textContent = origin.timeline ? '返回时间线' : '返回列表';
    $('#focusLine').textContent = `原文 · 第 ${selection+1} 行 / ${progress.counts[0]} 行`;
  }
}
function showSettings(value: boolean) {
  if (value) compact(false);
  $('#settings').hidden = !value;
  $('#detail').hidden = value;
  toggle('#options',value);
}
function compact(value: boolean) {
  if (value) showSettings(false);
  $('#dock').classList.toggle('slim',value);
  localStorage.slim = String(value);
  toggle('#slim',value);
}
function theme(night: boolean) {
  $('#dock').classList.toggle('night',night);
  $('#night').replaceChildren(icon(night ? 'Sun' : 'Moon'));
  localStorage.night = String(night);
  toggle('#night',night);
}
function setFont(font: string) {
  localStorage.font = font;
  input('#font').value = font;
  $('#dock').style.setProperty('--font',`${font}px`);
  height = Math.max(30,Number(font) * 2 + 6);
  $('#dock').style.setProperty('--height',`${height}px`);
  updateScroll();
}

function useSearch(search: Search) {
  if (!current) return;
  current.text = query.value = search.text;
  current.exact = search.exact;
  current.regex = search.regex;
  start();
}
function renderLibrary(lib: Library) {
  library = lib;
  input('#retention').value = String(lib.days);
  $('#editor span').textContent = lib.editor.split(/[\\/]/).pop() || '指定日志文件';
  $('#editor').title = lib.editor || '选择编辑器日志';
  for (const [selector,list] of [['#favorites',lib.saved],['#history',lib.history.slice(0,6)]] as const) {
    const box = $(selector);
    box.replaceChildren();
    for (const item of list) {
      const b = button('', item.text, () => useSearch(item), selector === '#history' ? 'Clock3' : 'Star');
      b.append(el('span','truncate', item.label || item.text));
      box.append(b);
    }
    if (!list.length) box.append(el('div','hint','暂无收藏'));
  }
  $('#recent').hidden = !lib.history.length;
  syncSearch();
}
async function reload(extra = {}) {
  renderLibrary(await invoke<Library>('library',extra));
}
function saveRule(saved: boolean, remove = false, label = '') {
  if (!current?.text) return;
  const {text,exact,regex} = current;
  if (!remove && (hasCredential(text) || hasCredential(label))) {
    notice('疑似包含凭证，本次搜索不保存');
    return;
  }
  invoke<Library>('rule',{item:{text,exact,regex,label},saved,remove}).then(renderLibrary,notice);
}
function saveSearch() {
  if (!current?.text) { query.focus(); return; }
  const tab = current;
  if (library.saved.some(r => same(r,tab))) { saveRule(true,true); return; }
  const dialog = $<HTMLDialogElement>('#saveDialog');
  $('#saveText').textContent = tab.text;
  input('#saveName').value = tab.text.slice(0,40);
  dialog.returnValue = '';
  dialog.onclose = () => {
    if (dialog.returnValue === 'save' && current === tab) saveRule(true,false,input('#saveName').value.trim());
  };
  dialog.showModal();
  input('#saveName').select();
}

function drawFiles() {
  const strip = $('.sources');
  strip.replaceChildren();
  for (const tab of tabs) {
    const group = el('div','file');
    const b = button(`source ${tab.origin}${tab === current ? ' active' : ''}`,tab.path,
      () => switchTo(tab), tab.origin === 'wx' ? 'MessagesSquare' : tab.origin === 'live' ? 'Monitor' : 'Folder');
    const title = tab.origin === 'live' ? '实时编辑器' : tab.origin === 'wx' ? `微信 · ${tab.sender || '待标注'}` : '本地目录';
    const text = el('span');
    text.append(el('strong','',title),el('small','',tab.name));
    b.append(text);
    group.append(b,button('close',`关闭 ${tab.name}`,() => close(tab),'X'));
    strip.append(group);
  }
  strip.querySelector('.active')?.scrollIntoView({inline:'nearest',block:'nearest'});
  $('.identity').hidden = current?.origin !== 'wx';
  input('#sender').value = current?.sender || '';
}
function switchTo(tab?: Tab) {
  if (current === tab && tab) return;
  resetOrigin();
  current = tab;
  query.value = tab?.text || '';
  drawFiles();
  drawPins();
  start(tab?.top ?? 0);
}
function close(tab: Tab) {
  const index = tabs.indexOf(tab);
  if (index < 0) return;
  tabs.splice(index,1);
  discardTimeline(tab);
  if (origin) origin.timeline = false;
  if (baseline?.source === tab.path) {
    baseline = undefined;
    if (current !== tab) drawDetails();
  }
  if (tab === current) switchTo(tabs[index] ?? tabs[index - 1]);
  else drawFiles();
  invoke('release_source',{path:tab.path}).catch(notice);
}
async function openFiles(cmd: 'pending'|'pick',editor = false) {
  const opened = await invoke<Source[]>(cmd, {editor});
  await reload();
  if (!opened.length) return;
  for (const tab of tabs) {
    if (tab.origin === 'live' && tab.path !== library.editor) tab.origin = 'disk';
  }
  let last: Tab | undefined;
  for (const source of opened) {
    last = tabs.find(t => t.path === source.path);
    if (last) {
      Object.assign(last,source);
    } else {
      last = {...source,text:'',exact:false,regex:false,filter:0,follow:source.origin === 'live',top:0,pins:[]};
      tabs.push(last);
    }
  }
  if (last === current) drawFiles();
  else switchTo(last);
}

function empty(text: string) {
  const box = $('#empty');
  box.hidden = !text;
  box.replaceChildren();
  if (!text) return;
  box.append(icon('FileText'),text);
  if (!current) {
    const b = button('link','指定编辑器日志',() => openFiles('pick',true).catch(notice),'Monitor');
    b.append('指定编辑器日志');
    box.append(b);
  }
}
function clearSelection() {
  selection = -1;
  activePage = undefined;
  pendingDetail++;
  const panel = $('#detail');
  panel.replaceChildren(el('div','hdr','日志详情'));
  if (current) panel.append(el('div','path',current.name),el('pre','',current.path));
}
function resetOrigin() {
  if (origin && current) {
    current.top = origin.top;
    current.follow = origin.follow;
  }
  origin = undefined;
  pendingJump = undefined;
}
function start(top = 0) {
  resetOrigin();
  ready = problem = false;
  const tab = current;
  clearTimeout(debounce);
  debounce = 0;
  const id = ++epoch;
  restoring = top;
  if (tab) tab.top = top;
  progress = initial();
  clearSelection();
  syncSearch();
  mode();
  rows.replaceChildren();
  $('#space').style.height = '0';
  showProgress({progress,error:null});
  const channel = new Channel<Update>();
  channel.onmessage = update => {
    if (id !== epoch) return;
    const first = !ready;
    showProgress(update);
    ready = true;
    if (first && restoring) updateScroll();
    tryJump();
  };
  const search = {text:tab?.text ?? '',exact:!!tab?.exact,regex:!!tab?.regex,filter:tab?.filter ?? 0};
  invoke('watch',{id,path:tab?.path || '',query:search,onUpdate:channel}).catch(notice);
}

function showProgress(update: Update) {
  if (ready && progress.generation !== update.progress.generation) {
    resetOrigin();
    clearSelection();
    if (current) {
      if (baseline?.source === current.path) baseline = undefined;
      current.top = restoring = 0;
      current.pins = [];
      drawPins();
      mode();
    }
    notice('已切换到新日志');
  }
  progress = update.progress;
  problem = !!update.error;
  revision++;
  navigation();
  const {counts,size,scanned,clipped} = progress;
  const shown = lengthOfView();
  const working = scanned < size;
  const info = working ? `索引 ${Math.floor(scanned * 100 / size)}%` : `${shown.toLocaleString()} / ${counts[0].toLocaleString()} 行`;
  $('#count').textContent = current ? (clipped ? `${clipped} 行过长 · ` : '') + info : '';
  $('#size').textContent = current ? (size < 1048576 ? `${Math.ceil(size/1024)} KiB` : `${(size/1048576).toFixed(1)} MiB`) : '';
  counts.forEach((n,i) => $('#filters').children[i]?.querySelector('small')?.replaceChildren(String(n)));
  brief(counts[1],counts[2]);
  empty(!current ? '尚未打开日志' : update.error || (shown ? '' : working ? '正在检索' : size ? '没有匹配的日志' : '等待日志写入'));
  if (update.error) {
    rows.replaceChildren();
    $('#space').style.height = '0';
    pendingJump = undefined;
    return;
  }
  updateScroll();
}

// 超过浏览器布局高度后只压缩滚动条，行高保持不变。
function scale() {
  const actual = lengthOfView() * height - viewport.clientHeight;
  return Math.max(1, actual / Math.max(1,MAX_HEIGHT - viewport.clientHeight));
}
function updateScroll() {
  if (!current || problem) return;
  const length = Math.min(MAX_HEIGHT,lengthOfView() * height);
  $('#space').style.height = `${length}px`;
  if (current.follow) viewport.scrollTop = length;
  else if (restoring && (lengthOfView() > restoring + Math.ceil(viewport.clientHeight / height) ||
      (ready && progress.scanned === progress.size))) {
    viewport.scrollTop = restoring * height / scale();
    restoring = 0;
  }
  schedule();
}
function schedule() {
  if (!raf) raf = requestAnimationFrame(() => { raf = 0; render().catch(notice); });
}
async function render() {
  if (!current || !lengthOfView() || document.hidden || problem) return;
  if (pageBusy) { requested = true; return; }
  const id = epoch, generation = progress.generation, original = !!origin;
  const first = Math.floor(viewport.scrollTop * scale() / height);
  const start = Math.max(0,first - 8);
  const count = Math.min(200,Math.ceil(viewport.clientHeight / height) + 18);
  const key = [id,generation,original,start,count,selection,first + count >= lengthOfView() ? revision : 0].join(':');
  if (lastRender === key && rows.childElementCount) {
    position(start);
    return;
  }
  pageBusy = true;
  try {
    const data = await invoke<Page>('page',{id,generation,start,count,detail:false,original});
    if (epoch !== id || progress.generation !== generation || original !== !!origin || problem) return;
    lastRender = key;
    position(start);
    rows.replaceChildren(...data.rows.map((r,i) => renderRow(r,selection === start+i,() => select(start+i),isPinned(r))));
  } catch (e) {
    if (epoch === id && generation === progress.generation && String(e) !== '日志已更新') notice(e);
  } finally {
    pageBusy = false;
    if (requested) { requested = false; schedule(); }
  }
}
function position(start: number) {
  rows.style.top = `${start * height - viewport.scrollTop * (scale() - 1)}px`;
}
async function select(start: number, target?:Anchor) {
  if (!current || start < 0 || start >= lengthOfView() || problem) return;
  const token = ++pendingDetail;
  activePage = undefined;
  selection = start;
  navigation();
  schedule();
  if (localStorage.slim === 'true') compact(false);
  showSettings(false);
  try {
    const data = await invoke<Page>('page',{id:epoch,generation:progress.generation,start,count:1,detail:true,original:!!origin});
    if (pendingDetail !== token) return;
    if (!data.rows[0] || (target?.fingerprint && target.fingerprint !== data.rows[0].fingerprint)) {
      if (origin) returnFromOrigin();
      else clearSelection();
      notice('原日志已变化，未定位到同一条记录');
      return;
    }
    activePage = data;
    drawDetails();
  } catch (e) {
    if (pendingDetail === token) { clearSelection(); notice(e); }
  }
}
function follow(value: boolean) {
  if (!current) return;
  if (value && origin) returnFromOrigin(false);
  current.follow = value;
  restoring = 0;
  mode();
  if (value) updateScroll();
}

function center(index:number) {
  if (!current) return;
  follow(false);
  updateScroll();
  viewport.scrollTop = Math.max(0, ((index + .5)*height - viewport.clientHeight/2) / scale());
  schedule();
}
function step(direction:number) {
  if (!current || !progress.shown || origin || problem || debounce) return;
  const index = selection < 0 ? (direction > 0 ? 0 : progress.shown-1) :
    (selection + direction + progress.shown) % progress.shown;
  center(index);
  select(index);
}
function locate(tab:Source, target:Anchor, timeline = false) {
  if (!tabs.includes(tab as Tab)) { notice('对应日志已关闭'); return; }
  if (current !== tab) switchTo(tab as Tab);
  if (debounce) start();
  pendingJump = {target,timeline};
  tryJump();
}
function tryJump() {
  if (!current || !pendingJump || !ready || problem) return;
  const {target,timeline} = pendingJump;
  if (target.number > progress.counts[0]) {
    if (progress.scanned < progress.size) return;
    pendingJump = undefined;
    notice('原始行号超出文件范围');
    if (timeline) resumeTimeline(tabs);
    return;
  }
  pendingJump = undefined;
  if (!origin) origin = { top:current.top, follow:current.follow, selection, timeline };
  else if (timeline) origin.timeline = true;
  rows.replaceChildren();
  showProgress({progress,error:null});
  center(target.number-1);
  select(target.number-1,target);
}
function returnFromOrigin(resume = true) {
  if (!origin || !current) return;
  const previous = origin;
  resetOrigin();
  clearSelection();
  rows.replaceChildren();
  mode();
  showProgress({progress,error:null});
  if (!current.follow) viewport.scrollTop = previous.top * height / scale();
  if (previous.selection >= 0) select(previous.selection);
  if (resume && previous.timeline) resumeTimeline(tabs);
}
function jumpDialog() {
  if (!current || problem) return;
  const dialog = $<HTMLDialogElement>('#jumpDialog');
  const number = input('#lineNumber');
  const tab = current;
  $('#lineLimit').textContent = `已读 ${progress.counts[0].toLocaleString()} 行`;
  number.value = String(activePage?.rows[0]?.number ?? '');
  dialog.returnValue = '';
  dialog.onclose = () => {
    if (dialog.returnValue === 'go' && tab === current) locate(tab,{number:Number(number.value),fingerprint:''});
  };
  dialog.showModal();
  number.select();
}
function openTimeline(text?:string) {
  if (!current) return;
  showTimeline(tabs, text ? {text,filter:0,exact:true,regex:false} : current, (tab,anchor) => locate(tab,anchor,true));
}
function isPinned(row:Anchor) {
  return current?.pins.some(p => p.number === row.number && p.fingerprint === row.fingerprint) || false;
}
function drawPins() {
  const pins = current?.pins ?? [];
  $('#pinned').hidden = !pins.length;
  $('#pinCount').textContent = String(pins.length);
  $('#pins').replaceChildren(...pins.map(pin => {
    const entry = el('div','pinEntry');
    const b = button('',pin.label,() => { if (current) locate(current,pin); });
    b.append(el('b','',`#${pin.number}`),el('span','truncate',pin.label));
    entry.append(b,button('removePin','移除书签',() => togglePin(pin),'X'));
    return entry;
  }));
}
function togglePin(row:Pin|Row) {
  if (!current) return;
  if (isPinned(row)) current.pins = current.pins.filter(p => p.number !== row.number || p.fingerprint !== row.fingerprint);
  else if ('text' in row) {
    if (current.pins.length >= 40) { notice('当前标签最多保留 40 个书签'); return; }
    current.pins.unshift({number:row.number,fingerprint:row.fingerprint,label:row.text.slice(0,100) || row.kind});
  }
  drawPins();
  if (activePage && activePage.rows[0].number === row.number) drawDetails();
  lastRender = '';
  schedule();
}
async function shareRows(row:Row, radius:number) {
  const token = pendingDetail;
  const start = Math.max(0,row.number-1-radius);
  const data = await invoke<Page>('page',{id:epoch,generation:progress.generation,start,
    count:row.number+radius-start,detail:false,original:true,snippet:true});
  if (token !== pendingDetail) return;
  if (data.rows[row.number-start-1]?.fingerprint !== row.fingerprint) { notice('日志已更新，请重新选择'); return; }
  review(data.rows.map(r => `${r.number === row.number ? '>' : ' '} #${r.number} ${r.text}${r.clipped ? '…[截断]' : ''}`).join('\n'));
}
function drawDetails() {
  if (!current || !activePage) return;
  const row = activePage.rows[0], tab = current;
  details(activePage,{
    source:tab.path, name:tab.name, baseline, setBaseline:value => { baseline = value; drawDetails(); },
    search:text => useSearch({text,exact:false,regex:false}), pinned:isPinned(row), pin:() => togglePin(row),
    original:!!origin, locate:() => locate(tab,row), share:n => shareRows(row,n), compare:openTimeline,
  });
}

function bind() {
  bindTimeline();
  $('#compare').onclick = () => openTimeline();
  $('#previous').onclick = () => step(-1);
  $('#next').onclick = () => step(1);
  $('#goto').onclick = jumpDialog;
  $('#jumpCancel').onclick = () => $<HTMLDialogElement>('#jumpDialog').close();
  $('#return').onclick = () => returnFromOrigin();
  filters.forEach(([symbol,label],i) => {
    const b = button('',label,() => {
      if (!current || (current.filter === i && !origin)) return;
      current.filter = i;
      start();
    },symbol);
    b.append(label,el('small','','0'));
    $('#filters').append(b);
  });
  $('[data-brief]').onclick = () => {
    if (!current) return;
    current.filter = progress.counts[1] ? 1 : progress.counts[2] ? 2 : 0;
    useSearch({text:'',exact:false,regex:false});
  };
  $('#open').onclick = () => openFiles('pick').catch(notice);
  $('#editor').onclick = () => openFiles('pick',true).catch(notice);
  $('#pause').onclick = () => follow(!current?.follow);
  $('#case').onclick = () => { if (current) { current.exact = !current.exact; start(); } };
  $('#regex').onclick = () => { if (current) { current.regex = !current.regex; start(); } };
  $('#star').onclick = saveSearch;
  $('#cancel').onclick = () => $<HTMLDialogElement>('#saveDialog').close('cancel');
  $('#night').onclick = () => theme(localStorage.night !== 'true');
  $('#slim').onclick = () => compact(localStorage.slim !== 'true');
  $('#options').onclick = () => showSettings($('#settings').hidden);
  $('#back').onclick = () => showSettings(false);
  $('#clear').onclick = () => reload({clear:true}).catch(notice);
  $('#retention').onchange = () => reload({days:Number(input('#retention').value)}).catch(notice);
  $('#font').onchange = () => setFont(input('#font').value);
  $('#mark').onclick = async () => {
    const tab = current;
    if (!tab) return;
    const name = input('#sender').value.trim();
    await invoke('sender',{path:tab.path,name});
    tab.sender = name;
    drawFiles();
    notice(name ? '已保存标注' : '已取消标注');
  };
  input('#sender').onkeydown = e => { if (!e.isComposing && e.key === 'Enter') $('#mark').click(); };
  input('#auto').onchange = async () => {
    const box = input('#auto');
    try {
      box.disabled = true;
      box.checked = await invoke<boolean>('auto_start',{enabled:box.checked});
      notice(box.checked ? '已启用编辑器监听' : '已关闭编辑器监听');
    } catch (e) { box.checked = !box.checked; notice(e); }
    finally { box.disabled = false; }
  };
  input('#top').onchange = async () => {
    const box = input('#top');
    try {
      await getCurrentWindow().setAlwaysOnTop(box.checked);
      localStorage.topmost = String(box.checked);
    } catch (e) { box.checked = !box.checked; notice(e); }
  };
  query.oninput = e => {
    if (!current || (e as InputEvent).isComposing) return;
    current.text = query.value;
    clearTimeout(debounce);
    debounce = window.setTimeout(() => start(),180);
    syncSearch();
  };
  query.onkeydown = e => {
    if (!current || e.isComposing || e.key !== 'Enter') return;
    if (current.text !== query.value || debounce) {
      current.text = query.value;
      start();
    } else if (origin) returnFromOrigin(false);
    else if (current.text) step(e.shiftKey ? -1 : 1);
    saveRule(false);
  };
  viewport.onscroll = () => {
    if (!current || !lengthOfView() || problem) return;
    if (!restoring) current.top = Math.floor(viewport.scrollTop * scale() / height);
    if (current.follow && viewport.scrollTop + viewport.clientHeight + 2 < viewport.scrollHeight) follow(false);
    schedule();
  };
  viewport.addEventListener('wheel',e => {
    if (e.deltaY < 0 && current?.follow) follow(false);
    if (scale() > 1 && !e.ctrlKey) {
      e.preventDefault();
      viewport.scrollTop += Math.sign(e.deltaY) * Math.max(1,Math.abs(e.deltaY)/scale());
    }
  },{passive:false});
  new ResizeObserver(updateScroll).observe(viewport);
  document.addEventListener('visibilitychange',() => {
    invoke('visibility',{hidden:document.hidden}).catch(notice);
    if (!document.hidden) schedule();
  });
  window.addEventListener('keydown',e => {
    if (document.querySelector('dialog[open]') || e.isComposing) return;
    const key = e.key.toLowerCase();
    if (key === 'f3') step(e.shiftKey ? -1 : 1);
    else if (key === 'escape' && origin) returnFromOrigin();
    else if (!e.ctrlKey) return;
    else if (key === 'o') $('#open').click();
    else if (key === 'f') { query.focus(); query.select(); }
    else if (key === 'g') jumpDialog();
    else if (key === 'b' && activePage) togglePin(activePage.rows[0]);
    else if (key === 'm') openTimeline();
    else if (key === 'd') saveSearch();
    else if (key === 'w' && current) close(current);
    else if (key === 'end') follow(true);
    else if (key === 'tab' && current) switchTo(tabs[(tabs.indexOf(current)+(e.shiftKey ? -1 : 1)+tabs.length)%tabs.length]);
    else return;
    e.preventDefault();
  });
}

async function init() {
  initIcons();
  bind();
  theme(localStorage.night === 'true');
  compact(localStorage.slim === 'true');
  setFont(localStorage.font || '13');
  input('#top').checked = localStorage.topmost === 'true';
  if (input('#top').checked) getCurrentWindow().setAlwaysOnTop(true).catch(notice);
  switchTo();
  invoke<Guide[]>('guides').then(setGuides).catch(e => { setGuides([]); notice(e); });
  invoke<boolean>('auto_start').then(enabled => input('#auto').checked = enabled).catch(notice);
  await listen('incoming',() => openFiles('pending').catch(notice));
  await listen<string>('problem',e => notice(e.payload));
  await openFiles('pending');
  window.setInterval(() => reload().catch(notice),3600_000);
}
window.addEventListener('unhandledrejection',e => notice(e.reason));
init().catch(notice);
