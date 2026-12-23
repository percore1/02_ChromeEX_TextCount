// オフライン回帰テスト（追加の依存なし）
// 実行: node --test tests/regression.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const RULES = JSON.parse(read('text_checklist.json'));
const ruleById = id => RULES.find(r => r.id === id);
const toBuffer = bytes => Uint8Array.from(bytes).buffer;

// ====== 校閲エンジン（proofreading.js） ======
function loadEngine(getRules) {
  const window = {};
  vm.runInNewContext(read('proofreading.js'), {
    window,
    console: { warn() {} },
    chrome: { runtime: { getURL: p => p } },
    fetch: async () => ({ ok: true, json: async () => getRules() })
  });
  return window.Proofreading;
}

async function check(text, rules = RULES) {
  const engine = loadEngine(() => rules);
  return engine.checkText(text, await engine.loadRules());
}

function hitsOf(result, id) {
  const found = result.matched.find(m => m.rule.id === String(id));
  return found ? found.occurrences.map(o => o.text).join('|') : '';
}

// ====== サイドパネル（sidepanel.js） ======
function loadSidepanel(extra = {}) {
  const ctx = vm.createContext({
    window: {}, console, TextDecoder,
    document: { addEventListener() {} },
    ...extra
  });
  vm.runInContext(read('sidepanel.js'), ctx);
  return ctx;
}

// ファイル読み込みだけを動かし、表示された結果とメッセージを記録する
function loadFileTab() {
  const element = { style: {}, textContent: '', classList: { contains: () => true, add() {}, remove() {} } };
  const ctx = loadSidepanel({ document: { addEventListener() {}, getElementById: () => element } });
  const shown = [];
  ctx.displayResult = r => { if (r) shown.push(r.rawText); };
  const info = { style: {}, textContent: '', classList: { add() {}, remove() {} } };
  const open = (name, buffer) => ctx.handleFile({
    name,
    size: 1,
    arrayBuffer: async () => buffer,
    text: async () => new TextDecoder().decode(await buffer)
  }, info);
  return { shown, info, open };
}

// ====== ページ側（content.js） ======
// texts: ページ内のテキストノード。from/to: 利用者が選んだ範囲 [ノード番号, 文字位置]
function loadContent({ texts, from, to }) {
  const nodes = texts.map(nodeValue => ({ nodeValue, parentElement: { tagName: 'P' } }));
  const makeRange = () => ({
    collapsed: false,
    setStart(n, o) { this.startContainer = n; this.startOffset = o; },
    setEnd(n, o) { this.endContainer = n; this.endOffset = o; },
    cloneRange() { return Object.assign(makeRange(), this); },
    intersectsNode(n) {
      const i = nodes.indexOf(n);
      return nodes.indexOf(this.startContainer) <= i && i <= nodes.indexOf(this.endContainer);
    },
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0 })
  });
  const userRange = makeRange();
  userRange.setStart(nodes[from[0]], from[1]);
  userRange.setEnd(nodes[to[0]], to[1]);

  const state = { nodes, sent: [], timers: [], listener: null };
  state.selection = {
    rangeCount: 1,
    range: userRange,
    getRangeAt() { return this.range; },
    removeAllRanges() {},
    addRange(r) { this.range = r; }
  };
  state.ctx = vm.createContext({
    window: { location: { hostname: 'example.com' }, getSelection: () => state.selection },
    document: {
      body: {},
      addEventListener() {},
      createRange: makeRange,
      createTreeWalker: () => {
        let i = 0;
        return { nextNode: () => nodes[i++] || null };
      }
    },
    NodeFilter: { SHOW_TEXT: 4 },
    chrome: {
      runtime: {
        sendMessage: m => state.sent.push(m),
        onMessage: { addListener: fn => { state.listener = fn; } }
      }
    },
    setTimeout: fn => state.timers.push(fn),
    clearTimeout() {}
  });
  vm.runInContext(read('content.js'), state.ctx);

  // 文字数計算はDOMが要るため、選択範囲の文字だけを返す形に置き換える
  state.ctx.processSelection = () => {
    const r = state.selection.range;
    const a = nodes.indexOf(r.startContainer);
    const b = nodes.indexOf(r.endContainer);
    const rawText = nodes.slice(a, b + 1).map((n, i) => {
      const end = a + i === b ? r.endOffset : n.nodeValue.length;
      return n.nodeValue.slice(i === 0 ? r.startOffset : 0, end);
    }).join('');
    return { hasSelection: rawText !== '', rawText };
  };

  // selectionchangeが起きて150ミリ秒たった状態
  state.selectionChanged = () => {
    state.ctx.triggerSelectionCheck();
    state.timers.pop()();
  };
  state.request = message => {
    const box = { replied: false, value: undefined };
    state.listener(message, {}, v => { box.replied = true; box.value = v; });
    return box;
  };
  state.jump = (keyword, extra = {}) =>
    state.request({ action: 'highlightInPage', keyword, occurrenceIndex: 0, ...extra }).value;
  return state;
}

