// POV 완드 웹앱 v0.1 — PROTOCOL.md v0.1 구현
"use strict";

const NUS_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_RX = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"; // 앱→기기 write
const NUS_TX = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"; // 기기→앱 notify

// 기기가 color=/leds= 를 알려주지 않을 때 쓰는 기본값 (현재 선물용 완드 기준)
const DEFAULT_MONO_COLOR = "00FF66";
const DEFAULT_LED_COUNT = 7;

const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();
let dec = new TextDecoder();

// ---------- 내 완드 (QR 주소의 ?led=GREEN) ----------
// 안내서 QR이 ?led=<기기 색> 을 붙여 연다. 한 번 들어오면 기억해서(홈 화면 앱은 주소
// 뒷부분을 버린다) 기기 선택창에 그 완드만 보이게 한다. 이름은 사용자가 바꾸므로
// 이름이 아니라 펌웨어가 광고하는 태그 UUID로 거른다
// 펌웨어 tagUuid16()과 같은 식: FNV-1a → 0xA000 | 하위 12비트
function tagUuid16(tag) {
  let h = 2166136261;
  for (const b of enc.encode(tag)) { h ^= b; h = Math.imul(h, 16777619) >>> 0; }
  return 0xA000 | (h & 0x0FFF);
}
const LED_TAG = (() => {
  try {
    const q = new URLSearchParams(location.search).get("led");
    if (q && /^[A-Za-z0-9]{1,8}$/.test(q)) localStorage.setItem("ledTag", q.toUpperCase());
    return localStorage.getItem("ledTag") || "";
  } catch (_) { return ""; }
})();

// ---------- 상태 ----------
const state = {
  device: null,
  rxChar: null,
  color: "FF4FA0",
  // 현재 하드웨어는 단색 완드다 → 색상 선택 UI를 기본으로 숨긴다.
  // 3색 LED 완드(fw 1.0.0 이상)가 붙으면 INFO를 보고 자동으로 살아난다
  mono: true,
  monoColor: DEFAULT_MONO_COLOR,   // 단색 완드의 실제 LED 색 (INFO의 color= 로 갱신)
  ledCount: DEFAULT_LED_COUNT,     // 완드의 LED 개수 (INFO의 leds= 로 갱신)
  slots: [], // {n, type, preview, selected}
  pending: [], // 응답 대기 콜백
};

// ---------- 통신 로그 ----------
function log(dir, line) {
  const pre = $("log");
  pre.textContent += `${dir} ${line}\n`;
  pre.scrollTop = pre.scrollHeight;
}

// ---------- 송수신 ----------
async function sendLine(line) {
  log("→", line);
  if (!state.rxChar) { toastConnectNeeded(); throw new Error("not connected"); }
  const bytes = enc.encode(line + "\n");
  // 기기 MTU는 기본 23 (= ATT 페이로드 20B). 펌웨어가 MTU를 키우지 않으므로
  // 20바이트씩 나눠 쓴다. 펌웨어는 바이트 단위로 재조립하니 UTF-8 중간이 갈려도 무해.
  for (let i = 0; i < bytes.length; i += 20) {
    await state.rxChar.writeValueWithoutResponse(bytes.slice(i, i + 20));
  }
}

let rxBuf = "";
function onNotify(e) {
  // stream: BLE 조각 경계에 걸린 한글(3바이트)을 다음 조각과 이어서 해석
  rxBuf += dec.decode(e.target.value, { stream: true });
  let idx;
  while ((idx = rxBuf.indexOf("\n")) >= 0) {
    const line = rxBuf.slice(0, idx).trim();
    rxBuf = rxBuf.slice(idx + 1);
    if (line) onLine(line);
  }
}

