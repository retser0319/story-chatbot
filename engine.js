// 휴대폰 단독 앱의 엔진. PC 서버(game/*.py) 없이 브라우저 안에서 돈다.
// 저장: IndexedDB(휴대폰 안). Gemini: 휴대폰이 직접 호출. 구조는 Python 버전(game/engine.py)과 같다.

"use strict";

const APP_VERSION = "2026-12-16.1";  // 설정 화면에 표시. 고칠 때마다 올린다.

const API = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_MODELS = [
  "gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.5-flash",
  "gemini-3-flash-preview", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite",
];
const RECENT_TURNS = 15;      // Gemini에 보낼 최근 플레이어 턴 수 (오래된 내용은 장기 기억이 대신)
const MAX_TOOL_ROUNDS = 10;   // 한 턴의 도구 호출 반복 제한
const MAX_CHECKPOINTS = 30;   // 되돌리기 보관 턴 수
const FIRST_CHUNK_TIMEOUT = 90000;   // 마지막으로 시도하는 모델은 이만큼 기다린다
const QUICK_TIMEOUT = 25000;         // 그 전 모델은 이 안에 글을 쓰기 시작하지 않으면 다음 모델로
const IDLE_TIMEOUT = 90000;

const EMPTY_MEMORY = "[중요 사건]\n[등장인물 관계]\n[플레이어가 알고 있는 정보]\n[플레이어의 주요 선택]\n[진행 중인 사건]";
const FORMAT_REMINDER = '(GM 참고: [문체] 규칙을 따른다. 대사는 `이름: "대사"` 한 줄씩, 번호 선택지·상태 요약 없이 서술하고, 맨 끝에 <추천> 블록을 붙인다. 이 안내문은 답에 옮겨 쓰거나 언급하지 않는다.)';

const clone = v => JSON.parse(JSON.stringify(v));

// ---------- 저장소 (IndexedDB 키-값) ----------

const Store = (() => {
  let dbPromise;
  function db() {
    dbPromise ||= new Promise((resolve, reject) => {
      const req = indexedDB.open("story-chatbot", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("kv");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }
  async function run(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction("kv", mode);
      const req = fn(t.objectStore("kv"));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error("저장 실패 (저장 공간이 부족할 수 있습니다)"));
    });
  }
  return {
    get: key => run("readonly", s => s.get(key)),
    set: (key, value) => run("readwrite", s => s.put(value, key)),
    del: key => run("readwrite", s => s.delete(key)),
    keys: () => run("readonly", s => s.getAllKeys()),
  };
})();

async function getSettings() {
  const s = (await Store.get("settings")) || {};
  return { apiKey: s.apiKey || "", models: s.models && s.models.length ? s.models : DEFAULT_MODELS };
}

async function saveSettings({ apiKey, models }) {
  const list = String(models || "").split(/[\s,]+/).map(m => m.trim()).filter(Boolean);
  await Store.set("settings", { apiKey: String(apiKey || "").trim(), models: list.length ? list : DEFAULT_MODELS });
}

// ---------- 챗봇 설정 ----------

function emptyBot() {
  return {
    name: "", description: "", image: null, world: "", characters: [],
    persona: { name: "", text: "" }, intro: "", instructions: "", trpg: false, start_location: "",
  };
}

const text = (v, limit) => String(v || "").trim().slice(0, limit);
const imageOk = v => (typeof v === "string" && /^data:image\/(png|jpeg|webp|gif);base64,/.test(v) ? v : null);

async function listBots() {
  const keys = (await Store.keys()).filter(k => String(k).startsWith("bot:"));
  const bots = await Promise.all(keys.map(async k => ({ id: k.slice(4), ...(await Store.get(k)) })));
  return bots.sort((a, b) => (b.updated || 0) - (a.updated || 0));
}

async function getBot(id) {
  const bot = await Store.get("bot:" + id);
  if (!bot) throw new Error("없는 챗봇입니다.");
  return { ...emptyBot(), ...bot };
}

