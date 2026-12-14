import { Channel, invoke } from '@tauri-apps/api/core';
import { $, button, el, icon, input, timestamp, toggle } from './ui';
import { review } from './share';

export type Source = { path:string; name:string; origin:'live'|'disk'|'wx'; sender:string };
type Query = { text:string; exact:boolean; regex:boolean; filter:number };
export type Anchor = { number:number; fingerprint:string };
type Entry = Anchor & {
  source:number; text:string; kind:string; clipped:boolean; stamp:{group:number; label:string};
};
type Stats = { shown:number; untimed:number; limited:boolean; long:number; error:string|null };
type Report = { events:Entry[]; files:Stats[] };
type Status = { source:number; percent:number };
type Choice = { tab:Source; box:HTMLInputElement; shift:HTMLInputElement; stats:HTMLElement; index:number };
const PAGE = 60;
const colors = ['blue','teal','purple','gold','red'];
const zone = -new Date().getTimezoneOffset();
const dialog = $<HTMLDialogElement>('#timeline');
const results = $('#results'), status = $('#status');
const run = $<HTMLButtonElement>('#runTime');
const exact = () => $('#timeCase').classList.contains('on');
const regex = () => $('#timeRegex').classList.contains('on');
let choices:Choice[] = [], sources:Choice[] = [], events:Entry[] = [];
let pending = 0, sequence = 0, page = 0;
let jump:(tab:Source, anchor:Anchor) => void;

