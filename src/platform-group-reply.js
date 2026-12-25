// Remove dialogue attributed to other participants (colon or bracket prefixed) without altering source logs.
export function groupReplyText(text, selfName, names = []) {
  const cleanSelf = String(selfName || '').replace(/\s*[·•]\s*本机$/, '').trim();
  const self = new Set([selfName, cleanSelf, '我', '自己', '本人'].filter(Boolean));
  const variants = names.flatMap(name => {
    const raw = String(name || '');
    const stripped = raw.replace(/\s*[·•]\s*本机$/, '').trim();
    return [raw, stripped];
  });
  const labels = [...new Set([...variants, ...self])].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!labels.length) return String(text || '').trim();
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const labelAlt = labels.map(escape).join('|');
  const bracketPattern = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?[\\[【]\\s*(?:(?:群成员|成员|主人|群友)\\s*[·•:\\s]*)?(${labelAlt})\\s*[\\]】](?:\\*\\*)?\\s*[：:]?\\s*(.*)$`);
  const colonPattern = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?(${labelAlt})(?:\\*\\*)?\\s*[：:]\\s*(.*)$`);
  const out = [];
  let other = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    let cur = line;
    let matchedSelf = false;
    let matchedOther = false;
    while (true) {
      const match = cur.match(bracketPattern) || cur.match(colonPattern);
      if (!match) break;
      const who = match[1].replace(/\s*[·•]\s*本机$/, '').trim();
      if (!self.has(match[1]) && !self.has(who)) {
        matchedOther = true;
        break;
      }
      matchedSelf = true;
      cur = match[2] ?? '';
    }
    if (matchedOther) {
      other = true;
      continue;
    }
    if (matchedSelf) {
      other = false;
      if (cur) out.push(cur);
    } else if (!other) {
      out.push(line);
    }
  }
  return out.join('\n').trim();
}
