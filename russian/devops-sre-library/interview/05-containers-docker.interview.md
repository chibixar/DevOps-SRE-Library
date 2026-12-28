# Собеседование: Контейнеры и Docker

Нажмите на вопрос, чтобы увидеть ответ. Сначала ответьте вслух.

Источник: [`containers-docker.md`](../05-containers-docker/containers-docker.md)

---

## Разминка

> [!question]- 1. Что такое контейнер на самом деле?
> Контейнер — это обычный Linux-процесс (или группа процессов), который работает прямо на kernel хоста с ограниченной видимостью и ограниченными ресурсами. Нет ни hypervisor, ни гостевого kernel.
>
> Он складывается из трёх составляющих:
>
> - **Namespaces** определяют, что процесс видит: PIDs, сеть, mounts, hostname, IPC, пользователей.
> - **cgroups** определяют, сколько он может потреблять: CPU, память, PIDs, I/O.
> - **Отдельная root filesystem**, обычно overlayfs mount из слоёв image, на которую переключаются через `pivot_root`.
>
> Сверху runtime добавляет ограничения безопасности: урезанный набор capabilities, seccomp-фильтр и часто профиль AppArmor или SELinux.
>
> В kernel нет объекта «контейнер». Есть лишь процесс, входящий в определённые namespaces и cgroup. Это видно через `ps` на хосте: процесс из контейнера там, с обычным PID.
>
> ```bash
> docker inspect --format '{{.State.Pid}}' web   # PID на стороне хоста
> ```
>
> **Уточняющий вопрос:** *Можно ли запустить Windows-контейнер на Linux-хосте?* — Нативно нет, потому что контейнеры делят kernel хоста. Нужна VM с подходящим kernel.

> [!question]- 2. Чем контейнер отличается от виртуальной машины?
> VM виртуализирует железо и запускает собственный kernel. Контейнер виртуализирует представление об операционной системе и делит kernel хоста.
>
> | | Container | VM |
> |---|---|---|
> | Граница изоляции | Namespaces, cgroups | Hypervisor |
> | Kernel | Общий с хостом | Свой у каждой VM |
> | Запуск | От миллисекунд до секунд | От десятков секунд до минут (microVMs быстрее) |
> | Плотность | Высокая | Ниже |
> | Сила изоляции | Слабее | Сильнее |
>
> Компромисс — плотность и скорость против изоляции. Уязвимость kernel, достижимая из контейнера, может скомпрометировать хост и всех соседей. Чтобы вырваться из VM, нужен баг в hypervisor или эмуляции устройств, а это гораздо меньшая attack surface.
>
> Поэтому для доверенных внутренних сервисов контейнеров достаточно. Для недоверенного multi-tenant кода я добавил бы более сильную границу: gVisor, Kata Containers или отдельные VM на каждого tenant. На практике их комбинируют: контейнеры внутри VM.
>
> **Уточняющий вопрос:** *Где здесь Kata?* — Для оркестратора выглядит как container runtime, но запускает каждый pod в легковесной VM.

> [!question]- 3. Опишите архитектуру Docker от CLI до процесса.
> ```
> docker CLI -> dockerd -> containerd -> containerd-shim-runc-v2 -> runc -> your process
> ```
>
> - **docker CLI** — только клиент. Он шлёт REST-вызовы, по умолчанию через `/var/run/docker.sock`.
> - **dockerd** предоставляет Docker API, сборку (через BuildKit), networking и volumes.
> - **containerd** управляет жизненным циклом контейнеров и может также управлять pull и хранением images.
> - **shim** — один долгоживущий процесс на контейнер, держит stdio и забирает exit status.
> - **runc** — OCI runtime. Создаёт namespaces и cgroups, делает exec entrypoint и завершается.
>
> Слоистость важна, потому что нижние части работают без верхних. Узлы Kubernetes обычно используют containerd вообще без dockerd.
>
> Следствие для безопасности: любой, кто может обращаться к Docker socket, может попросить root-демон сделать почти что угодно, поэтому доступ к socket или членство в группе `docker` — это фактически root.
>
> ```bash
> docker info   # storage driver, версия cgroup, runtime по умолчанию
> ```
>
> **Уточняющий вопрос:** *Работает ли runc, пока работает контейнер?* — Нет. Он завершается после запуска процесса.

> [!question]- 4. Что такое image и что такое layer?
> Image — это стек read-only слоёв файловой системы плюс JSON config (entrypoint, env, user и так далее). Каждый слой — diff поверх предыдущего. В runtime union filesystem, обычно overlayfs, объединяет их и добавляет тонкий writable layer для каждого контейнера.
>
> Инструкции, меняющие файловую систему (`RUN`, `COPY`, `ADD` и `WORKDIR`, когда он создаёт каталог), порождают слои. Метаданные вроде `ENV`, `LABEL`, `CMD` или `EXPOSE` меняют только config.
>
> Слои content-addressed по SHA-256, поэтому одинаковые слои хранятся и передаются один раз. Десять images на одной базе делят эту базу на диске.
>
> ```bash
> docker image history myimage:latest   # размер по инструкциям
> docker inspect myimage:latest         # config и digests слоёв
> ```
>
> Production-подвох: writable layer теряется при удалении контейнера, а интенсивная запись в него медленная из-за copy-on-write. Важные или часто записываемые данные должны лежать в volume.
>
> **Уточняющий вопрос:** *Что такое copy-up?* — При изменении файла из нижнего слоя он сначала целиком копируется в верхний.

> [!question]- 5. В чём разница между `COPY` и `ADD`?
> `COPY` копирует файлы из build context (или другой stage) в image. `ADD` делает то же плюс ещё две вещи:
>
> - автоматически распаковывает **локальные** tar-архивы (включая gzip, bzip2, xz);
> - умеет скачивать удалённый URL или Git-репозиторий.
>
> Файлы, скачанные по URL, **не** распаковываются автоматически.
>
> По умолчанию выбираю `COPY`, потому что он предсказуем. С `ADD` кто-то может переименовать файл в tarball и незаметно изменить поведение или притащить удалённый артефакт без проверки целостности.
>
> `ADD` нужен, когда действительно требуется распаковка локального архива или проверяемое скачивание:
>
> ```dockerfile
> ADD --checksum=sha256:<digest> https://example.com/tool.tar.gz /tmp/tool.tar.gz
> ```
>
> Альтернатива — скачать, проверить, распаковать и удалить в одном `RUN`, чтобы архив не остался в слое.
>
> **Уточняющий вопрос:** *А `CMD` и `ENTRYPOINT`?* — `ENTRYPOINT` — это исполняемый файл, `CMD` задаёт аргументы по умолчанию, которые заменяются аргументами `docker run`. Используйте exec-форму (JSON array), чтобы сигналы доходили до процесса.

> [!question]- 6. Bind mount, named volume и tmpfs: когда что использовать?
> | | Bind mount | Named volume | tmpfs |
> |---|---|---|---|
> | Расположение | Любой путь хоста | Управляется Docker (`/var/lib/docker/volumes/`) | Память |
> | Переживает удаление контейнера | Да | Да | Нет, пропадает при остановке |
> | Типичное применение | Локальная разработка, конфиги | Базы данных и постоянные данные | Секреты, временные данные |
>
> ```bash
> docker run -v /host/src:/app myimage        # bind mount
> docker run -v pgdata:/var/lib/data myimage  # named volume
> docker run --tmpfs /run/secrets myimage     # tmpfs
> docker volume inspect pgdata                # где он лежит
> ```
>
> Bind mounts зависят от структуры каталогов хоста и владения по UID, поэтому менее переносимы и могут открыть чувствительные файлы хоста. Named volumes могут использовать драйверы вроде NFS и работать между хостами. tmpfs расходует память и может уйти в swap, если swap включён.
>
> Подвох: пустой named volume, смонтированный поверх непустого каталога image, предварительно заполняется содержимым image. Bind mount просто скрывает содержимое image.
>
> **Уточняющий вопрос:** *Удаляет ли `docker rm` данные volume?* — Нет, для named volumes не удаляет.

> [!question]- 7. Какие Docker network drivers вы знаете?
> | Driver | Поведение |
> |---|---|
> | `bridge` (по умолчанию) | Приватная сеть на хосте, NAT наружу |
> | `host` | Общий network namespace с хостом; без port mapping |
> | `none` | Только loopback |
> | `overlay` | Сеть между хостами (Swarm), VXLAN-инкапсуляция |
> | `macvlan` | У контейнера свои MAC и IP в физической сети |
>
> Есть ещё `ipvlan`, похожий на macvlan, но использующий MAC родительского интерфейса.
>
> Как выбирать: user-defined `bridge` почти для всех single-host случаев; `host`, когда важны накладные расходы NAT или огромные диапазоны портов и вы согласны потерять изоляцию; `macvlan`, когда legacy-приложению или appliance нужно выглядеть настоящей машиной в LAN; `overlay` для Swarm между хостами; `none` для batch-задач, которые не должны ни с кем общаться.
>
> ```bash
> docker network create --driver bridge my-net
> docker run -d --network my-net --name web nginx
> ```
>
> **Уточняющий вопрос:** *Использует ли Kubernetes эти drivers?* — Нет. Сетью в Kubernetes занимаются CNI plugins.

