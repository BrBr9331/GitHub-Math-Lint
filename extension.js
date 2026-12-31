const vscode = require('vscode');
const https = require('https');

const SOURCE = 'GitHub 公式边界';
const ASCII_ALNUM = /[A-Za-z0-9]/;
const LIST_PREFIX = /^(\s*(?:[-*+]\s+|\d+[.)]\s+|>\s*)+)/;

let diagnostics;
let output;
let timer = null;
let statusItem = null;
let lineDecoration = null;
const lastIssues = new Map();
const savedCount = new Map();

function inlineMask(line) {
    const mask = new Array(line.length).fill(false);
    const n = line.length;
    let i = 0;
    while (i < n) {
        const ch = line[i];
        if (ch === '\\' && i + 1 < n) {
            mask[i] = mask[i + 1] = true;
            i += 2;
            continue;
        }
        if (ch === '`') {
            let j = i;
            while (j < n && line[j] === '`') j++;
            const run = line.slice(i, j);
            const k = line.indexOf(run, j);
            if (k === -1) {
                for (let t = i; t < j; t++) mask[t] = true;
                i = j;
            } else {
                for (let t = i; t < k + run.length; t++) mask[t] = true;
                i = k + run.length;
            }
            continue;
        }
        i++;
    }
    return mask;
}

function masksFor(lines) {
    const out = [];
    let fence = null;
    let display = false;
    for (const line of lines) {
        const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && m) {
            fence = m[1];
            out.push({ mask: new Array(line.length).fill(true), skip: true });
            continue;
        }
        if (fence !== null) {
            if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
            out.push({ mask: new Array(line.length).fill(true), skip: true });
            continue;
        }
        const s = line.trim();
        if (s === '$$') {
            display = !display;
            out.push({ mask: new Array(line.length).fill(true), skip: true });
            continue;
        }
        if (display || (s.startsWith('$$') && s.endsWith('$$') && s.length > 4)) {
            out.push({ mask: new Array(line.length).fill(true), skip: true });
            continue;
        }
        out.push({ mask: inlineMask(line), skip: false });
    }
    return out;
}

function splitCells(line) {
    if (line.trimStart().startsWith('|')) {
        const marks = [];
        for (let i = 0; i < line.length; i++) if (line[i] === '|') marks.push(i);
        const cells = [];
        for (let k = 0; k + 1 < marks.length; k++) cells.push([marks[k] + 1, marks[k + 1]]);
        if (cells.length) return cells;
    }
    return [[0, line.length]];
}

function underscoreRoles(line, i, s0, s1) {
    const prev = i > s0 ? line[i - 1] : '';
    const next = i + 1 < s1 ? line[i + 1] : '';
    const isAlnum = (ch) => /[\p{L}\p{N}]/u.test(ch);
    const prevWs = prev === '' || /\s/.test(prev);
    const nextWs = next === '' || /\s/.test(next);
    const prevP = !prevWs && !isAlnum(prev);
    const nextP = !nextWs && !isAlnum(next);
    const left = !nextWs && (!nextP || prevWs || prevP);
    const right = !prevWs && (!prevP || nextWs || nextP);
    return [left && (!right || prevP), right && (!left || nextP)];
}

function scanEmphasis(line, mask) {
    const spans = findMath(line, mask);
    if (!spans.length) return [];
    const inMath = (idx) => spans.some((m) => m.start < idx && idx < m.end);
    const out = [];
    for (const [s0, s1] of splitCells(line)) {
        const roles = [];
        for (let i = Math.max(s0, 1); i < s1; i++) {
            if (line[i] !== '_' || mask[i] || !inMath(i)) continue;
            const [o, c] = underscoreRoles(line, i, s0, s1);
            if (o || c) roles.push({ i, o, c });
        }
        if (!roles.length) continue;
        const opens = roles.filter((r) => r.o).map((r) => r.i);
        const closes = roles.filter((r) => r.c).map((r) => r.i);
        if (opens.length && closes.length && Math.min(...opens) < Math.max(...closes)) {
            out.push({
                positions: roles.map((r) => r.i),
                start: Math.min(...opens),
                end: Math.max(...closes)
            });
        }
    }
    return out;
}

const BOLD_ASCII_PUNCT = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
function isBoldPunct(ch) {
    if (!ch) return false;
    if (BOLD_ASCII_PUNCT.indexOf(ch) !== -1) return true;
    return /\p{P}/u.test(ch);
}
function isBoldWs(ch) {
    return !ch || /\s/.test(ch);
}

// CommonMark 的加粗开符/闭符判定（flanking）：
// 开符 ** 左侧是非空白、非标点时，后面不能紧跟标点（如 ⭐**$...）；闭符 ** 同理。
function scanBoldSpace(line, mask) {
    const spans = findMath(line, mask);
    const ext = mask.slice();
    for (const m of spans) for (let k = m.start; k <= m.end; k++) ext[k] = true;
    const out = [];
    for (const [s0, s1] of splitCells(line)) {
        const marks = [];
        for (let i = s0; i + 1 < s1; i++) {
            if (ext[i] || line[i] !== '*') continue;
            let j = i;
            while (j < s1 && line[j] === '*' && !ext[j]) j++;
            if (j - i === 2) marks.push(i);
            i = j - 1;
        }
        if (!marks.length || marks.length % 2 !== 0) continue;
        for (let k = 0; k + 1 < marks.length; k += 2) {
            const open = marks[k];
            const close = marks[k + 1];
            const inner = line.slice(open + 2, close);
            if (!inner.trim()) continue;
            const prev = open > 0 ? line[open - 1] : '';
            const next = close + 2 < line.length ? line[close + 2] : '';
            const spaceAfter = isBoldWs(inner[0]);
            const spaceBefore = isBoldWs(inner[inner.length - 1]);
            const leftPunct =
                !spaceAfter && isBoldPunct(inner[0]) && !isBoldWs(prev) && !isBoldPunct(prev);
            const rightPunct =
                !spaceBefore &&
                isBoldPunct(inner[inner.length - 1]) &&
                !isBoldWs(next) &&
                !isBoldPunct(next);
            if (!spaceAfter && !spaceBefore && !leftPunct && !rightPunct) continue;
            let fixed = '**' + inner.trim() + '**';
            if (leftPunct) fixed = ' ' + fixed;
            if (rightPunct) fixed = fixed + ' ';
            out.push({ start: open, end: close + 2, spaceAfter, spaceBefore, leftPunct, rightPunct, fixed });
        }
    }
    return out;
}

function boldFixHints(it) {
    const hints = [];
    if (it.spaceAfter || it.spaceBefore) hints.push('删掉 ** 内侧的空格');
    if (it.leftPunct) hints.push('在 ** 前加一个空格（如 ⭐ **$...）');
    if (it.rightPunct) hints.push('在 ** 后加一个空格（如 **$...** 是）');
    return hints;
}

function boldMessage(it) {
    const why = [];
    if (it.spaceAfter || it.spaceBefore) why.push('** 内侧有空格');
    if (it.leftPunct) why.push('** 前紧贴文字或符号、后面紧跟标点（如 ⭐**$...），不构成加粗开符');
    if (it.rightPunct) why.push('** 前是标点、后面紧跟文字（如 **$...**是），不构成加粗闭符');
    return `加粗失效（${why.join('；')}），GitHub 和本地预览都会原样显示 **；${boldFixHints(it).join('，')}`;
}

