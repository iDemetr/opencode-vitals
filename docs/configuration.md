# Конфигурация

## Где лежит

| уровень | файл | что задаёт |
|---|---|---|
| встроенный | `config.js:DEFAULTS` | значения по умолчанию |
| глобальный | `~/.config/opencode/vitals.json` | все проекты |
| проектный | `<project>/.agents/vitals.json` | один проект |
| точечный | `options` плагина в `opencode.jsonc` | разовое перекрытие |

Слияние: defaults → global → project → options. Объекты сливаются **по ключам**, не
целиком: можно перекрыть один параметр, не копируя файл.

Поиск проектного файла (первый найденный):
1. `<worktree>/.agents/vitals.json`
2. `<worktree>/.opencode/vitals.json` (legacy)
3. `<project root>/.agents/vitals.json`
4. `<project root>/.opencode/vitals.json` (legacy)
5. `<canonical>/.agents/vitals.json`

Ключ `_docs` при слиянии игнорируется.

**Правка файла подхватывается на следующем запросе** — плагин сравнивает mtime источников
на каждом запросе и перечитывает конфиг при изменении (см. `decisions.md` D17). Перезапускать
opencode или править файлы плагина не нужно.

## Автоинициализация

Если в проекте нет ни одного файла vitals — плагин создаёт
`<project root>/.agents/vitals.json`:
- значения: только ключ `_docs`, никаких живых настроек — **ничего не перекрывает**
  вышестоящий конфиг; всё, что не задано, наследуется из глобального файла и дефолтов
  плагина;
- ключ `_docs` = описание каждого параметра (тип, дефолт, смысл) — это и есть «шапка с
  документацией»;
- существующий файл **не перезаписывается**.

Создание пропускается, если каталог не похож на проект (нет `.git`, `.opencode`, `.agents`,
`package.json`, `pyproject.toml`, …) либо это корень диска / каталог конфигурации opencode.

## Параметры

### `enabled`
`boolean`, по умолчанию `true`. Выключает плагин целиком.

### `bands`
```jsonc
{ "yellow": 50, "red": 70, "critical": 85 }
```
Проценты **от полного окна модели** (`cap = limit.context`), не от порога компакта.
Полосы: GREEN < yellow ≤ YELLOW < red ≤ RED < critical ≤ CRITICAL.

### `quantize`
```jsonc
{ "percent": 10, "minutes": 10 }
```
- `percent` — шаг процента в телеметрии.
- `minutes` — шаг бакета времени (часы, длительность хода, отсчёт дедлайна).

Меньше шаг → чаще обновления → больше маленьких объявлений в транскрипте.

### `limits`
```jsonc
{ "reservedTokens": null, "softOverride": null }
```
- `reservedTokens` — резерв под ответ модели. По умолчанию `min(10000, model.limit.output)`.
- `softOverride` — жёстко задать порог компакта в токенах.

Формула (как в opencode):
```
reserved = limits.reservedTokens ?? min(10000, model.limit.output)
soft     = limits.softOverride ?? (model.limit.input ?? model.limit.context) - reserved
cap      = model.limit.context
```

### `time`
```jsonc
{ "now": true, "elapsed": true, "turnsLeft": true }
```
- `now` — показывать текущее время.
- `elapsed` — длительность текущего хода (от последнего сообщения пользователя).
- `turnsLeft` — оценка шагов до компакта.

### `ambient`
```jsonc
{ "enabled": true, "mode": "instructions", "key": "vitals" }
```
- `enabled` — включить телеметрию.
- `mode` — `instructions` (entry + объявление в хвост, кеш-безопасно, по умолчанию) или
  `system` (system-part в каждом запросе: без объявлений, но сбрасывает кеш — см.
  `decisions.md` D03).
- `key` — ключ entry; он же имя `<context key="...">`.

### `tool`
```jsonc
{ "enabled": true, "name": "vitals" }
```
Имя инструмента и его включение.

### `checkpoint`
```jsonc
{ "path": ".agents/vitals-checkpoint.md", "ask": true }
```
- `path` — относительный путь от каталога проекта или абсолютный.
- `ask` — спрашивать разрешение (`permission.assert`, action `edit`) перед записью.

### `history`
```jsonc
{ "window": 8 }
```
Сколько последних шагов учитывать в оценке прироста (для `turnsLeft`).

### `policy`
```jsonc
{ "enabled": true, "text": null, "append": "" }
```
- `enabled` — добавлять политику в системную инструкцию.
- `text` — `null` → собрать из `protocol.*`; задай строку, чтобы перекрыть целиком.
- `append` — дописать свои строки (например, правила проекта).

### `enforce`
```jsonc
{ "deadline": "warn", "budget": "warn" }
```
Что делает плагин при достижении лимита:
- `warn` — только факт в телеметрии;
- `directive` — императив в следующий запрос («срок вышел — не начинай нового, запиши
  чекпоинт, отчитайся»);
- `stop` — дополнительно `session.interrupt()`.

Авто-компакта в лестнице нет и быть не может (R17).

### `protocol`
```jsonc
{
  "yellow": "…",
  "red": "…",
  "critical": "…"
}
```
Тексты советов агента. Собираются в политику (system-part). Пустая строка — не добавлять.

## Примеры

### Тихий проект (только факты, без правил)
```jsonc
// <project>/.agents/vitals.json
{ "policy": { "enabled": false }, "quantize": { "minutes": 30 } }
```

### Жёсткий проект (агент обязан выгружаться заранее)
```jsonc
// <project>/.agents/vitals.json
{
  "bands": { "yellow": 30, "red": 45, "critical": 60 },
  "protocol": {
    "yellow": "Перед каждым новым файлом спроси себя, нужен ли он. Не перечитывай одно и то же.",
    "red": "Сейчас выключи инструменты и выгрузи состояние: вызови vitals с checkpoint=true, допиши в чекпоинт всё, что понял, и предложи пользователю /compact.",
    "critical": "Остановись. Допиши чекпоинт и доложи пользователю, что не успел."
  }
}
```

### Свой текст политики
```jsonc
// <project>/.agents/vitals.json
{
  "policy": {
    "append": "В этом проекте чекпоинт всегда в docs/ctx.md — пиши туда, а не в стандартный файл."
  }
}
```

### Глобальные значения на все проекты
```jsonc
// ~/.config/opencode/vitals.json
{
  "bands": { "yellow": 45, "red": 65, "critical": 80 },
  "enforce": { "deadline": "directive" }
}
```