const onePage = () => loadContent({ texts: ['が先頭。が選択。'], from: [0, 4], to: [0, 8] });

test('TC-01: ジャンプの選択で、校閲結果を1語に上書きしない', () => {
  const s = onePage();
  s.selectionChanged();
  assert.deepEqual(s.sent.map(m => m.data.rawText), ['が選択。']);

  assert.equal(s.jump('が').ok, true);
  s.selectionChanged();
  assert.deepEqual(s.sent.map(m => m.data.rawText), ['が選択。']);

  const reply = s.request({ action: 'getSelection' });
  s.timers.forEach(fn => fn());
  assert.equal(reply.value.rawText, 'が選択。');
});

test('TC-01: ジャンプのあとに利用者が選び直したら、結果を更新する', () => {
  const s = onePage();
  s.selectionChanged();
  s.jump('が');
  const next = s.selection.range.cloneRange();
  next.setStart(s.nodes[0], 0);
  next.setEnd(s.nodes[0], 4);
  s.selection.range = next;
  s.selectionChanged();
  assert.deepEqual(s.sent.map(m => m.data.rawText), ['が選択。', 'が先頭。']);
});

test('TC-02: URL直後の日本語を数える（貼り付け・ファイル）', () => {
  const result = loadSidepanel().processPlainText('詳細はhttps://example.com/をご覧ください。');
  assert.equal(result.countedLength, 11);
  assert.equal(result.previewText, '詳細はをご覧ください。');
});

test('TC-02: URL直後の日本語も校閲し、URLの中は校閲しない', async () => {
  assert.equal(hitsOf(await check('https://example.com/をご覧ください。こんにちわ'), 192), 'こんにちわ');
  assert.equal(hitsOf(await check('https://example.com/iphone?a=1を見る'), 203), '');
});

// 選択範囲の複製をまねた、最小のDOM
function processFakeSelection(parts) {
  const items = parts.map(([tag, text]) => ({
    tag, text,
    appendChild() {},
    remove() { this.text = ''; }
  }));
  const container = {
    appendChild() {},
    querySelectorAll: selector => items.filter(i => i.text && selector.split(',').includes(i.tag)),
    get textContent() { return items.map(i => i.text).join(''); }
  };
  const s = onePage();
  vm.runInContext(read('content.js').match(/function processSelection\(\) \{[\s\S]*?\n\}\n/)[0], s.ctx);
  s.selection.range.cloneContents = () => ({});
  s.selection.toString = () => '選択あり';
  s.ctx.document.createElement = () => container;
  s.ctx.document.createTextNode = text => ({ text });
  return s.ctx.processSelection();
}

test('TC-02: URL直後の日本語を数える（ページの選択）', () => {
  assert.equal(processFakeSelection([['p', '詳細はhttps://example.com/をご覧ください。']]).countedLength, 11);
});

test('TC-04: 画面に出ないscriptやstyleの中身を数えない', () => {
  const result = processFakeSelection([['p', '本文です。'], ['script', 'var a=1;'], ['style', 'p{}']]);
  assert.equal(result.countedLength, 5);
  assert.equal(result.originalCount, 5);
  assert.equal(result.rawText, '本文です。');
});

test('TC-03: 自動タブ以外では選択の同期で上書きしない', () => {
  let auto = false;
  let listener;
  let shown = 0;
  const ctx = loadSidepanel({
    document: {
      addEventListener() {},
      getElementById: () => ({ classList: { contains: () => auto } })
    },
    chrome: {
      runtime: { onMessage: { addListener: fn => { listener = fn; } } },
      tabs: { query: (q, cb) => cb([{ id: 1 }]), onActivated: { addListener() {} } }
    }
  });
  ctx.fetchSelection = () => {};
  ctx.displayResult = () => { shown += 1; };
  ctx.initAutoSync();

  listener({ action: 'selectionChanged', data: {} }, { tab: { id: 1 } });
  assert.equal(shown, 0);
  auto = true;
  listener({ action: 'selectionChanged', data: {} }, { tab: { id: 1 } });
  assert.equal(shown, 1);
});

