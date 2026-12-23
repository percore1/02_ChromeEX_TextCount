// 機能タブ（外側）の現在値
let currentFeature = 'count'; // 'count' | 'proofread'

// 最後に処理した結果を保持（タブ切替時に再描画するため）
let lastResult = null;

document.addEventListener('DOMContentLoaded', () => {
  initFeatureTabs();
  initTabs();
  initPasteTab();
  initFileTab();
  initCopyButton();
  initChecklistCollapse();
  initOpenFullscreen();
  initAutoSync();

  // ルールの先読み（失敗時もアプリは動かす）
  if (window.Proofreading) {
    window.Proofreading.loadRules();
  }
});

// 全画面校閲ツールを開く
function initOpenFullscreen() {
  const btn = document.getElementById('open-fullscreen-btn');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const text = (lastResult && lastResult.rawText) || '';
    let hash = '';
    if (text) {
      // 渡すたびに別の鍵を使い、連打や複数ウィンドウで取り合わないようにする
      const key = 'reviewToolText:' + crypto.randomUUID();
      hash = '#' + key;
      try {
        await chrome.storage.session.set({ [key]: text });
      } catch (e) {
        // 全画面側が「引き継げませんでした」と表示する
        console.warn('[TextCount] handoff failed:', e);
      }
    }
    chrome.tabs.create({ url: chrome.runtime.getURL('review.html') + hash });
  });
}

// ====== 機能タブ（外側） ======
function initFeatureTabs() {
  document.querySelectorAll('.feature-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.feature-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentFeature = tab.dataset.feature;
      applyFeatureView();
    });
  });
}

function applyFeatureView() {
  const countPane = document.getElementById('results');
  const proofreadPane = document.getElementById('proofread-pane');
  const status = document.getElementById('status');

  if (!lastResult || !lastResult.hasSelection) {
    countPane.style.display = 'none';
    proofreadPane.style.display = 'none';
    status.style.display = 'block';
    return;
  }

  status.style.display = 'none';
  if (currentFeature === 'count') {
    countPane.style.display = 'block';
    proofreadPane.style.display = 'none';
  } else {
    countPane.style.display = 'none';
    proofreadPane.style.display = 'block';
    renderProofread(lastResult);
  }
}

// ====== タブ切替（入力タブ） ======
function initTabs() {
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById(tab.dataset.target).classList.add('active');
      showInputResult(tab.dataset.target);
    });
  });
}

let selectionRequestSeq = 0;
let fileResult = null;
let fileStatus = ''; // ファイルの結果がまだ無い理由（読み込み中など）

function isInputTabActive(id) {
  return document.getElementById(id).classList.contains('active');
}

// 入力タブごとの結果に戻す（別の入力の結果を見せない）
function showInputResult(target) {
  if (target === 'tab-auto') {
    displayResult(null);
    fetchSelection();
  } else if (target === 'tab-paste') {
    const text = document.getElementById('paste-area').value;
    displayResult(text.trim() ? processPlainText(text) : null);
  } else {
    displayResult(fileResult);
    if (!fileResult && fileStatus) showStatus(fileStatus);
  }
}

// ファイルの状態を変えたら必ず呼ぶ。表示と全画面への引き継ぎ元（lastResult）をそろえる
function setFileState(result, status = '') {
  fileResult = result;
  fileStatus = status;
  if (isInputTabActive('tab-file')) showInputResult('tab-file');
}

// ====== 自動同期（選択検出） ======
function initAutoSync() {
  fetchSelection();

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message.action !== 'selectionChanged' || !isInputTabActive('tab-auto')) return;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (isInputTabActive('tab-auto') && tabs[0] && sender.tab && sender.tab.id === tabs[0].id) {
        selectionRequestSeq += 1; // 取得中の古い返事で上書きさせない
        displayResult(message.data);
      }
    });
  });

  chrome.tabs.onActivated.addListener(() => {
    // 貼り付け・ファイルの結果は、ページのタブ切替で消さない
    if (!isInputTabActive('tab-auto')) return;
    lastResult = null;
    setSyncBadge(false);
    showStatus('テキストを選択・貼り付け・アップロードしてください');
    fetchSelection();
  });
}

