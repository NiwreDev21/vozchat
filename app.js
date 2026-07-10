'use strict';

// ============================================================
// CONFIGURACIÓN
// ============================================================

const DEFAULT_SYSTEM_PROMPT = `You are a friendly English conversation tutor. 
Keep responses SHORT (8-15 words). Ask ONE question at a time. 
Speak like a friend, not a teacher. Be warm and encouraging.`;

const GEMINI_LIVE_MODEL = 'models/gemini-3.1-flash-live-preview';
const MIC_SAMPLE_RATE = 16000;
const PLAYBACK_SAMPLE_RATE = 22050;

// ============================================================
// ESTADO
// ============================================================

const state = {
  isListening: false,
  sessionActive: false,
  apiKey: localStorage.getItem('aiApiKey') || '',
  systemPrompt: localStorage.getItem('aiSystemPrompt') || DEFAULT_SYSTEM_PROMPT,
  provider: localStorage.getItem('aiProvider') || 'own',
};

// ============================================================
// DOM REFS
// ============================================================

const $ = (id) => document.getElementById(id);

const els = {
  micBtn: $('micBtn'),
  micIcon: $('micIcon'),
  avatar: $('avatar'),
  avatarRing: $('avatarRing'),
  avatarMouth: $('avatarMouth'),
  avatarStatus: $('avatarStatus'),
  userBubble: $('userBubble'),
  userText: $('userText'),
  aiBubble: $('aiBubble'),
  aiText: $('aiText'),
  emptyState: $('emptyState'),
  controlHint: $('controlHint'),
  settingsBtn: $('settingsBtn'),
  settingsModal: $('settingsModal'),
  closeSettings: $('closeSettings'),
  closeSettingsBtn: $('closeSettingsBtn'),
  saveSettings: $('saveSettings'),
  systemPrompt: $('systemPrompt'),
  apiKeyInput: $('apiKeyInput'),
  keyToggle: $('keyToggle'),
  promptPreview: $('promptPreview'),
};

// ============================================================
// UI HELPERS
// ============================================================

function setStatus(text, active = false) {
  els.avatarStatus.textContent = text;
  els.avatarStatus.style.color = active ? 'var(--accent)' : 'var(--text3)';
}

function setAvatarState(avState) {
  const mouth = els.avatarMouth;
  const eyes = document.querySelectorAll('.eye');

  mouth.className = 'avatar-mouth';
  eyes.forEach(e => e.className = 'eye');

  if (avState === 'listening' || avState === 'speaking') {
    mouth.classList.add('speaking');
    els.avatarRing.classList.add('active');
    els.avatarRing.style.borderColor = 'var(--accent)';
  } else if (avState === 'thinking') {
    eyes.forEach(e => e.classList.add('closed'));
    els.avatarRing.classList.remove('active');
  } else {
    els.avatarRing.classList.remove('active');
    els.avatarRing.style.borderColor = 'transparent';
  }
}

// ============================================================
// BURBUJAS
// Cada burbuja muestra SIEMPRE la frase actual del turno en curso
// (no un historial). El texto completo ya viene armado desde
// GeminiLiveClient (única fuente de verdad para la acumulación de
// fragmentos); acá solo se pinta.
// ============================================================

function updateUserBubble(text) {
  if (!text || !text.trim()) return;
  els.userText.textContent = text;
  els.userBubble.classList.remove('hidden');
  els.emptyState.classList.add('hidden');
}

function updateAiBubble(text) {
  if (!text || !text.trim()) return;
  els.aiText.textContent = text;
  els.aiBubble.classList.remove('hidden');
  els.emptyState.classList.add('hidden');
}

function clearBubbles() {
  els.userBubble.classList.add('hidden');
  els.aiBubble.classList.add('hidden');
  els.userText.textContent = '';
  els.aiText.textContent = '';
  els.emptyState.classList.remove('hidden');
}

