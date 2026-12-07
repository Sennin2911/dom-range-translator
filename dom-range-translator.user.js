// ==UserScript==
// @name         DOM Range Translator
// @namespace    https://local/dom-range-translator
// @version      1.1.0
// @description  DOM（ブロック要素）単位で翻訳範囲を選び、結果をポップアップ表示する
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @connect      translate.googleapis.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // ------------------------------------------------------------
  // 設定
  // ------------------------------------------------------------
  const CFG = {
    targetLang: GM_getValue('targetLang', 'ja'),
    snapButton: GM_getValue('snapButton', true), // テキスト選択時に[訳]ボタンを出すか
    maxEncodedChunk: 5000, // 1リクエストあたりのURLエンコード後の最大長
  };

  const SKIP_SEL = 'script,style,noscript,template,textarea,svg,math,[aria-hidden="true"]';

  // ------------------------------------------------------------
  // UI ホスト（Shadow DOM でページの CSS から隔離）
  // ------------------------------------------------------------
  const host = document.createElement('div');
  host.id = 'drt-host';
  host.style.cssText =
    'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  document.documentElement.appendChild(host);

  root.innerHTML = `
<style>
  * { box-sizing: border-box; font-family: system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif; }
  .layer { position: fixed; inset: 0; pointer-events: none; }
  .box { position: fixed; border: 2px dashed #3b82f6; background: rgba(59,130,246,.08); border-radius: 3px; }
  .box.sel { border: 2px solid #f59e0b; background: rgba(245,158,11,.14); }
  .tag { position: absolute; left: -2px; top: -20px; background: #3b82f6; color: #fff; font-size: 11px;
         line-height: 1; padding: 4px 6px; border-radius: 3px; white-space: nowrap; }
  .tag.inside { top: 2px; left: 2px; }
  .box.sel .tag { background: #d97706; }

  .toolbar { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); display: none;
             align-items: center; gap: 8px; padding: 8px 12px; border-radius: 10px;
             background: #111827; color: #f9fafb; font-size: 12px; pointer-events: auto;
             box-shadow: 0 8px 24px rgba(0,0,0,.35); max-width: calc(100vw - 24px); flex-wrap: wrap; }
  .toolbar.on { display: flex; }
  .toolbar .msg { opacity: .85; }
  .toolbar .warn { color: #fbbf24; }

  button { font: inherit; font-size: 12px; cursor: pointer; border: 1px solid transparent;
           border-radius: 6px; padding: 4px 10px; }
  .toolbar button { background: #374151; color: #f9fafb; }
  .toolbar button.primary { background: #2563eb; }
  .toolbar button:disabled { opacity: .4; cursor: default; }

  .snap { position: fixed; display: none; pointer-events: auto; background: #2563eb; color: #fff;
          font-weight: 600; padding: 4px 9px; border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,.3); }
  .snap.on { display: block; }

  .popup { position: fixed; width: 460px; max-width: calc(100vw - 24px); max-height: 65vh;
           display: flex; flex-direction: column; pointer-events: auto; border-radius: 10px;
           background: #ffffff; color: #111827; border: 1px solid #e5e7eb;
           box-shadow: 0 12px 32px rgba(0,0,0,.25); font-size: 14px; }
  .popup header { display: flex; align-items: center; gap: 6px; padding: 7px 10px; cursor: move;
                  user-select: none; background: #f3f4f6; border-bottom: 1px solid #e5e7eb;
                  border-radius: 10px 10px 0 0; font-size: 12px; }
  .popup header .ttl { font-weight: 700; }
  .popup header .meta { color: #6b7280; }
  .popup header .sp { flex: 1; }
  .popup header button { background: transparent; color: inherit; border-color: #d1d5db; padding: 2px 8px; }
  .popup .body { padding: 12px 14px; overflow: auto; white-space: pre-wrap; line-height: 1.75; user-select: text; }
  .popup .body.err { color: #dc2626; }
  .popup .orig { display: none; padding: 10px 14px; overflow: auto; max-height: 30vh; white-space: pre-wrap;
                 border-top: 1px dashed #d1d5db; color: #6b7280; font-size: 12px; line-height: 1.6; user-select: text; }
  .popup.show-orig .orig { display: block; }

  @media (prefers-color-scheme: dark) {
    .popup { background: #1f2937; color: #f3f4f6; border-color: #374151; }
    .popup header { background: #111827; border-color: #374151; }
    .popup header .meta, .popup .orig { color: #9ca3af; }
    .popup header button { border-color: #4b5563; }
    .popup .orig { border-color: #4b5563; }
  }
</style>
<div class="layer"></div>
<div class="toolbar">
  <span class="msg"></span>
  <button class="primary" data-a="translate">翻訳</button>
  <button data-a="clear">クリア</button>
  <button data-a="exit">終了 (Esc)</button>
</div>
<button class="snap" title="選択範囲をブロック単位に広げて翻訳">訳</button>
`;

  const layer = root.querySelector('.layer');
  const toolbar = root.querySelector('.toolbar');
  const toolbarMsg = toolbar.querySelector('.msg');
  const btnTranslate = toolbar.querySelector('[data-a="translate"]');
  const snapBtn = root.querySelector('.snap');

  // ページ全体のカーソルを選択モード中だけ十字に
  const pageStyle = document.createElement('style');
  pageStyle.textContent = 'html.drt-picking, html.drt-picking * { cursor: crosshair !important; }';
  document.documentElement.appendChild(pageStyle);

  // ------------------------------------------------------------
  // DOM ユーティリティ
  // ------------------------------------------------------------
  const isOurs = (e) => e.composedPath().includes(host);

  function isBlock(el) {
    const d = getComputedStyle(el).display;
    return !(d.startsWith('inline') || d === 'contents' || d === 'none');
  }

  /** インライン要素なら、最も近いブロック要素まで遡る */
  function snapToBlock(el) {
    while (el && el.parentElement && el !== document.body && !isBlock(el)) el = el.parentElement;
    return el;
  }

  function toElement(node) {
    return node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
  }

  const docOrder = (a, b) =>
    a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;

  function isVisible(el, cache) {
    if (cache.has(el)) return cache.get(el);
    const v = el.checkVisibility
      ? el.checkVisibility({ visibilityProperty: true, opacityProperty: false })
      : !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    cache.set(el, v);
    return v;
  }

  /**
   * rootNode 配下のテキストをブロック要素ごとの段落にまとめて取り出す。
   * range を渡すと、その範囲と交差するテキストノードだけを対象にする。
   */
  function collectText(rootNode, range) {
    const visCache = new Map();
    const groups = [];
    let curBlock = null;
    let buf = '';

    const flush = () => {
      if (!buf) return;
      const pre = curBlock && curBlock.closest && curBlock.closest('pre');
      const t = pre ? buf.replace(/^\n+|\s+$/g, '') : buf.replace(/\s+/g, ' ').trim();
      if (t) groups.push(t);
      buf = '';
    };

    const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p || p.closest(SKIP_SEL)) return NodeFilter.FILTER_REJECT;
        if (range && !range.intersectsNode(n)) return NodeFilter.FILTER_REJECT;
        if (!isVisible(p, visCache)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const block = snapToBlock(n.parentElement);
      if (block !== curBlock) {
        flush();
        curBlock = block;
      }
      buf += n.nodeValue;
    }
    flush();
    return groups.join('\n\n');
  }

  /** トリプルクリック等で「次の段落の先頭(offset 0)」まで選択された場合に終端を手前に戻す */
  function trimEndAtZero(range) {
    if (range.collapsed || range.endOffset !== 0) return range;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    walker.currentNode = range.endContainer;
    for (let n = walker.previousNode(); n; n = walker.previousNode()) {
      if (!range.intersectsNode(n)) break;
      if (n.nodeValue.trim()) {
        const r = range.cloneRange();
        r.setEnd(n, n.nodeValue.length);
        return r;
      }
    }
    return range;
  }

  /** 文字単位の選択範囲を、両端を含むブロック要素の境界まで広げる */
  function expandRangeToBlocks(range) {
    range = trimEndAtZero(range);
    const sBlock = snapToBlock(toElement(range.startContainer));
    const eBlock = snapToBlock(toElement(range.endContainer));
    const r = document.createRange();
    r.setStart(sBlock, 0);
    r.setEnd(eBlock, eBlock.childNodes.length);
    return r;
  }

  // ------------------------------------------------------------
  // 翻訳 (Google 翻訳の公開エンドポイント / APIキー不要)
  // ------------------------------------------------------------
  const enc = (s) => encodeURIComponent(s).length;

  function splitLong(p, max) {
    const sentences = p.match(/[^.!?。！？]+[.!?。！？]*\s*/g) || [p];
    const out = [];
    let cur = '';
    for (const s of sentences) {
      if (enc(cur + s) <= max) {
        cur += s;
        continue;
      }
      if (cur) out.push(cur);
      cur = s;
      while (enc(cur) > max) {
        const n = Math.max(1, Math.floor((cur.length * max) / enc(cur)));
        out.push(cur.slice(0, n));
        cur = cur.slice(n);
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  /** 段落 → 文 → 文字 の順で、意味の切れ目を優先してチャンク分割 */
  function splitChunks(text, max = CFG.maxEncodedChunk) {
    const chunks = [];
    let cur = '';
    for (const para of text.split(/\n{2,}/)) {
      const pieces = enc(para) <= max ? [para] : splitLong(para, max);
      for (const piece of pieces) {
        const cand = cur ? cur + '\n\n' + piece : piece;
        if (enc(cand) <= max) cur = cand;
        else {
          if (cur) chunks.push(cur);
          cur = piece;
        }
      }
    }
    if (cur) chunks.push(cur);
    return chunks;
  }

  function gmGet(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 20000,
        onload: (r) =>
          r.status >= 200 && r.status < 300
            ? resolve(r.responseText)
            : reject(new Error(`HTTP ${r.status}`)),
        onerror: () => reject(new Error('ネットワークエラー')),
        ontimeout: () => reject(new Error('タイムアウト')),
      });
    });
  }

  async function translateChunk(text, tl) {
    const url =
      'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto' +
      `&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;
    const data = JSON.parse(await gmGet(url));
    return {
      text: (data[0] || []).map((s) => (s && s[0]) || '').join(''),
      src: data[2] || '?',
    };
  }

  async function translate(text, tl, onProgress) {
    const chunks = splitChunks(text);
    const results = [];
    let src = '?';
    for (let i = 0; i < chunks.length; i++) {
      onProgress && onProgress(i, chunks.length);
      const r = await translateChunk(chunks[i], tl);
      results.push(r.text);
      if (i === 0) src = r.src;
    }
    return { text: results.join('\n\n'), src };
  }

  // ------------------------------------------------------------
  // ポップアップ
  // ------------------------------------------------------------
  function placePopup(el, anchor) {
    const m = 12;
    const W = el.offsetWidth;
    const H = el.offsetHeight;
    const vw = innerWidth;
    const vh = innerHeight;
    let top = anchor.bottom + 8;
    let left = anchor.left;
    if (top + H > vh - m) top = anchor.top - H - 8; // 下に入らなければ上
    if (top < m) {
      // 上下どちらにも入らない（範囲が大きい）→ 画面右上
      top = m;
      left = vw - W - m;
    }
    left = Math.min(Math.max(m, left), vw - W - m);
    top = Math.min(Math.max(m, top), vh - H - m);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }

  function makeDraggable(el, handle) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      const sx = e.clientX - el.offsetLeft;
      const sy = e.clientY - el.offsetTop;
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => {
        el.style.left = `${ev.clientX - sx}px`;
        el.style.top = `${ev.clientY - sy}px`;
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });
  }

  let currentPopup = null; // ポップアップは常に1つだけ

  function closePopup() {
    if (currentPopup) currentPopup.remove();
    currentPopup = null;
  }

  async function showTranslation(text, anchorRect) {
    closePopup(); // 新しい範囲を翻訳したら前のポップアップは閉じる
    const el = document.createElement('div');
    el.className = 'popup';
    el.innerHTML = `
      <header>
        <span class="ttl">翻訳</span><span class="meta"></span><span class="sp"></span>
        <button data-a="orig">原文</button>
        <button data-a="copy">コピー</button>
        <button data-a="close" title="閉じる">×</button>
      </header>
      <div class="body">翻訳中…</div>
      <div class="orig"></div>`;
    const body = el.querySelector('.body');
    const meta = el.querySelector('.meta');
    el.querySelector('.orig').textContent = text;
    root.appendChild(el);
    currentPopup = el;
    placePopup(el, anchorRect);
    makeDraggable(el, el.querySelector('header'));

    const close = () => {
      el.remove();
      if (currentPopup === el) currentPopup = null;
    };
    el.querySelector('header').addEventListener('click', (e) => {
      const a = e.target.closest('button')?.dataset.a;
      if (a === 'close') close();
      if (a === 'orig') el.classList.toggle('show-orig');
      if (a === 'copy') {
        GM_setClipboard(body.textContent, 'text');
        e.target.textContent = 'コピー済';
        setTimeout(() => (e.target.textContent = 'コピー'), 1200);
      }
    });

    meta.textContent = `${text.length}文字`;
    try {
      const r = await translate(text, CFG.targetLang, (i, n) => {
        if (n > 1) body.textContent = `翻訳中… (${i + 1}/${n})`;
      });
      if (currentPopup !== el) return; // 翻訳中に別の範囲が選ばれた
      body.textContent = r.text;
      meta.textContent = `${r.src} → ${CFG.targetLang}・${text.length}文字`;
    } catch (err) {
      if (currentPopup !== el) return;
      body.classList.add('err');
      body.textContent = `翻訳に失敗しました: ${err.message}`;
    }
    placePopup(el, el.getBoundingClientRect()); // 高さが変わったので画面内に収め直す
  }

  // ------------------------------------------------------------
  // DOM 選択モード
  // ------------------------------------------------------------
  let picking = false;
  let hoverBase = null; // カーソル直下のブロック
  let hoverEl = null; // ↑↓で調整した現在の候補
  let levelStack = []; // ↓で戻るための履歴
  let selected = [];
  let notice = '';
  let rafId = 0;

  const scheduleRender = () => {
    if (!rafId) rafId = requestAnimationFrame(render);
  };

  function describe(el) {
    const len = el.textContent.replace(/\s+/g, ' ').trim().length;
    const id = el.id ? `#${el.id}` : '';
    return `<${el.tagName.toLowerCase()}${id}> ${len}文字`;
  }

  function drawBox(el, cls, label) {
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight || !r.width) return;
    const b = document.createElement('div');
    b.className = `box ${cls}`;
    Object.assign(b.style, {
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    });
    const t = document.createElement('div');
    t.className = 'tag' + (r.top < 22 ? ' inside' : '');
    t.textContent = label;
    b.appendChild(t);
    layer.appendChild(b);
  }

  function render() {
    rafId = 0;
    layer.textContent = '';
    if (!picking) return;
    selected.forEach((el, i) => drawBox(el, 'sel', `#${i + 1} ${describe(el)}`));
    if (hoverEl && !selected.includes(hoverEl)) drawBox(hoverEl, '', describe(hoverEl));
  }

  function updateToolbar() {
    const n = selected.length;
    toolbarMsg.innerHTML = '';
    toolbarMsg.append(
      'クリックで選択/解除（複数可）・↑ 親要素 / ↓ 子要素・Enter 翻訳',
    );
    if (notice) {
      const w = document.createElement('span');
      w.className = 'warn';
      w.textContent = `  ${notice}`;
      toolbarMsg.append(w);
    }
    btnTranslate.textContent = n ? `翻訳 (${n})` : '翻訳';
    btnTranslate.disabled = !n && !hoverEl;
  }

  function setNotice(msg) {
    notice = msg;
    updateToolbar();
    clearTimeout(setNotice.t);
    setNotice.t = setTimeout(() => {
      notice = '';
      updateToolbar();
    }, 2500);
  }

  function enterPick() {
    if (picking) return;
    picking = true;
    selected = [];
    hoverBase = hoverEl = null;
    levelStack = [];
    hideSnap();
    document.documentElement.classList.add('drt-picking');
    toolbar.classList.add('on');
    updateToolbar();
    scheduleRender();
  }

  function exitPick() {
    picking = false;
    selected = [];
    hoverBase = hoverEl = null;
    document.documentElement.classList.remove('drt-picking');
    toolbar.classList.remove('on');
    scheduleRender();
  }

  function toggleSelect(el) {
    const i = selected.indexOf(el);
    if (i >= 0) {
      selected.splice(i, 1);
    } else if (selected.some((s) => s.contains(el))) {
      setNotice('既に選択済みの要素に含まれています');
      return;
    } else {
      const before = selected.length;
      selected = selected.filter((s) => !el.contains(s));
      if (selected.length < before) setNotice('内側の選択をまとめました');
      selected.push(el);
    }
    updateToolbar();
    scheduleRender();
  }

  function translatePicked() {
    const targets = (selected.length ? [...selected] : hoverEl ? [hoverEl] : []).sort(docOrder);
    if (!targets.length) return;
    const text = targets.map((el) => collectText(el)).filter(Boolean).join('\n\n');
    const rect = targets[targets.length - 1].getBoundingClientRect();
    exitPick();
    if (!text) return;
    showTranslation(text, rect);
  }

  toolbar.addEventListener('click', (e) => {
    const a = e.target.closest('button')?.dataset.a;
    if (a === 'translate') translatePicked();
    if (a === 'clear') {
      selected = [];
      updateToolbar();
      scheduleRender();
    }
    if (a === 'exit') exitPick();
  });

  // マウス移動：カーソル直下のブロック要素を候補に
  window.addEventListener(
    'mousemove',
    (e) => {
      if (!picking || isOurs(e)) return;
      const t = toElement(e.composedPath()[0]);
      if (!t) return;
      const base = snapToBlock(t);
      if (base !== hoverBase) {
        hoverBase = hoverEl = base;
        levelStack = [];
        updateToolbar();
        scheduleRender();
      }
    },
    true,
  );

  // 選択モード中はページ側のクリック動作（リンク遷移など）を止める
  const swallow = (e) => {
    if (!picking || isOurs(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  };
  for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'auxclick', 'contextmenu']) {
    window.addEventListener(type, swallow, true);
  }
  window.addEventListener(
    'click',
    (e) => {
      if (!picking || isOurs(e)) return;
      swallow(e);
      if (hoverEl) toggleSelect(hoverEl);
    },
    true,
  );

  window.addEventListener('scroll', scheduleRender, { capture: true, passive: true });
  window.addEventListener('resize', scheduleRender, { passive: true });

  // ------------------------------------------------------------
  // キーボード
  // ------------------------------------------------------------
  window.addEventListener(
    'keydown',
    (e) => {
      // Alt(Option)+T で選択モード切替
      if (e.code === 'KeyT' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        picking ? exitPick() : enterPick();
        return;
      }

      if (!picking) {
        if (e.key === 'Escape' && currentPopup) closePopup();
        return;
      }

      const handled = () => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      };
      switch (e.key) {
        case 'Escape':
          handled();
          exitPick();
          break;
        case 'Enter':
          handled();
          translatePicked();
          break;
        case 'ArrowUp': {
          handled();
          if (!hoverEl) break;
          let p = hoverEl.parentElement;
          while (p && p !== document.documentElement && !isBlock(p)) p = p.parentElement;
          if (p && p !== document.documentElement) {
            levelStack.push(hoverEl);
            hoverEl = p;
            scheduleRender();
          }
          break;
        }
        case 'ArrowDown':
          handled();
          if (levelStack.length) {
            hoverEl = levelStack.pop();
            scheduleRender();
          }
          break;
      }
    },
    true,
  );

  // ------------------------------------------------------------
  // 通常のテキスト選択 →［訳］ボタン → ブロック単位に拡張して翻訳
  // ------------------------------------------------------------
  let snapRange = null;

  function hideSnap() {
    snapBtn.classList.remove('on');
    snapRange = null;
  }

  document.addEventListener('mouseup', (e) => {
    if (picking || !CFG.snapButton || isOurs(e)) return;
    setTimeout(() => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.toString().trim()) return hideSnap();
      const range = sel.getRangeAt(0);
      if (toElement(range.commonAncestorContainer)?.closest('input,textarea,[contenteditable=""],[contenteditable="true"]')) {
        return hideSnap();
      }
      snapRange = range.cloneRange();
      const rects = range.getClientRects();
      const r = rects[rects.length - 1] || range.getBoundingClientRect();
      snapBtn.style.left = `${Math.min(r.right + 4, innerWidth - 40)}px`;
      snapBtn.style.top = `${Math.min(r.bottom + 4, innerHeight - 32)}px`;
      snapBtn.classList.add('on');
    }, 0);
  });

  document.addEventListener('mousedown', (e) => {
    if (!isOurs(e)) hideSnap();
  });
  window.addEventListener('scroll', hideSnap, { capture: true, passive: true });

  // mousedown で選択が消えないようにする
  snapBtn.addEventListener('mousedown', (e) => e.preventDefault());
  snapBtn.addEventListener('click', () => {
    if (!snapRange) return;
    const expanded = expandRangeToBlocks(snapRange);
    hideSnap();
    // 実際に翻訳する範囲を選択状態で見せる
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(expanded);
    const text = collectText(expanded.commonAncestorContainer, expanded);
    if (text) showTranslation(text, expanded.getBoundingClientRect());
  });

  // ------------------------------------------------------------
  // Tampermonkey メニュー
  // ------------------------------------------------------------
  GM_registerMenuCommand('DOM選択モードで翻訳 (Alt+T)', enterPick);
  GM_registerMenuCommand(`翻訳先の言語を変更（現在: ${CFG.targetLang}）`, () => {
    const v = prompt('翻訳先の言語コード（例: ja, en, zh-CN, ko）', CFG.targetLang);
    if (v && v.trim()) {
      CFG.targetLang = v.trim();
      GM_setValue('targetLang', CFG.targetLang);
    }
  });
  GM_registerMenuCommand(`テキスト選択時の［訳］ボタン: ${CFG.snapButton ? 'ON' : 'OFF'} → 切替`, () => {
    CFG.snapButton = !CFG.snapButton;
    GM_setValue('snapButton', CFG.snapButton);
    if (!CFG.snapButton) hideSnap();
    alert(`［訳］ボタンを ${CFG.snapButton ? 'ON' : 'OFF'} にしました（メニュー表示は再読み込みで更新）`);
  });
})();
