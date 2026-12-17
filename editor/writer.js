// Writing with a language model: rewrite one clip, or write the shots of a video from a description.
//
// Calls go from this browser straight to the endpoint the user names, through universal-llm-client
// (vendor/universal-llm-client.js), or to this ComfyUI, which runs a text model with its own Generate
// Text node. What is sent: the project's look and language, the cast's names, descriptions and pictures,
// the clips' fields, and any picture the user adds. No sound. A model that takes no pictures is asked
// again with the text alone. The settings, key included, stay in this browser's storage, never in a project.

const STORE = "h3take.writer";
const LIBRARY = "./vendor/universal-llm-client.js";

// The text model Comfy recommends for writing prompts for MiniMax H3, and where it comes from.
export const COMFY_MODEL = "qwen3.5_9b_w4a8_gptq.safetensors";
const COMFY_SOURCE = "Comfy-Org/MiniMax-H3-Image";

// Where a rewrite can be asked for: this ComfyUI, or one of the four wire protocols the client speaks.
// An empty address takes the client's own default.
export const PROVIDERS = [
  { id: "comfyui", title: "This ComfyUI", address: "", key: false, local: true,
    hint: "Runs a text model here, with ComfyUI's Generate Text node: nothing leaves this machine, and no key is needed. Comfy recommends "
      + COMFY_MODEL + " (6.8 GB, from " + COMFY_SOURCE + " on Hugging Face, in models/text_encoders). A shot takes seconds once the model is loaded; it waits for a render that is running." },
  { id: "openai", title: "OpenAI-compatible", address: "https://api.openai.com/v1", key: true, gpu: true,
    hint: "Any endpoint that speaks OpenAI Chat Completions: OpenAI, OpenRouter, LM Studio, vLLM, a llama.cpp server." },
  { id: "anthropic", title: "Anthropic", address: "https://api.anthropic.com", key: true, hint: "Anthropic's Messages API." },
  { id: "google", title: "Gemini", address: "", key: true, hint: "Google's Gemini API." },
  { id: "ollama", title: "Ollama", address: "http://localhost:11434", key: false, gpu: true,
    hint: "A local Ollama. It answers a web page only when OLLAMA_ORIGINS allows this address." },
];

export const FIELDS = ["action", "camera", "speaker", "dialogue", "sound", "music"];
export const LABELS = { name: "Name", action: "What happens", camera: "Camera", speaker: "Who speaks", dialogue: "What they say", language: "Language", sound: "Sound", music: "Music", seconds: "Seconds" };
export const LIMITS = { shots: [1, 12], seconds: [2, 8] };

export function settings() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORE) || "{}") || {};
  } catch (_) {}
  const type = PROVIDERS.some((p) => p.id === saved.type) ? saved.type : "comfyui";
  return { type, url: String(saved.url || ""), model: String(saved.model || ""), key: String(saved.key || ""), freeVram: saved.freeVram === true };
}

export function saveSettings(next) {
  try {
    localStorage.setItem(STORE, JSON.stringify({ type: next.type, url: next.url.trim(), model: next.model.trim(), key: next.key.trim(),
      freeVram: Boolean(next.freeVram) }));
    return true;
  } catch (_) {
    return false;
  }
}

export const provider = (type) => PROVIDERS.find((p) => p.id === type) || PROVIDERS[0];

// Whether a rewrite can be asked for: a model is named, and a key is set where the protocol needs one.
// A local OpenAI-compatible server needs no key, so only the two hosted protocols insist on it.
export function ready(given = settings()) {
  if (!given.model.trim()) return false;
  return given.key.trim() !== "" || !["anthropic", "google"].includes(given.type);
}

async function client(given) {
  const { AIModel } = await import(LIBRARY);
  const entry = { type: given.type };
  if (given.url.trim()) entry.url = given.url.trim().replace(/\/+$/, "");
  if (given.key.trim()) entry.apiKey = given.key.trim();
  // Anthropic answers a web page only when the page says it means to call from one.
  if (given.type === "anthropic") entry.headers = { "anthropic-dangerous-direct-browser-access": "true" };
  return new AIModel({ model: given.model.trim() || "none", providers: [entry], retries: 0, timeout: 180000 });
}

// What a failed call means for someone who is not reading the console.
function explain(error, given) {
  const text = String(error?.message || error || "The request failed.");
  if (/(401|403)|authentication|unauthorized|api[ _-]?key/i.test(text)) {
    return "The endpoint refused the key. Check the key and the model's name." + (text.length < 200 ? " It said: " + text : "");
  }
  if (/failed to fetch|networkerror|load failed|econnrefused|unable to connect/i.test(text)) {
    return "No answer from " + (given.url.trim() || provider(given.type).title) + ". Check the address, and that the endpoint accepts requests from a web page"
      + (given.type === "ollama" ? " (set OLLAMA_ORIGINS for Ollama)." : ".");
  }
  return text.length > 400 ? text.slice(0, 400) + "..." : text;
}