> [!question]- 8. Что делают `--memory`, `--memory-swap` и `--cpus`?
> Они задают cgroup-лимиты контейнера.
>
> - `--memory` — жёсткий потолок. Если kernel не может освободить достаточно памяти внутри cgroup, его OOM killer убивает процесс.
> - `--memory-swap` — это **сумма** памяти и swap. Равенство `--memory` означает отсутствие swap. Если задать только `--memory`, контейнер по умолчанию может использовать ещё столько же swap (если на хосте есть swap).
> - `--cpus` задаёт CFS quota за period. При period по умолчанию 100 ms `--cpus=1.5` даёт 150 ms CPU-времени за period.
>
> ```bash
> docker run --memory=512m --memory-swap=512m --cpus=1.5 myimage
> ```
>
> Swap часто отключают, потому что сервис в swap даёт медленную и трудно диагностируемую latency, а OOM kill заметен и однозначен.
>
> Поведение различается: превышение по памяти убивает, по CPU только throttling. Задавайте также `--pids-limit` против fork bomb.
>
> **Уточняющий вопрос:** *Что если лимитов нет?* — Контейнер может забрать все ресурсы хоста и навредить соседям.

## Основы

> [!question]- 9. Как build cache решает, переиспользовать ли слой?
> BuildKit идёт по Dockerfile и для каждого шага проверяет, есть ли уже результат той же операции поверх того же родителя.
>
> - **`COPY`/`ADD`:** ключ включает checksum копируемых файлов (содержимое и значимые метаданные, а не только имена; время модификации игнорируется).
> - **`RUN`:** ключ — это строка команды и её окружение поверх состояния родителя. Что команда скачает или создаст, не учитывается.
>
> Промах инвалидирует всё, что зависит от этого шага, даже если последующие инструкции текстуально идентичны.
>
> Важное следствие: `RUN` может быть устаревшим:
>
> ```dockerfile
> RUN apt-get update
> RUN apt-get install -y curl   # может использовать старый закэшированный индекс пакетов
> ```
>
> Поэтому `apt-get update && apt-get install` пишут в одной инструкции. Чтобы принудительно получить свежий результат, используйте `docker build --no-cache` или `--no-cache-filter <stage>`, либо меняйте build argument, который использует шаг. Для security-патчей полезны регулярные пересборки с `--pull --no-cache`.
>
> **Уточняющий вопрос:** *Меняет ли secret mount ключ кэша?* — Изменение только содержимого секрета не инвалидирует шаг.

> [!question]- 10. Как упорядочить Dockerfile для эффективного кэша?
> От самого редко меняющегося к самому часто меняющемуся: base image, системные пакеты, манифесты зависимостей, установка зависимостей, затем код приложения.
>
> ```dockerfile
> FROM python:3.12-slim
> WORKDIR /app
> COPY requirements.txt .
> RUN pip install --no-cache-dir -r requirements.txt
> COPY . .
> CMD ["python", "app.py"]
> ```
>
> Классическая ошибка — `COPY . .` до установки. Тогда любое изменение одной строки кода инвалидирует копирование, и следующая за ним установка зависимостей выполняется заново. Сборка вместо секунд занимает минуты.
>
> Две вспомогательные практики:
>
> - Хороший `.dockerignore`, чтобы лишние файлы (`.git`, `node_modules`, логи, артефакты сборки) не меняли checksum.
> - Lockfiles (`package-lock.json`, `go.sum`) копировать вместе с манифестом, чтобы установки были воспроизводимы.
>
> Не складывайте всё в один огромный `RUN`: это убивает гранулярность кэша.
>
> **Уточняющий вопрос:** *В CI каждая сборка всё равно медленная. Почему?* — Ephemeral runners стартуют с пустым кэшем; его нужно экспортировать и импортировать, например через registry.

> [!question]- 11. Что такое multi-stage build и зачем он нужен?
> Это Dockerfile с несколькими `FROM`, где финальный image копирует из предыдущих stages только нужные артефакты. Компиляторы, build-зависимости и исходники остаются позади.
>
> ```dockerfile
> FROM golang:1.27 AS builder
> WORKDIR /src
> COPY go.mod go.sum ./
> RUN go mod download
> COPY . .
> RUN CGO_ENABLED=0 go build -o /app ./cmd/server
>
> FROM gcr.io/distroless/static-debian13
> COPY --from=builder /app /app
> USER nonroot:nonroot
> ENTRYPOINT ["/app"]
> ```
>
> Плюсы: намного меньше images, быстрее pull, меньше CVE для разбора и меньше инструментов для атакующего.
>
> Что ещё стоит упомянуть: `--target` собирает конкретную stage (например, тестовую), BuildKit собирает независимые stages параллельно и пропускает неиспользуемые, а `COPY --from` может ссылаться на внешний image.
>
> Подвох: используйте именованные stages. `COPY --from=0` молча начнёт указывать в другое место, когда кто-то добавит stage выше.
>
> **Уточняющий вопрос:** *Зачем `CGO_ENABLED=0`?* — Чтобы получить статический бинарник; динамически слинкованный не запустится на static distroless базе.

> [!question]- 12. Distroless, Alpine или slim: как выбрать base image?
> | База | Содержимое | Компромисс |
> |---|---|---|
> | `*-slim` (Debian) | glibc, shell, apt, урезано | Максимальная совместимость, чуть больше размер |
> | Alpine | musl libc, busybox, apk | Очень маленький, особенности musl |
> | Distroless | Только необходимое для runtime, без shell и package manager | Малая attack surface, сложнее отлаживать |
> | `scratch` | Ничего | Только для полностью статических бинарников; CA certs добавлять самим |
>
> Для компилируемых языков я по умолчанию беру distroless, а slim — когда нужна совместимость. С Alpine проверяю проблемы с musl: prebuilt Python wheels или нативные Node-модули, собранные под glibc, и отличия в поведении DNS resolver или производительности allocator.
>
> Отладка distroless-контейнера требует другого подхода: sidecar с общими namespaces, `docker debug` там, где он доступен, или ephemeral containers в Kubernetes.
>
> ```bash
> docker run -it --pid=container:web --net=container:web --cap-add=SYS_PTRACE nicolaka/netshoot
> ```
>
> Фиксируйте по digest ради воспроизводимости и автоматизируйте его обновление, иначе перестанете получать патчи.

> [!question]- 13. Почему контейнер не должен работать от root и как это принудить?
> Без инструкции `USER` процесс работает с UID 0. Без user namespaces это тот же UID 0, что и на хосте, ограниченный namespaces, capabilities и seccomp. Если что-то ослабляет эти ограничения (privileged mode, смонтированный путь хоста, лишняя capability, баг runtime), root внутри превращается в путь к root снаружи.
>
> ```dockerfile
> RUN addgroup --system app && adduser --system --ingroup app app
> COPY . .
> USER app
> ```
>
> Принуждение возможно на нескольких уровнях:
>
> - `docker run --user 10001:10001`
> - Kubernetes `runAsNonRoot: true` и admission policy
> - Числовой `USER 10001`, потому что Kubernetes не может проверить, что имя пользователя не root
>
> Практические проблемы: в некоторых окружениях приложение не может занять порты ниже 1024 (используйте 8080), а владение volume должно совпадать с UID (`COPY --chown` или `fsGroup` в Kubernetes).
>
> Файлы приложения держите во владении root и read-only для пользователя приложения, чтобы скомпрометированный процесс не мог переписать собственный код.
>
> **Уточняющий вопрос:** *Non-root — это то же, что rootless?* — Нет. Rootless означает, что весь engine работает без привилегий.

> [!question]- 14. В чём проблема PID 1?
> Первый процесс в PID namespace получает PID 1, и kernel обращается с ним особо.
>
> - Сигналы с диспозицией **по умолчанию** ему не доставляются. Если приложение не установило обработчик `SIGTERM`, `SIGTERM` ничего не делает.
> - Осиротевшие процессы переподчиняются ему, и он должен их reap, иначе копятся zombies.
>
> Поэтому `docker stop` шлёт `SIGTERM`, ждёт grace period (по умолчанию 10 секунд), затем шлёт `SIGKILL`. Запросы в работе обрываются, деплои замедляются.
>
> Вторая ловушка — shell-форма. `CMD node server.js` выполняется как `/bin/sh -c ...`, и shell может не пересылать сигналы.
>
> Решения:
>
> ```dockerfile
> ENTRYPOINT ["node", "server.js"]        # exec-форма, приложение само обрабатывает SIGTERM
> ```
>
> ```bash
> docker run --init myimage               # tini в роли PID 1
> ```
>
> В entrypoint-скрипте заканчивайте `exec "$@"`, чтобы приложение заменило shell. Используйте `tini` или `dumb-init`, если приложение порождает дочерние процессы.
>
> **Уточняющий вопрос:** *О чём говорит exit code 137?* — 128 + 9: убит `SIGKILL` — из-за таймаута остановки, OOM kill или ручного kill.