test('TC-03: 入力タブを移ると、そのタブの結果に戻る', () => {
  const shown = [];
  const ctx = loadSidepanel({
    document: { addEventListener() {}, getElementById: () => ({ value: '貼り付け文' }) }
  });
  ctx.displayResult = r => shown.push(r && r.rawText);
  ctx.fetchSelection = () => shown.push('選択を再取得');
  ctx.showInputResult('tab-paste');
  ctx.showInputResult('tab-file');
  ctx.showInputResult('tab-auto');
  assert.deepEqual(shown, ['貼り付け文', null, null, '選択を再取得']);
});

test('TC-05: 選択のないフレームは返事を遅らせ、あるフレームはすぐ返す', () => {
  const empty = onePage();
  empty.ctx.processSelection = () => ({ hasSelection: false });
  const late = empty.request({ action: 'getSelection' });
  assert.equal(late.replied, false);
  empty.timers.pop()();
  assert.equal(late.value.hasSelection, false);

  assert.equal(onePage().request({ action: 'getSelection' }).value.rawText, 'が選択。');
});

test('TC-06: 壊れた1件だけを外し、残りは検査する', async () => {
  const result = await check('繋ごと繋げ', [{ ...ruleById(1), severity: 5 }, ruleById(2)]);
  assert.equal(hitsOf(result, 2), '繋げ');
  assert.equal(result.skipped.length, 1);
});

test('TC-06: 読み込み失敗のあとに読み直せる', async () => {
  let calls = 0;
  const engine = loadEngine(() => {
    calls += 1;
    if (calls === 1) throw new Error('broken json');
    return RULES;
  });
  assert.equal((await engine.loadRules()).length, 0);
  assert.ok(engine.getLoadError());
  assert.ok((await engine.loadRules()).length > 0);
  assert.equal(engine.getLoadError(), null);
});

test('TC-07: 語句の空登録と不正な正規表現を知らせる', async () => {
  const emptyRule = { ...ruleById(198), keyword: '' };
  const badRegex = { ...ruleById(204), pattern: '[' };
  const result = await check('本文', [emptyRule, badRegex]);
  assert.equal((result.skipped || []).map(s => s.id).join(','), '198,204');
  assert.match(loadEngine(() => RULES).describeSkipped(result.skipped), /^検査していないルールが2件あります/);
});

test('TC-07: 同梱ルールで検査できないのは、語句が未登録の198だけ', async () => {
  const result = await check('本日は晴天です。');
  assert.equal((result.skipped || []).map(s => s.id).join(','), '198');
});

test('TC-08: Shift_JISのファイルを文字化けさせない', async () => {
  const tab = loadFileTab();
  await tab.open('sjis.txt', toBuffer([0x93, 0xfa, 0x96, 0x7b]));
  assert.deepEqual(tab.shown, ['日本']);
});

test('TC-08: 不明な文字コードは数えず、エラーにする', async () => {
  const tab = loadFileTab();
  await tab.open('broken.txt', toBuffer([0x81, 0x20]));
  assert.deepEqual(tab.shown, []);
  assert.match(tab.info.textContent, /文字コードを判定できません/);
});

test('TC-08: 1文字だけ壊れたUTF-8は、そのまま読んで知らせる', async () => {
  const tab = loadFileTab();
  await tab.open('utf8.txt', toBuffer([...Buffer.from('あいうえお'), 0xff]));
  assert.deepEqual(tab.shown, ['あいうえお\uFFFD']);
  assert.match(tab.info.textContent, /一部の文字を読めませんでした/);
});

test('TC-09: ます調の文を体言止めにしない', async () => {
  assert.equal(hitsOf(await check('売ります。'), 211), '');
  assert.equal(hitsOf(await check('本日のテーマは売上改善。'), 211), '本日のテーマは売上改善');
});

test('TC-10: 正しい商標は指摘せず、誤表記は1回だけ数える', async () => {
  assert.equal(hitsOf(await check('iPhoneとLINEとInstagram'), 203), '');
  assert.equal(hitsOf(await check('iphone'), 203), 'iphone');
});

test('TC-11: Eメール単独を表記揺れにしない', async () => {
  assert.equal(hitsOf(await check('Eメール'), 218), '');
  assert.equal(hitsOf(await check('Eメールとメール'), 218), 'Eメール|メール');
});

test('TC-12: カテゴリ名を変えても、条件はデータに従う', async () => {
  const rule = pattern => ({ ...ruleById(214), category: '別名', pattern });
  const count = async (text, pattern) => (await check(text, [rule(pattern)])).detectionCount;
  assert.equal(await count('あ'.repeat(12) + '。', 'sentence_length>=10 OR modifier_chain>=3'), 1);
  assert.equal(await count('あ'.repeat(5) + '。', 'sentence_length>=10 OR modifier_chain>=3'), 0);
  assert.equal(await count('あ'.repeat(5) + '。', 'sentence_length<=10'), 1);
});