function fetchSelection() {
  const seq = ++selectionRequestSeq;
  const show = (res) => {
    const latest = seq === selectionRequestSeq && isInputTabActive('tab-auto');
    if (latest && res && res.hasSelection) displayResult(res);
  };
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs || !tabs[0]) return;
    const tabId = tabs[0].id;

    chrome.tabs.sendMessage(tabId, { action: 'getSelection' }, (response) => {
      if (chrome.runtime.lastError) {
        chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['content.js']
        }).then(() => {
          setTimeout(() => {
            chrome.tabs.sendMessage(tabId, { action: 'getSelection' }, (res) => {
              if (!chrome.runtime.lastError) show(res);
            });
          }, 100);
        }).catch(() => { /* 拡張不可ページ。サイレント */ });
        return;
      }
      show(response);
    });
  });
}

// ====== 貼り付けタブ ======
function initPasteTab() {
  const pasteArea = document.getElementById('paste-area');
  const clearBtn = document.getElementById('paste-clear');

  pasteArea.addEventListener('input', () => {
    const text = pasteArea.value;
    if (!text.trim()) {
      lastResult = null;
      showStatus('テキストを選択・貼り付け・アップロードしてください');
      return;
    }
    const result = processPlainText(text);
    displayResult(result);
  });

  clearBtn.addEventListener('click', () => {
    pasteArea.value = '';
    lastResult = null;
    showStatus('テキストを選択・貼り付け・アップロードしてください');
  });
}

// ====== ファイルタブ ======
function initFileTab() {
  const dropZone = document.getElementById('file-drop');
  const fileInput = document.getElementById('file-input');
  const fileInfo = document.getElementById('file-info');

  fileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) handleFile(e.target.files[0], fileInfo);
    e.target.value = ''; // 同じファイルを直して選び直したときも反応させる
  });

  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });

  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('dragover');
  });

  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0], fileInfo);
  });

  document.getElementById('file-encoding-select').addEventListener('change', (e) => {
    if (loadedTextFile) readTextFile(e.target.value, fileInfo);
  });
}

let fileReadSeq = 0;
let loadedTextFile = null; // 読み込み済みの.txt。文字コードを選び直したときに、同じ中身を読み直す

// .txtを読み込んでいる間だけ、文字コードの選択欄を出す
function setLoadedTextFile(loaded) {
  loadedTextFile = loaded;
  document.getElementById('file-encoding').style.display = loaded ? 'flex' : 'none';
}

async function handleFile(file, fileInfo) {
  const seq = ++fileReadSeq;
  const name = file.name.toLowerCase();
  fileInfo.style.display = 'block';
  fileInfo.classList.remove('error');
  fileInfo.textContent = `読み込み中: ${file.name}`;
  // 前のファイルの結果を、読み終わるまで見せない・全画面へ渡さない
  setLoadedTextFile(null);
  setFileState(null, 'ファイルを読み込み中です');

  try {
    if (name.endsWith('.txt')) {
      const buffer = await file.arrayBuffer();
      if (seq !== fileReadSeq) return; // 後から選んだファイルを優先する
      setLoadedTextFile({ file, bytes: new Uint8Array(buffer) });
      readTextFile('auto', fileInfo);
    } else if (name.endsWith('.docx')) {
      const arrayBuffer = await file.arrayBuffer();
      const styleMap = [
        // Wordのスタイル名にはスペースを含む版もある
        "p[style-name='見出し\x201'] => h1:fresh",
        "p[style-name='見出し\x202'] => h2:fresh",
        "p[style-name='見出し\x203'] => h3:fresh",
        "p[style-name='見出し\x204'] => h4:fresh",
        "p[style-name='見出し\x205'] => h5:fresh",
        "p[style-name='見出し\x206'] => h6:fresh",
        "p[style-name='見出し1'] => h1:fresh",
        "p[style-name='見出し2'] => h2:fresh",
        "p[style-name='見出し3'] => h3:fresh",
        "p[style-name='見出し4'] => h4:fresh",
        "p[style-name='見出し5'] => h5:fresh",
        "p[style-name='見出し6'] => h6:fresh",
        "p[style-name='Title'] => h1:fresh",
        "p[style-name='Subtitle'] => h2:fresh",
        "p[style-name='タイトル'] => h1:fresh",
        "p[style-name='サブタイトル'] => h2:fresh"
      ];
      const html = (await mammoth.convertToHtml({ arrayBuffer }, { styleMap })).value;
      if (seq !== fileReadSeq) return;
      fileInfo.textContent = `${file.name}（${formatBytes(file.size)}）を読み込みました`;
      setFileState(processHtml(html));
    } else {
      throw new Error('対応していないファイル形式です（.txt / .docxのみ）');
    }
  } catch (e) {
    if (seq !== fileReadSeq) return;
    fileInfo.classList.add('error');
    fileInfo.textContent = `エラー: ${e.message || 'ファイルの読み込みに失敗しました'}`;
    setLoadedTextFile(null);
    setFileState(null);
  }
}