> [!question]- 15. Вы удалили большой файл в следующем `RUN`. Почему image не стал меньше?
> Слои только добавляются. Ранний слой по-прежнему содержит байты файла. Поздний слой лишь записывает **whiteout**-маркер, скрывающий файл в объединённом представлении.
>
> ```dockerfile
> # Плохо: архив остаётся в первом слое
> RUN curl -fsSLO https://example.com/big.tar.gz
> RUN tar xzf big.tar.gz && rm big.tar.gz
>
> # Хорошо: он вообще не попадает в слой
> RUN curl -fsSLO https://example.com/big.tar.gz \
>     && tar xzf big.tar.gz \
>     && rm big.tar.gz
> ```
>
> Обычно ещё лучше multi-stage build, где build-инструменты вообще не попадают в финальный стек слоёв.
>
> Это и проблема безопасности: секрет, скопированный в одном слое и удалённый в следующем, всё равно извлекается из image через `docker save` и распаковку слоёв. Такой секрет нужно считать утёкшим и ротировать.
>
> Найти виновника:
>
> ```bash
> docker image history --no-trunc myimage
> ```
>
> Инструменты вроде `dive` показывают файлы по слоям.
>
> **Уточняющий вопрос:** *Меньше слоёв — меньше image?* — Само по себе нет. Важно, что в них лежит.

> [!question]- 16. Как передать секрет в сборку, не допустив утечки в image?
> Никогда не используйте для секретов `ENV`, `ARG` или `COPY`. `ENV` сохраняется в config image, значения `ARG` могут появиться в history и provenance metadata, а скопированные файлы остаются в слоях.
>
> Используйте BuildKit secret или SSH mounts, которые существуют только во время этого `RUN`:
>
> ```dockerfile
> # syntax=docker/dockerfile:1
> RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci
> ```
>
> ```bash
> docker build --secret id=npmrc,src=$HOME/.npmrc .
> ```
>
> Для приватных Git-зависимостей:
>
> ```dockerfile
> RUN --mount=type=ssh git clone git@example.com:org/repo.git
> ```
>
> ```bash
> docker build --ssh default .
> ```
>
> Сам mount не сохраняется, но команда всё равно может допустить утечку, если запишет значение в файл, конфиг или лог.
>
> В runtime секреты подставляйте из оркестратора или secret manager, предпочтительно файлами. Переменные окружения видны в `docker inspect` и часто попадают в crash dumps.
>
> **Уточняющий вопрос:** *Секрет уже попал в запушенный image. Что делать?* — Сначала ротировать; удалить tag недостаточно.

> [!question]- 17. Почему два контейнера не резолвят друг друга по имени в default bridge?
> В сети `bridge` по умолчанию нет автоматического резолвинга имён. Embedded DNS от Docker есть только в user-defined сетях. Так сделано ради обратной совместимости; старый обходной путь — `--link`, это legacy.
>
> ```bash
> docker network create my-net
> docker run -d --network my-net --name web nginx
> docker run --rm --network my-net alpine ping -c1 web   # резолвится
> ```
>
> В user-defined сети `/etc/resolv.conf` в контейнере содержит `nameserver 127.0.0.11`. Этот resolver отвечает на имена контейнеров и значения `--network-alias`, а остальные запросы пересылает upstream. В Compose резолвятся и имена сервисов.
>
> Другие преимущества user-defined сетей: лучшая изоляция между несвязанными стеками и возможность подключать и отключать работающие контейнеры через `docker network connect`.
>
> Подвох: DNS резолвит имена, а не готовность. Имя может резолвиться, пока приложение ещё не слушает. Кроме того, между контейнерами используйте **порт контейнера**, а не опубликованный порт хоста.
>
> **Уточняющий вопрос:** *Работает ли имя image как hostname?* — Нет, только имя контейнера, имя сервиса или alias.

> [!question]- 18. Что происходит при публикации порта через `-p 8080:80`?
> Docker добавляет NAT-правила, чтобы трафик на порт 8080 хоста получал DNAT на IP контейнера и порт 80. Исходящий трафик из сети контейнеров маскарадится в адрес хоста.
>
> По умолчанию dockerd также запускает процесс `docker-proxy` на каждый опубликованный порт. Он слушает порт хоста и обслуживает случаи, которые NAT-правила покрывают плохо, например часть localhost- и hairpin-трафика. Поэтому `ss -tlnp` обычно показывает `docker-proxy` на 8080. При `userland-proxy: false` такого процесса может не быть.
>
> ```bash
> iptables -t nat -L DOCKER -n
> iptables -t nat -L POSTROUTING -n | grep MASQUERADE
> ss -tlnp | grep 8080
> ```
>
> Security-подвох: по умолчанию `-p` биндится на все интерфейсы, а правила Docker обрабатываются так, что обходят инструменты host firewall вроде `ufw`. Для доступа только локально указывайте адрес явно:
>
> ```bash
> docker run -p 127.0.0.1:8080:80 nginx
> ```
>
> Собственные правила фильтрации размещайте в chain `DOCKER-USER`.
>
> **Уточняющий вопрос:** *Что делает `EXPOSE`?* — Только документирует порт; без `-p` или `-P` ничего не публикует.

> [!question]- 19. Плюсы и минусы host networking?
> С `--network host` контейнер напрямую использует network namespace хоста. Нет veth pair, bridge и NAT.
>
> Плюсы:
>
> - Нет накладных расходов NAT и bridge: минимальная latency, максимальный throughput.
> - Не нужен port mapping, удобно для больших или динамических диапазонов портов.
> - Мониторинговые агенты видят интерфейсы хоста.
>
> Минусы:
>
> - Нет сетевой изоляции: контейнер достаёт до сервисов на loopback хоста.
> - Конфликты портов с процессами хоста и другими host-networked контейнерами.
> - Труднее запустить несколько реплик на одном хосте.
> - Флаги `-p` игнорируются.
>
> ```bash
> docker run --network host nginx   # напрямую занимает порт 80 хоста
> ```
>
> В Docker Desktop «хост» — это Linux VM, поэтому поведение отличается от нативного Linux (в новых версиях есть opt-in функция host networking).
>
> Я считаю это исключением, требующим review: оправдано измеренной производительностью или реальной потребностью видеть сеть хоста, а не способом «чтобы связность заработала».
>
> **Уточняющий вопрос:** *Аналог в Kubernetes?* — `hostNetwork: true`, обычно ограничен admission policy.

> [!question]- 20. Docker, containerd и CRI-O: чем различаются?
> | | Docker Engine | containerd | CRI-O |
> |---|---|---|---|
> | Охват | Build, API, CLI, networking, volumes | Жизненный цикл контейнеров и images | Только то, что нужно Kubernetes |
> | Kubernetes | Нужен внешний адаптер `cri-dockerd` | Нативный CRI plugin | Нативный CRI |
> | Типичное применение | Машины разработчиков, CI | Самый распространённый node runtime | Default в OpenShift |
>
> Все они обычно используют под капотом OCI runtime вроде runc, поэтому запущенный контейнер выглядит почти одинаково.
>
> Kubernetes нужен только Container Runtime Interface: pull images, создание sandboxes и контейнеров, отчёт о статусе. Возможности сборки и CLI Docker для kubelet не важны.
>
> Для отладки узла Kubernetes используйте `crictl` или `ctr`/`nerdctl` для containerd:
>
> ```bash
> crictl ps
> crictl logs <container-id>
> ctr -n k8s.io containers list
> ```
>
> Контейнеры Kubernetes живут в containerd namespace `k8s.io`, поэтому `ctr` без `-n k8s.io` ничего не показывает.
>
> **Уточняющий вопрос:** *containerd namespace — это Linux namespace?* — Нет, это лишь логическое разделение metadata containerd.

> [!question]- 21. Kubernetes удалил dockershim. Images, собранные Docker, перестали работать?
> Нет. Images, собранные Docker, OCI-совместимы (или в близком родственном формате Docker), и containerd и CRI-O запускают их так же.
>
> Dockershim был прослойкой внутри kubelet, переводившей CRI-вызовы в вызовы Docker API. Он добавлял лишний hop, поскольку dockerd всё равно вызывал containerd, и был лишним кодом для поддержки. Его удалили в Kubernetes **1.24**.
>
> Что действительно затронуто:
>
> - Узлы с dockerd в роли runtime должны были перейти на containerd или CRI-O (или добавить `cri-dockerd`).
> - Сломались workloads, монтировавшие `/var/run/docker.sock` для общения с Docker узла. Это in-cluster сборщики images и некоторые агенты логов и мониторинга.
> - Node-level скрипты с `docker ps` пришлось перевести на `crictl`.
> - Специфичные для Docker настройки логов или демона (`daemon.json`, registry mirrors) пришлось заново задать в новом runtime.
>
> Разработчики могут по-прежнему собирать и тестировать через Docker.
>
> **Уточняющий вопрос:** *Как тогда собирать images внутри кластера?* — BuildKit (в том числе rootless), Buildah или подобный daemonless builder, а не через runtime socket узла.