// 편집 화면에서 온 데이터를 검증해서 저장한다. id가 없으면 새로 만든다.
async function saveBot(id, data) {
  if (!text(data.name, 60)) throw new Error("챗봇 이름을 입력하세요.");
  id = id || Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, "0")).join("");
  const persona = data.persona || {};
  const bot = {
    name: text(data.name, 60),
    description: text(data.description, 300),
    image: imageOk(data.image),
    world: text(data.world, 20000),
    characters: (data.characters || []).slice(0, 20)
      .filter(c => text(c.name, 30))
      .map(c => ({ name: text(c.name, 30), text: text(c.text, 8000), image: imageOk(c.image) })),
    persona: { name: text(persona.name, 30), text: text(persona.text, 3000) },
    intro: text(data.intro, 5000),
    instructions: text(data.instructions, 5000),
    trpg: !!data.trpg,
    start_location: text(data.start_location, 60),
    updated: Date.now(),
  };
  await Store.set("bot:" + id, bot);
  return id;
}

async function deleteBot(id) {
  await Store.del("bot:" + id);
  await Store.del("save:" + id);
}

// 백업 / 다른 기기로 옮기기: 설정 + 진행 상황을 JSON 하나로
async function exportBot(id) {
  return { format: "story-chatbot-v1", bot: await getBot(id), save: (await Store.get("save:" + id)) || null };
}

// 붙여 넣은 글이나 파일 내용을 가져오기 데이터로 바꾼다.
// AI가 앞뒤에 설명·```를 붙였거나, 백업 형식 없이 챗봇 설정만 준 경우도 받아들인다.
// 문자열 안의 이스케이프 안 된 " 와 줄바꿈을 고친다.
// 문자열 안에서 " 를 만나면, 뒤에 : } ] 가 오거나 `, "키":` / `, {` 가 올 때만 문자열의 끝으로 본다.
function repairJson(s) {
  let out = "", inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inStr) {
      if (c === '"') inStr = true;
      out += c;
      continue;
    }
    if (c === "\\") { out += c + (s[i + 1] ?? ""); i++; continue; }
    if (c === "\n") { out += "\\n"; continue; }
    if (c === "\r") continue;
    if (c === '"') {
      const rest = s.slice(i + 1);
      if (/^\s*([:}\]]|$)/.test(rest) || /^\s*,\s*("[^"\n]*"\s*:|[{\[])/.test(rest)) {
        inStr = false;
        out += c;
      } else {
        out += '\\"';
      }
      continue;
    }
    out += c;
  }
  return out;
}

function parseImport(text) {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0) throw new Error("{ 로 시작하는 JSON을 찾지 못했습니다.");
  if (end < start) throw new Error("JSON이 중간에 끊겼습니다. 끝의 } 까지 전부 복사했는지 확인하세요.");
  const json = text.slice(start, end + 1);
  let data;
  try {
    data = JSON.parse(json);
  } catch (e) {
    try {
      data = JSON.parse(repairJson(json));  // AI가 글 안의 "대사" 따옴표를 \" 로 안 바꾼 경우
    } catch {
      throw new Error("JSON 형식이 깨져 있습니다. 전체를 빠짐없이 복사했는지 확인하세요. (" + e.message + ")");
    }
  }
  if (data && !data.format && data.bot) data.format = "story-chatbot-v1";
  if (data && !data.format && !data.bot && data.name) data = { format: "story-chatbot-v1", bot: data, save: null };
  return data;
}

async function importBot(data) {
  if (!data || data.format !== "story-chatbot-v1" || !data.bot) throw new Error("챗봇 백업 파일이 아닙니다.");
  const id = await saveBot(null, data.bot);
  if (data.save) {
    const s = data.save;
    if (!Array.isArray(s.history) || !s.state) throw new Error("백업 파일의 진행 기록이 올바르지 않습니다.");
    await Store.set("save:" + id, {
      state: s.state, history: s.history, memory: String(s.memory || ""), checkpoints: s.checkpoints || [],
    });
  }
  return id;
}

// ---------- 게임 규칙 (game/dice.py, combat.py, player.py 와 같다) ----------

const MONSTERS = {
  goblin: { name: "고블린", hp: 20, max_hp: 20, attack: 5, defense: 10 },
  wolf: { name: "늑대", hp: 25, max_hp: 25, attack: 6, defense: 12 },
  orc: { name: "오크", hp: 40, max_hp: 40, attack: 8, defense: 14 },
};

let rollDice = sides => 1 + Math.floor(Math.random() * sides);

function newState(name = "모험가", location = "마을") {
  return {
    player: {
      name, hp: 100, max_hp: 100,
      stats: { strength: 10, dexterity: 10, intelligence: 10, luck: 10 },
      inventory: [], location,
    },
    combat: { active: false, monster_id: null, monster: null },
    relationships: {},
  };
}