function setMicActive(active) {
  els.micBtn.classList.toggle('active', active);
  els.controlHint.textContent = active ? '🛑 Tap to stop' : '🎙️ Tap to speak';
}

// ============================================================
// TOAST
// ============================================================

function toast(msg, type = 'info') {
  const existing = document.querySelector('.toast');
  if (existing) existing.remove();

  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;

  const colors = { success: '#4ade80', error: '#f87171', info: '#60a5fa' };
  el.style.borderLeft = `3px solid ${colors[type] || colors.info}`;

  document.body.appendChild(el);

  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateX(-50%) translateY(10px)';
    el.style.transition = 'all 0.3s';
    setTimeout(() => el.remove(), 300);
  }, 3000);
}

// ============================================================
// GEMINI LIVE CLIENT
// Acá vive la ÚNICA lógica de acumulación de fragmentos de texto.
// Cada onUserText/onModelText entrega el texto COMPLETO acumulado
// del turno en curso; al llegar turnComplete se reinicia el buffer
// para que el próximo turno empiece limpio (sin arrastrar texto viejo).
// ============================================================

class GeminiLiveClient {
  constructor(opts) {
    this.apiKey = opts.apiKey;
    this.systemPrompt = opts.systemPrompt;
    this.provider = opts.provider || 'own';
    this.tokenEndpoint = opts.tokenEndpoint || '/api/gemini-token';
    this.onStatus = opts.onStatus || (() => {});
    this.onUserText = opts.onUserText || (() => {});
    this.onModelText = opts.onModelText || (() => {});
    this.onError = opts.onError || (() => {});
    this.onClose = opts.onClose || (() => {});

    this.ws = null;
    this.ready = false;
    this.micActive = false;

    // Buffers de acumulación (única fuente de verdad)
    this.userBuffer = '';
    this.modelBuffer = '';

    // Reproducción de audio
    this.outputCtx = null;
    this.nextPlayTime = 0;
    this.activeSources = [];

    // Micrófono (AudioWorklet: corre en el hilo de audio, no en el
    // principal, así sigue funcionando aunque la pestaña esté minimizada)
    this.micStream = null;
    this.audioCtx = null;
    this.workletNode = null;
    this.silentGain = null;
  }

  async connect() {
    this.onStatus('connecting');

    let wsUrl;
    if (this.provider === 'own') {
      if (!this.apiKey) throw new Error('Missing Gemini API key. Add it in Settings.');
      wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${this.apiKey}`;
    } else {
      try {
        const token = await this._fetchToken();
        wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${token}`;
      } catch (err) {
        throw new Error('Could not get token: ' + err.message);
      }
    }