> [!question]- 22. Гарантирует ли `depends_on` в Compose готовность базы?
> Сам по себе нет. Короткая форма управляет только порядком запуска: **контейнер** базы стартует раньше приложения. PostgreSQL при этом может ещё инициализироваться.
>
> ```yaml
> services:
>   web:
>     build: .
>     depends_on:
>       db:
>         condition: service_healthy
>   db:
>     image: postgres:16
>     environment:
>       - POSTGRES_PASSWORD=example
>     volumes:
>       - dbdata:/var/lib/postgresql/data
>     healthcheck:
>       test: ["CMD-SHELL", "pg_isready -U postgres"]
>       interval: 5s
>       retries: 5
> volumes:
>   dbdata:
> ```
>
> (Официальный image postgres не инициализируется без `POSTGRES_PASSWORD` или явной настройки аутентификации; вне локальной разработки используйте секрет.) Ключ верхнего уровня `version:` в Compose v2 устарел, его можно убрать.
>
> Другие условия: `service_started` и `service_completed_successfully`, последнее удобно для migration jobs.
>
> Порядок запуска — это не устойчивость. База может перезапуститься позже, поэтому приложению всё равно нужны повторные подключения с backoff. В Kubernetes `depends_on` вообще нет, что делает это ещё важнее.
>
> **Уточняющий вопрос:** *Перезапустит ли Docker unhealthy контейнер?* — Сам по себе нет; restart policies реагируют на завершение, а не на health status.

> [!question]- 23. Как захарденить контейнер в runtime?
> Начните с минимальных привилегий и добавляйте только необходимое.
>
> ```bash
> docker run --user 10001:10001 \
>   --read-only --tmpfs /tmp \
>   --cap-drop=ALL --cap-add=NET_BIND_SERVICE \
>   --security-opt=no-new-privileges \
>   --memory=512m --cpus=1 --pids-limit=200 \
>   myimage
> ```
>
> - `--read-only`: атакующий не может менять файловую систему; пути для записи заданы явно.
> - `--cap-drop=ALL`: убирает набор capabilities по умолчанию.
> - `no-new-privileges`: setuid-бинарники и file capabilities не могут повысить привилегии.
> - Оставляйте профили seccomp и AppArmor/SELinux по умолчанию.
> - Никогда не используйте `--privileged` и не монтируйте Docker socket.
>
> Со стороны image: минимальная база, non-root пользователь, сканирование в CI (`trivy image myimage` или `docker scout cves`; старого `docker scan` больше нет), подпись images и проверка подписей при деплое.
>
> Подвох: добавленные capabilities в Docker не становятся автоматически effective для non-root пользователя. Для низких портов часто проще слушать 8080, чем выдавать `NET_BIND_SERVICE`.
>
> **Уточняющий вопрос:** *Как узнать, какие пути для записи нужны приложению?* — Запустить с `--read-only` в staging и следить за ошибками, а также посмотреть `docker diff` при обычном запуске.

> [!question]- 24. Что на самом деле делает `--privileged` и чем его заменить?
> Он снимает большую часть изоляции: все capabilities, отключённые seccomp и AppArmor, доступ ко всем устройствам хоста и запись в части `/sys` и `/proc`, которые обычно защищены.
>
> Root в таком контейнере может смонтировать диск хоста:
>
> ```bash
> fdisk -l                      # показывает диски хоста
> mount /dev/sda1 /mnt/hostfs
> chroot /mnt/hostfs
> ```
>
> То есть это фактически root на хосте.
>
> Обычно реальная потребность гораздо уже:
>
> | Потребность | Вместо этого |
> |---|---|
> | Одно устройство | `--device /dev/ttyUSB0` |
> | Изменение сетевых настроек | `--cap-add=NET_ADMIN` |
> | Отладка через ptrace | `--cap-add=SYS_PTRACE` |
> | Низкий порт | `--cap-add=NET_BIND_SERVICE` или высокий порт |
>
> Метод: определить падающую операцию (сообщение об ошибке, `strace`, audit logs) и выдать только это.
>
> **Уточняющий вопрос:** *Касается ли это Docker-in-Docker?* — Классический image `dind` требует `--privileged`, и это хорошая причина использовать rootless или remote builder.

> [!question]- 25. На долгоживущем Docker-хосте постоянно заканчивается диск. Что его занимает и как этим управлять?
> Обычно images, остановленные контейнеры, build cache, volumes и логи контейнеров в `/var/lib/docker`.
>
> ```bash
> docker system df -v
> du -xhd1 /var/lib/docker
> ```
>
> Очистка:
>
> ```bash
> docker container prune
> docker image prune -a --filter "until=168h"
> docker builder prune --filter "until=168h"
> docker volume prune        # начиная с Docker 23 только anonymous volumes
> ```
>
> `docker system prune -a` удаляет остановленные контейнеры, неиспользуемые сети, все images без контейнеров и build cache. С `--volumes` удаляет также неиспользуемые anonymous volumes; для named volumes нужны `docker volume rm` или `docker volume prune -a`. Проверяйте перед запуском: удаление данных необратимо.
>
> Логи — то, что `prune` не исправляет. Драйвер `json-file` по умолчанию не делает ротацию:
>
> ```json
> { "log-driver": "json-file", "log-opts": { "max-size": "50m", "max-file": "3" } }
> ```
>
> Настройка применяется к вновь создаваемым контейнерам. Профилактика: регулярный prune на CI runners, ротация логов, алерты по диску или ephemeral runners.

## Глубже

> [!question]- 26. Какие namespaces использует контейнер и что изолирует каждый?
> | Namespace | Изолирует |
> |---|---|
> | `pid` | ID процессов; контейнер видит свой PID 1 |
> | `net` | Интерфейсы, маршруты, правила firewall, порты |
> | `mnt` | Таблицу mounts, то есть root filesystem |
> | `uts` | Hostname и domain name |
> | `ipc` | System V IPC, POSIX message queues |
> | `user` | Маппинги UID/GID и capabilities |
> | `cgroup` | Видимую иерархию cgroup |
> | `time` | Boot и monotonic clocks (Docker почти не использует) |
>
> По умолчанию Docker **не** включает user namespaces; их включают через `userns-remap` или rootless mode.
>
> Посмотреть можно так:
>
> ```bash
> ls -l /proc/<pid>/ns
> lsns -p <pid>
> nsenter -t <pid> -n ss -tlnp   # инструменты хоста внутри netns контейнера
> ```
>
> `nsenter` очень полезен для distroless-контейнеров, поскольку инструменты вы приносите свои.
>
> Не всё изолировано namespaces: сам kernel, wall time, большинство sysctls и `/proc/meminfo` показывают значения хоста. Поэтому старые runtimes и утилиты внутри контейнеров неверно оценивают доступные память и CPU.

> [!question]- 27. Как собрать контейнер вручную?
> Три шага: namespaces, root filesystem, cgroup.
>
> ```bash
> # 1. Новые namespaces
> sudo unshare --pid --net --mount --uts --ipc --fork /bin/bash
> hostname my-container
>
> # 2. Смена root (rootfs — каталог с распакованным image)
> mount --make-rprivate /
> mount --bind rootfs rootfs
> cd rootfs && mkdir -p old_root
> pivot_root . old_root
> cd /
> mount -t proc proc /proc
> umount -l /old_root && rmdir /old_root
> ```
>
> ```bash
> # 3. С хоста: лимиты через cgroup v2
> mkdir /sys/fs/cgroup/demo
> echo 256M > /sys/fs/cgroup/demo/memory.max
> echo "50000 100000" > /sys/fs/cgroup/demo/cpu.max
> echo <host-pid> > /sys/fs/cgroup/demo/cgroup.procs
> ```
>
> Чего всё ещё не хватает по сравнению с настоящим runtime: сетевой обвязки (veth pair и bridge), overlayfs для слоистого хранения, сброса capabilities, seccomp, ограничений устройств и маскирования путей в `/proc`.
>
> Смысл упражнения: `unshare` сам даёт только изоляцию видимости. Он не ограничивает ресурсы и не меняет файловую систему.
>
> **Уточняющий вопрос:** *Зачем монтировать новый `/proc`?* — Иначе `ps` всё ещё читает список процессов хоста.

> [!question]- 28. Почему runtimes используют `pivot_root`, а не `chroot`?
> `chroot` лишь меняет точку, от которой начинается разбор путей процесса. Старый root остаётся смонтированным в namespace, и у привилегированного процесса есть известные способы выбраться, например сохранить handle вне нового root и подняться вверх.
>
> `pivot_root` меняет root **mount** в mount namespace: новая файловая система становится `/`, а старый root переносится в каталог, который затем размонтируется. После этого возвращаться некуда.
>
> ```bash
> pivot_root . old_root
> umount -l old_root
> ```
>
> Эту гарантию он даёт только вместе с приватным mount namespace, и `pivot_root` требует, чтобы новый root был mount point, поэтому runtimes сначала делают bind-mount rootfs на самого себя.
>
> Файловая система, на которую переключаются, — это overlayfs mount: read-only слои image как lower directories плюс writable upper directory для каждого контейнера. Поэтому множество контейнеров делят одну копию image на диске.
>
> **Уточняющий вопрос:** *Делает ли это escape невозможным?* — Нет. Добавленные capabilities, host mounts и баги kernel или runtime это обходят.