function skillCheck(state, stat, difficulty) {
  if (!(stat in state.player.stats)) return `알 수 없는 스탯입니다: ${stat}. 사용 가능: ${Object.keys(state.player.stats)}`;
  const dice = rollDice(20);
  const modifier = Math.floor((state.player.stats[stat] - 10) / 2);
  const total = dice + modifier;
  const result = dice === 20 ? "critical_success" : dice === 1 ? "critical_failure"
    : total >= difficulty + 5 ? "critical_success" : total >= difficulty ? "success" : "failure";
  return { dice, modifier, total, difficulty, result };
}

function endCombat(state) {
  state.combat = { active: false, monster_id: null, monster: null };
  return "전투가 종료되었습니다.";
}

function startCombat(state, monsterId) {
  let id = monsterId;
  if (!MONSTERS[id]) id = Object.keys(MONSTERS).find(k => MONSTERS[k].name === monsterId);
  if (!id) return `'${monsterId}'라는 몬스터를 찾을 수 없습니다. 사용 가능한 ID: ${Object.keys(MONSTERS)}`;
  state.combat = { active: true, monster_id: id, monster: { ...MONSTERS[id] } };
  return `${MONSTERS[id].name}과(와)의 전투가 시작되었습니다.`;
}

function playerAttack(state) {
  if (!state.combat.active) return "현재 전투 중이 아닙니다.";
  const monster = state.combat.monster;
  const check = skillCheck(state, "strength", monster.defense);
  if (check.result === "failure" || check.result === "critical_failure") {
    return { success: false, message: "공격이 빗나갔습니다.", check, monster_hp: monster.hp };
  }
  let damage = Math.max(1, rollDice(8) + Math.floor((state.player.stats.strength - 10) / 2));
  if (check.result === "critical_success") damage *= 2;
  monster.hp = Math.max(0, monster.hp - damage);
  if (monster.hp <= 0) {
    const name = monster.name;
    endCombat(state);
    return { success: true, message: `${name}을(를) 쓰러뜨렸습니다!`, damage, monster_hp: 0, combat_end: true, check };
  }
  return { success: true, message: `${monster.name}에게 ${damage}의 피해를 입혔습니다.`, damage, monster_hp: monster.hp, check };
}

function monsterAttack(state) {
  if (!state.combat.active) return "현재 전투 중이 아닙니다.";
  const monster = state.combat.monster;
  state.player.hp = Math.max(0, state.player.hp - monster.attack);
  const result = { message: `${monster.name}이(가) 플레이어를 공격했습니다.`, damage: monster.attack, player_hp: state.player.hp };
  if (state.player.hp <= 0) {
    endCombat(state);
    result.player_defeated = true;
    result.combat_end = true;
  }
  return result;
}

function changeHp(state, amount) {
  const p = state.player;
  p.hp = Math.min(p.max_hp, Math.max(0, p.hp + amount));
  return p.hp;
}

function addItem(state, item) {
  const inv = state.player.inventory;
  const found = inv.find(i => i.name === item);
  if (found) found.quantity += 1;
  else inv.push({ name: item, quantity: 1 });
  return `${item}을(를) 획득했습니다.`;
}

function useItem(state, item) {
  const inv = state.player.inventory;
  const found = inv.find(i => i.name === item);
  if (!found) return `${item}이(가) 인벤토리에 없습니다.`;
  if (found.quantity <= 0) return `${item}이(가) 없습니다.`;
  if (!item.includes("체력 포션")) return `${item}은(는) 아직 사용할 수 없습니다.`;
  const hp = changeHp(state, 30);
  found.quantity -= 1;
  if (found.quantity === 0) inv.splice(inv.indexOf(found), 1);
  return `${item}을(를) 사용했습니다. 현재 HP: ${hp}`;
}

function changeAffinity(state, name, amount) {
  const rel = state.relationships ||= {};
  rel[name] = Math.max(-100, Math.min(100, (rel[name] || 0) + amount));
  return { message: `${name}의 호감도 ${amount >= 0 ? "+" : ""}${amount} (현재 ${rel[name]})`, affinity: rel[name] };
}