// One answer from a text model run by this ComfyUI: a small graph of its own Generate Text node, put at the front
// of the queue. The settings follow Comfy's own prompt-enhancer template, without its thinking: a 9B model asked
// to rewrite a long shot can think through all of its tokens and answer nothing, and without it answers in seconds.
async function uploadForComfy(picture, index) {
  const form = new FormData();
  form.append("image", picture.blob, "writer_" + Date.now().toString(36) + "_" + index + ".jpg");
  form.append("subfolder", "h3take_writer");
  form.append("overwrite", "true");
  const reply = await fetch("/upload/image", { method: "POST", body: form });
  if (!reply.ok) throw new Error("ComfyUI would not take a picture for the text model.");
  const made = await reply.json();
  return (made.subfolder ? made.subfolder + "/" : "") + made.name;
}

async function askComfy(given, system, user, pictures = []) {
  const graph = {
    "1": { class_type: "CLIPLoader", inputs: { clip_name: given.model.trim(), type: "minimax", device: "default" } },
    "2": { class_type: "PrimitiveStringMultiline", inputs: { value: system } },
    "3": { class_type: "TextGenerateV2", inputs: {
      clip: ["1", 0], prompt: user, max_length: 4096, sampling_mode: "on",
      "sampling_mode.temperature": 0.7, "sampling_mode.top_k": 20, "sampling_mode.top_p": 0.95, "sampling_mode.min_p": 0,
      "sampling_mode.repetition_penalty": 1, "sampling_mode.presence_penalty": 0, "sampling_mode.seed": Math.floor(Math.random() * 2 ** 31),
      thinking: false, use_default_template: true, mtp: "auto", system_prompt: ["2", 0] } },
    "4": { class_type: "PreviewAny", inputs: { source: ["3", 0] } },
  };
  for (const [index, picture] of pictures.entries()) {
    const id = String(10 + index);
    graph[id] = { class_type: "LoadImage", inputs: { image: await uploadForComfy(picture, index) } };
    graph["3"].inputs["images.image" + (index + 1)] = [id, 0];
  }
  let reply;
  try {
    reply = await fetch("/prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: graph, front: true }) });
  } catch (_) {
    throw new Error("ComfyUI did not answer. Is it still running?");
  }
  const sent = await reply.json().catch(() => ({}));
  if (!reply.ok || !sent.prompt_id) {
    const said = JSON.stringify(sent.node_errors || sent.error || sent);
    if (/TextGenerateV2|PrimitiveStringMultiline|PreviewAny/.test(said) && /not found|does not exist|invalid prompt/i.test(said)) {
      throw new Error("This ComfyUI has no Generate Text node. Update ComfyUI, or choose another provider.");
    }
    if (/clip_name|value_not_in_list/i.test(said)) {
      throw new Error(given.model.trim() + " is not in ComfyUI's models/text_encoders. Comfy recommends " + COMFY_MODEL + ", from " + COMFY_SOURCE + " on Hugging Face.");
    }
    throw new Error("ComfyUI refused the request: " + said.slice(0, 300));
  }
  const until = Date.now() + 15 * 60 * 1000;
  while (Date.now() < until) {
    await new Promise((done) => setTimeout(done, 1000));
    const history = await fetch("/history/" + sent.prompt_id).then((r) => r.json()).catch(() => ({}));
    const entry = history[sent.prompt_id];
    if (!entry) continue;
    if (entry.status?.status_str === "error") {
      const last = (entry.status.messages || []).find((row) => row[0] === "execution_error")?.[1];
      throw new Error("The text model failed in ComfyUI: " + String(last?.exception_message || "see ComfyUI's log").slice(0, 300));
    }
    const text = entry.outputs?.["4"]?.text?.[0];
    if (typeof text === "string") {
      if (!text.trim()) throw new Error("The model answered with nothing. Try again, or another model.");
      return text;
    }
  }
  throw new Error("The text model had not answered after 15 minutes. ComfyUI may be busy with renders.");
}

// What the last answer saw: how many pictures went with it, whether the model had to do without them, and what
// became of ComfyUI's GPU memory when it was to be freed first.
let seen = { pictures: 0, blind: false, freed: null };
export const lastSeen = () => ({ ...seen });

// Whether the settings free this ComfyUI's GPU memory before a request: only for a protocol a model server on
// this machine can speak, since a hosted model needs none of it.
export const freesVram = (given) => Boolean(given.freeVram && provider(given.type).gpu);

// When Ollama shares the GPU with ComfyUI, ask it to unload the model as soon as it answers.
export const chatOptions = (given) =>
  given.type === "ollama" && freesVram(given) ? { parameters: { keep_alive: 0 } } : undefined;

const MB = 1024 * 1024;

async function gpuFree() {
  const stats = await fetch("/system_stats").then((reply) => reply.json());
  return (stats.devices || []).filter((device) => device.type !== "cpu").reduce((sum, device) => sum + (device.vram_free || 0), 0);
}

// Asks ComfyUI to unload its models and empty its cache, so a model server on the same GPU has room to write.
// ComfyUI does it between prompts, a moment after it is asked, so this waits until its free memory stops growing:
// at most ten seconds. Nothing is unloaded while a render runs or waits, since that render needs the models.
// Says "freed", "none" (nothing was loaded), "busy" or "failed". The next render loads the models again.
export async function freeComfyMemory() {
  try {
    const queue = await fetch("/queue").then((reply) => reply.json());
    if ((queue.queue_running || []).length || (queue.queue_pending || []).length) return "busy";
    const before = await gpuFree();
    const reply = await fetch("/free", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unload_models: true, free_memory: true }) });
    if (!reply.ok) return "failed";
    let most = before;
    let still = 0;
    for (let tick = 0; tick < 40; tick++) {
      await new Promise((done) => setTimeout(done, 250));
      const now = await gpuFree();
      if (now > most + 64 * MB) {
        most = now;
        still = 0;
        continue;
      }
      still += 1;
      // Once memory came free, half a second without more ends the wait; with none, three seconds do.
      if (still >= (most > before + 256 * MB ? 2 : 12)) break;
    }
    return most > before + 256 * MB ? "freed" : "none";
  } catch (_) {
    return "failed";
  }
}

