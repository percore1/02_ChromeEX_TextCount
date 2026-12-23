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

function makeElement() {
  const classes = new Set();
  let text = '';
  return {
    style: {}, value: '', children: [], handlers: {},
    classList: {
      contains: c => classes.has(c),
      add: c => classes.add(c),
      remove: c => classes.delete(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c))
    },
    get textContent() { return text; },
    set textContent(v) { text = v; this.children = []; }, // 本物のDOMと同じく、子要素も消える
    set innerHTML(v) { this.children = []; },
    appendChild(child) { this.children.push(child); },
    addEventListener(type, fn) { this.handlers[type] = fn; }
  };
}

// 入力タブ・表示・全画面への引き継ぎを、実物のコードのまま動かす
function loadPanel() {
  const elements = new Map();
  const byId = id => {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id);
  };
  const saved = {};
  const urls = [];
  let n = 0;
  const ctx = loadSidepanel({
    document: { addEventListener() {}, getElementById: byId, createElement: makeElement },
    crypto: { randomUUID: () => String(++n) },
    mammoth: { convertToHtml: async () => ({ value: 'Wordの本文' }) },
    chrome: {
      storage: { session: { set: async o => { Object.assign(saved, o); } } },
      runtime: { getURL: p => p },
      tabs: { create: ({ url }) => urls.push(url) }
    }
  });
  ctx.processHtml = html => ctx.processPlainText(html); // DOMが要るため置き換える
  ctx.fetchSelection = () => ctx.displayResult({ ...ctx.processPlainText('ページの選択') });
  ctx.initOpenFullscreen();
  ctx.initFileTab();

  const shown = [];
  const display = ctx.displayResult;
  ctx.displayResult = r => {
    if (r) shown.push(r.rawText);
    display(r);
  };
  const info = byId('file-info');
  const panel = {
    shown, info, urls, byId,
    open: (name, buffer) => ctx.handleFile({
      name,
      size: 1,
      arrayBuffer: async () => buffer,
      text: async () => new TextDecoder().decode(await buffer)
    }, info),
    tab(id) {
      ['tab-auto', 'tab-paste', 'tab-file'].forEach(t => byId(t).classList.remove('active'));
      byId(id).classList.add('active');
      ctx.showInputResult(id);
    },
    // 全画面ボタンを押し、渡された本文を返す。何も渡さなければnull
    async fullscreen() {
      await byId('open-fullscreen-btn').handlers.click();
      const key = urls.at(-1).split('#')[1];
      return key ? saved[key] : null;
    },
    current: () => vm.runInContext('lastResult && lastResult.rawText', ctx),
    choices: () => info.children.map(b => b.textContent),
    choose: label => info.children.find(b => b.textContent.startsWith(label)).handlers.click(),
    // 文字コードの選択欄。出ていなければnull
    encoding: () => (byId('file-encoding').style.display === 'flex' ? byId('file-encoding-select').value : null),
    setEncoding(value) {
      const select = byId('file-encoding-select');
      assert.ok(read('sidepanel.html').includes(`<option value="${value}">`));
      select.value = value;
      select.handlers.change({ target: select });
    }
  };
  panel.tab('tab-file');
  return panel;
}