function onLine(line) {
  log("←", line);
  const [head, ...rest] = line.split(" ");
  if (head === "SLOT") {
    const [n, type, ...pv] = rest;
    state.slots.push({ n: parseInt(n), type, preview: pv.join(" ") });
  } else if (head === "OK" && rest[0] === "LIST") {
    renderSlots();
  } else if (head === "OK" && rest[0] === "SETNAME") {
    const nm = rest.slice(1).join(" ").replace(/^name=/, "");
    $("infDev").textContent = nm;
    fsToast(`저장했어요 — 이제 「${nm}」로 검색돼요`);
  } else if (head === "INFO" || (head === "OK" && rest[0] === "INFO") ) {
    // INFO fw=.. slots=.. used=.. bat=.. mode=.. bright=..
  }
  if (head === "MSG" || (head === "OK" && rest[0] === "SETMSG")) {
    // 뒷면 화면 문구 (공백 포함 가능 → INFO와 별도 줄). 입력 중이면 건드리지 않는다
    const m = (head === "MSG" ? rest : rest.slice(1)).join(" ");
    if (document.activeElement !== $("msgInput")) $("msgInput").value = m;
    if (head === "OK") fsToast(m ? `화면 문구를 바꿨어요 — 「${m}」` : "화면 문구를 지웠어요");
  }
  if (head === "INFO") {
    // 페어링 재시도 중이었다면 성공 — 대기 종료, 슬롯 목록 이어서 조회
    if (state.pairWait) {
      state.pairWait = 0;
      refreshSlots();
    }
    const kv = Object.fromEntries(rest.map((t) => t.split("=")));
    $("infFw").textContent = kv.fw || "-";
    $("infBat").textContent = (kv.bat || "-") + "%";
    $("infOwner").textContent = kv.owner && kv.owner !== "-" ? kv.owner : "";
    if (kv.tag) state.tag = kv.tag;
    // 기기 이름은 브라우저가 기억한 광고 이름(device.name) 대신 기기가 알려준 값으로 표시
    // (Bluefy 등은 예전 이름을 캐시하거나 비워 준다). 펌웨어 composeBleName과 같은 규칙
    if (kv.owner && kv.owner !== "-") $("infDev").textContent = `${kv.owner}의 LED`;
    else if (curTag()) $("infDev").textContent = `${curTag()} LED`;
    if (kv.owner && kv.owner !== "-") {
      state.ownerName = kv.owner;
    }
    // 설정 탭 이름칸: 기기에 저장된 이름 (입력 중이면 건드리지 않는다)
    if (document.activeElement !== $("nameInput")) {
      $("nameInput").value = kv.owner && kv.owner !== "-" ? kv.owner : curTag();
    }
    // 기기가 알려준 실제 하드웨어 사양을 반영 (보드마다 LED 색·개수가 다르다)
    // color= 를 주지 않는 기기(미등록 보드)에 붙었을 땐 이전 기기의 색을
    // 그대로 물고 있으면 안 되므로 기본값으로 되돌린다
    state.monoColor = (kv.color && /^[0-9A-Fa-f]{6}$/.test(kv.color))
      ? kv.color.toUpperCase()
      : DEFAULT_MONO_COLOR;
    const n = parseInt(kv.leds);
    state.ledCount = (n >= 1 && n <= 8) ? n : DEFAULT_LED_COUNT;
    setMonoUI(!fwIsRgb(kv.fw));
    if (kv.bright) { $("bright").value = kv.bright; $("brightVal").textContent = kv.bright + "%"; }
    if (kv.mode) setSegUI(kv.mode);
  }
  if (head === "ERR") {
    // ERR 8 = 기기가 페어링(암호화)을 기다리는 중. 폰의 페어링 다이얼로그를
    // 사용자가 수락할 때까지 조용히 INFO를 재시도한다 (최대 ~15초)
    if (rest[0] === "8") {
      if ((state.pairWait || 0) < 10) {
        state.pairWait = (state.pairWait || 0) + 1;
        setTimeout(() => {
          if (state.device) sendLine("INFO").catch(() => {});
        }, 1500);
      }
      return;
    }
    notice("기기 오류: " + line);
  }
}

// ---------- BLE 연결 ----------
// 실제 GATT 연결·서비스 결선 (기기를 어떻게 얻었는지와 무관한 공통부).
// timeoutMs: 광고 중이 아닌 기기에 gatt.connect()가 무한 대기하는 것을 끊는다
async function connectTo(device, timeoutMs = 8000) {
  const killer = setTimeout(() => { try { device.gatt.disconnect(); } catch (_) {} }, timeoutMs);
  try {
    if (!device._wired) {  // 재시도 시 리스너 중복 방지
      device._wired = true;
      device.addEventListener("gattserverdisconnected", onDisconnected);
    }
    const server = await device.gatt.connect();
    const svc = await server.getPrimaryService(NUS_SERVICE);
    state.rxChar = await svc.getCharacteristic(NUS_RX);
    const tx = await svc.getCharacteristic(NUS_TX);
    dec = new TextDecoder(); rxBuf = "";   // 새 연결은 남은 조각 없이 시작
    await tx.startNotifications();
    tx.addEventListener("characteristicvaluechanged", onNotify);
    state.device = device;
    setConnUI(true, device.name || (curTag() ? `${curTag()} LED` : "LED"));
    state.pairWait = 0;
    await sendLine("INFO");
    // 슬롯 목록은 INFO 성공(=페어링 완료) 후 onLine에서 이어서 조회하지 않고
    // 여기서도 한 번 시도한다 — 페어링이 불필요한 펌웨어(REQUIRE_PAIRING 0)와의 호환용.
    // ERR 8이면 위 onLine 로직이 알아서 재시도 흐름으로 넘어간다
    refreshSlots();
  } finally {
    clearTimeout(killer);
  }
}

// 선택창 없이 재연결: 이전에 한 번 허용한 기기(getDevices)로 직접 연결.
// Bluefy 전체화면 모드는 페이지를 새로 로드하고 기기 선택창도 못 띄우므로
// 이 경로가 유일한 재연결 수단이다 (브라우저가 getDevices를 지원할 때만 가능)
async function connectKnown(timeoutMs) {
  if (state.device) return false;
  if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return false;
  let devs = [];
  try { devs = await navigator.bluetooth.getDevices(); } catch (_) { return false; }
  for (const d of devs) {
    try { await connectTo(d, timeoutMs || 5000); return true; } catch (_) {}
  }
  return false;
}

