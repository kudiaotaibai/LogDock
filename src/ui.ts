import {
  AudioLines, Check, CircleAlert, Clock3, CodeXml, Copy, FileSearch, FileText, FolderOpen,
  Folder, CaseSensitive, List, MessagesSquare, Moon, Monitor, PanelRight, Pause, Play,
  Regex, Search, Settings2, ShieldCheck, Star, ArrowLeftRight, Sun, Trash2, TriangleAlert,
  X, createElement, createIcons,
  ArrowLeft, Bookmark, BookmarkCheck, ChevronDown, ChevronLeft, ChevronRight, ChevronUp,
  GitCompareArrows, GitMerge, Hash, LocateFixed, ScanText, Square, Timer,
} from 'lucide';
import { diff, interval, payload, type Fields } from './payload';

const icons = { AudioLines, Check, CircleAlert, Clock3, CodeXml, Copy, FileSearch, FileText,
  FolderOpen, Folder, CaseSensitive, List, MessagesSquare, Moon, Monitor, PanelRight, Pause,
  Play, Regex, Search, Settings2, ShieldCheck, Star, ArrowLeftRight, Sun, Trash2, TriangleAlert, X,
  ArrowLeft, Bookmark, BookmarkCheck, ChevronDown, ChevronLeft, ChevronRight, ChevronUp,
  GitCompareArrows, GitMerge, Hash, LocateFixed, ScanText, Square, Timer };

export type Icon = keyof typeof icons;
export type Row = {
  number: number; offset: number; kind: string; text: string; clipped: boolean; hits: [number, number][]; fingerprint: string;
};
export type Page = { rows: Row[]; context: string | null };
export type Guide = {
  name: string; game: string; palette: number; icon: string; portrait: string; clear: string; alert: string;
};

export const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
export const input = (selector: string) => $<HTMLInputElement>(selector);
export const icon = (name: Icon) => createElement(icons[name], { class: 'lucide', 'aria-hidden': 'true' });
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
export function button(cls: string, title: string, fn: () => void, symbol?: Icon) {
  const b = el('button', cls);
  b.title = title;
  b.setAttribute('aria-label', title);
  if (symbol) b.append(icon(symbol));
  b.onclick = fn;
  return b;
}
export function toggle(selector: string, value: boolean) {
  const b = $(selector);
  b.classList.toggle('on', value);
  b.setAttribute('aria-pressed', String(value));
}

let dismiss = 0;
export function notice(message: unknown) {
  const n = $('#notice');
  n.textContent = String(message);
  n.hidden = false;
  clearTimeout(dismiss);
  dismiss = window.setTimeout(() => n.hidden = true, 3400);
}

export function initIcons() {
  createIcons({ icons });
  for (const b of document.querySelectorAll('button[title]')) {
    b.setAttribute('aria-label', b.getAttribute('title')!);
  }
}

let selectedGuide: Guide | undefined;
let errors = 0;
let warnings = 0;
export function brief(err: number, warn: number) {
  errors = err;
  warnings = warn;
  const speech = $('[data-brief]');
  const n = err || warn;
  if (!n) {
    speech.textContent = selectedGuide?.clear || '一切正常';
    return;
  }
  speech.replaceChildren(selectedGuide?.alert || '发现', el('strong', err ? 'ERROR' : 'WARN',
    n > 9999 ? '9999+' : String(n)), err ? '条错误' : '条警告');
}

