# Глубокое погружение: hardening безопасности Kafka

Kafka поставляется **открытой по умолчанию**: стоковый брокер слушает на `PLAINTEXT://:9092`, никого
не аутентифицирует и разрешает всё. Hardening — это наложение четырёх независимых слоёв: шифрования
транспорта, аутентификации, авторизации и квот на ресурсы — каждый из которых можно включить
без остальных. Общие модели см. в `11-security` (TLS, PKI) и `18-identity-access`
(principals, RBAC); этот файл разбирает специфичную для Kafka механику.

---

## Четыре слоя

```
                 +-------------------------------------------------+
   client  --->  | 1. TRANSPORT   TLS: is the wire encrypted?       |
                 |                security.protocol                 |
                 +-------------------------------------------------+
                 | 2. AUTHN       Who are you?                      |
                 |                mTLS cert DN  |  SASL mechanism   |
                 |                -> KafkaPrincipal "User:alice"    |
                 +-------------------------------------------------+
                 | 3. AUTHZ       May User:alice do X on Y?         |
                 |                Authorizer + ACLs                 |
                 +-------------------------------------------------+
                 | 4. QUOTAS      How much may User:alice consume?  |
                 |                byte rate / request percentage    |
                 +-------------------------------------------------+
                 |     BROKER: log segments on disk (layer 5:       |
                 |     encryption at rest — NOT a Kafka feature)    |
                 +-------------------------------------------------+
```

- **Слои ортогональны** — можно запустить SASL поверх PLAINTEXT (аутентифицировано, но не зашифровано)
  или TLS без клиентской аутентификации (зашифровано, но анонимно). Оба варианта встречаются в реальных
  инсталляциях, и оба обычно являются ошибкой.
- **Аутентификация порождает `KafkaPrincipal`** — пару `(type, name)`, почти всегда
  `User:<something>`. Всё в слоях 3 и 4 завязано на эту строку.
- **Anonymous — это настоящий principal** — неаутентифицированное соединение на `PLAINTEXT`-listener'е
  получает `User:ANONYMOUS`, и ACL могут с ним совпадать. Иногда это полезно во время миграции.

**Подводный камень:** включение TLS **не** включает аутентификацию. `ssl.client.auth` по умолчанию равен
`none`, поэтому listener `SSL://` шифрует канал, а затем присваивает соединению
`User:ANONYMOUS`. Команды регулярно выпускают «защищённые» кластеры, которые зашифрованы и открыты настежь.

---

## Матрица `security.protocol`

| `security.protocol` | Канал зашифрован | Чем аутентифицируется | Типичное применение |
|---|---|---|---|
| `PLAINTEXT` | Нет | Никем (`User:ANONYMOUS`) | Только dev; inter-broker в полностью изолированной сети |
| `SSL` | Да | DN mTLS-сертификата, **только если** `ssl.client.auth=required` | Service-to-service там, где сертификаты уже есть |
| `SASL_PLAINTEXT` | **Нет** | SASL-механизм | Kerberos в доверенной LAN; **никогда** с `PLAIN` |
| `SASL_SSL` | Да | SASL-механизм | **Рекомендация по умолчанию** для production |

> **Ключевая мысль:** `SASL_PLAINTEXT` + `PLAIN` передаёт пароль по сети открытым текстом. То, что
> механизм называется `PLAIN`, а протокол — `PLAINTEXT`, — два независимых факта,
> и их сочетание — самая распространённая катастрофическая ошибка конфигурации Kafka.

Брокер может открывать несколько listener'ов одновременно, каждый со своим протоколом — именно этот
механизм делает возможной миграцию без простоя.

```properties
listeners=INTERNAL://0.0.0.0:9092,EXTERNAL://0.0.0.0:9093,CONTROLLER://0.0.0.0:9094
advertised.listeners=INTERNAL://b1.internal:9092,EXTERNAL://kafka.example.com:9093
listener.security.protocol.map=INTERNAL:SASL_SSL,EXTERNAL:SASL_SSL,CONTROLLER:SASL_SSL
inter.broker.listener.name=INTERNAL
controller.listener.names=CONTROLLER
```