function seconds(value:string, end = false) {
  if (!value) return null;
  const match = /^([0-1]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(value);
  if (!match) throw Error('时间格式为 14:30 或 14:30:00');
  return Number(match[1])*3600 + Number(match[2])*60 + Number(match[3] ?? (end ? 59 : 0));
}

function visible() {
  return events.slice(page*PAGE, (page+1)*PAGE);
}

function label(source:Choice) {
  const tab = source.tab;
  return tab.sender || (tab.origin === 'live' ? '实时编辑器' : tab.name);
}

function draw() {
  const pages = Math.ceil(events.length / PAGE);
  $('#pageNo').textContent = `${pages ? page+1 : 0} / ${pages}`;
  $<HTMLButtonElement>('#prevPage').disabled = !page;
  $<HTMLButtonElement>('#nextPage').disabled = page+1 >= pages;
  $<HTMLButtonElement>('#exportPage').disabled = !pages;
  results.replaceChildren();
  results.scrollTop = 0;
  let last = '';
  for (const event of visible()) {
    const {stamp, kind, number, text} = event;
    const source = sources[event.source];
    const section = ['含日期 · ' + stamp.label.slice(0,10),
      input('#timeOnly').checked ? '仅对时 · 已忽略日期' : '仅时分秒 · 日期未知', '无时间戳 · 按文件分组'][stamp.group];
    if (section !== last) results.append(el('div','groupTitle',section));
    last = section;
    const entry = button('event', `${source.tab.name} · 第 ${number} 行\n${text}`, () => {
      dialog.close();
      jump(source.tab, {number, fingerprint:event.fingerprint});
    });
    const origin = el('span','origin truncate', `${source.index+1} · ${label(source)}`);
    origin.style.color = `var(--${colors[source.index % colors.length]})`;
    entry.append(el('time','',stamp.label.slice(-12)), origin, el('span','lineNo',`#${number}`),
      el('b',kind,kind), el('span','eventText', (text.replace(timestamp,'') || text) + (event.clipped ? '…' : '')));
    results.append(entry);
  }
}

function busy(value:boolean) {
  for (const c of document.querySelectorAll<HTMLInputElement|HTMLButtonElement|HTMLSelectElement>(
    '#inputs input,#compareForm input,#compareForm select,#compareForm .icon,#timeOnly')) c.disabled = value;
  run.replaceChildren(icon(value ? 'Square' : 'GitMerge'), value ? '停止' : '查询');
}

function invalidate(message = '待查询') {
  events = [];
  sources = [];
  page = 0;
  for (const c of choices) c.stats.textContent = '';
  status.textContent = message;
  draw();
  const blank = el('div','timelineEmpty');
  blank.append(icon(pending ? 'Timer' : 'FileSearch'),message);
  results.append(blank);
}

function cancel() {
  if (!pending) return;
  const id = pending;
  pending = 0;
  busy(false);
  invalidate('已停止查询');
  invoke('cancel_compare', {id}).catch(() => {});
}

async function search() {
  if (pending) { cancel(); return; }
  const id = pending = ++sequence;
  invalidate('正在按来源检索');
  try {
    sources = choices.filter(c => c.box.checked);
    if (!sources.length || sources.length > 12) throw Error('请选择 1 至 12 份日志');
    const inputs = sources.map(c => ({path:c.tab.path,shift:Number(c.shift.value)}));
    const window = { from:seconds(input('#from').value), to:seconds(input('#until').value,true),
      zone, clock:input('#timeOnly').checked };
    const query = { text:input('#compareText').value, filter:Number(input('#compareFilter').value), exact:exact(), regex:regex() };
    busy(true);
    const channel = new Channel<Status>();
    channel.onmessage = ({source,percent}) => {
      if (id !== pending) return;
      status.textContent = `检索 ${source+1} / ${sources.length} · ${percent}%`;
    };
    const report = await invoke<Report>('compare',{id,inputs,window,query,onUpdate:channel});
    if (pending !== id) return;
    events = report.events;
    const stats = report.files;
    stats.forEach((s,i) => {
      const node = sources[i].stats;
      node.textContent = s.error ? `读取失败：${s.error}` : `${s.limited ? '前 ' : ''}${s.shown} 条` +
        (s.untimed ? ` · 无时间 ${s.untimed}` : '') + (s.long ? ` · 超长 ${s.long}` : '');
      node.classList.toggle('WARN',!!s.error || s.limited);
    });
    const missing = stats.reduce((n,s) => n+s.untimed,0);
    status.textContent = `${events.length} 条记录` + (stats.some(s => s.limited) ? ' · 单文件仅取前 400 条' : '') +
      (stats.some(s => s.error) ? ' · 有文件读取失败' : '') +
      (missing && (window.from !== null || window.to !== null) ? ` · 已排除 ${missing} 条无时间记录` : '');
    draw();
    if (!events.length) results.append(el('div','timelineEmpty','当前条件下没有记录'));
  } catch(e) {
    if (pending === id) invalidate(e instanceof Error ? e.message : String(e));
  } finally {
    if (pending === id) { pending = 0; busy(false); }
  }
}

export function showTimeline(tabs:Source[], query:Query, locate:typeof jump) {
  if (!tabs.length || dialog.open) return;
  jump = locate;
  const previous = choices;
  const container = $('#inputs');
  container.replaceChildren();
  choices = tabs.map((tab,index) => {
    const prior = previous.find(c => c.tab === tab);
    const row = el('div','pickSource');
    const title = el('label');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = prior?.box.checked ?? index < 12;
    const color = `var(--${colors[index % colors.length]})`;
    box.style.accentColor = color;
    const name = el('strong','truncate', `${index+1} · ${tab.name}`);
    name.style.color = color;
    title.title = tab.path;
    title.append(box, name);
    const shift = el('input');
    shift.type = 'number';
    shift.min = '-86400';
    shift.max = '86400';
    shift.title = `${tab.name} 校时秒数`;
    shift.setAttribute('aria-label', shift.title);
    shift.value = prior?.shift.value || '0';
    const info = tab.origin === 'wx' ? `微信 · ${tab.sender || '待标注'}` : tab.origin === 'live' ? '实时编辑器' : '本地目录';
    const stats = el('small');
    row.append(title, shift, el('small','truncate',info),stats);
    container.append(row);
    return {tab, index, box, shift, stats};
  });
  input('#compareText').value = query.text;
  input('#compareFilter').value = String(query.filter);
  toggle('#timeRegex',query.regex);
  toggle('#timeCase',query.exact);
  input('#timeOnly').checked = false;
  input('#from').value = input('#until').value = '';
  $('.zone').textContent = `UTC${zone < 0 ? '-' : '+'}${String(Math.floor(Math.abs(zone)/60)).padStart(2,'0')}:${String(Math.abs(zone)%60).padStart(2,'0')}`;
  invalidate();
  dialog.showModal();
  input('#compareText').focus();
  if (query.text || query.filter) search();
}

export function resumeTimeline(tabs:Source[]) {
  if (!dialog.open && events.length && sources.every(c => tabs.includes(c.tab))) {
    dialog.showModal();
    results.focus({preventScroll:true});
  }
}

export function discardTimeline(tab:Source) {
  if (!choices.some(c => c.tab === tab)) return;
  cancel();
  choices = choices.filter(c => c.tab !== tab);
  $('#inputs').replaceChildren();
  invalidate();
}

export function bindTimeline() {
  $('#compareForm').onsubmit = e => { e.preventDefault(); search(); };
  $('#closeTime').onclick = () => dialog.close();
  dialog.onclose = cancel;
  $('#timeCase').onclick = () => { toggle('#timeCase', !exact()); invalidate(); };
  $('#timeRegex').onclick = () => { toggle('#timeRegex', !regex()); invalidate(); };
  $('#timeOnly').oninput = $('#inputs').oninput = $('#compareForm').oninput = () => invalidate();
  $('#prevPage').onclick = () => { page--; draw(); };
  $('#nextPage').onclick = () => { page++; draw(); };
  $('#exportPage').onclick = () => review((input('#timeOnly').checked ? '仅对时，未区分日期\n' : '') + visible().map(e => {
    const number = sources[e.source].index+1;
    return `${e.stamp.label} | 来源 ${number} #${e.number} | ${e.text.replace(timestamp,'')}${e.clipped ? '…[截断]' : ''}`;
  }).join('\n'));
}