> [!question]- 29. Что обеспечивает лимит памяти и что именно происходит при его достижении?
> cgroup memory controller в kernel. Runtime только записывает значение:
>
> ```bash
> cat /proc/<pid>/cgroup
> cd /sys/fs/cgroup/system.slice/docker-<id>.scope/   # systemd cgroup driver
> cat memory.max memory.current memory.events
> ```
>
> По мере приближения к `memory.max` kernel освобождает память, учтённую за этим cgroup, в основном page cache. Если reclaim не хватает, cgroup OOM killer выбирает процесс **внутри этого cgroup** и шлёт `SIGKILL`. Другие контейнеры не затрагиваются.
>
> Тонкости:
>
> - Если убит PID 1, контейнер завершается, обычно с кодом 137. Если дочерний процесс, контейнер может продолжить работать в сломанном состоянии (Kubernetes на cgroup v2 по умолчанию убивает весь контейнер через `memory.oom.group`).
> - `memory.current` включает page cache, поэтому высокое значение не всегда проблема. Смотрите на anonymous memory или working set.
> - Использование tmpfs засчитывается в лимит.
>
> ```bash
> docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}' web
> ```
>
> **Уточняющий вопрос:** *Может ли контейнер получить OOM kill, не достигнув своего лимита?* — Да, если память закончилась на самом хосте и global OOM killer выбрал его.

> [!question]- 30. Как контейнер может подвергаться CPU throttling при низком среднем CPU?
> CFS quota применяется в каждом period, а не усредняется по времени. `cpu.max = "50000 100000"` означает 50 ms CPU-времени за period 100 ms в сумме по всем ядрам.
>
> Если многопоточное приложение обрабатывает burst на нескольких ядрах, оно может потратить 50 ms за первые 20 ms period. После этого оно заморожено оставшиеся 80 ms. В среднем за секунду или минуту использование может выглядеть как 30%, а запросы получают дополнительную latency.
>
> ```bash
> cat /sys/fs/cgroup/.../cpu.stat
> # nr_periods 50000
> # nr_throttled 1823
> # throttled_usec 94210000
> ```
>
> Сигнал — это `nr_throttled / nr_periods` и время throttling, а не процент CPU. В cAdvisor это `container_cpu_cfs_throttled_periods_total` относительно `container_cpu_cfs_periods_total`.
>
> Решения: поднять или убрать лимит (сохранив requests или weights) и согласовать параллелизм с quota: `GOMAXPROCS`, JVM `ActiveProcessorCount`, число workers. Runtimes, видящие все ядра хоста, сильно усугубляют проблему.
>
> **Уточняющий вопрос:** *Чем отличается `--cpu-shares`?* — Это относительный вес, важный только при конкуренции, а не потолок.

> [!question]- 31. Какие спецификации определяет OCI? Почему это различие важно?
> Здесь важны две отдельные:
>
> | Spec | Определяет | Примеры |
> |---|---|---|
> | **Image Spec** | Manifest, image index, config, tar-архивы слоёв, digests | Registries, image store containerd, BuildKit, Buildah |
> | **Runtime Spec** | `config.json` плюс rootfs bundle и жизненный цикл create/start/kill/delete | runc, crun, runsc, Kata |
>
> Есть также **Distribution Spec** для HTTP API registry.
>
> Инструмент может реализовать одну без других. Builder производит images и ничего не знает о namespaces. `runc` никогда не разбирает Dockerfile и не делает pull из registry: кто-то выше, например containerd, скачивает image, распаковывает слои в root filesystem и генерирует `config.json`.
>
> ```bash
> runc spec                 # генерирует пример config.json
> sudo runc run demo        # в каталоге bundle с config.json и rootfs/
> ```
>
> Поэтому «OCI-compliant» — расплывчато, пока не сказано, о какой spec речь.
>
> **Уточняющий вопрос:** *Чем это полезно на практике?* — Builder, registry и runtime можно менять независимо.

> [!question]- 32. Проведите меня от `docker run nginx` до финального `execve`.
> 1. CLI шлёт dockerd запросы create и start через Unix socket.
> 2. dockerd резолвит image и скачивает, если его нет. Слои распаковываются в файловую систему на базе overlayfs (драйвером `overlay2` самого dockerd или snapshotters containerd, зависит от версии и конфигурации).
> 3. dockerd настраивает networking и mounts, затем через gRPC просит containerd создать container и task.
> 4. containerd запускает для него `containerd-shim-runc-v2`.
> 5. Shim выполняет `runc create` с bundle (`config.json` плюс rootfs).
> 6. Init-процесс runc помещается в новые namespaces и cgroup, готовятся mounts, выполняется `pivot_root`, применяются capabilities и seccomp. Затем он **ждёт**.
> 7. `runc start` отпускает его, и он вызывает `execve` на entrypoint. Тот же PID теперь nginx: PID 1 внутри, обычный PID снаружи.
> 8. runc завершается. Shim остаётся, держит stdio и сообщает exit code.
>
> Разделение create/start оставляет окно для настройки окружения, например networking или hooks, до запуска пользовательского кода.
>
> **Уточняющий вопрос:** *Где виден exit code?* — `State.ExitCode` в `docker inspect`.

> [!question]- 33. Зачем нужен containerd shim?
> Потому что runc завершается после запуска контейнера, а кто-то должен оставаться при процессе. Shim:
>
> - держит pipes stdin/stdout/stderr;
> - ждёт процесс и фиксирует его exit status;
> - даёт containerd API для отправки сигналов и exec внутрь.
>
> Главное: он отсоединён от containerd (переподчинён), поэтому перезапуск или падение containerd **не** убивает работающие контейнеры. Вернувшись, containerd переподключается к shims. Иначе каждое обновление runtime перезапускало бы весь workload узла.
>
> ```bash
> ps -ef | grep containerd-shim
> # PPID — не PID containerd, обычно 1
> ```
>
> Нюанс для Docker: перезапуск **dockerd** по умолчанию останавливает контейнеры, если не настроен `"live-restore": true`. С live restore контейнеры продолжают работать, но если демон долго не поднимается, log pipes никто не вычитывает, и болтливое приложение может заблокироваться.
>
> Под CRI один shim обычно обслуживает целый pod, а не один контейнер.
>
> **Уточняющий вопрос:** *Можно ли управлять контейнерами, пока containerd лежит?* — Через его API нет; процессы работают, но управления жизненным циклом нет, пока он не вернётся.

> [!question]- 34. Какие есть альтернативы runc и когда их использовать?
> Под containerd или CRI-O можно подключить всё, что реализует интерфейс runtime.
>
> - **crun**: написан на C, легче и быстрее стартует; модель изоляции та же.
> - **gVisor (`runsc`)**: user-space kernel перехватывает system calls контейнера, поэтому приложение не общается с kernel хоста напрямую. Гораздо меньшая attack surface хоста ценой потерь на syscall- и I/O-нагрузках и некоторых пробелов совместимости.
> - **Kata Containers**: каждый pod работает в легковесной VM со своим kernel. Аппаратная граница ценой памяти и времени старта, нужна поддержка виртуализации.
>
> В Kubernetes выбираются на уровне pod:
>
> ```yaml
> apiVersion: node.k8s.io/v1
> kind: RuntimeClass
> metadata:
>   name: gvisor
> handler: runsc
> ---
> # pod spec
> runtimeClassName: gvisor
> ```
>
> Доверенные сервисы остаются на runc; недоверенный код tenants или CI jobs идут в gVisor или Kata в том же кластере. Kubernetes namespace сам по себе не sandbox.
>
> **Уточняющий вопрос:** *Нужна ли gVisor VM?* — Нет, хотя он может использовать аппаратную виртуализацию как одну из своих платформ.

> [!question]- 35. Как работают user namespaces и при чём тут `/etc/subuid` и `newuidmap`?
> User namespace маппит диапазоны ID между внутренним и внешним миром.
>
> ```bash
> cat /proc/<pid>/uid_map
> #   0   1000     1        # rootless: root контейнера — ваш собственный UID
> #   1   100000   65536    # остальные UID контейнера берутся из /etc/subuid
> ```
>
> UID 0 в контейнере — это собственный UID пользователя 1000, UID 1 в контейнере — UID 100000 на хосте. Внутри у процесса есть capabilities над ресурсами, принадлежащими этому namespace; по отношению к ресурсам хоста это обычный непривилегированный UID.
>
> Непривилегированный пользователь может замаппить только свой единственный UID. Для диапазона нужно делегирование, которое настраивает администратор:
>
> ```
> # /etc/subuid и /etc/subgid
> alice:100000:65536
> ```
>
> Небольшие setuid-root хелперы `newuidmap` и `newgidmap` (вместо этого они могут использовать file capabilities) сверяют запрос с этими файлами и записывают map. То есть привилегированный код в цепочке всё же есть, но он делает одну узкую вещь, а не представляет собой целый root-демон.
>
> Подвохи: пересекающиеся диапазоны subuid позволяют контейнерам двух пользователей разделять UID хоста; файлы на volumes появляются со странными владельцами; отсутствие записей даёт ошибки о нехватке UID при распаковке images.
>
> **Уточняющий вопрос:** *В кого маппится UID 0 rootless-контейнера?* — По умолчанию в Podman и rootless Docker — в UID запустившего пользователя; UID начиная с 1 берутся из диапазона subuid.

