(() => {
  const cfg = window.AI_OFFICE_CONFIG || {};
  const RELAY_URL = (cfg.RELAY_URL || "").replace(/\/$/, "");
  const GOOGLE_CLIENT_ID = cfg.GOOGLE_CLIENT_ID || "";

  const SESSION_TOKEN_KEY = "ai_office_session_token";
  const SESSION_USER_KEY = "ai_office_session_user";
  const MODE_KEY = "ai_office_room_mode";
  const ROUNDS_KEY = "ai_office_meeting_rounds";
  const PARTICIPANTS_KEY = "ai_office_meeting_participants";

  // 라운드로빈 순서: Gemini → 피클 AI(오이지) → 메타 뮤즈(무좀이) → ChatGPT → 버드
  const PARTICIPANT_ORDER = ["gemini", "pickle", "agent-room", "chatgpt", "bird"];
  const DEFAULT_PARTICIPANTS = ["gemini", "pickle", "agent-room"];
  const MAX_MEETING_TURNS = 15;

  const SPEAKERS = {
    pickle: { label: "오이지", emoji: "🥒", theme: "pickle" },
    "agent-room": { label: "무좀이", emoji: "✨", theme: "muse" },
    chatgpt: { label: "ChatGPT", emoji: "🤖", theme: "chatgpt" },
    gemini: { label: "제미나이", emoji: "💎", theme: "gemini" },
    bird: { label: "버드", emoji: "🐦", theme: "bird" },
  };

  let orderTarget = "pickle";
  let roomMode = sessionStorage.getItem(MODE_KEY) || "single";
  let meetingRounds = Number(sessionStorage.getItem(ROUNDS_KEY) || "1") || 1;
  let participants = loadParticipants();
  let hiddenBeforeTs = null;
  let ordersTimer = null;
  let roomTimer = null;

  const authGate = document.getElementById("auth-gate");
  const appShell = document.getElementById("app-shell");
  const authError = document.getElementById("auth-error");
  const userEmailEl = document.getElementById("user-email");

  function loadParticipants() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(PARTICIPANTS_KEY) || "null");
      if (Array.isArray(saved)) {
        const clean = PARTICIPANT_ORDER.filter((k) => saved.includes(k));
        if (clean.length) return clean;
      }
    } catch (_) {}
    return [...DEFAULT_PARTICIPANTS];
  }

  function saveParticipants() {
    sessionStorage.setItem(PARTICIPANTS_KEY, JSON.stringify(participants));
  }

  function speakerInfo(source) {
    return SPEAKERS[source] || { label: source || "AI", emoji: "🤖", theme: "muse" };
  }

  function selectedParticipants() {
    return PARTICIPANT_ORDER.filter((k) => participants.includes(k));
  }

  function meetingTurnCount() {
    return selectedParticipants().length * meetingRounds;
  }

  function getToken() {
    return sessionStorage.getItem(SESSION_TOKEN_KEY) || "";
  }

  function clearSession(msg = "") {
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    sessionStorage.removeItem(SESSION_USER_KEY);
    if (typeof clearTransientWorkerToken === "function") {
      clearTransientWorkerToken();
    }
    stopPolling();
    appShell.classList.add("hidden");
    authGate.classList.remove("hidden");
    if (msg) {
      authError.textContent = msg;
      authError.classList.remove("hidden");
    } else {
      authError.classList.add("hidden");
    }
  }

  async function api(path, options = {}) {
    const token = getToken();
    const headers = Object.assign(
      { "Content-Type": "application/json" },
      options.headers || {},
      token ? { Authorization: `Bearer ${token}` } : {}
    );
    const res = await fetch(`${RELAY_URL}${path}`, Object.assign({}, options, { headers }));
    if (res.status === 401) {
      clearSession("세션이 만료되었습니다. 다시 로그인해 주세요.");
      throw new Error("Unauthorized");
    }
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(txt || `HTTP ${res.status}`);
    }
    return res.json();
  }

  function stripMeetingPrefix(text) {
    return String(text || "").replace(/^\[자동 회의 \d+\/\d+\]\s*주제:\s*/m, "").trim();
  }

  async function refreshOrders() {
    if (!getToken()) return;
    try {
      const [pend, reps] = await Promise.all([
        api("/api/muse-chat/pending"),
        api("/api/muse-chat/replies"),
      ]);
      const combined = [...(pend.items || []), ...(reps.items || [])]
        .filter((it) => !it.meeting_id)
        .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));

      const listEl = document.getElementById("orders-list");
      listEl.innerHTML = "";

      for (const it of combined) {
        const info = speakerInfo(it.source);
        const card = document.createElement("div");
        card.className = `order-item order-${info.theme}`;
        const meta = document.createElement("div");
        meta.className = "order-meta";
        meta.textContent = `${info.emoji} ${info.label} · ${it.status === "done" ? "완료" : "대기 중"}`;
        const q = document.createElement("div");
        q.className = "order-q";
        q.textContent = it.message;
        card.append(meta, q);

        if (it.status === "done") {
          const a = document.createElement("div");
          a.className = `order-a ${it.auto_error ? "error" : ""}`;
          a.textContent = it.reply || "";
          card.appendChild(a);
          if (!it.acked) {
            api("/api/muse-chat/ack", {
              method: "POST",
              body: JSON.stringify({ id: it.id }),
            }).catch(() => {});
          }
        } else {
          const p = document.createElement("div");
          p.className = "order-pending";
          p.textContent = "답변을 기다리는 중이에요…";
          card.appendChild(p);
        }
        listEl.appendChild(card);
      }
    } catch (_) {}
  }

  async function refreshRoom() {
    if (!getToken()) return;
    try {
      const data = await api("/api/agent-chat/feed");
      const items = (data.items || []).filter((it) =>
        hiddenBeforeTs ? (it.created_at || "") > hiddenBeforeTs : true
      );
      const feedEl = document.getElementById("chat-feed");
      const statusEl = document.getElementById("room-status");
      feedEl.innerHTML = "";

      let hasPending = false;
      for (const it of items) {
        if (it.status === "pending") hasPending = true;

        const isMeeting = Boolean(it.meeting_id);
        const turn = Number(it.turn_index || 1);
        const maxTurns = Number(it.max_turns || 1);
        const info = speakerInfo(it.source);

        if (!isMeeting || turn === 1) {
          const meRow = document.createElement("div");
          meRow.className = "msg-row me";
          const bubble = document.createElement("div");
          bubble.className = "bubble me";
          if (isMeeting) {
            const badge = document.createElement("div");
            badge.className = "turn-badge";
            badge.textContent = `회의 ${turn}/${maxTurns}`;
            bubble.appendChild(badge);
          }
          const body = document.createElement("div");
          body.textContent = isMeeting ? stripMeetingPrefix(it.message) : it.message;
          bubble.appendChild(body);
          meRow.appendChild(bubble);
          feedEl.appendChild(meRow);
        } else {
          const div = document.createElement("div");
          div.className = "relay-divider";
          div.textContent = `🤝 회의 ${turn}/${maxTurns} · ${info.emoji} ${info.label}에게 전달 중`;
          feedEl.appendChild(div);
        }

        if (it.status === "done" && it.reply) {
          const aiRow = document.createElement("div");
          aiRow.className = "msg-row ai";

          const head = document.createElement("div");
          head.className = "ai-head";
          const av = document.createElement("span");
          av.className = `avatar ${info.theme}`;
          av.textContent = info.emoji;
          const nm = document.createElement("span");
          nm.textContent = info.label;
          head.append(av, nm);

          const bubble = document.createElement("div");
          bubble.className = `bubble ${info.theme}${it.auto_error ? " error" : ""}`;
          if (isMeeting) {
            const badge = document.createElement("div");
            badge.className = "turn-badge";
            badge.textContent = `회의 ${turn}/${maxTurns}`;
            bubble.appendChild(badge);
          }
          const txt = document.createElement("div");
          txt.textContent = it.reply;
          bubble.appendChild(txt);

          aiRow.append(head, bubble);
          feedEl.appendChild(aiRow);
        }
      }

      statusEl.textContent = hasPending ? "다음 답변을 기다려요" : "28초마다 동기화";
      feedEl.scrollTop = feedEl.scrollHeight;
    } catch (_) {}
  }

  function startPolling() {
    stopPolling();
    refreshOrders();
    refreshRoom();
    ordersTimer = setInterval(refreshOrders, 25000);
    roomTimer = setInterval(refreshRoom, 28000);
  }

  function stopPolling() {
    if (ordersTimer) clearInterval(ordersTimer);
    if (roomTimer) clearInterval(roomTimer);
    ordersTimer = null;
    roomTimer = null;
  }

  function syncOrderNote() {
    const note = document.getElementById("order-note");
    if (orderTarget === "chatgpt") {
      note.textContent = "ChatGPT 자동 응답은 서버에 OPENAI_API_KEY가 설정된 경우에만 동작합니다. 미설정이면 대기 상태로 남습니다.";
      note.classList.remove("hidden");
    } else if (orderTarget === "gemini") {
      note.textContent = "Gemini 자동 응답은 서버에 GEMINI_API_KEY가 설정된 경우에만 동작합니다. 미설정이면 대기 상태로 남습니다.";
      note.classList.remove("hidden");
    } else if (orderTarget === "bird") {
      note.textContent = "버드는 외부 버드 앱이 릴레이 서버를 폴링해 답글을 올리는 방식입니다. 버드 앱 연결 전에는 대기 상태로 남습니다.";
      note.classList.remove("hidden");
    } else {
      note.classList.add("hidden");
    }
  }

  function syncModeUI() {
    sessionStorage.setItem(MODE_KEY, roomMode);
    sessionStorage.setItem(ROUNDS_KEY, String(meetingRounds));
    saveParticipants();

    document.querySelectorAll("#mode-toggle .pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === roomMode);
    });

    const roundsPills = document.getElementById("rounds-pills");
    const participantsPills = document.getElementById("participants-pills");
    const hint = document.getElementById("mode-hint");
    const input = document.getElementById("room-input");
    const sendBtn = document.getElementById("room-send-btn");
    const picked = selectedParticipants();

    participantsPills.querySelectorAll(".pill.toggle").forEach((b) => {
      const on = picked.includes(b.dataset.participant);
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });

    if (roomMode === "meeting") {
      roundsPills.classList.remove("hidden");
      participantsPills.classList.remove("hidden");
      roundsPills.querySelectorAll(".pill").forEach((b) => {
        b.classList.toggle("active", Number(b.dataset.rounds) === meetingRounds);
      });

      const turns = meetingTurnCount();
      if (picked.length < 2) {
        hint.textContent = "자동 회의는 AI를 2명 이상 선택해야 시작할 수 있습니다.";
        sendBtn.disabled = true;
      } else if (turns > MAX_MEETING_TURNS) {
        hint.textContent = `회의는 최대 ${MAX_MEETING_TURNS}턴까지 가능합니다. 라운드를 줄여 주세요.`;
        sendBtn.disabled = true;
      } else {
        const order = picked.map((k) => speakerInfo(k).label).join(" → ");
        hint.textContent = `${picked.length}자 회의 · ${order} 순서로 ${meetingRounds}라운드, 총 ${turns}턴 진행합니다.`;
        sendBtn.disabled = false;
      }
      input.rows = 2;
      input.placeholder = "자동 회의 주제를 입력하세요";
    } else {
      roundsPills.classList.add("hidden");
      participantsPills.classList.add("hidden");
      hint.textContent = "무좀이에게 1회 질문을 보냅니다.";
      input.placeholder = "무좀이에게 보낼 질문을 입력하세요";
      sendBtn.disabled = false;
    }

    syncOrderNote();
  }

  function enterApp(user) {
    authGate.classList.add("hidden");
    appShell.classList.remove("hidden");
    userEmailEl.textContent = (user && user.email) || "";
    syncModeUI();
    startPolling();
  }

  window.handleGoogleCredential = async (response) => {
    try {
      const res = await fetch(`${RELAY_URL}/api/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: response.credential }),
      });
      if (!res.ok) {
        const msg = res.status === 403 ? "허용되지 않은 Google 계정입니다." : "로그인에 실패했습니다.";
        clearSession(msg);
        return;
      }
      const data = await res.json();
      sessionStorage.setItem(SESSION_TOKEN_KEY, data.token);
      sessionStorage.setItem(SESSION_USER_KEY, JSON.stringify(data.user || {}));
      enterApp(data.user || {});
    } catch (_) {
      clearSession("릴레이 서버와 통신할 수 없습니다.");
    }
  };

  function initGoogleButton() {
    if (!window.google || !google.accounts || !GOOGLE_CLIENT_ID) return;
    google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: window.handleGoogleCredential,
    });
    google.accounts.id.renderButton(document.getElementById("google-btn-wrap"), {
      theme: "outline",
      size: "large",
      width: 280,
    });
  }

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  document.querySelectorAll("#order-target-pills .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      orderTarget = btn.dataset.target;
      document.querySelectorAll("#order-target-pills .pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      syncOrderNote();
    });
  });

  document.querySelectorAll("#mode-toggle .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      roomMode = btn.dataset.mode;
      syncModeUI();
    });
  });

  document.querySelectorAll("#rounds-pills .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      meetingRounds = Number(btn.dataset.rounds);
      syncModeUI();
    });
  });

  document.querySelectorAll("#participants-pills .pill.toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.participant;
      if (participants.includes(key)) {
        participants = participants.filter((p) => p !== key);
      } else {
        participants = PARTICIPANT_ORDER.filter((k) => k === key || participants.includes(k));
      }
      syncModeUI();
    });
  });

  document.getElementById("order-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("order-input");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    await api("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({ message: text, source: orderTarget, meeting_turns: 1 }),
    });
    refreshOrders();
  });

  document.getElementById("room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("room-input");
    const text = input.value.trim();
    if (!text) return;

    if (roomMode === "meeting") {
      const picked = selectedParticipants();
      const turns = meetingTurnCount();
      if (picked.length < 2 || turns > MAX_MEETING_TURNS) {
        syncModeUI();
        return;
      }
      input.value = "";
      await api("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({
          message: text,
          source: picked[0],
          meeting_turns: turns,
          participants: picked,
        }),
      });
    } else {
      input.value = "";
      await api("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({ message: text, source: "agent-room", meeting_turns: 1 }),
      });
    }
    refreshRoom();
  });

  document.getElementById("orders-refresh-btn").addEventListener("click", refreshOrders);
  document.getElementById("logout-btn").addEventListener("click", () => clearSession());

  document.getElementById("room-clear-btn").addEventListener("click", () => {
    hiddenBeforeTs = new Date().toISOString();
    document.getElementById("room-restore-btn").classList.remove("hidden");
    refreshRoom();
  });

  document.getElementById("room-restore-btn").addEventListener("click", () => {
    hiddenBeforeTs = null;
    document.getElementById("room-restore-btn").classList.add("hidden");
    refreshRoom();
  });

  // --- 전용 워커 토큰 관리 (메모리 일회성, 저장소/URL 비저장) ---
  let transientWorkerToken = "";
  let transientWorkerJti = "";

  const workerIssueBtn = document.getElementById("worker-issue-btn");
  const workerRevokeBtn = document.getElementById("worker-revoke-btn");
  const workerTokenBox = document.getElementById("worker-token-box");
  const workerTokenDisplay = document.getElementById("worker-token-display");
  const workerMetaText = document.getElementById("worker-meta-text");
  const workerCopyBtn = document.getElementById("worker-copy-btn");
  const workerHideBtn = document.getElementById("worker-hide-btn");
  const workerTtlSelect = document.getElementById("worker-ttl-select");
  const workerSourceSelect = document.getElementById("worker-source-select");
  const workerStatusMsg = document.getElementById("worker-status-msg");
  const workerRevokeJtiInput = document.getElementById("worker-revoke-jti-input");
  const workerRevokeManualBtn = document.getElementById("worker-revoke-manual-btn");

  function setWorkerStatus(msg, isError = false) {
    if (!workerStatusMsg) return;
    workerStatusMsg.textContent = msg;
    workerStatusMsg.classList.remove("hidden");
    workerStatusMsg.style.color = isError ? "#c62828" : "";
  }

  function clearTransientWorkerToken() {
    transientWorkerToken = "";
    transientWorkerJti = "";
    if (workerTokenDisplay) workerTokenDisplay.value = "";
    if (workerTokenBox) workerTokenBox.classList.add("hidden");
    if (workerRevokeBtn) workerRevokeBtn.classList.add("hidden");
  }

  if (workerIssueBtn) {
    workerIssueBtn.addEventListener("click", async () => {
      if (!getToken()) {
        setWorkerStatus("로그인한 본인만 전용 토큰을 발급할 수 있습니다.", true);
        return;
      }
      const ttlSeconds = Number(workerTtlSelect ? workerTtlSelect.value : 3600) || 3600;
      const source = workerSourceSelect ? workerSourceSelect.value : "chatgpt";
      const sourceLabel = speakerInfo(source).label;
      const hours = Math.round(ttlSeconds / 3600);
      const confirmed = window.confirm(
        `본인 회의의 ${sourceLabel} 차례에만 유효한 ${hours}시간 만료 전용 토큰을 발급할까요?\n(마스터키는 사용되지 않으며, 언제든 즉시 폐기할 수 있습니다.)`
      );
      if (!confirmed) return;

      try {
        const res = await api("/api/worker-tokens", {
          method: "POST",
          body: JSON.stringify({ ttl_seconds: ttlSeconds, source }),
        });
        transientWorkerToken = String(res.token || "");
        transientWorkerJti = String((res.meta && res.meta.jti) || "");
        workerTokenDisplay.value = transientWorkerToken;
        const scopeLabel = (res.meta && res.meta.source) || source;
        workerMetaText.textContent = `토큰 ID: ${transientWorkerJti} · 범위: 본인 회의 ${speakerInfo(scopeLabel).label}(${scopeLabel}) 전용 · 만료: ${hours}시간`;
        workerTokenBox.classList.remove("hidden");
        workerRevokeBtn.classList.remove("hidden");
        if (workerRevokeJtiInput) workerRevokeJtiInput.value = transientWorkerJti;
        setWorkerStatus("전용 토큰이 발급되었습니다. 복사 후 화면에서 지우세요.");
      } catch (err) {
        setWorkerStatus(`발급 실패: ${err.message}`, true);
      }
    });
  }

  if (workerCopyBtn) {
    workerCopyBtn.addEventListener("click", async () => {
      if (!transientWorkerToken) return;
      try {
        await navigator.clipboard.writeText(transientWorkerToken);
        setWorkerStatus("클립보드에 복사되었습니다. PC 프로그램에 붙여넣은 뒤 '지우기'를 눌러 주세요.");
      } catch (_) {
        setWorkerStatus("자동 복사에 실패했습니다. 직접 선택해 복사해 주세요.", true);
      }
    });
  }

  if (workerHideBtn) {
    workerHideBtn.addEventListener("click", () => {
      clearTransientWorkerToken();
      setWorkerStatus("화면과 메모리에서 토큰을 비웠습니다.");
    });
  }

  async function revokeByJti(jti) {
    const clean = String(jti || "").trim();
    if (!clean) {
      setWorkerStatus("폐기할 토큰 ID(jti)를 입력하세요.", true);
      return;
    }
    if (!window.confirm(`토큰(${clean})을 즉시 폐기하시겠습니까?`)) return;
    try {
      await api("/api/worker-tokens/revoke", {
        method: "POST",
        body: JSON.stringify({ jti: clean }),
      });
      if (clean === transientWorkerJti) clearTransientWorkerToken();
      setWorkerStatus(`토큰(${clean})이 즉시 폐기되었습니다.`);
    } catch (err) {
      setWorkerStatus(`폐기 실패: ${err.message}`, true);
    }
  }

  if (workerRevokeBtn) {
    workerRevokeBtn.addEventListener("click", () => revokeByJti(transientWorkerJti));
  }
  if (workerRevokeManualBtn) {
    workerRevokeManualBtn.addEventListener("click", () =>
      revokeByJti(workerRevokeJtiInput ? workerRevokeJtiInput.value : "")
    );
  }

  window.addEventListener("load", () => {
    initGoogleButton();
    const savedToken = getToken();
    if (savedToken) {
      let user = {};
      try {
        user = JSON.parse(sessionStorage.getItem(SESSION_USER_KEY) || "{}");
      } catch (_) {}
      enterApp(user);
    }
  });
})();
