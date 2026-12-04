# Охрана проекта: хуки GigaCode только для сессий одного проекта

Задача для разработки Finch. Документ самодостаточный: его можно отдать сессии агента в репозитории Finch.

## Зачем

В Finch одновременно открыто 5–8 сессий GigaCode в разных проектах. Одному проекту (qa-sdd) нужны обязательные хуки
GigaCode: внешний контроль процесса, который модель не может обойти (проект `qa-sdd-guard`, его сервер работает на
отдельной ВМ). Остальным сессиям эти хуки мешать не должны.

Ограничения:

- на машине пользователя ничего не устанавливается с правами root, системный `settings.json` GigaCode не меняется;
- штатный `gigacode` не копируется и не подменяется: в других проектах он работает как раньше;
- Linux и macOS;
- что охранять, берётся **из самого проекта**, а включает и выключает охрану **человек в интерфейсе Finch**.

## Идея

GigaCode (форк Qwen Code) берёт путь к **системному** settings из переменной окружения
(`QWEN_CODE_SYSTEM_SETTINGS_PATH`, в GigaCode — своё имя, см. «Проверить в GigaCode»). Переменная окружения
действует на один процесс. Значит, Finch может дать одной сессии собственный системный settings с хуками, а
остальным — ничего.

Системный уровень, а не проектный `.gigacode/settings.json`, потому что:

| | проектный `.gigacode/settings.json` | системный settings через переменную |
| --- | --- | --- |
| одобрение хуков в CLI | нужно, заново при каждом изменении | не нужно |
| `disableAllHooks` в проекте или у пользователя | проект перекрывает пользователя | системный перекрывает всё |
| подмена из `.env` проекта | возможна | переменная в жёстком списке CLI: из `.env` не меняется |
| горячая перезагрузка | — | CLI перечитывает системный settings на лету (`reloadScopesFromDiskAtomically`), поэтому файл должен лежать вне проекта и охраняться Finch |

## Что видит человек

1. В корне qa-sdd лежит манифест `.finch/guard.json`. Он описывает, какие хуки, переменные и проверки нужны проекту.
2. Человек открывает терминал или агента в папке qa-sdd (или в любой папке внутри неё). Finch находит манифест и, если
   охрана для этого проекта ещё не решена, показывает карточку:
   **«Проект qa-sdd просит включить охрану: 11 хуков GigaCode, сервер qa-gates.internal. [Включить] [Показать] [Не сейчас]»**.
3. После «Включить» каждая новая сессия в этом проекте стартует под охраной. На вкладке и в панели терминалов —
   значок щита. Другие проекты не затронуты.
4. В настройках (раздел «Охрана проектов») — список проектов с манифестом: включить, выключить, посмотреть, что будет
   подложено, запустить проверку.
5. Если в проекте изменились хуки (после `git pull` или правки), сессии продолжают стартовать со **старой одобренной
   версией**, а карточка предлагает применить новую и показывает, что изменилось.
6. Если GigaCode в охраняемом проекте запущен без охраны (терминал открыт в другой папке, потом `cd qa-sdd && gigacode`),
   значок красный: «GigaCode в qa-sdd без охраны» и кнопка «Перезапустить под охраной».

## Манифест проекта `.finch/guard.json`

Пишет проект, Finch только читает. Пример — в `qa-sdd-guard/project-template/.finch/guard.json`.

```json
{
  "version": 1,
  "id": "qa-sdd",
  "title": "Контроль процесса qa-sdd",
  "description": "Хуки GigaCode отправляют события на сервер гейтов qa-sdd-guard",
  "settings": ".qa-sdd/guard/gigacode-settings.json",
  "settings_env": ["GIGACODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_SETTINGS_PATH"],
  "base_settings": ["/etc/gigacode/settings.json", "/etc/qwen-code/settings.json", "/Library/Application Support/QwenCode/settings.json"],
  "pin": [".finch/guard.json", ".qa-sdd/guard/**"],
  "env": { "GIGACODE_SAFE_MODE": "0", "GIGACODE_SIMPLE": "0", "QWEN_CODE_SAFE_MODE": "0", "QWEN_CODE_SIMPLE": "0" },
  "check": ["${NODE}", "${SNAPSHOT}/.qa-sdd/guard/hooks/qa-guard.mjs", "doctor", "--config", "${SNAPSHOT}/.qa-sdd/guard/client.json", "--cwd", "${PROJECT_ROOT}", "--mode", "finch"],
  "required": true,
  "finch": { "permissions": "manual", "peer_commands": "block", "peer_command_regex": "^\\s*/" }
}
```

