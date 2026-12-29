'use strict';

const zlib = require('zlib');
const { Readable } = require('stream');

const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_HEADER_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;

function isXlsxZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function parseZipDirectory(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid XLSX archive: End of Central Directory not found.');
  }

  let totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
    const locOffset = eocdOffset - 20;
    if (locOffset >= 0 && buf.readUInt32LE(locOffset) === ZIP64_EOCD_LOCATOR_SIG) {
      const zip64Offset = Number(buf.readBigUInt64LE(locOffset + 8));
      if (zip64Offset >= 0 && zip64Offset + 56 <= buf.length && buf.readUInt32LE(zip64Offset) === ZIP64_EOCD_SIG) {
        totalEntries = Number(buf.readBigUInt64LE(zip64Offset + 32));
        cdSize = Number(buf.readBigUInt64LE(zip64Offset + 40));
        cdOffset = Number(buf.readBigUInt64LE(zip64Offset + 48));
      }
    }
  }

  const entries = new Map();
  let pos = cdOffset;
  const cdEnd = Math.min(buf.length, cdOffset + cdSize);

  while (pos + 46 <= cdEnd && entries.size < totalEntries) {
    if (buf.readUInt32LE(pos) !== CD_HEADER_SIG) break;

    const compressionMethod = buf.readUInt16LE(pos + 10);
    let compressedSize = buf.readUInt32LE(pos + 20);
    let uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let localHeaderOffset = buf.readUInt32LE(pos + 42);

    const fileName = buf.toString('utf8', pos + 46, pos + 46 + nameLen);

    if (
      (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) &&
      extraLen > 0
    ) {
      let exPos = pos + 46 + nameLen;
      const exEnd = exPos + extraLen;
      while (exPos + 4 <= exEnd) {
        const headerId = buf.readUInt16LE(exPos);
        const dataSize = buf.readUInt16LE(exPos + 2);
        if (headerId === 0x0001) {
          let fieldPos = exPos + 4;
          if (uncompressedSize === 0xffffffff && fieldPos + 8 <= exPos + 4 + dataSize) {
            uncompressedSize = Number(buf.readBigUInt64LE(fieldPos));
            fieldPos += 8;
          }
          if (compressedSize === 0xffffffff && fieldPos + 8 <= exPos + 4 + dataSize) {
            compressedSize = Number(buf.readBigUInt64LE(fieldPos));
            fieldPos += 8;
          }
          if (localHeaderOffset === 0xffffffff && fieldPos + 8 <= exPos + 4 + dataSize) {
            localHeaderOffset = Number(buf.readBigUInt64LE(fieldPos));
          }
          break;
        }
        exPos += 4 + dataSize;
      }
    }

    entries.set(fileName, {
      fileName,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function getEntryCompressedSlice(buf, entry) {
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== LOCAL_HEADER_SIG) {
    throw new Error(`Invalid local file header for ${entry.fileName}`);
  }
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  return buf.subarray(dataStart, dataStart + entry.compressedSize);
}

function createEntryTextStream(buf, entry) {
  const slice = getEntryCompressedSlice(buf, entry);
  const chunkSize = 256 * 1024;
  async function* generateChunks() {
    for (let i = 0; i < slice.length; i += chunkSize) {
      yield slice.subarray(i, Math.min(slice.length, i + chunkSize));
    }
  }
  const source = Readable.from(generateChunks());

  if (entry.compressionMethod === 0) {
    source.setEncoding('utf8');
    return source;
  }
  if (entry.compressionMethod === 8) {
    const inflater = zlib.createInflateRaw({ chunkSize: 256 * 1024 });
    source.on('error', (err) => inflater.destroy(err));
    source.pipe(inflater);
    inflater.setEncoding('utf8');
    return inflater;
  }
  throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.fileName}`);
}

async function readEntryText(buf, entry) {
  if (!entry) return '';
  const chunks = [];
  for await (const chunk of createEntryTextStream(buf, entry)) {
    chunks.push(chunk);
  }
  return chunks.join('');
}

function decodeXmlEntities(str) {
  if (!str || str.indexOf('&') === -1) return str;
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function colRefToIndex(ref) {
  let idx = 0;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96);
    } else {
      break;
    }
  }
  return idx - 1;
}

async function parseSharedStrings(buf, entry) {
  if (!entry) return [];
  const strings = [];
  let carry = '';
  const siOpenRe = /<si(?:\s[^>]*)?>/g;
  const tTagRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;

  for await (const chunk of createEntryTextStream(buf, entry)) {
    const text = carry + chunk;
    let searchFrom = 0;

    while (true) {
      siOpenRe.lastIndex = searchFrom;
      const openMatch = siOpenRe.exec(text);
      if (!openMatch) {
        // Keep trailing partial "<si..." tag if any
        const lastLt = text.lastIndexOf('<', text.length - 1);
        carry = lastLt >= searchFrom ? text.slice(lastLt) : '';
        break;
      }

      const contentStart = openMatch.index + openMatch[0].length;
      if (openMatch[0].endsWith('/>')) {
        strings.push('');
        searchFrom = contentStart;
        continue;
      }
      const closeIdx = text.indexOf('</si>', contentStart);
      if (closeIdx === -1) {
        carry = text.slice(openMatch.index);
        break;
      }

      const siBody = text.slice(contentStart, closeIdx);
      let combined = '';
      tTagRe.lastIndex = 0;
      let tMatch;
      while ((tMatch = tTagRe.exec(siBody)) !== null) {
        combined += decodeXmlEntities(tMatch[1]);
      }
      strings.push(combined);
      searchFrom = closeIdx + 5;
    }
  }

  return strings;
}

function getOrderedWorksheetPaths(entries, workbookXml, relsXml) {
  const relMap = new Map();
  if (relsXml) {
    const relRe = /<Relationship\b[^>]*>/g;
    let m;
    while ((m = relRe.exec(relsXml)) !== null) {
      const tag = m[0];
      const idMatch = /\bId="([^"]+)"/.exec(tag);
      const targetMatch = /\bTarget="([^"]+)"/.exec(tag);
      if (idMatch && targetMatch) {
        let target = targetMatch[1].replace(/\\/g, '/').replace(/^\/+/, '');
        if (!target.startsWith('xl/')) target = `xl/${target}`;
        relMap.set(idMatch[1], target);
      }
    }
  }

  const ordered = [];
  if (workbookXml) {
    const sheetRe = /<sheet\b[^>]*>/g;
    let m;
    while ((m = sheetRe.exec(workbookXml)) !== null) {
      const tag = m[0];
      const nameMatch = /\bname="([^"]+)"/.exec(tag);
      const ridMatch = /\br:id="([^"]+)"/.exec(tag);
      const stateMatch = /\bstate="([^"]+)"/.exec(tag);
      if (stateMatch && (stateMatch[1] === 'hidden' || stateMatch[1] === 'veryHidden')) continue;
      const sheetName = nameMatch ? decodeXmlEntities(nameMatch[1]) : '';
      const target = ridMatch ? relMap.get(ridMatch[1]) : null;
      if (target && entries.has(target)) {
        ordered.push({ name: sheetName, path: target });
      }
    }
  }

  if (ordered.length > 0) return ordered;

  return Array.from(entries.keys())
    .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map(p => ({ name: p, path: p }));
}

function parseRowCells(rowXml, sharedStrings) {
  const values = [];
  let autoCol = 0;
  let pos = 0;
  const len = rowXml.length;

  while (pos < len) {
    const cStart = rowXml.indexOf('<c', pos);
    if (cStart === -1) break;
    const nextChar = rowXml.charCodeAt(cStart + 2);
    // Must be <c> or <c ...> or <c/>
    if (nextChar !== 62 && nextChar !== 32 && nextChar !== 47) {
      pos = cStart + 2;
      continue;
    }

    const tagEnd = rowXml.indexOf('>', cStart + 2);
    if (tagEnd === -1) break;

    const isSelfClosing = rowXml.charCodeAt(tagEnd - 1) === 47; // '/>'
    const attrs = rowXml.slice(cStart + 2, isSelfClosing ? tagEnd - 1 : tagEnd);

    let colIdx = autoCol;
    const rPos = attrs.indexOf('r="');
    if (rPos !== -1) {
      const rEnd = attrs.indexOf('"', rPos + 3);
      if (rEnd !== -1) {
        colIdx = colRefToIndex(attrs.slice(rPos + 3, rEnd));
      }
    }
    autoCol = colIdx + 1;

    if (isSelfClosing) {
      values[colIdx] = '';
      pos = tagEnd + 1;
      continue;
    }

    const cClose = rowXml.indexOf('</c>', tagEnd + 1);
    if (cClose === -1) break;

    let cellType = '';
    const tPos = attrs.indexOf('t="');
    if (tPos !== -1) {
      const tEnd = attrs.indexOf('"', tPos + 3);
      if (tEnd !== -1) cellType = attrs.slice(tPos + 3, tEnd);
    }

    const inner = rowXml.slice(tagEnd + 1, cClose);
    let val = '';

    if (cellType === 'inlineStr') {
      const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
      let tm;
      while ((tm = tRe.exec(inner)) !== null) {
        val += decodeXmlEntities(tm[1]);
      }
    } else {
      const vOpen = inner.indexOf('<v');
      if (vOpen !== -1) {
        const vTagEnd = inner.indexOf('>', vOpen + 2);
        const vClose = vTagEnd !== -1 ? inner.indexOf('</v>', vTagEnd + 1) : -1;
        if (vClose !== -1) {
          const rawV = inner.slice(vTagEnd + 1, vClose);
          if (cellType === 's') {
            const idx = parseInt(rawV, 10);
            val = sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
          } else if (cellType === 'str' || cellType === 'e') {
            val = decodeXmlEntities(rawV);
          } else if (cellType === 'b') {
            val = rawV === '1';
          } else {
            const num = Number(rawV);
            val = rawV !== '' && Number.isFinite(num) ? num : rawV;
          }
        }
      }
    }

    values[colIdx] = val;
    pos = cClose + 4;
  }

  return values;
}

function looksLikeUserRoleHeaders(headers) {
  const upper = new Set(headers.map(h => String(h || '').trim().toUpperCase()));
  return (
    upper.has('PRIVILEGE') ||
    upper.has('PRIVILEGE_NAME') ||
    upper.has('PRIVILEGE_CODE') ||
    upper.has('USER_LOGIN') ||
    upper.has('EMPLOYEE_LOGIN')
  );
}

/**
 * Streams an XLSX buffer row-by-row across all relevant sheets without loading
 * the uncompressed worksheet XML or all row objects into memory.
 */
async function streamXlsxRows(buf, onRow, options = {}) {
  const reuseRowObject = Boolean(options && options.reuseRowObject);
  const asArray = Boolean(options && options.asArray);
  const entries = parseZipDirectory(buf);
  const workbookXml = await readEntryText(buf, entries.get('xl/workbook.xml'));
  const relsXml = await readEntryText(buf, entries.get('xl/_rels/workbook.xml.rels'));
  const sheets = getOrderedWorksheetPaths(entries, workbookXml, relsXml);
  if (sheets.length === 0) {
    throw new Error('No worksheets found inside XLSX file.');
  }

  let sharedStrings = await parseSharedStrings(buf, entries.get('xl/sharedStrings.xml'));
  let totalRows = 0;
  const parsedSheets = [];

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheetInfo = sheets[sIdx];
    const entry = entries.get(sheetInfo.path);
    if (!entry) continue;

    let headers = null;
    let headerKeys = [];
    let sheetRows = 0;
    let skipSheet = false;
    let carry = '';
    const sharedRowObj = reuseRowObject ? {} : null;
    const rowOpenRe = /<row(?:\s[^>]*)?>/g;

    for await (const chunk of createEntryTextStream(buf, entry)) {
      if (skipSheet) break;
      const text = carry + chunk;
      let searchFrom = 0;

      while (true) {
        rowOpenRe.lastIndex = searchFrom;
        const openMatch = rowOpenRe.exec(text);
        if (!openMatch) {
          const lastLt = text.lastIndexOf('<', text.length - 1);
          carry = lastLt >= searchFrom ? text.slice(lastLt) : '';
          break;
        }

        const contentStart = openMatch.index + openMatch[0].length;
        if (openMatch[0].endsWith('/>')) {
          searchFrom = contentStart;
          continue;
        }
        const closeIdx = text.indexOf('</row>', contentStart);
        if (closeIdx === -1) {
          carry = text.slice(openMatch.index);
          break;
        }

        const rowBody = text.slice(contentStart, closeIdx);
        const cells = parseRowCells(rowBody, sharedStrings);

        if (!headers) {
          const hasAnyHeader = cells.some(c => String(c || '').trim() !== '');
          if (hasAnyHeader) {
            headers = cells.map((c, idx) => {
              const name = String(c ?? '').trim();
              return name || `__EMPTY_${idx}`;
            });
            headerKeys = headers;
            if (options.includeHeaderRow && asArray) {
              onRow(headers, sheetInfo.name, true);
            }
            if (sheets.length > 1 && sIdx > 0 && !options.allowAllSheets && !looksLikeUserRoleHeaders(headerKeys)) {
              skipSheet = true;
              break;
            }
          }
        } else if (asArray) {
          let nonEmpty = false;
          for (let c = 0; c < cells.length; c++) {
            if (cells[c] !== undefined && cells[c] !== '') {
              nonEmpty = true;
              break;
            }
          }
          if (nonEmpty) {
            onRow(cells, sheetInfo.name, false);
            sheetRows++;
            totalRows++;
          }
        } else {
          const rowObj = sharedRowObj || {};
          let nonEmpty = false;
          for (let c = 0; c < headerKeys.length; c++) {
            const val = cells[c] !== undefined ? cells[c] : '';
            if (val !== '') nonEmpty = true;
            rowObj[headerKeys[c]] = val;
          }
          if (nonEmpty) {
            onRow(rowObj, sheetInfo.name);
            sheetRows++;
            totalRows++;
          }
        }

        searchFrom = closeIdx + 6;
      }
    }

    if (!skipSheet) {
      parsedSheets.push({ name: sheetInfo.name, rows: sheetRows });
    }
  }

  sharedStrings = null;
  return { totalRows, sheets: parsedSheets };
}

module.exports = {
  isXlsxZipBuffer,
  streamXlsxRows,
};
