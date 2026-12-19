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
    if (typeof resetBirdPanel === "function") {
      resetBirdPanel();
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
    let res;
    try {
      res = await fetch(`${RELAY_URL}${path}`, Object.assign({}, options, { headers }));
    } catch (_) {
      const netErr = new Error("서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.");
      netErr.status = 0;
      throw netErr;
    }
    if (res.status === 401) {
      clearSession("세션이 만료되었습니다. 다시 로그인해 주세요.");
      const err = new Error("세션이 만료되었습니다. 다시 로그인해 주세요.");
      err.status = 401;
      throw err;
    }
    if (!res.ok) {
      const txt = await res.text();
      let detail = txt;
      try {
        const parsed = JSON.parse(txt);
        if (parsed && typeof parsed.detail === "string") detail = parsed.detail;
      } catch (_) {}
      const err = new Error(detail || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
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
    // 같은 폴링 주기에 맞춰 버드 차례 대기 항목도 갱신한다.
    refreshBirdPending();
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
      if (btn.dataset.tab === "room") refreshBirdPending();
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

  // --- 🐦 버드 차례 응답 패널 ---
  // 로그인된 대시보드 세션 그대로 GET /api/agent-chat/pending?source=bird 로 조회하고
  // POST /api/agent-chat/reply 로 답글을 전송한다. (토큰을 별도로 붙여넣지 않음)
  const BIRD_PENDING_PATH = "/api/agent-chat/pending?source=bird";
  const BIRD_REPLY_PATH = "/api/agent-chat/reply";
  let birdPendingItems = [];
  let birdPendingSignature = "";
  let birdSendingIds = new Set();
  let birdDrafts = new Map();
  let birdErrors = new Map();
  let birdNoticeTimer = null;

  function resetBirdPanel() {
    birdPendingItems = [];
    birdPendingSignature = "";
    birdSendingIds = new Set();
    birdDrafts = new Map();
    birdErrors = new Map();
    if (birdNoticeTimer) clearTimeout(birdNoticeTimer);
    birdNoticeTimer = null;
    const itemsEl = document.getElementById("bird-items");
    if (itemsEl) itemsEl.textContent = "";
    const statusEl = document.getElementById("bird-status");
    if (statusEl) {
      statusEl.textContent = "확인 중…";
      statusEl.classList.remove("active", "error");
    }
    const noticeEl = document.getElementById("bird-notice");
    if (noticeEl) {
      noticeEl.textContent = "";
      noticeEl.classList.add("hidden");
      noticeEl.classList.remove("error");
    }
  }

  function birdStripHeader(text) {
    const raw = String(text || "");
    const stripped = raw.replace(/^\[자동 회의 \d+\/\d+\]\s*주제:[^\n]*\n?/m, "").trim();
    return stripped || raw.trim();
  }

  function birdErrorMessage(err, kind) {
    const status = err && err.status;
    if (status === 409) {
      return "이미 처리된 차례입니다(중복 전송 차단). 새로고침 후 최신 대기 항목을 확인해 주세요.";
    }
    if (status === 401) return "로그인 세션이 만료되었습니다. 다시 로그인해 주세요.";
    if (status === 403) {
      return "이 차례에 답글을 보낼 권한이 없습니다. 본인 소유 회의의 버드 차례만 응답할 수 있습니다.";
    }
    if (status === 404) return "해당 대기 항목을 찾을 수 없습니다. 새로고침해 주세요.";
    if (status === 429) return "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.";
    if (status === 400 || status === 422) return "답글 내용을 확인해 주세요.";
    if (status === 0) return "서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.";
    if (kind === "load") return "버드 차례를 불러오지 못했습니다. 잠시 후 새로고침해 주세요.";
    return "버드 답글 전송에 실패했습니다. 잠시 후 다시 시도해 주세요.";
  }

  function setBirdNotice(text, isError = false, autoHideMs = 0) {
    const el = document.getElementById("bird-notice");
    if (!el) return;
    if (birdNoticeTimer) clearTimeout(birdNoticeTimer);
    birdNoticeTimer = null;
    if (!text) {
      el.textContent = "";
      el.classList.add("hidden");
      el.classList.remove("error");
      return;
    }
    el.textContent = text;
    el.classList.toggle("error", Boolean(isError));
    el.classList.remove("hidden");
    if (autoHideMs > 0) {
      birdNoticeTimer = setTimeout(() => setBirdNotice(""), autoHideMs);
    }
  }

  function birdCardSelector(itemId) {
    const safeId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(itemId) : String(itemId).replace(/"/g, '\\"');
    return `.bird-item[data-id="${safeId}"]`;
  }

  function updateBirdCardError(itemId) {
    const card = document.querySelector(birdCardSelector(itemId));
    if (!card) return;
    const el = card.querySelector(".bird-item-error");
    if (!el) return;
    const msg = birdErrors.get(itemId) || "";
    el.textContent = msg;
    el.classList.toggle("hidden", !msg);
  }

  function setBirdCardSending(itemId, sending) {
    const card = document.querySelector(birdCardSelector(itemId));
    if (!card) return;
    const btn = card.querySelector(".bird-send-btn");
    if (!btn) return;
    btn.disabled = Boolean(sending);
    btn.textContent = sending ? "전송 중…" : "버드 답글 전송";
  }

  function buildBirdCard(it) {
    const card = document.createElement("div");
    card.className = "bird-item";
    card.dataset.id = it.id;

    const meta = document.createElement("div");
    meta.className = "bird-item-meta";
    const badge = document.createElement("span");
    badge.className = "turn-badge";
    badge.textContent = it.meeting_id
      ? `회의 ${Number(it.turn_index || 1)}/${Number(it.max_turns || 1)}`
      : "1회 지시";
    const topic = document.createElement("span");
    topic.className = "bird-item-topic";
    topic.textContent = it.topic || stripMeetingPrefix(it.message) || "(주제 없음)";
    meta.append(badge, topic);

    const msgLabel = document.createElement("div");
    msgLabel.className = "label";
    msgLabel.textContent = it.meeting_id ? "직전 발언 / 요청 내용" : "요청 내용";

    const msg = document.createElement("div");
    msg.className = "bird-item-message";
    msg.textContent = birdStripHeader(it.message) || topic.textContent;

    const ta = document.createElement("textarea");
    ta.className = "bird-reply-input";
    ta.rows = 3;
    ta.placeholder = "버드의 답글을 입력하세요";
    ta.value = birdDrafts.get(it.id) || "";
    ta.addEventListener("input", () => birdDrafts.set(it.id, ta.value));

    const actions = document.createElement("div");
    actions.className = "bird-item-actions";
    const errEl = document.createElement("span");
    errEl.className = "bird-item-error";
    const errText = birdErrors.get(it.id) || "";
    errEl.textContent = errText;
    if (!errText) errEl.classList.add("hidden");

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "primary-btn bird-send-btn";
    const sending = birdSendingIds.has(it.id);
    btn.disabled = sending;
    btn.textContent = sending ? "전송 중…" : "버드 답글 전송";
    btn.addEventListener("click", () => sendBirdReply(it.id));

    actions.append(errEl, btn);
    card.append(meta, msgLabel, msg, ta, actions);
    return card;
  }

  function renderBirdPending(items) {
    const itemsEl = document.getElementById("bird-items");
    const statusEl = document.getElementById("bird-status");
    if (!itemsEl || !statusEl) return;

    const previous = birdPendingItems;
    birdPendingItems = items;

    // 현재 화면에 입력 중인 초안을 보존한다.
    if (previous.length) {
      itemsEl.querySelectorAll(".bird-item").forEach((card) => {
        const id = card.dataset.id;
        const ta = card.querySelector(".bird-reply-input");
        if (id && ta) birdDrafts.set(id, ta.value);
      });
    }

    // 목록에서 사라진 항목의 초안·오류는 정리한다.
    const liveIds = new Set(items.map((it) => it.id));
    for (const id of Array.from(birdDrafts.keys())) {
      if (!liveIds.has(id)) birdDrafts.delete(id);
    }
    for (const id of Array.from(birdErrors.keys())) {
      if (!liveIds.has(id)) birdErrors.delete(id);
    }
    for (const id of Array.from(birdSendingIds)) {
      if (!liveIds.has(id)) birdSendingIds.delete(id);
    }

    statusEl.classList.remove("error");
    if (items.length === 0) {
      statusEl.textContent = "현재 버드 차례 대기 항목 없음";
      statusEl.classList.remove("active");
    } else {
      statusEl.textContent = `${items.length}건 대기 중 · 28초마다 자동 확인`;
      statusEl.classList.add("active");
    }

    const signature = items
      .map((it) => [it.id, it.turn_index || "", it.max_turns || "", it.meeting_id || "", it.created_at || ""].join(":"))
      .join("|") + "|sending:" + Array.from(birdSendingIds).sort().join(",");
    if (signature === birdPendingSignature) return;
    birdPendingSignature = signature;

    itemsEl.textContent = "";
    for (const it of items) {
      itemsEl.appendChild(buildBirdCard(it));
    }
  }

  async function refreshBirdPending(options = {}) {
    if (!getToken()) return;
    try {
      const data = await api(BIRD_PENDING_PATH);
      const items = Array.isArray(data && data.items) ? data.items : [];
      if (options.force) birdPendingSignature = "";
      renderBirdPending(items);
    } catch (err) {
      if (err && err.status === 401) return; // clearSession이 로그인 화면으로 전환
      const statusEl = document.getElementById("bird-status");
      if (statusEl) {
        statusEl.textContent = birdErrorMessage(err, "load");
        statusEl.classList.remove("active");
        statusEl.classList.add("error");
      }
    }
  }

  async function sendBirdReply(itemId) {
    if (birdSendingIds.has(itemId)) return;
    const it = birdPendingItems.find((x) => x.id === itemId);
    if (!it) return;
    const card = document.querySelector(birdCardSelector(itemId));
    const ta = card ? card.querySelector(".bird-reply-input") : null;
    const text = String((ta ? ta.value : birdDrafts.get(itemId)) || "").trim();
    if (!text) {
      birdErrors.set(itemId, "답글 내용을 입력해 주세요.");
      updateBirdCardError(itemId);
      if (ta) ta.focus();
      return;
    }

    // 클릭 즉시 잠금(loading) 처리해 중복 전송을 막는다.
    birdSendingIds.add(itemId);
    birdErrors.delete(itemId);
    updateBirdCardError(itemId);
    setBirdCardSending(itemId, true);

    try {
      await api(BIRD_REPLY_PATH, {
        method: "POST",
        body: JSON.stringify({ id: itemId, reply: text }),
      });
      birdDrafts.delete(itemId);
      birdErrors.delete(itemId);
      birdSendingIds.delete(itemId);
      setBirdNotice("🐦 버드 답글이 전송되었습니다. 다음 차례로 넘어갑니다.", false, 6000);
      await refreshBirdPending();
      refreshRoom();
      refreshOrders();
    } catch (err) {
      birdSendingIds.delete(itemId);
      const msg = birdErrorMessage(err, "reply");
      birdErrors.set(itemId, msg);
      updateBirdCardError(itemId);
      setBirdCardSending(itemId, false);
      if (err && err.status === 401) return; // 로그인 화면 전환 메시지로 안내됨
      setBirdNotice(`⚠️ ${msg}`, true, err && err.status === 409 ? 0 : 15000);
      if (err && (err.status === 409 || err.status === 404)) {
        // 이미 처리된 항목은 대기 목록에서 사라지므로 패널 알림으로 계속 안내한다.
        await refreshBirdPending();
      }
    }
  }

  const birdRefreshBtn = document.getElementById("bird-refresh-btn");
  if (birdRefreshBtn) {
    birdRefreshBtn.addEventListener("click", () => {
      setBirdNotice("");
      refreshBirdPending({ force: true });
    });
  }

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