> [!question]- 36. Что даёт rootless mode, чего не даёт `USER`?
> `USER` меняет, кем является процесс **внутри** контейнера. Engine по-прежнему root. Rootless mode запускает демон (если он есть), runtime и контейнеры от непривилегированного пользователя.
>
> | | `USER` non-root | Rootless engine |
> |---|---|---|
> | Защищает от | Злоупотребления привилегиями внутри контейнера | Того, до чего дотянется пробитая граница |
> | Предполагает | Граница держится | Нет root-engine, в который можно эскалироваться |
>
> После escape в rootless mode атакующий получает права этого пользователя. Это всё равно может быть серьёзно: он читает файлы пользователя, SSH-ключи и другие контейнеры того же пользователя. Поэтому используйте выделенную учётную запись. Баг повышения привилегий в kernel всё равно это обходит.
>
> Лучше использовать оба: non-root `USER` внутри rootless engine.
>
> Смежный вариант: rootful Docker с `userns-remap` маппит UID контейнеров, но демон остаётся root, поэтому доступ к socket — это по-прежнему root.
>
> **Уточняющий вопрос:** *Где rootless наиболее полезен?* — CI runners, общие хосты разработчиков и build-системы, выполняющие недоверенный код.

> [!question]- 37. Какие ограничения у rootless-контейнеров и почему сеть — одно из них?
> Обычной bridge-сети нужны veth pairs и NAT-правила в network namespace хоста, которые непривилегированный пользователь создать не может. Rootless engines используют путь через user space: **slirp4netns**, **VPNKit** или **pasta** (default в Podman 5), с port forwarder вроде **RootlessKit** для опубликованных портов. Лишнее копирование и обработка в user space снижают throughput и повышают latency, а source IP может теряться в зависимости от forwarder.
>
> Другие ограничения:
>
> | Ограничение | Причина |
> |---|---|
> | Порты ниже 1024 | `net.ipv4.ip_unprivileged_port_start` по умолчанию 1024 |
> | Overlay storage на старых kernels | Непривилегированному overlayfs нужен 5.11+; иначе `fuse-overlayfs` |
> | Лимиты ресурсов | Нужны cgroup v2 и делегирование через systemd |
> | Host networking | Podman может делить netns хоста; у rootless Docker до 29.5 `--net=host` означал namespace RootlessKit |
> | Некоторые функции | Нет реального доступа к устройствам, ограниченный AppArmor, проблемы с NFS storage |
>
> Подвох: делегирование controllers может включать memory и pids, но не CPU по умолчанию, поэтому `--cpus` может не работать без настройки.
>
> **Уточняющий вопрос:** *Всегда ли важна потеря производительности?* — Нет. Для сборок и разработки почти не важна; для сервисов с высоким throughput может быть важна.

> [!question]- 38. Как устроены multi-architecture images?
> Один tag указывает на **image index** (Docker называет его manifest list), где перечислены отдельные manifests для каждой платформы. У каждого manifest свои слои.
>
> ```json
> {
>   "mediaType": "application/vnd.oci.image.index.v1+json",
>   "manifests": [
>     { "digest": "sha256:aaa...", "platform": { "architecture": "amd64", "os": "linux" } },
>     { "digest": "sha256:bbb...", "platform": { "architecture": "arm64", "os": "linux" } }
>   ]
> }
> ```
>
> Клиент получает index, выбирает запись под свои OS и архитектуру и скачивает этот manifest.
>
> ```bash
> docker buildx imagetools inspect myapp:1.0
> docker build --platform linux/arm64 .
> ```
>
> Подвохи: `exec format error` обычно означает, что скачана или собрана не та архитектура. Старые registries и инструменты могут не поддерживать indexes. Сканирование и подпись должны покрывать digest каждой платформы, а не только тот, что резолвит ваша CI-машина. Инструменты копирования должны сохранять index; наивные pull, tag, push могут опубликовать только одну платформу.
>
> **Уточняющий вопрос:** *Digest index совпадает с digest платформы?* — Нет. Фиксация digest index сохраняет multi-arch поведение; фиксация digest платформы закрепляет одну архитектуру.

> [!question]- 39. Эмуляция QEMU, cross-compilation или native builders: какие компромиссы?
> | Подход | Скорость | Выполняется ли целевой код при сборке? |
> |---|---|---|
> | QEMU user-mode emulation | Медленно, при компиляции часто в разы или в десятки раз | Да, эмулированно |
> | Cross-compilation | Нативная скорость | Нет |
> | Native builder на каждую архитектуру | Нативная скорость | Да, на настоящем CPU |
>
> ```bash
> docker buildx create --name multiarch --driver docker-container --use
> docker buildx build --platform linux/amd64,linux/arm64 -t registry/app:1.0 --push .
> ```
>
> Паттерн cross-compile, где компилятор работает нативно:
>
> ```dockerfile
> FROM --platform=$BUILDPLATFORM golang:1.27 AS build
> ARG TARGETOS TARGETARCH
> WORKDIR /src
> COPY . .
> RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /app .
> ```
>
> Native nodes добавляются через `docker buildx create --append --name multiarch ssh://arm64-host`.
>
> Multi-platform результат обычно требует `--push`; `--load` нескольких платформ работает только с containerd image store.
>
> **Уточняющий вопрос:** *Что бы вы выбрали?* — Cross-compile там, где toolchain хорош, и в любом случае тестировать на настоящем железе.

> [!question]- 40. Что такое BuildKit cache mounts и remote cache и чем они отличаются от layer caching?
> Layer caching работает по принципу «всё или ничего»: шаг либо переиспользуется, либо выполняется заново целиком.
>
> **Cache mount** — это постоянный каталог, доступный во время `RUN`, но не сохраняемый в image:
>
> ```dockerfile
> # syntax=docker/dockerfile:1
> COPY package*.json ./
> RUN --mount=type=cache,target=/root/.npm npm ci
> ```
>
> Когда lockfile меняется, шаг выполняется заново, но npm скачивает только недостающее.
>
> **Remote cache** решает проблему ephemeral CI runners:
>
> ```bash
> docker buildx build \
>   --cache-from type=registry,ref=registry/app:cache \
>   --cache-to type=registry,ref=registry/app:cache,mode=max \
>   -t registry/app:1.0 --push .
> ```
>
> `mode=min` (по умолчанию) экспортирует только слои, попавшие в финальный image; `mode=max` экспортирует и промежуточные stages, поэтому дорогая builder stage переиспользуется. Это стоит больше хранилища и времени загрузки.
>
> Важно: cache mounts **не** входят в `--cache-to`. На свежем runner они пустые, если builder не постоянный.
>
> **Уточняющий вопрос:** *Какой builder нужен для экспорта кэша в registry?* — `docker-container` или подобный, либо default с containerd image store.

> [!question]- 41. Назовите основные векторы container escape.
> Все они сводятся к общему kernel: что-то даёт контейнеру больше доступа, чем предполагала политика.
>
> | Вектор | Hardening |
> |---|---|
> | `--privileged` | Узкие `--cap-add` / `--device` |
> | Смонтированный Docker socket | Daemonless или remote builders |
> | Пути хоста с записью (`/`, `/etc`) | Избегать или монтировать read-only и узко |
> | Широкие capabilities, особенно `CAP_SYS_ADMIN` | `--cap-drop=ALL`, добавлять по одной |
> | `--pid=host`, `--net=host`, `--ipc=host` | Только согласованные исключения |
> | Уязвимости kernel (Dirty COW, Dirty Pipe, баги io_uring) | Патчить хосты, seccomp, gVisor или Kata |
> | Уязвимости runtime (например, runc CVE-2019-5736, CVE-2024-21626) | Патчить runc и containerd |
>
> Большинство реальных инцидентов происходит из-за misconfiguration, а не zero-days. Поэтому admission policy, блокирующая опасные настройки, плюс runtime detection (неожиданные mounts, shells, изменения namespaces) покрывают многое.
>
> Конфигурация уменьшает возможности атакующего, но не убирает риск общего kernel. Для враждебных tenants нужна более сильная граница.
>
> **Уточняющий вопрос:** *Первая защита от CVE в kernel?* — Пропатченный kernel; seccomp помогает, блокируя syscalls, нужные многим эксплойтам.