async function connect() {
  // 「연결」은 항상 선택창부터 — 예전엔 아는 기기로 먼저 조용히 붙어서 직전 완드만 연결됐다.
  // 관리자 모드에선 QR 색(?led=) 필터를 풀어 여러 완드를 번갈아 고를 수 있게 한다
  const t0 = Date.now();
  try {
    const tag = isAdmin() ? "" : LED_TAG;
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [tag ? tagUuid16(tag) : NUS_SERVICE] }],
      optionalServices: [NUS_SERVICE],
    });
    await connectTo(device);
  } catch (err) {
    if (err.name === "NotFoundError") {
      // 선택창이 아예 못 뜬 경우(Bluefy 전체화면)는 순식간에 실패한다 → 아는 기기로 조용히 재연결.
      // 사람이 선택창을 닫은 경우(시간이 걸림)는 재연결하지 않고 안내만
      if (Date.now() - t0 < 800 && await connectKnown()) return;
      fsToast("기기를 선택하지 못했어요 — 선택창이 안 뜬다면 전체화면을 잠깐 해제하고 연결해 보세요");
    } else {
      notice("연결 실패: " + err.message);
    }
  }
}
function disconnect() {
  if (state.device?.gatt.connected) state.device.gatt.disconnect();
  onDisconnected();
}
function onDisconnected() {
  state.device = null;
  state.rxChar = null;
  setConnUI(false);
  setMonoUI(true);  // 연결 해제 시에도 단색 UI 유지 (현재 하드웨어가 단색이므로)
}
function setConnUI(on, name) {
  const btn = $("btnConnect");
  btn.classList.toggle("connected", on);
  btn.textContent = on ? "연결됨" : "연결";
  $("infDev").textContent = on ? name : "-";
}
function toastConnectNeeded() {
  notice("완드를 먼저 연결해 주세요 (오른쪽 위 「연결」)");
}

// ---------- 펌웨어 버전 → UI 모드 ----------
// fw 1.0.0 이상 = RGB 완드(풀컬러 UI), 미만 = 단색 완드(색 선택 숨김)
// 판별 불가는 **단색**으로 본다 — 현재 존재하는 하드웨어가
// 전부 단색이라, 못 쓰는 색 선택 UI를 보여주는 것이 더 혼란스럽다.
// 3색 LED 완드를 만들면 그 펌웨어의 FW_VERSION을 1.0.0 이상으로 올리면 자동 전환된다.
function fwIsRgb(fw) {
  const v = (fw || "").split(".").map(Number);
  if (v.length < 3 || v.some(isNaN)) return false;
  return v[0] >= 1;
}
function setMonoUI(mono) {
  state.mono = mono;
  document.body.classList.toggle("mono", mono);
  renderPreview();   // 라벨 갱신은 renderPreview가 담당 (잘림 표시와 합쳐야 하므로)
}

// ---------- 색 ----------
function currentColorSpec() {
  if (state.mono) return state.monoColor;   // 그 보드에 실제로 달린 LED 색
  if (state.color === "rainbow") return "rainbow";
  if (state.color === "grad") {
    const a = $("gradA").value.slice(1).toUpperCase();
    const b = $("gradB").value.slice(1).toUpperCase();
    return `grad:${a}-${b}`;
  }
  return state.color;
}

// ---------- 미리보기 (펌웨어와 동일한 8x8 비트맵 폰트) ----------
// 이전에는 캔버스에 시스템 폰트를 8px로 그려 알파 임계값으로 잘라냈는데,
// Galmuri7이 앱에 없어 Malgun Gothic으로 폴백되면서 한글이 뭉개졌고
// 폰트를 넣어도 캔버스 래스터화라 기기 출력과 달랐다.
// 이제 font8x8.js(= 펌웨어 font8x8.h/font8x8_kr.h와 같은 테이블)를 직접 읽어
// 미리보기가 기기 출력과 픽셀 단위로 일치한다.

const MAX_COLS = 256;   // 펌웨어 MAX_COLS와 반드시 같아야 함

// 펌웨어 glyphFor()와 동일 규칙. 폰트에 없는 문자는 ▯
function glyphFor(cp) {
  const g = new Uint8Array(8);
  if (cp >= 0x20 && cp < 0x7F && window.FONT8) {
    g.set(window.FONT8.subarray((cp - 0x20) * 8, (cp - 0x20) * 8 + 8));
  } else if (cp >= 0xAC00 && cp <= 0xD7A3 && window.FONT8_KR) {
    g.set(window.FONT8_KR.subarray((cp - 0xAC00) * 8, (cp - 0xAC00) * 8 + 8));
  } else if (window.FONT8_EXT_CP && window.FONT8_EXT_CP.indexOf(cp) >= 0) {
    const i = window.FONT8_EXT_CP.indexOf(cp);   // 자모(ㅋㅋ/ㅠㅠ)·기호(♥★♪…)
    g.set(window.FONT8_EXT.subarray(i * 8, i * 8 + 8));
  } else {
    g.fill(0x81); g[0] = 0xFF; g[7] = 0xFF;
  }
  return g;
}

// 이모지 뒤 보이지 않는 수식 문자(❄️ ⛄️ ❤️의 FE0F 등) — 펌웨어 invisibleCp()와 동일
const invisibleCp = (cp) => cp === 0xFE0F || cp === 0xFE0E || cp === 0x200D;

// 펌웨어 renderText()와 동일: 글자당 8컬럼 + 간격 1컬럼, MAX_COLS에서 잘림
function textToColumns(text) {
  const cols = [];
  let truncated = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 0x20 || invisibleCp(cp)) continue;
    if (cols.length >= MAX_COLS - 9) { truncated = true; break; }
    const g = glyphFor(cp);
    for (let gx = 0; gx < 8; gx++) cols.push(g[gx]);
    cols.push(0);
  }
  return { cols, truncated };
}