function boldTitle(it) {
    if (it.spaceAfter || it.spaceBefore) {
        if (!it.leftPunct && !it.rightPunct) return '删掉 ** 内侧的空格';
    }
    if (it.leftPunct && !it.rightPunct && !it.spaceAfter && !it.spaceBefore) return '在 ** 前加一个空格';
    if (it.rightPunct && !it.leftPunct && !it.spaceAfter && !it.spaceBefore) return '在 ** 后加一个空格';
    return '修正 ** 的边界';
}

function scanDetails(lines) {
    const inside = new Array(lines.length).fill(false);
    const opened = [];
    let depth = 0;
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m0 = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && m0) {
            fence = m0[1];
            inside[i] = depth > 0;
            continue;
        }
        if (fence !== null) {
            if (m0 && m0[1][0] === fence[0] && m0[1].length >= fence.length) fence = null;
            inside[i] = depth > 0;
            continue;
        }
        const low = line.toLowerCase();
        const mask = inlineMask(line);
        let opens = 0;
        let re = /<details/g;
        let mm;
        while ((mm = re.exec(low)) !== null) if (!mask[mm.index]) opens++;
        for (let k = 0; k < opens; k++) {
            depth++;
            opened.push(i);
        }
        inside[i] = depth > 0;
        let closes = 0;
        re = /<\/details\s*>/g;
        while ((mm = re.exec(low)) !== null) if (!mask[mm.index]) closes++;
        for (let k = 0; k < closes; k++) {
            depth = Math.max(0, depth - 1);
            if (opened.length) opened.pop();
        }
    }

    const issues = [];
    let i = 0;
    while (i < lines.length) {
        const s = lines[i].trim();
        if (inside[i] && s.startsWith('$$')) {
            if (s === '$$') {
                let j = i + 1;
                while (j < lines.length && lines[j].trim() !== '$$') j++;
                if (j < lines.length) {
                    issues.push({ start: i, end: j, content: lines.slice(i + 1, j) });
                    i = j + 1;
                    continue;
                }
            } else {
                issues.push({ start: i, end: i, content: [s.replace(/^\$\$/, '').replace(/\$\$$/, '').trim()] });
            }
        }
        i++;
    }
    return { issues, opened };
}

function scanBlockSpacing(lines) {
    const out = [];
    let i = 0;
    let fence = null;
    const n = lines.length;
    while (i < n) {
        const m = /^[ \t]*(`{3,}|~{3,})/.exec(lines[i]);
        if (fence === null && m) {
            fence = m[1];
            i++;
            continue;
        }
        if (fence !== null) {
            if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
            i++;
            continue;
        }
        if (lines[i].trim() === '$$') {
            let j = i + 1;
            while (j < n && lines[j].trim() !== '$$') j++;
            if (j >= n) break;
            const beforeOk = i === 0 || lines[i - 1].trim() === '';
            const afterOk = j + 1 >= n || lines[j + 1].trim() === '';
            if (!beforeOk || !afterOk) out.push({ start: i, end: j, before: beforeOk, after: afterOk });
            i = j + 1;
            continue;
        }
        i++;
    }
    return out;
}

function blockConflictKind(line) {
    if (/^[ \t]*$/.test(line)) return 'blank';
    if (/^ {0,3}(`{3,}|~{3,})/.test(line)) return 'fence';
    if (/^ {0,3}=+[ \t]*$/.test(line)) return 'setext-eq';
    if (/^ {0,3}-+[ \t]*$/.test(line)) return 'rule';
    if (/^ {0,3}(?:\*[ \t]*){3,}$/.test(line) || /^ {0,3}(?:_[ \t]*){3,}$/.test(line)) return 'rule';
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) return 'heading';
    if (/^ {0,3}>/.test(line)) return 'quote';
    if (/^ {0,3}[-+*][ \t]+\S/.test(line)) return 'list';
    if (/^ {0,3}1[.)][ \t]+\S/.test(line)) return 'list';
    if (
        /^ {0,3}(?:<!--|<\?|<!\[CDATA\[|<![A-Za-z]|<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t/>]|$))/i.test(
            line
        )
    )
        return 'html';
    return null;
}

function scanBlockConflicts(lines) {
    const out = [];
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && m) {
            fence = m[1];
            continue;
        }
        if (fence !== null) {
            if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
            continue;
        }
        if (line.trim() !== '$$') continue;
        let j = i + 1;
        while (j < lines.length && lines[j].trim() !== '$$') {
            const kind = blockConflictKind(lines[j]);
            if (kind) out.push({ line: j, kind });
            j++;
        }
        i = j;
    }
    return out;
}

function blockConflictMessage(kind) {
    if (kind === 'blank') return '公式块内部不能有空行，GitHub 会把 $$ 块拆成两段，整块公式变成原文';
    if (kind === 'setext-eq')
        return '公式块里单独一行的 = 会被 Markdown 当成标题下划线，整块公式变原文（把 = 接到上一行或下一行）';
    if (kind === 'rule')
        return '公式块里单独一行的 - / *** / ___ 会被 Markdown 当成标题下划线或分隔线，整块公式变原文';
    if (kind === 'heading') return '公式行以 # 开头会被当成 Markdown 标题，整块公式变原文';
    if (kind === 'quote') return '公式行以 > 开头会被当成 Markdown 引用块，整块公式变原文';
    if (kind === 'list') return '公式行以列表标记开头会被当成 Markdown 列表，整块公式变原文';
    if (kind === 'fence') return '公式行以代码围栏开头会截断 $$ 公式块，整块公式变原文';
    if (kind === 'html') return '公式行以 HTML 块开头会截断 $$ 公式块，整块公式变原文';
    return '公式块里出现了会被 Markdown 当成块语法的行，整块公式会变原文';
}

function detailsReplacement(lines, start, end) {
    const content = [];
    for (let i = start + 1; i < end; i++) {
        if (lines[i] !== undefined) content.push(lines[i]);
    }
    if (content.length !== 1 || !content[0].trim()) return null;
    return '$\\displaystyle ' + content[0].trim() + '$';
}

const FORBIDDEN = [
    ['\\operatorname', '\\mathrm', 'operatorname 被 GitHub 宏过滤，改用 \\mathrm'],
    ['\\tag{', '\\qquad\\text{(', 'tag 会把整条公式压成一列，改用 \\qquad\\text{(编号)}'],
    ['\\\\', '\\cr ', '\\\\ 会被吞成单个反斜杠，矩阵换行改用 \\cr'],
    ['\\{', '\\lbrace ', '\\{ 会被还原成花括号，改用 \\lbrace'],
    ['\\}', '\\rbrace ', '\\} 会被还原成花括号，改用 \\rbrace'],
    ['\\,', '\\thinspace ', '\\, 会被还原成逗号，改用 \\thinspace'],
    ['\\!', '\\negthinspace ', '\\! 会被还原成感叹号，改用 \\negthinspace']
];

const BLOCK_TAG = /^\s*<(p|img|div|figure|table)\b/i;

function scanBlockHtml(lines) {
    const out = [];
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && m) {
            fence = m[1];
            continue;
        }
        if (fence !== null) {
            if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
            continue;
        }
        if (!BLOCK_TAG.test(line)) continue;
        const prev = i > 0 ? lines[i - 1].trim() : '';
        const next = i + 1 < lines.length ? lines[i + 1].trim() : '';
        const prevHtml = prev.startsWith('<');
        const nextHtml = next.startsWith('<');
        if ((prev && !prevHtml) || (next && !nextHtml)) out.push(i);
    }
    return out;
}