// 読み込み済みの.txtを、指定の文字コード（autoは自動判定）で読んで数え直す
function readTextFile(choice, fileInfo) {
  const { file, bytes } = loadedTextFile;
  const select = document.getElementById('file-encoding-select');
  // UTF-16は選択欄に無い（BOMで決まる）ので、自動判定のままにする
  select.value = choice.startsWith('utf-16') ? 'auto' : choice;
  const encoding = choice === 'auto' ? detectEncoding(bytes) : choice;
  if (!encoding) {
    askEncoding(fileInfo);
    return;
  }
  const text = new TextDecoder(encoding).decode(bytes);
  fileInfo.classList.remove('error');
  fileInfo.textContent = `${file.name}（${formatBytes(file.size)}）を${ENCODING_LABELS[encoding]}として読み込みました${text.includes('\uFFFD') ? '（一部の文字を読めませんでした）' : ''}`;
  setFileState(processPlainText(text));
}

// 1バイトでも読めなければnull
function decodeStrict(bytes, encoding) {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch (e) {
    return null;
  }
}

function bomEncoding(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return '';
}

// 文字コードを1つに決められたときだけ、その名前を返す。
// 決められないときはnullを返し、文字化けしたまま数えない
function detectEncoding(bytes) {
  const bom = bomEncoding(bytes);
  if (bom) return decodeStrict(bytes, bom) === null ? null : bom;

  const utf8 = decodeStrict(bytes, 'utf-8');
  const shiftJis = decodeStrict(bytes, 'shift_jis');
  if (utf8 !== null) {
    if (utf8 === shiftJis) return 'utf-8';
    if (shiftJis !== null && (hasShiftJisAsciiTrail(bytes) || hasCompetingJapaneseReading(utf8, shiftJis))) return null;
    const hasOtherReading = shiftJis !== null || decodeStrict(bytes, 'euc-jp') !== null;
    return !hasOtherReading || looksNatural(utf8) ? 'utf-8' : null;
  }
  // 一部が壊れたUTF-8やEUC-JPも、Shift_JISとしてエラーなく読めることがある
  if (shiftJis === null || looksLikeBrokenUtf8(bytes) || decodeStrict(bytes, 'euc-jp') !== null) return null;
  return 'shift_jis';
}

// 両方で厳密に読めるとき、Shift_JIS側の半角カナも日本語の読みとして扱う。
function hasCompetingJapaneseReading(utf8, shiftJis) {
  if (!/^[\p{L}\p{N}\p{P}\p{S}\p{Zs}\uff61-\uff9f\t\r\n]+$/u.test(shiftJis)) return false;

  const hasKanaOrPunctuation = /[ぁ-ゖァ-ヺー、。！？「」『』]/u.test(utf8);
  const hasHan = /\p{Script=Han}/u.test(utf8);
  if (/[\uff61-\uff9f]/u.test(shiftJis)) {
    // 日本語に添えた欧文の単語（caféなど）に含まれるアクセント付き文字は除く。
    const text = hasKanaOrPunctuation ? utf8.replace(/[A-Za-zÀ-ÖØ-öø-ÿ]+/g,
      word => /[A-Za-z].*[A-Za-z]/.test(word) ? '' : word) : utf8;
    // UTF-8の2バイト文字は、Shift_JISの半角カナと重なる。単独の約物も選択の対象にする。
    if (/[\u0080-\u07ff]/u.test(text)) return true;

    const hasFullwidthKana = /[ぁ-ゖァ-ヺー]/u.test(shiftJis);
    const halfwidthKanaCount = (shiftJis.match(/[ｦ-ﾟ]/gu) || []).length;
    // 「臈悾の」と「閾域だ縺ｮ」のように、漢字の後ろに仮名が続くUTF-8と、
    // 全角・半角の仮名が混じるShift_JISの両方で読めるときは、選択を待つ。
    // 「原稿あり」のShift_JIS読みの「ゅ」のような小書きの仮名は、単独で判定の根拠にしない。
    const hasFullsizeKana = /(?![ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ])[ぁ-ゖァ-ヺ]/u.test(shiftJis);
    if (hasFullsizeKana && halfwidthKanaCount > 0 &&
        /^[\x00-\x7f]*\p{Script=Han}+[ぁ-ゖァ-ヺー]+[\x00-\x7f]*$/u.test(utf8)) return true;

    // UTF-8の見出しも、Shift_JISで読むと漢字の間に半角カナが散らばることがある。
    // 半角カナが続く、全角の仮名と並ぶ、または全角の仮名のある文に1文字だけ混じる読みを残す。
    const hasKanaSequence = /[ｦ-ﾟ]{2}|[ぁ-ゖァ-ヺー][ｦ-ﾟ]|[ｦ-ﾟ][ぁ-ゖァ-ヺー]/u.test(shiftJis);
    const hasSingleMixedKana = hasFullwidthKana && halfwidthKanaCount === 1;
    if (!hasKanaSequence && !hasSingleMixedKana) return false;
  }
  return !hasKanaOrPunctuation && hasHan;
}