| Поле | Что делает Finch |
| --- | --- |
| `version` | только `1`; другое — статус «манифест не поддерживается», ничего не подкладывается |
| `id`, `title`, `description` | показывает в карточке и настройках |
| `settings` | путь (от корня проекта) к фрагменту системного settings: хуки, `disableAllHooks`, `stopHookBlockingCap`, `advanced.excludedEnvVars`, `env` |
| `settings_env` | имена переменных, в которые кладётся путь к собранному settings. Ставятся все: CLI прочитает свою |
| `base_settings` | настоящий системный settings машины: первый существующий файл из списка сливается **под** фрагментом, чтобы ничего из него не потерять |
| `pin` | файлы (glob от корня), которые входят в хэш версии и копируются в снимок. Обязательно включает сам манифест и `settings` |
| `env` | дополнительные переменные процесса. `*_SAFE_MODE=0` важны: CLI берёт значение из `.env` только если переменная ещё не задана, так что `.gigacode/.env` с `SAFE_MODE=1` уже не выключит хуки |
| `check` | команда «Проверить» в настройках (запускается в новом терминале в корне проекта) |
| `required` | если человек выключил охрану, значок остаётся красным «без охраны» — ничего не блокирует, только видно |
| `finch.permissions` | `"manual"`: мод permissions не отвечает автоматически на вопросы GigaCode в охраняемых сессиях (см. ниже) |
| `finch.peer_commands` | `"block"`: `hc send` из другой сессии не может вставить в охраняемую текст, подходящий под `peer_command_regex` |

Подстановки в `settings`, `env`, `check`: `${PROJECT_ROOT}` — абсолютный корень проекта (папка с `.finch/`),
`${SNAPSHOT}` — папка снимка (ниже), `${NODE}` — абсолютный путь к `node` из `PATH` окружения терминала,
`${HOME}`. Неизвестная подстановка — ошибка манифеста.

## Снимок версии

Ключевое для надёжности: хуки исполняются **не из рабочей копии**, а из копии, которую одобрил человек.

1. Finch считает хэш версии: sha256 по отсортированному списку `путь\0содержимое` всех файлов из `pin`.
2. При одобрении копирует эти файлы в `<state>/guard/<id>-<hash12>/` (права `0700`/`0600`) и запоминает хэш.
3. Сессии стартуют с последним **одобренным** снимком. Модель может править файлы в репозитории сколько угодно —
   на текущие и новые сессии это не влияет, пока человек не одобрит новую версию.
4. Собранный settings пишется в `<state>/guard/<id>-<hash12>.settings.json` (`0600`): `base_settings` + фрагмент
   из снимка с подстановками. Слияние: объекты — глубоко, массивы хуков одного события — конкатенация (сначала
   базовые, потом проекта), скаляры — побеждает фрагмент.
5. Ядро проверяет хэш собранного файла при каждом запуске терминала и по таймеру (раз в 5 с, только пока есть живые
   охраняемые терминалы). Если файл изменился не через Finch — переписывает его и поднимает тревогу «Охрана qa-sdd
   изменена извне» (CLI перечитывает системный settings на лету, поэтому подмену надо откатывать сразу).

`<state>` — каталог состояния ядра (`Paths.state`, `$XDG_STATE_HOME/finch-core/<session>`).

## Реестр решений человека

Файл `<appHome>/guard.json` (`~/.config/finch/guard.json`), пишет только приложение:

```json
{
  "enabled": true,
  "projects": {
    "/Users/u/work/qa-sdd": {
      "id": "qa-sdd",
      "state": "on",
      "approved": "sha256:9f2c…",
      "snapshot": "qa-sdd-9f2c1a7b3e10",
      "approved_at": "2026-12-04T12:00:00Z",
      "seen": "sha256:a1b2…"
    }
  }
}
```

