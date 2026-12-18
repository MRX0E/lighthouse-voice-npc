(() => {
  const BEAT_ORDER = ['OPENING', 'INTAKE', 'SHELF_RITUAL', 'CLAIM_CODE', 'FAREWELL'];

  const DTMF_FREQS = {
    '1': [697, 1209],
    '2': [697, 1336],
    '3': [697, 1477],
    '4': [770, 1209],
    '5': [770, 1336],
    '6': [770, 1477],
    '7': [852, 1209],
    '8': [852, 1336],
    '9': [852, 1477],
    '*': [941, 1209],
    '0': [941, 1336],
    '#': [941, 1477],
  };

  // DOM References
  const el = {
    lanternPulse: document.getElementById('lanternPulse'),
    brainBadge: document.getElementById('brainBadge'),
    connBadge: document.getElementById('connBadge'),
    callTimer: document.getElementById('callTimer'),
    callerPhoneInput: document.getElementById('callerPhoneInput'),
    randomCallerBtn: document.getElementById('randomCallerBtn'),
    dialBtn: document.getElementById('dialBtn'),
    hangupBtn: document.getElementById('hangupBtn'),
    bargeInBtn: document.getElementById('bargeInBtn'),
    silenceBtn: document.getElementById('silenceBtn'),
    ttsToggle: document.getElementById('ttsToggle'),
    pttBtn: document.getElementById('pttBtn'),
    micStatus: document.getElementById('micStatus'),
    dtmfKeypad: document.getElementById('dtmfKeypad'),
    outboundStateTag: document.getElementById('outboundStateTag'),
    liveNumberDisplay: document.getElementById('liveNumberDisplay'),
    outboundForm: document.getElementById('outboundForm'),
    outboundPhone: document.getElementById('outboundPhone'),
    outboundPin: document.getElementById('outboundPin'),
    callMeBtn: document.getElementById('callMeBtn'),
    outboundFeedback: document.getElementById('outboundFeedback'),
    latencyBadge: document.getElementById('latencyBadge'),
    beatsRibbon: document.getElementById('beatsRibbon'),
    ledgerAlias: document.getElementById('ledgerAlias'),
    ledgerLost: document.getElementById('ledgerLost'),
    ledgerShelf: document.getElementById('ledgerShelf'),
    ledgerClaimCode: document.getElementById('ledgerClaimCode'),
    transcriptBox: document.getElementById('transcriptBox'),
    quickChips: document.getElementById('quickChips'),
    promptForm: document.getElementById('promptForm'),
    promptInput: document.getElementById('promptInput'),
    sendPromptBtn: document.getElementById('sendPromptBtn'),
    frameCountBadge: document.getElementById('frameCountBadge'),
    clearFramesBtn: document.getElementById('clearFramesBtn'),
    frameLog: document.getElementById('frameLog'),
  };

  let ws = null;
  let audioCtx = null;
  let callActive = false;
  let callStartTime = 0;
  let timerInterval = null;
  let frameCount = 0;
  let currentMossBubble = null;
  let currentMossBuffer = '';
  let lastSpokenMoss = '';
  let recognition = null;
  let isListening = false;

  // Fetch non-sensitive server capabilities
  async function loadConfig() {
    try {
      const res = await fetch('/api/config');
      if (!res.ok) return;
      const cfg = await res.json();
      el.brainBadge.textContent = `BRAIN: ${cfg.brainActive || cfg.brainMode}`;
      if (cfg.livePhoneNumber) {
        el.liveNumberDisplay.innerHTML = `Live Twilio number: <strong>${escapeHtml(cfg.livePhoneNumber)}</strong>`;
      }
      if (cfg.outboundTriggerEnabled) {
        el.outboundStateTag.textContent = cfg.pinRequired ? 'LIVE + PIN' : 'LIVE READY';
        el.outboundPin.style.display = cfg.pinRequired ? 'block' : 'none';
      } else {
        el.outboundStateTag.textContent = 'LOCAL MOCK';
        el.callMeBtn.textContent = 'Outbound Trigger Off (Mock Active)';
      }
    } catch {
      el.brainBadge.textContent = 'BRAIN: offline';
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function playDtmfTone(digit) {
    const freqs = DTMF_FREQS[digit];
    if (!freqs) return;
    try {
      if (!audioCtx) {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (AudioContextClass) audioCtx = new AudioContextClass();
      }
      if (!audioCtx) return;
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const now = audioCtx.currentTime;
      const gain = audioCtx.createGain();
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      gain.connect(audioCtx.destination);

      for (const freq of freqs) {
        const osc = audioCtx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now);
        osc.connect(gain);
        osc.start(now);
        osc.stop(now + 0.16);
      }
    } catch {
      // Ignore autoplay audio restrictions
    }
  }

  function speakText(text) {
    if (!el.ttsToggle.checked || !('speechSynthesis' in window) || !text.trim()) {
      return;
    }
    try {
      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = 0.98;
      utter.pitch = 0.92;
      utter.onstart = () => el.lanternPulse.classList.add('speaking');
      utter.onend = () => el.lanternPulse.classList.remove('speaking');
      utter.onerror = () => el.lanternPulse.classList.remove('speaking');
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore TTS errors
    }
  }

  function stopSpeaking() {
    el.lanternPulse.classList.remove('speaking');
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }

  function logFrame(direction, payload) {
    frameCount += 1;
    el.frameCountBadge.textContent = `${frameCount} frames`;

    const entry = document.createElement('div');
    const isEnd = direction === 'RX' && payload.type === 'end';
    entry.className = `frame-entry ${direction === 'TX' ? 'tx' : isEnd ? 'rx-end' : 'rx'}`;

    const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
    const head = document.createElement('div');
    head.className = 'frame-head';
    head.innerHTML = `<span>${direction === 'TX' ? 'TX &rarr; RELAY' : '&larr; RX RELAY'} (${escapeHtml(payload.type)})</span><span>${ts}</span>`;

    const body = document.createElement('div');
    body.className = 'frame-body';
    body.textContent = JSON.stringify(payload);

    entry.appendChild(head);
    entry.appendChild(body);
    el.frameLog.appendChild(entry);
    el.frameLog.scrollTop = el.frameLog.scrollHeight;
  }

  function appendTranscript(role, text, metaLabel) {
    const empty = el.transcriptBox.querySelector('.empty-state');
    if (empty) empty.remove();

    const msg = document.createElement('div');
    msg.className = `msg msg-${role}`;
    if (role !== 'system') {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = metaLabel || (role === 'moss' ? 'MOSS' : 'CALLER');
      msg.appendChild(meta);
    }
    const content = document.createElement('div');
    content.className = 'msg-content';
    content.textContent = text;
    msg.appendChild(content);

    el.transcriptBox.appendChild(msg);
    el.transcriptBox.scrollTop = el.transcriptBox.scrollHeight;
    return content;
  }

  function updateBeatsRibbon(activeBeat) {
    const activeIdx = BEAT_ORDER.indexOf(activeBeat);
    const pills = el.beatsRibbon.querySelectorAll('.beat-step');
    pills.forEach((pill, idx) => {
      pill.classList.remove('active', 'done');
      if (idx === activeIdx) pill.classList.add('active');
      else if (idx < activeIdx) pill.classList.add('done');
    });
  }

  function updateHudFromSnapshot(snap) {
    if (!snap) return;
    updateBeatsRibbon(snap.beat);
    el.ledgerAlias.textContent = snap.ledgerEntry?.callerAlias || '—';
    el.ledgerLost.textContent = snap.ledgerEntry?.lostSummary || '—';
    el.ledgerShelf.textContent = snap.ledgerEntry?.selectedShelfItem?.shortLabel || '—';
    el.ledgerClaimCode.textContent = snap.ledgerEntry?.claimCode || 'UNSTAMPED';
    if (typeof snap.lastLatencyMs === 'number') {
      const brainTag = snap.lastBrainUsed ? ` (${snap.lastBrainUsed})` : '';
      el.latencyBadge.textContent = `TTFT: ${snap.lastLatencyMs}ms${brainTag}`;
    }
  }

  function setCallUiState(active) {
    callActive = active;
    el.dialBtn.disabled = active;
    el.hangupBtn.disabled = !active;
    el.bargeInBtn.disabled = !active;
    el.silenceBtn.disabled = !active;
    el.promptInput.disabled = !active;
    el.sendPromptBtn.disabled = !active;
    el.pttBtn.disabled = !active;

    if (active) {
      el.connBadge.textContent = 'LINE: CONNECTED';
      el.connBadge.classList.add('active');
      el.lanternPulse.classList.add('live');
      callStartTime = Date.now();
      clearInterval(timerInterval);
      timerInterval = setInterval(() => {
        const secs = Math.floor((Date.now() - callStartTime) / 1000);
        const mm = String(Math.floor(secs / 60)).padStart(2, '0');
        const ss = String(secs % 60).padStart(2, '0');
        el.callTimer.textContent = `${mm}:${ss}`;
      }, 500);
    } else {
      el.connBadge.textContent = 'LINE: IDLE';
      el.connBadge.classList.remove('active');
      el.lanternPulse.classList.remove('live', 'speaking');
      clearInterval(timerInterval);
      stopRecognition();
    }
  }

  function sendWire(frame) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(frame));
    if (!frame.type.startsWith('mock_')) {
      logFrame('TX', frame);
    }
  }

  function dialMoss() {
    if (callActive) return;
    stopSpeaking();
    el.transcriptBox.innerHTML = '';
    currentMossBubble = null;
    currentMossBuffer = '';
    el.ledgerAlias.textContent = '—';
    el.ledgerLost.textContent = '—';
    el.ledgerShelf.textContent = '—';
    el.ledgerClaimCode.textContent = 'UNSTAMPED';
    updateBeatsRibbon('OPENING');

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/mock-relay`;
    ws = new WebSocket(wsUrl);

    el.micStatus.textContent = 'Connecting brass switchboard...';

    ws.onopen = () => {
      setCallUiState(true);
      const from = el.callerPhoneInput.value.trim() || '+14155550199';
      const rand = Math.random().toString(36).slice(2, 8);
      const setupFrame = {
        type: 'setup',
        sessionId: `VX_MOCK_${rand}`,
        callSid: `CA_MOCK_${rand}`,
        from,
        to: '+15550100000',
        direction: 'inbound',
        connectionType: 'initial',
      };
      sendWire(setupFrame);
      el.micStatus.textContent = 'Connected to Moss. Speak, type, or press DTMF 1 / 2 / 3.';
      el.promptInput.focus();
    };

    ws.onmessage = (event) => {
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }

      if (frame.type === 'mock_telemetry') {
        updateHudFromSnapshot(frame.snapshot);
        return;
      }

      logFrame('RX', frame);

      if (frame.type === 'hints') {
        appendTranscript('system', `STT Hints Primed: ${frame.hints}`);
        return;
      }

      if (frame.type === 'text') {
        if (!currentMossBubble) {
          currentMossBuffer = '';
          currentMossBubble = appendTranscript('moss', '', 'MOSS (LIVE STREAM)');
        }
        if (frame.token) {
          currentMossBuffer += frame.token;
          currentMossBubble.textContent = currentMossBuffer;
          el.transcriptBox.scrollTop = el.transcriptBox.scrollHeight;
        }
        if (frame.last === true) {
          const completed = currentMossBuffer.trim();
          lastSpokenMoss = completed;
          currentMossBubble = null;
          currentMossBuffer = '';
          if (completed) speakText(completed);
        }
        return;
      }

      if (frame.type === 'end') {
        let detail = '';
        if (frame.handoffData) {
          try {
            const parsed = JSON.parse(frame.handoffData);
            if (parsed.claimCode) detail = ` (Claim Code: ${parsed.claimCode})`;
          } catch {
            detail = '';
          }
        }
        appendTranscript('system', `Call closed gracefully by Moss${detail}.`);
        el.micStatus.textContent = 'Call ended. Dial again with the same number to test HMAC callback memory!';
        setCallUiState(false);
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      }
    };

    ws.onclose = () => {
      if (callActive) {
        appendTranscript('system', 'Switchboard disconnected.');
        setCallUiState(false);
        el.micStatus.textContent = 'Line idle. Ready to redial.';
      }
    };

    ws.onerror = () => {
      el.micStatus.textContent = 'WebSocket error connecting to /mock-relay.';
    };
  }

  function hangupCall() {
    stopSpeaking();
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'mock_hangup' }));
      ws.close();
    }
    setCallUiState(false);
    appendTranscript('system', 'Caller hung up.');
    el.micStatus.textContent = 'Hung up. Click Dial Moss again to test callback recognition!';
  }

  function triggerBargeIn() {
    if (!callActive) return;
    stopSpeaking();
    const cutText = (currentMossBuffer || lastSpokenMoss || '').slice(0, 48);
    currentMossBubble = null;
    currentMossBuffer = '';
    sendWire({
      type: 'interrupt',
      utteranceUntilInterrupt: cutText,
      durationUntilInterruptMs: 900,
    });
    appendTranscript('system', `Caller barged in (interrupt sent)`);
    el.promptInput.focus();
  }

  function sendSpeechPrompt(text) {
    const trimmed = text.trim();
    if (!trimmed || !callActive) return;
    stopSpeaking();
    currentMossBubble = null;
    currentMossBuffer = '';
    appendTranscript('caller', trimmed, 'YOU (SPEECH)');
    sendWire({
      type: 'prompt',
      voicePrompt: trimmed,
      lang: 'en-US',
      last: true,
    });
  }

  function sendDtmfDigit(digit) {
    playDtmfTone(digit);
    if (!callActive) return;
    stopSpeaking();
    currentMossBubble = null;
    currentMossBuffer = '';
    appendTranscript('caller', `[Pressed Keypad ${digit}]`, 'YOU (DTMF)');
    sendWire({
      type: 'dtmf',
      digit: String(digit),
    });
  }

  // Web Speech API Microphone Support
  function stopRecognition() {
    isListening = false;
    el.pttBtn.classList.remove('listening');
    el.pttBtn.textContent = 'Mic: Speak';
    if (recognition) {
      try { recognition.stop(); } catch { /* ignore */ }
    }
  }

  function toggleSpeechRecognition() {
    if (!callActive) return;
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      el.micStatus.textContent = 'Web Speech API not supported in this browser — use the text input or DTMF keypad.';
      return;
    }

    if (isListening) {
      stopRecognition();
      return;
    }

    // If Moss is currently speaking, starting mic triggers authentic barge-in!
    if ('speechSynthesis' in window && window.speechSynthesis.speaking) {
      triggerBargeIn();
    }

    recognition = new SpeechRec();
    recognition.lang = 'en-US';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      isListening = true;
      el.pttBtn.classList.add('listening');
      el.pttBtn.textContent = 'Listening...';
      el.micStatus.textContent = 'Listening to your voice...';
    };

    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript;
      if (transcript) {
        sendSpeechPrompt(transcript);
      }
    };

    recognition.onerror = (event) => {
      el.micStatus.textContent = `Mic note: ${event.error}. You can also type below.`;
      stopRecognition();
    };

    recognition.onend = () => {
      stopRecognition();
    };

    recognition.start();
  }

  // Event Listeners
  el.dialBtn.addEventListener('click', dialMoss);
  el.hangupBtn.addEventListener('click', hangupCall);
  el.bargeInBtn.addEventListener('click', triggerBargeIn);
  el.silenceBtn.addEventListener('click', () => {
    if (!callActive || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'mock_silence' }));
    appendTranscript('system', 'Simulated 7s sea-fog silence...');
  });
  el.pttBtn.addEventListener('click', toggleSpeechRecognition);

  el.randomCallerBtn.addEventListener('click', () => {
    const suffix = String(Math.floor(1000 + Math.random() * 8999));
    el.callerPhoneInput.value = `+1415555${suffix}`;
  });

  el.dtmfKeypad.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-digit]');
    if (!btn) return;
    sendDtmfDigit(btn.dataset.digit);
  });

  el.promptForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = el.promptInput.value;
    if (!val.trim()) return;
    el.promptInput.value = '';
    sendSpeechPrompt(val);
  });

  el.quickChips.addEventListener('click', (e) => {
    const chip = e.target.closest('button[data-text]');
    if (!chip || !callActive) return;
    sendSpeechPrompt(chip.dataset.text);
  });

  el.clearFramesBtn.addEventListener('click', () => {
    el.frameLog.innerHTML = '';
    frameCount = 0;
    el.frameCountBadge.textContent = '0 frames';
  });

  el.outboundForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const phoneNumber = el.outboundPhone.value.trim();
    const pin = el.outboundPin.value.trim();
    el.outboundFeedback.className = 'outbound-feedback';
    el.outboundFeedback.textContent = 'Requesting outbound call...';

    try {
      const res = await fetch('/api/call-me', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber, pin }),
      });
      const data = await res.json();
      if (!res.ok) {
        el.outboundFeedback.classList.add('error');
        el.outboundFeedback.textContent = data.error || `Request failed (${res.status})`;
        return;
      }
      el.outboundFeedback.classList.add('ok');
      el.outboundFeedback.textContent = `Calling ${phoneNumber}! CallSid=${data.callSid} (Max ${data.maxDurationSeconds}s)`;
    } catch (err) {
      el.outboundFeedback.classList.add('error');
      el.outboundFeedback.textContent = err.message || 'Network error.';
    }
  });

  loadConfig();
})();