// 両方で厳密に読めるとき、Shift_JISの2バイト目がASCIIの範囲なら、
// UTF-8では同じバイトが独立した文字になり、復号結果が異なる。
function hasShiftJisAsciiTrail(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    const lead = bytes[i];
    if ((lead >= 0x81 && lead <= 0x9f) || (lead >= 0xe0 && lead <= 0xfc)) {
      const trail = bytes[i + 1];
      if (trail >= 0x40 && trail <= 0x7e) return true;
      i += 1;
    }
  }
  return false;
}

// 半角カナのShift_JISや短いEUC-JPは、偶然UTF-8としても読める（「ﾌｫﾛｰ」が結合記号やアラビア文字になる）。
// 英数字以外の半分より多くが、日本語・約物・絵文字のときだけ、UTF-8と決めてよい。
// 「©」「°」「é」などは、半角カナ2文字やEUC-JPの漢字（「©」と「息」）と同じ並びなので、数に入れない
function looksNatural(text) {
  const others = text.match(/[^\x00-\x7f]/gu) || [];
  const natural = others.filter(c => /[\u200b-\u200d\u2010-\u205e\u2070-\u2bff\u3000-\u30ff\u3200-\u33ff\u4e00-\u9fff\uf900-\ufaff\ufe0f\ufe30-\ufe4f\uff01-\uffee\u{1f000}-\u{1faff}\u{20000}-\u{3ffff}]/u.test(c));
  return others.length === 0 || natural.length * 2 > others.length;
}

// 正しいShift_JISでも「るあ」などは偶然UTF-8の1文字に見える。
// 2文字以上続くか、読めた文字が全体の2割以上なら、壊れたUTF-8の疑いがある。
// 「んか」などは4バイト文字（サロゲートペア）に見えるので、数に入れない
function looksLikeBrokenUtf8(bytes) {
  const loose = new TextDecoder('utf-8').decode(bytes);
  const readable = (loose.match(/[\u0800-\uD7FF\uE000-\uFFFC]/g) || []).length;
  const broken = (loose.match(/\uFFFD/g) || []).length;
  return /[\u0800-\uD7FF\uE000-\uFFFC]{2}/.test(loose) || readable * 4 >= broken;
}

const ENCODING_LABELS = {
  'utf-8': 'UTF-8', 'shift_jis': 'Shift_JIS', 'euc-jp': 'EUC-JP', 'utf-16le': 'UTF-16', 'utf-16be': 'UTF-16'
};

