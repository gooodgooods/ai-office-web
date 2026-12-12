(() => {
  const cfg = window.AI_OFFICE_CONFIG || {};
  const RELAY_URL = (cfg.RELAY_URL || "").replace(/\/$/, "");
  const GOOGLE_CLIENT_ID = cfg.GOOGLE_CLIENT_ID || "";

  const SESSION_TOKEN_KEY = "ai_office_session_token";
  const SESSION_USER_KEY = "ai_office_session_user";
  const MODE_KEY = "ai_office_room_mode";
  const TURNS_KEY = "ai_office_meeting_turns";

  let orderTarget = "pickle";
  let roomMode = sessionStorage.getItem(MODE_KEY) || "single";
  let meetingTurns = Number(sessionStorage.getItem(TURNS_KEY) || "4") || 4;
  let hiddenBeforeTs = null;
  let ordersTimer = null;
  let roomTimer = null;

  const authGate = document.getElementById("auth-gate");
  const appShell = document.getElementById("app-shell");
  const authError = document.getElementById("auth-error");
  const userEmailEl = document.getElementById("user-email");

  function getToken() {
    return sessionStorage.getItem(SESSION_TOKEN_KEY) || "";
  }

  function clearSession(msg = "") {
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    sessionStorage.removeItem(SESSION_USER_KEY);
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

  function speakerLabel(source) {
    return source === "pickle" ? "피클 AI" : "메타 뮤즈";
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
        const card = document.createElement("div");
        card.className = "order-item";
        const meta = document.createElement("div");
        meta.className = "order-meta";
        meta.textContent = `${speakerLabel(it.source)} · ${it.status === "done" ? "완료" : "대기 중"}`;
        const q = document.createElement("div");
        q.className = "order-q";
        q.textContent = it.message;
        card.append(meta, q);

        if (it.status === "done") {
          const a = document.createElement("div");
          a.className = "order-a";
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
          const targetName = it.source === "pickle" ? "피클AI" : "메타뮤즈";
          div.textContent = `🤝 회의 ${turn}/${maxTurns} · ${targetName}에게 전달 중`;
          feedEl.appendChild(div);
        }

        if (it.status === "done" && it.reply) {
          const isPickle = it.source === "pickle";
          const aiRow = document.createElement("div");
          aiRow.className = "msg-row ai";

          const head = document.createElement("div");
          head.className = "ai-head";
          const av = document.createElement("span");
          av.className = `avatar ${isPickle ? "pickle" : "muse"}`;
          av.textContent = isPickle ? "🥒" : "✨";
          const nm = document.createElement("span");
          nm.textContent = speakerLabel(it.source);
          head.append(av, nm);

          const bubble = document.createElement("div");
          bubble.className = `bubble ${isPickle ? "pickle" : "muse"}`;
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

  function syncModeUI() {
    sessionStorage.setItem(MODE_KEY, roomMode);
    sessionStorage.setItem(TURNS_KEY, String(meetingTurns));

    document.querySelectorAll("#mode-toggle .pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === roomMode);
    });
    const turnsPills = document.getElementById("turns-pills");
    const hint = document.getElementById("mode-hint");
    const input = document.getElementById("room-input");

    if (roomMode === "meeting") {
      turnsPills.classList.remove("hidden");
      turnsPills.querySelectorAll(".pill").forEach((b) => {
        b.classList.toggle("active", Number(b.dataset.turns) === meetingTurns);
      });
      hint.textContent = `메타 뮤즈와 피클 AI가 총 ${meetingTurns}턴 동안 자동으로 회의를 진행합니다.`;
      input.placeholder = `${meetingTurns}턴 자동 회의 주제를 입력하세요`;
    } else {
      turnsPills.classList.add("hidden");
      hint.textContent = "메타 뮤즈에게 1회 질문을 보냅니다.";
      input.placeholder = "메타 뮤즈에게 보낼 질문을 입력하세요";
    }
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
    });
  });

  document.querySelectorAll("#mode-toggle .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      roomMode = btn.dataset.mode;
      syncModeUI();
    });
  });

  document.querySelectorAll("#turns-pills .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      meetingTurns = Number(btn.dataset.turns);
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
    input.value = "";
    await api("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({
        message: text,
        source: "agent-room",
        meeting_turns: roomMode === "meeting" ? meetingTurns : 1,
      }),
    });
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
