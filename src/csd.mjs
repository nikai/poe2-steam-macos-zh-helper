// Adapted from poe2-mac-zh-hant (GPL-3.0-or-later) for Steam Bundles2 CSD rewriting.

const DESCRIPTION = /^\s*description\s*$/;
const LANGUAGE = /^\s*lang\s+"([^"]+)"\s*$/;
const STAT_KEYS = /^\s*\d+\s+\S/;
const VARIANT_TEXT = /"(?:[^"\\]|\\.)*"/;

function skipBlankLines(lines, first, limit) {
  let cursor = first;
  while (cursor < limit && lines[cursor].trim() === '') cursor++;
  return cursor;
}

function readVariants(lines, first, limit, context) {
  const start = skipBlankLines(lines, first, limit);
  const token = lines[start]?.trim();
  if (start >= limit || !/^\d+$/.test(token)) {
    throw new Error(`${context}: missing variant count at line ${start + 1}`);
  }
  const count = Number(token);
  let end = start + 1;
  for (let variant = 0; variant < count; variant++) {
    end = skipBlankLines(lines, end, limit);
    if (end >= limit || !VARIANT_TEXT.test(lines[end]) || LANGUAGE.test(lines[end])) {
      throw new Error(`${context}: invalid variant ${variant + 1} of ${count} at line ${end + 1}`);
    }
    end++;
  }
  return { start, end, count, lines: lines.slice(start, end) };
}

export function injectTraditionalChineseIntoCsd(asset, path, targetLocale = 'Japanese') {
  if (asset.length < 2 || asset.length % 2 !== 0 || asset.readUInt16LE(0) !== 0xfeff) {
    throw new Error(`${path}: expected a UTF-16LE byte-order mark`);
  }
  const text = asset.toString('utf16le', 2);
  const parts = text.split(/(\r\n|\n)/);
  const lines = parts.filter((_, index) => index % 2 === 0);

  const starts = [];
  for (let line = 0; line < lines.length; line++) {
    if (DESCRIPTION.test(lines[line])) starts.push(line);
  }

  const edits = [];
  const statistics = {
    descriptions: starts.length,
    withTraditional: 0,
    changed: 0,
    inserted: 0,
    fallback: 0,
  };

  for (let block = 0; block < starts.length; block++) {
    const start = starts[block];
    const limit = starts[block + 1] ?? lines.length;
    const langs = [];
    for (let line = start + 1; line < limit; line++) {
      const match = LANGUAGE.exec(lines[line]);
      if (match) langs.push({ name: match[1], line });
    }

    const traditionalIndex = langs.findIndex(entry => entry.name === 'Traditional Chinese');
    if (traditionalIndex < 0) {
      statistics.fallback++;
      continue;
    }
    if (langs.slice(traditionalIndex + 1).some(entry => entry.name === 'Traditional Chinese')) {
      throw new Error(`${path}: repeated Traditional Chinese group at line ${start + 1}`);
    }

    const keysLine = skipBlankLines(lines, start + 1, langs[0].line);
    if (keysLine >= langs[0].line || !STAT_KEYS.test(lines[keysLine])) {
      throw new Error(`${path}: invalid stat list at line ${keysLine + 1}`);
    }

    const traditional = readVariants(
      lines,
      langs[traditionalIndex].line + 1,
      langs[traditionalIndex + 1]?.line ?? limit,
      path,
    );
    if (traditional.count === 0) {
      statistics.fallback++;
      continue;
    }
    statistics.withTraditional++;

    let destination;
    if (targetLocale === null) {
      destination = readVariants(lines, keysLine + 1, langs[0].line, path);
    } else {
      const targetSlots = langs.filter(entry => entry.name === targetLocale);
      if (targetSlots.length > 1) {
        throw new Error(`${path}: repeated ${targetLocale} group at line ${start + 1}`);
      }
      if (targetSlots.length === 0) {
        const marker = lines[langs[traditionalIndex].line].replace('"Traditional Chinese"', `"${targetLocale}"`);
        edits.push({
          start: traditional.end,
          end: traditional.end,
          lines: [marker, ...traditional.lines],
        });
        statistics.inserted++;
        continue;
      }
      const slotIndex = langs.indexOf(targetSlots[0]);
      destination = readVariants(
        lines,
        langs[slotIndex].line + 1,
        langs[slotIndex + 1]?.line ?? limit,
        path,
      );
    }

    if (destination.lines.join('\n') !== traditional.lines.join('\n')) {
      edits.push({
        start: destination.start,
        end: destination.end,
        lines: traditional.lines,
      });
    }
  }

  statistics.changed = edits.length;
  if (edits.length === 0) {
    return { data: asset, statistics };
  }

  // Preserve exact LF / CRLF endings outside edited variant lines.
  const output = [];
  let position = 0;
  for (const edit of edits) {
    output.push(parts.slice(position * 2, edit.start * 2).join(''));
    const ending = parts[edit.start * 2 + 1] ?? parts[edit.start * 2 - 1] ?? parts[1] ?? '\n';
    if (edit.start === lines.length) output.push(ending);
    for (const [index, line] of edit.lines.entries()) {
      const oldLine = edit.start + index;
      const hasMore = index < edit.lines.length - 1 || edit.end < lines.length;
      const originalEnding = oldLine < edit.end ? parts[oldLine * 2 + 1] : undefined;
      output.push(line, hasMore ? originalEnding ?? ending : '');
    }
    position = edit.end;
  }
  output.push(parts.slice(position * 2).join(''));
  return {
    data: Buffer.from('\ufeff' + output.join(''), 'utf16le'),
    statistics,
  };
}