// 文字コードごとの見え方を並べ、利用者に選んでもらう。選ぶまでは数えない
function askEncoding(fileInfo) {
  const loaded = loadedTextFile;
  const { file, bytes } = loaded;
  const bom = bomEncoding(bytes);
  fileInfo.classList.add('error');
  fileInfo.textContent = `${file.name}の文字コードを判定できません。正しく読めるものを選んでください。どれも読めないときは、UTF-8で保存し直してください。`;
  (bom ? [bom] : ['utf-8', 'shift_jis', 'euc-jp']).forEach(encoding => {
    const text = new TextDecoder(encoding).decode(bytes);
    const from = Math.max(0, text.search(/[^\x00-\x7f]/) - 5);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'encoding-choice';
    // 化けた文字（結合記号や右から左に書く文字）が、文字コード名の表示を崩さないように囲む
    btn.textContent = `${ENCODING_LABELS[encoding]}：\u2068\u00a0${text.slice(from, from + 30)}\u2069`;
    btn.addEventListener('click', () => {
      if (loaded === loadedTextFile) readTextFile(encoding, fileInfo);
    });
    fileInfo.appendChild(btn);
  });
  setFileState(null, '文字コードを選ぶと、結果が表示されます');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ====== 共通ユーティリティ ======
function injectBlockNewlines(container) {
  const blockSelectors = 'p,div,h1,h2,h3,h4,h5,h6,li,blockquote,tr,address,article,section,header,footer,main,nav';
  container.querySelectorAll(blockSelectors).forEach(el => {
    el.appendChild(document.createTextNode('\n'));
  });
  container.querySelectorAll('br').forEach(el => {
    el.replaceWith(document.createTextNode('\n'));
  });
}

function detectTagWarnings(text) {
  const warnings = [];

  const allTagsRe = /[<＜]\s*\/?\s*h([1-6])[^>＞]*[>＞]/gi;
  const allTags = [...text.matchAll(allTagsRe)];

  allTags.forEach(m => {
    if (/[＜＞]/.test(m[0])) {
      warnings.push(`全角括弧を含む見出しタグ：${m[0]}`);
    }
  });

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

// テキスト共通の除外ルール（リテラル見出し・引用・URL・マーカー・価格・タブ）
function applyTextExclusions(text, appliedRules) {
  // リテラル見出しタグの除外（半角/全角括弧対応、ペア＋孤立タグ）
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
  if (beforeUrl !== text) appliedRules.push('URLを除外');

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
  return text;
}

// ====== テキスト処理 ======
// プレーンテキスト用（貼り付け・.txt）
function processPlainText(text) {
  const rawText = text;
  const originalCount = text.replace(/\s/g, '').length;
  const appliedRules = [];
  const warnings = detectTagWarnings(text);

  text = applyTextExclusions(text, appliedRules);

  const previewText = text.replace(/\n{3,}/g, '\n\n').trim();
  const countedLength = text.replace(/[ \n\r　]/g, '').length;

  return {
    hasSelection: true,
    countedLength,
    originalCount,
    excludedCount: originalCount - countedLength,
    previewText,
    rawText,
    appliedRules,
    warnings
  };
}

// HTML用（.docxをmammothで変換した結果）
function processHtml(html) {
  const container = document.createElement('div');
  container.innerHTML = html;

  injectBlockNewlines(container);

  const rawText = container.textContent;
  const originalCount = rawText.replace(/\s/g, '').length;
  const rawTextForProofreading = rawText;

  const appliedRules = [];

  const headings = container.querySelectorAll('h1,h2,h3,h4,h5,h6');
  if (headings.length > 0) {
    headings.forEach(el => el.remove());
    appliedRules.push('h1〜h6見出しを除外');
  }

  const blockquotes = container.querySelectorAll('blockquote');
  if (blockquotes.length > 0) {
    blockquotes.forEach(el => el.remove());
    appliedRules.push('blockquoteを除外');
  }

  let text = container.textContent;

  const warnings = detectTagWarnings(text);
  text = applyTextExclusions(text, appliedRules);

  const previewText = text.replace(/\n{3,}/g, '\n\n').trim();
  const countedLength = text.replace(/[ \n\r　]/g, '').length;

  return {
    hasSelection: true,
    countedLength,
    originalCount,
    excludedCount: originalCount - countedLength,
    previewText,
    rawText: rawTextForProofreading,
    appliedRules,
    warnings
  };
}

// ====== コピーボタン ======
function initCopyButton() {
  const copyBtn = document.getElementById('copy-btn');
  let copyTimer = null;

  copyBtn.addEventListener('click', async () => {
    const text = document.getElementById('preview').textContent;
    if (!text || text === '（カウント対象テキストなし）') return;
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = '✓ コピーしました';
      copyBtn.classList.add('copied');
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.textContent = '📋 コピー';
        copyBtn.classList.remove('copied');
      }, 2000);
    } catch (e) {
      copyBtn.textContent = '✗ コピー失敗';
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.textContent = '📋 コピー';
      }, 2000);
    }
  });
}

// ====== チェックリスト折りたたみ ======
function initChecklistCollapse() {
  const header = document.getElementById('checklist-header');
  const body = document.getElementById('checklist-body');
  const icon = document.getElementById('checklist-icon');
  if (!header || !body || !icon) return;

  header.addEventListener('click', () => {
    const expanded = body.style.display !== 'none';
    body.style.display = expanded ? 'none' : 'block';
    icon.classList.toggle('expanded', !expanded);
  });
}

// ====== 表示 ======
function displayResult(result) {
  if (!result || !result.hasSelection) {
    lastResult = null;
    setSyncBadge(false);
    showStatus('テキストを選択・貼り付け・アップロードしてください');
    return;
  }

  lastResult = result;
  setSyncBadge(true);
  document.getElementById('status').style.display = 'none';

  renderCount(result);
  applyFeatureView();
}

