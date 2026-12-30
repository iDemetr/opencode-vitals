// Config resolution for the vitals plugin.
// Requirements: R06 (config outside opencode.jsonc), R10 (per-project file,
// auto-initialised, documented), R09 (quantisation defaults).
// Order (later wins): defaults -> global file -> project file -> ctx.options
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

export const DEFAULTS = {
  enabled: true,
  // Bands are percentages of the model's whole context window (limit.context).
  bands: { yellow: 70, red: 90, critical: 95 },
  quantize: { percent: 10, minutes: 10 },
  limits: { reservedTokens: null, softOverride: null },
  // elapsed = duration of the current agent turn (since the user's last message)
  time: { now: true, elapsed: true, turnsLeft: true },
  ambient: { enabled: true, mode: "instructions", key: "vitals" },
  tool: { enabled: true, name: "vitals" },
  checkpoint: { path: ".agents/vitals-checkpoint.md", ask: true },
  history: { window: 8 },
  // Static policy injected into the system prompt of every agent request.
  // text: null -> built from the `protocol` texts below; append -> extra lines.
  policy: { enabled: true, text: null, append: "" },
  // What the plugin does when a limit is hit: "warn" (telemetry only),
  // "directive" (imperative pushed into the request), "stop" (session interrupt).
  enforce: { deadline: "warn", budget: "warn" },
  protocol: {
    yellow:
      "Stop re-reading files you already read. Prefer targeted grep over full reads. Write key findings to a scratch file.",
    red:
      "Offload state now: call vitals with checkpoint=true, then write your current understanding into the checkpoint file. Propose /compact to the user. Do not start new large refactors.",
    critical:
      "Stop exploration. Only dump state to the checkpoint file and report to the user that the context window is nearly full.",
  },
}

export const PROJECT_DIR = ".agents"
export const LEGACY_PROJECT_DIR = ".opencode"
export const CONFIG_FILE = "vitals.json"

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

export function deepMerge(base, extra) {
  if (!isPlainObject(extra)) return base
  const out = Array.isArray(base) ? base.slice() : { ...base }
  for (const [k, v] of Object.entries(extra)) {
    if (k === "_docs") continue
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v)
    else if (v !== undefined) out[k] = v
  }
  return out
}

function readJson(file) {
  try {
    if (!file || !existsSync(file)) return undefined
    // Windows editors/PowerShell often write a UTF-8 BOM; JSON.parse rejects it.
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
  } catch {
    return undefined
  }
}

function home() {
  return process.env.USERPROFILE || process.env.HOME || ""
}

export function globalConfigPath() {
  return path.join(home(), ".config", "opencode", CONFIG_FILE)
}

/**
 * Ordered list of candidate project config files.
 * The worktree wins over the project root; `.agents/vitals.json` wins over the
 * legacy `.opencode/vitals.json`.
 */
export function projectCandidates(dirs) {
  const out = []
  for (const d of dirs) {
    if (!d) continue
    out.push(path.join(d, PROJECT_DIR, CONFIG_FILE))
    out.push(path.join(d, LEGACY_PROJECT_DIR, CONFIG_FILE))
  }
  return out
}

export function findProjectConfig(dirs) {
  for (const file of projectCandidates(dirs)) {
    if (existsSync(file)) return file
  }
  return undefined
}

/**
 * Creates <project>/.agents/vitals.json with the documented defaults when the
 * project has no vitals config yet. Never overwrites an existing file.
 */
export function ensureProjectConfig(projectDir) {
  if (!projectDir) return undefined
  const file = path.join(projectDir, PROJECT_DIR, CONFIG_FILE)
  try {
    if (existsSync(file)) return file
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(template(), null, 2) + "\n", "utf8")
    return file
  } catch {
    return undefined
  }
}

/**
 * The contents written into a freshly created project config. Only the
 * documented skeleton is written — no live keys — so an auto-created file
 * shadows nothing; any key you leave out inherits global + plugin defaults.
 * `_docs` carries type, default and meaning for every parameter.
 */
export function template() {
  return {
    _docs: DOCS,
  }
}

