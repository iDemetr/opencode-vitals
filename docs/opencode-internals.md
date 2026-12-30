# Внутренности OpenCode v2 (что выяснено на 2.2.5)

Заметки для сопровождения. Не документация opencode — результат разбора бинаря
`opencode-cli.exe` и замеров.

## Plugin API (V2)

- Плагин = директория с `index.js`; экспорт `default` = `{ id, setup(ctx) }`. `Plugin.define` —
  identity. V1-плагины в V2 **не работают**.
- Локальный плагин подхватывается из `~/.config/opencode/plugins/**` и
  `<project>/.opencode/plugins/**`; в `opencode.jsonc` указывается **директория** (файл
  пропускается с предупреждением).
- Экземпляр плагина = **одна локация** (`ctx.location`: `directory`, `project.directory`,
  `project.canonical`). Инструменты и хуки привязаны к локации; **лента событий — нет**.

### Хуки, которые используются

| хук | когда | что можно менять |
|---|---|---|
| `ctx.session.hook("context", cb)` | каждый запрос агента (не compaction/title) | `event.system` (массив частей), `event.tools`, `event.options` |
| `ctx.session.hook("prompt", cb)` | только пользовательские промты | `event.prompt.text`, `event.delivery` |
| `ctx.event.subscribe({types, signal})` | поток событий сервера | — |
| `ctx.tool.transform(cb)` | регистрация инструментов | `editor.add({name, description, input, options, execute})` |
| `ctx.command.transform(cb)` | регистрация команд | `editor.add({name, description, execute})` |

`event.system` — массив частей; `push({type:"text", text})` добавляет **новую** часть в
конец. Список источников инструкций (`metadata.experimental.instructions`) — копия, её
`text` не обновляется при правке.

### Прочие API

- `ctx.session.get({sessionID})` → `SessionInfo` (`location.directory`, `model`, `time`).
- `ctx.session.context({sessionID})` → массив сообщений **текущего окна** (не всей
  истории). У assistant-сообщений есть `tokens` = `{input, output, reasoning, cache:{read,write}}`.
- `ctx.session.instructions.entry.put/list/remove` — ключевые записи инструкций.
- `ctx.session.synthetic({sessionID, text, resume})` — `resume: false` = сообщение без
  запуска хода агента.
- `ctx.session.prompt({sessionID, text})` — поставить промт в сессию.
- `ctx.session.interrupt({sessionID, resume})` — прервать выполнение.
- `ctx.session.compact({sessionID})` — **в этом плагине не используется** (R17).
- `ctx.permission.assert({sessionID, agent, source, action, resources, save, metadata})` —
  `action: "edit"` (как у встроенных `edit`/`write`), `save: ["*"]` — чтобы работало
  «разрешить всегда».
- `ctx.storage.get/set/remove` — постоянное хранилище плагина (переживает перезагрузку).
- `ctx.model.list({})` → `{ data: ModelInfo[] }`, у модели есть `limit:{context,input?,output}`.
- `ctx.toast` есть **только у GUI-плагинов**; `tui.toast.show` — событие, на которое
  можно лишь подписаться. Серверный плагин тост показать не может.

## Механизм инструкций

- Каждая запись (`instruction_entry`) рендерится как `<context key="KEY">…</context>`.
- Изменение записи → событие `session.instructions.updated` → opencode **объявляет** это
  сообщением в конце транскрипта:
  `Instructions updated: <ключи>` (в TUI) либо
  `The context under "KEY" changed and supersedes the previous value:`.
- В системном промпте остаются **исходные** значения источника (снимок эпохи), поэтому
  префикс промпта стабилен → prompt cache цел.
- `instruction_state` хранит `epoch_start`, `through_seq`, `initial_values`,
  `current_values` (хеши).

## Prompt cache (замеры, сессия ~400k контекста)

| ситуация | cache.read | хит |
|---|---|---|
| обычный шаг | ~380k | **99%** |
| сразу после объявления телеметрии | ~392k | **99.4%** |
| первый запрос после паузы 10 мин | ~2.8k | 0.7% (истёк TTL провайдера) |
| после смены каталога инструментов | ~2.8k | **0.7%** → весь контекст пересчитывается |

Вывод: объявления телеметрии кеш не ломают; ломает **изменение набора инструментов** —
это стоит ~390k токенов за запрос.

## Code Mode: паста каталога

- Если отрендеренный набор инструментов изменился, opencode пересылает модели весь
  каталог (6–9 КБ) отдельным системным сообщением: «The Code Mode tool catalog has
  changed…».
- Триггер — **изменение содержимого** списка инструментов (добавление/удаление/изменение
  описания). Обычная перезагрузка плагина с тем же содержимым каталог **не** меняет →
  пасты нет (проверено: перезагрузка в 13:40:14 → следующий запрос с хитом 99.4%).
- Косвенная цена: смена каталога = сброс префиксного кеша.
- Формально это поведение opencode, а не плагина: `vitals` добавляет один инструмент и
  не меняет его текст в рантайме.

## Схема БД (`~/.local/share/opencode/opencode.db`)

| таблица | что |
|---|---|
| `session_v2` | сессии (`id`, `directory`, `project_id`, `parent_id`, `title`, `time_*`) |
| `session_message` | сообщения (`type`: user/assistant/synthetic/system/…, `seq`, `data` JSON) |
| `instruction_entry` | записи инструкций (`session_id`, `key`, `value`, `removed`) |
| `instruction_state` | эпоха и хеши источников |
| `session_inbox` | очередь ввода |

Токены лежат в `session_message.data.tokens` (assistant). `session_part` для v2-сообщений
пустая — контент внутри `data`.

## Лестница AGENTS.md

Из бинаря (`ConfigInstructionPlugin`):
1. `~/.config/opencode/AGENTS.md` — если включены глобальные инструкции;
2. `AGENTS.md` по цепочке каталогов **вверх** от текущего: до корня проекта, а если
   проект внутри дома — до домашнего каталога.

Отсюда: политику можно держать и в `~/.config/opencode/AGENTS.md` — но плагин всё равно
добавляет свою в системную инструкцию (R14), дублировать не нужно.

## Прочее

- `compaction.auto: false` в конфиге → авто-компакта нет; при переполнении — ошибка
  провайдера. Плагин компакт не делает (R17).
- Плагин перезагружается при обновлении каталога моделей (`model.updated` / `models-dev.refreshed`)
  — примерно раз в 10 минут, а также при изменении файлов в каталоге плагина.
- `provider.updated` + `model.updated` идут пачками на каждое обновление каталога.