**Подводный камень:** `advertised.listeners` — это то, к чему клиенты реально подключаются после bootstrap. Если там
объявлено внутреннее DNS-имя, которое внешние клиенты не могут разрезолвить, bootstrap проходит, а
каждый последующий produce/fetch падает с `TimeoutException` — сбой выглядит как
сетевая проблема, а на деле это ошибка конфига в одну строку.

---

## TLS: keystore, truststore, проверка hostname

| Хранилище | Содержит | Кому нужно |
|---|---|---|
| **Keystore** | Приватный ключ этого узла + его подписанный сертификат | Брокеру всегда; клиенту только для mTLS |
| **Truststore** | CA-сертификат(ы) для проверки *другой стороны* | Клиенту всегда; брокеру только для mTLS |

```bash
# 1. Ключ брокера + CSR
keytool -genkey -keystore broker1.keystore.jks -alias broker1 -keyalg RSA -keysize 4096 \
  -validity 365 -storepass "$KS_PASS" -keypass "$KEY_PASS" \
  -dname "CN=b1.internal,OU=platform,O=Example,L=Berlin,C=DE" \
  -ext "SAN=dns:b1.internal,dns:kafka.example.com"

keytool -certreq -keystore broker1.keystore.jks -alias broker1 -file b1.csr -storepass "$KS_PASS" \
  -ext "SAN=dns:b1.internal,dns:kafka.example.com"    # повторите: CSR его не наследует, а CA обязан скопировать

# 2. Подписать внутренним CA, затем импортировать CA + подписанный сертификат (СНАЧАЛА CA, порядок важен)
keytool -import -keystore broker1.keystore.jks -alias CARoot -file ca-cert -storepass "$KS_PASS" -noprompt
keytool -import -keystore broker1.keystore.jks -alias broker1 -file b1-signed.crt -storepass "$KS_PASS"

# 3. Truststore: только CA
keytool -import -keystore client.truststore.jks -alias CARoot -file ca-cert -storepass "$TS_PASS" -noprompt
```

```properties
ssl.keystore.location=/etc/kafka/ssl/broker1.keystore.jks
ssl.keystore.password=${KS_PASS}
ssl.key.password=${KEY_PASS}
ssl.truststore.location=/etc/kafka/ssl/truststore.jks
ssl.truststore.password=${TS_PASS}
ssl.client.auth=required
ssl.enabled.protocols=TLSv1.3,TLSv1.2
ssl.endpoint.identification.algorithm=https
```

- **`ssl.endpoint.identification.algorithm=https`** — значение по умолчанию начиная с 2.0. Сверяет
  объявленный hostname брокера с SAN сертификата. Пустая строка отключает
  проверку hostname и снова открывает возможность MITM.
- **SAN, а не CN** — современные TLS-стеки игнорируют `CN` при сопоставлении hostname. Сертификат с правильным
  `CN` и без `SAN` не пройдёт проверку.
- **`ssl.keystore.type=PEM`** (2.7+) позволяет задать `ssl.keystore.key` / `ssl.keystore.certificate.chain`
  inline, что полностью убирает возню с JKS из workflow с секретами Kubernetes.

**Подводный камень:** истечение сертификата — это одновременный отказ всего кластера. Обычно всем брокерам
выпускают сертификаты в один день с одинаковым сроком действия, так что истекают они тоже в один день. Настройте
алерт на долю неудачных аутентификаций `kafka.server:type=socket-server-metrics` **и** на `notAfter`
сертификата из отдельного exporter'а — сам брокер вас не предупредит.

---

## SASL-механизмы

