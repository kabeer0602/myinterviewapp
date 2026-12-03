const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function extractScript(htmlFile) {
  const html = fs.readFileSync(path.join(ROOT, htmlFile), 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  if (!match) throw new Error(`No <script> tag found in ${htmlFile}`);
  return match[1];
}

// Lightweight DOM Element mock supporting ids, values, classList, events, innerHTML
function createMockDom(elementSpecs) {
  const elements = {};
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...cls) => cls.forEach(c => set.add(c)),
      remove: (...cls) => cls.forEach(c => set.delete(c)),
      toggle: (c) => {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      },
      contains: (c) => set.has(c),
      toArray: () => [...set]
    };
  };

  for (const [id, spec] of Object.entries(elementSpecs)) {
    const listeners = {};
    const el = {
      id,
      tagName: (spec.tag || 'DIV').toUpperCase(),
      value: spec.value ?? '',
      textContent: spec.textContent ?? '',
      innerHTML: spec.innerHTML ?? '',
      innerText: spec.innerText ?? '',
      scrollTop: 0,
      scrollHeight: 100,
      style: {},
      options: spec.options || [],
      classList: makeClassList(),
      blurred: false,
      focused: false,
      children: [],
      appendChild(child) {
        this.children.push(child);
        if (child.tagName === 'OPTION') {
          this.options.push(child);
          if (!this.value && this.options.length === 1) this.value = child.value;
        }
        return child;
      },
      addEventListener(type, fn) {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      dispatch(type, event = {}) {
        (listeners[type] || []).forEach(fn => fn.call(el, event));
      },
      click() {
        this.dispatch('click', {});
      },
      focus() {
        this.focused = true;
        doc.activeElement = el;
      },
      blur() {
        this.blurred = true;
        if (doc.activeElement === el) doc.activeElement = { tagName: 'BODY' };
      }
    };
    Object.defineProperty(el, 'innerHTML', {
      get() { return this._innerHTML || ''; },
      set(v) {
        this._innerHTML = String(v);
        if (el.tagName === 'SELECT' && v === '') {
          el.options = [];
          el.value = '';
        }
      }
    });
    el._innerHTML = spec.innerHTML ?? '';
    elements[id] = el;
  }

  const doc = {
    body: { classList: makeClassList() },
    activeElement: { tagName: 'BODY' },
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      value: '',
      textContent: ''
    })
  };

  return { doc, elements };
}

function createWindowHarness(htmlFile, extraGlobals = {}) {
  const { doc, elements } = createMockDom(extraGlobals.elementSpecs || {});
  const windowListeners = {};
  const ipcListeners = {};
  const sentIpc = [];
  const storage = { ...(extraGlobals.initialStorage || {}) };

  const localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
    setItem: (k, v) => { storage[k] = String(v); },
    removeItem: (k) => { delete storage[k]; },
    _dump: () => ({ ...storage })
  };

  const ipcRenderer = {
    send: (ch, data) => {
      sentIpc.push({ ch, data });
      if (extraGlobals.onIpcSend) extraGlobals.onIpcSend(ch, data);
    },
    on: (ch, fn) => {
      if (!ipcListeners[ch]) ipcListeners[ch] = [];
      ipcListeners[ch].push(fn);
    },
    emitFromMain: (ch, ...args) => {
      (ipcListeners[ch] || []).forEach(fn => fn({}, ...args));
    }
  };

  const clipboardState = { text: '' };
  const electronMock = {
    ipcRenderer,
    clipboard: {
      readText: () => clipboardState.text,
      writeText: (t) => { clipboardState.text = t; }
    }
  };

  let rafId = 1;
  const activeRafs = new Set();

  const context = {
    console,
    setTimeout,
    clearTimeout,
    TextDecoder,
    Blob,
    AbortController: global.AbortController,
    FormData: global.FormData || class FormData {
      constructor() { this.entries = []; }
      append(k, v, n) { this.entries.push([k, v, n]); }
    },
    URL,
    localStorage,
    document: doc,
    navigator: extraGlobals.navigator || {
      clipboard: { writeText: async (t) => { clipboardState.text = t; } },
      mediaDevices: {
        getUserMedia: async () => extraGlobals.mockMicStream(),
        getDisplayMedia: async () => extraGlobals.mockSysStream()
      }
    },
    require: (mod) => {
      if (mod === 'electron') return electronMock;
      return require(mod);
    },
    requestAnimationFrame: (fn) => {
      const id = rafId++;
      activeRafs.add(id);
      return id;
    },
    cancelAnimationFrame: (id) => {
      activeRafs.delete(id);
    },
    fetch: (...args) => extraGlobals.fetch(...args),
    MediaRecorder: extraGlobals.MediaRecorder,
    MediaStream: extraGlobals.MediaStream,
    FileReader: extraGlobals.FileReader,
    AudioContext: extraGlobals.AudioContext,
    addEventListener: (type, fn) => {
      if (!windowListeners[type]) windowListeners[type] = [];
      windowListeners[type].push(fn);
    }
  };
  context.window = context;

  vm.createContext(context);
  const code = extractScript(htmlFile);
  vm.runInContext(code, context, { filename: htmlFile });

  return {
    ctx: context,
    doc,
    elements,
    storage,
    sentIpc,
    clipboardState,
    activeRafs,
    emitIpc: (ch, ...args) => ipcRenderer.emitFromMain(ch, ...args),
    dispatchWindow: (type, evt) => (windowListeners[type] || []).forEach(fn => fn(evt))
  };
}

function makeFakeSSEStream(chunks) {
  let idx = 0;
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined };
            const buf = Buffer.from(chunks[idx++], 'utf8');
            return { done: false, value: new Uint8Array(buf) };
          }
        };
      }
    }
  };
}

function createFakeAudioTrack(ended = false) {
  return { readyState: ended ? 'ended' : 'live', stop() { this.readyState = 'ended'; } };
}

function createFakeStream(audioCount = 1, videoCount = 0) {
  const aTracks = Array.from({ length: audioCount }, () => createFakeAudioTrack(false));
  const vTracks = Array.from({ length: videoCount }, () => createFakeAudioTrack(false));
  return {
    get active() { return aTracks.some(t => t.readyState === 'live'); },
    getAudioTracks: () => aTracks,
    getVideoTracks: () => vTracks
  };
}