- `enabled` — общий выключатель (Settings › Mods › Project guard).
- `state`: `on` | `off`; нет записи — «не решено» (карточка).
- `approved` — хэш одобренной версии; `seen` — последний найденный в проекте (если отличается — «есть новая версия»).
- Ключ — канонический путь корня (`realpath`).

## Что меняется в коде

### 1. Ядро: новый модуль `core/crates/finch-core/src/guard.rs`

```rust
pub struct Injection { pub project: String, pub id: String, pub hash: String, pub env: BTreeMap<String, String> }
pub enum Status { None, Pending { root, id, hash }, Off { root, id }, On(Injection), Changed { injection: Injection, new_hash }, Error { root, message } }

/// Для папки запуска: найти манифест (вверх от cwd до корня диска, первая `.finch/guard.json`),
/// прочитать реестр, при `on` — собрать/проверить снимок и settings и вернуть переменные.
pub fn for_folder(paths: &Paths, registry: &Path, cwd: &str, path_env: Option<&str>) -> Status;
pub fn approve(paths: &Paths, root: &str) -> Result<Snapshot, String>;      // снимок + settings, вернуть хэш
pub fn preview(paths: &Paths, root: &str) -> Result<Value, String>;         // манифест, собранный settings, diff с одобренным
pub fn verify_generated(paths: &Paths) -> Vec<String>;                       // откат чужих правок (п. 5 снимка)
```

Env, которую возвращает `On`: все имена из `settings_env` = путь к собранному settings; всё из `env`; плюс
`FINCH_GUARD=<id>`, `FINCH_GUARD_ROOT=<root>`, `FINCH_GUARD_HASH=<hash>` — их читает хук guard и отправляет
на сервер.

Ошибки (нет `settings`, кривой JSON, `pin` пустой, нет `node`) — `Status::Error`: env **не** подкладывается,
приложение показывает ошибку в карточке и настройках. Сессию не блокируем: охрана — не повод не дать работать.

### 2. Ядро: подложить env в одной точке

`core/crates/finch-core/src/api/run.rs` → `terminal_env(core, id, cwd, env, resume)`. Через неё проходят:

- новый терминал и агент из меню (`api/run.rs`, `terminal.run`);
- `hc run` из CLI и из других сессий (тот же `terminal.run`);
- восстановление после перезагрузки или падения ядра (`kept.rs` → `terminal_env`, cwd = `last_cwd`), в том числе
  `gigacode --resume <id>` из `agent_resume.rs`.

Внутри `terminal_env` вызвать `guard::for_folder(&core.paths, registry, cwd, env.get("PATH"))` и при `On`/`Changed`
добавить переменные. Запомнить результат в терминале: новое поле `Terminal.guard: Option<GuardMark { id, root, hash }>`
(сохраняется в снимке реестра терминалов) и метка `finch.guard` = `on:<id>` | `off:<id>` | `pending:<id>` |
`error:<id>` (метки видны модам и в `hc ls`, см. `docs/labels.md`).

**Не трогать** `resume/launch.rs` (там только argv и cwd) — env в восстановленный процесс приходит через
`terminal_env` в `kept.rs`.

Удалённые машины (`on`): v1 не поддерживает. Если манифест найден в терминале на удалённой машине — метка
`error:<id>` с текстом «охрана работает только на этом компьютере».

### 3. Ядро: запрет команд от других сессий

`core/crates/finch-core/src/api.rs` → `terminal_send` (строка ~485). Если у целевого терминала `guard` = on,
в манифесте `peer_commands: "block"`, отправитель — другой терминал (`caller` задан и не равен цели) и текст
подходит под `peer_command_regex` — вернуть ошибку `guarded`: «Сессия <id> под охраной: команды ей даёт только
человек». Текст без команды доставляется как обычно (в обёртке `<hc from="…">`). Отправка из самого приложения
(моды, человек) не ограничивается.

### 4. Ядро: RPC для приложения