| Механизм | Credential | Где хранится | Ротация | Когда подходит |
|---|---|---|---|---|
| `PLAIN` | username/password | **Статический JAAS-файл на каждом брокере** | Рестарт/roll брокера | Никогда, кроме bootstrap-шага. Нельзя добавить пользователя без roll'а |
| `SCRAM-SHA-256` / `SCRAM-SHA-512` | хэш пароля с солью | Метаданные кластера (KRaft) / ZK (legacy) | **На лету, без рестарта** | Выбор по умолчанию, когда нет корпоративного IdP |
| `GSSAPI` (Kerberos) | keytab + principal | KDC | Управляется KDC | Есть инфраструктура AD/Kerberos; самая глубокая enterprise-интеграция |
| `OAUTHBEARER` | JWT от OIDC IdP | Внешний IdP | TTL токена (минуты) | Cloud-native окружения с имеющимся IdP; короткоживущие credentials |

```properties
# Брокер: включаем механизмы для каждого listener'а
sasl.enabled.mechanisms=SCRAM-SHA-512
sasl.mechanism.inter.broker.protocol=SCRAM-SHA-512
listener.name.external.scram-sha-512.sasl.jaas.config=\
  org.apache.kafka.common.security.scram.ScramLoginModule required \
  username="kafka-broker" password="${BROKER_PASS}";
```

```bash
# SCRAM-credentials живут в кластере, а не в файле — пользователя можно добавить без рестарта
kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --alter --entity-type users --entity-name payments-producer \
  --add-config 'SCRAM-SHA-512=[iterations=8192,password=<secret>]'

kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --describe --entity-type users --entity-name payments-producer
# SCRAM credential configs for user-principal 'payments-producer' are
#   SCRAM-SHA-512=salt=...,stored_key=...,server_key=...,iterations=8192

# Проблема курицы и яйца при bootstrap KRaft: первого SCRAM-пользователя задают при format
kafka-storage.sh format -t "$CLUSTER_ID" -c server.properties \
  --add-scram 'SCRAM-SHA-512=[name=admin,password=<secret>]'
```

```properties
# Клиент (SCRAM поверх TLS)
security.protocol=SASL_SSL
sasl.mechanism=SCRAM-SHA-512
sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required \
  username="payments-producer" password="<secret>";
ssl.truststore.location=/etc/kafka/ssl/truststore.jks
ssl.truststore.password=${TS_PASS}
```

**Подводный камень:** `SCRAM`-credentials, созданные, пока кластер работал на ZooKeeper, лежат в znode'ах ZK.
In-place миграция ZK→KRaft копирует их в metadata log, а переезд на заново построенный
KRaft-кластер (с зеркалированием данных) — нет: пересоздайте там всех пользователей, иначе все клиенты
при переключении перестанут проходить аутентификацию.

---

## Извлечение principal из DN сертификата

При mTLS principal по умолчанию — это **весь** subject DN в форме RFC2253:

```
Cert subject: CN=payments-producer, OU=platform, O=Example, L=Berlin, C=DE
Default principal: User:CN=payments-producer,OU=platform,O=Example,L=Berlin,C=DE
```

Писать ACL на полный DN — хрупко: перевыпуск сертификата с `OU=payments` вместо
`OU=platform` молча обесценивает все ACL. Сведите DN к короткому имени через `ssl.principal.mapping.rules`
(KIP-371):

```properties
ssl.principal.mapping.rules=RULE:^CN=([^,]+),OU=platform.*$/$1/L,RULE:^CN=([^,]+).*$/$1/,DEFAULT
```

| Токен | Значение |
|---|---|
| `RULE:^pattern$/replacement/` | Regex по DN; побеждает первое совпавшее правило |
| Суффикс `/L` | Привести результат к нижнему регистру (`/U` — к верхнему) |
| `DEFAULT` | Если ни одно правило не совпало, использовать полный DN |

```bash
# Проверить, что брокер реально получил — principal печатается в логе authorizer'а
grep "Principal = User:" /var/log/kafka/kafka-authorizer.log | tail -5
# Principal = User:payments-producer is Allowed Operation = Write from host = 10.2.4.19
#   on resource = Topic:LITERAL:payments.events for request = Produce with resourceRefCount = 1
```