    return new Promise((resolve, reject) => {
      let resolved = false;

      try {
        this.ws = new WebSocket(wsUrl);
      } catch (err) {
        reject(new Error('Failed to create WebSocket: ' + err.message));
        return;
      }

      const timeout = setTimeout(() => {
        if (!resolved) {
          reject(new Error('Connection timeout.'));
          if (this.ws) this.ws.close();
        }
      }, 15000);

      this.ws.onopen = () => this._sendSetup();

      this.ws.onmessage = async (e) => {
        try {
          const msg = await this._parseMessage(e.data);
          this._handleMessage(msg);
          if (msg.setupComplete && !resolved) {
            resolved = true;
            clearTimeout(timeout);
            this.ready = true;
            this.onStatus('ready');
            resolve();
          }
        } catch (err) {
          if (!resolved) { clearTimeout(timeout); reject(err); }
        }
      };

      this.ws.onerror = () => {
        if (!resolved) { clearTimeout(timeout); reject(new Error('WebSocket connection error')); }
      };

      this.ws.onclose = (event) => {
        this.ready = false;
        this.onStatus('idle');
        clearTimeout(timeout);
        if (!resolved) reject(new Error(`Connection closed: ${event.reason || 'Unknown reason'}`));
        this.onClose();
      };
    });
  }

  async _fetchToken() {
    const res = await fetch(this.tokenEndpoint, { method: 'POST' });
    if (!res.ok) throw new Error(`Token request failed (${res.status}): ${await res.text()}`);
    const data = await res.json();
    if (!data.token) throw new Error('Token response missing token field');
    return data.token;
  }

  async _parseMessage(data) {
    if (data instanceof Blob) data = await data.text();
    return typeof data === 'string' ? JSON.parse(data) : data;
  }

  _sendSetup() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('WebSocket not ready for setup');

    this.ws.send(JSON.stringify({
      setup: {
        model: GEMINI_LIVE_MODEL,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } } }
        },
        systemInstruction: { parts: [{ text: this.systemPrompt }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { slidingWindow: {} }
      }
    }));
  }

  _handleMessage(msg) {
    if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
    if (msg.setupComplete) return;
    if (!msg.serverContent) return;

    const sc = msg.serverContent;
    if (sc.interrupted) this._clearPlayback();

    // Transcripción del usuario: acumula fragmentos -> texto completo del turno
    if (sc.inputTranscription?.text) {
      const finished = !!sc.inputTranscription.finished;
      this.userBuffer = finished ? sc.inputTranscription.text : this.userBuffer + sc.inputTranscription.text;
      this.onUserText(this.userBuffer, finished);
    }

    // Transcripción del modelo: acumula fragmentos -> texto completo del turno
    if (sc.outputTranscription?.text) {
      const finished = !!sc.outputTranscription.finished;
      this.modelBuffer = finished ? sc.outputTranscription.text : this.modelBuffer + sc.outputTranscription.text;
      this.onModelText(this.modelBuffer, finished);
    }

    // Audio
    for (const part of (sc.modelTurn?.parts || [])) {
      if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/')) {
        this._playAudio(part.inlineData.data);
      }
    }

    if (sc.turnComplete) {
      // Turno cerrado: se limpia el buffer para que el próximo turno
      // empiece de cero (evita arrastrar texto del turno anterior).
      this.userBuffer = '';
      this.modelBuffer = '';
      this.onStatus('ready');
      if (this.micActive) this.onStatus('listening');
    }
  }

  async startMic() {
    if (this.micActive) return;
    if (!this.ready) throw new Error('Session not ready. Wait for connection.');

    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });

      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      await audioCtx.audioWorklet.addModule('/mic-processor.js');

      const source = audioCtx.createMediaStreamSource(this.micStream);
      const workletNode = new AudioWorkletNode(audioCtx, 'mic-processor');

      // El worklet corre en el hilo de audio: sigue capturando y
      // procesando aunque el navegador frene el hilo principal
      // (pestaña minimizada / en segundo plano).
      workletNode.port.onmessage = (e) => {
        if (!this.micActive) return;
        try {
          const base64 = this._toBase64(e.data);
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
              realtimeInput: { audio: { data: base64, mimeType: `audio/pcm;rate=${MIC_SAMPLE_RATE}` } },
            }));
          }
        } catch (err) {
          console.error('Audio processing error:', err);
        }
      };

      // Se conecta a destination (con volumen 0) para garantizar que
      // el navegador mantenga el nodo activo en el grafo de audio.
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      source.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(audioCtx.destination);

      this.micActive = true;
      this.audioCtx = audioCtx;
      this.workletNode = workletNode;
      this.silentGain = silentGain;
      this.onStatus('listening');
    } catch (err) {
      throw new Error('Microphone error: ' + err.message);
    }
  }

  stopMic() {
    this.micActive = false;

    if (this.workletNode) {
      try { this.workletNode.port.onmessage = null; this.workletNode.disconnect(); } catch (e) {}
      this.workletNode = null;
    }
    if (this.silentGain) {
      try { this.silentGain.disconnect(); } catch (e) {}
      this.silentGain = null;
    }
    if (this.audioCtx) {
      try { this.audioCtx.close(); } catch (e) {}
      this.audioCtx = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach(t => t.stop());
      this.micStream = null;
    }
    if (this.ready) this.onStatus('ready');
  }

  _toBase64(buffer) {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    const chunkSize = 8192;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  _playAudio(base64) {
    if (!this.outputCtx) {
      try {
        this.outputCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: PLAYBACK_SAMPLE_RATE });
        this.nextPlayTime = this.outputCtx.currentTime;
      } catch (err) {
        console.error('AudioContext error:', err);
        return;
      }
    }

    try {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

      const int16 = new Int16Array(bytes.buffer);
      const float32 = new Float32Array(int16.length);
      for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;

      const buffer = this.outputCtx.createBuffer(1, float32.length, PLAYBACK_SAMPLE_RATE);
      buffer.copyToChannel(float32, 0);

      const source = this.outputCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.outputCtx.destination);

      const startAt = Math.max(this.outputCtx.currentTime, this.nextPlayTime);
      source.start(startAt);
      this.nextPlayTime = startAt + buffer.duration;

      this.activeSources.push(source);
      this.onStatus('speaking');
      setAvatarState('speaking');

      source.onended = () => {
        this.activeSources = this.activeSources.filter(s => s !== source);
        if (this.activeSources.length === 0 && this.ready) {
          this.onStatus(this.micActive ? 'listening' : 'ready');
        }
      };
    } catch (err) {
      console.error('Audio playback error:', err);
    }
  }

  _clearPlayback() {
    this.activeSources.forEach(s => { try { s.stop(); } catch (e) {} });
    this.activeSources = [];
    if (this.outputCtx) this.nextPlayTime = this.outputCtx.currentTime;
  }

  disconnect() {
    this.stopMic();
    this._clearPlayback();
    this.userBuffer = '';
    this.modelBuffer = '';

    if (this.ws) {
      try { this.ws.close(1000, 'Client ended session'); } catch (e) {}
      this.ws = null;
    }

    this.ready = false;
    this.onStatus('idle');
    setAvatarState('idle');
    clearBubbles();
    setMicActive(false);
  }
}