function scanInnerSpace(lines) {
    const out = [];
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m0 = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && m0) {
            fence = m0[1];
            continue;
        }
        if (fence !== null) {
            if (m0 && m0[1][0] === fence[0] && m0[1].length >= fence.length) fence = null;
            continue;
        }
        const mask = inlineMask(line);
        const re = /(?<!\\)\$(?!\$)([^$\n]*)(?<!\\)\$/g;
        let m;
        while ((m = re.exec(line)) !== null) {
            if (mask[m.index]) continue;
            const body = m[1];
            if (body.trim() && (/^\s/.test(body) || /\s$/.test(body))) {
                out.push({ line: i, start: m.index, end: m.index + m[0].length, body });
            }
        }
    }
    return out;
}

function convNormMath(s) {
    // 没有 \| 的公式不要去动：手写的 \lVert...\rVert 后接空格 + 下标本来合法，
    // 不能因为归一化把 "\rVert _2" 改成 "\rVert_2" 而误报成「用了 \|」。
    if (!s.includes('\\|')) return s;
    s = s.replace(/\\left\\\|/g, '\\left\\lVert').replace(/\\right\\\|/g, '\\right\\rVert');
    const parts = s.split('\\|');
    if (parts.length % 2 === 0) return s;
    let out = parts[0];
    for (let k = 1; k < parts.length; k++) out += (k % 2 === 1 ? '\\lVert' : '\\rVert') + parts[k];
    out = out.replace(/(\\(?:lVert|rVert))(?=[A-Za-z])/g, '$1 ');
    out = out.replace(/(\\(?:lVert|rVert))\s+_/g, '$1_');
    return out;
}

function convNormLine(line) {
    const parts = [];
    let i = 0;
    while (i < line.length) {
        const ch = line[i];
        if (ch === '\\' && i + 1 < line.length) {
            parts.push(line.slice(i, i + 2));
            i += 2;
            continue;
        }
        if (ch === '`') {
            const k = line.indexOf('`', i + 1);
            if (k !== -1) {
                parts.push(line.slice(i, k + 1));
                i = k + 1;
                continue;
            }
        }
        if (ch === '$') {
            let k = i + 1;
            while (k < line.length) {
                if (line[k] === '\\') {
                    k += 2;
                    continue;
                }
                if (line[k] === '$') break;
                k++;
            }
            if (k < line.length) {
                parts.push('$' + convNormMath(line.slice(i + 1, k)) + '$');
                i = k + 1;
                continue;
            }
        }
        parts.push(ch);
        i++;
    }
    return parts.join('');
}

function scanNormBars(lines) {
    const out = [];
    let fence = null;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const m0 = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && m0) {
            fence = m0[1];
            i++;
            continue;
        }
        if (fence !== null) {
            if (m0 && m0[1][0] === fence[0] && m0[1].length >= fence.length) fence = null;
            i++;
            continue;
        }
        if (line.trim() === '$$') {
            let j = i + 1;
            const buf = [];
            while (j < lines.length && lines[j].trim() !== '$$') {
                buf.push(lines[j]);
                j++;
            }
            if (j < lines.length) {
                const body = buf.join('\n');
                if (body.indexOf('\\|') !== -1) out.push({ start: i, end: j, text: convNormMath(body) });
                i = j + 1;
                continue;
            }
        }
        const fixed = convNormLine(line);
        if (fixed !== line) out.push({ start: i, end: i, text: fixed });
        i++;
    }
    return out;
}

function scanNumberedBreak(lines) {
    const out = [];
    let fence = null;
    let inBlock = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m0 = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && m0) {
            fence = m0[1];
            continue;
        }
        if (fence !== null) {
            if (m0 && m0[1][0] === fence[0] && m0[1].length >= fence.length) fence = null;
            continue;
        }
        if (line.trim() === '$$') {
            inBlock = !inBlock;
            continue;
        }
        if (inBlock) continue;
        const m = /^(\d+)\.\s/.exec(line);
        if (!m || Number(m[1]) < 2 || i === 0) continue;
        const prev = lines[i - 1];
        if (!prev.trim() || /^\d+\.\s/.test(prev)) continue;
        if (/^[ \t]/.test(prev)) continue;
        if (/^\s*[>|]/.test(prev)) continue;
        out.push(i);
    }
    return out;
}

function quoteSplit(line) {
    let level = 0;
    let rest = line;
    while (true) {
        const m = /^ {0,3}> ?/.exec(rest);
        if (!m) break;
        level++;
        rest = rest.slice(m[0].length);
    }
    return { level, rest };
}

const BR_TAG_END = /<br\s*\/?>\s*$/i;

// GitHub（CommonMark）把同一段里的普通换行当软换行，渲染时折成一行（空格连接），
// 正文和 `>` 引用块都一样。同一段内想换行必须行尾写 <br>（或两个空格 / 反斜杠），
// 想分段则要空行（引用块里是单独一行 `>`）。这里找出会被折叠的相邻两行。
function scanSoftBreaks(lines) {
    const out = [];
    const n = lines.length;
    const info = new Array(n);
    let start = 0;
    if (n && /^---[ \t]*$/.test(lines[0])) {
        let j = 1;
        while (j < n && !/^---[ \t]*$/.test(lines[j])) j++;
        if (j < n) start = j + 1;
    }
    let fence = null;
    let inMath = false;
    let raw = null;
    let htmlBlock = false;
    for (let i = 0; i < n; i++) {
        const line = lines[i];
        if (i < start) {
            info[i] = { skip: true };
            continue;
        }
        const fm = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && fm) {
            fence = fm[1];
            info[i] = { skip: true };
            continue;
        }
        if (fence !== null) {
            if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length) fence = null;
            info[i] = { skip: true };
            continue;
        }
        if (raw) {
            info[i] = { skip: true };
            if (line.toLowerCase().includes('</' + raw + '>')) raw = null;
            continue;
        }
        if (htmlBlock) {
            if (!line.trim()) {
                htmlBlock = false;
                info[i] = { blank: true };
            } else {
                info[i] = { skip: true };
            }
            continue;
        }
        const rawStart = /^ {0,3}<(style|script|pre|textarea)(?=[\s>]|$)/i.exec(line);
        if (rawStart) {
            info[i] = { skip: true };
            const tag = rawStart[1].toLowerCase();
            if (!line.toLowerCase().includes('</' + tag + '>')) raw = tag;
            continue;
        }
        if (
            /^ {0,3}<!--/.test(line) ||
            /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s/>]|$)/i.test(
                line
            )
        ) {
            htmlBlock = true;
            info[i] = { skip: true };
            continue;
        }
        const t = line.trim();
        if (t === '$$') {
            inMath = !inMath;
            info[i] = { skip: true };
            continue;
        }
        if (inMath) {
            info[i] = { skip: true };
            continue;
        }
        if (!t) {
            info[i] = { blank: true };
            continue;
        }
        const q = quoteSplit(line);
        const content = q.rest;
        if (!content.trim()) {
            info[i] = { blank: true };
            continue;
        }
        // GitHub 提示块标题行 `> [!NOTE]`/`[!TIP]`/`[!IMPORTANT]`/`[!WARNING]`/`[!CAUTION]`：
        // 它自成块，下面紧跟的正文本来就不是同一段，不参与折行判定。
        if (/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i.test(content.trim())) {
            info[i] = { skip: true };
            continue;
        }
        if (
            /^\$\$/.test(content.trimStart()) ||
            /^ {4,}\S/.test(content) ||
            /^\t/.test(content) ||
            /^ {0,3}(?:<!--|<\/?[A-Za-z])/.test(content) ||
            /^ {0,3}\|/.test(content) ||
            /^ {0,3}#{1,6}(?:[ \t]|$)/.test(content) ||
            /^ {0,3}=+[ \t]*$/.test(content) ||
            /^ {0,3}-+[ \t]*$/.test(content) ||
            /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(content) ||
            /^ {0,3}\[[^\]]+\]:[ \t]+\S/.test(content)
        ) {
            info[i] = { skip: true };
            continue;
        }
        info[i] = {
            quote: q.level,
            listItem: /^ {0,3}(?:[-+*]|\d+[.)])(?:[ \t]+\S|[ \t]*$)/.test(content),
            text: content.trim()
        };
    }
    for (let i = 0; i + 1 < n; i++) {
        const a = info[i];
        const b = info[i + 1];
        if (!a || !b || a.skip || b.skip || a.blank || b.blank) continue;
        // b 的引用层数更深说明是新的引用块（能中断段落）；相同层数是普通软换行，
        // a 更深是引用块的惰性续行（CommonMark 会把它并进引用段落里），都算折叠。
        if (b.quote > a.quote) continue;
        if (b.listItem) continue;
        const raw = lines[i];
        if (BR_TAG_END.test(raw)) continue;
        if (/ {2,}$/.test(raw)) continue;
        if (/(?:^|[^\\])(?:\\\\)*\\\s*$/.test(raw)) continue;
        out.push({ line: i, quote: a.quote });
    }
    return out;
}