// 색 보간에 쓰는 전체 폭도 펌웨어와 같은 방식으로 계산
function colorWidth(text) {
  let total = 0;
  for (const ch of text) {
    if (total >= MAX_COLS) break;
    if (!invisibleCp(ch.codePointAt(0))) total += 9;
  }
  return total || 9;
}

// 보내기(아이콘)·실험실(글자) 두 미리보기를 같이 갱신 — 색 바꾸면 둘 다 바뀌게
function renderPreview() {
  drawPreview($("preview"), getSendText() || "🎄");
  drawPreview($("labPreview"), getLabText() || "안녕");
}
function drawPreview(cv, text) {
  // 단색 완드는 기기가 알려준 LED 개수만큼만 (bit0부터). RGB 완드는 8행 전체
  const H = state.mono ? state.ledCount : 8;
  const { cols: raw, truncated } = textToColumns(text);
  const total = colorWidth(text);
  // 앞뒤 빈 컬럼(글자 간격)을 걷어내고 양쪽에 1칸씩 똑같이 둬서 가운데 정렬
  let a = 0, b = raw.length;
  while (a < b && !raw[a]) a++;
  while (b > a && !raw[b - 1]) b--;
  const cols = a < b ? [0, ...raw.slice(a, b), 0] : raw;

  // backing store를 컬럼 수에 맞춰 잡고 CSS(width:100%)가 축소하게 둔다.
  // 그래야 긴 문구도 잘리지 않고, image-rendering:pixelated로 도트가 선명하다
  const dot = 6;
  cv.width = Math.max(8, cols.length) * dot;
  cv.height = H * dot + 8;

  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#0B0A12";
  ctx.fillRect(0, 0, cv.width, cv.height);

  const spec = currentColorSpec();
  for (let x = 0; x < cols.length; x++) {
    for (let y = 0; y < H; y++) {
      if (!((cols[x] >> y) & 1)) continue;
      ctx.fillStyle = pixelColor(spec, x, total);
      ctx.beginPath();
      ctx.arc(x * dot + dot / 2, y * dot + dot / 2 + 4, dot * 0.42, 0, 7);
      ctx.fill();
    }
  }
  updatePreviewLabel(cv, truncated);
}