function handleCall(name, args, state) {
  switch (name) {
    case "move_player": state.player.location = args.location; return `플레이어가 ${args.location}으로 이동했습니다.`;
    case "change_hp": return `현재 HP: ${changeHp(state, Number(args.amount))}`;
    case "add_item": return addItem(state, args.item);
    case "use_item": return useItem(state, args.item);
    case "change_affinity": return changeAffinity(state, args.name, Math.trunc(Number(args.amount)));
    case "skill_check": return skillCheck(state, args.stat, Number(args.difficulty));
    case "start_combat": return startCombat(state, args.monster_id);
    case "player_attack": return playerAttack(state);
    case "monster_attack": return monsterAttack(state);
    case "end_combat": return endCombat(state);
    default: return `알 수 없는 함수입니다: ${name}`;
  }
}

const RESULT_LABELS = { critical_success: "대성공", success: "성공", failure: "실패", critical_failure: "대실패" };

function toolText(result) {
  if (result && typeof result === "object") {
    const check = result.check || ("dice" in result ? result : null);
    const bits = [result.message || ""];
    if (check) {
      const mod = check.modifier ? (check.modifier > 0 ? "+" : "") + check.modifier : "";
      bits.push(`d20 ${check.dice}${mod} vs ${check.difficulty} → ${RESULT_LABELS[check.result] || check.result}`);
    }
    return bits.filter(Boolean).join(" · ") || JSON.stringify(result);
  }
  return String(result);
}

// ---------- Gemini 도구 정의 (tools/tools.py 와 같다) ----------

const obj = (properties = {}, required = []) => ({ type: "OBJECT", properties, required });
const str = description => ({ type: "STRING", description });
const int = description => ({ type: "INTEGER", description });

const AFFINITY_TOOL = {
  name: "change_affinity",
  description: "플레이어의 말이나 행동으로 NPC와의 관계가 의미 있게 변했을 때 호감도를 조정한다. 사소한 대화에는 쓰지 않는다.",
  parameters: obj({ name: str("NPC 이름. 대사에 쓰는 이름과 같게 쓴다. 예: 레온, 촌장"), amount: int("변화량. 보통 -10~+10, 큰 사건이면 ±20까지") }, ["name", "amount"]),
};

const GAME_TOOLS = [
  AFFINITY_TOOL,
  { name: "move_player", description: "플레이어를 지정된 장소로 이동시킨다.", parameters: obj({ location: str("플레이어가 이동할 장소") }, ["location"]) },
  { name: "change_hp", description: "플레이어의 HP를 변경한다. 피해는 음수, 회복은 양수로 입력한다.", parameters: obj({ amount: int("HP 변화량. 피해는 음수, 회복은 양수") }, ["amount"]) },
  { name: "add_item", description: "플레이어의 인벤토리에 아이템을 추가한다.", parameters: obj({ item: str("획득한 아이템의 이름") }, ["item"]) },
  { name: "use_item", description: "플레이어가 아이템을 사용한다.", parameters: obj({ item: str("사용할 아이템의 이름") }, ["item"]) },
  {
    name: "skill_check",
    description: "플레이어가 성공 여부가 불확실한 행동(공격, 회피, 설득, 자물쇠 열기, 함정 발견, 위험한 행동 등)을 시도할 때 사용하는 TRPG 판정이다. 단순한 대화나 이미 성공이 확정된 행동에는 사용하지 않는다. difficulty는 GM이 상황에 따라 결정한다.",
    parameters: obj({ stat: str("사용할 스탯. strength=힘, dexterity=민첩, intelligence=지능, luck=운"), difficulty: int("판정 난이도. 일반적으로 5~25 사이의 값") }, ["stat", "difficulty"]),
  },
  { name: "player_attack", description: "플레이어가 현재 전투 중인 몬스터를 공격한다. 플레이어가 실제로 공격 행동을 했을 때 사용한다.", parameters: obj() },
  { name: "monster_attack", description: "현재 전투 중인 몬스터가 플레이어를 공격한다. 전투 중일 때만 사용할 수 있다.", parameters: obj() },
  { name: "start_combat", description: "특정 몬스터와 전투를 시작한다.", parameters: obj({ monster_id: str(`전투를 시작할 몬스터의 ID. 사용 가능: ${Object.keys(MONSTERS)}`) }, ["monster_id"]) },
  { name: "end_combat", description: "현재 진행 중인 전투를 종료한다.", parameters: obj() },
];

// ---------- 대화 기록 다루기 ----------