function scanTex(lines) {
    const out = [];
    let i = 0;
    let fence = null;
    let inBlock = false;
    while (i < lines.length) {
        const line = lines[i];
        const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fence === null && m) {
            fence = m[1];
            i++;
            continue;
        }
        if (fence !== null) {
            if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
            i++;
            continue;
        }
        if (line.trim() === '$$') {
            inBlock = !inBlock;
            i++;
            continue;
        }
        const ranges = [];
        if (inBlock) ranges.push([0, line.length]);
        else for (const r of findMath(line, inlineMask(line))) ranges.push([r.start + 1, r.end]);
        for (const [a, b] of ranges) {
            const seg = line.slice(a, b);
            for (const [tok, rep, hint] of FORBIDDEN) {
                let idx = seg.indexOf(tok);
                while (idx !== -1) {
                    out.push({ line: i, col: a + idx, token: tok, rep, hint });
                    idx = seg.indexOf(tok, idx + tok.length);
                }
            }
        }
        i++;
    }
    return out;
}

function collectPositions(line) {
    const mask = inlineMask(line);
    const pos = [];
    for (const it of scanLine(line, mask)) pos.push(...insertPositions(it));
    for (const e of scanEmphasis(line, mask)) pos.push(...e.positions);
    return [...new Set(pos)];
}

function findMath(line, mask) {
    const res = [];
    const n = line.length;
    let i = 0;
    while (i < n) {
        if (line[i] !== '$' || mask[i]) {
            i++;
            continue;
        }
        if (i + 1 < n && line[i + 1] === '$' && !mask[i + 1]) {
            let j = i + 2;
            let closed = false;
            while (j < n - 1) {
                if (line[j] === '$' && line[j + 1] === '$' && !mask[j] && j > i + 2) {
                    res.push({ start: i, end: j + 1, display: true });
                    i = j + 2;
                    closed = true;
                    break;
                }
                j++;
            }
            if (!closed) i += 2;
            continue;
        }
        if (i + 1 >= n || /\s/.test(line[i + 1])) {
            i++;
            continue;
        }
        let j = i + 1;
        let found = -1;
        while (j < n) {
            if (line[j] === '$' && !mask[j]) {
                if (/\s/.test(line[j - 1])) {
                    j++;
                    continue;
                }
                if (j + 1 < n && line[j + 1] === '$') {
                    j += 2;
                    continue;
                }
                found = j;
                break;
            }
            j++;
        }
        if (found === -1 || found === i + 1) {
            i++;
            continue;
        }
        res.push({ start: i, end: found, display: false });
        i = found + 1;
    }
    return res;
}

function scanLine(line, mask) {
    const issues = [];
    const isRow = line.trimStart().startsWith('|');
    for (const m of findMath(line, mask)) {
        let left = m.start > 0 ? line[m.start - 1] : null;
        let right = m.end + 1 < line.length ? line[m.end + 1] : null;
        if (isRow && left === '|') left = null;
        if (isRow && right === '|') right = null;
        const risks = [];
        // `**$x$**` 合法：左边紧贴 * 或 _ 时不要报，插空格会让加粗失效
        if (left !== null && !/\s/.test(left) && left !== '*' && left !== '_') risks.push('left');
        if (m.display) {
            if (right !== null && !/\s/.test(right)) risks.push('displayRight');
        } else if (right !== null && ASCII_ALNUM.test(right)) {
            risks.push('right');
        }
        if (!m.display && line.slice(m.start, m.end + 1).indexOf('\\begin{') !== -1) {
            risks.push('begin');
        }
        if (!risks.length) continue;
        issues.push({
            start: m.start,
            end: m.end,
            display: m.display,
            risks,
            snippet: line.slice(m.start, m.end + 1),
            left,
            right
        });
    }
    return issues;
}

function describe(issue) {
    const parts = [];
    if (issue.risks.includes('left')) {
        parts.push(`左边紧贴「${issue.left}」`);
    }
    if (issue.risks.includes('right')) {
        parts.push(`右边紧跟「${issue.right}」`);
    }
    if (issue.risks.includes('displayRight')) {
        parts.push('行内 $$ 右侧紧贴字符');
    }
    if (issue.risks.includes('begin')) {
        parts.push('行内公式里有 \\begin 环境，GitHub 只在块级识别');
    }
    return parts.join('，');
}

function insertPositions(issue) {
    const pos = [];
    if (issue.risks.includes('left')) pos.push(issue.start);
    if (issue.risks.includes('right') || issue.risks.includes('displayRight')) pos.push(issue.end + 1);
    return pos;
}

function matchesIgnoreGlob(doc) {
    if (doc.uri.scheme !== 'file') return false;
    const globs = vscode.workspace.getConfiguration('githubMathLint').get('ignoreGlobs', []) || [];
    for (const g of globs) {
        try {
            if (vscode.languages.match({ pattern: g }, doc)) return true;
        } catch (e) {
            // 通配符写错就不拦
        }
    }
    return false;
}

function hasOptOutMarker(doc) {
    const n = Math.min(doc.lineCount, 10);
    for (let i = 0; i < n; i++) {
        if (/github-math-lint:\s*off/i.test(doc.lineAt(i).text)) return true;
    }
    return false;
}

