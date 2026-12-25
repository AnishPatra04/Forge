import { getFileExtension, getFileNameFromPath, getFilePath } from '../constants/fileTypes.js';

/**
 * Per-symbol chunks for the features that work symbol by symbol (test generation,
 * interview prep, code review scopes). Every function, method and class header is
 * listed on its own, so nested symbols may overlap.
 *
 * Retrieval must NOT use this: it needs non-overlapping, token-bounded chunks that
 * cover the whole file. See codeChunker.js.
 */
const MAX_CHUNK_LINES = 50;
const OVERLAP_LINES = 8;

function sliceLines(lines, startLine, endLine) {
  const safeStart = Math.max(1, startLine);
  const safeEnd = Math.min(lines.length, Math.max(safeStart, endLine));
  return lines.slice(safeStart - 1, safeEnd).join('\n');
}

function emitBoundedChunk({
  chunks,
  seenRanges,
  lines,
  fileId,
  fileName,
  filePath,
  extension,
  symbolName,
  symbolType,
  startLine,
  endLine,
  maxChunkLines,
  overlapLines,
}) {
  const safeStart = Math.max(1, startLine);
  const safeEnd = Math.min(lines.length, Math.max(safeStart, endLine));
  const totalSpan = safeEnd - safeStart + 1;

  if (totalSpan <= maxChunkLines) {
    const content = sliceLines(lines, safeStart, safeEnd);
    if (!content.trim()) return;
    const rangeKey = `${safeStart}:${safeEnd}`;
    if (seenRanges.has(rangeKey)) return;
    seenRanges.add(rangeKey);

    chunks.push({
      chunkId: `${fileId}:${safeStart}-${safeEnd}:${symbolName || symbolType}`,
      fileId,
      fileName,
      filePath,
      extension,
      symbolName: symbolName || null,
      symbolType,
      startLine: safeStart,
      endLine: safeEnd,
      content,
    });
    return;
  }

  const step = Math.max(1, maxChunkLines - overlapLines);
  for (let cursor = safeStart; cursor <= safeEnd; cursor += step) {
    const windowEnd = Math.min(safeEnd, cursor + maxChunkLines - 1);
    const content = sliceLines(lines, cursor, windowEnd);
    if (content.trim()) {
      const rangeKey = `${cursor}:${windowEnd}`;
      if (!seenRanges.has(rangeKey)) {
        seenRanges.add(rangeKey);
        chunks.push({
          chunkId: `${fileId}:${cursor}-${windowEnd}:${symbolName || symbolType}`,
          fileId,
          fileName,
          filePath,
          extension,
          symbolName: symbolName || null,
          symbolType,
          startLine: cursor,
          endLine: windowEnd,
          content,
            });
      }
    }
    if (windowEnd >= safeEnd) break;
  }
}

function chunkAstFile(lines, astMetadata, ctx) {
  const { functions = [], classes = [] } = astMetadata;

  // Emit class header/field context or full class if it contains no nested functions
  for (const cls of classes) {
    const start = cls.line || 1;
    const end = cls.endLine || start;
    const innerFunctions = functions.filter(
      (fn) => fn.line > start && (fn.endLine || fn.line) <= end
    );

    if (innerFunctions.length === 0) {
      emitBoundedChunk({
        ...ctx,
        lines,
        symbolName: cls.name,
        symbolType: 'class',
        startLine: start,
        endLine: end,
      });
    } else {
      const firstMethodLine = Math.min(...innerFunctions.map((fn) => fn.line));
      const headerEnd = Math.max(start, Math.min(end, firstMethodLine - 1));
      emitBoundedChunk({
        ...ctx,
        lines,
        symbolName: cls.name,
        symbolType: 'class',
        startLine: start,
        endLine: headerEnd,
      });
    }
  }

  // Emit function/method chunks
  for (const fn of functions) {
    const start = fn.line || 1;
    const end = fn.endLine || start;
    emitBoundedChunk({
      ...ctx,
      lines,
      symbolName: fn.name,
      symbolType: 'function',
      startLine: start,
      endLine: end,
    });
  }
}

function chunkPythonOrJava(lines, extension, ctx) {
  const isPython = extension === '.py';
  const declPattern = isPython
    ? /^(?:async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/
    : /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:class|interface|enum|[A-Za-z0-9_<>[\]]+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(|{|extends|implements)/;

  const headers = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(declPattern);
    if (match) {
      headers.push({
        line: i + 1,
        name: match[1],
        type: /\bclass\b/.test(lines[i]) ? 'class' : 'function',
      });
    }
  }

  for (let i = 0; i < headers.length; i++) {
    const start = headers[i].line;
    const end = i + 1 < headers.length ? headers[i + 1].line - 1 : lines.length;
    emitBoundedChunk({
      ...ctx,
      lines,
      symbolName: headers[i].name,
      symbolType: headers[i].type,
      startLine: start,
      endLine: end,
    });
  }
}

function chunkMarkdown(lines, ctx) {
  const sections = [];
  let currentStart = 1;
  let currentHeading = 'overview';

  for (let i = 0; i < lines.length; i++) {
    const headingMatch = lines[i].match(/^#{1,4}\s+(.+)/);
    if (headingMatch) {
      if (i + 1 > currentStart) {
        sections.push({ startLine: currentStart, endLine: i, heading: currentHeading });
      }
      currentStart = i + 1;
      currentHeading = headingMatch[1].trim();
    }
  }
  if (currentStart <= lines.length) {
    sections.push({ startLine: currentStart, endLine: lines.length, heading: currentHeading });
  }

  for (const sec of sections) {
    emitBoundedChunk({
      ...ctx,
      lines,
      symbolName: sec.heading,
      symbolType: 'section',
      startLine: sec.startLine,
      endLine: sec.endLine,
    });
  }
}

/**
 * Lists the named symbols (or Markdown sections) of a file as line-bounded chunks.
 *
 * @param {object} file
 * @returns {Array<object>}
 */
export function extractSymbolChunks(file) {
  if (!file || typeof file.content !== 'string' || !file.content.trim()) {
    return [];
  }

  const filePath = getFilePath(file) || file.name || '';
  const fileName = file.name || getFileNameFromPath(filePath);
  const extension = (file.extension || getFileExtension(filePath)).toLowerCase();
  const lines = file.content.split('\n');
  const chunks = [];
  const ctx = {
    chunks,
    seenRanges: new Set(),
    fileId: file.id || filePath || fileName,
    fileName,
    filePath,
    extension,
    maxChunkLines: MAX_CHUNK_LINES,
    overlapLines: OVERLAP_LINES,
  };

  if (file.astMetadata && !file.astMetadata.error) {
    chunkAstFile(lines, file.astMetadata, ctx);
  } else if (extension === '.py' || extension === '.java') {
    chunkPythonOrJava(lines, extension, ctx);
  } else if (extension === '.md') {
    chunkMarkdown(lines, ctx);
  }

  return chunks;
}
