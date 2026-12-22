(() => {
  const cfg = window.AI_OFFICE_CONFIG || {};
  const RELAY_URL = (cfg.RELAY_URL || "").replace(/\/$/, "");
  const GOOGLE_CLIENT_ID = cfg.GOOGLE_CLIENT_ID || "";

  const SESSION_TOKEN_KEY = "ai_office_session_token";
  const SESSION_USER_KEY = "ai_office_session_user";
  const MODE_KEY = "ai_office_room_mode";
  const ROUNDS_KEY = "ai_office_meeting_rounds";
  const PARTICIPANTS_KEY = "ai_office_meeting_participants";

  // 라운드로빈 순서: Gemini → 피클 AI(오이지) → 메타 뮤즈(무좀이) → ChatGPT(GPT) → Claude → 버드
  const PARTICIPANT_ORDER = ["gemini", "pickle", "agent-room", "chatgpt", "claude", "bird"];
  const DEFAULT_PARTICIPANTS = ["gemini", "pickle", "agent-room"];
  const MAX_MEETING_TURNS = 15;

  const SPEAKERS = {
    pickle: { label: "오이지", emoji: "🥒", theme: "pickle" },
    "agent-room": { label: "무좀이", emoji: "✨", theme: "muse" },
    chatgpt: { label: "ChatGPT", emoji: "🤖", theme: "chatgpt" },
    gemini: { label: "제미나이", emoji: "💎", theme: "gemini" },
    claude: { label: "Claude", emoji: "🧠", theme: "claude" },
    bird: { label: "버드", emoji: "🐦", theme: "bird" },
  };

  // /api/participants 응답이 오기 전에도 화면이 깨지지 않도록 하는 기본 참여자 상태
  const DEFAULT_PARTICIPANTS_STATUS = [
    { id: "gemini", source: "gemini", label: "제미나이", emoji: "💎", mention: "@제미나이", status: "ready", note: "서버에서 즉시 응답 · 실시간 웹조회" },
    { id: "pickle", source: "pickle", label: "오이지", emoji: "🥒", mention: "@오이지", status: "polling", note: "5분 주기 확인" },
    { id: "agent-room", source: "agent-room", label: "무좀이", emoji: "✨", mention: "@무좀이", status: "polling", note: "외부 앱 폴링" },
    { id: "chatgpt", source: "chatgpt", label: "GPT", emoji: "🤖", mention: "@gpt", status: "unconfigured", note: "미연결 (API 키 필요)" },
    { id: "claude", source: "claude", label: "Claude", emoji: "🧠", mention: "@claude", status: "unconfigured", note: "미연결 (API 키 필요)" },
  ];
  const DEFAULT_MENTION_OPTIONS = [
    ...DEFAULT_PARTICIPANTS_STATUS.map((p) => ({
      mention: p.mention,
      source: p.source,
      label: p.label,
      emoji: p.emoji,
      status: p.status,
      note: p.note,
    })),
    { mention: "@전체", source: "all", label: "전체", emoji: "👥", status: "ready", note: "연결된 AI 전원에게 질문 (자동 회의)" },
  ];

  let orderTarget = "pickle";
  let roomMode = sessionStorage.getItem(MODE_KEY) || "single";
  let meetingRounds = Number(sessionStorage.getItem(ROUNDS_KEY) || "1") || 1;
  let participants = loadParticipants();
  let hiddenBeforeTs = null;
  let ordersTimer = null;
  let roomTimer = null;
  let participantsTimer = null;
  let independentTimer = null;

  let participantsStatus = [...DEFAULT_PARTICIPANTS_STATUS];
  let mentionOptions = [...DEFAULT_MENTION_OPTIONS];
  const participantsById = {};

  const authGate = document.getElementById("auth-gate");
  const appShell = document.getElementById("app-shell");
  const authError = document.getElementById("auth-error");
  const userEmailEl = document.getElementById("user-email");

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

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
    if (typeof resetIndependentPanel === "function") {
      resetIndependentPanel();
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

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    try {
      return d.toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
    } catch (_) {
      return "";
    }
  }

  // ---------------------------------------------------------------------------
  // 참여 AI 상태 바 · 멘션 자동완성 데이터
  // ---------------------------------------------------------------------------

  function statusIcon(status) {
    if (status === "ready") return "🟢";
    if (status === "polling") return "🟡";
    return "⚪";
  }

  function participantById(source) {
    return participantsById[source] || null;
  }

  function participantNote(source) {
    const info = participantById(source);
    return info ? info.note || "" : "";
  }

  function renderParticipantsBar() {
    const bar = document.getElementById("participants-bar");
    if (!bar) return;
    bar.textContent = "";
    for (const p of participantsStatus) {
      const chip = el("div", `participant-chip status-${p.status}`);
      chip.title = `${p.label} · ${p.note || p.status}`;

      const avatar = el("span", "p-avatar");
      avatar.textContent = p.emoji || "🤖";
      avatar.appendChild(el("span", "p-dot"));
      chip.appendChild(avatar);

      const info = el("div", "p-info");
      const name = el("span", "p-name");
      name.appendChild(document.createTextNode(p.label));
      name.appendChild(el("span", "p-status-icon", statusIcon(p.status)));
      info.appendChild(name);
      info.appendChild(el("span", "p-note", p.note || ""));
      chip.appendChild(info);
      bar.appendChild(chip);
    }
    syncGuideSub();
  }

  function syncGuideSub() {
    const sub = document.getElementById("guide-sub");
    if (!sub) return;
    const gemini = participantById("gemini");
    if (roomMode === "meeting") {
      sub.textContent = "참석 AI가 순서대로 토론합니다";
      return;
    }
    if (gemini && gemini.status === "unconfigured") {
      sub.textContent = "오이지(가) 대신 받아 드립니다 · 제미나이 미연결";
    } else {
      sub.textContent = "제미나이(가) 실시간 웹조회로 골라 드립니다";
    }
  }

  async function refreshParticipants() {
    if (!getToken()) return;
    try {
      const data = await api("/api/participants");
      const list = Array.isArray(data && data.participants) ? data.participants : [];
      if (list.length) {
        participantsStatus = list;
        for (const key of Object.keys(participantsById)) delete participantsById[key];
        for (const p of list) participantsById[p.source || p.id] = p;
        if (Array.isArray(data.mentions) && data.mentions.length) {
          mentionOptions = data.mentions;
        }
        renderParticipantsBar();
      }
    } catch (_) {
      // 상태 조회 실패 시 기본 상태를 유지한다.
    }
  }

  // ---------------------------------------------------------------------------
  // 탭 1: 비서실 지시
  // ---------------------------------------------------------------------------

  async function refreshOrders() {
    if (!getToken()) return;
    try {
      const [pend, reps] = await Promise.all([
        api("/api/muse-chat/pending"),
        api("/api/muse-chat/replies"),
      ]);
      const combined = [...(pend.items || []), ...(reps.items || [])]
        .filter((it) => !it.meeting_id && !it.review_id)
        .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));

      const listEl = document.getElementById("orders-list");
      listEl.textContent = "";

      for (const it of combined) {
        const info = speakerInfo(it.source);
        const card = el("div", `order-item order-${info.theme}`);
        const meta = el("div", "order-meta");
        meta.textContent = `${info.emoji} ${info.label} · ${it.status === "done" ? "완료" : "대기 중"}`;
        const q = el("div", "order-q", it.message);
        card.append(meta, q);

        if (it.status === "done") {
          const a = el("div", `order-a${it.auto_error ? " error" : ""}`, it.reply || "");
          card.appendChild(a);
          if (!it.acked) {
            api("/api/muse-chat/ack", {
              method: "POST",
              body: JSON.stringify({ id: it.id }),
            }).catch(() => {});
          }
        } else {
          card.appendChild(el("div", "order-pending", "답변을 기다리는 중이에요…"));
        }
        listEl.appendChild(card);
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // 탭 2: 에이전트 채팅방 타임라인
  // ---------------------------------------------------------------------------

  function buildAvatar(info, source) {
    const wrap = el("div", "avatar-wrap");
    const av = el("span", `avatar ${info.theme}`, info.emoji);
    wrap.appendChild(av);
    const p = participantById(source);
    const status = p ? p.status : (source === "pickle" || source === "agent-room" ? "polling" : "ready");
    wrap.appendChild(el("span", `avatar-dot ${status}`));
    return wrap;
  }

  function appendUserBubble(feedEl, it, isMeeting) {
    const row = el("div", "msg-row me");
    const bubble = el("div", "bubble me");
    const text = isMeeting ? stripMeetingPrefix(it.message) : it.message || "";

    // @멘션 토큰은 강조 표시하되 textContent 기반으로 안전하게 조립한다.
    const parts = String(text).split(/(@[가-힣A-Za-z0-9_-]+)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("@")) {
        bubble.appendChild(el("span", "mention-tag", part));
      } else {
        bubble.appendChild(document.createTextNode(part));
      }
    }
    row.appendChild(bubble);
    const time = formatTime(it.created_at);
    if (time) row.appendChild(el("div", "me-meta", time));
    feedEl.appendChild(row);
  }

  function appendAiReply(feedEl, it, info, { isMeeting, turn, maxTurns }) {
    const row = el("div", "msg-row ai");
    row.appendChild(buildAvatar(info, it.source));

    const col = el("div", "msg-col");
    const head = el("div", "msg-head");
    head.appendChild(el("span", "msg-name", it.source === "chatgpt" ? "GPT" : info.label));
    head.appendChild(el("span", "ai-badge", "AI"));
    if (isMeeting) {
      head.appendChild(el("span", "turn-badge", `회의 ${turn}/${maxTurns}`));
    }
    const time = formatTime(it.replied_at || it.created_at);
    if (time) head.appendChild(el("span", "msg-time", time));
    col.appendChild(head);

    const bubble = el("div", `bubble ${info.theme}${it.auto_error ? " error" : ""}`);
    bubble.appendChild(el("div", "bubble-text", it.reply || ""));
    col.appendChild(bubble);

    row.appendChild(col);
    feedEl.appendChild(row);
  }

  function appendPendingBubble(feedEl, it, info, { isMeeting, turn, maxTurns }) {
    const row = el("div", "msg-row ai");
    row.appendChild(buildAvatar(info, it.source));

    const col = el("div", "msg-col");
    const head = el("div", "msg-head");
    head.appendChild(el("span", "msg-name", it.source === "chatgpt" ? "GPT" : info.label));
    head.appendChild(el("span", "ai-badge", "AI"));
    if (isMeeting) {
      head.appendChild(el("span", "turn-badge", `회의 ${turn}/${maxTurns}`));
    }
    col.appendChild(head);

    let waitingNote = "답변을 기다리는 중이에요…";
    if (it.source === "pickle") waitingNote = "⏳ 오이지가 확인 중이에요… (5분 주기 확인)";
    else if (it.source === "agent-room") waitingNote = "⏳ 무좀이 답변을 기다리는 중이에요…";
    else if (it.source === "bird") waitingNote = "⏳ 버드 차례 대기 중이에요…";
    col.appendChild(el("div", `bubble ${info.theme} pending`, waitingNote));

    row.appendChild(col);
    feedEl.appendChild(row);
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
      const nearBottom = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 140;
      feedEl.textContent = "";

      let hasPending = false;
      for (const it of items) {
        if (it.review_id) continue; // 결론 비공개 1차 항목은 독립 검토 패널에서 표시
        if (it.status === "pending") hasPending = true;

        const isMeeting = Boolean(it.meeting_id);
        const turn = Number(it.turn_index || 1);
        const maxTurns = Number(it.max_turns || 1);
        const info = speakerInfo(it.source);

        if (!isMeeting || turn === 1) {
          if (isMeeting) {
            const topic = it.topic || stripMeetingPrefix(it.message);
            feedEl.appendChild(el("div", "meeting-divider", `🤝 자동 회의 시작 · ${topic} · 총 ${maxTurns}턴`));
          }
          appendUserBubble(feedEl, it, isMeeting);
        } else {
          feedEl.appendChild(el("div", "relay-divider", `🤝 회의 ${turn}/${maxTurns} · ${info.emoji} ${info.label} 차례`));
        }

        if (it.status === "done" && it.reply) {
          appendAiReply(feedEl, it, info, { isMeeting, turn, maxTurns });
        } else if (it.status === "pending") {
          appendPendingBubble(feedEl, it, info, { isMeeting, turn, maxTurns });
        }
      }

      statusEl.textContent = hasPending ? "⏳ 다음 답변을 기다려요" : "28초마다 동기화";
      if (nearBottom) feedEl.scrollTop = feedEl.scrollHeight;
    } catch (_) {}
    // 같은 폴링 주기에 맞춰 버드 차례 대기 항목도 갱신한다.
    refreshBirdPending();
  }

  function startPolling() {
    stopPolling();
    refreshOrders();
    refreshParticipants();
    refreshRoom();
    refreshIndependentReviews();
    ordersTimer = setInterval(refreshOrders, 25000);
    roomTimer = setInterval(refreshRoom, 28000);
    participantsTimer = setInterval(refreshParticipants, 60000);
    independentTimer = setInterval(refreshIndependentReviews, 30000);
  }

  function stopPolling() {
    if (ordersTimer) clearInterval(ordersTimer);
    if (roomTimer) clearInterval(roomTimer);
    if (participantsTimer) clearInterval(participantsTimer);
    if (independentTimer) clearInterval(independentTimer);
    ordersTimer = null;
    roomTimer = null;
    participantsTimer = null;
    independentTimer = null;
  }

  function syncOrderNote() {
    const note = document.getElementById("order-note");
    if (orderTarget === "chatgpt") {
      note.textContent = "ChatGPT 자동 응답은 서버에 OPENAI_API_KEY와 ENABLE_PAID_OPENAI_AUTO_REPLY=true가 설정된 경우에만 동작합니다. 미설정이면 대기 상태로 남습니다.";
      note.classList.remove("hidden");
    } else if (orderTarget === "gemini") {
      note.textContent = "Gemini 자동 응답은 서버에 GEMINI_API_KEY가 설정된 경우에만 동작합니다. 실시간 웹조회(Google Search)로 최신 정보를 확인하고 답변 아래 [참고 출처]를 붙입니다. 미설정이면 대기 상태로 남습니다.";
      note.classList.remove("hidden");
    } else if (orderTarget === "claude") {
      note.textContent = "Claude 자동 응답은 서버에 ANTHROPIC_API_KEY가 설정된 경우에만 동작합니다. 미설정이면 대기 상태로 남습니다.";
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
    const guideTitle = document.getElementById("guide-title");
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
        const r = Number(b.dataset.rounds);
        b.textContent = `${r}라운드 (${r * picked.length}턴)`;
        b.classList.toggle("active", r === meetingRounds);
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
      if (guideTitle) guideTitle.textContent = "자동 회의를 시작하세요";
      input.rows = 2;
      input.placeholder = "자동 회의 주제를 입력하세요";
    } else {
      roundsPills.classList.add("hidden");
      participantsPills.classList.add("hidden");
      hint.textContent = "편하게 질문하세요. 제미나이가 1차로 답하고, @이름으로 특정 AI에게 직접 물을 수 있어요.";
      if (guideTitle) guideTitle.textContent = "편하게 질문하세요";
      input.placeholder = "슈퍼팀에 메시지 보내기, @를 입력해 멘션";
      sendBtn.disabled = false;
    }
    closeMentionPopup();
    syncGuideSub();
    syncOrderNote();
  }

  function enterApp(user) {
    authGate.classList.add("hidden");
    appShell.classList.remove("hidden");
    userEmailEl.textContent = (user && user.email) || "";
    renderParticipantsBar();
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
      theme: "filled_black",
      size: "large",
      width: 280,
    });
  }

  // ---------------------------------------------------------------------------
  // 멘션 자동완성 (@ 입력 시 @제미나이·@오이지·@무좀이·@GPT·@Claude·@전체)
  // ---------------------------------------------------------------------------

  const roomInput = document.getElementById("room-input");
  const mentionPopup = document.getElementById("mention-popup");
  const MENTION_TRIGGER_RE = /(?:^|\s)@([^\s@]*)$/;
  let mentionState = { open: false, items: [], index: 0, start: -1, end: -1 };

  function mentionBlocked() {
    return !roomInput || roomMode !== "single";
  }

  function closeMentionPopup() {
    mentionState.open = false;
    mentionState.items = [];
    mentionState.index = 0;
    if (mentionPopup) {
      mentionPopup.classList.add("hidden");
      mentionPopup.textContent = "";
    }
  }

  function detectMentionTrigger() {
    if (mentionBlocked()) return null;
    const value = roomInput.value || "";
    const caret = roomInput.selectionStart != null ? roomInput.selectionStart : value.length;
    const before = value.slice(0, caret);
    const m = before.match(MENTION_TRIGGER_RE);
    if (!m) return null;
    const query = m[1] || "";
    const start = caret - query.length - 1; // '@' 위치
    return { query, start, end: caret };
  }

  function renderMentionPopup() {
    if (!mentionPopup) return;
    mentionPopup.textContent = "";
    mentionState.items.forEach((opt, idx) => {
      const btn = el("button", `mention-item${idx === mentionState.index ? " active" : ""}`);
      btn.type = "button";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", idx === mentionState.index ? "true" : "false");
      btn.appendChild(el("span", "mention-avatar", opt.emoji || "🤖"));

      const info = el("span", "mention-info");
      const name = el("span", "mention-name");
      name.appendChild(document.createTextNode(opt.label || opt.source));
      const small = el("small", "", opt.mention || "");
      name.appendChild(small);
      info.appendChild(name);
      const note = opt.note || "";
      info.appendChild(el("span", "mention-desc", note ? `${statusIcon(opt.status || "ready")} ${note}` : statusIcon(opt.status || "ready")));
      btn.appendChild(info);

      // mousedown으로 처리해 textarea blur 전에 선택되도록 한다.
      btn.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        selectMention(idx);
      });
      mentionPopup.appendChild(btn);
    });
    mentionPopup.classList.remove("hidden");
  }

  function updateMentionPopup() {
    const trigger = detectMentionTrigger();
    if (!trigger) {
      closeMentionPopup();
      return;
    }
    const q = trigger.query.toLowerCase();
    const matched = mentionOptions.filter((opt) => {
      const label = String(opt.label || "").toLowerCase();
      const mentionKey = String(opt.mention || "").replace(/^@/, "").toLowerCase();
      const source = String(opt.source || "").toLowerCase();
      return !q || label.startsWith(q) || mentionKey.startsWith(q) || source.startsWith(q);
    });
    if (!matched.length) {
      closeMentionPopup();
      return;
    }
    mentionState = { open: true, items: matched, index: 0, start: trigger.start, end: trigger.end };
    renderMentionPopup();
  }

  function selectMention(idx) {
    const opt = mentionState.items[idx];
    if (!opt || !roomInput) return;
    const value = roomInput.value;
    const insert = `${opt.mention} `;
    roomInput.value = value.slice(0, mentionState.start) + insert + value.slice(mentionState.end);
    const pos = mentionState.start + insert.length;
    closeMentionPopup();
    roomInput.focus();
    try {
      roomInput.setSelectionRange(pos, pos);
    } catch (_) {}
  }

  if (roomInput) {
    roomInput.addEventListener("input", updateMentionPopup);
    roomInput.addEventListener("click", () => {
      if (mentionState.open) updateMentionPopup();
    });
    roomInput.addEventListener("keydown", (ev) => {
      if (!mentionState.open || !mentionState.items.length) return;
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        mentionState.index = (mentionState.index + 1) % mentionState.items.length;
        renderMentionPopup();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        mentionState.index = (mentionState.index - 1 + mentionState.items.length) % mentionState.items.length;
        renderMentionPopup();
      } else if (ev.key === "Enter" || ev.key === "Tab") {
        ev.preventDefault();
        selectMention(mentionState.index);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closeMentionPopup();
      }
    });
    roomInput.addEventListener("blur", () => {
      // 클릭 선택(mousedown) 후 약간 늦게 닫는다.
      setTimeout(() => {
        if (mentionState.open) closeMentionPopup();
      }, 120);
    });
  }

  // ---------------------------------------------------------------------------
  // 이벤트 바인딩
  // ---------------------------------------------------------------------------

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
    if (mentionState.open && mentionState.items.length) {
      selectMention(mentionState.index);
      return;
    }
    const input = document.getElementById("room-input");
    const sendBtn = document.getElementById("room-send-btn");
    const statusEl = document.getElementById("room-status");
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
      closeMentionPopup();
      sendBtn.disabled = true;
      statusEl.textContent = "회의를 시작하고 있어요…";
      try {
        await api("/api/muse-chat/send", {
          method: "POST",
          body: JSON.stringify({
            message: text,
            source: picked[0],
            meeting_turns: turns,
            participants: picked,
          }),
        });
      } catch (err) {
        statusEl.textContent = `전송 실패: ${err.message}`;
      } finally {
        sendBtn.disabled = false;
      }
      refreshRoom();
      return;
    }

    // 일반 질문 모드: 서버가 @멘션을 해석해 대상 AI를 고르고, 제미나이는 즉시 답한다.
    input.value = "";
    closeMentionPopup();
    sendBtn.disabled = true;
    statusEl.textContent = "응답을 작성하고 있어요…";
    try {
      const res = await api("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({ message: text, source: "web", meeting_turns: 1 }),
      });
      await refreshRoom();
      if (res && res.waiting_for) {
        const w = speakerInfo(res.waiting_for);
        const note = participantNote(res.waiting_for);
        statusEl.textContent = `⏳ ${w.label} 답변 대기 중${note ? ` · ${note}` : ""}`;
      } else if (res && res.mode === "meeting") {
        statusEl.textContent = "🤝 자동 회의를 시작했어요";
      } else {
        statusEl.textContent = "28초마다 동기화";
      }
    } catch (err) {
      statusEl.textContent = `전송 실패: ${err.message}`;
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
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
    const elNotice = document.getElementById("bird-notice");
    if (!elNotice) return;
    if (birdNoticeTimer) clearTimeout(birdNoticeTimer);
    birdNoticeTimer = null;
    if (!text) {
      elNotice.textContent = "";
      elNotice.classList.add("hidden");
      elNotice.classList.remove("error");
      return;
    }
    elNotice.textContent = text;
    elNotice.classList.toggle("error", Boolean(isError));
    elNotice.classList.remove("hidden");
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
    const elErr = card.querySelector(".bird-item-error");
    if (!elErr) return;
    const msg = birdErrors.get(itemId) || "";
    elErr.textContent = msg;
    elErr.classList.toggle("hidden", !msg);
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

  // --- 🔒 결론 비공개 1차 (독립 검토) 패널 ---
  // 각 AI가 서로의 1차 결론을 보지 못한 상태로 1회씩 독립 검토한다.
  // 원본 CSV 업로드 없이 텍스트 전용이며, POST /api/independent-review 로 시작한다.
  const INDEPENDENT_LIST_PATH = "/api/independent-reviews";
  const INDEPENDENT_CREATE_PATH = "/api/independent-review";
  const INDEPENDENT_REVIEW_LABEL = "결론 비공개 1차";
  const INDEPENDENT_ITEM_ORDER = ["gemini", "pickle", "agent-room"];
  let independentReviews = [];
  let independentSignature = "";
  let independentSubmitting = false;

  const independentForm = document.getElementById("independent-form");
  const independentTopicInput = document.getElementById("independent-topic-input");
  const independentExcludeCheckbox = document.getElementById("independent-exclude-context");
  const independentShaInput = document.getElementById("independent-sha256-input");
  const independentCriteriaInput = document.getElementById("independent-criteria-input");
  const independentStartBtn = document.getElementById("independent-start-btn");
  const independentStatusEl = document.getElementById("independent-status");
  const independentErrorEl = document.getElementById("independent-error");
  const independentResultsEl = document.getElementById("independent-results");

  function setIndependentError(message) {
    if (!independentErrorEl) return;
    independentErrorEl.textContent = message || "";
    independentErrorEl.classList.toggle("hidden", !message);
  }

  function setIndependentStatus(text, state) {
    if (!independentStatusEl) return;
    independentStatusEl.textContent = text;
    independentStatusEl.classList.remove("active", "error");
    if (state) independentStatusEl.classList.add(state);
  }

  function independentErrorMessage(err) {
    const status = err && err.status;
    if (status === 422 || status === 400) return "입력값을 확인해 주세요. 원자료 SHA-256은 64자리 16진수여야 합니다.";
    if (status === 403) return "이 계정으로는 결론 비공개 1차를 실행할 수 없습니다.";
    if (status === 401) return "로그인 세션이 만료되었습니다. 다시 로그인해 주세요.";
    if (status === 429) return "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.";
    if (status === 0) return "서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.";
    return "결론 비공개 1차 실행에 실패했습니다. 잠시 후 다시 시도해 주세요.";
  }

  function buildIndependentItem(it) {
    const info = speakerInfo(it.source);
    const wrap = document.createElement("div");
    wrap.className = "independent-item";

    const head = document.createElement("div");
    head.className = "independent-item-head";
    head.appendChild(el("span", "", `${info.emoji} ${info.label}`));
    const done = it.status === "done";
    head.appendChild(
      el("span", `independent-item-status ${done ? "done" : "pending"}`, done ? "1차 결론 완료" : "1차 결론 대기 중")
    );
    wrap.appendChild(head);

    let text = "";
    if (done) {
      text = it.reply || (it.auto_error ? `⚠️ 자동 응답 실패: ${it.auto_error}` : "");
    } else if (it.source === "pickle") {
      text = "⏳ 오이지가 5분 주기로 확인해 1차 결론을 올려요…";
    } else if (it.source === "agent-room") {
      text = "⏳ 무좀이의 1차 결론을 기다리는 중이에요…";
    } else {
      text = "⏳ 1차 결론을 기다리는 중이에요…";
    }
    wrap.appendChild(el("div", `independent-item-text${done ? "" : " pending"}`, text));
    return wrap;
  }

  function buildIndependentReviewCard(review) {
    const card = document.createElement("div");
    card.className = "independent-review";

    const head = document.createElement("div");
    head.className = "independent-review-head";
    head.appendChild(el("span", "turn-badge independent-badge", `🔒 ${review.badge || INDEPENDENT_REVIEW_LABEL}`));
    const done = review.status === "completed";
    head.appendChild(
      el("span", `independent-item-status ${done ? "done" : "pending"}`, done ? "1차 결론 완료" : "1차 결론 수집 중")
    );
    const time = formatTime(review.created_at);
    if (time) head.appendChild(el("span", "msg-time", time));
    card.appendChild(head);

    card.appendChild(el("div", "independent-review-topic", review.topic || "(주제 없음)"));

    const meta = document.createElement("div");
    meta.className = "independent-meta";
    meta.appendChild(el("span", "", `review_id: ${review.review_id || "-"}`));
    meta.appendChild(el("span", "", `source_sha256: ${review.source_sha256 || "미입력"}`));
    meta.appendChild(el("span", "", `criteria_version: ${review.criteria_version || "v1"}`));
    meta.appendChild(el("span", "", `공통 배경: ${review.include_shared_context ? "포함" : "제외"}`));
    card.appendChild(meta);

    const items = Array.isArray(review.items) ? review.items : [];
    if (items.length) {
      const list = document.createElement("div");
      list.className = "independent-items";
      const bySource = {};
      for (const it of items) bySource[it.source] = it;
      const order =
        Array.isArray(review.participants) && review.participants.length ? review.participants : INDEPENDENT_ITEM_ORDER;
      for (const source of order) {
        if (bySource[source]) list.appendChild(buildIndependentItem(bySource[source]));
      }
      for (const it of items) {
        if (!order.includes(it.source)) list.appendChild(buildIndependentItem(it));
      }
      card.appendChild(list);
    }
    return card;
  }

  function renderIndependentReviews(reviews) {
    if (!independentResultsEl) return;
    independentReviews = reviews;
    const signature = JSON.stringify(reviews);
    if (signature === independentSignature) return;
    independentSignature = signature;
    independentResultsEl.textContent = "";
    for (const review of reviews.slice(0, 5)) {
      independentResultsEl.appendChild(buildIndependentReviewCard(review));
    }
    if (!independentSubmitting) {
      if (!reviews.length) {
        setIndependentStatus("대기 중");
      } else {
        const inProgress = reviews.filter((r) => r.status !== "completed").length;
        setIndependentStatus(
          inProgress ? `${reviews.length}건 · ${inProgress}건 수집 중` : `${reviews.length}건 완료`,
          inProgress ? "active" : ""
        );
      }
    }
  }

  function resetIndependentPanel() {
    independentReviews = [];
    independentSignature = "";
    independentSubmitting = false;
    if (independentResultsEl) independentResultsEl.textContent = "";
    setIndependentError("");
    setIndependentStatus("대기 중");
  }

  async function refreshIndependentReviews(options = {}) {
    if (!getToken()) return;
    try {
      const data = await api(INDEPENDENT_LIST_PATH);
      const reviews = Array.isArray(data && data.reviews) ? data.reviews : [];
      if (options.force) independentSignature = "";
      renderIndependentReviews(reviews);
    } catch (err) {
      if (err && err.status === 401) return;
      if (options.manual) setIndependentStatus(independentErrorMessage(err), "error");
    }
  }

  if (independentForm) {
    independentForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (independentSubmitting) return;
      const topic = (independentTopicInput ? independentTopicInput.value : "").trim();
      const sha = (independentShaInput ? independentShaInput.value : "").trim().toLowerCase();
      const criteria = ((independentCriteriaInput ? independentCriteriaInput.value : "") || "").trim() || "v1";
      const excludeSharedContext = independentExcludeCheckbox ? independentExcludeCheckbox.checked : true;

      if (!topic) {
        setIndependentError("독립 검토할 주제·질문을 입력해 주세요.");
        if (independentTopicInput) independentTopicInput.focus();
        return;
      }
      if (sha && !/^[0-9a-f]{64}$/.test(sha)) {
        setIndependentError("원자료 SHA-256은 64자리 16진수 값이어야 합니다. (비워 두면 미입력으로 진행)");
        if (independentShaInput) independentShaInput.focus();
        return;
      }

      setIndependentError("");
      independentSubmitting = true;
      if (independentStartBtn) {
        independentStartBtn.disabled = true;
        independentStartBtn.textContent = "결론 비공개 1차 진행 중…";
      }
      setIndependentStatus("결론 비공개 1차 진행 중…", "active");

      const payload = {
        topic,
        criteria_version: criteria,
        include_shared_context: !excludeSharedContext,
      };
      if (sha) payload.source_sha256 = sha;

      try {
        const res = await api(INDEPENDENT_CREATE_PATH, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (independentTopicInput) independentTopicInput.value = "";
        if (independentShaInput) independentShaInput.value = "";
        independentSubmitting = false;
        await refreshIndependentReviews({ force: true });
        const waitingLabels = (res && Array.isArray(res.waiting_for) ? res.waiting_for : []).map(
          (s) => speakerInfo(s).label
        );
        setIndependentStatus(
          `🔒 ${res.review_id} 접수${waitingLabels.length ? ` · ${waitingLabels.join("·")} 대기` : ""}`,
          "active"
        );
      } catch (err) {
        independentSubmitting = false;
        if (err && err.status === 401) return;
        setIndependentError(independentErrorMessage(err));
        setIndependentStatus("실행 실패", "error");
      } finally {
        independentSubmitting = false;
        if (independentStartBtn) {
          independentStartBtn.disabled = false;
          independentStartBtn.textContent = "결론 비공개 1차 시작";
        }
      }
    });
  }

  const independentRefreshBtn = document.getElementById("independent-refresh-btn");
  if (independentRefreshBtn) {
    independentRefreshBtn.addEventListener("click", () => {
      setIndependentError("");
      refreshIndependentReviews({ force: true, manual: true });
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
    workerStatusMsg.style.color = isError ? "#fca5a5" : "";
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
    renderParticipantsBar();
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