function refresh(doc) {
    if (!doc || doc.languageId !== 'markdown') return;
    const cfg = vscode.workspace.getConfiguration('githubMathLint');
    if (!cfg.get('enable', true) || matchesIgnoreGlob(doc) || hasOptOutMarker(doc)) {
        diagnostics.delete(doc.uri);
        lastIssues.delete(doc.uri.toString());
        const ed = vscode.window.activeTextEditor;
        if (ed && ed.document.uri.toString() === doc.uri.toString()) {
            if (lineDecoration) ed.setDecorations(lineDecoration, []);
            updateStatus([]);
        }
        return;
    }
    const lines = [];
    for (let i = 0; i < doc.lineCount; i++) lines.push(doc.lineAt(i).text);
    const masks = masksFor(lines);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        if (masks[i].skip) continue;
        for (const issue of scanLine(lines[i], masks[i].mask)) {
            const range = new vscode.Range(i, issue.start, i, issue.end + 1);
            const d = new vscode.Diagnostic(
                range,
                `GitHub 大概不会渲染这个公式：${describe(issue)}`,
                vscode.DiagnosticSeverity.Warning
            );
            d.source = SOURCE;
            d.code = 'boundary';
            out.push(d);
        }
        for (const em of scanEmphasis(lines[i], masks[i].mask)) {
            const range = new vscode.Range(i, em.start, i, em.end + 1);
            const d = new vscode.Diagnostic(
                range,
                `同一格里 ${em.positions.length} 处「标点后的下划线」会被当成强调符吞掉，公式随之失效`,
                vscode.DiagnosticSeverity.Warning
            );
            d.source = SOURCE;
            d.code = 'emphasis';
            out.push(d);
        }
        for (const it of scanBoldSpace(lines[i], masks[i].mask)) {
            const range = new vscode.Range(i, it.start, i, it.end);
            const d = new vscode.Diagnostic(range, boldMessage(it), vscode.DiagnosticSeverity.Warning);
            d.source = SOURCE;
            d.code = 'boldspace';
            out.push(d);
        }
    }

    for (const ln of scanBlockHtml(lines)) {
        const line = lines[ln];
        const d = new vscode.Diagnostic(
            new vscode.Range(ln, 0, ln, line.length),
            '块级 HTML（<p>/<img>/<div>）前后要留空行，否则会把后面的标题、表格吞成字面量',
            vscode.DiagnosticSeverity.Warning
        );
        d.source = SOURCE;
        d.code = 'htmlblk';
        out.push(d);
    }

    for (const ln of scanNumberedBreak(lines)) {
        const d = new vscode.Diagnostic(
            new vscode.Range(ln, 0, ln, lines[ln].length),
            '编号项紧贴上一段，会被并进同一段（在它前面补一个空行）',
            vscode.DiagnosticSeverity.Warning
        );
        d.source = SOURCE;
        d.code = 'numbreak';
        out.push(d);
    }

    for (const it of scanNormBars(lines)) {
        const d = new vscode.Diagnostic(
            new vscode.Range(it.start, 0, it.end, lines[it.end].length),
            '公式里用了 \\|，GitHub 会还原成单竖线 |，改用 \\lVert ... \\rVert',
            vscode.DiagnosticSeverity.Warning
        );
        d.source = SOURCE;
        d.code = 'norm';
        out.push(d);
    }

    for (const it of scanInnerSpace(lines)) {
        const d = new vscode.Diagnostic(
            new vscode.Range(it.line, it.start, it.line, it.end),
            '公式内容与 $ 之间有空隙，GitHub 不渲染（$ 后、$ 前都不能有空格）',
            vscode.DiagnosticSeverity.Warning
        );
        d.source = SOURCE;
        d.code = 'inner';
        out.push(d);
    }

    for (const it of scanTex(lines)) {
        const d = new vscode.Diagnostic(
            new vscode.Range(it.line, it.col, it.line, it.col + it.token.length),
            it.hint,
            vscode.DiagnosticSeverity.Warning
        );
        d.source = SOURCE;
        d.code = 'tex';
        out.push(d);
    }

    for (const it of scanBlockSpacing(lines)) {
        const d = new vscode.Diagnostic(
            new vscode.Range(it.start, 0, it.end, lines[it.end].length),
            '公式块前后缺空行，会被并入段落，GitHub 显示成原文',
            vscode.DiagnosticSeverity.Warning
        );
        d.source = SOURCE;
        d.code = 'block-gap';
        out.push(d);
    }

    for (const it of scanBlockConflicts(lines)) {
        const d = new vscode.Diagnostic(
            new vscode.Range(it.line, 0, it.line, lines[it.line].length),
            blockConflictMessage(it.kind),
            vscode.DiagnosticSeverity.Warning
        );
        d.source = SOURCE;
        d.code = 'blockmd';
        out.push(d);
    }

    if (cfg.get('checkSoftBreaks', true)) {
        for (const it of scanSoftBreaks(lines)) {
            const msg =
                it.quote > 0
                    ? 'GitHub 会把这两行折成一段（引用块里的普通换行不算换行）。要换行：行末加 <br>（推荐，间距紧）；要分段：两条之间留一行单独的 >'
                    : 'GitHub 会把这两行折成一段（普通换行不算换行）。要换行：行末加 <br>（推荐，间距紧）；要分段：中间留空行';
            const d = new vscode.Diagnostic(
                new vscode.Range(it.line, 0, it.line, lines[it.line].length),
                msg,
                vscode.DiagnosticSeverity.Warning
            );
            d.source = SOURCE;
            d.code = 'softbreak';
            out.push(d);
        }
    }

    const details = scanDetails(lines);
    for (const it of details.issues) {
        const d = new vscode.Diagnostic(
            new vscode.Range(it.start, 0, it.end, lines[it.end].length),
            '<details> 折叠块里的 $$ 块级公式不会被渲染，改成行内 $\\displaystyle ...$ 或移出折叠块',
            vscode.DiagnosticSeverity.Warning
        );
        d.source = SOURCE;
        d.code = 'details';
        out.push(d);
    }
    for (const ln of details.opened) {
        const d = new vscode.Diagnostic(
            new vscode.Range(ln, 0, ln, lines[ln].length),
            '<details> 没有闭合，它后面的内容都会被折叠进去',
            vscode.DiagnosticSeverity.Information
        );
        d.source = SOURCE;
        d.code = 'unclosed';
        out.push(d);
    }
    diagnostics.set(doc.uri, out);
    lastIssues.set(doc.uri.toString(), out);
    syncEditor(doc, out);
}

function syncEditor(doc, issues) {
    const editor = vscode.window.activeTextEditor;
    const active = editor && editor.document.uri.toString() === doc.uri.toString();
    if (active) {
        paintEditor(editor, issues);
        updateStatus(issues);
    }
}

function paintEditor(editor, issues) {
    if (!lineDecoration) return;
    const on = vscode.workspace.getConfiguration('githubMathLint').get('highlightLines', true);
    editor.setDecorations(lineDecoration, on ? issues.map((d) => d.range) : []);
}

function updateStatus(issues) {
    if (!statusItem) return;
    if (!issues || !issues.length) {
        statusItem.hide();
        statusItem.backgroundColor = undefined;
        return;
    }
    const warn = issues.filter((d) => d.severity !== vscode.DiagnosticSeverity.Information).length;
    const info = issues.length - warn;
    statusItem.text = warn ? `$(warning) 公式 ${warn}` : `$(info) 公式 ${info}`;
    statusItem.tooltip =
        `当前文件 ${issues.length} 处公式在 GitHub 上可能不渲染` +
        (info ? `（其中 ${info} 处为提示）` : '') +
        '\n点击列出问题';
    statusItem.backgroundColor = warn
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
    statusItem.show();
}

function kindLabel(code) {
    if (code === 'boundary') return '边界';
    if (code === 'emphasis') return '强调符';
    if (code === 'details') return '折叠块';
    if (code === 'unclosed') return '未闭合';
    if (code === 'numbreak') return '编号项';
    if (code === 'norm') return '范数';
    if (code === 'blockmd') return '块内标记';
    if (code === 'softbreak') return '换行';
    if (code === 'boldspace') return '加粗';
    return '问题';
}