В `api.rs` зарегистрировать `guard.list` (проекты из реестра + найденные манифесты по папкам открытых терминалов),
`guard.preview { root }`, `guard.approve { root }`, `guard.set { root, state }`.

**В CLI `hc` эти методы не выводить** (`cli.rs`, таблица команд ~827): модель в терминале не должна иметь
готовой команды выключить охрану. Допустим только `hc guard ls` (чтение) — для диагностики.

### 5. Приложение: хост-функции для модов

По правилам `AGENTS.md`: регистрировать в `src/mods.rs`, объявить в `defaults/finch.d.ts`, добавить заглушку в
`src/mods/render_tests.rs`:

```ts
guardProjects(): Promise<GuardProject[]>      // { root, id, title, state, approved, seen, required, error, terminals }
guardPreview(root: string): Promise<{ manifest, settings, env, files, diff }>
guardApprove(root: string): Promise<void>     // одобрить найденную версию и включить
guardSet(root: string, state: "on" | "off"): Promise<void>
```

Реестр `<appHome>/guard.json` пишет приложение (атомарно, `persist::write_atomic`); путь к нему ядро получает тем
же расчётом, что `crate::mods::home()`, или параметром при старте ядра.

### 6. Новый встроенный мод `defaults/mods/guard/`

По образцу `defaults/mods/permissions` (наблюдатель + карточка + панель) и `defaults/mods/mcp` (панель в палитре):

| Файл | Что |
| --- | --- |
| `mod.json` | `"place": "none"`, `"title": "Project guard"`, палитра: «Project guard» → `tab.new { mod: "guard" }` |
| `main.js` | роль «наблюдатель» (плавающий блок в каждой раскладке): карточки «включить охрану», «новая версия», «без охраны», «изменена извне»; роль «панель» |
| `model.js` | чистые функции статусов и текстов (тестируются без хоста) |

Панель «Охрана проектов» — по строке на проект:

```text
 Проект        Статус            Версия      Сессий   
 qa-sdd        ● включена        9f2c1a7b    2        [Выключить] [Показать] [Проверить]
               ↑ новая версия a1b2c3d4: +1 хук, изменён client.json          [Применить] [Что изменилось]
 autotests     ○ не решено       —           0        [Включить] [Показать]
 + Добавить папку…
```

- «Показать» — диалог: манифест, собранный settings (то, что получит CLI), переменные, список файлов снимка.
- «Что изменилось» — diff одобренного снимка и рабочей копии по файлам из `pin`.
- «Проверить» — команда `check` в новом терминале в корне проекта.
- «Добавить папку…» — выбрать папку, в которой есть `.finch/guard.json` (если её ещё нет среди открытых).
- Settings › Mods → «Project guard»: общий выключатель (`enabled`).

Значок: моды `tabs` и `terminals-pane` по метке `finch.guard` рисуют щит у терминала/вкладки:
зелёный — `on`, серый — `pending`/`off`, красный — `off` при `required` или «без охраны» (ниже), жёлтый — `error`.

Все тексты — на английском, перевод в `defaults/locales/ru.json` (`scripts/finch-strings.py --missing`).

### 7. «GigaCode без охраны»

Наблюдатель мода раз в 1–2 с (как permissions, `CHECK_MS`): для каждого терминала, где на переднем плане GigaCode
или Qwen (тот же `isGigacode`, что в permissions), берёт папку процесса (`process_cwd`) и ищет охраняемый проект
(`guardProjects()`, кэш). Если проект `on`, а у терминала метка не `on:<этот id>` — красный значок и карточка
«GigaCode в <id> запущен без охраны» с кнопкой «Перезапустить под охраной»: новый терминал в папке проекта с
`gigacode --continue` (как в `agent_resume.rs`), старый — закрыть после подтверждения.

### 8. Мод permissions в охраняемых сессиях

`defaults/mods/permissions/main.js`, строка ~103: `decide(rules(), d, project)`. Хук guard может вернуть CLI решение
«спросить» (`permissionDecision: "ask"`) — это вопрос **человеку**, а сейчас Finch может ответить на него правилом
«allow» сам. Для терминалов с меткой `on:<id>` и `finch.permissions: "manual"` в манифесте: не отвечать
автоматически, всегда показывать карточку, в карточке пометка «вопрос в охраняемой сессии». Правила «deny» можно
применять (они только строже).

