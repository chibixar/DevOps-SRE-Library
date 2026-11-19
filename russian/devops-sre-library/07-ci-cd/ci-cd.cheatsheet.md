# CI/CD — Шпаргалка

## CI vs Continuous Delivery vs Continuous Deployment

| | CI | Delivery | Deployment |
|---|---|---|---|
| Human gate перед prod | N/A | Да | Нет |
| Автодеплой в prod | Нет | Нет | Да |

---

## DAG vs Stage-Sequential Pipelines

| | Stage-sequential | DAG (`needs:`) |
|---|---|---|
| Гранулярность | Уровень stage | Уровень job |
| Параллелизм | Грубый | Мелкогранулярный |

---

## Test Pyramid

| Тип | Скорость | Область | Размещение |
|---|---|---|---|
| Unit | Самый быстрый | Одна функция, мокированные зависимости | Каждый коммит |
| Integration | Умеренная | Несколько компонентов | Каждый коммит/MR |
| E2E | Самый медленный | Вся система | MR/gate перед деплоем |
| Contract | Быстро-умеренно | Совместимость API | MR |
| Smoke | Быстро | Минимальная проверка здравого смысла | После деплоя |

---

## Release Strategy Trade-offs

| Стратегия | Скорость отката | Overhead по ресурсам | Blast radius |
|---|---|---|---|
| Rolling | Умеренная | Низкий | Растёт с прогрессом |
| Blue-green | Мгновенный | Высокий (2x) | Ноль (до cutover) / полный (после) |
| Canary | Быстрый | Низкий-умеренный | Минимальный (% трафика) |

---

## Branching Strategies

| Стратегия | Модель | Trade-off |
|---|---|---|
| Trunk-based | Короткие ветки, частый merge, feature flags | Быстрая обратная связь, нужна дисциплина |
| GitFlow | Долгоживущие develop/release/hotfix | Больше структуры, overhead на merge |
| GitHub Flow | Feature branch -> PR -> merge -> deploy | Просто, требует CD-возможностей |

---

## DORA Metrics

| Метрика | Определение | «Elite» 2021 (в 2025 уровней нет) |
|---|---|---|
| Deployment frequency | Как часто деплой в prod | Несколько раз в день |
| Change lead time | От коммита до prod | < 1 часа |
| Failed deployment recovery time | Восстановление после неудачного деплоя (раньше MTTR) | < 1 часа |
| Change fail rate | % деплоев, требующих срочного исправления | 0-15% |
| Deployment rework rate | % незапланированных деплоев из-за инцидентов | тогда не измерялась |

---

## Commands/Config Quick Reference

| Паттерн | Назначение |
|---|---|
| `FROM node:24@sha256:...` | Закреплённый digest, воспроизводимая сборка |
| `cache: {key: {files: [lockfile]}}` | Кеш зависимостей, ключ по хешу lockfile |
| `when: manual` | Триггер деплоя с human gate (Delivery) |
| `rules: if: $CI_COMMIT_TAG` | Деплой по тегу |

---

## Gotchas (one-liners)

- «CD» неоднозначно означает Delivery ИЛИ Deployment — всегда уточняйте.
- Закрепляйте базовые образы по digest, а не по изменяемому тегу, для воспроизводимых сборок.
- Собирайте один раз, продвигайте ОДИН И ТОТ ЖЕ артефакт через окружения — никогда не пересобирайте под каждое окружение.
- Анти-паттерн «ice-cream-cone» (в основном E2E, мало unit-тестов) = медленные, хрупкие pipeline'ы.
- Секреты утекают через `echo`, `set -x` или аргументы процесса, видимые в `ps aux` на общих runner'ах.
- PR из форков должны выполняться в ограниченном контексте без секретов.
- Flaky-тесты приучают инженеров к retry-and-ignore, маскируя реальные сбои.
- Оптимизация только deployment frequency, без change fail rate и времени восстановления, может скрывать падающую надёжность.