function renderCount(result) {
  document.getElementById('counted-length').textContent =
    result.countedLength.toLocaleString();
  document.getElementById('original-count').textContent =
    result.originalCount.toLocaleString();
  document.getElementById('excluded-count').textContent =
    result.excludedCount.toLocaleString();

  const rulesList = document.getElementById('applied-rules');
  rulesList.innerHTML = '';
  addRuleItem(rulesList, 'スペース・改行・タブを除外');
  (result.appliedRules || []).forEach(rule => addRuleItem(rulesList, rule));

  const warningsSection = document.getElementById('warnings-section');
  const warningsList = document.getElementById('warnings-list');
  warningsList.innerHTML = '';
  if (result.warnings && result.warnings.length > 0) {
    warningsSection.style.display = 'block';
    result.warnings.forEach(w => {
      const li = document.createElement('li');
      li.textContent = w;
      warningsList.appendChild(li);
    });
  } else {
    warningsSection.style.display = 'none';
  }

  const preview = document.getElementById('preview');
  preview.textContent = result.previewText || '（カウント対象テキストなし）';
}

// ====== 校閲チェック描画 ======
function renderProofread(result) {
  if (!window.Proofreading) return;

  const text = (result && result.rawText) || '';

  window.Proofreading.loadRules().then(rules => {
    const errorBox = document.getElementById('proofread-error');
    const errorMsg = document.getElementById('proofread-error-msg');
    const loadErr = window.Proofreading.getLoadError();
    if (loadErr) {
      errorBox.style.display = 'block';
      errorMsg.textContent = String(loadErr.message || loadErr);
    } else {
      errorBox.style.display = 'none';
    }

    const { detectionCount, matched, manual, skipped } =
      window.Proofreading.checkText(text, rules);
    if (!loadErr && skipped.length > 0) {
      errorBox.style.display = 'block';
      errorMsg.textContent = window.Proofreading.describeSkipped(skipped);
    }

    const countEl = document.getElementById('proofread-count');
    countEl.textContent = loadErr ? '—' : detectionCount.toLocaleString();
    countEl.classList.toggle('has-detection', detectionCount > 0);

    renderMatched(matched);
    // 読み込み失敗を「問題なし」と見せない
    if (loadErr) document.getElementById('proofread-empty').style.display = 'none';
    renderProofreadSource(text, matched);
    renderManual(manual);
  });
}

// source_tab → CSSクラス名
function sourceTabClass(sourceTab) {
  switch (sourceTab) {
    case 'ルール校正': return 'source-tab-rule-correction';
    case 'ルール推敲': return 'source-tab-rule-refine';
    case 'ルール推敲カテゴリ': return 'source-tab-rule-category';
    case 'チェックリスト': return 'source-tab-checklist';
    default: return 'source-tab-checklist';
  }
}

function renderMatched(matched) {
  const section = document.getElementById('proofread-matched-section');
  const container = document.getElementById('proofread-matched');
  const empty = document.getElementById('proofread-empty');
  container.innerHTML = '';

  if (!matched || matched.length === 0) {
    section.style.display = 'none';
    empty.style.display = 'block';
    return;
  }

  section.style.display = 'block';
  empty.style.display = 'none';

  const groups = window.Proofreading.groupByCategory(matched, item => item.rule.category);
  groups.forEach(group => {
    const block = document.createElement('div');
    block.className = 'proofread-category';

    const title = document.createElement('div');
    title.className = 'proofread-category-title';
    title.textContent = group.category;
    block.appendChild(title);

    group.items.forEach(item => {
      block.appendChild(buildRuleCard(item.rule, item.occurrences));
    });

    container.appendChild(block);
  });
}

