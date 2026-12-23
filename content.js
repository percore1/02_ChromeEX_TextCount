let cachedResult = null;
let cacheTimer = null;
// 利用者が最後に選んだ範囲（ページ内ジャンプで探す範囲）
let lastUserRange = null;
// ジャンプ表示のために拡張機能自身が作った選択範囲。
// 利用者が選択を動かした時点でnullに戻し、同じ場所の選び直しを無視しない
let jumpRange = null;

// 今の選択がジャンプ表示のままか。違っていれば、ジャンプの記録を捨てる
function isJumpSelection() {
  if (!jumpRange) return false;
  const sel = window.getSelection();
  const r = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
  const same = !!r
    && r.startContainer === jumpRange.startContainer
    && r.startOffset === jumpRange.startOffset
    && r.endContainer === jumpRange.endContainer
    && r.endOffset === jumpRange.endOffset;
  if (!same) jumpRange = null;
  return same;
}

// 利用者の選択だけを読む。ジャンプ表示の選択は無視する
function readUserSelection() {
  if (isJumpSelection()) return { hasSelection: false };
  const result = processSelection();
  if (result.hasSelection) {
    lastUserRange = window.getSelection().getRangeAt(0).cloneRange();
    cachedResult = result;
  }
  return result;
}

// node内で探す範囲 [開始, 終了]。利用者の選択範囲の外ならnull
// 画面の作り直しで範囲がつぶれたときは、従来どおりページ全体を探す
function searchBoundsIn(node) {
  const length = (node.nodeValue || '').length;
  if (lastUserRange.collapsed) return [0, length];
  if (!lastUserRange.intersectsNode(node)) return null;
  return [
    node === lastUserRange.startContainer ? lastUserRange.startOffset : 0,
    node === lastUserRange.endContainer ? lastUserRange.endOffset : length
  ];
}

function triggerSelectionCheck() {
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(() => {
    const result = readUserSelection();
    if (result.hasSelection) {
      chrome.runtime.sendMessage({ action: 'selectionChanged', data: result }, () => {
        void chrome.runtime.lastError;
      });
    }
  }, 150);
}

// 150ミリ秒の待ちを挟むと、途中の「別の範囲」を見落とす。選択が動いたらすぐ確かめる
document.addEventListener('selectionchange', () => {
  isJumpSelection();
  triggerSelectionCheck();
}, true);
// 利用者の操作でだけ起きる。同じ語をすばやく選び直し、selectionchangeが1回にまとまる場合に備える
document.addEventListener('selectstart', (e) => {
  if (!e.defaultPrevented) jumpRange = null;
});
document.addEventListener('mouseup', triggerSelectionCheck);
document.addEventListener('keyup', triggerSelectionCheck);

if (window.location.hostname === 'docs.google.com') {
  let lastSelText = '';
  setInterval(() => {
    const sel = window.getSelection();
    const text = sel ? sel.toString() : '';
    if (text !== lastSelText) {
      lastSelText = text;
      if (text) triggerSelectionCheck();
    }
  }, 400);
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'getSelection') {
    const live = readUserSelection();
    if (live.hasSelection) {
      sendResponse(live);
    } else {
      // 依頼は全フレームに届き、最初の返事だけが採用される。
      // 選択を持たないフレームは返事を遅らせ、持つフレームに先を譲る
      const fallback = cachedResult || live;
      setTimeout(() => sendResponse(fallback), cachedResult ? 40 : 120);
    }
    return true;
  }
  if (request.action === 'highlightInPage') {
    // 利用者が選択したことのないフレームではジャンプしない
    let ok = !!lastUserRange && highlightInPage(request.keyword, request.occurrenceIndex || 0);
    // 単一ノード内で見つからない場合、要求があればクロスノード検索にフォールバック
    if (!ok && lastUserRange && request.allowCrossNode) {
      ok = highlightCrossNodeInPage(request.keyword, request.occurrenceIndex || 0);
    }
    sendResponse({ ok });
    return true;
  }
  return true;
});

// ====== クロスノード対応のページ内ハイライト ======
// 文単位（sentence_metric / heuristic / sequence）の検出箇所を、
// 複数テキストノードに跨る場合でもページ内ジャンプできるように対応する。
function highlightCrossNodeInPage(prefix, occurrenceIndex) {
  if (!prefix || typeof prefix !== 'string' || prefix.length < 2) return false;

  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'IFRAME']);
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (skipTags.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        const style = window.getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden') {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    }
  );

  // 全テキストノードを連結した仮想テキストと位置マップを構築
  const segments = []; // {node, text, offset}
  let pageText = '';
  let node;
  while ((node = walker.nextNode())) {
    const bounds = searchBoundsIn(node);
    if (!bounds) continue;
    // 選択開始より前は同じ長さの空白にして、位置を保ったまま検索対象から外す
    const t = ' '.repeat(bounds[0]) + (node.nodeValue || '').slice(bounds[0], bounds[1]);
    segments.push({ node, text: t, offset: pageText.length });
    pageText += t;
  }
  if (segments.length === 0) return false;

  // 連続空白を1文字に圧縮した正規化版を作り、prefix も同様に圧縮して検索する
  const normalize = s => s.replace(/\s+/g, '');
  const normalizedPrefix = normalize(prefix);
  if (normalizedPrefix.length < 2) return false;

  // pageText 上の位置→正規化テキスト上の位置 のマップを作る
  const map = []; // map[i] = pageText index に対応（正規化テキスト i 文字目）
  let normalizedText = '';
  for (let i = 0; i < pageText.length; i++) {
    const ch = pageText[i];
    if (!/\s/.test(ch)) {
      normalizedText += ch;
      map.push(i);
    }
  }

  let nth = 0;
  let from = 0;
  while (from <= normalizedText.length) {
    const idx = normalizedText.indexOf(normalizedPrefix, from);
    if (idx === -1) break;
    if (nth === occurrenceIndex) {
      const pageStart = map[idx];
      const pageEnd = (map[idx + normalizedPrefix.length - 1] ?? pageStart) + 1;
      return locateAndScroll(segments, pageStart, pageEnd);
    }
    nth += 1;
    from = idx + normalizedPrefix.length;
  }
  return false;
}

