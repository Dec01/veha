---
name: veha
description: >-
  Работать с сервером Вехи через её API: проверять актуальность стенда, источники, карту и покрытие,
  разбирать прогоны/тесты/вложения, смотреть контейнеры/логи/MR, а также запускать или
  останавливать разрешённые проверки. Использовать при вопросах о состоянии Veha, failed/broken
  тестах, покрытии, требованиях, Live и при явной просьбе запустить/перезапустить/остановить проверку.
---

# Веха

Использовать `scripts/veha_api.py` (Python ≥3.10, только stdlib). Не читать `.env` и не выводить credentials. Не подставлять токены из чата, файлов или логов; предложенный секрет не использовать и порекомендовать отозвать.

## Настроить доступ

```bash
export VEHA_URL="http://127.0.0.1:8770"  # адрес своего сервера; в skill он не записан
# При Basic Auth:
export VEHA_USERNAME="…"
export VEHA_PASSWORD="…"
# Или при Bearer Auth:
export VEHA_TOKEN="…"
# Необязательно: CA внутреннего proxy и таймаут:
export VEHA_CA_BUNDLE="/path/to/ca.pem"
export VEHA_TIMEOUT="30"
```

TLS verification не отключать. Не передавать пароль в URL или аргументах. Не комбинировать Basic и Bearer.

## Начать с актуального состояния

```bash
python scripts/veha_api.py status
python scripts/veha_api.py sources
python scripts/veha_api.py live
```

В `status` проверить `server.readonly`, `scope`, полноту/область `state.coverage`, `state.runner` и `capabilities`. Не принимать последний прогон за актуальное состояние системы: различать накопленную карту, выбранный run и Live. При `partialRun=true` процент относится только к области этого прогона.

Если данные выглядят неполными, сначала проверить `sources`: отсутствующий/сломанный источник не считать отсутствием интеграции. Время поколения Live сравнивать у containers и MR; ссылку на лог открывать с тем же generation.

## Исследовать прогоны и покрытие

```bash
python scripts/veha_api.py runs
python scripts/veha_api.py coverage
python scripts/veha_api.py coverage --run RUN_ID
python scripts/veha_api.py cases --status issues --limit 50 --offset 0
python scripts/veha_api.py tests --status failed --limit 50 --offset 0
python scripts/veha_api.py tests --q "orders" --run RUN_ID
python scripts/veha_api.py test --nodeid "path/test_file.py::test_name" --run RUN_ID
python scripts/veha_api.py node "api:GET /v1/example"
```

Использовать `total`, `limit`, `offset`, `truncated` для пагинации. `cases` показывает последнее состояние каждого variant по сохранённым прогонам и текущему raw; `issues` — актуальные failed/broken после слияния, а не просто проблемы последнего run. Детали и вложения читать только в указанном кейсом run. Не объединять shards без общего manifest и не выдавать реестр за удалённую историю.

В `coverage.dimensions` три независимые метрики: `functional` (методика по наблюдённым операциям), `requirements` (direct + anchor) и `load` (операции с нагрузочным замером). Смотреть `observedRatio` и `unknownOperations` рядом с `score`; `null` означает «не измерено», а не 0. Table/feature не приравнивать к direct/anchor. Не усреднять три метрики и не называть отсутствие `load.profile` нулевой нагрузкой.

## Контейнеры и логи

```bash
python scripts/veha_api.py live-log CONTAINER_ID --tail 200 --generation GENERATION
```

ID и generation брать из последнего ответа `live`, не выдумывать. Не печатать большой лог целиком без необходимости; увеличивать tail постепенно и передавать человеку только нужный фрагмент после redaction.

## Действия на стенде

По умолчанию только читать. Запускать `start`, `rerun` или `stop` исключительно после явной просьбы человека в текущей задаче. Сначала выполнить `status`, проверить соответствующую capability в `write`, `busy` и `maintenance`, назвать suite/nodeid и стенд. `--yes` обязателен и не заменяет разрешение человека.

```bash
python scripts/veha_api.py start --suite SUITE_KEY --yes
python scripts/veha_api.py rerun --nodeid "path/test_file.py::test_name" --yes
python scripts/veha_api.py stop --yes
```

Не добавлять произвольные pytest argv, `-k`, shell, пути или plugin registration. Не открывать через helper clean, maintenance и настройки плагинов. Не запускать повторно при `busy=true` или `maintenance=true`; вернуть состояние человеку.

## Ошибки и отчётность

- `401` — запросить корректную настройку credentials, не перебирать значения.
- `403` — остановиться: доступ запрещён proxy/сервером.
- `404` — сверить версию API, run ID, nodeid, container и generation; не считать объект отсутствующим без этого.
- `409` — не повторять в цикле: сервер занят, read-only или maintenance.
- Сетевой сбой — сообщить без повторных запусков; для read можно повторить после восстановления доступа.

В ответе человеку указывать выбранный run, его полноту/время, количество проблем, состояние источников и что именно не проверено. Не включать credentials, локальные пути, секреты и большие ответы API.