function buildRuleCard(rule, occurrences) {
  const card = document.createElement('div');
  card.className = 'proofread-rule';

  const head = document.createElement('div');
  head.className = 'proofread-rule-head';

  // severityバッジ
  const sev = rule.severity || 'info';
  const badge = document.createElement('span');
  badge.className = 'severity-badge severity-' + sev;
  badge.textContent = sev.toUpperCase();
  head.appendChild(badge);

  // source_tabバッジ（ルール校正 / ルール推敲 / ルール推敲カテゴリ / チェックリスト）
  if (rule.sourceTab) {
    const stb = document.createElement('span');
    stb.className = 'source-tab-badge ' + sourceTabClass(rule.sourceTab);
    stb.textContent = rule.sourceTab;
    head.appendChild(stb);
  }

  // detection_typeタグ
  if (rule.detectionType) {
    const dt = document.createElement('span');
    dt.className = 'detection-type-tag';
    dt.textContent = rule.detectionType;
    head.appendChild(dt);
  }

  // タイトル
  const title = document.createElement('span');
  title.className = 'proofread-rule-title';
  title.textContent = rule.title || rule.id;
  head.appendChild(title);

  card.appendChild(head);

  // 該当箇所チップ
  if (occurrences && occurrences.length > 0) {
    const matchRow = document.createElement('div');
    matchRow.className = 'proofread-rule-matches';
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = '該当箇所 (' + occurrences.length + '):';
    matchRow.appendChild(label);
    occurrences.forEach((occ, idx) => {
      const chip = document.createElement('span');
      const kindCls = (occ.kind === 'sentence') ? ' kind-sentence' : ' kind-span';
      chip.className = 'match-chip' + kindCls;
      // sentenceは文冒頭20文字に省略、spanはマッチテキストをそのまま
      const display = (occ.kind === 'sentence')
        ? (occ.text.length > 20 ? occ.text.slice(0, 20) + '…' : occ.text)
        : occ.text;
      chip.textContent = display + ' #' + (idx + 1);
      chip.dataset.matchId = occ.id;
      chip.dataset.kind = occ.kind || 'span';
      chip.dataset.keyword = occ.keyword;
      chip.title = (occ.before || '') + '【' + occ.text + '】' + (occ.after || '');
      chip.addEventListener('click', () => jumpToMatch(occ));
      matchRow.appendChild(chip);
    });
    card.appendChild(matchRow);
  }

  // 改善案（推奨ワード）
  if (rule.recommended) {
    const rec = document.createElement('div');
    rec.className = 'proofread-rule-recommend';
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = '改善案:';
    rec.appendChild(label);
    rec.appendChild(document.createTextNode(rule.recommended));
    card.appendChild(rec);
  }

  // 推奨コメント（短文）
  const shortMsg = rule.message || rule.basicComment || rule.basic_comment;
  if (shortMsg && shortMsg !== rule.recommended) {
    const comment = document.createElement('div');
    comment.className = 'proofread-rule-comment';
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = '推奨コメント:';
    comment.appendChild(label);
    comment.appendChild(document.createTextNode(shortMsg));
    card.appendChild(comment);
  }

  // 補足説明
  if (rule.description) {
    const desc = document.createElement('div');
    desc.className = 'proofread-rule-desc';
    desc.textContent = rule.description;
    card.appendChild(desc);
  }

  return card;
}

// 校閲対象テキストを描画し、occurrencesをハイライト（sentenceは背景外側、spanは内側に重ね描画）
function renderProofreadSource(text, matched) {
  const section = document.getElementById('proofread-source-section');
  const container = document.getElementById('proofread-source');
  if (!section || !container) return;

  container.innerHTML = '';

  if (!text || !matched || matched.length === 0) {
    section.style.display = 'none';
    return;
  }

  const all = [];
  matched.forEach(m => m.occurrences.forEach(occ => all.push(occ)));

  // sentence / spanをそれぞれ独立に文字位置マップへ書き込む
  const sentenceAt = new Array(text.length + 1).fill(null);
  const spanAt = new Array(text.length + 1).fill(null);

  const sentenceOccs = all.filter(o => o.kind === 'sentence');
  // sentenceは短い範囲を優先（複数文ルールの重なりで内側のものが視認できるように）
  sentenceOccs.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  sentenceOccs.forEach(o => {
    for (let i = o.start; i < o.end; i++) {
      if (!sentenceAt[i]) sentenceAt[i] = o;
    }
  });

  const spanOccs = all.filter(o => o.kind !== 'sentence');
  // spanは先勝ち（既存挙動と同等）
  spanOccs.sort((a, b) => a.start - b.start || b.end - a.end);
  spanOccs.forEach(o => {
    for (let i = o.start; i < o.end; i++) {
      if (!spanAt[i]) spanAt[i] = o;
    }
  });

  // 文字を線形に走査し、同じ (sentenceId, spanId) が続く区間ごとにDOMを作る
  let pos = 0;
  while (pos < text.length) {
    const curSent = sentenceAt[pos];
    const curSpan = spanAt[pos];
    let end = pos + 1;
    while (end < text.length && sentenceAt[end] === curSent && spanAt[end] === curSpan) end++;
    const segText = text.slice(pos, end);

    let leaf = document.createTextNode(segText);
    if (curSpan) {
      const el = document.createElement('span');
      el.className = 'hl kind-span';
      el.dataset.matchId = curSpan.id;
      el.appendChild(leaf);
      el.addEventListener('click', (ev) => { ev.stopPropagation(); jumpToMatch(curSpan); });
      leaf = el;
    }
    if (curSent) {
      const el = document.createElement('span');
      el.className = 'hl kind-sentence';
      el.dataset.matchId = curSent.id;
      el.appendChild(leaf);
      el.addEventListener('click', (ev) => {
        // 内側spanのクリックはspanが処理。sentence要素自体のクリック時のみジャンプ
        if (ev.target === el || (ev.target.parentElement === el && !ev.target.classList.contains('kind-span'))) {
          jumpToMatch(curSent);
        }
      });
      leaf = el;
    }
    container.appendChild(leaf);
    pos = end;
  }

  section.style.display = 'block';
}