> [!question]- 42. Почему `CAP_SYS_ADMIN` называют «новым root»?
> Потому что она покрывает огромный и слабо связанный набор привилегированных операций: mount и unmount файловых систем, создание namespaces и вход в них, множество `ioctl` и административных syscalls.
>
> С ней контейнер может суметь перемонтировать защищённые пути на запись или смонтировать иерархию cgroup v1 и злоупотребить `release_agent`, который заставляет kernel выполнить скрипт на **хосте**, когда cgroup пустеет. На практике профиль AppArmor по умолчанию блокирует mounts, поэтому таким цепочкам часто нужно ещё и отключённое confinement, но полагаться на это не стоит.
>
> Default seccomp profile Docker также учитывает capabilities: выдача `SYS_ADMIN` открывает syscalls вроде `mount`, которые раньше фильтровались.
>
> ```bash
> docker run --rm --cap-add=SYS_ADMIN alpine grep Cap /proc/self/status
> capsh --decode=<CapEff value>   # на хосте с инструментами libcap
> ```
>
> На review я отношусь к запросу `SYS_ADMIN` как к запросу `--privileged`: спрашиваю, какая операция падает, и ищу более узкую capability, например `BPF` или `PERFMON` для observability-агентов на новых kernels.
>
> **Уточняющий вопрос:** *Что открывают `--pid=host` и `--ipc=host`?* — Все процессы хоста и shared memory и IPC-объекты хоста.

## Сценарии

> [!question]- 43. Контейнер постоянно перезапускается с exit code 137. Как расследуете?
> 137 означает `SIGKILL`. Выясняю, кто его послал.
>
> 1. **Проверяю состояние:**
>
> ```bash
> docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}} {{.RestartCount}}' app
> dmesg -T | grep -i -E 'oom|killed process'
> docker events --since 1h --filter container=app
> ```
>
> 2. **OOMKilled true или cgroup OOM в логе kernel:** контейнер достиг лимита. Смотрю график памяти. Плавный рост говорит об утечке; всплеск — о большом запросе или batch; мгновенный kill — о лимите ниже стартовых потребностей. Сверяю настройки heap JVM или Node с лимитом, помня о non-heap памяти.
> 3. **Global OOM в `dmesg`:** память закончилась на хосте. Нахожу настоящего потребителя и ставлю лимиты.
> 4. **Нет OOM, есть события `stop`/`kill`:** кто-то или что-то остановил контейнер, а он проигнорировал `SIGTERM`: проверяю PID 1 и обработку сигналов.
> 5. **Под оркестратором:** проверяю провалы liveness probe, которые убивают и перезапускают.
>
> Решение: исправить утечку или задать лимит по измеренному пику с запасом. Простое повышение лимита лишь откладывает утечку.
>
> Профилактика: алерты на приближение памяти к лимиту и на число перезапусков, нагрузочные тесты с production-лимитами.

> [!question]- 44. `docker stop` всегда занимает 10 секунд. Что не так и как исправить?
> Процесс не завершается по `SIGTERM`, поэтому Docker ждёт grace period и шлёт `SIGKILL`.
>
> 1. **Смотрю, что является PID 1:**
>
> ```bash
> docker top app
> docker inspect -f '{{json .Config.Entrypoint}} {{json .Config.Cmd}}' app
> ```
>
> 2. **PID 1 — это `/bin/sh -c ...`:** использована shell-форма, и shell не пересылает сигнал. Перехожу на exec-форму.
> 3. **PID 1 — entrypoint-скрипт:** проверяю, что он заканчивается `exec "$@"`.
> 4. **PID 1 — само приложение:** у него нет обработчика `SIGTERM`, а у PID 1 нет действия по умолчанию. Добавить обработчик, который перестаёт принимать работу, дорабатывает и выходит, или запускать с `--init`.
> 5. **Обработчик есть, но медленный:** draining дольше grace period. Увеличить его (`docker stop -t 30`, `stop_grace_period` в Compose) или ускорить остановку.
> 6. **Между ними process manager** (`npm start`): запускать бинарник напрямую.
>
> Проверка:
>
> ```bash
> time docker stop app
> docker inspect -f '{{.State.ExitCode}}' app   # больше не должно быть 137
> ```
>
> Также проверяю `STOPSIGNAL`: некоторые серверы ожидают `SIGQUIT` для graceful shutdown.

> [!question]- 45. Два контейнера в «одной сети» не резолвят друг друга. Диагностируйте.
> Сначала проверяю само предположение, потому что обычная причина в том, что они не в одной сети.
>
> 1. **Фактическое членство:**
>
> ```bash
> docker inspect web --format '{{json .NetworkSettings.Networks}}'
> docker network ls
> docker network inspect my-net --format '{{json .Containers}}'
> ```
>
> Обращаю внимание на похожие имена: `my-net` и созданная Compose `myproject_default`, или два Compose-проекта, каждый со своей сетью.
>
> 2. **Default bridge?** В нём нет резолвинга имён. Переношу оба в user-defined сеть.
> 3. **DNS plumbing:**
>
> ```bash
> docker exec client cat /etc/resolv.conf     # 127.0.0.11
> docker exec client nslookup web
> ```
>
> 4. **Несовпадение имени:** резолвятся имя контейнера, имя сервиса или `--network-alias`, а не имя image.
> 5. **Имя резолвится, но соединение не проходит:** значит, это не DNS. Проверяю, что сервер слушает `0.0.0.0`, а не `127.0.0.1`, и что используется порт контейнера.
>
> Решение: `docker network connect my-net web` или объявить общую external network в обоих Compose-файлах.
>
> Профилактика: объявлять сети явно с фиксированными именами.

> [!question]- 46. Контейнер работает, но `curl` с хоста на опубликованный порт не проходит. Что проверяете?
> Иду по пути от приложения наружу.
>
> 1. **Работает ли и опубликован ли порт?**
>
> ```bash
> docker ps
> docker port app
> ```
>
> `EXPOSE` в image без `-p` ничего не публикует.
>
> 2. **Слушает ли приложение и на каком адресе?** Самая частая причина — bind на `127.0.0.1` внутри контейнера; NAT-трафик приходит на `eth0`.
>
> ```bash
> docker run --rm --net=container:app nicolaka/netshoot ss -tlnp
> ```
>
> 3. **Верный порт контейнера?** `-p 8080:80` при приложении на 3000 не сработает.
> 4. **Отвечает ли изнутри своего network namespace?** Если да, приложение в порядке, проблема в публикации.
> 5. **Сторона хоста:** занят ли порт `docker-proxy`, не ограничен ли `127.0.0.1`? На месте ли NAT-правила Docker? Reload или flush host firewall может их удалить; перезапуск Docker создаёт их заново.
> 6. **Не проходят только удалённые клиенты:** проверяю cloud firewall rules, правила `DOCKER-USER` на хосте и маршрутизацию.
>
> ```bash
> iptables -t nat -L DOCKER -n
> docker logs app
> ```
>
> Проверяю и пересечение подсетей: Docker bridge с тем же диапазоном, что у VPN или офисной сети, ломает обратный трафик.

> [!question]- 47. Большие передачи по overlay-сети зависают, а ping проходит. Почему?
> Такая картина указывает на MTU. VXLAN добавляет около 50 байт заголовков поверх IPv4. Если MTU underlay 1500, интерфейс контейнера должен быть около 1450 (меньше при шифровании или меньшем underlay, например VPN).
>
> Маленькие пакеты (ping, TCP handshake) проходят. Сегменты полного размера — нет, и если ICMP «fragmentation needed» фильтруется, соединение виснет, часто на TLS handshake или больших ответах.
>
> 1. **Тест с битом don't-fragment:**
>
> ```bash
> ping -M do -s 1422 <peer-container>   # 1422 + 28 = 1450
> ```
>
> 2. **Сравниваю MTU** внутри контейнеров, на bridge и VXLAN-устройстве и на NIC хоста:
>
> ```bash
> ip link show
> tcpdump -ni eth0 udp port 4789
> ```
>
> 3. **Исправляю**, задав MTU сети:
>
> ```bash
> docker network create -d overlay \
>   --opt com.docker.network.driver.mtu=1400 app-net
> ```
>
> Существующие сети нужно пересоздать. Также проверяю, что порты Swarm открыты между хостами: TCP 2377, TCP и UDP 7946, UDP 4789.
>
> Профилактика: при provisioning выводить MTU контейнеров из MTU underlay и включать в сетевые тесты проверку большим payload.

> [!question]- 48. `macvlan` работает на bare metal, но не на cloud VM. Почему?
> `macvlan` даёт каждому контейнеру собственный MAC-адрес на родительском интерфейсе. Виртуальные сети облаков ожидают только MAC и IP, назначенные виртуальной NIC машины, а остальное отбрасывают как защиту от spoofing.
>
> Диагностика:
>
> 1. Из контейнера пытаюсь достучаться до gateway и смотрю на хосте:
>
> ```bash
> tcpdump -eni eth0 arp or icmp
> ```
>
> Кадры уходят с MAC контейнера, но ответы не возвращаются.
>
> 2. Проверяю с другой VM в подсети: до контейнера ничего не доходит.
>
> Помню также обычное поведение Linux: **сам хост** не может общаться со своими macvlan-контейнерами через родительский интерфейс. Это ожидаемо и не связано с облаком.
>
> Варианты:
>
> - Отключение source/destination check помогает в некоторых routed-схемах у некоторых провайдеров, но обычно не заставляет работать неизвестные MAC.
> - `ipvlan` использует MAC родителя, поэтому продвигается дальше, но дополнительные IP всё равно нужно назначить или смаршрутизировать на эту VM в облачной сети.
> - Чаще всего правильный ответ — bridge с опубликованными портами или нативная сеть платформы (например, CNI, выделяющий IP из VPC).
>
> Профилактика: тестировать сетевые схемы на реальной целевой платформе, а не только на разрешающем всё hypervisor.

