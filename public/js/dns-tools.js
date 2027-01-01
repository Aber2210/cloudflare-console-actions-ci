// dns-tools.js — DNS 记录的 BIND / CSV 解析与导出
// 同时兼容浏览器（挂到 window.DNSTools）与 Node（module.exports），便于单元测试
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DNSTools = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TYPES = new Set(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA', 'HTTPS', 'SVCB', 'PTR', 'ALIAS']);
  const PROXYABLE = new Set(['A', 'AAAA', 'CNAME']);

  function normalizeName(name, zone) {
    const raw = String(name || '').trim();
    const z = String(zone || '').trim().toLowerCase();
    if (!raw || raw === '@') return z;
    let n = raw.toLowerCase();
    if (n.endsWith('.')) n = n.slice(0, -1);
    if (n === z) return z;
    if (n.endsWith('.' + z)) return n;
    return `${n}.${z}`;
  }

  function record(type, name, content, extra = {}) {
    const t = String(type).toUpperCase();
    // content 的外层空白由调用方在剥离公式保护前缀前裁剪；这里不再二次 trim，
    // 以免受保护的前导 \t 等字符在往返中被吃掉。
    const rec = { type: t, name, content: String(content) };
    rec.ttl = extra.ttl ? Number(extra.ttl) : 1;
    if (!rec.ttl || rec.ttl < 1) rec.ttl = 1;
    if (extra.priority !== undefined && extra.priority !== null && extra.priority !== '') {
      const p = Number(extra.priority);
      if (!Number.isNaN(p)) rec.priority = p;
    }
    if (PROXYABLE.has(t) && extra.proxied) rec.proxied = true;
    return rec;
  }

  // ---------------- CSV ----------------
  // 表头支持：type,name,content,ttl,proxied,priority（顺序任意，大小写不敏感）
  function looksLikeCsv(text) {
    const first = text.trim().split(/\r?\n/)[0] || '';
    return /,/.test(first) && /type/i.test(first);
  }

  // 撤销 csvCell 的公式注入保护前缀：仅当首字符为 ' 且紧跟公式触发符时去掉这 1 个保护符
  function stripCsvFormulaGuard(s) {
    return s.length >= 2 && s[0] === "'" && /^[=+\-@\t\r]/.test(s[1]) ? s.slice(1) : s;
  }

  // RFC4180 状态机：先在完整文本上切出二维单元格矩阵（支持字段内 , 换行 CRLF 与 "" 转义），再做表头映射
  function scanCsvRows(text) {
    const rows = [];
    let cols = [], cur = '', inQuotes = false, fieldStarted = false, line = 1, rowLine = 1;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') inQuotes = false;
        else {
          if (c === '\n') line++;
          else if (c === '\r' && text[i + 1] !== '\n') line++;
          cur += c;
        }
        continue;
      }
      if (c === '"' && !fieldStarted && cur === '') {
        inQuotes = true; fieldStarted = true;
      } else if (c === ',') {
        cols.push(cur); cur = ''; fieldStarted = false;
      } else if (c === '\r' || c === '\n') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        line++;
        cols.push(cur);
        rows.push({ cols, line: rowLine });
        cols = []; cur = ''; fieldStarted = false; rowLine = line;
      } else {
        cur += c; fieldStarted = true;
      }
    }
    if (cur !== '' || cols.length) {
      cols.push(cur);
      rows.push({ cols, line: rowLine });
    }
    return rows;
  }

  function parseCsv(text, zone) {
    const records = [], errors = [];
    const rows = scanCsvRows(String(text || '').replace(/^\uFEFF/, '')).filter((r) => {
      if (!r.cols.some((c) => c.trim() !== '')) return false;
      return !(r.cols.length === 1 && r.cols[0].trim().startsWith('#'));
    });
    if (!rows.length) return { records, errors: ['内容为空'] };

    const header = rows[0].cols.map((h) => h.trim().toLowerCase());
    const idx = {
      type: header.indexOf('type'), name: header.indexOf('name'), content: header.indexOf('content'),
      ttl: header.indexOf('ttl'), proxied: header.indexOf('proxied'), priority: header.indexOf('priority'),
    };
    if (idx.type < 0 || idx.name < 0 || idx.content < 0) {
      return { records, errors: ['CSV 表头必须包含 type、name、content 三列'] };
    }

    rows.slice(1).forEach(({ cols, line }) => {
      const type = String(cols[idx.type] || '').trim().toUpperCase();
      if (!type) return;
      if (!TYPES.has(type)) { errors.push(`第 ${line} 行：未知类型 ${type}`); return; }
      const rawName = stripCsvFormulaGuard(String(cols[idx.name] || '').trim());
      // 空名称/缺列不能交给 normalizeName：它会把空串当作根域名（zone）——静默生成意外的 @ 记录
      if (!rawName.trim()) { errors.push(`第 ${line} 行：缺少名称（根域名请显式写 @）`); return; }
      // 先裁剪字段外侧空白再撤销保护前缀：被 ' 保护的前导 \t 因此不会被 trim 吞掉
      const content = stripCsvFormulaGuard(String(cols[idx.content] || '').trim());
      if (!content.trim()) { errors.push(`第 ${line} 行：内容为空`); return; }
      records.push(record(type, normalizeName(rawName, zone), content, {
        ttl: idx.ttl >= 0 ? String(cols[idx.ttl] || '').trim() : '',
        proxied: idx.proxied >= 0 ? /^(1|true|yes|是)$/i.test(String(cols[idx.proxied] || '').trim()) : false,
        priority: idx.priority >= 0 ? stripCsvFormulaGuard(String(cols[idx.priority] || '').trim()) : '',
      }));
    });
    return { records, errors };
  }

  // ---------------- BIND ----------------
  // 去行内注释：引号内的 ; 与 // 属于内容（TXT "v=spf1 ... ; ..." 很常见），不能当注释剥掉；
  // 引号外的注释沿用旧口径——注释符前需有空白（行首注释由调用方提前跳过），避免误伤无空白片段。
  function stripBindComment(line) {
    let quoted = false;
    let esc = false;
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (quoted) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') { quoted = true; continue; }
      const isComment = c === ';' || (c === '/' && line[i + 1] === '/');
      if (isComment && i > 0 && /\s/.test(line[i - 1])) return line.slice(0, i).replace(/\s+$/, '');
    }
    return line;
  }

  // 支持： name [ttl] [IN] TYPE content   /   @ 300 IN TXT "v=spf1 ..."
  function parseBind(text, zone) {
    const records = [], errors = [];
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

    lines.forEach((raw, i) => {
      let line = raw.trim();
      if (!line || line.startsWith(';') || line.startsWith('#')) return;
      line = stripBindComment(line);

      const tokens = line.match(/(?:"(?:[^"\\]|\\.)*"|\S+)/g);
      if (!tokens || tokens.length < 3) return;

      let pos = 0;
      let name = tokens[pos++];
      let ttl = '';
      if (/^\d+$/.test(tokens[pos])) ttl = tokens[pos++];
      if (/^in$/i.test(tokens[pos] || '')) pos++;
      const type = (tokens[pos++] || '').toUpperCase();
      if (!TYPES.has(type)) { errors.push(`第 ${i + 1} 行：未知类型 ${type || '(空)'}`); return; }

      let content = tokens.slice(pos).join(' ');
      // TXT 去引号并做单遍从左到右反转义：\" → "，\\ → \，其它 \x 保留原样；
      // 多段引号直接首尾相接（不在段间凭空插入空格）。
      if (type === 'TXT') {
        content = tokens.slice(pos).map((tok) => {
          const quoted = tok.length >= 2 && tok[0] === '"' && tok[tok.length - 1] === '"';
          const inner = quoted ? tok.slice(1, -1) : tok;
          let out = '';
          for (let j = 0; j < inner.length; j++) {
            if (inner[j] === '\\' && j + 1 < inner.length && (inner[j + 1] === '"' || inner[j + 1] === '\\')) {
              out += inner[j + 1]; j++;
            } else out += inner[j];
          }
          return out;
        }).join('');
      }
      if (!content.trim()) { errors.push(`第 ${i + 1} 行：内容为空`); return; }

      // MX / SRV 的首个数字是优先级，Cloudflare 要求拆成独立字段
      let priority = '';
      if (type === 'MX' || type === 'SRV') {
        const parts = content.split(/\s+/);
        if (/^\d+$/.test(parts[0] || '')) {
          priority = parts[0];
          content = parts.slice(1).join(' ');
        }
      }

      records.push(record(type, normalizeName(name, zone), content, { ttl, priority, proxied: false }));
    });
    return { records, errors };
  }

  function parseAuto(text, zone) {
    return looksLikeCsv(text) ? parseCsv(text, zone) : parseBind(text, zone);
  }

  // ---------------- 导出 ----------------
  // 与 server/store/audit.js 的 csvCell 保持一致：公式触发前缀先加 ' 保护，再处理引号/换行包裹
  function csvCell(v) {
    if (v === undefined || v === null) return '';
    let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
    return s;
  }

  function toCsv(records) {
    const head = 'type,name,content,ttl,proxied,priority';
    const rows = records.map((r) => [
      r.type, r.name, r.content, r.ttl || 1, r.proxied ? 'true' : 'false', r.priority ?? '',
    ].map(csvCell).join(','));
    return [head, ...rows].join('\n');
  }

  function toBind(records, zone) {
    return records.map((r) => {
      const rel = r.name === zone ? '@' : r.name.endsWith('.' + zone) ? r.name.slice(0, -(zone.length + 1)) : r.name;
      const ttl = r.ttl && r.ttl !== 1 ? ` ${r.ttl}` : '';
      const content = r.type === 'TXT'
        ? `"${String(r.content).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : r.content;
      const prio = r.priority !== undefined && r.priority !== null && r.priority !== '' ? `${r.priority} ` : '';
      return `${rel}${ttl} IN ${r.type} ${prio}${content}`;
    }).join('\n');
  }

  return { parseAuto, parseCsv, parseBind, toCsv, toBind, csvCell, normalizeName, PROXYABLE, TYPES };
});
