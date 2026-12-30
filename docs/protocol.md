# Протокол: что видит агент

Три поверхности. Все тексты — английские (кроме `policy.text`, который можно заменить).

## 1. Телеметрия — `<context key="vitals">`

Появляется в инструкциях сессии; при изменении — объявление в конце транскрипта
(«The context under "vitals" changed and supersedes the previous value»).

```
Context: 253.4k / 1.0M cap — ~20% — GREEN (compaction at 980.0k)
Estimated steps left until compaction: ~202
turn 2m | now 15:38
deadline: ~10m left (limit 20m)
Context budget: 50% of cap
```

Поля:

| поле | смысл |
|---|---|
| `Context: X / Y cap` | занято (X) от полного окна модели (Y) |
| `~N%` | процент, **округлён вниз** до шага `quantize.percent` |
| `BAND` | GREEN / YELLOW / RED / CRITICAL |
| `compaction at Z` | порог компакта (soft) |
| `Estimated steps left until compaction` | оценка по среднему приросту за последние N шагов |
| `turn Nm` | сколько длится текущий ход (от последнего сообщения пользователя) |
| `now HH:MM` | локальное время |
| `deadline: ~Nm left (limit Lm)` | остаток; `EXPIRED` — срок вышел; `pending` — стартует с ходом |
| `Context budget: N%` | заданный бюджет контекста |

Строка `Protocol (BAND): …` добавляется только если `policy.enabled = false` — иначе
правила живут в политике.

## 2. Политика — system-part

Добавляется в **системную инструкцию** каждого запроса. Текст константный.

```
## vitals — self-state protocol

Every request carries a `<context key="vitals">` block with your own state. It is measured, not estimated:
`Context: N% of M cap` is how full your context window is; `compaction at X` is where your transcript gets summarized and detail is lost; `turn Nm` is how long this turn has been running; `deadline` is a limit the user set for this turn.

Read the block and act on the band. Do not ignore it and do not re-derive it yourself — the numbers are authoritative.

- YELLOW: <protocol.yellow>
- RED: <protocol.red>
- CRITICAL: <protocol.critical>
- DEADLINE EXPIRED: stop starting new work, write your current state into the checkpoint file, then report what is done and what is left.

While the band is GREEN, ignore this section and work normally.
```

Переопределяется целиком через `policy.text`, дополняется через `policy.append`.

## 3. Инструмент `vitals`

```jsonc
{
  "name": "vitals",
  "input": {
    "type": "object",
    "properties": {
      "detail":     { "type": "boolean" },  // точные числа, лимиты, прирост
      "checkpoint": { "type": "boolean" }   // записать чекпоинт
    },
    "additionalProperties": false
  }
}
```

Отчёт (`detail: true`):

```
Model: opencode/minimax-m3.1-flash-free
Context: 356.7k used of 1.0M cap (compaction at 980.0k)
Fill: 35.7% of the context cap — band GREEN
Tokens: cap=1000000, soft=980000, reserved=20000, input=1000000, output=512000
Steps: 182 in the current context; avg growth 1.6k/step; ~397 steps until compaction
Time: now 16:20; this turn 7m; session 20d 0h
Deadline: ~5m left (limit 20m)
Context budget: 50% of cap
Protocol (GREEN): ...
```

`checkpoint: true`:
- запрашивает разрешение (`permission.assert`, action `edit`, `save: ["*"]`), если
  `checkpoint.ask` не выключен;
- пишет файл по `checkpoint.path` с шаблоном: Goal / Done / In progress / Decisions /
  Files touched / Next steps;
- возвращает путь и просьбу дописать в него состояние.

## 4. Команда `/vitals`

```
/vitals                    → отчёт о состоянии
/vitals limit 20m          → дедлайн на следующий ход
/vitals budget 50%         → бюджет контекста
/vitals off                → снять оба лимита
/vitals limit 20m <промт>  → лимит + задача (промт уходит агенту)
```

Ответ команды виден в транскрипте, но **не запускает ход агента** (`resume: false`).

## 5. Инлайн-директивы

В промте пользователя:

```
сделай рефакторинг [timelimit:20m] и не трогай [contextmax:50%] контекста
```

Плагин применяет их и **вырезает из текста промта** — агент их не видит. Вместо этого он
получает в телеметрии `deadline: ~20m left` и `Context budget: 50% of cap`.

Поддерживаемые единицы времени: `m`/`min`, `s`/`sec`, `h`/`hr`.

## 6. Эскалация

| уровень | что видит агент |
|---|---|
| `warn` | только факт в телеметрии (`deadline: EXPIRED`) + правило в политике |
| `directive` | + отдельная императивная строка в системной инструкции следующего запроса |
| `stop` | + прерывание сессии (`session.interrupt`) — продолжить нельзя |

Текст директивы:

```
DEADLINE EXPIRED. The time limit for this turn is over: do not start new work,
write your state into the checkpoint file, and report what is done and what is left.
```

Компакт не делается никогда — решение остаётся за пользователем.