function locateAndScroll(segments, pageStart, pageEnd) {
  // pageStart, pageEnd が属するテキストノードとオフセットを特定
  let startSegIdx = -1, startOffset = 0;
  let endSegIdx = -1, endOffset = 0;
  for (let i = 0; i < segments.length; i++) {
    const segEnd = segments[i].offset + segments[i].text.length;
    if (startSegIdx === -1 && pageStart < segEnd) {
      startSegIdx = i;
      startOffset = pageStart - segments[i].offset;
    }
    if (pageEnd <= segEnd) {
      endSegIdx = i;
      endOffset = pageEnd - segments[i].offset;
      break;
    }
  }
  if (startSegIdx === -1) return false;
  if (endSegIdx === -1) {
    endSegIdx = segments.length - 1;
    endOffset = segments[endSegIdx].text.length;
  }

  try {
    const range = document.createRange();
    range.setStart(segments[startSegIdx].node, startOffset);
    range.setEnd(segments[endSegIdx].node, endOffset);
    const sel = window.getSelection();
    jumpRange = range.cloneRange();
    sel.removeAllRanges();
    sel.addRange(range);
    const rect = range.getBoundingClientRect();
    if (rect && (rect.width > 0 || rect.height > 0)) {
      const targetY = window.scrollY + rect.top - (window.innerHeight / 2);
      window.scrollTo({ top: targetY, behavior: 'smooth' });
    }
    return true;
  } catch (e) {
    return false;
  }
}

// ページ本文内の keyword の N 番目（0-origin）にスクロール＆選択ハイライト
function highlightInPage(keyword, occurrenceIndex) {
  if (!keyword || typeof keyword !== 'string') return false;

  // SCRIPT/STYLE/拡張UIなどを除外しつつ TEXT_NODE を走査
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'IFRAME']);
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.includes(keyword.charAt(0))) {
          // 早期スキップ（最初の1文字も含まないノードは無視）
          // ただしマルチノード跨ぎは現状非対応の前提
        }
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (skipTags.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        // 非表示要素はスキップ
        const style = window.getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden') {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    }
  );

  let nth = 0;
  let node;
  while ((node = walker.nextNode())) {
    const bounds = searchBoundsIn(node);
    if (!bounds) continue;
    const value = (node.nodeValue || '').slice(0, bounds[1]);
    let from = bounds[0];
    while (from <= value.length) {
      const idx = value.indexOf(keyword, from);
      if (idx === -1) break;
      if (nth === occurrenceIndex) {
        try {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + keyword.length);
          const sel = window.getSelection();
          jumpRange = range.cloneRange();
          sel.removeAllRanges();
          sel.addRange(range);
          const rect = range.getBoundingClientRect();
          if (rect && (rect.width > 0 || rect.height > 0)) {
            const targetY = window.scrollY + rect.top - (window.innerHeight / 2);
            window.scrollTo({ top: targetY, behavior: 'smooth' });
          }
          return true;
        } catch (e) {
          return false;
        }
      }
      nth += 1;
      from = idx + keyword.length;
    }
  }
  return false;
}

function injectBlockNewlines(container) {
  const blockSelectors = 'p,div,h1,h2,h3,h4,h5,h6,li,blockquote,tr,address,article,section,header,footer,main,nav';
  container.querySelectorAll(blockSelectors).forEach(el => {
    el.appendChild(document.createTextNode('\n'));
  });
  container.querySelectorAll('br').forEach(el => {
    el.replaceWith(document.createTextNode('\n'));
  });
}