**Подводный камень:** порядок правил важен, а валидации нет. Широкое правило, стоящее первым, перекрывает
все последующие, и единственный симптом — `TopicAuthorizationException` у клиентов, чьи сертификаты
вы считаете правильными. Всегда сверяйте полученный principal в логе authorizer'а, прежде чем
писать ACL.

---

## Авторизация: модель ACL

ACL binding — это кортеж из 7 элементов:

```
(principal, host, operation, permissionType, resourceType, resourceName, patternType)
 User:alice    *     Write        ALLOW           TOPIC       payments.*      PREFIXED
```

| Тип ресурса | Значимые операции | Кому нужно |
|---|---|---|
| `Topic` | `Read`, `Write`, `Describe`, `Create`, `Delete`, `Alter`, `DescribeConfigs` | Producer'ы, consumer'ы |
| `Group` | `Read`, `Describe`, `Delete` | Любой consumer в группе |
| `Cluster` | `ClusterAction`, `Create`, `Alter`, `Describe`, `IdempotentWrite` | Брокеры, админы |
| `TransactionalId` | `Write`, `Describe` | Транзакционные producer'ы, Streams EOS |
| `DelegationToken` | `Describe` | Клиенты на токенах |

```bash
# Producer: Write на топик. (Describe неявно выдаётся вместе с Write.)
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --add --allow-principal User:payments-producer \
  --operation Write --topic payments.events

# Consumer: Read на топик И Read на consumer group — нужны оба
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --add --allow-principal User:ledger-consumer \
  --operation Read --topic payments.events --group ledger-service

# Префиксный grant на целый домен
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --add --allow-principal User:payments-producer \
  --operation Write --resource-pattern-type prefixed --topic payments.

# Транзакционный producer / Kafka Streams EOS
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --add --allow-principal User:settlement-streams \
  --operation Write --operation Describe --transactional-id settlement- \
  --resource-pattern-type prefixed

kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties --list --topic payments.events
```

```properties
# KRaft
authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
# Эквивалент эпохи ZooKeeper: kafka.security.authorizer.AclAuthorizer

allow.everyone.if.no.acl.found=false
super.users=User:admin;User:kafka-broker
```

- **`Describe` подразумевается** — выдача `Read`, `Write`, `Alter` или `Delete` на ресурс
  неявно даёт `Describe`. `DescribeConfigs` подразумевается при `AlterConfigs`.
- **`DENY` сильнее `ALLOW`** — порядок вычисления: если есть хоть один подходящий DENY — отказ; иначе если есть
  подходящий ALLOW — разрешить; иначе решает `allow.everyone.if.no.acl.found`.
- **Consumer'ам нужны два grant'а** — забытый `--group` — самый частый баг с ACL, и проявляется он
  как `GroupAuthorizationException`, а не как ошибка топика.
- **`super.users` полностью обходит authorizer** — ни проверки ACL, ни следа отказа в аудите.
  Держите там только principal брокеров и break-glass админа.

> **Ключевая мысль:** `allow.everyone.if.no.acl.found=true` — это настройка «для безопасной миграции», которая
> становится постоянной. Она означает, что *ресурс без единого ACL открыт всему миру*, — поэтому добавление первого
> ACL на топик мгновенно отрезает всех клиентов, которые раньше им пользовались. Команды переключают её в
> `true`, чтобы прекратить поломки, и никогда не возвращают обратно, оставляя кластер, где авторизация
> есть только у тех топиков, которые кто-то не забыл защитить.