let activeMatchClearTimer = null;

function jumpToMatch(occ) {
  // 1) 校閲ペイン内のハイライトへスクロール＆強調
  const span = document.querySelector('.proofread-source .hl[data-match-id="' + occ.id + '"]');
  document.querySelectorAll('.proofread-source .hl.active').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.match-chip.active').forEach(el => el.classList.remove('active'));

  if (span) {
    span.classList.add('active');
    span.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  const chip = document.querySelector('.match-chip[data-match-id="' + occ.id + '"]');
  if (chip) chip.classList.add('active');

  if (activeMatchClearTimer) clearTimeout(activeMatchClearTimer);
  activeMatchClearTimer = setTimeout(() => {
    if (span) span.classList.remove('active');
    if (chip) chip.classList.remove('active');
  }, 2500);

  // 2) 自動タブの場合はページ本文側にもジャンプ要求
  const autoTabActive = document.getElementById('tab-auto')?.classList.contains('active');
  if (autoTabActive) {
    requestPageHighlight(occ);
  }
}

function requestPageHighlight(occ) {
  if (!lastResult || !lastResult.rawText) return;
  const text = lastResult.rawText;
  const isSentence = occ.kind === 'sentence';

  // 検索キー：spanはそのまま、sentenceは空白を畳んだ冒頭プレフィックス（content.js側でさらに正規化）
  const key = occ.keyword;
  if (!key) return;

  // 同一キーワードのうち何番目か（rawText上で算出）
  let nth = 0;
  let from = 0;
  while (from <= text.length) {
    const idx = text.indexOf(key, from);
    if (idx === -1) break;
    if (idx === occ.start) break;
    nth += 1;
    from = idx + key.length;
  }

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs || !tabs[0]) return;
    chrome.tabs.sendMessage(
      tabs[0].id,
      {
        action: 'highlightInPage',
        keyword: key,
        occurrenceIndex: nth,
        allowCrossNode: isSentence
      },
      () => { void chrome.runtime.lastError; }
    );
  });
}

function renderManual(manual) {
  const container = document.getElementById('checklist-body');
  const countBadge = document.getElementById('manual-count');
  container.innerHTML = '';

  const count = manual ? manual.length : 0;
  if (countBadge) countBadge.textContent = String(count);

  if (!manual || manual.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-message';
    empty.textContent = '手動チェック項目は登録されていません';
    container.appendChild(empty);
    return;
  }

  const groups = window.Proofreading.groupByCategory(manual, r => r.category);
  groups.forEach(group => {
    const block = document.createElement('div');
    block.className = 'checklist-category';

    const title = document.createElement('div');
    title.className = 'checklist-category-title';
    title.textContent = group.category;
    block.appendChild(title);

    group.items.forEach(rule => {
      const item = document.createElement('div');
      item.className = 'checklist-item';
      item.textContent = rule.title || rule.id;
      item.title = rule.description || '';
      block.appendChild(item);
    });

    container.appendChild(block);
  });
}

function addRuleItem(list, text) {
  const li = document.createElement('li');
  li.textContent = text;
  list.appendChild(li);
}

function showStatus(message) {
  document.getElementById('status').textContent = message;
  document.getElementById('status').style.display = 'block';
  document.getElementById('results').style.display = 'none';
  document.getElementById('proofread-pane').style.display = 'none';
}

function setSyncBadge(active) {
  const badge = document.getElementById('sync-badge');
  if (active) {
    badge.textContent = '同期中';
    badge.className = 'sync-badge sync-active';
  } else {
    badge.textContent = '待機中';
    badge.className = 'sync-badge sync-waiting';
  }
}