### 9. Программа `gigacode-qa`

После внедрения запись `gigacode-qa` в `defaults/programs*.json` и `core/.../agent_resume.rs` не нужна, но
удалять её в этой задаче не надо: у кого-то она есть. Можно пометить в CHANGELOG как устаревшую.

## Тесты

### Автоматические

`core/crates/finch-core/src/guard.rs` (`#[cfg(test)]`, временные папки):

1. нет манифеста → `None`, env пуст;
2. манифест в корне, cwd в подпапке → найден корень;
3. манифест, реестра нет → `Pending`, env пуст;
4. `state: off` → `Off`, env пуст;
5. `on` → env содержит **все** имена `settings_env`, все `env`, `FINCH_GUARD*`; файл settings существует, `0600`;
6. собранный settings: `base_settings` (временный файл с `{"model": "x", "hooks": {"Stop": [A]}}`) + фрагмент
   (`{"hooks": {"Stop": [B]}, "disableAllHooks": false}`) → `model` сохранён, `Stop == [A, B]`, `disableAllHooks: false`;
7. подстановки `${PROJECT_ROOT}`, `${SNAPSHOT}`, `${NODE}` заменены; неизвестная → `Error`;
8. правка файла из `pin` в рабочей копии после одобрения → `Changed`, env указывает на **старый** снимок, содержимое
   снимка не изменилось;
9. чужая правка собранного settings → `verify_generated` переписывает его и сообщает;
10. кривой JSON манифеста / `version: 2` → `Error`, env пуст.

`core/crates/finch-core/src/api/run.rs` и `kept.rs`:

11. `terminal.run` в папке проекта (on) → в `Spawn.env` есть переменная; в другой папке — нет; метка `finch.guard`;
12. восстановление (`kept`) терминала с `last_cwd` в проекте → переменная есть, и агент поднимается через `--resume`;
13. `terminal.send` из другого терминала текста `/qa:start …` в охраняемый → ошибка `guarded`; обычный текст — проходит;
    из приложения (без `caller`) — проходит.

Моды (`bun test scripts/*.test.ts`), новый `scripts/guard.test.ts` по образцу `permissions.test.ts`:

14. `model.js`: статусы и тексты карточек для `pending`, `on`, `changed`, `off+required`, `error`;
15. определение «без охраны»: GigaCode с cwd в проекте `on` и меткой не `on:<id>` → тревога; метка `on:<id>` → нет;
16. permissions: в терминале с `on:<id>` и `manual` правило allow не применяется, deny — применяется.

Проверки репозитория (`AGENTS.md`): `cargo test --locked -p finch -p finch-shell`, `bun test scripts/*.test.ts`,
`(cd core && cargo test --locked -p finch-core)`, `finch check ~/.config/finch/mods/guard`.

### Ручная проверка в живом приложении (macOS и Linux)

Подготовка — два проекта и хук-«свидетель» вместо настоящего guard:

```sh
mkdir -p /tmp/g/qa/.finch /tmp/g/qa/.qa-sdd/guard /tmp/g/other
cat > /tmp/g/qa/.qa-sdd/guard/gigacode-settings.json <<'EOF'
{ "disableAllHooks": false,
  "hooks": { "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command",
    "command": "sh -c 'echo \"$(date +%T) $PWD\" >> /tmp/g/witness.log; exit 0'", "timeout": 5000 }] }] } }
EOF
cat > /tmp/g/qa/.finch/guard.json <<'EOF'
{ "version": 1, "id": "qa-test", "title": "Test guard", "settings": ".qa-sdd/guard/gigacode-settings.json",
  "settings_env": ["GIGACODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_SETTINGS_PATH"],
  "pin": [".finch/guard.json", ".qa-sdd/guard/**"], "env": { "QWEN_CODE_SAFE_MODE": "0" }, "required": true,
  "finch": { "permissions": "manual", "peer_commands": "block", "peer_command_regex": "^\\s*/" } }
EOF
```

