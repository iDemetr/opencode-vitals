# Эксплуатация

## Проверки

### 1. Плагин загрузился

```powershell
rg -a 'loading plugin.*vitals' "$env:USERPROFILE\.local\share\opencode\log\opencode.log" | Select-Object -Last 3
rg -a -c '\[vitals\]' "$env:USERPROFILE\.local\share\opencode\log\opencode.log"   # 0 = ошибок нет
```

### 2. Телеметрия доходит до агента

- Блок `<context key="vitals">` виден в запросе (в TUI — «Instructions updated: api/vitals»
  при первом обновлении).
- Политика видна в системном промпте агента: «## vitals — self-state protocol».
- Проверка изнутри: попросить агента процитировать блок и назвать текущую полосу.

### 3. Сверить цифры

Инструмент `vitals` (с `detail: true`) против TUI («N tokens (P% used)»):
- `used` = `input+output+reasoning+cache.read+cache.write` последнего шага;
- `cap` = `model.limit.context` активной модели;
- `Fill` = `used / cap`.

### 4. Проектный конфиг применяется

В `<project>/.agents/vitals.json` поставить, например, `"bands": {"red": 1}` → в телеметрии
должна появиться полоса RED и строка протокола. Вернуть как было.

Подхват **без перезагрузки плагина**: правка файла → следующий запрос уже с новым
конфигом (плагин сравнивает mtime источников на каждом запросе). В логе:
`[vitals] config reloaded: <файл>`. Если полоса не сменилась — правка не в том файле
(смотри `cfg._sources` в отчёте) или файл не перезаписан.

### 5. Кеш не ломается

```sql
-- доля cache.read в последних запросах
select seq, json_extract(data,'$.tokens.cache.read') as cache_read,
       json_extract(data,'$.tokens.input') as input
from session_message
where session_id = '<sid>' and type='assistant'
order by seq desc limit 10;
```
Норма — 99%+ cache.read. Просадка до ~1% = сменился каталог инструментов (правка
описания инструмента) или истёк TTL провайдера.

### 6. Шум объявлений

```sql
select time_created, json_extract(data,'$.description') as descr, length(json_extract(data,'$.text')) as len
from session_message
where session_id = '<sid>' and type='system'
order by time_created desc limit 20;
```
Норма: ~1 запись на 10 минут, ~215 байт. Если записи идут каждую минуту — в сигнатуре
снова появилась per-turn величина.

## Мок-тест (без сервера)

`C:\Temp\opencode\vitals-mock-test.mjs` — гоняет плагин с фейковым `ctx`:
регистрация, инъекция политики, вырезание директив, старт дедлайна по ходу, «команда не
будит агента», форвард промта, ужимание полос бюджетом, персистентность лимитов,
восстановление после «перезагрузки».

```powershell
node C:\Temp\opencode\vitals-mock-test.mjs
```

## Отладка

- Лог плагина: `[vitals] …` в `~/.local/share/opencode/log/opencode.log`.
- Состояние сессии — в БД: `instruction_entry` (`key='vitals'`), `session_message`
  (`type='system'` — объявления, `type='synthetic'` — ответы команд).
- Лимиты (дедлайн/бюджет) — в `ctx.storage` плагина, ключ `limits:<sessionID>`.

## Известные ограничения

| ограничение | следствие |
|---|---|
| Плагин перезагружается при обновлении каталога моделей (~10 мин) | состояние пересобирается из API; лимиты восстанавливаются из storage |
| Тост показать нельзя (серверный плагин) | ответ команды виден только в транскрипте |
| Правка описания инструмента = сброс кеша префикса | не редактировать описание в рантайме |
| `enforce.deadline = "stop"` прерывает сессию | поднимать уровень осознанно |
| `ambient.mode = "system"` сбрасывает кеш | держать `instructions` |

## Чек-лист релиза

- [ ] `node C:\Temp\opencode\vitals-mock-test.mjs` — все проверки зелёные
- [ ] `npm pack --dry-run` — в пакете только нужные файлы (`files` в `package.json`)
- [ ] версия в `package.json` = раздел в `CHANGELOG.md`
- [ ] `docs/requirements.md` — статусы актуальны
- [ ] README: версия/ссылки/команда установки
- [ ] ручной прогон: телеметрия, политика в системном промпте, команда, чекпоинт

## Публикация

```powershell
git tag v0.2.0
git push --tags
npm publish --access public
```

`repository.url` в `package.json` указывает на `github.com/iDemetr/opencode-vitals` —
поправить, если имя другое.
