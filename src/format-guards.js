// Deterministic outbound formatting guards shared by sender and offline fixtures.

/**
 * Normalize only quote entities around parenthesized stage directions.
 * Other HTML entities stay untouched so leak checks keep their scope.
 */
export function fixQuotedDirections(value) {
  let text = String(value ?? '');
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(/&(?:amp;)?quot;|&(?:amp;)?#34;|&(?:amp;)?#x22;/gi, '"')
      .replace(/"（([^"（）]{1,60})）"/g, '（$1）')
      .replace(/"\(([^"()]{1,60})\)"/g, '（$1）')
      .replace(/"（/g, '（');
    if (next === text) break;
    text = next;
  }
  return text;
}