async function showIssues() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const issues = lastIssues.get(editor.document.uri.toString()) || [];
    if (!issues.length) {
        vscode.window.showInformationMessage('当前文件没有公式问题。');
        return;
    }
    const items = issues.map((d) => {
        const lineNo = d.range.start.line;
        const text = editor.document.lineAt(lineNo).text.trim();
        return {
            label: `第 ${lineNo + 1} 行 · ${kindLabel(d.code)}`,
            description: text.length > 70 ? text.slice(0, 70) + '…' : text,
            detail: d.message,
            target: d
        };
    });
    const pick = await vscode.window.showQuickPick(items, {
        placeHolder: `${issues.length} 处问题，选择后跳转`
    });
    if (!pick) return;
    const pos = new vscode.Position(pick.target.range.start.line, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(pick.target.range, vscode.TextEditorRevealType.InCenter);
}

function scheduleRefresh(doc) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => refresh(doc), 400);
}

function applyFixes(doc, lineNo) {
    const line = doc.lineAt(lineNo).text;
    const edit = new vscode.WorkspaceEdit();
    for (const p of collectPositions(line)) {
        edit.insert(doc.uri, new vscode.Position(lineNo, p), ' ');
    }
    return edit;
}

function postMarkdown(text, token) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ text, mode: 'gfm' });
        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'vscode-github-math-lint',
            'Content-Length': Buffer.byteLength(body)
        };
        if (token) headers.Authorization = 'Bearer ' + token;
        const req = https.request(
            { hostname: 'api.github.com', path: '/markdown', method: 'POST', headers },
            (res) => {
                let data = '';
                res.setEncoding('utf8');
                res.on('data', (c) => (data += c));
                res.on('end', () => {
                    if (res.statusCode >= 400) reject(new Error(`HTTP ${res.statusCode}：${data.slice(0, 200)}`));
                    else resolve(data);
                });
            }
        );
        req.on('error', reject);
        req.setTimeout(30000, () => req.destroy(new Error('请求超时，检查网络或代理')));
        req.write(body);
        req.end();
    });
}

async function verify(doc) {
    if (!doc || doc.languageId !== 'markdown') {
        vscode.window.showWarningMessage('当前文件不是 Markdown。');
        return;
    }
    const cfg = vscode.workspace.getConfiguration('githubMathLint');
    const token = cfg.get('githubToken', '') || process.env.GITHUB_TOKEN || '';

    const items = [];
    for (let i = 0; i < doc.lineCount; i++) {
        const line = doc.lineAt(i).text;
        const issues = scanLine(line, inlineMask(line));
        if (!issues.length) continue;
        if (issues.some((it) => it.display)) continue;
        if (line.trimStart().startsWith('|')) continue;
        const body = line.replace(LIST_PREFIX, '').trim();
        if (!body) continue;
        items.push({ lineNo: i, line, issues, body });
    }
    if (!items.length) {
        vscode.window.showInformationMessage('没有找到可能失效的行内公式。');
        return;
    }

    output.show(true);
    output.appendLine(`\n== 校验 ${vscode.workspace.asRelativePath(doc.uri)}：${items.length} 条候选行 ==`);

    let html;
    try {
        html = await postMarkdown(items.map((it) => it.body).join('\n\n'), token);
    } catch (err) {
        output.appendLine(`接口不可用：${err.message}`);
        vscode.window.showErrorMessage(`GitHub API 调用失败：${err.message}`);
        return;
    }

    const paras = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
    const bad = [];
    items.forEach((it, idx) => {
        const para = paras[idx] || '';
        const rendered = new Set(
            [...para.matchAll(/<math-renderer[^>]*>\s*\$([^$]*)\$\s*<\/math-renderer>/g)].map((m) =>
                decodeEntities(m[1]).trim()
            )
        );
        it.issues.forEach((issue) => {
            const ok = rendered.has(issue.snippet.slice(1, -1));
            output.appendLine(`  ${ok ? 'OK  ' : '未渲染'}  第 ${it.lineNo + 1} 行  ${issue.snippet}`);
            if (!ok) bad.push({ lineNo: it.lineNo, issue });
        });
        if (!para) output.appendLine(`  ?? 第 ${it.lineNo + 1} 行 段落对齐失败，请人工确认`);
    });

    if (bad.length) {
        const ds = bad.map(({ lineNo, issue }) => {
            const d = new vscode.Diagnostic(
                new vscode.Range(lineNo, issue.start, lineNo, issue.end + 1),
                `GitHub 实测不会渲染这个公式：${describe(issue)}`,
                vscode.DiagnosticSeverity.Error
            );
            d.source = 'GitHub 实测';
            return d;
        });
        diagnostics.set(doc.uri, ds);
        vscode.window.showErrorMessage(`GitHub 实测：${bad.length} 处不会渲染，详见输出面板。`);
    } else {
        diagnostics.set(doc.uri, []);
        vscode.window.showInformationMessage('GitHub 实测全部通过。');
    }
}

function decodeEntities(s) {
    return s
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&');
}