// One answer. With pictures, a model that cannot take them (a text-only model, or an endpoint that refuses
// images) is asked once more with the text alone, and lastSeen() says so — unless requirePictures is true,
// in which case describing images without seeing them would only guess.
async function ask(given, system, user, pictures = [], { requirePictures = false } = {}) {
  seen = { pictures: pictures.length, blind: false, freed: null };
  if (freesVram(given)) seen.freed = await freeComfyMemory();
  if (!pictures.length) return askOnce(given, system, user, []);
  try {
    return await askOnce(given, system, user, pictures);
  } catch (error) {
    if (requirePictures) {
      const msg = String(error?.message || error || "");
      if (/image|vision|multimodal|unsupported|media|content.*type/i.test(msg)) {
        throw new Error("This language model could not read the reference pictures. Choose a vision-capable model in Writing setup. (" + msg + ")");
      }
      throw error;
    }
    const text = await askOnce(given, system, user.replace(/\n\nPictures with this message[\s\S]*?\n\n/, "\n\n"), []).catch(() => null);
    if (text === null) throw error;
    seen = { ...seen, pictures: 0, blind: true };
    return text;
  }
}

async function askOnce(given, system, user, pictures) {
  if (given.type === "comfyui") return askComfy(given, system, user, pictures);
  const model = await client(given);
  try {
    const message = pictures.length
      ? [{ type: "text", text: user }, ...pictures.map((picture) => ({ type: "image_url", image_url: { url: picture.url } }))]
      : user;
    const reply = await model.chat(
      [{ role: "system", content: system }, { role: "user", content: message }],
      chatOptions(given),
    );
    const content = reply?.message?.content;
    const text = typeof content === "string" ? content
      : Array.isArray(content) ? content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("") : "";
    if (!text.trim()) throw new Error("The model answered with nothing. Try again, or another model.");
    return text;
  } catch (error) {
    throw new Error(explain(error, given));
  } finally {
    try { await model.dispose?.(); } catch (_) {}
  }
}

// The models an endpoint lists, for the Model field. Not every endpoint lists any.
export async function listModels(given) {
  if (given.type === "comfyui") {
    // ComfyUI's text encoders, the recommended one first. Many are encoders only and cannot write.
    const found = await fetch("/models/text_encoders").then((r) => r.json()).catch(() => null);
    if (!Array.isArray(found)) throw new Error("ComfyUI did not list its text encoders.");
    return found.filter((name) => typeof name === "string").sort((a, b) => (b === COMFY_MODEL) - (a === COMFY_MODEL) || a.localeCompare(b));
  }
  const model = await client(given);
  try {
    return (await model.getModels()).filter((name) => typeof name === "string" && name).sort();
  } catch (error) {
    throw new Error(explain(error, given));
  } finally {
    try { await model.dispose?.(); } catch (_) {}
  }
}