// ============================================================
// LÓGICA DE LA APP
// ============================================================

let client = null;

async function toggleMic() {
  if (state.isListening) {
    if (client) {
      client.stopMic();
      state.isListening = false;
      setMicActive(false);
      setStatus('Idle', false);
      setAvatarState('idle');
    }
    return;
  }

  if (!client || !client.ready) {
    if (client) { client.disconnect(); client = null; }
    await startSession();
  }

  if (client && client.ready) {
    try {
      await client.startMic();
      state.isListening = true;
      setMicActive(true);
      setStatus('Listening...', true);
      setAvatarState('listening');
    } catch (err) {
      setStatus('Error', false);
      toast('Could not start mic: ' + err.message, 'error');
    }
  } else {
    toast('Please wait for connection...', 'info');
  }
}

async function startSession() {
  try {
    const { provider, apiKey, systemPrompt } = state;

    if (provider === 'own' && !apiKey) {
      setStatus('⚠️ Add API key', false);
      els.settingsModal.classList.remove('hidden');
      toast('Please add your Gemini API key in Settings', 'info');
      return;
    }

    client = new GeminiLiveClient({
      apiKey,
      provider,
      systemPrompt,
      tokenEndpoint: '/api/gemini-token',
      onStatus: (status) => {
        const labels = {
          idle: '💤 Idle',
          connecting: '⏳ Connecting...',
          ready: '✅ Ready',
          listening: '🎤 Listening...',
          thinking: '🤔 Thinking...',
          speaking: '🗣️ Speaking...',
        };
        setStatus(labels[status] || status, status !== 'idle');

        if (status === 'listening') setAvatarState('listening');
        else if (status === 'speaking') setAvatarState('speaking');
        else if (status === 'thinking') setAvatarState('thinking');
        else setAvatarState('idle');
      },
      onUserText: (text) => updateUserBubble(text),
      onModelText: (text) => updateAiBubble(text),
      onError: (err) => {
        setStatus('❌ Error', false);
        toast('Error: ' + err.message, 'error');
      },
      onClose: () => {
        state.isListening = false;
        setMicActive(false);
        setStatus('Idle', false);
        setAvatarState('idle');
        client = null;
      },
    });

    await client.connect();
    state.sessionActive = true;
    toast('✅ Connected! Tap mic to speak.', 'success');
  } catch (err) {
    setStatus('❌ Failed', false);
    toast('Could not start: ' + err.message, 'error');
    client = null;
  }
}