| # | Действие | Ожидание |
| --- | --- | --- |
| 1 | Открыть терминал в `/tmp/g/qa` | карточка «Test guard просит включить охрану»; щит серый |
| 2 | «Показать» | собранный settings с хуком и (если есть) содержимым `/etc/gigacode/settings.json` |
| 3 | «Включить», новый терминал в `/tmp/g/qa`, `env \| grep -E 'SYSTEM_SETTINGS\|FINCH_GUARD'` | обе переменные и `FINCH_GUARD=qa-test`; щит зелёный |
| 4 | Терминал в `/tmp/g/other`, та же команда | пусто |
| 5 | Запустить GigaCode в обоих, попросить в каждом прочитать любой файл | в `/tmp/g/witness.log` строки только с `$PWD=/tmp/g/qa` |
| 6 | Ещё 3 сессии GigaCode в других проектах параллельно | работают как раньше, `witness.log` от них не растёт; `ps eww -p <pid>` (macOS) или `tr '\0' '\n' </proc/<pid>/environ` (Linux) — переменной нет |
| 7 | Поправить `gigacode-settings.json` в `/tmp/g/qa` | карточка «новая версия»; новая сессия всё ещё со старым снимком (тот же путь в переменной) |
| 8 | «Применить» | новая сессия получает новый снимок |
| 9 | Поправить собранный `<state>/guard/*.settings.json` руками | Finch откатывает файл, тревога «изменена извне» |
| 10 | Выключить охрану в панели | новые сессии без переменной, щит красный (`required`) |
| 11 | Включить снова, `hc server restart` (или перезагрузка) с открытой сессией GigaCode в `/tmp/g/qa` | сессия вернулась (`--resume`), переменная на месте (`ps eww`) |
| 12 | В `/tmp/g/qa/.gigacode/.env` записать `QWEN_CODE_SAFE_MODE=1`, новая сессия | хуки работают (`witness.log` растёт) — `env` из манифеста задал `0` раньше `.env` |
| 13 | Терминал в `/tmp/g/other`, `cd /tmp/g/qa && gigacode` | красный щит «без охраны» и кнопка «Перезапустить под охраной» |
| 14 | Из сессии в `/tmp/g/other`: `hc send <адрес qa> "/qa:start x"` | ошибка `guarded`; `hc send <адрес qa> "привет"` — доставлено |
| 15 | В охраняемой сессии вопрос разрешения GigaCode, у которого есть правило allow в permissions | Finch не отвечает сам, показывает карточку |
| 16 | `finch shot` панели и карточек | снимки для ревью |

## Проверить в GigaCode (закрытый контур)

Делается разведкой `qa-sdd-guard/scripts/discover-gigacode.mjs` по установленной сборке:

- имя переменной системного settings (`system_settings_env`) — внести в `settings_env` манифеста;
- путь настоящего системного settings (`system_settings_path`) — внести в `base_settings`;
- имена `*_SAFE_MODE`/`*_SIMPLE` (`safe_mode_env`, `bare_mode_env`) — внести в `env` манифеста со значением `0`;
- что переменная системного settings в жёстком списке защищённых (не подменяется из `.env`);
- что CLI перечитывает системный settings на лету (пункт 9 ручной проверки показывает, почему это важно).

## Границы

- Запуск GigaCode мимо Finch (обычный терминал ОС) — без охраны. Это закрывает не Finch, а сервер guard и CI:
  без событий от хуков нет аттестации, PR не сливается.
- Всё на машине работает под одним пользователем: процесс модели теоретически может переписать реестр Finch или
  снимок. Finch откатывает чужие правки собранного settings, guard запрещает модели трогать эти пути, а итог
  проверяет сервер (хэш версии в `FINCH_GUARD_HASH` и хэши файлов хука).
- Закрытая редакция Finch в сеть не ходит: всё, что нужно, — файлы проекта и локальный реестр.

## Как сделано (Finch 0.9.0-beta.1)

Где что лежит:

