/* Cloudflare Console — 视图：D1 数据库
 * 从 devtools.js 按产品职责拆出（零构建，原生 ES Module）。
 */
'use strict';
import {
  esc, fmtSize, toast, cf, accPath, confirmDanger, emptyState, loadingState, errorBox,
} from '../core.js';
import { layout, setView, epoch, bindRetry } from '../shell.js';

// G-07：有界分页拉取数据库列表（最多 maxPages 页），超出上限时显式截断提示而非静默只显示首页。
async function loadBoundedPages(baseUrl, perPage, maxPages, signal) {
  const sep = baseUrl.includes('?') ? '&' : '?';
  const urlFor = (page, effPerPage) => (page === 1
    ? baseUrl
    : `${baseUrl}${sep}page=${page}&per_page=${effPerPage || perPage}`);
  const extract = (r) => (r && Array.isArray(r.result) ? r.result : []);
  const first = await cf('GET', urlFor(1), undefined, { signal });
  const effPerPage = Number(first && first.result_info && first.result_info.per_page) || perPage;
  const items = extract(first);
  const keyOf = (it) => (it && (it.uuid || it.id || it.name)) || '';
  const seen = new Set(items.map(keyOf).filter(Boolean));
  const pushNew = (arr) => {
    for (const it of arr) {
      const k = keyOf(it);
      if (k && seen.has(k)) continue;
      if (k) seen.add(k);
      items.push(it);
    }
  };
  const info0 = (first && first.result_info) || {};
  let totalPages = Number(info0.total_pages) || 0;
  const totalCount = Number(info0.total_count);
  if (!totalPages && Number.isFinite(totalCount) && totalCount > 0) {
    totalPages = Math.ceil(totalCount / (Number(info0.per_page) || perPage));
  }
  const targetPages = totalPages > 1 ? Math.min(totalPages, maxPages) : 1;
  for (let p = 2; p <= targetPages; p++) {
    const r = await cf('GET', urlFor(p, effPerPage), undefined, { signal });
    pushNew(extract(r));
  }
  return {
    items,
    total: Number.isFinite(totalCount) && totalCount > 0 ? totalCount : items.length,
    truncated: totalPages > maxPages || (Number.isFinite(totalCount) && totalCount > items.length),
  };
}

// ==================== 视图：D1 ====================
async function viewD1(ctx) {
  layout('#/d1', loadingState());
  try {
    const acc = accPath();
    const dbRes = await loadBoundedPages(`${acc}/d1/database`, 50, 10, ctx.signal);
    const dbs = dbRes.items;
    const dbTruncatedHint = dbRes.truncated
      ? `<p class="hint">已加载前 ${dbs.length} 个数据库（共 ${dbRes.total} 个），更多数据库请到上游控制台查看</p>`
      : '';

    setView(`<div class="card">
      <div class="toolbar"><h2 style="margin:0">D1 数据库</h2><span class="dim">${dbs.length} 个</span></div>
      ${dbTruncatedHint}
      <div class="inline-form" style="margin:12px 0">
        <div><label>库名</label><input id="d1-name" placeholder="my-db" /></div>
        <div style="flex:0"><button class="btn primary" id="d1-create">创建</button></div>
      </div>
      ${dbs.length ? `<div class="table-wrap"><table>
        <thead><tr><th>名称</th><th>UUID</th><th>大小</th><th>表数</th><th class="col-actions">操作</th></tr></thead>
        <tbody>${dbs.map((d) => `<tr>
          <td class="mono">${esc(d.name)}</td>
          <td class="mono dim">${esc(d.uuid)}</td>
          <td>${fmtSize(d.file_size)}</td>
          <td>${d.num_tables ?? '-'}</td>
          <td class="col-actions">
            <button class="btn small" data-d1-q="${esc(d.uuid)}" data-d1-n="${esc(d.name)}">SQL 查询</button>
            <button class="btn small danger" data-d1-del="${esc(d.uuid)}" data-d1-n="${esc(d.name)}">删除</button>
          </td>
        </tr>`).join('')}</tbody></table></div>`
        : emptyState('暂无 D1 数据库', 'D1 是 Cloudflare 的 SQLite 兼容数据库，适合边缘应用。')}
    </div>
    <div id="d1-console"></div>`, ctx.e);

    document.getElementById('d1-create').onclick = async () => {
      const name = document.getElementById('d1-name').value.trim();
      if (!name) return toast('请输入库名', true);
      try {
        await cf('POST', `${acc}/d1/database`, { name });
        toast('数据库已创建'); viewD1({ ...ctx, e: epoch });
      } catch (e) { toast(e.message, true); }
    };

    document.querySelectorAll('[data-d1-del]').forEach((b) => b.onclick = async () => {
      const ok = await confirmDanger({
        title: '删除 D1 数据库',
        message: `将永久删除数据库 <b>${esc(b.dataset.d1N)}</b> 及全部表与数据，无法恢复。`,
        requireText: b.dataset.d1N,
      });
      if (!ok) return;
      try {
        await cf('DELETE', `${acc}/d1/database/${b.dataset.d1Del}`);
        toast('已删除'); viewD1({ ...ctx, e: epoch });
      } catch (e) { toast(e.message, true); }
    });

    document.querySelectorAll('[data-d1-q]').forEach((b) => b.onclick = () => {
      const box = document.getElementById('d1-console');
      box.innerHTML = `<div class="card">
        <h2>${esc(b.dataset.d1N)} · SQL 控制台</h2>
        <textarea id="d1-sql" placeholder="SELECT name FROM sqlite_master WHERE type='table';">SELECT name FROM sqlite_master WHERE type='table';</textarea>
        <div class="toolbar" style="margin-top:10px">
          <button class="btn primary" id="d1-run">执行</button>
          <span class="dim">支持多条语句；结果以 JSON 展示。</span>
        </div>
        <div id="d1-out" style="margin-top:12px"></div>
      </div>`;
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });

      document.getElementById('d1-run').onclick = async () => {
        const out = document.getElementById('d1-out');
        const sql = document.getElementById('d1-sql').value.trim();
        if (!sql) return toast('请输入 SQL', true);
        out.innerHTML = loadingState('执行中…');
        const btn = document.getElementById('d1-run');
        btn.disabled = true;
        try {
          const res = await cf('POST', `${acc}/d1/database/${b.dataset.d1Q}/query`, { sql });
          out.innerHTML = `<div class="json-view">${esc(JSON.stringify(res.result, null, 2))}</div>`;
        } catch (e) {
          out.innerHTML = errorBox(e);
        }
        btn.disabled = false;
      };
    });
  } catch (e) {
    if (e.name === 'AbortError') return;
    setView(errorBox(e, 'data-retry="d1"'), ctx.e);
    bindRetry('#/d1');
  }
}

export { viewD1 };
