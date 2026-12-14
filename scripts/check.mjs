import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

// 用生产构建器加载纯逻辑，不需要额外的测试依赖。
const { outputFiles } = await build({
  stdin:{contents:"export * from './src/payload'; export * from './src/privacy';",resolveDir:process.cwd()},
  format:'esm', platform:'node', bundle:true, write:false,
});
const { payload, diff, interval, redact, hasCredential } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

test('保留长整数、字符串类型、空值和数组下标', () => {
  const a = payload('12:00:00 [IN] Response {"id":90071992547409920,"a":[false,null], "x":2}');
  const b = payload('12:00:00 [IN] Response {"a":[false],"id":90071992547409921, "x":"2", "y":[]}');
  assert.match(b.pretty,/90071992547409921/);
  if (!a.fields || !b.fields) {
    assert.equal(JSON.parse('1',(_,v,ctx)=>ctx?.source),undefined);
    return;
  }
  assert.deepEqual(diff(a.fields,b.fields),[
    {path:'$.id', before:'90071992547409920', after:'90071992547409921'},
    {path:'$.a[1]', before:'null', after:undefined},
    {path:'$.x', before:'2', after:'"2"'},
    {path:'$.y', before:undefined, after:'[]'},
  ]);
});

test('含标签、中文、转义括号、点号键名和原型键的日志', () => {
  const a = payload('[2026.12.01-02.02.02:053][ 31] [IN] Response [{"a.b":"}]\\"","__proto__":"值"}]');
  assert.equal(a.fields.get('$[0]["a.b"]'), '"}]\\""');
  assert.equal(a.fields.get('$[0].__proto__'), '"值"');
  assert.equal(payload('Log: {invalid}'),undefined);
  assert.equal(payload('[OUT] [235] LogTest: 没有载荷'),undefined);
  assert.equal(payload('['.repeat(100000)),undefined);
  assert.equal(payload('{"x":"'+'a'.repeat(140000)+'"}'),undefined);
});

test('只在时间可比较时展示日志间隔', () => {
  assert.equal(interval('14:00:00.011 POST','14:00:00.041 Response'),30);
  assert.equal(interval('23:59:59.300','00:00:00.300'),undefined);
  assert.equal(interval('10:00:00.300Z','10:00:00.300+0800'),undefined);
  assert.equal(interval('[2026.12.01-00.00.01:050]','[2026.12.01-00.00.01:255]'),205);
});

test('预览隐藏常见凭证、地址、身份字段和本机路径', () => {
  const text = [
    'Authorization: Bearer example-secret', 'Cookie: example=a; test=b',
    '{"access_token":"example","more":true}', String.raw`{\"clientSecret\":\"example\"}`,
    'GET https://example.invalid/path?token=abc', String.raw`C:\Users\example\my log.log`,
    '响应 {"userId":1234567890123456789,"nickname":"example","code":409}',
    '192.0.2.1:1234 test@example.invalid [2001:db8::1]:42',
    '[14:26:03] [Scene] 普通日志', '密码：example',
  ].join('\n');
  const result = redact(text);
  assert.doesNotMatch(result.text,/example|123456789|192\.0|db8|test=b/);
  assert.match(result.text,/409/);
  assert.match(result.text,/\[14:26:03\] \[Scene\] 普通日志/);
  assert.equal(result.changed,9);
  assert.equal(hasCredential('accessToken=example'), true);
  assert.equal(hasCredential('requestId=sample'), false);
});