**Подводный камень:** изменения ACL распространяются по брокерам асинхронно (через metadata log под KRaft,
а до этого — через ZK watch'и). Клиент, повторивший запрос сразу после `kafka-acls.sh --add`, ещё секунду-две
может получать отказ. Автоматизация, которая добавляет ACL и на следующей строке проверяет доступ,
нестабильна по построению.

---

## Квоты как защита от noisy neighbour

Квоты — это ограничение, а не авторизация: они throttle'ят principal, которому что-то *разрешено*,
но который делает этого слишком много.

| Конфиг квоты | Единица | Что контролирует |
|---|---|---|
| `producer_byte_rate` | bytes/sec/broker | Входящую полосу produce |
| `consumer_byte_rate` | bytes/sec/broker | Исходящую полосу fetch |
| `request_percentage` | % времени одного потока (I/O и network threads) | Долю CPU (штормы метаданных, мелкие запросы) |
| `controller_mutation_rate` | мутаций topic-partition/сек | Неконтролируемое создание топиков/партиций |

```bash
# 20 MB/s produce, 50 MB/s consume, 200% request time (то есть 2 полных потока)
kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --alter --entity-type users --entity-name batch-loader \
  --add-config 'producer_byte_rate=20971520,consumer_byte_rate=52428800,request_percentage=200'

# Дефолт по всему кластеру для всех, у кого нет собственной квоты
kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --alter --entity-type users --entity-default --add-config 'producer_byte_rate=10485760'

kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --describe --entity-type users --entity-name batch-loader
```

- **Квоты действуют на брокер, а не на кластер** — квота 20 MB/s в кластере из 6 брокеров допускает
  до 120 MB/s суммарно. При расчёте делите на число брокеров.
- **Ограничение реализуется задержкой ответа**, а не ошибкой. Брокер держит ответ в очереди
  purgatory; клиент видит задержку, а не сбой. Следите за клиентскими `produce-throttle-time-avg` и
  `fetch-throttle-time-avg`, иначе симптомы останутся невидимыми.
- **Спасает именно `request_percentage`** — байтовые квоты бессильны против клиента,
  шлющего 50 000 metadata-запросов/сек, а именно так на деле выглядит большинство инцидентов
  с noisy neighbour.

**Подводный камень:** `request_percentage=100` означает один полный поток, а не 100% брокера. Общая ёмкость —
`(num.io.threads + num.network.threads) × 100`%: при 16 I/O и 8 network threads это 2400. Установив
`request_percentage=100` в уверенности, что это «без ограничений», вы зажимаете группу клиентов до 1/24 от неё.

---

## Шифрование at rest и аудит-логирование

**Нативного шифрования at rest в Kafka нет.** Варианты, в порядке распространённости:

| Подход | От чего защищает | Стоимость | Примечание |
|---|---|---|---|
| Шифрование тома (LUKS/dm-crypt, EBS/PD encryption) | Кража диска, списанные носители | ~0 | **Ответ по умолчанию.** Прозрачно; zero-copy сохраняется |
| На уровне файловой системы (fscrypt) | То же, по директориям | ~0 | Сложность редко оправдана по сравнению с уровнем тома |
| Envelope encryption на уровне приложения | Компрометация брокера, чтение сегментов лога инсайдером | Высокая — ломает ключи compaction, если ключи шифруются, ломает zero-copy, убивает коэффициент сжатия | Только там, где регулятор требует считать брокер недоверенным |

- **Шифрование тома не защищает от скомпрометированного брокера** — брокер читает
  открытый текст из смонтированной файловой системы. Если модель угроз — «оператор не должен читать
  payload'ы», работает только шифрование на уровне приложения.
- **Шифруйте значения, но никогда не ключи** — шифрование ключей уничтожает детерминизм партиционирования и log
  compaction (см. `log-compaction-internals.deep-dive.md`).

Аудит-логирование тоже не является полноценной функцией: authorizer пишет в выделенный log4j
logger, который по умолчанию стоит на `INFO` и фиксирует отказы; разрешённые решения пишутся на `DEBUG`.

```properties
# log4j.properties (синтаксис 3.x; в 4.x — log4j2.yaml) — поднимите до DEBUG, чтобы фиксировать и РАЗРЕШЁННЫЕ решения
log4j.logger.kafka.authorizer.logger=DEBUG, authorizerAppender
log4j.additivity.kafka.authorizer.logger=false
```

```
Principal = User:ledger-consumer is Allowed Operation = Read from host = 10.2.7.33
  on resource = Topic:LITERAL:payments.events for request = Fetch with resourceRefCount = 1
Principal = User:rogue-app is Denied Operation = Write from host = 10.2.9.4
  on resource = Topic:LITERAL:payments.events for request = Produce with resourceRefCount = 1
```

**Подводный камень:** `DEBUG` на logger'е authorizer'а пишет строку **на каждый авторизованный запрос**, а не на
соединение. На брокере с 50 000 req/s это 50 000 строк лога в секунду — достаточно, чтобы забить диск
и вывести брокер из строя. Отказы аудируйте на `INFO` постоянно; `DEBUG` включайте только на
ограниченные окна и никогда — не проверив сначала объём логов.

---

## Разобранный пример: PLAINTEXT → SASL_SSL без простоя

**Исходное состояние:** 6 брокеров, один listener `PLAINTEXT://:9092`, нет authorizer'а, ~140 клиентских
приложений, принадлежащих 23 командам. **Цель:** `SASL_SSL` + SCRAM-SHA-512 + принудительные ACL, без
простоя producer'ов и consumer'ов, без big-bang переключения.

Вся процедура держится на одном факте: **брокер может обслуживать несколько listener'ов одновременно**,
поэтому старые и новые клиенты сосуществуют, пока команды мигрируют по своему графику.

### Фаза 1 — добавить защищённый listener (rolling restart, без влияния на клиентов)

```properties
# server.properties — PLAINTEXT остаётся ровно таким, как был
listeners=PLAINTEXT://0.0.0.0:9092,SECURE://0.0.0.0:9093
advertised.listeners=PLAINTEXT://b1.internal:9092,SECURE://b1.internal:9093
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,SECURE:SASL_SSL
inter.broker.listener.name=PLAINTEXT          # пока без изменений — критично

sasl.enabled.mechanisms=SCRAM-SHA-512
listener.name.secure.sasl.enabled.mechanisms=SCRAM-SHA-512
listener.name.secure.scram-sha-512.sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required username="kafka-broker" password="${BROKER_PASS}";
ssl.keystore.location=/etc/kafka/ssl/broker.keystore.jks
ssl.truststore.location=/etc/kafka/ssl/truststore.jks
ssl.client.auth=none                          # authn делает SASL; mTLS не требуется
```

```bash
# Катим по одному брокеру, каждый раз дожидаясь возврата URP к 0
for b in 1 2 3 4 5 6; do
  systemctl restart kafka@$b
  until [ "$(kafka-topics.sh --bootstrap-server b1:9092 \
       --describe --under-replicated-partitions | wc -l)" -eq 0 ]; do sleep 10; done
done

kafka-broker-api-versions.sh --bootstrap-server b1:9093 \
  --command-config admin.properties | head -1     # нужен SCRAM-пользователь admin; 4.4+: kafka-cluster.sh api-versions
# b1.internal:9093 (id: 1 rack: eu-central-1a) -> (
```

### Фаза 2 — создать credentials и ACL *до* включения принуждения

```bash
for app in kafka-broker payments-producer ledger-consumer risk-streams; do
  kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type users --entity-name "$app" \
    --add-config "SCRAM-SHA-512=[password=$(vault kv get -field=pw secret/kafka/$app)]"
done

kafka-acls.sh --bootstrap-server b1:9092 --add --allow-principal User:ledger-consumer \
  --operation Read --topic payments.events --group ledger-service
```

Authorizer **ещё не включён**, поэтому ACL — это инертные данные. Так сделано намеренно: можно собрать
полный набор ACL и отревьюить его без малейшего шанса сломать трафик.

### Фаза 3 — включить authorizer в permissive-режиме

```properties
authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
allow.everyone.if.no.acl.found=true     # ВРЕМЕННО — это permissive-окно
super.users=User:ANONYMOUS;User:kafka-broker
# отказы уже логируются на INFO конфигом log4j по умолчанию
```

`User:ANONYMOUS` в роли super user гарантирует, что все legacy PLAINTEXT-клиенты продолжают работать безусловно.
`allow.everyone.if.no.acl.found=true` открывает только ресурсы без ACL; на ресурсах с ACL неперечисленные аутентифицированные пользователи получают отказ. Обе настройки убираются в фазе 5.

### Фаза 4 — мигрировать клиентов, измерять, догонять отстающих

```bash
# Кто ещё на незащищённом порту? Это метрика burndown миграции.
ss -tn 'sport = :9092' | awk 'NR>1 {split($5,a,":"); print a[1]}' | sort | uniq -c | sort -rn
#  412 10.2.4.19
#   88 10.2.7.33
#    3 10.2.11.7     <- отстающий, у которого нет владельца
```

| Неделя | Приложений на :9093 | Соединений на :9092 | Действие |
|---|---|---|---|
| 0 | 0 | ~3,100 | Listener запущен, credentials заведены |
| 2 | 46 | ~2,050 | Первыми мигрированы сервисы платформенной команды |
| 5 | 121 | ~390 | Командам объявлен дедлайн |
| 7 | 138 | 11 | Два бесхозных batch job'а найдены по source IP |
| 8 | 140 | 0 | Gate пройден |

### Фаза 5 — переключить inter-broker, затем закрыть дверь

```properties
inter.broker.listener.name=SECURE
sasl.mechanism.inter.broker.protocol=SCRAM-SHA-512
```

Прокатите все шесть брокеров. **Только после того как каждый брокер перевёл inter-broker трафик на `SECURE`,**
убирайте старый listener:

```properties
listeners=SECURE://0.0.0.0:9093
advertised.listeners=SECURE://b1.internal:9093
listener.security.protocol.map=SECURE:SASL_SSL
allow.everyone.if.no.acl.found=false
super.users=User:kafka-broker;User:break-glass-admin
```

```bash
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties --list | wc -l
# 847
grep "is Denied" /var/log/kafka/kafka-authorizer.log | wc -l
# 0
```

### Что даёт такой порядок

| Шаг | Обратимо? | Почему порядок обязателен |
|---|---|---|
| Добавить listener | Да, мгновенно | От него пока ничего не зависит |
| Создать ACL | Да | Инертны без authorizer'а |
| Authorizer в permissive-режиме | Да (вернуть пустой класс + roll) | Ресурсы без ACL остаются открытыми; ресурсы с ACL уже отказывают неперечисленным, поэтому сначала полностью выполните фазу 2 |
| Переключить inter-broker | Да, но нужен полный roll | Переключение до того, как все брокеры открыли `SECURE`, расколет кластер |
| Удалить PLAINTEXT | **Нет** — отстающие сломаются | Обязательно gate по нулевому числу соединений |

> **Ключевая мысль:** единственный необратимый шаг — последний, и он закрыт gate'ом по *измеренному*
> факту (ноль соединений на :9092), а не по дате или заверению команды. Каждая миграция,
> вызвавшая сбой, удаляла старый listener по расписанию, а не по замеру.

**Подводный камень:** переключение `inter.broker.listener.name` на `SECURE` на брокере 1 до того, как брокеры 2–6
перезапущены с объявленным listener'ом `SECURE`, даёт частичный раскол кластера: брокер 1
не может реплицировать с пиров, которые не слушают там, где он теперь ожидает. Listener должен существовать
везде (фаза 1, прокатана полностью), прежде чем его для чего-либо использовать (фаза 5). Никогда не объединяйте
эти два изменения конфига в один roll.

---

## Связанное

- `11-security` — PKI, жизненный цикл сертификатов, threat modelling
- `18-identity-access` — проектирование principal'ов, least privilege, паттерны ротации credentials
- `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md` —
  транзакционный API, ACL на `TransactionalId` которого описаны выше
- `kafka-troubleshooting-playbook.deep-dive.md` — диагностика `TopicAuthorizationException`,
  `GroupAuthorizationException` и сбоев SASL handshake