const isPlayerText = c => c.role === "user" && (c.parts || []).some(p => p.text);
const partsText = c => (c.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join("");

function recentHistory(history) {
  const starts = history.map((c, i) => (isPlayerText(c) ? i : -1)).filter(i => i >= 0);
  return starts.length <= RECENT_TURNS ? history : history.slice(starts[starts.length - RECENT_TURNS]);
}

// 예전 기록의 메뉴식 문체를 따라 하지 않도록, 보낼 때만 마지막 플레이어 발언에 형식 안내를 붙인다.
function withReminder(contents) {
  for (let i = contents.length - 1; i >= 0; i--) {
    if (isPlayerText(contents[i])) {
      const copy = contents.slice();
      copy[i] = { role: "user", parts: [...contents[i].parts, { text: FORMAT_REMINDER }] };
      return copy;
    }
  }
  return contents;
}

// 추천 블록 = 줄 맨 앞에 오는 마지막 <추천>. (본문 속 "<추천> 블록" 같은 언급은 무시)
function suggestionStart(raw) {
  const m = [...raw.matchAll(/(^|\n)[ \t]*<추천/g)].pop();
  return m ? m.index + m[1].length : -1;
}

function splitSuggestions(raw) {
  const i = suggestionStart(raw);
  if (i < 0) return [raw.trim(), []];
  const block = raw.slice(i).replace(/^[ \t]*<추천>/, "").replace(/<\/추천>[\s\S]*$/, "");
  const lines = block.split("\n").map(l => l.replace(/^\s*([-*•]|\d+[.)])\s*/, "").trim()).filter(Boolean);
  return [raw.slice(0, i).trim(), lines.slice(0, 4)];
}

// 이야기 대신 작성 계획·지시문을 그대로 쓴 답인지
const looksLikePlan = text => /\[문체\]|GM 참고|<추천>\s*블록|지시사항/.test(text);

// 스트리밍 조각 중 그냥 이어 붙여도 되는 순수 텍스트인지 (서명·도구 호출 조각은 원본 그대로 보존)
const mergeable = p => typeof p.text === "string" && !p.thought && !p.thoughtSignature && !p.functionCall;

// ---------- Gemini 호출 (모델 폴백) ----------

class QuotaError extends Error {}

async function errorMessage(res) {
  try { const j = await res.json(); return j.error?.message || res.statusText; } catch { return res.statusText; }
}

// 할당량 초과(429)·없는 모델(404)·과부하(5xx)·시간 초과·연결 실패면 다음 모델로.
// 실패한 모델은 잠시 건너뛴다. 매 턴 바쁜 모델부터 다시 기다리지 않게.
const COOLDOWN_MS = 5 * 60 * 1000;
const cooldownUntil = new Map();