const DOCS = {
  about:
    "vitals — плагин для OpenCode v2. Даёт агенту ощущение заполненности контекстного окна и чувство времени. Всё, что записано ниже в _docs, — документация; сами значения лежат в корне этого файла.",
  merge:
    "defaults -> ~/.config/opencode/vitals.json (глобальный) -> <project>/.agents/vitals.json (этот файл) -> options плагина в opencode.jsonc. Позже перекрывает раньше, объекты сливаются по ключам.",
  measures:
    "Занятость окна = input + output + reasoning + cache.read + cache.write последнего завершённого шага ассистента. cap = model.limit.context (полное окно модели), soft = порог компакта = (limit.input ?? limit.context) - min(20000, limit.output). Полосы считаются от cap.",
  cadence:
    "Ambient-блок переписывается только когда меняется квантованная сигнатура: полоса, процент (quantize.percent) или бакет времени (quantize.minutes). Точные числа — через инструмент vitals.",
  keys: {
    enabled: { type: "boolean", default: true, desc: "Выключить плагин целиком." },
    bands: {
      type: "{ yellow, red, critical }",
      default: DEFAULTS.bands,
      desc: "Пороги полос в процентах от полного окна модели (cap). Ниже yellow — GREEN, дальше YELLOW/RED/CRITICAL.",
    },
    quantize: {
      type: "{ percent, minutes }",
      default: DEFAULTS.quantize,
      desc: "Шаг квантования для ambient-блока: percent — шаг процента, minutes — шаг времени. Меньше шаг — чаще обновления и больше расход токенов.",
    },
    limits: {
      type: "{ reservedTokens, softOverride }",
      default: DEFAULTS.limits,
      desc: "reservedTokens — переопределить резерв под ответ модели (по умолчанию min(20000, output)). softOverride — жёстко задать порог компакта в токенах.",
    },
    time: {
      type: "{ now, elapsed, turnsLeft }",
      default: DEFAULTS.time,
      desc: "now — показывать текущее время; elapsed — длительность текущего хода агента (от последнего сообщения пользователя); turnsLeft — оценка оставшихся ходов до компакта.",
    },
    ambient: {
      type: "{ enabled, mode, key }",
      default: DEFAULTS.ambient,
      desc: "enabled — включить ambient-канал; mode — 'instructions' (запись инструкции сессии, кеш-френдли) или 'system' (system-part на каждый запрос); key — ключ записи, он же <context key=\"...\">.",
    },
    tool: {
      type: "{ enabled, name }",
      default: DEFAULTS.tool,
      desc: "enabled — включить инструмент; name — имя инструмента (vitals). Инструмент отдаёт точные числа и умеет писать чекпоинт.",
    },
    checkpoint: {
      type: "{ path, ask }",
      default: DEFAULTS.checkpoint,
      desc: "path — куда писать чекпоинт; относительный путь от каталога проекта, можно абсолютный. ask — спрашивать разрешение перед записью.",
    },
    history: {
      type: "{ window }",
      default: DEFAULTS.history,
      desc: "Сколько последних шагов учитывать в оценке роста контекста (для turnsLeft).",
    },
    policy: {
      type: "{ enabled, text, append }",
      default: DEFAULTS.policy,
      desc: "Статичная политика, которую плагин добавляет в СИСТЕМНУЮ инструкцию каждого запроса. text: null — собрать из protocol; задай строку, чтобы перекрыть целиком. append — дописать свои строки. enabled: false — не добавлять (тогда подсказки по полосам останутся в самом блоке vitals).",
    },
    enforce: {
      type: "{ deadline, budget }",
      default: DEFAULTS.enforce,
      desc: "Что делает плагин при достижении лимита. warn — только телеметрия. directive — добавить императив в запрос. stop — прервать сессию (interrupt). Авто-компакта нет никогда: решение о /compact всегда за пользователем.",
    },
    protocol: {
      type: "{ yellow, red, critical }",
      default: DEFAULTS.protocol,
      desc: "Текст-совет агенту, который добавляется в блок в соответствующей полосе. Пустая строка — не добавлять.",
    },
  },
}

/**
 * Cheap fingerprint of the config sources (mtimes). Used to notice that a
 * project config was edited: the plugin is only reloaded when its own files
 * change, so the config has to be re-read on its own.
 */
export function configStamp(dirs) {
  const files = [globalConfigPath(), ...projectCandidates(dirs)]
  return files
    .map((f) => {
      try {
        return `${f}:${statSync(f).mtimeMs}`
      } catch {
        return `${f}:0`
      }
    })
    .join("|")
}

export function resolveConfig(dirs, options) {
  const globalFile = globalConfigPath()
  const projectFile = findProjectConfig(Array.isArray(dirs) ? dirs : [dirs])
  let cfg = deepMerge(DEFAULTS, readJson(globalFile))
  cfg = deepMerge(cfg, readJson(projectFile))
  cfg = deepMerge(cfg, options)
  cfg._sources = { globalFile, projectFile }
  return cfg
}