export function setGuides(raw: Guide[]) {
  const allowed = (src: string) => /^data:image\/(webp|png|jpeg);base64,/.test(src);
  const list = raw.filter(g => allowed(g.portrait) && allowed(g.icon)).slice(0, 4);
  const show = input('#showGuide');
  show.disabled = !list.length;
  show.checked = !!list.length && localStorage.showGuide !== 'false';
  show.onchange = () => {
    localStorage.showGuide = String(show.checked);
    $('.bar').classList.toggle('noguide', !show.checked);
  };
  $('.bar').classList.toggle('noguide', !show.checked);
  if (!list.length) return;
  function choose(g: Guide) {
    selectedGuide = g;
    localStorage.palette = $('#dock').dataset.guide = String(g.palette);
    const img = $<HTMLImageElement>('[data-portrait]');
    img.src = g.portrait;
    img.alt = g.name;
    $('[data-name]').textContent = g.name;
    [...$('.roster').children].forEach((b, i) => b.setAttribute('aria-pressed', String(list[i] === g)));
    brief(errors, warnings);
  }
  for (const g of list) {
    const b = button('profile', `《${g.game}》${g.name}`, () => choose(g));
    b.dataset.person = String(g.palette);
    const crop = el('span', 'crop');
    const img = el('img', 'avatar');
    img.src = g.icon;
    img.alt = '';
    img.draggable = false;
    crop.append(img);
    b.append(crop, el('b', '', g.name), icon('Check'));
    $('.roster').append(b);
  }
  choose(list.find(g => g.palette === Number(localStorage.palette)) || list[0]);
  $('.change-guide').onclick = () => choose(list[(list.indexOf(selectedGuide!) + 1) % list.length]);
}

export const timestamp = /^\s*\[?(?:\d{4}[-./]\d\d[-./]\d\d[- T])?(\d\d[:.]\d\d[:.]\d\d)(?:[.:,](\d{1,9}))?(?:[Zz]|[+-]\d\d:?\d\d)?(?=$|[\]\s,])\]?\s*/;

export function renderRow(row: Row, selected: boolean, select: () => void, pinned = false) {
  const b = button('row' + (selected ? ' selected' : ''), `第 ${row.number} 行`, select);
  b.dataset.line = String(row.number);
  b.classList.toggle('marked', pinned);
  // 时间戳只作展示，搜索与详情仍使用原文。
  const stamp = row.text.match(timestamp);
  const time = el('time', '', stamp ? stamp[1].replaceAll('.', ':') : `#${row.number}`);
  if (stamp?.[2]) time.append(el('span', 'ms', '.' + stamp[2].slice(0,3).padEnd(3,'0')));
  if (row.hits.some(([start]) => start < (stamp?.[0].length ?? 0))) time.classList.add('hit');
  const msg = el('span', 'msg');
  let at = stamp?.[0].length ?? 0;
  for (const [start, end] of row.hits) {
    if (end <= at) continue;
    msg.append(row.text.slice(at, Math.max(at, start)), el('mark', '', row.text.slice(Math.max(at, start), end)));
    at = end;
  }
  msg.append(row.text.slice(at) + (row.clipped ? '…' : ''));
  b.append(time, el('span', `kind ${row.kind}`, row.kind), msg);
  return b;
}

function requestId(line: string) {
  return line.match(/["']?\b(?:request_?id|req_?id|trace_?id|correlation_?id)\b["']?\s*[:=]\s*["']?([\w.-]{1,128})/i)?.[1];
}

export type Baseline = { source:string; name:string; number:number; fingerprint:string; fields:Fields };

type Actions = {
  search: (text: string) => void; original: boolean; pinned: boolean; pin: () => void;
  locate: () => void; share: (radius: number) => void; compare: (text:string) => void;
  source:string; name:string; baseline?:Baseline; setBaseline:(value?:Baseline) => void;
};