> [!question]- 49. CI job монтирует `/var/run/docker.sock`, чтобы собирать images. Вас просят это отревьюить.
> Это даёт job root на runner-хосте. Socket — это control API настоящего демона, а не sandbox.
>
> ```bash
> docker run --rm -it --privileged -v /:/hostfs alpine chroot /hostfs sh
> ```
>
> Любой код в job, включая вредоносный install-скрипт зависимости, может это сделать. Оттуда он может читать секреты других jobs и credentials на хосте и закрепиться на runner. Монтирование socket как read-only не помогает: API-запросы всё равно работают.
>
> Альтернативы, от предпочтительных:
>
> | Вариант | Замечание |
> |---|---|
> | Rootless BuildKit или Buildah | Нет root-демона; могут потребоваться особые настройки seccomp/AppArmor или userns |
> | Remote BuildKit через mTLS | Изолированные одноразовые build-хосты; клиент всё равно может выполнять там произвольные сборки |
> | Ephemeral VM на каждый job | Сильная граница, доступ к socket остаётся внутри VM |
>
> Частым ответом был Kaniko, но оригинальный репозиторий Google архивирован в 2025 году, поэтому новую работу на нём я бы не начинал. Privileged `dind` изолирует состояние демона, но не хост.
>
> Временные меры: выделенные runners только для доверенных веток, никаких production credentials на них, частое пересоздание и audit logging.

> [!question]- 50. Rootless `podman run -p 80:80 nginx` падает. Проведите по исправлению.
> Bind падает с `permission denied`; `rootlessport` (bridge-сети) ещё и называет `ip_unprivileged_port_start`, а pasta, используемый по умолчанию, сообщает свою ошибку bind.
>
> 1. **Подтверждаю причину.** `podman run -p 8080:80 nginx` работает, значит image и контейнер в порядке; падает только bind на стороне хоста.
> 2. **Почему:** port forwarder, делающий bind на хосте, — непривилегированный процесс, а kernel резервирует порты ниже `net.ipv4.ip_unprivileged_port_start` (по умолчанию 1024).
> 3. **Варианты:**
>
> ```bash
> # A: понизить порог для всего хоста
> sudo sysctl net.ipv4.ip_unprivileged_port_start=80
> echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee /etc/sysctl.d/99-ports.conf
> ```
>
> - **A** влияет на всех пользователей хоста; на общих машинах это нужно взвесить.
> - **B (rootless Docker):** `sudo setcap cap_net_bind_service=ep $(which rootlesskit)`, затем перезапустить rootless-демон. К Podman это не относится: он использует собственный `rootlessport` или pasta. Обновление пакета может снять capability.
> - **C:** опубликовать 8080 и поставить перед ним на порту 80 load balancer, reverse proxy или firewall redirect.
>
> По возможности выбрал бы C. Чего я не стал бы делать — переходить на rootful или `--privileged`: это выбрасывает саму причину использования rootless.

> [!question]- 51. arm64 image прошёл CI, но crash-loop на настоящих arm64-узлах. Как подходите?
> «Собран под обе архитектуры» — не то же, что «проверен на обеих».
>
> 1. **Читаю ошибку:**
>    - `exec format error`: бинарник не той архитектуры, например amd64-бинарник, скачанный по захардкоженному URL в arm64 image.
>    - `Cannot find module` или ошибки символов: нативная зависимость отсутствует или собрана под другие libc или архитектуру.
>    - Segfault или `illegal instruction`: предположения о функциях CPU, баги memory ordering или размер страницы (некоторые arm64 kernels используют страницы 64 KB).
> 2. **Подтверждаю, что реально запущено:** сравниваю image digest в pod с тем, что тестировал CI, и проверяю бинарники командой `file`.
> 3. **Воспроизвожу на настоящем arm64-железе** с тем же digest.
> 4. **Отделяю архитектуру от libc:** использую одно семейство base image на amd64 и arm64. Сбой, следующий за Alpine (musl) против Debian (glibc), — проблема libc.
> 5. **Смотрю на путь CI:** QEMU скрывает различия в тайминге, memory ordering и функциях CPU; cross-compiled бинарники вообще не запускались.
>
> Исправление: поправить зависимость или логику скачивания (использовать `TARGETARCH`) и добавить нативную arm64 test stage обязательным gate перед публикацией tag.
>
> Профилактика: сначала canary новой архитектуры на небольшом node pool.

> [!question]- 52. Сборка image в CI занимает 12 минут даже при изменении одной строки. Как ускорить?
> Сначала измеряю:
>
> ```bash
> docker buildx build --progress=plain . 2>&1 | tee build.log
> grep -E 'CACHED|DONE' build.log
> ```
>
> 1. **Ничего не `CACHED`:** на ephemeral runners нет локального кэша. Добавить `--cache-from`/`--cache-to type=registry,mode=max` или использовать постоянный builder.
> 2. **Кэш ломается на установке зависимостей:** исправить порядок, чтобы манифесты копировались и устанавливались до исходников.
> 3. **Кэш неожиданно ломается на `COPY . .`:** context меняется при каждом запуске: `.git`, сгенерированные файлы, timestamps. Добавить `.dockerignore`:
>
> ```
> .git
> node_modules
> dist/
> *.log
> .env
> ```
>
> 4. **Ранняя инвалидация из-за build args:** commit SHA или дата сборки, объявленные в начале и использованные в `RUN`, ломают всё ниже. Перенести в конец.
> 5. **Медленна сама установка:** добавить cache mounts и близкий package mirror.
> 6. **Эмулируемая arm64-ветка:** cross-compile или native builders.
> 7. **Большой context или image:** проверить время передачи и экспорта; использовать multi-stage builds.
>
> Профилактика: отслеживать длительность сборки и ревьюить изменения Dockerfile на влияние на кэш.

> [!question]- 53. Image вырос с 200 MB до 2 GB. Как найти и исправить причину?
> 1. **Найти тяжёлый слой:**
>
> ```bash
> docker image history --no-trunc myimage
> docker history myimage --format '{{.Size}}\t{{.CreatedBy}}'
> ```
>
> Затем изучить файлы через `dive` или распаковав вывод `docker save`.
>
> 2. **Типичные причины и решения:**
>    - Build context скопирован целиком (`.git`, датасеты, `node_modules`): добавить `.dockerignore`, копировать конкретные пути.
>    - Build-инструменты и dev-зависимости в runtime image: multi-stage, `npm ci --omit=dev`.
>    - Кэши пакетов: чистить в том же `RUN`, например `rm -rf /var/lib/apt/lists/*`, `pip --no-cache-dir`, или использовать cache mounts.
>    - Удаление или `chown -R` в позднем слое: удаление не освобождает место, а `chown` дублирует каждый файл. Использовать `COPY --chown`.
>    - Base image сменился со slim на full: вернуть.
> 3. **Проверить** размер и что приложение всё ещё работает, так как агрессивное урезание может убрать CA certificates, timezone data или shared libraries.
> 4. **Проверить history на секреты:** если скопирован весь context, могли уехать `.env` или ключи. Ротировать их.
>
> Профилактика: бюджет размера image в CI и review слоёв при изменении base image или Dockerfile.

> [!question]- 54. Вы удалили и пересоздали стек с базой, а старые данные на месте. Объясните.
> Named volumes переживают контейнеры и images. `docker rm`, `docker rmi` и `docker compose down` оставляют их.
>
> 1. **Смотрю:**
>
> ```bash
> docker volume ls
> docker inspect db --format '{{json .Mounts}}'
> docker volume inspect myproject_dbdata
> ```
>
> Compose добавляет к именам volumes префикс с именем проекта, поэтому тот же проект подключает тот же volume.
>
> 2. **Побочный эффект:** официальный image PostgreSQL выполняет инициализацию только на пустом data directory. Изменение `POSTGRES_PASSWORD` или init-скриптов не действует на существующий volume, что выглядит как «мой конфиг игнорируется».
> 3. **Если сброс действительно нужен**, а данные не жалко или есть backup:
>
> ```bash
> docker compose down -v
> # или: docker volume rm myproject_dbdata
> ```
>
> `-v` удаляет named volumes, объявленные в файле, и anonymous. Это необратимо.
>
> 4. **Если данные должны остаться:** менять пароль внутри базы, а изменения схемы применять миграциями.
>
> Бывает и обратный сюрприз: переименование каталога проекта меняет префикс, появляется новый пустой volume, и данные будто пропали, хотя старый volume на месте.