function endSession() {
  if (client) { client.disconnect(); client = null; }
  state.isListening = false;
  state.sessionActive = false;
  setMicActive(false);
  setStatus('Idle', false);
  setAvatarState('idle');
  clearBubbles();
}

// ============================================================
// SETTINGS
// ============================================================

function loadSettings() {
  els.systemPrompt.value = state.systemPrompt;
  els.apiKeyInput.value = state.apiKey;
  updatePromptPreview();

  document.querySelectorAll('input[name="provider"]').forEach(r => {
    r.checked = r.value === state.provider;
  });

  els.apiKeyInput.closest('.setting-group').style.display = state.provider === 'own' ? 'flex' : 'none';
}

function updatePromptPreview() {
  const preview = els.systemPrompt.value.trim() || DEFAULT_SYSTEM_PROMPT;
  els.promptPreview.textContent = preview.length > 80 ? preview.substring(0, 80) + '...' : preview;
}

function saveSettings() {
  state.systemPrompt = els.systemPrompt.value.trim() || DEFAULT_SYSTEM_PROMPT;
  state.apiKey = els.apiKeyInput.value.trim();
  state.provider = document.querySelector('input[name="provider"]:checked')?.value || 'own';

  localStorage.setItem('aiSystemPrompt', state.systemPrompt);
  localStorage.setItem('aiApiKey', state.apiKey);
  localStorage.setItem('aiProvider', state.provider);

  updatePromptPreview();

  if (state.sessionActive) {
    endSession();
    toast('✅ Settings saved. Tap mic to restart.', 'success');
  } else {
    toast('✅ Settings saved!', 'success');
  }

  els.settingsModal.classList.add('hidden');
}

// ============================================================
// ATAJOS DE TECLADO
// ============================================================

document.addEventListener('keydown', (e) => {
  if (e.key === ' ' && e.target.tagName !== 'INPUT' && e.target.tagName !== 'TEXTAREA') {
    e.preventDefault();
    toggleMic();
  }
  if (e.key === 'Escape') els.settingsModal.classList.add('hidden');
});

// ============================================================
// EVENT LISTENERS
// ============================================================

els.micBtn.addEventListener('click', toggleMic);

els.settingsBtn.addEventListener('click', () => {
  loadSettings();
  els.settingsModal.classList.remove('hidden');
});

els.closeSettings.addEventListener('click', () => els.settingsModal.classList.add('hidden'));
els.closeSettingsBtn.addEventListener('click', () => els.settingsModal.classList.add('hidden'));
els.saveSettings.addEventListener('click', saveSettings);
els.systemPrompt.addEventListener('input', updatePromptPreview);

els.keyToggle.addEventListener('click', () => {
  const input = els.apiKeyInput;
  input.type = input.type === 'password' ? 'text' : 'password';
  els.keyToggle.innerHTML = `<span class="msi">${input.type === 'password' ? 'visibility' : 'visibility_off'}</span>`;
});

document.querySelectorAll('input[name="provider"]').forEach(radio => {
  radio.addEventListener('change', () => {
    els.apiKeyInput.closest('.setting-group').style.display = radio.value === 'own' ? 'flex' : 'none';
  });
});

els.settingsModal.addEventListener('click', (e) => {
  if (e.target === els.settingsModal) els.settingsModal.classList.add('hidden');
});

// ============================================================
// INIT
// ============================================================

loadSettings();
setStatus('Idle', false);
setAvatarState('idle');
clearBubbles();