export async function test(given) {
  const text = await ask(given, "You answer in one short sentence.", "Say that you are ready to write video shots.");
  return text.trim().split("\n")[0].slice(0, 200);
}

// The first JSON value in a model's answer, which may come wrapped in a code fence or in a sentence.
export function parseJson(text) {
  const cleaned = String(text).replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const starts = [cleaned.indexOf("{"), cleaned.indexOf("[")].filter((at) => at >= 0);
  if (!starts.length) throw new Error("The model did not answer in the form asked for. Try again, or another model.");
  const start = Math.min(...starts);
  const close = cleaned[start] === "{" ? "}" : "]";
  for (let end = cleaned.lastIndexOf(close); end > start; end = cleaned.lastIndexOf(close, end - 1)) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch (_) {}
  }
  throw new Error("The model did not answer in the form asked for. Try again, or another model.");
}

const RULES = `You write shots for MiniMax H3, a model that makes one video clip with sound from a text description.

A shot has these fields:
- action: what we see and hear, in the order it happens. One continuous shot, with no cuts inside it. Plain present tense. Be concrete about the people, the place, the light and the movement. Always in English, whatever language people speak.
- camera: the framing and the camera's movement, in a few words, such as "Close-up, handheld" or "Slow dolly out".
- speaker: who talks and how, such as "The barista, cheerful". Empty when nobody speaks.
- dialogue: the exact words spoken, in the language they are spoken in. Empty when nobody speaks. At most 2.5 words for each second of the shot.
- sound: the soundscape, such as "Rain on glass, distant thunder".
- music: music under the shot. Leave it empty unless music is asked for.

Rules:
- The project's look is added to every shot by the editor. Do not repeat it in action.
- A cast member is placed by writing @Name in action, exactly as the name is given. When a cast member speaks, speaker starts with @Name. Never invent a cast name.
- Text that must appear in the picture is spelled out, such as: a sign with the word OPEN in large white capital letters. Keep it to a few short words.
- Pictures may come with the message, each named. A cast member's picture shows how @Name looks. H3 is given that picture too, so do not describe their face, hair or build in action; do keep their clothes and the place true to it unless asked to change them. A picture the user added shows something they want: H3 does not see it, so put what matters from it into words.
- When someone sings, the sung words go in dialogue only. Describe the singing in action, how they sing and move, without quoting the lyrics.
- If the user pastes an official MiniMax H3 prompt (with sections like subject_definitions, retention_analysis, detailed_description, <Subject N>, <d>[Lang] ... </d>, overall_soundscape, non_diegetic_music), convert it into clean editor shots: split timestamped cuts or [Shot N] blocks into separate shots, replace <Subject N> with matching @Cast names when available, move <d>...</d> speech into speaker and dialogue (never leaving <d> tags in action), move overall_soundscape to sound, and non_diegetic_music to music (empty if N/A).
- No shot lists, no numbered steps, no camera cuts, no markdown.
- Answer with JSON only, with no words before or after it.`;

const clean = (value, most = 4000) => String(value ?? "").replace(/\s+\n/g, "\n").trim().slice(0, most);

function about(project) {
  const lines = [
    "Format: " + (project.format || "16:9"),
    "Language people speak: " + (project.language || "English"),
  ];
  if (clean(project.style)) lines.push("Look, added to every shot by the editor: " + clean(project.style, 1500));
  const cast = (project.cast || []).filter((person) => clean(person.name));
  if (cast.length) {
    lines.push("Cast:");
    for (const person of cast) {
      const kind = person.file || person.refmod ? (person.voice ? "appears and has a voice" : "appears") : "a voice only, never seen";
      lines.push("- @" + clean(person.name, 80) + " (" + kind + ")" + (clean(person.description) ? ": " + clean(person.description, 600) : ""));
    }
  } else lines.push("Cast: none. Describe people in words.");
  return lines.join("\n");
}

// The list of the pictures that go with a message, in the order they are attached.
function picturesNote(pictures) {
  if (!pictures.length) return "";
  return "\n\nPictures with this message, in order:\n" + pictures.map((picture, index) => (index + 1) + ". " + clean(picture.label, 200)).join("\n") + "\n\n";
}

const shotOf = (clip) => Object.fromEntries(FIELDS.map((key) => [key, clean(clip[key])]));