// リテラルな見出しタグ（半角/全角括弧）から問題を抽出
function detectTagWarnings(text) {
  const warnings = [];

  // すべての見出しタグ候補を抽出（半角・全角括弧の両方）
  const allTagsRe = /[<＜]\s*\/?\s*h([1-6])[^>＞]*[>＞]/gi;
  const allTags = [...text.matchAll(allTagsRe)];

  // 全角括弧を含むタグを警告
  allTags.forEach(m => {
    if (/[＜＞]/.test(m[0])) {
      warnings.push(`全角括弧を含む見出しタグ：${m[0]}`);
    }
  });

  // 開閉数の不一致を警告
  const openCount = {};
  const closeCount = {};
  allTags.forEach(m => {
    const isClose = /[<＜]\s*\//.test(m[0]);
    const level = m[1];
    if (isClose) closeCount[level] = (closeCount[level] || 0) + 1;
    else openCount[level] = (openCount[level] || 0) + 1;
  });
  for (let i = 1; i <= 6; i++) {
    const o = openCount[i] || 0;
    const c = closeCount[i] || 0;
    if (o > c) warnings.push(`<h${i}> の閉じタグが不足（開き${o}件 / 閉じ${c}件）`);
    else if (c > o) warnings.push(`</h${i}> の開きタグが不足（開き${o}件 / 閉じ${c}件）`);
  }

  return [...new Set(warnings)];
}

function processSelection() {
  try {
    const selection = window.getSelection();

    if (!selection || selection.rangeCount === 0 || selection.toString() === '') {
      return { hasSelection: false };
    }

    const range = selection.getRangeAt(0);
    const fragment = range.cloneContents();
    const container = document.createElement('div');
    container.appendChild(fragment);
    // cloneContentsは画面に出ないscript等の中身も複製するため、数える前に除く
    container.querySelectorAll('script,style,noscript,template').forEach(el => el.remove());

    injectBlockNewlines(container);

    const rawText = container.textContent;

    if (!rawText.trim()) {
      const fallbackText = selection.toString();
      if (!fallbackText.trim()) return { hasSelection: false };
      const originalCount = fallbackText.replace(/\s/g, '').length;
      const countedLength = fallbackText.replace(/[ \n\r　\t]/g, '').length;
      return {
        hasSelection: true,
        countedLength,
        originalCount,
        excludedCount: originalCount - countedLength,
        previewText: fallbackText.replace(/\n{3,}/g, '\n\n').trim(),
        rawText: fallbackText,
        appliedRules: [],
        warnings: []
      };
    }

    const originalCount = rawText.replace(/\s/g, '').length;
    const rawTextForProofreading = rawText;

    const appliedRules = [];

    const headings = container.querySelectorAll('h1,h2,h3,h4,h5,h6');
    if (headings.length > 0) {
      headings.forEach(el => el.remove());
      appliedRules.push('h1〜h6 見出しを除外');
    }

    const blockquotes = container.querySelectorAll('blockquote');
    if (blockquotes.length > 0) {
      blockquotes.forEach(el => el.remove());
      appliedRules.push('blockquote を除外');
    }

    let text = container.textContent;

    // 警告の検出は除外処理前に行う
    const warnings = detectTagWarnings(text);

    // リテラル見出しタグの除外（半角/全角括弧の両方、開閉のペア＋孤立タグ）
    const beforeHeadingTag = text;
    text = text.replace(/[<＜]h([1-6])[^>＞]*[>＞][\s\S]*?[<＜]\s*\/h\1[>＞]/gi, '');
    text = text.replace(/[<＜]\s*\/?\s*h[1-6][^>＞]*[>＞]/gi, '');
    if (beforeHeadingTag !== text) appliedRules.push('見出しタグ（文字列）を除外');

    const citationRegex = /^[^\n]*(引用元|参照元|出典元|参考元|引用|参照|出典|参考)\s*[：:][^\n]*/gm;
    const beforeCitation = text;
    text = text.replace(citationRegex, '');
    if (beforeCitation !== text) appliedRules.push('引用元・参照・出典等の行を除外');

    // 半角の丸括弧は、URLの中で対になっているときだけURLとみなす
    const urlRegex = /(https?:\/\/|www\.)(?:[\w\-.~:\/?#\[\]@!$&'*+,;=%]|\([\w\-.~:\/?#\[\]@!$&'*+,;=%]*\))*/g;
    const beforeUrl = text;
    text = text.replace(urlRegex, '');
    if (beforeUrl !== text) appliedRules.push('URL を除外');

    const beforeMarker = text;
    text = text.replace(/[・●○►▶※]/g, '');
    text = text.replace(/^\d+[.）)]\s*/gm, '');
    if (beforeMarker !== text) appliedRules.push('リストマーカーを除外');

    // 価格表記を除外（¥/￥ + 数値、または 数値 + 円）
    const beforePrice = text;
    text = text.replace(/[¥￥]\s*\d[\d,]*(?:\.\d+)?/g, '');
    text = text.replace(/\d[\d,]*(?:\.\d+)?\s*円/g, '');
    if (beforePrice !== text) appliedRules.push('価格表記を除外');

    text = text.replace(/\t/g, '');

    const previewText = text.replace(/\n{3,}/g, '\n\n').trim();
    const countedLength = text.replace(/[ \n\r　]/g, '').length;
    const excludedCount = originalCount - countedLength;

    return {
      hasSelection: true,
      countedLength,
      originalCount,
      excludedCount,
      previewText,
      rawText: rawTextForProofreading,
      appliedRules,
      warnings
    };
  } catch (e) {
    return { hasSelection: false };
  }
}