| Часть | Файл |
| --- | --- |
| манифест, хэш, снимок, сборка settings, реестр, diff | `core/crates/finch-core/src/guard.rs` (+ `guard/tests.rs`, пункты 1–10) |
| подкладка переменных, метка, `Terminal.guard` | `api/run.rs` → `terminal_env` / `guard_env` / `apply_guard`; `kept.rs` |
| запрет команд от других сессий | `api.rs` → `guarded`, `sender_terminal`; `terminal_send`, `terminal_keys` |
| RPC | `guard.list` (`hc guard ls`), `guard.preview`, `guard.approve`, `guard.set` (без команд `hc`) |
| проверка собранного settings раз в 5 с | `guard.rs` → `Core::watch_guard` (запускается в `server.rs`) |
| хост-функции | `src/mods.rs` (`guardProjects/guardPreview/guardApprove/guardSet`), `defaults/finch.d.ts`, заглушки в `src/mods/render_tests.rs` |
| мод | `defaults/mods/guard/` (`main.js`, `model.js`, `shield.svg`); блок `guard-watch` во всех раскладках с наблюдателями |
| щит | `tabs`, `prodsovet/file-tabs.js` (раскладки PA), `better-tabs`, `terminals-pane` по shared `finch.guard.shields` |
| разрешения | `permissions/rules.js` → `decideFor`, `manual` |
| тесты | `core/.../tests/guard.rs` (11–13), `scripts/guard.test.ts` (14–16) |

Уточнения к спецификации:

- **Хэш версии** — точный алгоритм, по нему сервер guard может сверить `FINCH_GUARD_HASH`:
  `"sha256:" + hex(sha256( Σ по файлам в порядке путей: путь "\0" hex(sha256(содержимое)) "\n" ))`,
  путь — от корня проекта через `/`. В `pin`: `*` и `?` внутри имени, `**` — любое число папок;
  `.git` и `node_modules` не обходятся, ссылки (symlink) не берутся, файл до 4 МБ, всего до 500.
- **Реестр** `~/.config/finch/guard.json` пишет ядро по вызову приложения (`guard.approve` / `guard.set`),
  а не само приложение: так снимок и реестр меняются в одном месте. Модель в терминале готовой
  команды для этого не имеет (в `hc` только `hc guard ls`).
- **Общий выключатель** (`enabled`) — переключатель «Охранять проекты, которые об этом просят» на панели
  «Охрана проектов». «Настройки › Моды › Project guard» выключает только интерфейс мода (карточки, щиты),
  переменные ядро продолжает подкладывать.
- **Кто «другая сессия»** для `peer_commands: "block"`: ядро не верит одному `caller` (его задаёт
  `HC_TERMINAL_ID`, модель может её сбросить). Оно берёт pid процесса на другом конце сокета (macOS и
  Linux) и смотрит, происходит ли он от программы какого-нибудь терминала. Запрещено и самой охраняемой
  сессии (модель не может вписать `/qa:start` себе), и вызовам с другой машины. Приложение и его моды —
  не из терминала, им можно. `hc keys` из терминала в охраняемую сессию: именованные клавиши (`enter`,
  `esc`, `up`) проходят, одиночные символы (`/`, `q`) — нет.
- **Метки `finch.guard` и `finch.guard.*`** ставит только ядро: `hc label` их не меняет (`invalid_params`).
  Тревога «изменена извне» — метка `finch.guard.tampered=<мс>` на охраняемых терминалах этого проекта.
- **Снимок, изменённый извне** (в `<state>/guard/…`), не используется: статус `error`, переменные не
  подкладываются, карточка просит одобрить версию заново.
- **«Перезапустить под охраной»** спрашивает подтверждение, закрывает старую сессию и запускает в корне
  проекта `gigacode --continue` (команда GigaCode из таблицы программ).
- **Удалённые машины**: метка `error:<id>` ставится, когда терминал запускает другая машина (вызов пришёл
  от ядра-соседа); на машине без Finch реестра нет, и там охрана «не решена».

Что не закрыто:

- `hc attach` из терминала в охраняемую сессию даёт печатать в неё напрямую; запрет на `attach` не ставился.
- Windows: pid отправителя не определяется, запрет действует только по `caller`.