function fieldsFrom(value, seconds) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The model did not answer in the form asked for. Try again, or another model.");
  const made = {};
  for (const key of FIELDS) made[key] = clean(value[key]);
  if (!made.action) throw new Error("The model left What happens empty. Try again, or another model.");
  if (seconds) {
    const wanted = Number(value.seconds);
    made.seconds = Number.isFinite(wanted) ? Math.max(LIMITS.seconds[0], Math.min(LIMITS.seconds[1], Math.round(wanted * 2) / 2)) : seconds;
  }
  return made;
}

// One clip written again. before and after are the clips on either side of it in the cut, when there are any.
export async function rewrite({ project, clip, before = null, after = null, directions = "", pictures = [] }, given = settings()) {
  const parts = [about(project) + picturesNote(pictures), ""];
  if (before && clean(before.action)) parts.push("The shot before this one: " + clean(before.action, 1200), "");
  if (after && clean(after.action)) parts.push("The shot after this one: " + clean(after.action, 1200), "");
  parts.push(
    "The shot runs " + (Number(clip.seconds) || 5) + " seconds.",
    clean(clip.action) || clean(clip.dialogue) ? "The shot as it is now:\n" + JSON.stringify(shotOf(clip), null, 1) : "The shot is empty. Write it.",
    "",
    clean(directions) ? "What to change: " + clean(directions, 2000) : "Make it a stronger H3 shot. Keep what it is about, who is in it and what is said.",
    "",
    'Answer with one JSON object with exactly these keys: "action", "camera", "speaker", "dialogue", "sound", "music". Use "" for a field that stays empty.',
  );
  return fieldsFrom(parseJson(await ask(given, RULES, parts.join("\n"), pictures)), 0);
}

const H3_SECTION_NAMES = [
  "subject_definitions",
  "summary",
  "retention_analysis",
  "detailed_description",
  "integrated_multimodal_description",
  "overall_soundscape",
  "non_diegetic_music",
];
const H3_SECTION_RE = new RegExp("^(" + H3_SECTION_NAMES.join("|") + ")\\s*:\\s*(.*)$", "i");

// Detect whether pasted text is an official structured MiniMax H3 prompt.
export function looksLikeOfficialH3Prompt(text) {
  const raw = String(text || "");
  if (!raw.trim()) return false;
  const found = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const m = line.trim().match(H3_SECTION_RE);
    if (m) found.add(m[1].toLowerCase());
  }
  if (found.size >= 2) return true;
  if ((found.has("detailed_description") || found.has("integrated_multimodal_description"))
    && (/\[Shot\s*\d+\]/i.test(raw) || /<Subject\s+\d+>/i.test(raw) || /<d>/i.test(raw))) {
    return true;
  }
  return false;
}

function parseTimestampSeconds(stamp) {
  const parts = String(stamp || "").trim().split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function clampSeconds(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(LIMITS.seconds[0], Math.min(LIMITS.seconds[1], Math.round(n * 2) / 2));
}

function sentenceCase(text) {
  const s = String(text || "").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : "";
}

function cleanNoneValue(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s || /^(n\/a|none|no music|no sound|silent|silence|-+)$/i.test(s)) return "";
  return s;
}