// 好きなタイミングで読み終わるファイル
function slowFile(text) {
  let release;
  const buffer = new Promise(resolve => { release = () => resolve(toBuffer(Buffer.from(text))); });
  return { buffer, release };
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
  const handlers = {};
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
      addEventListener: (type, fn) => { handlers[type] = fn; },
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

  state.fire = (type, event = {}) => { if (handlers[type]) handlers[type](event); };
  // 最後のイベントから150ミリ秒たった状態
  state.settle = () => state.timers.pop()();
  state.selectionChanged = () => {
    state.fire('selectionchange');
    state.settle();
  };
  // 利用者がnode番目のテキストのstart〜endを選ぶ
  state.select = (node, start, end) => {
    const r = makeRange();
    r.setStart(nodes[node], start);
    r.setEnd(nodes[node], end);
    r.collapsed = start === end;
    state.selection.range = r;
  };
  state.shown = () => state.sent.map(m => m.data.rawText);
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

const twoParagraphs = () =>
  loadContent({ texts: ['iphoneです。Youtubeです。', '更新しました。'], from: [0, 0], to: [0, 19] });

test('TC-01: ジャンプ直後は維持し、別の語、元のジャンプ先の順に選び直すと毎回更新する', () => {
  const s = twoParagraphs();
  s.selectionChanged();
  assert.equal(s.jump('iphone').ok, true);
  s.selectionChanged();
  assert.deepEqual(s.shown(), ['iphoneです。Youtubeです。']);

  s.select(1, 0, 2);
  s.selectionChanged();
  s.select(0, 0, 6);
  s.selectionChanged();
  assert.deepEqual(s.shown(), ['iphoneです。Youtubeです。', '更新', 'iphone']);

  // 選び直した語へもう一度ジャンプしても、結果は置き換わらない
  assert.equal(s.jump('phone').ok, true);
  s.selectionChanged();
  assert.equal(s.shown().length, 3);
});

test('TC-01: ジャンプ先をその場で選び直しても更新する（150ミリ秒以内の操作）', () => {
  const s = twoParagraphs();
  s.selectionChanged();
  s.jump('iphone');
  s.selectionChanged();
  s.select(0, 3, 3); // ダブルクリックの1回目で選択がつぶれる
  s.fire('selectionchange');
  s.select(0, 0, 6);
  s.fire('selectionchange');
  s.settle();
  assert.deepEqual(s.shown(), ['iphoneです。Youtubeです。', 'iphone']);
});

test('TC-01: selectionchangeが1回にまとまっても、利用者の選択なら更新する', () => {
  const s = twoParagraphs();
  s.selectionChanged();
  s.jump('iphone');
  s.selectionChanged();
  s.fire('selectstart');
  s.selectionChanged();
  assert.deepEqual(s.shown(), ['iphoneです。Youtubeです。', 'iphone']);
});

test('TC-01: ジャンプ後にスクロールやクリックをしただけでは、結果を置き換えない', () => {
  const s = twoParagraphs();
  s.selectionChanged();
  s.jump('iphone');
  s.selectionChanged();
  s.fire('keyup', { isTrusted: true });
  s.settle();
  s.fire('selectstart', { defaultPrevented: true });
  s.fire('mouseup', { isTrusted: true });
  s.settle();
  assert.deepEqual(s.shown(), ['iphoneです。Youtubeです。']);
});

// 本文, 数える文字
const PAREN_CASES = [
  ['この記事(https://example.com)です。', 'この記事()です。'],
  ['一覧(https://a.example/)(https://b.example/)です', '一覧()()です'],
  ['https://example.com(参考)です', '(参考)です'],
  ['https://example.com/wiki/A_(b)を見る', 'を見る'],
  ['(https://example.com/wiki/A_(b))を見る', '()を見る']
];

test('TC-02: 本文の半角括弧は残し、URLの中で対になった括弧はURLとして除く', async () => {
  const panel = loadSidepanel();
  for (const [text, counted] of PAREN_CASES) {
    assert.equal(panel.processPlainText(text).previewText, counted);
    assert.equal(processFakeSelection([['p', text]]).previewText, counted);
    const masked = loadEngine(() => RULES)._internals.maskUrls(text);
    assert.equal(masked.replace(/ /g, ''), counted);
    assert.equal(masked.length, text.length);
  }
  assert.equal(panel.processPlainText(PAREN_CASES[0][0]).countedLength, 9);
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

test('TC-02: URLの直後に続く日本語6文字を3経路で数える', async () => {
  const urls = [
    'https://example.com', 'https://example.com/', 'https://example.com/path',
    'http://example.com/path', 'www.example.com/path', 'https://example.com:8080/path',
    'https://example.com/path%20name', 'https://example.com/path?a=1&b=2',
    'https://example.com/path#section', 'https://example.com/wiki/Article_(topic)'
  ];
  const panel = loadSidepanel();
  const tab = loadPanel();
  for (const url of urls) {
    const text = `${url}日本語テスト`;
    const pasted = panel.processPlainText(text);
    const selected = processFakeSelection([['p', text]]);
    for (const result of [pasted, selected]) {
      assert.equal(result.previewText, '日本語テスト', url);
      assert.equal(result.countedLength, 6, url);
    }
    await tab.open('a.txt', toBuffer(Buffer.from(text)));
    assert.equal(tab.byId('preview').textContent, '日本語テスト', url);
    assert.equal(tab.byId('counted-length').textContent, '6', url);
  }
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

const SJIS_HANBAI = [0x8f, 0xda, 0x8d, 0xd7, 0x94, 0xcc, 0x94, 0x84]; // 詳細販売

test('TC-08: 正しいUTF-8（BOMの有無）とShift_JISは、選ばせずに読む', async () => {
  const cases = [
    ['詳細販売', Buffer.from('詳細販売')],
    ['詳細販売', [0xef, 0xbb, 0xbf, ...Buffer.from('詳細販売')]],
    ['詳細販売', SJIS_HANBAI],
    ['日本', [0x93, 0xfa, 0x96, 0x7b]],
    // 「るあ」はE9 82 A0を含み、UTF-8の1文字にも見える
    ['日本日本日本るあ', [0x93, 0xfa, 0x96, 0x7b, 0x93, 0xfa, 0x96, 0x7b, 0x93, 0xfa, 0x96, 0x7b, 0x82, 0xe9, 0x82, 0xa0]],
    // 「んかい」はF1 82 A9 82を含み、UTF-8の4バイト文字にも見える
    ['なんかいも', [0x82, 0xc8, 0x82, 0xf1, 0x82, 0xa9, 0x82, 0xa2, 0x82, 0xe0]],
    ['日本', [0xff, 0xfe, 0xe5, 0x65, 0x2c, 0x67]]
  ];
  for (const [expected, bytes] of cases) {
    const tab = loadPanel();
    await tab.open('a.txt', toBuffer(bytes));
    assert.deepEqual(tab.shown, [expected]);
    assert.equal(tab.byId('counted-length').textContent, String(expected.length));
    assert.doesNotMatch(tab.info.textContent, /読めませんでした|判定できません/);
  }
});

test('TC-08: 壊れた・決めきれないファイルは、選ぶまで数えず全画面へも渡さない', async () => {
  const cases = {
    'どの文字コードでも読めない': [0x81, 0x20],
    '1バイト余分なUTF-8': [...Buffer.from('あいうえお'), 0xff],
    'Shift_JISとしても読める、壊れたUTF-8': [...Buffer.from('ああ'), 0xe3, 0x81],
    'BOM付きの壊れたUTF-8': [0xef, 0xbb, 0xbf, ...SJIS_HANBAI],
    '途中で切れたUTF-16': [0xff, 0xfe, 0xe5, 0x65, 0x2c],
    'EUC-JP': [0xa4, 0xa2, 0xe0, 0xa4]
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const tab = loadPanel();
    await tab.open('a.txt', toBuffer(bytes));
    assert.deepEqual(tab.shown, [], name);
    assert.match(tab.info.textContent, /文字コードを判定できません/, name);
    assert.ok(tab.choices().length > 0, name);
    assert.equal(await tab.fullscreen(), null, name);
  }
});

test('TC-08: 文字コードを選ぶと数え、読めない文字があれば知らせる', async () => {
  const tab = loadPanel();
  await tab.open('a.txt', toBuffer([...Buffer.from('あいうえお'), 0xff]));
  assert.deepEqual(tab.choices().map(c => c.split('：')[0]), ['UTF-8', 'Shift_JIS', 'EUC-JP']);
  tab.choose('UTF-8');
  assert.equal(tab.current(), 'あいうえお\uFFFD');
  assert.match(tab.info.textContent, /一部の文字を読めませんでした/);
  assert.equal(tab.info.classList.contains('error'), false);
});

test('TC-08: 選ぶ前に別のファイルを開いたら、古い選択肢は効かない', async () => {
  const tab = loadPanel();
  await tab.open('a.txt', toBuffer([0x81, 0x20]));
  const old = tab.info.children[0];
  await tab.open('b.txt', toBuffer(Buffer.from('新しい')));
  old.handlers.click();
  assert.equal(tab.current(), '新しい');
  assert.equal(tab.choices().length, 0);
});

// ﾌｫﾛｰ ﾈｺ（半角カナのShift_JIS）。UTF-8としても、結合記号などの3文字としてエラーなく読める
const SJIS_FOLLOW_NEKO = [0xcc, 0xab, 0xdb, 0xb0, 0x20, 0xc8, 0xba];

test('TC-08: UTF-8としても読める半角カナのShift_JISは、選ぶまで数えない', async () => {
  const tab = loadPanel();
  await tab.open('a.txt', toBuffer(SJIS_FOLLOW_NEKO));
  assert.deepEqual(tab.shown, []);
  assert.match(tab.info.textContent, /文字コードを判定できません/);
  assert.equal(await tab.fullscreen(), null);

  tab.choose('Shift_JIS');
  assert.equal(tab.current(), 'ﾌｫﾛｰ ﾈｺ');
  assert.equal(tab.byId('counted-length').textContent, '6');
  assert.equal(tab.encoding(), 'shift_jis');
  assert.equal(await tab.fullscreen(), 'ﾌｫﾛｰ ﾈｺ');
});

test('TC-08: Shift_JISの2バイト目がUTF-8でASCIIになる原稿は選択を待つ', async () => {
  const bytes = toBuffer([0xe8, 0x87, 0x92, 0x6c, 0x3d, 0x31, 0x0a,
    0xe8, 0x87, 0x92, 0x6c, 0x3d, 0x32, 0x0a, 0xc8, 0xba]);
  const text = '閾値=1\n閾値=2\nﾈｺ';
  const tab = loadPanel();
  await tab.open('a.txt', bytes);
  assert.deepEqual(tab.shown, []);
  assert.match(tab.info.textContent, /文字コードを判定できません/);
  assert.equal(tab.byId('results').style.display, 'none');
  assert.equal(await tab.fullscreen(), null);

  tab.choose('Shift_JIS');
  assert.equal(tab.current(), text);
  assert.equal(tab.byId('preview').textContent, text);
  assert.equal(tab.byId('counted-length').textContent, '10');
  assert.equal(await tab.fullscreen(), text);

  tab.setEncoding('auto');
  assert.equal(tab.byId('results').style.display, 'none');
  assert.equal(await tab.fullscreen(), null);
});

test('TC-08: ASCIIのない短いShift_JISがUTF-8で漢字だけになるときは選択を待つ', async () => {
  const cases = [
    [[0xe8, 0x87, 0x88, 0xe6, 0x82, 0xbe], '臈悾', '閾域だ'],
    [[0xe8, 0x87, 0x92, 0xe6, 0x82, 0xbe], '臒悾', '閾呈だ'],
    [[0xe8, 0x87, 0x88, 0xe6, 0x90, 0x94], '臈搔', '閾域数']
  ];
  for (const [bytes, utf8, shiftJis] of cases) {
    const buffer = toBuffer(bytes);
    assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(buffer), utf8);
    assert.equal(new TextDecoder('shift_jis', { fatal: true }).decode(buffer), shiftJis);
    const tab = loadPanel();
    await tab.open('a.txt', buffer);
    assert.deepEqual(tab.shown, [], shiftJis);
    assert.match(tab.info.textContent, /文字コードを判定できません/);
    assert.equal(tab.byId('results').style.display, 'none');
    assert.equal(await tab.fullscreen(), null);

    tab.choose('Shift_JIS');
    assert.equal(tab.current(), shiftJis);
    assert.equal(tab.byId('preview').textContent, shiftJis);
    assert.equal(tab.byId('counted-length').textContent, '3');
    assert.equal(await tab.fullscreen(), shiftJis);
  }
});

test('TC-08: 半角カナ混在のShift_JISがUTF-8でも読めるときは選択を待つ', async () => {
  const prefix = 'e88788e682be'; // 閾域だ
  const cases = [
    ...['\n', '-', '\r\n', '=', '/', ':', ' ', ''].map(separator => [
      `${prefix}${Buffer.from(separator).toString('hex')}c8ba`, `閾域だ${separator}ﾈｺ`
    ]),
    [`${prefix}c2a7`, '閾域だﾂｧ'], // §
    [`${prefix}c2b1`, '閾域だﾂｱ'], // ±
    [`${prefix}c39740`, '閾域だﾃ諭'], // ×@、半角カナ1文字
    [`${prefix}c3b7`, '閾域だﾃｷ'], // ÷
    [`${prefix}c2b0`, '閾域だﾂｰ'], // °、長音
    [`${prefix}c8a5`, '閾域だﾈ･'], // 中黒
    [`${prefix}c8a1`, '閾域だﾈ｡'], // 句点
    [`${prefix}d0b0`, '閾域だﾐｰ'], // キリル文字
    [`${prefix}cfbb`, '閾域だﾏｻ'], // ギリシャ文字
    [`${prefix}cabd`, '閾域だﾊｽ'], // IPA拡張
    ['e88788e6a1b6deba', '閾域｡ｶﾞｺ'], // ｶﾞのバイトが別々のUTF-8文字にまたがる
    ['e88788e6b6ba', '閾域ｶｺ'], // 半角カナ2文字がUTF-8側で漢字の一部になる
    ['e88788e6b688e682be', '閾域ｶ域だ'], // 半角カナ1文字とひらがな
    ['e88788e6b688e68380', '閾域ｶ域ム'], // 半角カナ1文字と全角カナ
    ['e88788e682b6deba', '閾域じﾞｺ'], // ひらがなと半角カナ
    ['e88788e683b6deba', '閾域Ωﾞｺ'], // 全角の単位記号と半角カナ
    ['e88788e6a18340', '閾域｡ァ'], // 全角カナと半角句点
    ['e38390e382b9c8ba', '繝舌せﾈｺ'], // UTF-8側にも全角カナがある「バスȺ」
    ['e5889de69c9fe38390e382b9c8ba', '蛻晄悄繝舌せﾈｺ'], // 漢字・全角カナとラテン拡張文字
    [`${prefix}c8bac39740`, '閾域だﾈｺﾃ諭'] // 半角カナ3文字
  ];
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const shiftJis = new TextDecoder('shift_jis', { fatal: true });
  for (const [hex, text] of cases) {
    const bytes = toBuffer(Buffer.from(hex, 'hex'));
    assert.notEqual(utf8.decode(bytes), text, hex);
    assert.equal(shiftJis.decode(bytes), text, hex);
    const tab = loadPanel();
    // 前に開いたファイルの集計と本文も残さない。
    await tab.open('previous.txt', toBuffer(Buffer.from('原稿です。')));
    await tab.open('a.txt', bytes);
    assert.deepEqual(tab.shown, ['原稿です。'], text);
    assert.match(tab.info.textContent, /文字コードを判定できません/, text);
    assert.equal(tab.current(), null, text);
    assert.equal(tab.byId('results').style.display, 'none', text);
    assert.equal(await tab.fullscreen(), null, text);

    tab.choose('Shift_JIS');
    assert.equal(tab.current(), text, hex);
    assert.equal(tab.byId('preview').textContent, text, hex);
    assert.equal(tab.byId('counted-length').textContent, String(text.replace(/\s/g, '').length), hex);
    assert.equal(await tab.fullscreen(), text, hex);
  }
});

test('TC-08: UTF-8の2バイト文字とShift_JISの半角カナ2文字が重なる全組み合わせを保留する', () => {
  const panel = loadSidepanel();
  // UTF-8の漢字のみの読みと、漢字に全角カナが続く読みでそれぞれ確かめる。
  for (const text of ['臈悾', '初期バス']) {
    for (let lead = 0xc2; lead <= 0xdf; lead++) {
      for (let trail = 0xa1; trail <= 0xbf; trail++) {
        const bytes = Uint8Array.from([...Buffer.from(text), lead, trail]);
        assert.equal(panel.detectEncoding(bytes), null, Buffer.from(bytes).toString('hex'));
      }
    }
  }
});

test('TC-08: UTF-8側にも仮名があるBOMなし短文は、Shift_JIS側にも仮名が混在すると選択を待つ', async () => {
  const cases = [
    ['臈悾の', '閾域だ縺ｮ'],
    ['臒悾へ', '閾呈だ縺ｸ'],
    ['臈悾のへ', '閾域だ縺ｮ縺ｸ']
  ];
  const shiftJis = new TextDecoder('shift_jis', { fatal: true });
  for (const [utf8Text, shiftJisText] of cases) {
    const bytes = Buffer.from(utf8Text);
    assert.equal(shiftJis.decode(bytes), shiftJisText);
    const tab = loadPanel();
    await tab.open('a.txt', toBuffer(bytes));
    assert.deepEqual(tab.shown, [], shiftJisText);
    assert.equal(tab.byId('results').style.display, 'none');
    assert.equal(await tab.fullscreen(), null);

    tab.choose('Shift_JIS');
    assert.equal(tab.byId('preview').textContent, shiftJisText);
    assert.equal(tab.byId('counted-length').textContent, String(shiftJisText.length));
    assert.equal(await tab.fullscreen(), shiftJisText);

    tab.setEncoding('auto');
    assert.equal(await tab.fullscreen(), null);
    tab.choose('UTF-8');
    assert.equal(tab.byId('counted-length').textContent, String(utf8Text.length));
    assert.equal(await tab.fullscreen(), utf8Text);

    await tab.open('bom.txt', toBuffer([0xef, 0xbb, 0xbf, ...bytes]));
    assert.equal(tab.choices().length, 0);
    assert.equal(await tab.fullscreen(), utf8Text);
  }
});

test('TC-08: Shift_JISのｶﾞとﾊﾟはUTF-8として読めないときも数えられる', async () => {
  // ﾊﾟは2バイトともUTF-8の先頭バイトのため、連続するとUTF-8では復号できない。
  const bytes = toBuffer([0x93, 0xfa, 0x96, 0x7b, 0xb6, 0xde, 0xca, 0xdf]);
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes), TypeError);
  const tab = loadPanel();
  await tab.open('a.txt', bytes);
  assert.match(tab.info.textContent, /Shift_JISとして読み込みました$/);
  assert.equal(tab.byId('counted-length').textContent, '6');
  assert.equal(await tab.fullscreen(), '日本ｶﾞﾊﾟ');
});

test('TC-08: BOMなしの通常の日本語原稿はUTF-8として数える', async () => {
  const cases = [
    ['商品Aを購入しました。管理番号は123です。', '22'],
    ['日本語の文章です。次の文も確認します。', '19'],
    // Shift_JISでも「騾壼共繝舌せ」として厳密に復号できる。
    ['通勤バス', '4']
  ];
  for (const [text, count] of cases) {
    const tab = loadPanel();
    await tab.open('a.txt', toBuffer(Buffer.from(text)));
    assert.match(tab.info.textContent, /UTF-8として読み込みました$/);
    assert.equal(tab.choices().length, 0);
    assert.equal(tab.byId('counted-length').textContent, count);
    assert.equal(await tab.fullscreen(), text);
  }
});

test('TC-08: BOMなしUTF-8の見出しと本文は文字コードの選択を挟まない', async () => {
  const texts = [
    '新製品', '新機能', '重要情報', '東日本', '品質管理', '商品一覧', '商品情報',
    '入力画面', '概要', '締切', '完了報告', '文字数', '作業日報', '連絡事項',
    '仕様変更', '東京', '営業時間', '注文番号', 'すし', '新しい原稿', '今月の予定', '原稿あり',
    '利用者向けの資料', '高橋さんへの連絡', 'カタカナの見出し', '通常の文章です。',
    '午後に更新します。', '確認しました。明日お送りします。', 'お申し込みありがとうございます。',
    '誤差は±1°Cです。', '§3の記載を確認しました。', '式は2×3÷6です。',
    'ファイルはUTF-8で保存してください。', '受付は10:30からです。', 'テスト1：改行\r\n次の行です。',
    '日程は7月5日です。', '申請番号は0012です。', 'カフェcafé', '通勤バス'
  ];
  for (const text of texts) {
    const tab = loadPanel();
    await tab.open('a.txt', toBuffer(Buffer.from(text)));
    assert.match(tab.info.textContent, /UTF-8として読み込みました$/, text);
    assert.equal(tab.choices().length, 0, text);
    assert.equal(await tab.fullscreen(), text);
  }
});

test('TC-08: Shift_JISでも読める原稿にUTF-8のBOMがあれば自動で確定する', async () => {
  const tab = loadPanel();
  const text = '日本語ABC';
  await tab.open('a.txt', toBuffer(Buffer.from(text)));
  assert.match(tab.info.textContent, /文字コードを判定できません/);
  assert.equal(await tab.fullscreen(), null);

  await tab.open('a.txt', toBuffer([0xef, 0xbb, 0xbf, ...Buffer.from(text)]));
  assert.match(tab.info.textContent, /UTF-8として読み込みました$/);
  assert.equal(tab.byId('counted-length').textContent, '6');
  assert.equal(await tab.fullscreen(), text);
});

test('TC-08: UTF-8としても読める短いEUC-JPも、選ぶまで数えない', async () => {
  for (const [expected, bytes] of [['文', [0xca, 0xb8]], ['息', [0xc2, 0xa9]]]) {
    const tab = loadPanel();
    await tab.open('a.txt', toBuffer(bytes));
    assert.deepEqual(tab.shown, [], expected);
    tab.choose('EUC-JP');
    assert.equal(tab.current(), expected);
  }
});

test('TC-08: 日本語・英数字・絵文字のUTF-8は、記号や他言語が混ざっても選ばせない', async () => {
  const texts = [
    '日本語', 'んか', '詳細販売', 'ｶﾀｶﾅ', '髙橋', '𠮷野家', 'plain ASCII 123', '',
    '気温は25°Cです', 'α版の説明', 'カフェcafé', '①→②', 'おめでとう🎉', '👨\u200d👩\u200d👧', '❤\ufe0f'
  ];
  for (const text of texts) {
    for (const bom of [[], [0xef, 0xbb, 0xbf]]) {
      const tab = loadPanel();
      await tab.open('a.txt', toBuffer([...bom, ...Buffer.from(text)]));
      assert.deepEqual(tab.shown, [text]);
      assert.equal(tab.encoding(), 'auto');
      assert.match(tab.info.textContent, /UTF-8として読み込みました$/);
    }
  }
});

test('TC-08: 読み込んだあとも文字コードを選び直すと、同じファイルを数え直す', async () => {
  // 「雨」のUTF-8（E9 9B A8）から先頭の1バイトが欠けたもの。Shift_JISの「岑」と区別できない
  const tab = loadPanel();
  await tab.open('a.txt', toBuffer([0x9b, 0xa8]));
  assert.equal(tab.current(), '岑');
  assert.match(tab.info.textContent, /Shift_JISとして読み込みました$/);

  tab.setEncoding('utf-8');
  assert.equal(tab.current(), '\uFFFD\uFFFD');
  assert.equal(tab.byId('counted-length').textContent, '2');
  assert.match(tab.info.textContent, /UTF-8として読み込みました（一部の文字を読めませんでした）/);
  assert.equal(await tab.fullscreen(), '\uFFFD\uFFFD');

  tab.setEncoding('shift_jis');
  assert.equal(tab.current(), '岑');
  tab.setEncoding('auto');
  assert.equal(tab.current(), '岑');

  await tab.open('b.txt', toBuffer([0xa4, 0xa2, 0xa4, 0xa4])); // EUC-JPの「あい」
  tab.setEncoding('euc-jp');
  assert.equal(tab.current(), 'あい');
});

test('TC-08: 自動判定に戻すと、決めきれないファイルは結果を消して選ばせる', async () => {
  const tab = loadPanel();
  await tab.open('a.txt', toBuffer(SJIS_FOLLOW_NEKO));
  assert.equal(tab.encoding(), 'auto'); // 選ぶ前から選択欄を出す
  tab.setEncoding('shift_jis');
  assert.equal(tab.current(), 'ﾌｫﾛｰ ﾈｺ');
  assert.equal(tab.info.classList.contains('error'), false);

  tab.setEncoding('auto');
  assert.equal(tab.current(), null);
  assert.equal(await tab.fullscreen(), null);
  assert.equal(tab.choices().length, 3);
});

test('TC-08: 文字コードの選択欄は、読み込み中・.docx・エラーでは出さず、前のファイルにも効かない', async () => {
  const tab = loadPanel();
  assert.equal(tab.encoding(), null);
  await tab.open('a.txt', toBuffer(Buffer.from('前の原稿')));
  tab.setEncoding('utf-8');

  const next = slowFile('次の原稿');
  const reading = tab.open('b.txt', next.buffer);
  assert.equal(tab.encoding(), null);
  tab.setEncoding('shift_jis'); // 読み込み中の操作
  assert.equal(tab.current(), null);
  next.release();
  await reading;
  assert.equal(tab.current(), '次の原稿');
  assert.equal(tab.encoding(), 'auto'); // 前のファイルの指定を引き継がない

  await tab.open('c.docx', toBuffer([1]));
  assert.equal(tab.current(), 'Wordの本文');
  assert.equal(tab.encoding(), null);
  await tab.open('d.txt', toBuffer(Buffer.from('原稿')));
  assert.equal(tab.encoding(), 'auto');
  await tab.open('e.pdf', toBuffer([1]));
  assert.match(tab.info.textContent, /対応していないファイル形式/);
  assert.equal(tab.encoding(), null);
});

test('TC-08: 壊れたUTF-16を選んだら、選択欄は自動判定のままにする', async () => {
  const tab = loadPanel();
  await tab.open('a.txt', toBuffer([0xff, 0xfe, 0xe5, 0x65, 0x2c]));
  assert.deepEqual(tab.shown, []);
  tab.choose('UTF-16');
  assert.equal(tab.current(), '日\uFFFD');
  assert.equal(tab.encoding(), 'auto');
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

test('TC-14: 選択の終わりより後ろにある語へはジャンプしない', () => {
  const s = loadContent({ texts: ['iphoneです。Youtubeです。'], from: [0, 0], to: [0, 9] });
  s.selectionChanged();
  assert.equal(s.jump('Youtube').ok, false);
  assert.equal(s.jump('Youtube', { allowCrossNode: true }).ok, false);
  assert.equal(s.jump('です。Y', { allowCrossNode: true }).ok, false); // 終わりをまたぐ語
  assert.equal(s.selection.range.endOffset, 9); // 利用者の選択を動かさない
  assert.equal(s.jump('です。').ok, true); // 終わりちょうどの語
  assert.equal(s.selection.range.endOffset, 9);
});

test('TC-14: 複数の要素を選んだときも、最後の要素の途中で止める', () => {
  const s = loadContent({ texts: ['前が選', '択。が選択。'], from: [0, 1], to: [1, 2] });
  s.selectionChanged();
  assert.equal(s.jump('が選択。').ok, false);
  assert.equal(s.jump('が選択。', { allowCrossNode: true, occurrenceIndex: 1 }).ok, false);
  assert.equal(s.jump('が選択。', { allowCrossNode: true }).ok, true);
  assert.equal(s.nodes.indexOf(s.selection.range.startContainer), 0);
  assert.equal(s.selection.range.endOffset, 2);
});

test('TC-14: 選択範囲がつぶれたら、従来どおりページ全体を探す', () => {
  const s = onePage();
  s.selectionChanged();
  vm.runInContext('lastUserRange.collapsed = true', s.ctx);
  assert.equal(s.jump('が').ok, true);
  assert.equal(s.selection.range.startOffset, 0);
});

test('TC-18: 遅れて読み終えた古いファイルで上書きしない', async () => {
  const tab = loadPanel();
  const old = slowFile('古い');
  const oldRead = tab.open('old.txt', old.buffer);
  await tab.open('new.txt', toBuffer(Buffer.from('新しい')));
  old.release();
  await oldRead;
  assert.deepEqual(tab.shown, ['新しい']);
  assert.equal(await tab.fullscreen(), '新しい');
});

test('TC-18: 次のファイルを読み込み中は、前の原稿を見せず全画面へも渡さない', async () => {
  const tab = loadPanel();
  await tab.open('one.txt', toBuffer(Buffer.from('以前の原稿')));
  assert.equal(await tab.fullscreen(), '以前の原稿');

  const two = slowFile('次の原稿');
  const reading = tab.open('two.txt', two.buffer);
  assert.equal(await tab.fullscreen(), null);
  assert.equal(tab.byId('results').style.display, 'none');
  assert.match(tab.byId('status').textContent, /読み込み中/);

  two.release();
  await reading;
  assert.equal(await tab.fullscreen(), '次の原稿');
});

test('TC-18: 読み込み中でも、ほかの入力タブの原稿は全画面へ渡せる', async () => {
  const tab = loadPanel();
  tab.byId('paste-area').value = '貼り付けた原稿';
  const file = slowFile('ファイルの原稿');
  const reading = tab.open('a.txt', file.buffer);

  tab.tab('tab-paste');
  assert.equal(await tab.fullscreen(), '貼り付けた原稿');
  tab.tab('tab-auto');
  assert.equal(await tab.fullscreen(), 'ページの選択');
  tab.tab('tab-file');
  assert.equal(await tab.fullscreen(), null);
  assert.match(tab.byId('status').textContent, /読み込み中/);

  tab.tab('tab-paste');
  file.release();
  await reading;
  assert.equal(await tab.fullscreen(), '貼り付けた原稿'); // 読み終わっても横取りしない
  tab.tab('tab-file');
  assert.equal(await tab.fullscreen(), 'ファイルの原稿');
});

test('TC-18: 読み込みに失敗したら、前の原稿に戻さずエラーを出す', async () => {
  const tab = loadPanel();
  await tab.open('one.txt', toBuffer(Buffer.from('以前の原稿')));
  await tab.open('two.txt', Promise.reject(new Error('読めません')));
  assert.match(tab.info.textContent, /エラー: 読めません/);
  assert.equal(await tab.fullscreen(), null);
  assert.doesNotMatch(tab.byId('status').textContent, /読み込み中/);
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