// stream이면 첫 응답 조각까지 받아야 성공으로 본다 (요청만 받고 멈춘 모델도 넘긴다).
async function requestWithFallback(game, path, body, stream = false) {
  const { apiKey, models } = game.settings;
  if (!apiKey) throw new Error("설정에서 Gemini API 키를 먼저 입력하세요.");
  const now = Date.now();
  const resting = m => (cooldownUntil.get(m) || 0) > now;
  // 쉬는 중인 모델은 맨 뒤로 (다른 모델이 다 실패하면 그래도 시도한다)
  const order = [...models.filter(m => !resting(m)), ...models.filter(resting)];
  let lastError;
  for (const [i, model] of order.entries()) {
    const ctrl = new AbortController();
    const last = i === order.length - 1;
    const timer = setTimeout(() => ctrl.abort(), stream && !last ? QUICK_TIMEOUT : FIRST_CHUNK_TIMEOUT);
    try {
      const res = await fetch(`${API}/${model}:${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (res.ok) {
        let reader, first;
        if (stream) {
          reader = res.body.getReader();
          first = await reader.read();  // 시간 안에 안 오면 AbortError로 아래에서 다음 모델로
          clearTimeout(timer);
        }
        cooldownUntil.delete(model);
        game.lastModel = model;
        return { res, ctrl, timer, reader, first };
      }
      clearTimeout(timer);
      const msg = `${model}: ${res.status} ${await errorMessage(res)}`;
      if (res.status === 429 || res.status === 404 || res.status >= 500) { lastError = msg; cooldownUntil.set(model, Date.now() + COOLDOWN_MS); continue; }
      throw new Error(msg);
    } catch (e) {
      clearTimeout(timer);
      if (e.name === "AbortError" || e instanceof TypeError) {
        lastError = `${model}: ${e.name === "AbortError" ? "시간 초과" : "연결 실패"}`;
        cooldownUntil.set(model, Date.now() + COOLDOWN_MS);
        continue;
      }
      throw e;
    }
  }
  throw new QuotaError(`모든 모델을 사용할 수 없습니다. 마지막 오류: ${lastError}`);
}

// SSE 스트림을 응답 조각(JSON) 단위로 내보낸다.
async function* streamChunks(game, body) {
  const { ctrl, reader, first } = await requestWithFallback(game, "streamGenerateContent?alt=sse", body, true);
  const dec = new TextDecoder();
  let buf = "", timer, pending = first;
  try {
    for (;;) {
      timer = setTimeout(() => ctrl.abort(), IDLE_TIMEOUT);
      const { value, done } = pending || await reader.read();
      pending = null;
      clearTimeout(timer);
      if (done) break;
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const event = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = event.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("");
        if (!data) continue;
        const json = JSON.parse(data);
        if (json.error) throw new Error(json.error.message || "Gemini 오류");
        yield json;
      }
    }
  } catch (e) {
    if (e.name === "AbortError") throw new Error("응답이 너무 오래 멈춰 있어 중단했습니다. 다시 시도해 주세요.");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function generateText(game, prompt) {
  const { res, timer } = await requestWithFallback(game, "generateContent", {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
  });
  try {
    const json = await res.json();
    return partsText(json.candidates?.[0]?.content || {});
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 게임 (챗봇 하나의 대화) ----------

class Game {
  static async load(id) {
    const g = new Game();
    g.id = id;
    g.bot = await getBot(id);
    g.settings = await getSettings();
    const save = await Store.get("save:" + id);
    if (save) Object.assign(g, clone(save));
    else g.reset();
    g.state.relationships ||= {};
    g.lastModel = null;
    return g;
  }

  initialState() { return newState(this.bot.persona.name || "당신", this.bot.start_location); }
  introHistory() { return this.bot.intro ? [{ role: "model", parts: [{ text: this.bot.intro }] }] : []; }

  reset() {
    this.state = this.initialState();
    this.history = this.introHistory();
    this.memory = EMPTY_MEMORY;
    this.checkpoints = [];
  }

  async persist() {
    this.checkpoints = this.checkpoints.slice(-MAX_CHECKPOINTS);
    await Store.set("save:" + this.id, {
      state: this.state, history: this.history, memory: this.memory, checkpoints: this.checkpoints,
    });
  }

  async newGame() {
    this.reset();
    await this.persist();
  }

  // 마지막 턴을 되돌리고 그 턴의 플레이어 입력을 돌려준다. 장기 기억은 되돌리지 않는다.
  async undo() {
    if (!this.checkpoints.length) return null;
    const [len, state] = this.checkpoints.pop();
    const textIn = (this.history[len]?.parts || []).filter(p => p.text).map(p => p.text).join("");
    this.history.length = len;
    this.state = state;
    await this.persist();
    return textIn;
  }

  systemInstruction() {
    const bot = this.bot, trpg = bot.trpg;
    const characters = bot.characters.map(c => `## ${c.name}\n${c.text}`).join("\n\n") || "(없음)";
    const state = trpg ? this.state : {
      player: { name: this.state.player.name, location: this.state.player.location },
      relationships: this.state.relationships || {},
    };
    const trpgRules = trpg ? `
- 행동의 성공 여부가 불확실하면 skill_check 도구를 사용한다.
- 주사위 결과는 반드시 도구의 결과를 따른다.
- 단순한 대화에는 불필요하게 주사위를 굴리지 않는다.
- 전투 중 공격 결과는 player_attack 도구를 따른다.
- 공격 후 전투가 계속되면 monster_attack 도구로 반격을 처리한다.
- 몬스터의 HP가 0이면 전투를 종료한다.
- 플레이어의 HP가 0이면 패배를 처리한다.
- 플레이어가 다른 장소로 이동하면 move_player, 아이템을 얻으면 add_item 도구로 상태에 반영한다.
- 판정 결과는 숫자 대신 이야기로 녹여낸다.` : "";

    return `
너는 '${bot.name}' 이야기의 서술자(GM)이자, 몰입감 있는 웹소설을 쓰는 작가다.

[세계관]
${bot.world || "(자유)"}

[등장인물] (모두 NPC다. 플레이어 캐릭터가 아니다.)
${characters}

[플레이어 페르소나] (플레이어가 연기하는 인물. 이 인물의 말과 행동은 플레이어가 정한다.)
이름: ${bot.persona.name || "(이름 없음)"}
${bot.persona.text}

[작가의 추가 지시]
${bot.instructions || "(없음)"}

[장기 기억]
${this.memory}

[현재 상태]
${JSON.stringify(state, null, 2)}

[규칙]
- 세계관, 등장인물 설정, 기존 사건의 연속성을 유지한다.
- 플레이어의 행동·대사·감정을 대신 결정하지 않는다.
- NPC와의 관계가 의미 있게 변하면 change_affinity 도구로 호감도를 조정한다.
- 저장된 상태와 도구 실행 결과를 임의로 변경하지 않는다.
- 장기 기억에 기록된 사건과 인물 관계를 현재 이야기에 자연스럽게 반영한다.${trpgRules}

[문체] (이전 대화의 형식과 달라도 지금부터는 반드시 이 형식을 따른다)
- 2인칭("당신은 ...") 웹소설 문체로, 감각적 묘사와 분위기를 살려 쓴다.
- 지문(행동·묘사)은 일반 문단으로 쓴다.
- 등장인물의 대사는 반드시 한 줄에 하나씩 \`이름: "대사"\` 형식으로 쓴다. 예) 레온: "이봐, 신참!"
- 번호 선택지, 메뉴, [현재 상태] 같은 요약표, 주사위 숫자는 본문에 쓰지 않는다. 화면에 따로 표시된다.
- 한 번에 400~800자 정도로 쓰고, 플레이어가 반응할 여지를 남기며 끝낸다.
- 응답의 맨 끝에는 플레이어가 고를 만한 다음 행동이나 대사 3개를 아래 형식으로 덧붙인다. 각 줄은 짧게 쓴다.
<추천>
행동 또는 대사 1
행동 또는 대사 2
행동 또는 대사 3
</추천>
`;
  }

  // Gemini에 보낼 요청: 최근 턴만, 형식 안내를 붙여서. 첫 메시지(모델)로 시작하면 앞에 시작 신호를 넣는다.
  requestBody() {
    let contents = withReminder(recentHistory(this.history));
    if (contents.length && contents[0].role === "model") contents = [{ role: "user", parts: [{ text: "(이야기 시작)" }] }, ...contents];
    return {
      contents,
      systemInstruction: { parts: [{ text: this.systemInstruction() }] },
      tools: [{ functionDeclarations: this.bot.trpg ? GAME_TOOLS : [AFFINITY_TOOL] }],
      // 생각을 줄이면 첫 글자가 몇 초 빨리 나온다 (모든 기본 모델이 받는 설정)
      generationConfig: { temperature: 1.0, maxOutputTokens: 10000, thinkingConfig: { thinkingLevel: "low" } },
    };
  }

  // 플레이어 입력 하나를 처리하며 이벤트를 내보낸다: text(글자 조각) / tool / done / memory
  async *turn(userInput) {
    const start = this.history.length;
    const saved = clone(this.state);
    this.checkpoints.push([start, clone(this.state)]);
    this.history.push({ role: "user", parts: [{ text: userInput }] });

    try {
      let finished = false, retried = false;
      for (let round = 0; round <= MAX_TOOL_ROUNDS && !finished; round++) {
        const parts = [];
        for await (const chunk of streamChunks(this, this.requestBody())) {
          for (const part of chunk.candidates?.[0]?.content?.parts || []) {
            if (part.text && !part.thought) yield { type: "text", text: part.text };
            if (mergeable(part) && parts.length && mergeable(parts[parts.length - 1])) {
              parts[parts.length - 1] = { text: parts[parts.length - 1].text + part.text };
            } else {
              parts.push(part);
            }
          }
        }
        if (!parts.some(p => p.text || p.functionCall)) parts.push({ text: "(GM이 응답하지 않았습니다. 다시 생성해 주세요.)" });
        // 계획을 쓴 답은 기록에 남기지 않고 한 번 다시 받는다 (남기면 다음 턴부터 따라 한다)
        if (!retried && !parts.some(p => p.functionCall) && looksLikePlan(partsText({ parts }))) {
          retried = true;
          yield { type: "retry" };
          continue;
        }
        this.history.push({ role: "model", parts });

        const calls = parts.filter(p => p.functionCall).map(p => p.functionCall);
        if (!calls.length) { finished = true; break; }

        const responses = [];
        for (const call of calls) {
          let result;
          try {
            result = handleCall(call.name, call.args || {}, this.state);
          } catch (e) {
            result = `도구 실행 오류: ${e.message}`;  // 잘못된 인자로 멈추지 않도록 모델에 돌려준다
          }
          yield { type: "tool", text: `${call.name} → ${toolText(result)}` };
          responses.push({ functionResponse: { name: call.name, response: { result } } });
        }
        this.history.push({ role: "user", parts: responses });  // 병렬 호출 결과는 한 메시지로
      }
      if (!finished) throw new Error("GM이 도구를 너무 많이 호출했습니다. 다시 시도해 주세요.");
    } catch (e) {
      // 실패한 턴은 기록과 상태를 모두 되돌려서, 다시 보내도 결과가 두 번 적용되지 않게 한다.
      this.checkpoints.pop();
      this.history.length = start;
      this.state = saved;
      await this.persist();
      throw e;
    }

    await this.persist();
    yield { type: "done", model: this.lastModel };

    const memory = await this.maybeUpdateMemory();
    if (memory) yield { type: "memory", text: memory };
  }

  // 마지막 턴을 다시 생성한다. newText가 있으면 플레이어 입력을 바꿔서. 실패하면 원래 턴을 되살린다.
  async *redo(newText) {
    const backup = clone({ history: this.history, state: this.state, checkpoints: this.checkpoints });
    const oldText = await this.undo();
    if (oldText === null) throw new Error("되돌릴 턴이 없습니다.");
    try {
      yield* this.turn(newText || oldText);
    } catch (e) {
      Object.assign(this, backup);
      await this.persist();
      throw e;
    }
  }

  // 플레이어 입력 5회마다 장기 기억을 갱신한다.
  async maybeUpdateMemory() {
    const count = this.history.filter(isPlayerText).length;
    if (count === 0 || count % 5 !== 0) return null;
    const conversation = this.history.slice(-20).flatMap(c =>
      (c.parts || []).filter(p => p.text && !p.thought).map(p => `${c.role === "user" ? "플레이어" : "GM"}: ${p.text}`)
    ).join("\n");
    const prompt = `
너는 롤플레이 이야기의 장기 기억 관리자다.

[기존 기억]
${this.memory}

[최근 대화]
${conversation}

[작업]
최근 대화에서 앞으로도 기억할 가치가 있는 내용을 추려 기존 기억을 갱신하라.

기억할 내용:
- 중요한 사건과 발견
- 등장인물과 플레이어의 관계
- 플레이어가 알게 된 정보
- 플레이어의 중요한 선택과 약속
- 아직 해결되지 않은 사건

규칙:
- 기존의 중요한 기억을 함부로 삭제하지 않는다.
- 중복되는 내용은 합친다.
- 대화에 없는 사실을 만들지 않는다.
- 일시적인 행동이나 사소한 대화는 기록하지 않는다.
- 아래 형식을 유지한다.

${EMPTY_MEMORY}

갱신된 기억 내용만 출력하라.
`;
    try {
      const updated = (await generateText(this, prompt)).trim();
      if (!updated) return "응답이 비어 기존 기억을 유지합니다.";
      this.memory = updated;
      await this.persist();
      return "장기 기억을 저장했습니다.";
    } catch (e) {
      return `장기 기억 갱신 실패: ${e.message}`;
    }
  }

  // 화면에 보여줄 대화 목록: 플레이어 / GM(본문+추천) / 도구 결과
  transcript() {
    const items = [];
    for (const c of this.history) {
      for (const p of c.parts || []) {
        if (p.functionResponse) {
          items.push({ role: "tool", text: `${p.functionResponse.name} → ${toolText(p.functionResponse.response?.result)}` });
        }
      }
      const t = partsText(c);
      if (!t) continue;
      if (c.role === "user") items.push({ role: "player", text: t });
      else {
        const [body, suggestions] = splitSuggestions(t);
        items.push({ role: "gm", text: body, suggestions });
      }
    }
    return items;
  }
}