function makeControllableAppCluster(overrides = {}) {
  let fetchHandler = overrides.fetch || (async () => ({ ok: true, json: async () => ({ text: 'ok' }) }));
  let micStreamFactory = overrides.micStream || (() => createFakeStream(1, 0));
  let sysStreamFactory = overrides.sysStream || (() => createFakeStream(1, 1));
  const recorderInstances = [];
  let answerWin, questionWin, controlsWin;

  class FakeMediaRecorder {
    constructor(stream, opts) {
      this.stream = stream;
      this.opts = opts;
      this.state = 'inactive';
      this.mimeType = opts?.mimeType || 'audio/webm';
      this.ondataavailable = null;
      this.onstop = null;
      recorderInstances.push(this);
    }
    static isTypeSupported(mime) {
      return mime === 'audio/webm;codecs=opus' || mime === 'audio/webm';
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      const chunk = new Blob([new Uint8Array(overrides.audioBytes ?? 2500).fill(1)], { type: 'audio/webm' });
      if (this.ondataavailable) this.ondataavailable({ data: chunk });
      if (this.onstop) this.onstop();
    }
  }

  class FakeMediaStream {
    constructor(tracks = []) {
      this._tracks = tracks;
    }
    get active() { return this._tracks.some(t => t.readyState === 'live'); }
    getAudioTracks() { return this._tracks.filter(t => t.kind !== 'video'); }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
  }

  class FakeFileReader {
    readAsDataURL(blob) {
      setImmediate(() => {
        if (overrides.failFileReader && this.onerror) {
          this.onerror(new Error('read fail'));
          return;
        }
        this.result = 'data:audio/webm;base64,ZmFrZWF1ZGlv';
        if (this.onloadend) this.onloadend();
      });
    }
  }

  class FakeAudioContext {
    constructor() { this.state = 'running'; }
    createAnalyser() {
      return { fftSize: 64, frequencyBinCount: 32, getByteFrequencyData: (arr) => arr.fill(40) };
    }
    createMediaStreamSource() { return { connect() {} }; }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }

  const relayFromControls = (ch, data) => {
    if (ch === 'sync-data') {
      if (questionWin) questionWin.emitIpc('sync-data', data);
      if (answerWin) answerWin.emitIpc('sync-data', data);
    }
  };

  const relayToControls = (ch, data) => {
    if (ch === 'trigger-record' && controlsWin) controlsWin.emitIpc('trigger-record', data);
    if (ch === 'trigger-stop-record' && controlsWin) controlsWin.emitIpc('trigger-stop-record');
    if (ch === 'request-initial-sync' && controlsWin) controlsWin.emitIpc('request-initial-sync');
    if (ch === 'ask-edited-question' && controlsWin) controlsWin.emitIpc('ask-edited-question', data);
  };

  answerWin = createWindowHarness('answer.html', {
    elementSpecs: {
      contentBody: { tag: 'div' },
      titleText: { tag: 'span', textContent: 'Direct Answer' },
      stackBadge: { tag: 'span', textContent: '🌐 General' },
      recIndicator: { tag: 'div' },
      recStatusText: { tag: 'span', textContent: 'OFF' },
      copyBtn: { tag: 'button', textContent: '📋 Copy' },
      clearBtn: { tag: 'button', textContent: 'Clear' },
      fontDown: { tag: 'button' },
      fontUp: { tag: 'button' }
    },
    onIpcSend: relayToControls
  });

  questionWin = createWindowHarness('question.html', {
    elementSpecs: {
      contentBody: { tag: 'div' },
      titleText: { tag: 'span', textContent: 'Question / Transcript' },
      recIndicator: { tag: 'div' },
      recStatusText: { tag: 'span', textContent: 'OFF' },
      editBtn: { tag: 'button', textContent: '✏️ Edit' },
      editBox: { tag: 'div' },
      questionEditor: { tag: 'textarea', value: '' },
      askEditedBtn: { tag: 'button', textContent: '⚡ Get Answer' },
      cancelEditBtn: { tag: 'button', textContent: 'Cancel' },
      clearBtn: { tag: 'button', textContent: 'Clear' },
      fontDown: { tag: 'button' },
      fontUp: { tag: 'button' }
    },
    onIpcSend: relayToControls
  });

  controlsWin = createWindowHarness('index.html', {
    initialStorage: { openai_api_key: 'test-dummy-openai-key', ...(overrides.initialStorage || {}) },
    elementSpecs: {
      minBtn: { tag: 'button' },
      closeBtn: { tag: 'button' },
      settingsToggle: { tag: 'button' },
      settingsPanel: { tag: 'div' },
      notchToggle: { tag: 'button' },
      codeToggle: { tag: 'button' },
      codePanel: { tag: 'div' },
      codeInput: { tag: 'textarea', value: '' },
      solveCodeBtn: { tag: 'button' },
      pasteClipboardBtn: { tag: 'button' },
      clearAllBtn: { tag: 'button' },
      providerSelect: { tag: 'select', value: 'openai' },
      apiKeyLabel: { tag: 'label' },
      apiKeyInput: { tag: 'input', value: '' },
      baseUrlRow: { tag: 'div' },
      baseUrlInput: { tag: 'input', value: '' },
      modelSelect: { tag: 'select', value: 'gpt-4o-mini' },
      customModelInput: { tag: 'input', value: '' },
      audioSource: { tag: 'select', value: 'system' },
      quickStackSelect: { tag: 'select', value: 'general' },
      settingsStackSelect: { tag: 'select', value: 'general' },
      customStackInput: { tag: 'input', value: '' },
      themeToggleBtn: { tag: 'button', textContent: '☀️ Light' },
      themeSelect: { tag: 'select', value: 'light' },
      saveSettingsBtn: { tag: 'button' },
      saveFeedback: { tag: 'div' },
      pttBtn: { tag: 'button' },
      pttIcon: { tag: 'span', textContent: '🎙️' },
      pttText: { tag: 'span', textContent: 'Alt+I (Interviewer) | Alt+P (Mic)' },
      audioDot: { tag: 'span' },
      audioMeter: { tag: 'div' },
      audioMeterFill: { tag: 'div' }
    },
    onIpcSend: relayFromControls,
    fetch: (...args) => fetchHandler(...args),
    mockMicStream: () => micStreamFactory(),
    mockSysStream: () => sysStreamFactory(),
    MediaRecorder: FakeMediaRecorder,
    MediaStream: FakeMediaStream,
    FileReader: FakeFileReader,
    AudioContext: FakeAudioContext
  });

  return {
    controlsWin,
    answerWin,
    questionWin,
    recorderInstances,
    setFetchHandler(fn) { fetchHandler = fn; },
    setMicFactory(fn) { micStreamFactory = fn; },
    setSysFactory(fn) { sysStreamFactory = fn; },
    setAudioBytes(n) { overrides.audioBytes = n; }
  };
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ❌ FAIL: ${name}\n    `, err);
    }
  }

  console.log('\n🚀 Running GhostCopilot Human Scenario & Bug-Hunt Test Suite...\n');

  await test('Scenario 1: JS Syntax valid across main.js, index.html, answer.html, question.html', async () => {
    new vm.Script(fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8'), { filename: 'main.js' });
    ['index.html', 'answer.html', 'question.html'].forEach(f => {
      new vm.Script(extractScript(f), { filename: f });
    });
  });

  await test('Scenario 2: Initial state sync (Grey OFF indicator, General stack badge, default gpt-4o-mini)', async () => {
    const app = makeControllableAppCluster();
    await new Promise(r => setTimeout(r, 650));
    assert.strictEqual(app.answerWin.elements.recIndicator.classList.contains('active'), false);
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'OFF');
    assert.strictEqual(app.questionWin.elements.recStatusText.textContent, 'OFF');
    assert.ok(app.answerWin.elements.stackBadge.textContent.includes('General'));
    assert.strictEqual(app.controlsWin.elements.modelSelect.value, 'gpt-4o-mini');
  });

  await test('Scenario 3: Recording lifecycle Alt+I turns indicator GREEN (REC ON) and stop turns GREY (OFF)', async () => {
    let seenTranscriptUrl = null;
    const app = makeControllableAppCluster({
      fetch: async (url) => {
        if (url.includes('audio/transcriptions')) {
          seenTranscriptUrl = url;
          return { ok: true, json: async () => ({ text: 'What is LangChain?' }) };
        }
        return makeFakeSSEStream([
          'data: {"choices":[{"delta":{"content":"LangChain helps you connect AI models with tools and your own data.\\n"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"- It lets you chain multiple steps cleanly.\\n- It makes adding memory or document search easy."}}]}\n\n',
          'data: [DONE]\n\n'
        ]);
      }
    });

    await app.controlsWin.ctx.startRecording('system');
    assert.strictEqual(app.answerWin.elements.recIndicator.classList.contains('active'), true, 'Answer badge must be green');
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'REC ON');
    assert.strictEqual(app.questionWin.elements.recIndicator.classList.contains('active'), true, 'Question badge must be green');

    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));

    assert.strictEqual(app.answerWin.elements.recIndicator.classList.contains('active'), false, 'Answer badge must turn grey when stopped');
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'OFF');
    assert.strictEqual(app.questionWin.elements.recStatusText.textContent, 'OFF');
    assert.ok(seenTranscriptUrl && seenTranscriptUrl.includes('transcriptions'));

    const answerHtml = app.answerWin.elements.contentBody.innerHTML;
    assert.ok(answerHtml.includes('LangChain helps you connect AI models'), 'Simple English explanation rendered');
    assert.ok(answerHtml.includes('<br>• It lets you chain'), 'Dash bullet rendered as crisp bullet');
    assert.ok(!answerHtml.includes('<pre><code>'), 'Must NOT contain unwanted code blocks');
  });

  await test('Scenario 4: Unwanted example code blocked BOTH mid-stream (unclosed backticks) AND on final chunk', async () => {
    const app = makeControllableAppCluster();
    const q = 'What is LangChain?';

    // Chunk 1: explanation
    app.controlsWin.ctx.broadcastStream('LangChain connects LLMs to external data.\n', true, 'system', q);
    // Chunk 2: AI starts hallucinating lead-in and UNCLOSED code block mid-stream!
    app.controlsWin.ctx.broadcastStream(
      'LangChain connects LLMs to external data.\nExample code to use LangChain might look like this:\n```python\nfrom langchain import LLMChain',
      true,
      'system',
      q
    );
    const midStreamHtml = app.answerWin.elements.contentBody.innerHTML;
    assert.ok(!midStreamHtml.includes('LLMChain'), 'Must suppress unclosed code while streaming!');
    assert.ok(!midStreamHtml.includes('Example code to use LangChain'), 'Must suppress Example code lead-in!');

    // Final chunk: complete closed code block
    app.controlsWin.ctx.broadcastStream(
      'LangChain connects LLMs to external data.\nExample code to use LangChain might look like this:\n```python\nfrom langchain import LLMChain\n```\n- Easy to build chains.',
      false,
      'system',
      q
    );
    const finalHtml = app.answerWin.elements.contentBody.innerHTML;
    assert.ok(!finalHtml.includes('<pre>'), 'Must suppress final code block on conceptual question');
    assert.ok(!finalHtml.includes('LLMChain'), 'Must strip Python example code completely');
    assert.ok(finalHtml.includes('• Easy to build chains.'), 'Must keep verbal bullet point');
  });

  await test('Scenario 5: Anthropic provider + saved custom key + Whisper + Haiku SSE streaming (No Gemini key false error)', async () => {
    const fetchCalls = [];
    const app = makeControllableAppCluster({
      fetch: async (url, init) => {
        fetchCalls.push({ url, headers: init.headers, body: init.body });
        if (url.includes('openai.com/v1/audio/transcriptions')) {
          return { ok: true, json: async () => ({ text: 'Event loop kya hota hai?' }) };
        }
        return makeFakeSSEStream([
          'data: {"delta":{"text":"The event loop lets JavaScript handle tasks without blocking."}}\n\n',
          'data: {"delta":{"text":"\\n- It picks up finished async callbacks when the main stack is free."}}\n\n'
        ]);
      }
    });

    // Switch provider to Anthropic, type custom Haiku key, click Save Settings
    app.controlsWin.elements.providerSelect.value = 'anthropic';
    app.controlsWin.elements.providerSelect.dispatch('change');
    app.controlsWin.elements.apiKeyInput.value = 'sk-ant-test-key-123';
    app.controlsWin.elements.saveSettingsBtn.click();

    // Verify saved to localStorage
    assert.strictEqual(app.controlsWin.storage['ai_provider'], 'anthropic');
    assert.strictEqual(app.controlsWin.storage['anthropic_api_key'], 'sk-ant-test-key-123');

    // Now start Mic recording (Alt+P) - must succeed using Anthropic key without asking for Gemini key!
    await app.controlsWin.ctx.startRecording('mic');
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'REC ON');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));

    const claudeCall = fetchCalls.find(c => c.url.includes('anthropic.com/v1/messages'));
    assert.ok(claudeCall, 'Should have called Anthropic API');
    assert.strictEqual(claudeCall.headers['x-api-key'], 'sk-ant-test-key-123');
    const bodyObj = JSON.parse(claudeCall.body);
    assert.ok(bodyObj.system.includes('Senior Software Engineer'), 'Uses Senior Software Engineer persona');
    assert.ok(bodyObj.system.includes('Hindi or Hinglish, always respond in English'), 'Enforces English response rule');
    assert.ok(bodyObj.max_tokens >= 500, 'Provides ample tokens for 100-180 word answers without truncation');
    assert.ok(app.answerWin.elements.contentBody.innerHTML.includes('event loop lets JavaScript'));
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'OFF');
  });

  await test('Scenario 6: Rapid double-tap Alt+I while async mic permission is awaiting cancels cleanly (no stuck recording)', async () => {
    let resolveMic;
    const app = makeControllableAppCluster({
      sysStream: () => new Promise(res => { resolveMic = () => res(createFakeStream(1, 1)); }),
      micStream: () => new Promise(res => { resolveMic = () => res(createFakeStream(1, 0)); })
    });

    // Trigger toggleRecording (starts async permission await)
    const startPromise = app.controlsWin.ctx.toggleRecording('mic');
    // Immediately press Alt+P again BEFORE permission resolves!
    app.controlsWin.ctx.toggleRecording('mic');
    // Resolve permission
    resolveMic();
    await startPromise;

    assert.strictEqual(app.recorderInstances.length, 0, 'MediaRecorder should NEVER start after cancellation');
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'OFF', 'Indicator must be grey OFF');
    assert.strictEqual(app.answerWin.elements.recIndicator.classList.contains('active'), false);
  });

  await test('Scenario 7: User holds "I" inside Answer window then clicks outside (window blur) -> auto stops & resets to OFF', async () => {
    const app = makeControllableAppCluster({ audioBytes: 400 }); // short tap -> immediate reset
    app.answerWin.dispatchWindow('mouseenter'); // triggers focus request
    app.answerWin.dispatchWindow('keydown', { key: 'i', repeat: false });
    await new Promise(r => setTimeout(r, 10));
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'REC ON');

    // User clicks outside into Chrome before releasing 'I' (blur fires on answerWin)
    app.answerWin.dispatchWindow('blur');
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'OFF', 'Recording must stop on blur to prevent stuck hold');
  });

  await test('Scenario 8: Mid-session Tech Stack switch updates Answer badge & blurs select dropdown cleanly', async () => {
    const app = makeControllableAppCluster();
    app.controlsWin.elements.quickStackSelect.focus();
    app.controlsWin.elements.quickStackSelect.value = 'python';
    app.controlsWin.elements.quickStackSelect.dispatch('change');

    assert.strictEqual(app.controlsWin.elements.quickStackSelect.blurred, true, 'Select must blur so pressing P does not hijack dropdown');
    assert.strictEqual(app.controlsWin.elements.settingsStackSelect.value, 'python');
    assert.strictEqual(app.answerWin.elements.stackBadge.textContent, '🐍 Python');
    const prompt = app.controlsWin.ctx.getAudioPrompt('system');
    assert.ok(prompt.includes('SELECTED TECH STACK: Python'), 'Prompt injects selected tech stack cleanly');
    assert.ok(prompt.includes('### 11. System Design and Architecture Questions'), 'Includes full structured interview guidelines');
  });

  await test('Scenario 9: Explicit spoken code request vs Code Solver (Alt+C) XSS HTML escaping', async () => {
    const app = makeControllableAppCluster({
      fetch: async () => makeFakeSSEStream([
        'data: {"choices":[{"delta":{"content":"```cpp\\nstd::vector<int> v;\\nif (a < b && c > d) return v;\\n```\\n- Use a vector safely."}}]}\n\n'
      ])
    });

    // Alt+C code problem with C++ templates & angle brackets
    app.controlsWin.clipboardState.text = 'vector<int> solve(vector<int>& nums) { return nums; }';
    app.controlsWin.emitIpc('solve-clipboard-code');
    await new Promise(r => setTimeout(r, 30));

    const html = app.answerWin.elements.contentBody.innerHTML;
    assert.ok(html.includes('<pre><code>'), 'Alt+C Code Solver MUST preserve code block (recMode="code")!');
    assert.ok(html.includes('std::vector&lt;int&gt; v;'), 'Angle brackets inside code must be HTML-escaped!');
    assert.ok(html.includes('a &lt; b &amp;&amp; c &gt; d'), 'Comparison operators must be HTML-escaped!');
    assert.ok(html.includes('• Use a vector safely.'), 'Bullet preserved');

    // Explicit oral code request
    assert.strictEqual(app.controlsWin.ctx.isExplicitCodeQuestion('Write a Python function to reverse a list'), true);
    assert.strictEqual(app.controlsWin.ctx.isExplicitCodeQuestion('How do we implement caching in production?'), false);
    assert.strictEqual(app.controlsWin.ctx.isExplicitCodeQuestion('What is Python?'), false);
  });

  await test('Scenario 10: Fragmented CRLF SSE chunks + trailing final chunk without newline parsed completely', async () => {
    const app = makeControllableAppCluster({
      fetch: async () => makeFakeSSEStream([
        'data: {"choices":[{"delta":{"content":"Hello "}}]}\r\n',
        'data: {"choices":[{"delta":{"content":"simple "}}]}\n',
        'data: {"choices":[{"delta":{"content":"world!"}}]}' // NO trailing \n!
      ])
    });
    const res = await app.controlsWin.ctx.fetch('dummy');
    const finalAcc = await app.controlsWin.ctx.readSSEStream(
      res,
      (p) => p.choices?.[0]?.delta?.content,
      () => {}
    );
    assert.strictEqual(finalAcc, 'Hello simple world!', 'Trailing SSE line without newline must not be dropped!');
  });

  await test('Scenario 11: Gemini model fallback (404 -> working model) + Question window not spammed on every token', async () => {
    let qRenderCount = 0;
    const app = makeControllableAppCluster({
      initialStorage: { ai_provider: 'gemini', gemini_api_key: 'fake-gemini-key' },
      fetch: async (url) => {
        if (url.includes('gemini-3.5-flash-lite')) {
          return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({ error: { message: 'Model not found' } }) };
        }
        return makeFakeSSEStream([
          'data: {"candidates":[{"content":{"parts":[{"text":"**Transcript:** What is Redis?\\n\\n**Spoken Answer:** Redis is an "}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"in-memory key-value store."}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"\\n- Used for fast caching."}]}}]}\n\n'
        ]);
      }
    });

    // Spy on questionWin innerHTML sets after recording stops
    const origDesc = Object.getOwnPropertyDescriptor(app.questionWin.elements.contentBody, 'innerHTML');
    Object.defineProperty(app.questionWin.elements.contentBody, 'innerHTML', {
      get: origDesc.get,
      set(v) {
        if (String(v).includes('What is Redis?')) qRenderCount++;
        origDesc.set.call(this, v);
      }
    });

    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 40));

    assert.strictEqual(qRenderCount, 1, 'Question window should render qText ONCE, not repeat per answer token');
    const aHtml = app.answerWin.elements.contentBody.innerHTML;
    assert.ok(!aHtml.includes('Spoken Answer'), 'Header label stripped');
    assert.ok(!aHtml.includes('Transcript'), 'Transcript stripped from answer window');
    assert.ok(aHtml.includes('Redis is an in-memory key-value store.'));
    assert.ok(aHtml.includes('• Used for fast caching.'));
  });

  await test('Scenario 12: Zero-stream Audio Error / No-Track / FileReader Error cleanly reset indicator to GREY (OFF)', async () => {
    const app = makeControllableAppCluster({
      sysStream: () => createFakeStream(0, 1), // 0 audio tracks!
      micStream: () => createFakeStream(0, 0)
    });
    await app.controlsWin.ctx.startRecording('system');
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'OFF');
    assert.ok(app.answerWin.elements.contentBody.innerHTML.includes('Audio Error'));
    assert.strictEqual(app.controlsWin.elements.pttBtn.classList.contains('recording'), false);
    assert.strictEqual(app.controlsWin.activeRafs.size, 0, 'No dangling animation frame loops on idle/error');
  });

  await test('Scenario 13: XSS sanitization on statusText & qText prevents tag injection', async () => {
    const app = makeControllableAppCluster();
    app.answerWin.emitIpc('sync-data', { statusText: 'Error: <script>alert(1)</script>' });
    assert.ok(app.answerWin.elements.contentBody.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    app.questionWin.emitIpc('sync-data', { qText: '<img src=x onerror=alert(1)>', isUser: false });
    assert.ok(app.questionWin.elements.contentBody.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
  });

  await test('Scenario 14: main.js boots cleanly on BOTH win32 and darwin (Mac) with stealth, tray, & shortcuts', async () => {
    for (const platform of ['win32', 'darwin']) {
      const createdWindows = [];
      const registeredShortcuts = {};
      let dockHidden = false;
      let trayTitle = '';
      let trayBitmapEmpty = true;

      class MockBrowserWindow {
        constructor(opts) {
          this.opts = opts;
          this.contentProtected = false;
          this.alwaysOnTop = false;
          this.visibleAllSpaces = false;
          this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
          this._visible = true;
          this.webContents = { send: () => {} };
          this.handlers = {};
          createdWindows.push(this);
        }
        static fromWebContents() { return createdWindows[0]; }
        static getAllWindows() { return createdWindows; }
        loadFile(f) { this.file = f; }
        setContentProtection(v) { this.contentProtected = v; }
        setAlwaysOnTop(v) { this.alwaysOnTop = v; }
        setVisibleOnAllWorkspaces(v) { this.visibleAllSpaces = v; }
        setBounds(b) { this.bounds = b; }
        isDestroyed() { return false; }
        isFocused() { return false; }
        focus() {}
        isVisible() { return this._visible; }
        hide() { this._visible = false; }
        show() { this._visible = true; }
        on(ev, fn) { this.handlers[ev] = fn; }
      }

      const appEvents = {};
      const electronMainMock = {
        app: {
          dock: { hide: () => { dockHidden = true; } },
          whenReady: () => Promise.resolve(),
          on: (ev, fn) => { appEvents[ev] = fn; },
          quit: () => {}
        },
        BrowserWindow: MockBrowserWindow,
        ipcMain: { on: () => {} },
        globalShortcut: {
          register: (acc, fn) => { registeredShortcuts[acc] = fn; return true; },
          unregisterAll: () => {}
        },
        Tray: class {
          setTitle(t) { trayTitle = t; }
          setToolTip() {}
          setContextMenu() {}
        },
        Menu: { buildFromTemplate: (t) => t },
        nativeImage: {
          createFromBitmap: (buf, dims) => {
            trayBitmapEmpty = buf.length === 0 || !dims;
            return { buf, dims };
          }
        },
        desktopCapturer: { getSources: async () => [{ id: 'screen:0' }] },
        session: { defaultSession: { setDisplayMediaRequestHandler: () => {} } },
        screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) }
      };

      const mainCtx = {
        require: (m) => (m === 'electron' ? electronMainMock : require(m)),
        process: { ...process, platform },
        Buffer,
        console
      };
      vm.createContext(mainCtx);
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8'), mainCtx, { filename: 'main.js' });
      await new Promise(r => setTimeout(r, 10));

      assert.strictEqual(createdWindows.length, 3, `${platform}: Must create 3 floating windows`);
      assert.ok(createdWindows.every(w => w.contentProtected && w.alwaysOnTop), `${platform}: Stealth flags set on all windows`);
      assert.strictEqual(trayBitmapEmpty, false, `${platform}: Tray icon bitmap generated`);

      if (platform === 'win32') {
        assert.ok(createdWindows.every(w => w.opts.type === 'toolbar'), 'win32 uses toolbar window type');
      } else {
        assert.strictEqual(dockHidden, true, 'darwin hides Dock icon');
        assert.ok(createdWindows.every(w => w.opts.type === undefined && w.visibleAllSpaces), 'darwin omits win toolbar & enables full-screen space overlay');
        assert.strictEqual(trayTitle, '👻', 'darwin sets menu bar emoji title');
      }

      ['CommandOrControl+Shift+H', 'Alt+I', 'Alt+R', 'Alt+C', 'Alt+N', 'Alt+P', 'CommandOrControl+Shift+Q'].forEach(acc => {
        assert.ok(registeredShortcuts[acc], `${platform}: Shortcut ${acc} registered`);
      });

      // Test Alt+N notch snap
      registeredShortcuts['Alt+N']();
      assert.strictEqual(createdWindows[0].bounds.x, Math.round((1920 - 460) / 2), 'Alt+N snaps Answer window to top center');

      // Test Ctrl+Shift+H toggle hide/show
      registeredShortcuts['CommandOrControl+Shift+H']();
      assert.ok(createdWindows.every(w => !w.isVisible()), 'Ctrl+Shift+H hides all 3 windows');
      registeredShortcuts['CommandOrControl+Shift+H']();
      assert.ok(createdWindows.every(w => w.isVisible()), 'Ctrl+Shift+H shows all 3 windows back');
    }
  });

  await test('Scenario 15: Stale SSE stream aborted when user interrupts with next question (Alt+I)', async () => {
    let releaseSlowChunk;
    const app = makeControllableAppCluster({
      fetch: async (url, init) => {
        if (url.includes('audio/transcriptions')) {
          return { ok: true, json: async () => ({ text: 'First question' }) };
        }
        let chunkIdx = 0;
        return {
          ok: true,
          body: {
            getReader: () => ({
              async cancel() {},
              async read() {
                if (chunkIdx === 0) {
                  chunkIdx++;
                  return { done: false, value: new Uint8Array(Buffer.from('data: {"choices":[{"delta":{"content":"First chunk"}}]}\n\n')) };
                }
                await new Promise(res => { releaseSlowChunk = res; });
                if (init.signal?.aborted) {
                  const e = new Error('Aborted');
                  e.name = 'AbortError';
                  throw e;
                }
                return { done: true, value: undefined };
              }
            })
          }
        };
      }
    });

    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(app.answerWin.elements.contentBody.innerHTML.includes('First chunk'));

    // Interrupt while Question 1 stream is paused/slow and start Question 2!
    await app.controlsWin.ctx.startRecording('system');
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'REC ON', 'Must be green REC ON for Q2');
    assert.strictEqual(app.controlsWin.elements.pttBtn.classList.contains('recording'), true);

    // Release slow stream from Q1 — stale stream MUST NOT overwrite Q2 active recording button!
    if (releaseSlowChunk) releaseSlowChunk();
    await new Promise(r => setTimeout(r, 20));

    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'REC ON', 'Q1 finishing MUST NOT break Q2 active recording indicator!');
    assert.strictEqual(app.controlsWin.elements.pttBtn.classList.contains('recording'), true, 'Q2 recording button must remain active red');
  });

  await test('Scenario 16: Hung API connection triggers timeout & recovers button cleanly', async () => {
    const app = makeControllableAppCluster({
      fetch: (_url, init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })
    });
    // Speed up timeout inside test VM to verify timeout handling
    vm.runInContext('requestTimeoutMs = 40;', app.controlsWin.ctx);

    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 90));

    assert.ok(app.answerWin.elements.contentBody.innerHTML.includes('timed out'), 'Must display friendly timeout message');
    assert.strictEqual(app.controlsWin.elements.pttBtn.classList.contains('streaming'), false, 'Button must unlock after timeout');
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'OFF');
  });

  await test('Scenario 17: Inline backticks containing ** (**kwargs / a ** b) + **bold** safely formatted', async () => {
    const app = makeControllableAppCluster();
    app.controlsWin.ctx.broadcastStream(
      'Use `**kwargs` and `**args` together. This is **very important** for Python.',
      false,
      'system',
      'What are kwargs in Python?'
    );
    const html = app.answerWin.elements.contentBody.innerHTML;
    assert.ok(html.includes('<code>**kwargs</code>'), 'Inner **kwargs code span preserved');
    assert.ok(html.includes('<code>**args</code>'), 'Inner **args code span preserved');
    assert.ok(html.includes('<strong>very important</strong>'), 'Bold markdown preserved without colliding with code spans');
  });

  await test('Scenario 18: Answer popup Copy button writes clean text via Electron clipboard & flips badge', async () => {
    const app = makeControllableAppCluster();
    app.answerWin.elements.contentBody.innerText = 'Direct answer text to copy';
    app.answerWin.elements.copyBtn.click();
    assert.strictEqual(app.answerWin.clipboardState.text, 'Direct answer text to copy');
    assert.strictEqual(app.answerWin.elements.copyBtn.textContent, '✓ Copied');
    assert.strictEqual(app.answerWin.elements.copyBtn.classList.contains('copied'), true);
  });

  await test('Scenario 19: Follow-up conversation context preserved across Q1 -> Q2 and reset on Clear All', async () => {
    const sentMessagesBatches = [];
    let qTurn = 0;
    const app = makeControllableAppCluster({
      fetch: async (url, init) => {
        if (url.includes('audio/transcriptions')) {
          qTurn++;
          return { ok: true, json: async () => ({ text: qTurn === 1 ? 'What is Redis?' : 'Why use it over Memcached?' }) };
        }
        const parsedBody = JSON.parse(init.body);
        sentMessagesBatches.push(parsedBody.messages);
        return makeFakeSSEStream([
          `data: {"choices":[{"delta":{"content":"Answer for turn ${qTurn}."}}]}\n\n`
        ]);
      }
    });

    // Q1
    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));

    // Q2 follow-up: must include Q1 + A1 history in messages!
    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));

    assert.strictEqual(sentMessagesBatches.length, 2);
    assert.strictEqual(sentMessagesBatches[0].length, 2); // system + Q1
    assert.strictEqual(sentMessagesBatches[1].length, 4); // system + Q1 + A1 + Q2
    assert.strictEqual(sentMessagesBatches[1][1].content, 'What is Redis?');
    assert.strictEqual(sentMessagesBatches[1][2].content, 'Answer for turn 1.');

    // Click Clear All -> resets follow-up history cleanly
    app.controlsWin.elements.clearAllBtn.click();
    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));
    assert.strictEqual(sentMessagesBatches[2].length, 2, 'History cleared cleanly after Clear All');
  });

  await test('Scenario 20: Section 6 coding output preserves Approach -> Code -> Complexity order', async () => {
    const app = makeControllableAppCluster();
    const rawCodingOutput = 'We use a hash map to track seen values in one pass.\n```python\ndef two_sum(nums, target):\n    seen = {}\n```\nTime complexity is O(n) and space is O(n).';
    app.controlsWin.ctx.broadcastStream(rawCodingOutput, false, 'code');
    const html = app.answerWin.elements.contentBody.innerHTML;
    const approachIdx = html.indexOf('hash map to track seen values');
    const codeIdx = html.indexOf('<pre><code>def two_sum');
    const complexityIdx = html.indexOf('Time complexity is O(n)');
    assert.ok(approachIdx !== -1 && codeIdx !== -1 && complexityIdx !== -1);
    assert.ok(approachIdx < codeIdx && codeIdx < complexityIdx, 'Must preserve natural Approach -> Code -> Complexity sequence');
  });

  await test('Scenario 21: Dynamic Key-Value format preserves Answer/Solution keys & strips duplicate <br> before kv-key', async () => {
    const app = makeControllableAppCluster();
    const kvText = '**Problem:**\nUsers are seeing 504 timeouts.\n\n**Investigation:**\nFirst check database lock waits.\n\n**Solution:**\nAdd a composite index and connection pooling.\n\n**Answer:**\nYes, Read Replicas also reduce primary load.';
    app.controlsWin.ctx.broadcastStream(kvText, false, 'system', 'How do you fix database timeouts?');
    const html = app.answerWin.elements.contentBody.innerHTML;

    assert.ok(html.includes('<span class="kv-key">Problem:</span>'), 'Problem key rendered');
    assert.ok(html.includes('<span class="kv-key">Investigation:</span>'), 'Investigation key rendered');
    assert.ok(html.includes('<span class="kv-key">Solution:</span>'), 'Solution key MUST be preserved!');
    assert.ok(html.includes('<span class="kv-key">Answer:</span>'), 'Answer key MUST be preserved!');
    assert.ok(!html.includes('<br><span class="kv-key">'), 'No double gap <br> right before block kv-key');
  });

  await test('Scenario 22: Oral coding response with **Code:** key preserved even without explicit "write code" phrase', async () => {
    const app = makeControllableAppCluster();
    const oralCodingText = '**Approach:**\nUse three pointers to reverse links in one pass.\n\n**Code:**\n```python\ndef rev(head):\n    prev = None\n    return prev\n```\n\n**Complexity:**\nO(n) time and O(1) space.';
    app.controlsWin.ctx.broadcastStream(oralCodingText, false, 'system', 'Reverse a linked list in Python');
    const html = app.answerWin.elements.contentBody.innerHTML;

    assert.ok(html.includes('<span class="kv-key">Approach:</span>'));
    assert.ok(html.includes('<span class="kv-key">Code:</span>'));
    assert.ok(html.includes('<pre><code>def rev(head):'), 'Code block intentionally placed under **Code:** key must be preserved');
    assert.ok(html.includes('<span class="kv-key">Complexity:</span>'));
  });

  await test('Scenario 23: getAudioPrompt includes full Dynamic Key-Value rules & 900 token headroom across providers', async () => {
    let seenOpenAIBody = null;
    const app = makeControllableAppCluster({
      fetch: async (url, init) => {
        if (url.includes('audio/transcriptions')) {
          return { ok: true, json: async () => ({ text: 'Design a URL shortener' }) };
        }
        seenOpenAIBody = JSON.parse(init.body);
        return makeFakeSSEStream([
          'data: {"choices":[{"delta":{"content":"**Requirements:**\\nShorten URLs and redirect fast."}}]}\n\n'
        ]);
      }
    });

    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));

    assert.ok(seenOpenAIBody, 'OpenAI payload sent');
    assert.ok(seenOpenAIBody.max_tokens >= 900, '900+ token limit avoids truncating System Design & Coding answers');
    const sysPrompt = seenOpenAIBody.messages[0].content;
    assert.ok(sysPrompt.includes('### DYNAMIC KEY-VALUE RESPONSE FORMAT'));
    assert.ok(sysPrompt.includes('**Dynamic Key Selection:**'));
    assert.ok(sysPrompt.includes('For system design questions:'));
    assert.ok(sysPrompt.includes('**Adaptive Formatting:**'));
  });

  await test('Scenario 24: Changing stack via Settings + Save Settings updates badge, storage, & locks AI strictly to selected stack', async () => {
    let seenPayload = null;
    const app = makeControllableAppCluster({
      fetch: async (url, init) => {
        if (url.includes('audio/transcriptions')) {
          return { ok: true, json: async () => ({ text: 'How do we handle state management?' }) };
        }
        seenPayload = JSON.parse(init.body);
        return makeFakeSSEStream([
          'data: {"choices":[{"delta":{"content":"**Answer:**\\nIn React, we lift state up or use Context/Redux Toolkit."}}]}\n\n'
        ]);
      }
    });

    app.controlsWin.elements.settingsStackSelect.value = 'react';
    app.controlsWin.elements.saveSettingsBtn.click();

    assert.strictEqual(app.controlsWin.storage['target_stack'], 'react');
    assert.strictEqual(app.controlsWin.elements.quickStackSelect.value, 'react');
    assert.strictEqual(app.answerWin.elements.stackBadge.textContent, '⚛️ React / Next.js');
    assert.ok(app.controlsWin.elements.saveFeedback.textContent.includes('React / Next.js'));

    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));

    assert.ok(seenPayload.messages[0].content.includes('STRICT SELECTED TECH STACK LOCK: REACT / NEXT.JS'));
    const userMsg = seenPayload.messages[seenPayload.messages.length - 1].content;
    assert.ok(userMsg.includes('MANDATORY STACK LOCK — REACT / NEXT.JS'), 'User message enforces selected stack lock on broad questions');
  });

  await test('Scenario 25: Switching stack clears previous-stack Q&A history so old stack never pollutes new stack answers', async () => {
    const sentHistories = [];
    let turn = 0;
    const app = makeControllableAppCluster({
      initialStorage: { target_stack: 'python' },
      fetch: async (url, init) => {
        if (url.includes('audio/transcriptions')) {
          turn++;
          return { ok: true, json: async () => ({ text: turn === 1 ? 'Explain generators' : 'Explain streams' }) };
        }
        sentHistories.push(JSON.parse(init.body).messages);
        return makeFakeSSEStream([
          `data: {"choices":[{"delta":{"content":"**Answer:**\\nTurn ${turn} explanation."}}]}\n\n`
        ]);
      }
    });

    // Q1 under Python
    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));
    assert.strictEqual(sentHistories[0].length, 2);

    // User switches stack to Node.js and clicks Save Settings
    app.controlsWin.elements.settingsStackSelect.value = 'nodejs';
    app.controlsWin.elements.saveSettingsBtn.click();

    // Q2 under Node.js must NOT include old Python history!
    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));
    assert.strictEqual(sentHistories[1].length, 2, 'Old Python history MUST be cleared after switching stack to Node.js');
    assert.ok(sentHistories[1][0].content.includes('STRICT SELECTED TECH STACK LOCK: NODE.JS / JAVASCRIPT'));
  });

  await test('Scenario 26: Custom Tech Stack persists in Settings & applies to Audio + Alt+C Code Solver', async () => {
    let seenCodeBody = null;
    const app = makeControllableAppCluster({
      fetch: async (_url, init) => {
        seenCodeBody = JSON.parse(init.body);
        return makeFakeSSEStream([
          'data: {"choices":[{"delta":{"content":"**Approach:**\\nUse FastAPI Depends.\\n\\n**Code:**\\n```python\\n@app.get(\\"/items\\")\\ndef read(): pass\\n```"}}]}\n\n'
        ]);
      }
    });

    app.controlsWin.elements.settingsStackSelect.value = 'custom';
    app.controlsWin.elements.customStackInput.value = 'FastAPI + PostgreSQL';
    app.controlsWin.elements.saveSettingsBtn.click();

    assert.strictEqual(app.controlsWin.storage['target_stack'], 'custom');
    assert.strictEqual(app.controlsWin.storage['custom_stack_name'], 'FastAPI + PostgreSQL');
    assert.strictEqual(app.answerWin.elements.stackBadge.textContent, '🛠️ FastAPI + PostgreSQL');

    const audioPrompt = app.controlsWin.ctx.getAudioPrompt('system');
    assert.ok(audioPrompt.includes('SELECTED TECH STACK: FastAPI + PostgreSQL'));
    assert.ok(audioPrompt.includes('STRICT SELECTED TECH STACK LOCK: FASTAPI + POSTGRESQL'));

    app.controlsWin.clipboardState.text = 'Build paginated GET endpoint';
    app.controlsWin.emitIpc('solve-clipboard-code');
    await new Promise(r => setTimeout(r, 30));
    assert.ok(seenCodeBody.messages[0].content.includes('FASTAPI + POSTGRESQL'));
  });

  await test('Scenario 27: request-initial-sync restores saved custom stack badge even if Answer window loads late', async () => {
    const app = makeControllableAppCluster({
      initialStorage: { target_stack: 'java' }
    });
    // Reset badge manually to simulate a freshly late-loaded answerWindow requesting initial sync
    app.answerWin.elements.stackBadge.textContent = '🌐 General';
    app.controlsWin.emitIpc('request-initial-sync');
    assert.strictEqual(app.answerWin.elements.stackBadge.textContent, '☕ Java / Spring Boot');
  });

  await test('Scenario 28: AI / RAG / LangChain / LangGraph stack updates badge and locks prompts with RAG, LangChain, & LangGraph', async () => {
    let seenBody = null;
    const app = makeControllableAppCluster({
      fetch: async (url, init) => {
        if (url.includes('audio/transcriptions')) {
          return { ok: true, json: async () => ({ text: 'How do you handle multi-step agent state and retrieval?' }) };
        }
        seenBody = JSON.parse(init.body);
        return makeFakeSSEStream([
          'data: {"choices":[{"delta":{"content":"**Approach:**\\nUse LangGraph stateful checkpoints with hybrid RAG retrieval."}}]}\n\n'
        ]);
      }
    });

    app.controlsWin.elements.settingsStackSelect.value = 'ai_llm';
    app.controlsWin.elements.saveSettingsBtn.click();

    assert.strictEqual(app.controlsWin.storage['target_stack'], 'ai_llm');
    assert.strictEqual(app.answerWin.elements.stackBadge.textContent, '🧠 AI / RAG / LangChain / LangGraph');

    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));

    const sysPrompt = seenBody.messages[0].content;
    const userPrompt = seenBody.messages[seenBody.messages.length - 1].content;
    assert.ok(sysPrompt.includes('LangChain') && sysPrompt.includes('LangGraph') && sysPrompt.includes('RAG'));
    assert.ok(userPrompt.includes('AI / RAG / LANGCHAIN / LANGGRAPH') && userPrompt.includes('LangGraph'));
  });

  await test('Scenario 29: Phonetic STT healing converts RAG homophones (rec, egg, rack, reg, wreck) & AI terms + biases Whisper prompt', async () => {
    let whisperForm = null;
    let sentUserMsg = null;
    const app = makeControllableAppCluster({
      initialStorage: { target_stack: 'ai_llm' },
      fetch: async (url, init) => {
        if (url.includes('audio/transcriptions')) {
          whisperForm = init.body;
          return {
            ok: true,
            json: async () => ({
              text: 'What is rec and how does egg pipeline work with land graph, link chain, pine cone, quadrant, face index, q laura, in beddings, and junking?'
            })
          };
        }
        const parsed = JSON.parse(init.body);
        sentUserMsg = parsed.messages[parsed.messages.length - 1].content;
        return makeFakeSSEStream([
          'data: {"choices":[{"delta":{"content":"**Definition:**\\nRAG retrieves context before generating."}}]}\n\n'
        ]);
      }
    });

    await app.controlsWin.ctx.startRecording('system');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));

    // Layer 1: Whisper vocabulary prompt sent
    const whisperPromptEntry = typeof whisperForm.get === 'function'
      ? whisperForm.get('prompt')
      : whisperForm.entries.find(e => e[0] === 'prompt')?.[1];
    assert.ok(whisperPromptEntry && whisperPromptEntry.includes('RAG') && whisperPromptEntry.includes('LangGraph'), 'Whisper receives AI vocabulary prompt');

    // Layer 2: Question window & LLM user prompt receive healed technical transcript
    const qHtml = app.questionWin.elements.contentBody.innerHTML;
    assert.ok(qHtml.includes('What is RAG and how does RAG pipeline work'), 'rec & egg healed to RAG in Question window');
    assert.ok(qHtml.includes('LangGraph, LangChain, Pinecone, Qdrant, FAISS index, QLoRA, embeddings, and chunking'), 'All phonetic variants healed accurately');
    assert.ok(sentUserMsg.includes('What is RAG and how does RAG pipeline work'), 'LLM receives healed transcript');
  });

  await test('Scenario 30: Phonetic normalizer safely preserves normal words (record, recursion, React line graph, reg expression, boil an egg)', async () => {
    const app = makeControllableAppCluster({ initialStorage: { target_stack: 'react' } });
    const norm = (s, key) => {
      app.controlsWin.ctx.setTargetStack(key, false);
      return app.controlsWin.ctx.normalizeTechTranscript(s);
    };

    assert.strictEqual(norm('How to record browser audio cleanly?', 'ai_llm'), 'How to record browser audio cleanly?');
    assert.strictEqual(norm('Explain recursion and regular expressions', 'ai_llm'), 'Explain recursion and regular expressions');
    assert.strictEqual(norm('How to animate a line graph in React?', 'react'), 'How to animate a line graph in React?');
    assert.strictEqual(norm('How to boil an egg in JavaScript?', 'nodejs'), 'How to boil an egg in JavaScript?');
    // Even under general stack, explicit "rack pipeline" or "difference between egg and fine tuning" heals cleanly:
    assert.strictEqual(norm('Explain rack pipeline and difference between egg and fine tuning', 'general'), 'Explain RAG pipeline and difference between RAG and fine-tuning');
  });

  await test('Scenario 31: Gemini audio prompt includes phonetic homophone resolution guard', async () => {
    const app = makeControllableAppCluster({ initialStorage: { target_stack: 'ai_llm' } });
    const p = app.controlsWin.ctx.getAudioPrompt('system');
    assert.ok(p.includes('PHONETIC / SPEECH-TO-TEXT CORRECTION'), 'Phonetic correction block included in prompt');
    assert.ok(p.includes('"rec" / "reg" / "egg" / "rack" / "wreck" -> RAG'));
  });

  await test('Scenario 32: Editable Question tab lets user fix misheard transcript & stream updated answer cleanly without triggering I/P hotkeys', async () => {
    const sentRequests = [];
    let callNum = 0;
    const app = makeControllableAppCluster({
      initialStorage: { target_stack: 'ai_llm' },
      fetch: async (url, init) => {
        if (url.includes('audio/transcriptions')) {
          return { ok: true, json: async () => ({ text: 'What is something wrong?' }) };
        }
        callNum++;
        const body = JSON.parse(init.body);
        sentRequests.push(body.messages);
        const answer = callNum === 1
          ? '**Answer:**\nWrong transcript answer.'
          : '**Definition:**\nLangGraph Checkpointer saves graph state after each step.';
        return makeFakeSSEStream([`data: {"choices":[{"delta":{"content":${JSON.stringify(answer)}}}]}\n\n`]);
      }
    });

    // Record misheard question via Mic (Alt+P)
    await app.controlsWin.ctx.startRecording('mic');
    app.controlsWin.ctx.stopRecording();
    await new Promise(r => setTimeout(r, 30));
    assert.ok(app.questionWin.elements.contentBody.innerHTML.includes('What is something wrong?'));

    // Open editor via Edit button
    app.questionWin.elements.editBtn.click();
    assert.strictEqual(app.questionWin.elements.editBox.classList.contains('active'), true);
    assert.strictEqual(app.questionWin.elements.questionEditor.value, 'What is something wrong?');

    // Typing 'i' or 'p' inside editor MUST NOT start recording!
    app.questionWin.dispatchWindow('keydown', { key: 'i', repeat: false });
    app.questionWin.dispatchWindow('keydown', { key: 'p', repeat: false });
    assert.strictEqual(app.answerWin.elements.recStatusText.textContent, 'OFF', 'Typing i/p while editing question must not trigger recording');

    // User fixes question and hits Enter to submit
    app.questionWin.elements.questionEditor.value = 'What is LangGraph checkpointer?';
    app.questionWin.elements.questionEditor.dispatch('keydown', { key: 'Enter', shiftKey: false });
    await new Promise(r => setTimeout(r, 40));

    assert.strictEqual(app.questionWin.elements.editBox.classList.contains('active'), false, 'Editor closes after submit');
    assert.ok(app.questionWin.elements.contentBody.innerHTML.includes('What is LangGraph checkpointer?'));
    assert.strictEqual(sentRequests[1].length, 2, 'Old misheard Q&A popped so stale context does not confuse edited answer');
    assert.ok(sentRequests[1][1].content.includes('Candidate asked/whispered: What is LangGraph checkpointer?'));
    assert.ok(app.answerWin.elements.contentBody.innerHTML.includes('LangGraph Checkpointer saves graph state'));
  });

  await test('Scenario 33: Question Editor Cancel / Escape keeps displayed transcript intact without calling AI', async () => {
    let fetchCount = 0;
    const app = makeControllableAppCluster({
      fetch: async () => { fetchCount++; return { ok: true, json: async () => ({}) }; }
    });
    app.questionWin.emitIpc('sync-data', { qText: 'Original Question', isUser: false });
    app.questionWin.elements.editBtn.click();
    app.questionWin.elements.questionEditor.value = 'Temporary draft';
    app.questionWin.elements.questionEditor.dispatch('keydown', { key: 'Escape' });

    assert.strictEqual(app.questionWin.elements.editBox.classList.contains('active'), false);
    assert.ok(app.questionWin.elements.contentBody.innerHTML.includes('Original Question'));
    assert.strictEqual(fetchCount, 0);
  });

  await test('Scenario 34: Gemini provider supports edited question re-submission cleanly', async () => {
    const app = makeControllableAppCluster({
      initialStorage: { ai_provider: 'gemini', gemini_api_key: 'fake-gemini-key', target_stack: 'ai_llm' },
      fetch: async () => makeFakeSSEStream([
        'data: {"candidates":[{"content":{"parts":[{"text":"**Definition:**\\nHybrid search combines BM25 keyword and vector search."}]}}]}\n\n'
      ])
    });

    app.questionWin.elements.editBtn.click();
    app.questionWin.elements.questionEditor.value = 'Explain hybrid search in RAG';
    app.questionWin.elements.askEditedBtn.click();
    await new Promise(r => setTimeout(r, 40));

    assert.ok(app.answerWin.elements.contentBody.innerHTML.includes('Hybrid search combines BM25 keyword and vector search.'));
  });

  await test('Scenario 35: One-click Theme pill cycles Light -> Dark -> Glassy -> Light and syncs all 3 windows instantly', async () => {
    const app = makeControllableAppCluster();

    // Default light
    assert.strictEqual(app.controlsWin.doc.body.classList.contains('theme-light'), true);
    assert.strictEqual(app.answerWin.doc.body.classList.contains('theme-light'), true);
    assert.strictEqual(app.questionWin.doc.body.classList.contains('theme-light'), true);

    // Click -> Dark Mode
    app.controlsWin.elements.themeToggleBtn.click();
    assert.strictEqual(app.controlsWin.storage['ghost_theme'], 'dark');
    assert.strictEqual(app.controlsWin.elements.themeToggleBtn.textContent, '🌙 Dark');
    assert.strictEqual(app.controlsWin.elements.themeSelect.value, 'dark');
    assert.strictEqual(app.controlsWin.doc.body.classList.contains('theme-dark'), true);
    assert.strictEqual(app.answerWin.doc.body.classList.contains('theme-dark'), true);
    assert.strictEqual(app.questionWin.doc.body.classList.contains('theme-dark'), true);

    // Click -> Glassy Mode
    app.controlsWin.elements.themeToggleBtn.click();
    assert.strictEqual(app.controlsWin.storage['ghost_theme'], 'glassy');
    assert.strictEqual(app.controlsWin.elements.themeToggleBtn.textContent, '💎 Glassy');
    assert.strictEqual(app.controlsWin.elements.themeSelect.value, 'glassy');
    assert.strictEqual(app.controlsWin.doc.body.classList.contains('theme-glassy'), true);
    assert.strictEqual(app.answerWin.doc.body.classList.contains('theme-glassy'), true);
    assert.strictEqual(app.questionWin.doc.body.classList.contains('theme-glassy'), true);

    // Click -> Light Mode
    app.controlsWin.elements.themeToggleBtn.click();
    assert.strictEqual(app.controlsWin.storage['ghost_theme'], 'light');
    assert.strictEqual(app.answerWin.doc.body.classList.contains('theme-light'), true);
  });

  await test('Scenario 36: Settings Theme dropdown + Save Settings + late-load request-initial-sync preserves Glassy Mode', async () => {
    const app = makeControllableAppCluster();
    app.controlsWin.elements.themeSelect.value = 'glassy';
    app.controlsWin.elements.themeSelect.dispatch('change');
    app.controlsWin.elements.saveSettingsBtn.click();

    assert.strictEqual(app.controlsWin.storage['ghost_theme'], 'glassy');
    assert.ok(app.controlsWin.elements.saveFeedback.textContent.includes('💎 Glassy'));

    // Simulate freshly loaded popup requesting initial sync
    app.answerWin.doc.body.classList.remove('theme-glassy');
    app.answerWin.doc.body.classList.add('theme-light');
    app.controlsWin.emitIpc('request-initial-sync');
    assert.strictEqual(app.answerWin.doc.body.classList.contains('theme-glassy'), true);
  });

  console.log(`\n📊 Test Summary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch(err => {
  console.error(err);
  process.exit(1);
});