export function details(page: Page, actions: Actions) {
  const row = page.rows[0];
  if (!row) return;
  const panel = $('#detail');
  const id = requestId(row.text);
  const lines = id ? (page.context || '').split(/\r?\n/).filter(s => requestId(s) === id) : [];
  const requests = lines.filter(s => /\b(?:POST|GET|PUT|DELETE|PATCH|request|send)\b|请求/i.test(s));
  const responses = lines.filter(s => /\b(?:response|recv|reply)\b|回包|响应/i.test(s));
  const paired = lines.length === 2 && lines.includes(row.text) && requests.length === 1 &&
    responses.length === 1 && requests[0] !== responses[0];
  const heading = el('div', 'hdr', paired ? '接口详情' : '日志详情');
  heading.append(el('span', 'ref', `#${row.number}`));
  const pre = el('pre');
  heading.append(button('icon pin' + (actions.pinned ? ' on' : ''), actions.pinned ? '取消书签' : '添加书签',
    actions.pin, actions.pinned ? 'BookmarkCheck' : 'Bookmark'));
  heading.append(button('icon', '直接复制当前内容（未脱敏）', () => {
    navigator.clipboard.writeText(pre.textContent || '').then(() => notice('已复制'), notice);
  }, 'Copy'));
  panel.replaceChildren(heading);
  const tools = el('div','lineTools');
  if (!actions.original) {
    const locate = button('link', '查看原文和上下文', actions.locate, 'ScanText');
    locate.append('上下文');
    tools.append(locate);
  }
  const radius = el('select');
  radius.setAttribute('aria-label','分享范围');
  for (const n of [0, 3, 10, 20]) radius.append(new Option(n ? `前后 ${n} 行` : '当前行', String(n)));
  radius.value = localStorage.radius || '3';
  radius.onchange = () => localStorage.radius = radius.value;
  const share = button('icon share', '原始日志脱敏预览', () => actions.share(Number(radius.value)), 'ShieldCheck');
  tools.append(radius, share);
  panel.append(tools);
  const route = (paired ? requests[0] : row.text).match(/\b(?:GET|POST|PUT|DELETE|PATCH)\s+[^\s?"]+/i)?.[0];
  if (route) panel.append(el('div', 'path', route));
  const meta = el('div','meta');
  meta.append(el('b', row.kind, row.kind));
  const elapsed = paired ? interval(requests[0], responses[0]) : undefined;
  if (elapsed !== undefined) meta.append(icon('Timer'),`日志间隔 ${elapsed} ms`);
  if (row.clipped) meta.append('单行仅显示前 1 MiB');
  panel.append(meta);
  const tabs = el('div','tabs');
  const items: [string,string][] = [];
  const value = payload(row.text);
  if (paired) {
    for (const [tab, line] of [['回包', responses[0]], ['请求', requests[0]]]) {
      items.push([tab, (line === row.text ? value : payload(line))?.pretty || line]);
    }
  } else if (value) items.push(['JSON', value.pretty]);
  items.push(['原文', row.text]);
  const base = actions.baseline;
  const fields = value?.fields;
  const isBase = base?.source === actions.source && base.number === row.number && base.fingerprint === row.fingerprint;
  const changes = base && fields && !isBase ? diff(base.fields,fields) : undefined;
  if (base || fields) {
    const bar = el('div','baseline');
    if (base) {
      const name = el('span','truncate',`基准 · ${base.name} #${base.number}`);
      name.title = name.textContent!;
      bar.append(name,button('icon','清除对比基准',() => actions.setBaseline(),'X'));
    } else if (fields) {
      const set = button('','将当前选中行的 JSON 设为对比基准',() => {
        actions.setBaseline({source:actions.source,name:actions.name,number:row.number,fingerprint:row.fingerprint,fields});
      },'GitCompareArrows');
      set.append('当前行设为对比基准');
      bar.append(set);
    }
    panel.append(bar);
  }
  items.forEach(([label, value], i) => {
    const b = button('', label, () => {
      pre.textContent = value;
      for (const t of tabs.children) t.classList.toggle('sel', b === t);
    });
    b.textContent = label;
    tabs.append(b);
    if (!i) b.click();
  });
  if (changes) {
    const b = button('', '对比选中行与基准行的 JSON 字段',() => {
      pre.replaceChildren();
      for (const t of tabs.children) t.classList.toggle('sel',b === t);
      if (!changes.length) pre.textContent = '字段一致';
      for (const change of changes.slice(0,300)) {
        pre.append(el('b','key',change.path+'\n'));
        if (change.before !== undefined) pre.append(el('span','ERROR',`- ${change.before}\n`));
        if (change.after !== undefined) pre.append(el('span','IN',`+ ${change.after}\n`));
        pre.append('\n');
      }
      if (changes.length > 300) pre.append('仅展示前 300 处差异');
    });
    b.textContent = `差异 ${changes.length}`;
    tabs.append(b);
    b.click();
  }
  panel.append(tabs, pre);
  if (id) {
    const b = button('link', `搜索编号 ${id}`, () => actions.search(id), 'Search');
    b.append('查找相同编号');
    const all = button('icon', '跨文件查找相同编号', () => actions.compare(id), 'GitMerge');
    const links = el('div', 'lineTools');
    links.append(b, all);
    panel.append(links);
  }
  $('aside').scrollTop = 0;
}
