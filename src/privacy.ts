const credentials = /(?:\b(?:authorization|proxy-authorization|set-cookie|cookie|[a-z0-9_-]{0,30}token|pass(?:word|wd)?|pwd|secret|client[_-]?secret|(?:x[-_])?api[-_]?key|session[-_]?id|access[-_]?key|signature|sign|credential)\b|密码|口令|密钥)["']?\s*[:=：]\s*/i;
const identifiers = /((?:\b[a-z0-9_]{0,32}(?:user_?id|account_?id|guild_?id|device_?id|phone|mobile|email|nickname|realname|username)\b|手机号|密码|姓名)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi;

export function hasCredential(text:string) {
  return credentials.test(text.replace(/\\(?=["'])/g, '')) ||
    /\b(?:bearer|basic)\s+\S+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(text);
}

// 凭证后可能跟多段头部，保守隐藏整段。
export function redact(text: string) {
  let changed = 0;
  const lines = text.split(/\r\n?|\n/).map(line => {
    let masked = line;
    const key = credentials.exec(line);
    if (key) masked = line.slice(0, key.index) + '[凭证及后文已隐藏]';
    else if (credentials.test(line.replace(/\\(?=["'])/g, ''))) masked = '[含转义凭证的行已隐藏]';
    masked = masked
      .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi, '[凭证]')
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[凭证]')
      .replace(identifiers, '$1[已隐藏]')
      .replace(/\b(?:https?|wss?):\/\/[^\s"'<>,]+/gi, '[地址]')
      .replace(/\b[a-z]:[\\/][^\r\n"'<>|]*/gi, '[本地路径]')
      .replace(/(?:\\\\|\/(?:Users|home)\/)[^"'\n]+/g, '[本地路径]')
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[地址]')
      .replace(/\[(?:[0-9a-f:]*::[0-9a-f:]*|(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4})\](?::\d{1,5})?/gi, '[地址]')
      .replace(/[\w.+-]{1,100}@[\w.-]{1,190}\.[a-z]{2,24}\b/gi, '[邮箱]')
      .replace(/\b\d{11,}\b/g, '[长编号]');
    changed += Number(masked !== line);
    return masked;
  });
  return { text:lines.join('\n'), changed };
}