function activate(context) {
    diagnostics = vscode.languages.createDiagnosticCollection('githubMathLint');
    output = vscode.window.createOutputChannel('GitHub Math Lint');

    statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusItem.command = 'githubMathLint.showIssues';
    statusItem.text = '$(warning) 公式';
    lineDecoration = vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: 'rgba(255, 176, 32, 0.10)',
        overviewRulerColor: 'rgba(230, 150, 0, 0.9)',
        overviewRulerLane: vscode.OverviewRulerLane.Right
    });

    const actionProvider = vscode.languages.registerCodeActionsProvider(
        { language: 'markdown' },
        {
            provideCodeActions(doc, range, ctx) {
                const actions = [];
                for (const diag of ctx.diagnostics) {
                    if (diag.source !== SOURCE) continue;
                    const ln = diag.range.start.line;
                    if (diag.code === 'unclosed') continue;
                    if (diag.code === 'htmlblk') {
                        const text = doc.lineAt(ln).text;
                        const prev = ln > 0 ? doc.lineAt(ln - 1).text.trim() : '';
                        const next = ln + 1 < doc.lineCount ? doc.lineAt(ln + 1).text.trim() : '';
                        const edit = new vscode.WorkspaceEdit();
                        if (next && !next.startsWith('<')) {
                            edit.insert(doc.uri, new vscode.Position(ln, text.length), '\n');
                        }
                        if (prev && !prev.startsWith('<')) {
                            edit.insert(doc.uri, new vscode.Position(ln, 0), '\n');
                        }
                        actions.push({
                            title: '补上空行',
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit,
                            isPreferred: true
                        });
                        continue;
                    }
                    if (diag.code === 'numbreak') {
                        const edit = new vscode.WorkspaceEdit();
                        edit.insert(doc.uri, new vscode.Position(ln, 0), '\n');
                        actions.push({
                            title: '在编号项前补一个空行',
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit,
                            isPreferred: true
                        });
                        continue;
                    }
                    if (diag.code === 'norm') {
                        const lines = [];
                        for (let i = 0; i < doc.lineCount; i++) lines.push(doc.lineAt(i).text);
                        const it = scanNormBars(lines).find((x) => x.start === ln);
                        if (!it) continue;
                        const edit = new vscode.WorkspaceEdit();
                        edit.replace(doc.uri, new vscode.Range(it.start, 0, it.end, lines[it.end].length), it.text);
                        actions.push({
                            title: '改成 \\lVert ... \\rVert',
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit,
                            isPreferred: true
                        });
                        continue;
                    }
                    if (diag.code === 'inner') {
                        const it = scanInnerSpace([doc.lineAt(ln).text]).find((x) => x.start === diag.range.start.character);
                        if (!it) continue;
                        const edit = new vscode.WorkspaceEdit();
                        edit.replace(doc.uri, diag.range, '$' + it.body.trim() + '$');
                        actions.push({
                            title: '去掉公式两侧的空格',
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit,
                            isPreferred: true
                        });
                        continue;
                    }
                    if (diag.code === 'tex') {
                        const it = scanTex([doc.lineAt(ln).text]).find((x) => x.col === diag.range.start.character);
                        if (!it) continue;
                        let rep = it.rep;
                        const next = doc.lineAt(ln).text.slice(diag.range.end.character, diag.range.end.character + 1);
                        if (/\s$/.test(rep) && !/[A-Za-z]/.test(next)) rep = rep.replace(/\s+$/, '');
                        const edit = new vscode.WorkspaceEdit();
                        edit.replace(doc.uri, diag.range, rep);
                        actions.push({
                            title: '改成 ' + it.rep.trim(),
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit,
                            isPreferred: true
                        });
                        continue;
                    }
                    if (diag.code === 'blockmd') {
                        const lines = [];
                        for (let i = 0; i < doc.lineCount; i++) lines.push(doc.lineAt(i).text);
                        const it = scanBlockConflicts(lines).find((x) => x.line === ln);
                        if (!it) continue;
                        if (it.kind === 'blank') {
                            const edit = new vscode.WorkspaceEdit();
                            if (ln + 1 < doc.lineCount) {
                                edit.delete(doc.uri, new vscode.Range(ln, 0, ln + 1, 0));
                            } else {
                                edit.delete(doc.uri, new vscode.Range(ln, 0, ln, lines[ln].length));
                            }
                            actions.push({
                                title: '删掉公式块里的空行',
                                kind: vscode.CodeActionKind.QuickFix,
                                diagnostics: [diag],
                                edit,
                                isPreferred: true
                            });
                            continue;
                        }
                        if (it.kind === 'setext-eq') {
                            const mark = lines[ln].trim();
                            const prev = ln > 0 ? lines[ln - 1] : '';
                            const next = ln + 1 < lines.length ? lines[ln + 1] : '';
                            if (prev.trim() && prev.trim() !== '$$') {
                                const edit = new vscode.WorkspaceEdit();
                                edit.replace(
                                    doc.uri,
                                    new vscode.Range(ln - 1, prev.length, ln, lines[ln].length),
                                    mark
                                );
                                actions.push({
                                    title: '把 = 拼到上一行末尾',
                                    kind: vscode.CodeActionKind.QuickFix,
                                    diagnostics: [diag],
                                    edit,
                                    isPreferred: true
                                });
                                continue;
                            }
                            if (next.trim() && next.trim() !== '$$') {
                                const edit = new vscode.WorkspaceEdit();
                                edit.replace(doc.uri, new vscode.Range(ln, 0, ln + 1, next.length), mark + next);
                                actions.push({
                                    title: '把 = 拼到下一行开头',
                                    kind: vscode.CodeActionKind.QuickFix,
                                    diagnostics: [diag],
                                    edit,
                                    isPreferred: true
                                });
                                continue;
                            }
                        }
                        // 其他块标记行涉及公式语义，交给用户手动改写，不提供自动修复
                        continue;
                    }
                    if (diag.code === 'block-gap') {
                        const lines = [];
                        for (let i = 0; i < doc.lineCount; i++) lines.push(doc.lineAt(i).text);
                        const it = scanBlockSpacing(lines).find((x) => x.start === ln);
                        if (!it) continue;
                        const edit = new vscode.WorkspaceEdit();
                        if (!it.before) edit.insert(doc.uri, new vscode.Position(it.start, 0), '\n');
                        if (!it.after) {
                            if (it.end + 1 < doc.lineCount) {
                                edit.insert(doc.uri, new vscode.Position(it.end + 1, 0), '\n');
                            } else {
                                edit.insert(doc.uri, new vscode.Position(it.end, lines[it.end].length), '\n');
                            }
                        }
                        actions.push({
                            title: '在公式块前后补空行',
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit,
                            isPreferred: true
                        });
                        continue;
                    }
                    if (diag.code === 'softbreak') {
                        const lines = [];
                        for (let i = 0; i < doc.lineCount; i++) lines.push(doc.lineAt(i).text);
                        const it = scanSoftBreaks(lines).find((x) => x.line === ln);
                        if (!it) continue;
                        const text = lines[ln];
                        const editBr = new vscode.WorkspaceEdit();
                        editBr.insert(doc.uri, new vscode.Position(ln, text.length), '<br>');
                        actions.push({
                            title: '行尾加 <br>（段内换行，间距紧凑）',
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit: editBr,
                            isPreferred: true
                        });
                        if (ln + 1 < doc.lineCount) {
                            const editPa = new vscode.WorkspaceEdit();
                            const sep = it.quote > 0 ? '> '.repeat(it.quote).trimEnd() : '';
                            editPa.insert(doc.uri, new vscode.Position(ln + 1, 0), sep + '\n');
                            actions.push({
                                title: it.quote > 0 ? '拆成两段（中间加一行单独的 >）' : '拆成两段（中间留空行）',
                                kind: vscode.CodeActionKind.QuickFix,
                                diagnostics: [diag],
                                edit: editPa
                            });
                        }
                        continue;
                    }
                    if (diag.code === 'boldspace') {
                        const text = doc.lineAt(ln).text;
                        const it = scanBoldSpace(text, inlineMask(text)).find(
                            (x) => x.start === diag.range.start.character
                        );
                        if (!it) continue;
                        const edit = new vscode.WorkspaceEdit();
                        edit.replace(doc.uri, new vscode.Range(ln, it.start, ln, it.end), it.fixed);
                        actions.push({
                            title: boldTitle(it),
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit,
                            isPreferred: true
                        });
                        continue;
                    }
                    if (diag.code === 'details') {
                        const lines = [];
                        for (let i = 0; i < doc.lineCount; i++) lines.push(doc.lineAt(i).text);
                        const text = detailsReplacement(lines, ln, diag.range.end.line);
                        if (!text) continue;
                        const edit = new vscode.WorkspaceEdit();
                        const endLine = diag.range.end.line;
                        edit.replace(
                            doc.uri,
                            new vscode.Range(ln, 0, endLine, doc.lineAt(endLine).text.length),
                            text
                        );
                        actions.push({
                            title: '改成行内 $\\displaystyle ...$，让它渲染出来',
                            kind: vscode.CodeActionKind.QuickFix,
                            diagnostics: [diag],
                            edit,
                            isPreferred: true
                        });
                        continue;
                    }
                    actions.push({
                        title: '补空格，让 GitHub 渲染这个公式',
                        kind: vscode.CodeActionKind.QuickFix,
                        diagnostics: [diag],
                        edit: applyFixes(doc, ln),
                        isPreferred: true
                    });
                }
                return actions;
            }
        },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    );

    context.subscriptions.push(
        diagnostics,
        output,
        actionProvider,
        vscode.commands.registerCommand('githubMathLint.fixFile', async () => {
            const doc = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
            if (!doc || doc.languageId !== 'markdown') return;
            const edit = new vscode.WorkspaceEdit();
            const used = new Set();
            const lines = [];
            for (let i = 0; i < doc.lineCount; i++) {
                const text = doc.lineAt(i).text;
                lines.push(text);
                for (const p of collectPositions(text)) {
                    const key = i + ':' + p;
                    if (used.has(key)) continue;
                    used.add(key);
                    edit.insert(doc.uri, new vscode.Position(i, p), ' ');
                }
            }
            let nGap = 0;
            for (const ln of scanBlockHtml(lines)) {
                if (ln > 0 && lines[ln - 1].trim() !== '') {
                    edit.insert(doc.uri, new vscode.Position(ln, 0), '\n');
                    nGap++;
                }
                if (ln + 1 < doc.lineCount && lines[ln + 1].trim() !== '') {
                    edit.insert(doc.uri, new vscode.Position(ln + 1, 0), '\n');
                    nGap++;
                }
            }
            for (const it of scanBlockSpacing(lines)) {
                if (!it.before) {
                    edit.insert(doc.uri, new vscode.Position(it.start, 0), '\n');
                    nGap++;
                }
                if (!it.after) {
                    if (it.end + 1 < doc.lineCount) {
                        edit.insert(doc.uri, new vscode.Position(it.end + 1, 0), '\n');
                    } else {
                        edit.insert(doc.uri, new vscode.Position(it.end, lines[it.end].length), '\n');
                    }
                    nGap++;
                }
            }
            let nNum = 0;
            for (const ln of scanNumberedBreak(lines)) {
                edit.insert(doc.uri, new vscode.Position(ln, 0), '\n');
                nNum++;
            }
            let nNorm = 0;
            for (const it of scanNormBars(lines)) {
                edit.replace(doc.uri, new vscode.Range(it.start, 0, it.end, lines[it.end].length), it.text);
                nNorm++;
            }
            let nBlockMd = 0;
            for (const it of scanBlockConflicts(lines)) {
                if (it.kind === 'blank') {
                    if (it.line + 1 < doc.lineCount) {
                        edit.delete(doc.uri, new vscode.Range(it.line, 0, it.line + 1, 0));
                    } else {
                        edit.delete(doc.uri, new vscode.Range(it.line, 0, it.line, lines[it.line].length));
                    }
                    nBlockMd++;
                    continue;
                }
                if (it.kind === 'setext-eq') {
                    const mark = lines[it.line].trim();
                    const prev = it.line > 0 ? lines[it.line - 1] : '';
                    const next = it.line + 1 < lines.length ? lines[it.line + 1] : '';
                    if (prev.trim() && prev.trim() !== '$$') {
                        edit.replace(
                            doc.uri,
                            new vscode.Range(it.line - 1, prev.length, it.line, lines[it.line].length),
                            mark
                        );
                        nBlockMd++;
                    } else if (next.trim() && next.trim() !== '$$') {
                        edit.replace(
                            doc.uri,
                            new vscode.Range(it.line, 0, it.line + 1, next.length),
                            mark + next
                        );
                        nBlockMd++;
                    }
                }
            }
            let nDetails = 0;
            for (const it of scanDetails(lines).issues) {
                const text = detailsReplacement(lines, it.start, it.end);
                if (!text) continue;
                edit.replace(doc.uri, new vscode.Range(it.start, 0, it.end, lines[it.end].length), text);
                nDetails++;
            }
            let nBr = 0;
            if (vscode.workspace.getConfiguration('githubMathLint').get('checkSoftBreaks', true)) {
                for (const it of scanSoftBreaks(lines)) {
                    edit.insert(doc.uri, new vscode.Position(it.line, lines[it.line].length), '<br>');
                    nBr++;
                }
            }
            let nBold = 0;
            const boldMasks = masksFor(lines);
            for (let i = 0; i < lines.length; i++) {
                if (boldMasks[i].skip) continue;
                for (const it of scanBoldSpace(lines[i], boldMasks[i].mask)) {
                    edit.replace(doc.uri, new vscode.Range(i, it.start, i, it.end), it.fixed);
                    nBold++;
                }
            }
            if (!used.size && !nDetails && !nGap && !nNum && !nNorm && !nBlockMd && !nBr && !nBold) {
                vscode.window.showInformationMessage('没有需要修复的地方。');
                return;
            }
            const ok = await vscode.workspace.applyEdit(edit);
            const bits = [];
            if (used.size) bits.push(`补 ${used.size} 处空格`);
            if (nDetails) bits.push(`改写 ${nDetails} 处折叠块公式`);
            if (nGap) bits.push(`补 ${nGap} 处块级空行`);
            if (nNum) bits.push(`给 ${nNum} 处编号项前补空行`);
            if (nNorm) bits.push(`改写 ${nNorm} 处范数写法`);
            if (nBlockMd) bits.push(`修正 ${nBlockMd} 处公式块内的 Markdown 冲突`);
            if (nBr) bits.push(`给 ${nBr} 处换行补 <br>`);
            if (nBold) bits.push(`修正 ${nBold} 处加粗失效`);
            vscode.window.showInformationMessage(ok ? `已${bits.join('，')}。` : '修复失败。');
        }),
        vscode.commands.registerCommand('githubMathLint.verifyWithGitHub', () => {
            const doc = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
            verify(doc);
        }),
        vscode.commands.registerCommand('githubMathLint.showIssues', showIssues),
        vscode.workspace.onDidSaveTextDocument((doc) => {
            if (doc.languageId !== 'markdown') return;
            refresh(doc);
            if (!vscode.workspace.getConfiguration('githubMathLint').get('alertOnSave', true)) return;
            const issues = lastIssues.get(doc.uri.toString()) || [];
            const warn = issues.filter((d) => d.severity !== vscode.DiagnosticSeverity.Information).length;
            const key = doc.uri.toString();
            if (!warn || savedCount.get(key) === warn) return;
            savedCount.set(key, warn);
            vscode.window
                .showWarningMessage(`本文件有 ${warn} 处公式在 GitHub 上不会渲染`, '查看', '不再提示')
                .then((pick) => {
                    if (pick === '查看') {
                        vscode.commands.executeCommand('githubMathLint.showIssues');
                    } else if (pick === '不再提示') {
                        vscode.workspace
                            .getConfiguration('githubMathLint')
                            .update('alertOnSave', false, vscode.ConfigurationTarget.Global);
                        vscode.window.showInformationMessage('已关闭保存时提醒，状态栏计数仍然保留。');
                    }
                });
        }),
        vscode.workspace.onDidOpenTextDocument((d) => refresh(d)),
        vscode.workspace.onDidChangeTextDocument((e) => scheduleRefresh(e.document)),
        vscode.workspace.onDidCloseTextDocument((d) => {
            diagnostics.delete(d.uri);
            lastIssues.delete(d.uri.toString());
            savedCount.delete(d.uri.toString());
        }),
        vscode.window.onDidChangeActiveTextEditor((e) => {
            if (!e) {
                updateStatus([]);
                return;
            }
            if (!lastIssues.has(e.document.uri.toString())) refresh(e.document);
            else syncEditor(e.document, lastIssues.get(e.document.uri.toString()));
        }),
        statusItem,
        lineDecoration
    );

    vscode.workspace.textDocuments.forEach((d) => refresh(d));
    if (vscode.window.activeTextEditor) {
        const doc = vscode.window.activeTextEditor.document;
        syncEditor(doc, lastIssues.get(doc.uri.toString()) || []);
    }
}

function deactivate() {
    if (timer) clearTimeout(timer);
}

module.exports = {
    activate,
    deactivate,
    _internal: { scanLine, findMath, inlineMask, masksFor, insertPositions, scanEmphasis, scanBoldSpace, boldTitle, boldMessage, splitCells, collectPositions, scanDetails, detailsReplacement, scanBlockSpacing, scanTex, scanInnerSpace, scanBlockHtml, scanNumberedBreak, scanNormBars, scanBlockConflicts, blockConflictKind, scanSoftBreaks, quoteSplit }
};