// 완드 색은 미리보기 도트 색으로 이미 보이므로 라벨에 따로 적지 않는다.
// 기기 한도를 넘겨 잘릴 때만 경고를 덧붙인다
function updatePreviewLabel(cv, truncated) {
  const parts = ["잔상 미리보기"];
  if (truncated) parts.push("기기 한도 초과 — 뒷부분 잘림");
  cv.parentElement.querySelector(".preview-label").textContent = parts.join(" · ");
}
function pixelColor(spec, x, w) {
  if (spec === "rainbow") return `hsl(${Math.round((x / w) * 300)} 95% 62%)`;
  if (spec.startsWith("grad:")) {
    const [a, b] = spec.slice(5).split("-").map(hex2rgb);
    const t = x / Math.max(1, w - 1);
    return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(",")})`;
  }
  const [r, g, bl] = hex2rgb(spec);
  return `rgb(${r},${g},${bl})`;
}
function hex2rgb(h) {
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

// ---------- 슬롯 (기기 저장) ----------
// 기본 메시지 3종(소유자이름/Hello world!/그동안 감사했습니다)은 앱이 아니라
// **기기가 최초 부팅 때 슬롯 1~3에 시딩**한다 — 그래야 삭제·수정이 진짜로 동작.
// 앱은 연결 후 LIST로 읽어와 그대로 보여줄 뿐이다.
function refreshSlots() {
  state.slots = [];
  sendLine("LIST").catch(() => {});
}
function renderSlots() {
  const ul = $("slotList");
  if (!ul) return;  // 보관함 탭 없음(연말판) — 슬롯은 기기가 시딩, 톡톡으로 전환
  ul.innerHTML = "";
  $("slotCount").textContent = `${state.slots.length}/12 사용`;
  $("slotsEmptyHint").style.display = state.slots.length ? "none" : "";
  state.slots.forEach((s) => {
    const li = document.createElement("li");
    const txt = document.createElement("span");
    txt.className = "txt";
    txt.innerHTML = `${escapeHtml(s.preview)}<span class="meta">슬롯 ${s.n} · ${s.type}</span>`;
    const show = document.createElement("button");
    show.className = "mini send";
    show.textContent = "표시";
    show.onclick = () => sendLine(`SHOWSLOT ${s.n}`).catch(() => {});
    const sel = document.createElement("button");
    sel.className = "mini";
    sel.textContent = "시작";
    sel.onclick = () => sendLine(`SEL ${s.n}`).catch(() => {});
    const del = document.createElement("button");
    del.className = "mini del";
    del.textContent = "×";
    del.onclick = () => sendLine(`DEL ${s.n}`).then(() => setTimeout(refreshSlots, 200)).catch(() => {});
    li.append(txt, show, sel, del);
    ul.appendChild(li);
  });
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------- UI 배선 ----------
$("btnConnect").onclick = () => (state.device ? disconnect() : connect());

document.querySelectorAll("nav button").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll("nav button").forEach((x) => x.classList.remove("on"));
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    b.classList.add("on");
    $("tab-" + b.dataset.tab).classList.add("active");
    if (b.dataset.tab === "slots") refreshSlots();
  };
});

$("colorRow").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-color]");
  if (!btn) return;
  document.querySelectorAll("#colorRow [data-color]").forEach((x) => x.classList.remove("on"));
  btn.classList.add("on");
  state.color = btn.dataset.color;
  $("gradRow").classList.toggle("hidden", state.color !== "grad");
  renderPreview();
});
document.querySelector('.swatch[data-color="FF4FA0"]').classList.add("on");

// 문구 = 마지막으로 누른 아이콘 하나 (글자 입력 없음)
let sendIcon = "";
function getSendText() {
  return sendIcon;
}

// 실험실: 글자 직접 입력 (contenteditable, 줄바꿈은 공백으로, 최대 60자)
function getLabText() {
  return $("labText").innerText.replace(/\n/g, " ").trim();
}
$("labText").addEventListener("input", () => {
  const el = $("labText");
  if (el.textContent.length > 60) el.textContent = el.textContent.slice(0, 60);
  renderPreview();
});
// Enter = 입력 종료 (줄바꿈 없는 한 줄 입력)
$("labText").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); $("labText").blur(); }
});
$("btnLabShow").onclick = () => {
  const text = getLabText();
  if (!text) return;
  sendLine(`SHOW ${currentColorSpec()} ${text}`).catch(() => {});
};

// 키보드가 올라오면(특히 iOS: 주소창·북마크바까지 같이 떠서 화면을 다 먹는다)
// 입력창을 화면 맨 위로 끌어올려 미리보기가 키보드 위에 보이게 한다
function keepEditVisible() {
  if (document.activeElement !== $("labText")) return;
  setTimeout(() => {
    // 미리보기를 화면 위에 붙여서 미리보기+입력창+기호 버튼이 모두 키보드 위에 보이게.
    // (한때 이 스크롤이 북마크 바의 범인인 줄 알고 입력창 기준으로 바꿨었지만,
    //  진범은 창 스크롤이었고 main 내부 스크롤은 무관 — 미리보기 기준이 안전하다)
    document.querySelector("#tab-lab .preview-box").scrollIntoView({ block: "start", behavior: "smooth" });
  }, 250);
}
$("labText").addEventListener("focus", keepEditVisible);
if (window.visualViewport) window.visualViewport.addEventListener("resize", keepEditVisible);

// ── Bluefy 북마크 바 숨기기 ─────────────────────────────────────────
// 바는 "웹뷰 창 스크롤이 최상단"일 때 나타난다. 이 앱은 main 내부 스크롤 구조라
// 위 scrollIntoView는 창을 전혀 움직이지 못했다(v18·v19 수정이 안 먹힌 이유).
// → 키보드가 열리면 body에 여유(padding)를 만들고 창 자체를 아래로 내려 바를 접는다.
//   iOS 자체 포커스 스크롤이 창을 도로 최상단으로 올려놓을 수 있어 잠시 반복 보정하고,
//   키보드가 떠 있는 동안 창이 최상단으로 돌아가면 즉시 다시 내린다.
// 헤더 높이(~52px)와 비슷하게 — 더 크면 미리보기 상단까지 잘려 나간다
const KB_SCROLL = 56;
// Bluefy(iOS) 전용 — 안드로이드/데스크톱은 상단 바 문제가 없으니 건드리지 않는다
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let kbOpen = false;
function isEditable(el) {
  return !!el && (el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA");
}
function pinWindowDown() {
  if (!kbOpen) return;
  if ((window.scrollY || window.pageYOffset || 0) < KB_SCROLL - 8) window.scrollTo(0, KB_SCROLL);
}
function kbChanged(open) {
  if (!IS_IOS || open === kbOpen) return;
  kbOpen = open;
  document.body.classList.toggle("kb-open", open);
  if (open) {
    let n = 0;
    const t = setInterval(() => { pinWindowDown(); if (!kbOpen || ++n >= 10) clearInterval(t); }, 150);
  } else {
    window.scrollTo(0, 0);
  }
}
document.addEventListener("focusin", (e) => { if (isEditable(e.target)) kbChanged(true); });
document.addEventListener("focusout", () => {
  setTimeout(() => { if (!isEditable(document.activeElement)) kbChanged(false); }, 60);
});
window.addEventListener("scroll", pinWindowDown, { passive: true });
// 헤더·탭바에서 시작한 드래그가 창을 끌어올리지 않게 (CSS touch-action의 2차 방어선 —
// iOS는 이미 스크롤 중 합류하는 터치 등 예외가 있어 JS로도 막는다)
document.querySelectorAll("header, nav").forEach((el) => {
  el.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
});
if (window.visualViewport) window.visualViewport.addEventListener("resize", () => {
  // 키보드 판정: 보이는 영역이 레이아웃 뷰포트의 3/4 미만이면 키보드가 떠 있는 것
  const layoutH = document.documentElement.clientHeight || window.innerHeight;
  kbChanged(window.visualViewport.height < layoutH * 0.75);
});

// 아이콘 키보드: 누르면 그 아이콘 하나를 바로 완드에 표시
document.querySelectorAll("#symRow .sym").forEach((b) => {
  b.addEventListener("click", (e) => {
    e.preventDefault();
    document.querySelectorAll("#symRow .sym").forEach((x) => x.classList.toggle("on", x === b));
    sendIcon = b.textContent;
    renderPreview();
    sendLine(`SHOW ${currentColorSpec()} ${sendIcon}`).catch(() => {});
  });
});
$("gradA").addEventListener("input", renderPreview);
$("gradB").addEventListener("input", renderPreview);

$("bright").oninput = (e) => { $("brightVal").textContent = e.target.value + "%"; };
$("bright").onchange = (e) => sendLine(`SET BRIGHT ${e.target.value}`).catch(() => {});

function setSegUI(mode) {
  document.querySelectorAll("#modeSeg button").forEach((b) =>
    b.classList.toggle("on", b.dataset.mode === mode));
}
$("modeSeg").addEventListener("click", (e) => {
  const b = e.target.closest("[data-mode]");
  if (!b) return;
  setSegUI(b.dataset.mode);
  sendLine(`SET MODE ${b.dataset.mode}`).catch(() => {});
});

// 기기 색 태그 (GREEN/RED): 연결된 기기의 INFO tag= 우선, 없으면 QR 주소의 ?led=
function curTag() { return state.tag || LED_TAG || ""; }
$("nameInput").value = curTag();   // 연결 전에도 기본값(기기 색) 표시

// LED 이름 저장: 기기 광고 이름이 "<이름>의 LED"로 바뀐다.
// 이름칸 기본값은 기기 색(GREEN/RED) — 비우거나 색 이름 그대로 저장하면 이름을 지운다(→ "GREEN LED")
// (기기 쪽 한도: 공백 없이 21바이트 = 한글 7자). INFO가 공백으로 나뉘므로 공백은 뺀다
$("btnSaveName").onclick = () => {
  const nm = $("nameInput").value.replace(/\s+/g, "");
  if (enc.encode(nm).length > 21) { notice("이름이 너무 길어요 (한글 7자, 영문 21자까지)"); return; }
  $("nameInput").blur();
  const clear = !nm || nm.toUpperCase() === curTag().toUpperCase();
  $("nameInput").value = clear ? curTag() : nm;
  sendLine(`SETNAME ${clear ? "-" : nm}`).catch(() => {});
};

// 뒷면 화면 가운데 문구: SETMSG <문구> (공백 허용, 비우면 지움). 기기 한도 48바이트, 화면 폭 14칸(글자당 9px)
$("btnSaveMsg").onclick = () => {
  const m = $("msgInput").value.trim();
  if ([...m].length > 14 || enc.encode(m).length > 48) { notice("문구가 너무 길어요 (14자까지)"); return; }
  $("msgInput").blur();
  sendLine(`SETMSG ${m || "-"}`).catch(() => {});
};
$("msgInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("btnSaveMsg").click(); });

// 전체화면 — Bluefy는 전체화면 API 자체가 없다(실기기 채증: requestFullscreen/webkit 모두
// undefined). 그런 브라우저에서는 ⛶ 버튼·자동 시도·실패 토스트가 전부 무의미하므로 숨긴다.
// 대신 Bluefy 자체 메뉴의 "Full-Screen Mode"를 쓰면 된다 (앱이 관여할 수 없는 영역).
// 안드로이드 크롬 등 API가 있는 브라우저에서는 기존대로 동작.
const FS_API = !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
let fsWanted = FS_API;  // 사용자가 ⛶로 직접 끄기 전까지는 전체화면을 유지하려는 상태
let fsFails = 0;        // 연속 진입 실패 횟수 — 2회면 자동 재시도 포기
if (!FS_API) $("btnFull").style.display = "none";
function tryFullscreen() {
  const el = document.documentElement;
  const cur = document.fullscreenElement || document.webkitFullscreenElement;
  try {
    if (cur) {
      fsWanted = false;  // 직접 끈 것 — 자동 재진입 중단
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      return;
    }
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!req) {
      fsWanted = false;
      const m = "[fs] 전체화면 API 없음 — 브라우저(Bluefy) 자체 제한";
      log("·", m); fsToast(m);
      return;
    }
    fsWanted = true;
    let lastErr = "";
    const p = req.call(el);
    if (p && p.catch) p.catch((e) => { lastErr = e.name + ": " + e.message; });
    // 실제로 들어갔는지 사후 확인 — 실패 사유를 화면 토스트로 (관리자 확인용)
    setTimeout(() => {
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      const m = `[fs] 진입 실패 — ${lastErr || "사유 미보고"} (표준:${el.requestFullscreen ? "O" : "X"} webkit:${el.webkitRequestFullscreen ? "O" : "X"} 허용:${document.fullscreenEnabled}/${document.webkitFullscreenEnabled})`;
      log("·", m); fsToast(m);
      if (++fsFails >= 2) fsWanted = false;  // 계속 실패하면 자동 재시도(와 토스트) 중단
    }, 700);
  } catch (e) {
    const m = "[fs] 예외: " + e.message;
    log("·", m); fsToast(m);
  }
}
// 실패 사유를 화면에 직접 보여주는 토스트 (로그 열어보지 않아도 되게)
let fsToastEl = null;
// 안내창: 브라우저 alert()는 Bluefy에서 버튼이 「앱 소개」로 나와 헷갈린다 → 앱 안의 창으로
let noticeEl = null;
function notice(msg) {
  if (!noticeEl) {
    noticeEl = document.createElement("div");
    noticeEl.style.cssText = "position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.55);" +
      "display:none;align-items:center;justify-content:center;padding:24px";
    noticeEl.innerHTML = '<div style="background:#2A2740;color:#EDEAF7;border-radius:16px;padding:20px 18px 14px;' +
      'max-width:320px;width:100%;box-shadow:0 8px 24px rgba(0,0,0,.5);text-align:center">' +
      '<div class="nt-msg" style="font-size:15px;line-height:1.5;white-space:pre-line;word-break:keep-all;margin-bottom:16px"></div>' +
      '<button class="nt-close" style="width:100%;padding:11px;border:0;border-radius:10px;background:#7C5CE0;' +
      'color:#fff;font-size:15px;font-weight:700">닫기</button></div>';
    noticeEl.querySelector(".nt-close").onclick = () => (noticeEl.style.display = "none");
    noticeEl.onclick = (e) => { if (e.target === noticeEl) noticeEl.style.display = "none"; };
    document.body.appendChild(noticeEl);
  }
  noticeEl.querySelector(".nt-msg").textContent = msg;
  noticeEl.style.display = "flex";
}

function fsToast(msg) {
  if (!fsToastEl) {
    fsToastEl = document.createElement("div");
    fsToastEl.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:72px;" +
      "z-index:9999;background:#2A2740;color:#FFD644;padding:9px 14px;border-radius:10px;" +
      "font-size:12px;max-width:92%;box-shadow:0 4px 14px rgba(0,0,0,.5);word-break:break-all";
    document.body.appendChild(fsToastEl);
  }
  fsToastEl.textContent = msg;
  fsToastEl.style.display = "block";
  clearTimeout(fsToastEl._t);
  fsToastEl._t = setTimeout(() => (fsToastEl.style.display = "none"), 6000);
}
$("btnFull").onclick = tryFullscreen;
// 터치 기기: 전체화면 유지 — 첫 탭에 자동 진입하고, 키보드가 열려서 강제로 풀리면
// (iOS는 입력 중 전체화면 불가) 키보드가 닫힌 뒤 다음 탭에서 자동 재진입한다.
// 입력 중에는 시도하지 않는다 — 전체화면 요청이 키보드를 닫아버리기 때문
if (matchMedia("(pointer: coarse)").matches) {
  window.addEventListener("touchend", (e) => {
    if (!fsWanted) return;
    if (document.fullscreenElement || document.webkitFullscreenElement) return;
    // iOS는 터치 target이 텍스트 노드일 수 있다 — 요소로 정규화한 뒤 판정
    let t = e.target;
    if (t && t.nodeType === 3) t = t.parentElement;
    if (t && t.closest && t.closest("#btnFull")) return;  // 토글 버튼은 onclick에 맡긴다
    // 키보드 판정은 상태 변수가 아니라 지금 이 순간의 실측으로 — 이벤트를 놓쳐
    // kbOpen이 true에 잠기면 전체화면 복귀가 영영 안 되는 사고 방지
    const vv = window.visualViewport;
    const liveKb = vv ? vv.height < (document.documentElement.clientHeight || window.innerHeight) * 0.75 : kbOpen;
    if (!liveKb && kbOpen) kbChanged(false);  // 상태 어긋남 복구
    if (liveKb || isEditable(t)) return;
    // iOS는 입력창 밖을 탭해도 포커스가 안 풀리는 경우가 있다 — 키보드가 닫혔는데
    // 편집요소에 포커스가 남아 있으면 정리하고 진행
    if (isEditable(document.activeElement)) document.activeElement.blur();
    tryFullscreen();
  });
}

// ---------- 관리자 모드 (헤더 로고 7번 연속 탭으로 토글) ----------
const isAdmin = () => localStorage.getItem("admin") === "1";
function applyAdmin() { $("adminPanel").classList.toggle("hidden", !isAdmin()); }
{
  let taps = 0, lastTap = 0;
  document.querySelector(".brand").addEventListener("click", () => {
    const now = Date.now();
    if (now - lastTap > 1500) taps = 0;
    lastTap = now;
    if (++taps >= 7) {
      taps = 0;
      localStorage.setItem("admin", isAdmin() ? "0" : "1");
      applyAdmin();
      notice(isAdmin() ? "관리자 모드 ON" : "관리자 모드 OFF");
    }
  });
  applyAdmin();
}

$("speed").oninput = (e) =>
  $("speedVal").textContent = e.target.value == 0 ? "자동" : e.target.value + "ms";
$("speed").onchange = (e) => sendLine(`SET SPEED ${e.target.value}`).catch(() => {});

$("swing").oninput = (e) => $("swingVal").textContent = e.target.value;
$("swing").onchange = (e) => sendLine(`SET SWING ${e.target.value}`).catch(() => {});

document.querySelectorAll("[data-cmd]").forEach((b) => {
  b.onclick = () => sendLine(b.dataset.cmd).catch(() => {});
});

$("btnRaw").onclick = () => {
  const v = $("rawCmd").value.trim();
  if (v) sendLine(v).catch(() => {});
};
$("rawCmd").addEventListener("keydown", (e) => { if (e.key === "Enter") $("btnRaw").click(); });

$("btnSetOwner").onclick = () => {
  const nm = $("ownName").value.trim(), sr = $("ownSerial").value.trim(), co = $("ownColor").value.trim();
  if (!nm || !sr || !/^[0-9A-Fa-f]{6}$/.test(co)) { notice("이름/시리얼/색(RRGGBB)을 확인하세요"); return; }
  if (!confirm(`이 완드의 주인을 "${nm}"(으)로 주입할까요?\n광고 이름은 재부팅 후 "${nm}의 LED"가 됩니다.`)) return;
  sendLine(`SETOWNER ${nm} ${sr} ${co.toUpperCase()}`).catch(() => {});
};

$("btnClrBond").onclick = () => {
  if (confirm("페어링 본딩 정보를 삭제할까요?\n(폰 블루투스 설정에서도 기기를 삭제해야 재페어링됩니다)"))
    sendLine("CLRBOND").catch(() => {});
};
$("btnClrOwner").onclick = () => {
  if (confirm("주인 정보를 삭제할까요?")) sendLine("CLROWNER").catch(() => {});
};

// 블루투스가 안 되는 브라우저(아이폰 카메라로 QR을 찍으면 열리는 Safari 등):
// 주소를 한 번에 복사해 Bluefy 주소창에 붙여넣게 안내한다. 주소에 ?led= 가 그대로 담긴다
function showOpenInBluefy() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const url = location.href;
  const el = document.createElement("div");
  el.style.cssText = "position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.6);" +
    "display:flex;align-items:center;justify-content:center;padding:24px";
  el.innerHTML = '<div style="background:#2A2740;color:#EDEAF7;border-radius:16px;padding:20px 18px 14px;' +
    'max-width:340px;width:100%;box-shadow:0 8px 24px rgba(0,0,0,.5);text-align:center;word-break:keep-all">' +
    '<div class="ob-title" style="font-size:17px;font-weight:700;margin-bottom:10px"></div>' +
    '<div class="ob-msg" style="font-size:14px;line-height:1.6;margin-bottom:14px;white-space:pre-line"></div>' +
    '<input class="ob-url" readonly style="width:100%;box-sizing:border-box;padding:9px;border-radius:8px;' +
    'border:1px solid #4A4566;background:#1B1930;color:#B9B3D6;font-size:12px;margin-bottom:10px">' +
    '<button class="ob-copy" style="width:100%;padding:12px;border:0;border-radius:10px;background:#7C5CE0;' +
    'color:#fff;font-size:16px;font-weight:700;margin-bottom:8px">주소 복사</button>' +
    '<a class="ob-store" style="display:block;font-size:13px;color:#B9A6FF;margin:6px 0 8px"></a>' +
    '<button class="ob-close" style="width:100%;padding:9px;border:0;border-radius:10px;background:transparent;' +
    'color:#8A87A0;font-size:13px">닫기</button></div>';
  el.querySelector(".ob-title").textContent = ios ? "Bluefy 앱에서 열어 주세요" : "블루투스가 안 되는 브라우저예요";
  el.querySelector(".ob-msg").textContent = ios
    ? "아이폰 Safari는 LED bar와 연결할 수 없어요.\n\n① 아래 「주소 복사」를 누르고\n② Bluefy 앱을 열어 주소창을 길게 눌러\n③ 「붙여넣기 및 이동」을 누르세요."
    : "크롬 같은 블루투스 지원 브라우저에서 이 주소를 열어 주세요.";
  const inp = el.querySelector(".ob-url");
  inp.value = url;
  const store = el.querySelector(".ob-store");
  if (ios) { store.href = "https://apps.apple.com/app/id1492822055"; store.textContent = "Bluefy가 없다면 여기서 설치"; }
  else store.remove();
  const btn = el.querySelector(".ob-copy");
  btn.onclick = async () => {
    let ok = false;
    try { await navigator.clipboard.writeText(url); ok = true; } catch (_) {}
    if (!ok) {   // 예전 방식: 입력칸을 선택해 복사
      inp.focus(); inp.select(); inp.setSelectionRange(0, url.length);
      try { ok = document.execCommand("copy"); } catch (_) {}
    }
    btn.textContent = ok ? "복사했어요 ✓ 이제 Bluefy를 여세요" : "주소를 길게 눌러 복사해 주세요";
  };
  el.querySelector(".ob-close").onclick = () => el.remove();
  document.body.appendChild(el);
}

if (!("bluetooth" in navigator)) {
  $("btnConnect").textContent = "BLE 미지원";
  $("btnConnect").disabled = true;
  showOpenInBluefy();
} else {
  // 페이지가 새로 뜰 때(특히 Bluefy 전체화면 진입은 페이지를 다시 로드한다)
  // 이전에 허용한 기기로 조용히 자동 재연결 — 실패해도 아무 표시 없이 넘어간다
  setTimeout(() => { connectKnown(6000).catch(() => {}); }, 500);
}

setMonoUI(true);   // 기본 = 단색 완드 UI. 내부에서 renderPreview()까지 수행
