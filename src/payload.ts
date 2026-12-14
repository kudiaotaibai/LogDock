export type Fields = Map<string,string>;
export type Payload = { pretty:string; fields?:Fields };
export type Change = { path:string; before?:string; after?:string };

class Numeric {
  constructor(readonly raw:string) {}
}

// 从日志前缀后找完整对象或数组，跳过方括号标签。
function extract(line:string) {
  if (line.length > 160 * 1024) return;
  let depth = 0, start = 0, quote = false, escaped = false;
  let candidate:string|undefined;
  for (let i=0; i<line.length; i++) {
    const c = line[i];
    if (quote) {
      if (!escaped && c === '"') quote = false;
      escaped = c === '\\' && !escaped;
    } else if (depth && c === '"') quote = true;
    else if (c === '{' || c === '[') {
      if (!depth) start = i;
      if (++depth > 48) return;
    } else if (depth && (c === '}' || c === ']') && --depth === 0) {
      if (i-start+1 > 128*1024) return;
      const value = line.slice(start,i+1);
      // 日志常带数字帧号，不能误认为回包。
      if (value[0] === '[' && (!/^\s*$/.test(line.slice(i+1)) ||
          (candidate && /^\[\s*\d+\s*\]$/.test(value)))) continue;
      try { JSON.parse(value); candidate = value; } catch { continue; }
    }
  }
  return candidate;
}

function flatten(text:string) {
  const fields:Fields = new Map();
  let length = 0;
  const value = JSON.parse(text, (_key:string, item:unknown, ctx?:{source?:string}) => {
    if (typeof item !== 'number') return item;
    // 旧运行时不提供原始数字时，拒绝不可靠的数值对比。
    if (!ctx?.source && !Number.isSafeInteger(item)) throw Error('数字精度不足');
    return new Numeric(ctx?.source ?? String(item));
  });
  function add(path:string, field:string) {
    length += path.length + field.length;
    if (fields.size >= 3000 || length > 512*1024) throw Error('字段过多');
    fields.set(path,field);
  }
  function walk(path:string, value:unknown) {
    if (value instanceof Numeric) add(path,value.raw);
    else if (value === null || typeof value !== 'object') add(path,JSON.stringify(value));
    else if (Array.isArray(value)) {
      if (!value.length) add(path,'[]');
      value.forEach((v,i) => walk(`${path}[${i}]`,v));
    } else {
      const entries = Object.entries(value);
      if (!entries.length) add(path,'{}');
      for (const [k,v] of entries) walk(path + (/^[a-z_]\w*$/i.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`),v);
    }
  }
  walk('$',value);
  return fields;
}

export function payload(line:string):Payload|undefined {
  const text = extract(line);
  if (!text) return;
  let pretty = '', depth = 0, quote = false, escaped = false;
  for (const c of text) {
    if (quote) {
      pretty += c;
      if (!escaped && c === '"') quote = false;
      escaped = c === '\\' && !escaped;
    } else if (c === '"') { quote = true; pretty += c; }
    else if (c === '{' || c === '[') pretty += c + '\n' + '  '.repeat(++depth);
    else if (c === '}' || c === ']') pretty += '\n' + '  '.repeat(--depth) + c;
    else if (c === ',') pretty += ',\n' + '  '.repeat(depth);
    else if (c === ':') pretty += ': ';
    else if (!/\s/.test(c)) pretty += c;
    if (pretty.length > 512*1024) return;
  }
  try { return { pretty, fields:flatten(text) }; }
  catch { return { pretty }; }
}

export function diff(a:Fields, b:Fields) {
  const changes:Change[] = [];
  for (const path of new Set([...a.keys(),...b.keys()])) {
    const before = a.get(path), after = b.get(path);
    if (before !== after) changes.push({path,before,after});
  }
  return changes;
}

// 只在同种时钟格式且顺序明确时计算日志间隔。
export function interval(request:string, response:string) {
  const clock = /^\s*\[?(?:(\d{4}[-./]\d\d[-./]\d\d)[T -])?(\d\d)[:.](\d\d)[:.](\d\d)[.,:](\d{1,9})([Zz]|[+-]\d\d:?\d\d)?(?=$|[\]\s,])/;
  const a = clock.exec(request), b = clock.exec(response);
  if (!a || !b || a[1] !== b[1] || a[6] !== b[6]) return;
  const ms = (m:RegExpExecArray) => {
    const [h,min,s] = m.slice(2,5).map(Number);
    if (h>23 || min>59 || s>59) return NaN;
    return ((h*60+min)*60+s)*1000 + Number(m[5].slice(0,3).padEnd(3,'0'));
  };
  const delta = ms(b) - ms(a);
  if (delta >= 0) return delta;
}