test('TC-13: 全画面ボタンを連打しても、別々の鍵で渡す', async () => {
  let click;
  let n = 0;
  const saved = {};
  const urls = [];
  const ctx = loadSidepanel({
    document: {
      addEventListener() {},
      getElementById: () => ({ addEventListener: (type, fn) => { click = fn; } })
    },
    crypto: { randomUUID: () => String(++n) },
    chrome: {
      storage: { session: { set: async o => { Object.assign(saved, o); } } },
      runtime: { getURL: p => p },
      tabs: { create: ({ url }) => urls.push(url) }
    }
  });
  vm.runInContext("lastResult = { rawText: '本文' }", ctx);
  ctx.initOpenFullscreen();
  await Promise.all([click(), click()]);
  assert.deepEqual(urls, ['review.html#reviewToolText:1', 'review.html#reviewToolText:2']);
  assert.equal(Object.keys(saved).length, 2);
});

// 全画面側（review.js）の受け取り
async function openReview({ hash, saved, typed = '' }) {
  const input = { value: typed, placeholder: '' };
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const ctx = vm.createContext({
    window: {},
    console: { warn() {} },
    location: { hash, pathname: '/review.html' },
    history: { replaceState() {} },
    document: { addEventListener() {} },
    chrome: {
      storage: {
        session: { get: async key => ({ [key]: saved[key] }), remove: async () => {} },
        local: { get: async () => ({}), remove() {} }
      }
    }
  });
  vm.runInContext(read('review.js'), ctx);
  ctx.testInput = input;
  vm.runInContext('inputArea = testInput', ctx);
  ctx.runProofreading = finish;
  ctx.loadPendingText();
  await done;
  return input;
}

test('TC-13: 全画面側は自分の鍵の文章だけを受け取る', async () => {
  const saved = { 'reviewToolText:1': '1回目', 'reviewToolText:2': '2回目' };
  assert.equal((await openReview({ hash: '#reviewToolText:2', saved })).value, '2回目');
  assert.equal((await openReview({ hash: '#reviewToolText:2', saved, typed: '入力中' })).value, '入力中');
});

test('TC-13: 引き継ぎに失敗したら、画面で知らせる', async () => {
  const input = await openReview({ hash: '#reviewToolText:9', saved: {} });
  assert.equal(input.value, '');
  assert.match(input.placeholder, /引き継げませんでした/);
});

test('TC-14: ページ内ジャンプは、選択範囲の中を探す', () => {
  const s = onePage();
  s.selectionChanged();
  assert.equal(s.jump('が').ok, true);
  assert.equal(s.selection.range.startOffset, 4);
});

test('TC-14: 複数の要素にまたがる文も、選択範囲の中を探す', () => {
  const s = loadContent({ texts: ['が選', '択。', 'が選', '択。'], from: [2, 0], to: [3, 2] });
  s.selectionChanged();
  assert.equal(s.jump('が選択。', { allowCrossNode: true }).ok, true);
  assert.equal(s.nodes.indexOf(s.selection.range.startContainer), 2);
  assert.equal(s.nodes.indexOf(s.selection.range.endContainer), 3);
});

test('TC-14: 選択範囲がつぶれたら、従来どおりページ全体を探す', () => {
  const s = onePage();
  s.selectionChanged();
  vm.runInContext('lastUserRange.collapsed = true', s.ctx);
  assert.equal(s.jump('が').ok, true);
  assert.equal(s.selection.range.startOffset, 0);
});

test('TC-18: 遅れて読み終えた古いファイルで上書きしない', async () => {
  const tab = loadFileTab();
  let releaseOld;
  const slow = new Promise(resolve => { releaseOld = () => resolve(toBuffer(Buffer.from('古い'))); });
  const oldRead = tab.open('old.txt', slow);
  await tab.open('new.txt', toBuffer(Buffer.from('新しい')));
  releaseOld();
  await oldRead;
  assert.deepEqual(tab.shown, ['新しい']);
});

test('TC-22: storage.sessionとサイドパネルが使える版を最低版にする', () => {
  assert.equal(JSON.parse(read('manifest.json')).minimum_chrome_version, '116');
});

test('ルールデータ: 直した2件は、JSON・CSV・MDで一致する', () => {
  const values = [ruleById(203).keyword, ruleById(211).pattern];
  ['text_checklist.csv', 'text_checklist.md'].forEach(name => {
    values.forEach(value => assert.ok(read(name).includes(value), name + ': ' + value));
  });
});