function extractLeadingCamera(text) {
  const m = String(text || "").match(
    /^(?:(?:a|an|the)\s+)?((?:extreme\s+)?(?:close-up|medium\s+close-up|medium|wide|establishing|full|long|two-shot|over-the-shoulder|profile(?:\s+3\/4)?|3\/4|low-angle|high-angle|bird['’]s-eye|dutch-angle|tracking|following|handheld|static|aerial|macro|pov)(?:[\s-]+[a-z0-9/]+){0,3}?\s+(?:shot|view|angle|frame|framing))\b/i,
  );
  return m ? sentenceCase(m[1].replace(/\s+/g, " ").trim()) : "";
}

function resolveSubjectMap(subjectSection, retentionSection, project) {
  const visualCast = (project?.cast || []).filter((p) => clean(p?.name) && (p.file || p.refmod));
  const voicedCast = (project?.cast || []).filter((p) => clean(p?.name) && p.voice);
  const defs = new Map();
  for (const line of String(subjectSection || "").split(/\r?\n/)) {
    const m = line.trim().match(/^<Subject\s+(\d+)>\s*(?:is\s+|:\s*|-+\s*)?(.*)$/i);
    if (!m) continue;
    const num = Number(m[1]);
    defs.set(num, (defs.get(num) ? defs.get(num) + " " : "") + m[2].trim());
  }
  const usedIds = new Set();
  const byNumber = new Map();
  const subjects = [];
  const orderedNums = [...defs.keys()].sort((a, b) => a - b);
  for (const num of orderedNums) {
    const desc = defs.get(num);
    let match = visualCast.find((p) => {
      if (usedIds.has(p.id)) return false;
      const escaped = p.name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp("\\b" + escaped + "\\b", "i").test(desc);
    });
    if (!match && visualCast[num - 1] && !usedIds.has(visualCast[num - 1].id)) {
      match = visualCast[num - 1];
    }
    if (match) usedIds.add(match.id);
    const castName = match ? clean(match.name, 80) : null;
    byNumber.set(num, castName);
    subjects.push({ number: num, tag: "<Subject " + num + ">", castName, description: desc });
  }
  // Find which subject or cast member owns <Audio 1>.
  let audioOwner = null;
  const audioSource = String(subjectSection || "") + "\n" + String(retentionSection || "");
  const audioSub = audioSource.match(/<Audio\s+1>[^\n]*?(<Subject\s+(\d+)>)/i);
  if (audioSub) {
    const num = Number(audioSub[2]);
    const mapped = byNumber.get(num);
    if (mapped) {
      const person = voicedCast.find((p) => p.name.trim().toLowerCase() === mapped.toLowerCase());
      audioOwner = person ? "@" + clean(person.name, 80) : "@" + mapped;
    } else {
      audioOwner = "<Subject " + num + ">";
    }
  } else if (voicedCast.length === 1) {
    audioOwner = "@" + clean(voicedCast[0].name, 80);
  }
  return { byNumber, subjects, audioOwner };
}

function replaceSubjectTags(text, byNumber) {
  return String(text || "").replace(/<Subject\s+(\d+)>/gi, (whole, n) => {
    const name = byNumber.get(Number(n));
    return name ? "@" + name : whole;
  });
}

function extractDialogueFromShot(text, audioOwner, byNumber) {
  let working = String(text || "");
  const dMatch = working.match(/<d>\s*(?:\[([^\]]+)\]\s*)?([\s\S]*?)\s*<\/d>/i);
  if (!dMatch) return { action: working.trim(), speaker: "", dialogue: "", language: "" };

  const language = clean(dMatch[1] || "", 40);
  const dialogue = clean(dMatch[2] || "", 1000);
  const before = working.slice(0, dMatch.index);
  const after = working.slice(dMatch.index + dMatch[0].length);

  // Pull the sentence immediately before <d>...</d> that introduces the speech.
  const leadMatch = before.match(/(?:^|[.!?]\s+)([^.!?]*?(?:\bsays?\b|\bspeaks?\b|\bwhispers?\b|\bshouts?\b|\basks?\b|\bsings?\b|\bmurmurs?\b|\bexclaims?\b|\breplies?\b)[^.!?]*?[:,\s]*)$/i);
  let leadClause = "";
  let keptBefore = before;
  if (leadMatch) {
    leadClause = leadMatch[1].trim();
    keptBefore = before.slice(0, before.length - leadMatch[1].length);
  }

  // Pull an optional trailing tone sentence like "Her tone is hesitant and suspicious."
  let tone = "";
  let keptAfter = after;
  const toneMatch = after.match(/^\s*(?:(?:Her|His|Their|The)\s+(?:tone|voice|delivery)\s+is\s+([^.!?]+)[.!?]?)/i);
  if (toneMatch) {
    tone = toneMatch[1].trim();
    keptAfter = after.slice(toneMatch[0].length);
  }

  // Build speaker string from leadClause / audioOwner / tone.
  let who = "";
  const subjInLead = leadClause.match(/<Subject\s+(\d+)>/i);
  if (subjInLead) {
    const mapped = byNumber.get(Number(subjInLead[1]));
    who = mapped ? "@" + mapped : "<Subject " + subjInLead[1] + ">";
  } else if (/<Audio\s+1>/i.test(leadClause) && audioOwner) {
    who = audioOwner;
  } else if (audioOwner) {
    who = audioOwner;
  } else {
    // Try extracting the subject noun before "(S1)" or the speech verb.
    const rawWho = leadClause
      .replace(/,?\s*using\s+(?:the\s+voice\s+timbre\s+referenced\s+from\s+)?<Audio\s+\d+>[^:,]*/gi, "")
      .replace(/\s*\(S\d+\)/gi, "")
      .replace(/\b(?:hesitantly|softly|quietly|loudly|calmly|angrily|nervously|gently|warmly|cheerfully|urgently)?\s*(?:says?|speaks?|whispers?|shouts?|asks?|sings?|murmurs?|exclaims?|replies?)\b[\s:,-]*$/i, "")
      .trim();
    if (rawWho && !/^(she|he|they)$/i.test(rawWho)) {
      who = rawWho;
    } else {
      const anySubj = working.match(/<Subject\s+(\d+)>/i);
      if (anySubj) {
        const mapped = byNumber.get(Number(anySubj[1]));
        who = mapped ? "@" + mapped : "<Subject " + anySubj[1] + ">";
      } else {
        who = rawWho || "The speaker";
      }
    }
  }

  // Capture manner adverb from leadClause if no separate tone sentence was found.
  if (!tone) {
    const adv = leadClause.match(/\b(hesitantly|softly|quietly|loudly|calmly|angrily|nervously|gently|warmly|cheerfully|urgently|suspiciously|whispering)\b/i);
    if (adv) tone = adv[1].toLowerCase();
  }
  const speaker = [who, tone].filter(Boolean).join(", ");
  const action = (keptBefore.trim() + " " + keptAfter.trim()).replace(/\s{2,}/g, " ").trim();
  return { action, speaker, dialogue, language };
}

// Deterministically convert an official structured MiniMax H3 prompt into H3-Editor clips.
export function parseOfficialH3Prompt(text, project = null, defaultSeconds = 5) {
  const raw = String(text || "").replace(/\r\n/g, "\n");
  const sections = {};
  let current = null;
  for (const line of raw.split("\n")) {
    const m = line.trim().match(H3_SECTION_RE);
    if (m) {
      current = m[1].toLowerCase();
      sections[current] = m[2].trim();
    } else if (current) {
      sections[current] = sections[current] ? sections[current] + "\n" + line : line;
    }
  }

  const bodyRaw = (sections.detailed_description || sections.integrated_multimodal_description || "").trim();
  if (!bodyRaw) {
    throw new Error("Could not find detailed_description or integrated_multimodal_description in the H3 prompt.");
  }

  const { byNumber, subjects, audioOwner } = resolveSubjectMap(
    sections.subject_definitions,
    sections.retention_analysis,
    project,
  );

  // Extract optional style line ("The target video is in a ... style.") and strip it from the shot body.
  let style = "";
  const bodyLines = [];
  for (const line of bodyRaw.split("\n")) {
    const styleMatch = line.trim().match(/^The target video is in (?:a|an)\s+(.+?)\s+style\.?$/i);
    if (styleMatch && !style) {
      style = styleMatch[1].trim();
      continue;
    }
    if (line.trim()) bodyLines.push(line.trim());
  }
  if (!style && sections.summary) {
    const sumStyle = sections.summary.replace(/^\[[^\]]+\]\s*/, "").trim();
    if (sumStyle) style = sumStyle.split(/\s+of\s+<Subject|\.\s*/i)[0].trim();
  }

  // Split into individual shots on [Shot N] markers or timestamped cut lines ("At 00:03.000, hard cut to ...").
  const rawShots = [];
  const cutLineRe = /^(?:\[Shot\s*(\d+)\]\s*:?\s*|At\s+(\d+:\d+(?:\.\d+)?)\s*,?\s*(?:(?:hard\s+)?cut\s+to\s+)?)/i;
  for (const line of bodyLines) {
    const m = line.match(cutLineRe);
    if (m) {
      const startSec = m[2] ? parseTimestampSeconds(m[2]) : (rawShots.length === 0 ? 0 : null);
      const content = line.slice(m[0].length).trim();
      if (content) rawShots.push({ startSec, content });
    } else if (rawShots.length) {
      rawShots[rawShots.length - 1].content += " " + line;
    } else {
      rawShots.push({ startSec: 0, content: line });
    }
  }
  if (!rawShots.length) {
    throw new Error("No shots were found inside the H3 prompt.");
  }

  const sound = cleanNoneValue(sections.overall_soundscape);
  const music = cleanNoneValue(sections.non_diegetic_music);
  const fallbackSec = clampSeconds(defaultSeconds, 5);
  const projectLang = clean(project?.language || "English", 40).toLowerCase();

  const shots = rawShots.slice(0, LIMITS.shots[1]).map((entry, index) => {
    const next = rawShots[index + 1];
    const duration = entry.startSec !== null && next && next.startSec !== null && next.startSec > entry.startSec
      ? clampSeconds(next.startSec - entry.startSec, fallbackSec)
      : fallbackSec;
    const { action: strippedAction, speaker, dialogue, language } = extractDialogueFromShot(entry.content, audioOwner, byNumber);
    const actionText = sentenceCase(replaceSubjectTags(strippedAction, byNumber));
    const camera = extractLeadingCamera(strippedAction);
    const speakerText = replaceSubjectTags(speaker, byNumber);
    const shot = {
      name: "Shot " + (index + 1),
      seconds: duration,
      action: actionText || sentenceCase(replaceSubjectTags(entry.content, byNumber)),
      camera,
      speaker: speakerText,
      dialogue,
      sound,
      music,
    };
    if (language && language.toLowerCase() !== projectLang) {
      shot.language = language;
    }
    return shot;
  });

  const unmapped = subjects.filter((s) => !s.castName);
  return { shots, subjects, unmapped, style, parsed: true };
}

// The shots of a video, from a description of it.
export async function writeShots({ project, brief, count, seconds, pictures = [], useModel = false }, given = settings()) {
  const each = Math.max(LIMITS.seconds[0], Math.min(LIMITS.seconds[1], Number(seconds) || 5));
  if (!useModel && looksLikeOfficialH3Prompt(brief)) {
    const result = parseOfficialH3Prompt(brief, project, each);
    seen = { pictures: 0, blind: false, freed: null, parsed: true, meta: result };
    return result.shots;
  }
  const shots = Math.max(LIMITS.shots[0], Math.min(LIMITS.shots[1], Math.round(Number(count)) || 4));
  const parts = [
    about(project) + picturesNote(pictures), "",
    "Write a video of " + shots + (shots === 1 ? " shot" : " shots") + ", each about " + each + " seconds, between " + LIMITS.seconds[0] + " and " + LIMITS.seconds[1] + ".",
    "Each shot is rendered by itself and knows nothing of the others. So each one describes its people and its place in full, in the same words every time, and never says \"the same\", \"again\" or \"as before\". Change the framing from one shot to the next.",
    "", "The video: " + clean(brief, 4000), "",
    'Answer with one JSON array of ' + shots + ' objects, each with exactly these keys: "name" (two or three words), "seconds" (a number), "action", "camera", "speaker", "dialogue", "sound", "music". Use "" for a field that stays empty.',
  ];
  let rows = parseJson(await ask(given, RULES, parts.join("\n"), pictures));
  if (rows && !Array.isArray(rows) && Array.isArray(rows.shots)) rows = rows.shots;
  if (!Array.isArray(rows) || !rows.length) throw new Error("The model did not answer with a list of shots. Try again, or another model.");
  return rows.slice(0, LIMITS.shots[1]).map((row, index) => ({ name: clean(row?.name, 60) || "Shot " + (index + 1), ...fieldsFrom(row, each) }));
}

const CAST_DESCRIPTION_RULES = `You write concise visual cast descriptions for MiniMax H3 video generation.
Your output is inserted directly into prompts like "<Subject 1> is <description> in <Image 1>."

Rules:
- Describe ONLY the subject's enduring visual identity visible across the attached reference pictures: subject type (person, creature, product, or place), approximate age and build, facial features, skin tone/material, hair/texture, distinctive details, clothing, colors, and accessories.
- Synthesize consistent details across all attached angles (front, side, back, close-up, full-body).
- Write ONE compact, concrete English noun phrase or single flowing description (about 35 to 75 words).
- Do NOT mention camera framing, pose, facial expression of a single photo, lighting, or background setting unless the cast member itself is a place.
- Do NOT include the subject's name, introductory phrases ("This image shows", "A photo of"), quotes, bullet lists, or markdown.
- Reply with the plain description text only.`;

export function cleanCastDescription(text) {
  let out = String(text ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  out = out.replace(/^```(?:\w+)?\s*|\s*```$/g, "").trim();
  out = out.replace(/^["'“”]+|["'“”]+$/g, "").trim();
  out = out.replace(/^(?:description|subject)\s*:\s*/i, "").trim();
  out = out.replace(/\s*\n+\s*/g, " ").replace(/\s{2,}/g, " ").trim();
  return out.slice(0, 1500);
}

// Write a cast member's visual description from their reference pictures.
export async function describeCast({ person, project = null, pictures = [] }, given = settings()) {
  if (!pictures.length) throw new Error("Add at least one reference picture before describing.");
  const parts = [];
  if (project && clean(project.style)) parts.push("Project look (do not repeat camera/lighting style, focus on the subject): " + clean(project.style, 400));
  if (person && clean(person.name)) parts.push("Cast member label (do not include this name in the output): " + clean(person.name, 80));
  parts.push(picturesNote(pictures).trim());
  parts.push("Write the visual description of this cast member from these reference pictures.");
  const raw = await ask(given, CAST_DESCRIPTION_RULES, parts.filter(Boolean).join("\n\n"), pictures, { requirePictures: true });
  const text = cleanCastDescription(raw);
  if (!text) throw new Error("The model answered with an empty description. Try again, or another model.");
  return text;
}
