# Собеседование: AWS

Нажмите на вопрос, чтобы увидеть ответ. Сначала ответьте вслух.

Источник: [`aws.md`](../03-cloud-aws/aws.md)

---

## Разминка

> [!question]- 1. Почему используют много AWS accounts, а не один?
> Account — самая сильная граница изоляции, которую даёт AWS. IAM namespace, service quotas и счёт заканчиваются на границе account.
>
> - **Blast radius:** украденные credentials или неудачная wildcard policy затрагивают только один account.
> - **Квоты:** разогнавшийся dev job не исчерпает production Lambda concurrency или vCPU.
> - **Затраты:** account ID — измерение затрат, которое невозможно забыть протегировать.
> - **Compliance:** регулируемый scope остаётся в отдельных accounts.
>
> Обычная гранулярность — один account на workload на окружение, сгруппированные в OU внутри AWS Organizations. Цена: каждому account нужен baseline (логирование, guardrails, identity, сеть), поэтому его автоматизируют через landing zone.
>
> **Уточняющий вопрос:** *Что запускают в management account?* — Как можно меньше: управление организацией и биллинг. SCP его не ограничивают.

> [!question]- 2. Чем IAM user отличается от IAM role?
> User — долгоживущая identity с паролем или access keys. Role — identity, которую принимают (assume), чтобы получить временные credentials из STS.
>
> | | User | Role |
> |---|---|---|
> | Credentials | Долгоживущие | Временные, от 15 мин до 12 ч |
> | Кто использует | Break-glass, legacy-инструменты | Workloads, cross-account, SSO, CI |
>
> У роли две стороны политик: **trust policy** определяет, кто может её принять, а **permission policies** — что может делать сессия.
>
> Везде предпочитайте роли: люди входят через IAM Identity Center, workloads используют instance profiles, task roles или EKS identity, CI — OIDC federation. Утёкшие долгоживущие ключи — одна из самых частых причин компрометации.
>
> **Уточняющий вопрос:** *Что такое role chaining?* — Принятие роли из сессии другой роли. Новая сессия ограничена 1 часом.

> [!question]- 3. Что делает subnet публичной или приватной?
> Только route table. Subnet публичная, когда в её таблице есть маршрут `0.0.0.0/0` на Internet Gateway.
>
> Чтобы instance в публичной subnet был доступен, ему ещё нужен public или Elastic IP и разрешающие правила security group и NACL. У приватной subnet нет маршрута на IGW; исходящий IPv4 в интернет идёт через NAT Gateway, который стоит в публичной subnet.
>
> Типичная схема: load balancers и NAT gateways в публичных subnets; серверы приложений, nodes и базы — в приватных, минимум в трёх AZ. Каждая subnet живёт ровно в одной AZ, и AWS резервирует в каждой 5 адресов.
>
> **Подвох:** subnets без явной ассоциации используют **main** route table. Если туда добавить маршрут на IGW, каждая новая subnet по умолчанию станет публичной.

> [!question]- 4. Сравните security groups и network ACLs.
> Security group — stateful firewall на сетевом интерфейсе. NACL — stateless firewall на subnet.
>
> | | Security group | NACL |
> |---|---|---|
> | Область | ENI | Subnet |
> | State | Обратный трафик разрешён автоматически | Для обратного трафика нужно отдельное правило |
> | Правила | Только allow | Allow и deny |
> | Оценка | Все правила вместе | По номерам, первое совпадение выигрывает |
> | Ссылки | CIDR, prefix list, другая SG | Только CIDR |
>
> Security groups — основной контроль, NACL — грубые запреты на уровне subnet, например блокировка CIDR.
>
> **Подвох:** в custom NACL нужно разрешить ephemeral ports (обычно 1024-65535) для обратного трафика. Если забыть, соединения уходят в timeout, хотя security groups выглядят правильно.

> [!question]- 5. Когда выбрать ALB, а когда NLB?
> ALB работает на layer 7 (HTTP, HTTPS, gRPC, WebSocket). NLB — на layer 4 (TCP, UDP, TLS).
>
> - **ALB:** маршрутизация по host, path и headers, weighted canary, WAF, аутентификация OIDC/Cognito, `X-Forwarded-For`.
> - **NLB:** статический IP на каждую AZ, не-HTTP протоколы, очень высокий throughput, сохранение source IP, фронт для PrivateLink-сервиса.
>
> Ещё одно важное различие: ALB терминирует соединения и держит собственный пул к targets; NLB отображает flows один к одному. При HTTP/2 или gRPC за NLB одно долгоживущее соединение прибивает все запросы к одному target.
>
> Для HTTP по умолчанию берите ALB. NLB — под конкретное требование, а не просто «он быстрее».
>
> **Уточняющий вопрос:** *Зачем GWLB?* — Прозрачно встраивать firewall или IDS appliances через GENEVE-инкапсуляцию.

> [!question]- 6. EBS или instance store?
> EBS — блочное устройство по сети, живущее независимо от instance. Instance store — диски физически в хосте, данные теряются при stop, termination или отказе хоста.
>
> - **EBS:** boot volumes, базы, всё, что должно сохраняться. Snapshots, изменение размера, detach и attach. Живёт **в одной AZ**.
> - **Instance store:** очень высокие IOPS и низкая latency для кэшей, scratch или систем, которые сами реплицируют данные (Cassandra, Kafka).
>
> Чтобы перенести данные EBS в другую AZ или region, делают snapshot и восстанавливают там.
>
> **Подвох:** том, восстановленный из snapshot, подгружает блоки из S3 лениво, поэтому первые чтения медленные. Используйте Fast Snapshot Restore или прочитайте том заранее, прежде чем полагаться на него при восстановлении.

> [!question]- 7. Какие S3 storage classes вы знаете и как выбираете?
> Вы меняете цену хранения на стоимость извлечения, latency и минимальный срок.
>
> | Class | Назначение | Мин. срок |
> |---|---|---|
> | Standard | Горячие данные | нет |
> | Intelligent-Tiering | Неизвестный паттерн доступа | нет |
> | Standard-IA / One Zone-IA | Редкий, но мгновенный доступ | 30 дней |
> | Glacier Instant Retrieval | Доступ раз в квартал | 90 дней |
> | Glacier Flexible Retrieval | Архив, минуты—часы | 90 дней |
> | Glacier Deep Archive | Compliance, до 12-48 ч | 180 дней |
> | Express One Zone | Единицы ms, высокий rate | нет |
>
> Классы One Zone держат данные в одной AZ, поэтому годятся только для воспроизводимых данных.
>
> **Подвох:** IA и Glacier Instant тарифицируют минимум 128 KB на объект, а архивные классы добавляют overhead на каждый объект. Перенос миллионов мелких объектов в холодный класс может стоить дороже, чем оставить как есть.

> [!question]- 8. Чем RDS Multi-AZ отличается от read replica?
> Multi-AZ — для доступности. Read replica — для масштабирования чтения и disaster recovery.
>
> | | Multi-AZ instance | Read replica |
> |---|---|---|
> | Репликация | Синхронная | Асинхронная |
> | Можно читать | Нет | Да |
> | Failover | Автоматический, около 60-120 с | Ручной promotion |
> | Cross-region | Нет | Да |
>
> Есть ещё **Multi-AZ DB cluster** (MySQL и PostgreSQL): один writer и два читаемых standby, полусинхронная репликация, failover обычно меньше 35 с.
>
> **Подвох:** Multi-AZ не защищает от ошибочного `DELETE` — он мгновенно реплицируется. Для этого нужен point-in-time recovery, который восстанавливает в новый instance.

> [!question]- 9. Что такое RPO и RTO?
> RPO — сколько данных вы можете потерять, измеренное во времени. RTO — как долго сервис может быть недоступен.
>
> RPO 5 минут означает, что последняя точка восстановления не должна быть старше 5 минут. Это определяется механизмом репликации или backup. RTO 1 час покрывает всю цепочку: обнаружение, paging, решение, выполнение и проверку.
>
> Оба — бизнес-решения для каждого workload. Инженеры оценивают стоимость вариантов, бизнес выбирает. Нулевой RPO между regions требует синхронной репликации и платит межрегиональной latency на каждой записи.
>
> **Подвох:** ни разу не проверенная цифра — это догадка. RPO системы равен худшему RPO среди всех хранилищ на критическом пути, а не только базы.

> [!question]- 10. Какие есть варианты покупки EC2?
> - **On-Demand:** без обязательств, самая высокая цена.
> - **Savings Plans:** обязательство на 1 или 3 года по почасовым тратам. Compute SP (примерно до 66%) гибок по family, region, Fargate и Lambda; EC2 Instance SP (примерно до 72%) привязан к family и region.
> - **Reserved Instances:** старая модель, всё ещё используется для RDS, ElastiCache и других.
> - **Spot:** скидка до ~90%, могут забрать с уведомлением за 2 минуты.
> - **On-Demand Capacity Reservations:** гарантируют capacity в AZ, сами по себе скидки не дают.
>
> Обычный микс: commitment на стабильный baseline, On-Demand на переменную нагрузку, Spot на stateless и batch.
>
> **Уточняющий вопрос:** *Гарантирует ли Savings Plan capacity?* — Нет. Это только скидка. Для capacity нужен ODCR или zonal RI.

## Основы

> [!question]- 11. Как IAM решает, разрешить ли запрос?
> По умолчанию всё запрещено, а explicit deny в любой применимой policy всегда выигрывает. Иначе разрешить должен каждый применимый слой.
>
> 1. Explicit deny где угодно: deny.
> 2. RCP (на стороне ресурса) должны разрешать.
> 3. SCP (на стороне principal) должны разрешать.
> 4. Внутри одного account resource-based policy, называющей principal, может быть достаточно.
> 5. Иначе разрешать должна identity policy.
> 6. Permissions boundary, если задана, должна разрешать.
> 7. Session policy, если передана, должна разрешать.
>
> **Выдают** права только identity-based и resource-based policies (и legacy ACL). SCP, RCP, boundaries, session и VPC endpoint policies только фильтруют.
>
> **Подвох:** если resource policy называет ARN роли, boundary или session policy всё равно ограничивают; если называет ARN сессии роли или IAM user, их implicit deny не ограничивает.
>
> **Уточняющий вопрос:** *Чем отличается KMS?* — Разрешать должна key policy: напрямую или делегируя IAM этого account.

> [!question]- 12. Чем отличается доступ внутри account и cross-account?
> Внутри одного account обычно достаточно allow в identity policy или в resource policy. Между accounts нужны **обе**: identity policy вызывающего и resource policy цели.
>
> | Случай | Что требуется |
> |---|---|
> | Same account, S3/SQS/Lambda | Любая из сторон |
> | Cross account | Обе стороны |
> | KMS key | Key policy всегда |
> | Role assumption | Trust policy плюс право вызывающего на `sts:AssumeRole` |
>
> Сервисы без resource policies (API EC2, RDS) так не расшарить: принимают роль в целевом account.
>
> ```json
> {"Effect":"Allow",
>  "Principal":{"AWS":"arn:aws:iam::111111111111:role/etl"},
>  "Action":"s3:GetObject",
>  "Resource":"arn:aws:s3:::reports-b/*"}
> ```
>
> **Подвох:** `s3:ListBucket` применяется к ARN bucket, `s3:GetObject` — к `bucket/*`. Кроме того, доверие к `arn:aws:iam::<id>:root` означает доверие любой identity этого account, у которой есть право на assume.

> [!question]- 13. Что такое SCP и каковы её ограничения?
> Service Control Policy ограничивает максимум прав principals в member accounts, включая их root user. Она никогда ничего не выдаёт.
>
> - Действие должно быть разрешено на **каждом** уровне от root через OU до account и нигде не запрещено.
> - Не действует на management account и service-linked roles.
> - Не ограничивает внешние principals, пользующиеся вашими resource policies; это делают **RCP**.
>
> Большинство организаций оставляют `FullAWSAccess` и добавляют deny. Allow-list строже, но каждый новый сервис требует изменения.
>
> Типичный guardrail — запрет regions через `aws:RequestedRegion` с исключениями `NotAction` для глобальных сервисов (IAM, STS, Organizations, Route 53, CloudFront) и break-glass role.
>
> **Подвох:** перенос account между OU меняет его эффективные права немедленно. Новые SCP сначала проверяйте на canary OU.

> [!question]- 14. Как workloads должны получать AWS credentials, в том числе в EKS?
> Через роль, выдающую временные credentials, и никогда через статические ключи.
>
> | Где | Механизм |
> |---|---|
> | EC2 | Instance profile через IMDS |
> | ECS | Task role |
> | EKS | IRSA или EKS Pod Identity |
> | CI | OIDC federation |
> | On-premises | IAM Roles Anywhere |
>
> **IRSA:** аннотация ServiceAccount называет роль; projected OIDC token обменивается через `AssumeRoleWithWebIdentity`; trust policy фиксирует `sub=system:serviceaccount:<ns>:<sa>` и `aud`.
>
> **Pod Identity:** agent DaemonSet плюс association API; trust principal `pods.eks.amazonaws.com`, одинаковый для всех clusters, с session tags для ABAC. На EKS Fargate не работает.
>
> **Подвох:** если настройка сломана, SDK может откатиться на роль node. Закройте pods доступ к IMDS (IMDSv2 с hop limit 1).
>
> **Уточняющий вопрос:** *Зачем фиксировать `sub`?* — Без этого роль сможет принять любой workload этого OIDC issuer.

> [!question]- 15. Как работает NAT Gateway и какие у него подводные камни?
> Он делает many-to-one port address translation, чтобы приватные ресурсы могли открывать исходящие IPv4-соединения. Инициировать соединение внутрь невозможно.
>
> - Живёт **в одной AZ**. Разворачивайте по одному на AZ и направляйте каждую приватную route table на локальный, иначе отказ AZ лишит egress всех и вы платите за cross-AZ трафик. (Новый режим **regional**, 2025-11, охватывает AZ автоматически.)
> - Масштабируется от 5 до 100 Gbps.
> - Около 55 000 одновременных соединений на уникальное назначение (IP, port, protocol) на один NAT IP. Следите за `ErrorPortAllocation`.
> - Оплата за час и за каждый обработанный GB.
>
> Лечение исчерпания портов: переиспользование соединений, дополнительные NAT IP или VPC endpoints.
>
> **Подвох:** трафик S3 и DynamoDB через NAT — выброшенные деньги; бесплатный gateway endpoint это убирает. И собственная subnet NAT должна маршрутизировать `0.0.0.0/0` на IGW.
>
> **Уточняющий вопрос:** *Аналог для IPv6?* — Egress-only Internet Gateway.

> [!question]- 16. Gateway endpoints против interface endpoints?
> Оба дают приватный доступ к сервисам AWS, но разными механизмами.
>
> | | Gateway | Interface (PrivateLink) |
> |---|---|---|
> | Сервисы | S3, DynamoDB | Большинство сервисов, партнёры, свои |
> | Механизм | Маршрут на prefix list | ENI с private IP |
> | Цена | Бесплатно | За час на AZ плюс за GB |
> | Из on-prem или peered VPC | Нет | Да |
> | Контроль | Endpoint policy | Endpoint policy и security group |
>
> Private DNS на interface endpoint заставляет обычное имя сервиса резолвиться в private IP, поэтому код не меняется.
>
> Частая схема: бесплатный S3 gateway endpoint для трафика внутри VPC и S3 interface endpoint только там, где S3 нужен on-prem.
>
> **Подвох:** слишком строгая endpoint policy проявляется как `AccessDenied`, а не как сетевая ошибка, и люди часами отлаживают IAM.

> [!question]- 17. VPC peering, Transit Gateway или PrivateLink?
> Peering соединяет две VPC, TGW — региональный hub для многих, PrivateLink публикует один сервис.
>
> | | Peering | TGW | PrivateLink |
> |---|---|---|---|
> | Транзитивность | Нет | Да | n/a |
> | Пересекающиеся CIDR | Нет | Нет | Да |
> | Доп. стоимость | Нет | Attachment-hour и GB | Endpoint-hour и GB |
>
> Через peering нельзя пользоваться чужими IGW, NAT, VPN или gateway endpoint, а full mesh растёт как n(n-1)/2: для 20 VPC нужно 190 связей.
>
> TGW даёт сегментацию через route tables и централизует egress, inspection и hybrid-каналы. PrivateLink односторонний: инициирует consumer, маршруты не обмениваются.
>
> **Уточняющий вопрос:** *Можно ли комбинировать?* — Да. TGW по умолчанию плюс прямой peering для одной пары, гоняющей много терабайт, чтобы не платить за processing.

> [!question]- 18. Что такое IMDSv2 и почему это важно?
> Instance metadata service на `169.254.169.254` отдаёт credentials роли. IMDSv1 отвечает на простой GET, поэтому SSRF-уязвимость в приложении позволяет их украсть.
>
> IMDSv2 требует session token, получаемый через `PUT` и затем передаваемый в header. Большинство SSRF так не умеют. Hop limit ответа не даёт токену уйти дальше, чем нужно.
>
> ```bash
> aws ec2 modify-instance-metadata-options --instance-id i-xxxx \
>   --http-tokens required --http-put-response-hop-limit 2
> ```
>
> Hop limit 2 — когда контейнерам в bridge-сети действительно нужен IMDS; 1 — чтобы не пускать pods к роли node.
>
> Принуждайте это в launch templates и на всю организацию через declarative policy.
>
> **Подвох:** старые SDK и самописные `curl`-скрипты ломаются при обязательных токенах. Сначала проверьте метрику `MetadataNoToken`.

> [!question]- 19. gp2 против gp3, и почему том может внезапно стать медленным?
> У gp2 производительность привязана к размеру: 3 IOPS на GiB, с burst credits до 3000 для маленьких томов. gp3 даёт baseline 3000 IOPS и 125 MiB/s при любом размере, остальное докупается отдельно. Обычно он ещё и дешевле.
>
> Классический инцидент: у gp2 на 100 GiB baseline 300 IOPS. При burst на 3000 запас кредитов кончается примерно за полчаса, и latency резко растёт при простаивающем CPU. `BurstBalance` падает до нуля.
>
> ```bash
> aws ec2 modify-volume --volume-id vol-xxxx --volume-type gp3 --iops 6000 --throughput 250
> ```
>
> Изменение онлайн. Частота модификаций ограничена, а после увеличения нужно расширить раздел и filesystem.
>
> **Подвох:** у типа instance свой потолок EBS throughput и IOPS. Больший том не поможет, если упираетесь в instance.
>
> **Уточняющий вопрос:** *Похожий эффект в compute?* — У `t` instances кончаются CPU credits.

> [!question]- 20. Какие бывают политики Auto Scaling?
> - **Target tracking:** держать метрику на значении, например 50% CPU или requests per target. Выбор по умолчанию.
> - **Step scaling:** разные шаги в зависимости от величины превышения alarm.
> - **Simple scaling:** одна корректировка, затем cooldown. Legacy.
> - **Scheduled:** менять min, max или desired в известное время.
> - **Predictive:** прогноз по истории до 14 дней, масштабирует заранее.
>
> Время реакции — это задержка метрики, оценка alarm, загрузка, инициализация приложения и warm-up, часто 4-10 минут. Реактивный scaling следует за трендами, а не за резкими пиками. Для них — запас, scheduled scaling, warm pools или очередь.
>
> Если применимо несколько политик, ASG берёт наибольшую итоговую capacity.
>
> **Подвох:** если Terraform управляет `desired_capacity`, а политики его меняют, каждый apply сбрасывает capacity. Игнорируйте этот атрибут.
>
> **Уточняющий вопрос:** *Метрика для queue workers?* — Backlog на instance, а не CPU.

> [!question]- 21. Как работают health checks и lifecycle hooks в ASG?
> По умолчанию ASG проверяет только EC2 status. Instance с мёртвым приложением остаётся «healthy». Поставьте health check type `ELB`, чтобы отказы в target group приводили к замене, и grace period больше времени загрузки.
>
> Lifecycle hooks ставят instance на паузу:
>
> - `Pending:Wait`: bootstrap или регистрация до ввода в работу.
> - `Terminating:Wait`: drain соединений, завершение jobs, сброс логов.
>
> Затем автоматизация вызывает `complete-lifecycle-action`. Heartbeat timeout по умолчанию — час.
>
> **Подвохи:**
> - Слишком короткий grace period даёт бесконечный цикл launch и terminate.
> - Health endpoint, проверяющий базу, может заставить ASG заменить весь fleet во время падения базы.
> - Launch hook с упавшей автоматизацией оставляет instances в ожидании; ставьте короткий heartbeat и `ABANDON` по умолчанию.

> [!question]- 22. Что означают ALB 502, 503, 504 и 460?
> | Код | Обычная причина |
> |---|---|
> | 502 | Target закрыл или сбросил соединение либо прислал некорректный ответ |
> | 503 | Нет зарегистрированных или healthy targets |
> | 504 | Target не ответил в пределах idle timeout или к нему не удалось вовремя подключиться |
> | 460 | Клиент закрыл соединение первым |
> | 561 | Ошибка аутентификации (OIDC) |
>
> Сначала сравните `HTTPCode_ELB_5XX_Count` с `HTTPCode_Target_5XX_Count`. Ошибки ELB при ровных ошибках target означают, что ошибку сгенерировал load balancer, часто приложение запрос даже не видело.
>
> Затем access logs: `target_status_code` равный `-` значит, что ответа не было; поля processing time показывают, где всё остановилось.
>
> ```bash
> aws elbv2 describe-target-health --target-group-arn <arn>
> ```
>
> **Подвох:** если unhealthy **все** targets, ALB работает fail-open и шлёт на все.

> [!question]- 23. Какую consistency даёт S3 и как быть с параллельными писателями?
> С декабря 2020 S3 строго консистентен для чтения объектов и listing после PUT, overwrite и DELETE. Изменения конфигурации bucket по-прежнему eventually consistent.
>
> Блокировок нет. Два одновременных PUT в один key — last writer wins, поэтому read-modify-write может терять обновления.
>
> Используйте **conditional writes**:
>
> - `If-None-Match: *` пишет, только если key не существует (простой lock).
> - `If-Match: <etag>` пишет, только если объект не менялся (compare-and-swap).
>
> ```bash
> aws s3api put-object --bucket locks --key job.lock --body l.json --if-none-match '*'
> ```
>
> Невыполненное условие возвращает `412`; одновременный конфликт может вернуть `409` — повторите.
>
> **Подвох:** семантики lease нет. Умерший держатель lock оставляет объект, нужно своё правило истечения.

> [!question]- 24. Как защитить S3 bucket?
> Несколько слоёв, и доступ должны разрешить все.
>
> - **Block Public Access** на уровне account и bucket.
> - **Object Ownership = BucketOwnerEnforced**, что отключает ACL.
> - **Encryption:** SSE-S3 по умолчанию; SSE-KMS даёт контроль ключа и audit. Включайте S3 Bucket Keys, чтобы сократить вызовы KMS.
> - **Bucket policy:** запрет не-TLS (`aws:SecureTransport`), ограничение своей org или VPC endpoint.
> - **Versioning и Object Lock** против удаления и ransomware.
> - **Видимость:** CloudTrail data events для чувствительных buckets, Access Analyzer для внешнего доступа.
>
> **Подвохи:** читателю SSE-KMS нужен ещё `kms:Decrypt`. S3 возвращает 403 вместо 404 на отсутствующий key, если у вызывающего нет `s3:ListBucket`. `Deny` по `aws:SourceVpce` может заблокировать ваших же админов и сервисы AWS — продумайте исключения.

> [!question]- 25. Чем Aurora отличается от обычного RDS?
> RDS реплицирует instances; Aurora реплицирует storage.
>
> | | RDS | Aurora |
> |---|---|---|
> | Storage | EBS на каждый instance | Общий cluster volume, 6 копий в 3 AZ |
> | Что идёт в storage | Страницы данных и логи | Только redo records |
> | Replica lag | Секунды, может расти | Обычно меньше 100 ms |
> | Failover | Multi-AZ 60-120 с | Обычно до 30 с при наличии replica |
> | Размер storage | Provisioned | Растёт автоматически |
>
> Aurora replicas читают тот же volume, поэтому добавление replica не копирует данные. До 15 replicas, быстрые clones и Global Database.
>
> Компромиссы: другая модель цены (I/O оплачивается по запросам, если не I/O-Optimized), и это не идентичный community engine.
>
> **Подвох:** CPU-bound или плохо спланированный запрос на Aurora так же медленен. У cluster без replica failover занимает минуты.

> [!question]- 26. Объясните ключи и capacity units в DynamoDB.
> Partition key хэшируется и определяет физическую partition. Необязательный sort key упорядочивает items внутри ключа и даёт range queries.
>
> - **1 RCU:** одно strongly consistent чтение в секунду до 4 KB или два eventually consistent.
> - **1 WCU:** одна запись в секунду до 1 KB.
> - Транзакционные чтения и записи стоят вдвое дороже.
> - Лимит item 400 KB; одна partition выдерживает около 3000 RCU и 1000 WCU.
>
> Режимы: **on-demand** тарифицирует за запрос и подходит для пиковых или новых workloads; **provisioned** с auto scaling дешевле на ровной нагрузке.
>
> **Подвохи:** `Query` и `Scan` тарифицируются по данным, прочитанным **до** filter expression. Filter экономит сеть, но не capacity. `Limit` тоже применяется до filter, поэтому страница может прийти пустой.
>
> **Уточняющий вопрос:** *Как увидеть реальную стоимость?* — `--return-consumed-capacity TOTAL`.

> [!question]- 27. LSI против GSI?
> | | LSI | GSI |
> |---|---|---|
> | Partition key | Тот же, что у таблицы | Любой атрибут |
> | Создаётся | Только вместе с таблицей | В любой момент |
> | Чтения | Strong или eventual | Только eventual |
> | Capacity | Общая с таблицей | Своя |
> | Лимит | 5 | 20 по умолчанию |
>
> LSI накладывает жёсткий лимит 10 GB на все items с одним partition key (таблица плюс LSI), и убрать LSI без пересоздания таблицы нельзя. Поэтому обычно выбирают GSI.
>
> GSI — асинхронно поддерживаемая копия. Записи расходуют capacity и на ней, а projection (`KEYS_ONLY`, `INCLUDE`, `ALL`) определяет, что она хранит.
>
> **Подвох:** недостаточно provisioned GSI троттлит записи в **базовую таблицу**, даже если у самой таблицы есть запас.
>
> **Уточняющий вопрос:** *Что такое sparse index?* — В нём появляются только items с ключом индекса, что даёт дешёвую отфильтрованную выборку, например «pending orders».

> [!question]- 28. Что такое Lambda cold start и как его сократить?
> Когда нет свободного инициализированного environment, Lambda создаёт его: sandbox, загрузка кода, старт runtime, затем ваш init-код. Первый запрос ждёт всё это.
>
> Вы контролируете размер пакета, runtime, память и init-код.
>
> 1. Добавьте память: CPU растёт вместе с ней (1 vCPU на 1769 MB).
> 2. Уберите лишние зависимости, импортируйте лениво.
> 3. Создавайте SDK clients вне handler, чтобы тёплые вызовы их переиспользовали.
> 4. Используйте SnapStart (Java, Python, .NET).
> 5. Для гарантии — provisioned concurrency.
>
> Измеряйте по `Init Duration` в строке `REPORT`.
>
> **Подвохи:** метрика `Duration` не включает init, и dashboards выглядят хорошо, пока пользователи ждут. Keep-warm пинги держат тёплым примерно один environment. Подключение к VPC больше не добавляет секунды; медленные подключения к зависимостям — добавляют.

> [!question]- 29. Reserved против provisioned concurrency?
> Reserved concurrency **изолирует и ограничивает**. Provisioned concurrency **инициализирует заранее**.
>
> | | Reserved | Provisioned |
> |---|---|---|
> | Назначение | Гарантировать и ограничить долю | Убрать cold starts |
> | Цена | Бесплатно | Платно, пока выделено |
> | Сверх числа | Throttling | Уходит в on-demand |
> | Применяется к | Функции | Version или alias |
>
> Нужная concurrency = request rate × duration: 200 req/s по 0.5 с требуют 100. Квота account по умолчанию — 1000 на region, общая для всех функций, поэтому одна разогнавшаяся функция может затроттлить остальные.
>
> Reserved concurrency 0 — kill switch. Низкое значение защищает хрупкий downstream, например базу.
>
> **Уточняющий вопрос:** *Когда provisioned дешевле?* — Только при высокой стабильной утилизации, примерно выше 60% по типичным list prices. Иначе вы покупаете latency.

> [!question]- 30. SQS, SNS, EventBridge или Kinesis?
> | | Модель | Для чего |
> |---|---|---|
> | SQS | Pull-очередь | Work queue, буферизация |
> | SNS | Push-топик | Fanout многим подписчикам |
> | EventBridge | Bus с правилами по содержимому | Интеграции, события AWS и SaaS |
> | Kinesis | Упорядоченные shards, replay | Высокообъёмный streaming |
>
> SQS хранит сообщения до 14 дней. У SNS нет хранилища, к которому consumer мог бы вернуться. EventBridge умеет archive и replay. Kinesis хранит данные от 24 часов до 365 дней для многих независимых читателей.
>
> Их комбинируют: SNS или EventBridge для fanout, затем своя SQS-очередь на каждого consumer как durable buffer.
>
> **Подвох:** SQS standard, SNS и EventBridge доставляют at-least-once, поэтому consumers должны быть идемпотентными.
>
> **Уточняющий вопрос:** *Большие payloads?* — Claim check: сохранить в S3 и передать ссылку.

> [!question]- 31. ECS, EKS и Fargate: как выбирать?
> Это два отдельных выбора: **orchestrator** (ECS или EKS) и **compute** (EC2 или Fargate). Fargate работает под любым из них.
>
> - **ECS:** простой, нативный для AWS, без платы за control plane.
> - **EKS:** Kubernetes API и экосистема (Helm, operators, CRD), плата за cluster и регулярные апгрейды версий.
> - **Fargate:** нет nodes для патчинга, micro-VM на каждый task или pod. Нет privileged containers и GPU, в EKS нет DaemonSets.
> - **EC2:** GPU, host agents, лучший bin-packing при высокой утилизации.
>
> Выбирайте сначала по требованиям и навыкам команды, потом по цене.
>
> **Подвох:** Fargate не кэширует images, и большие образы замедляют каждый scale-out. EKS clusters на старой версии попадают в extended support примерно с шестикратной ценой control plane.
>
> **Уточняющий вопрос:** *Task role или execution role в ECS?* — Execution role тянет images и secrets; task role — для вашего кода.

> [!question]- 32. Какие есть routing policies в Route 53 и что такое ALIAS record?
> | Policy | Применение |
> |---|---|
> | Simple | Один ответ, без health checks |
> | Weighted | Canary, миграция |
> | Latency | Active-active regions |
> | Failover | Active-passive |
> | Geolocation | Юридические требования, локализация; добавьте default |
> | Geoproximity | Расстояние с bias |
> | IP-based | Известные диапазоны клиентов |
> | Multivalue | До 8 healthy records |
>
> **ALIAS** — конструкция Route 53, которая сразу отвечает A или AAAA записями цели. В отличие от CNAME работает на zone apex (`example.com`), запросы к AWS-целям бесплатны, TTL берётся от цели.
>
> **Подвохи:** без `Default` geolocation record неопознанные клиенты не получают ответа. Latency routing основан на расположении resolver, а не обязательно пользователя.
>
> **Уточняющий вопрос:** *Почему нельзя CNAME на apex?* — CNAME не может сосуществовать с записями SOA и NS.

> [!question]- 33. Как работают KMS envelope encryption и key policies? Где хранить secrets?
> KMS генерирует data key. Вы шифруете данные им локально и храните зашифрованный data key рядом с данными. При расшифровке KMS разворачивает этот ключ. Прямой `Encrypt` ограничен 4 KB.
>
> **Key policy** — главный источник прав. IAM policies учитываются, только если key policy делегирует это account. Grants дают временный доступ сервисам вроде EBS.
>
> Customer managed keys дают контроль policy, ротацию и cross-account использование; AWS managed keys расшарить нельзя.
>
> | | Secrets Manager | Parameter Store |
> |---|---|---|
> | Ротация | Встроенная | Нет |
> | Репликация | Да | Нет |
> | Размер | 64 KB | 4 или 8 KB |
> | Цена | За secret | Standard tier бесплатен |
>
> **Подвох:** ключи региональные, удаление ключа делает данные невосстановимыми; на удаление есть окно 7-30 дней. Single-region key нельзя превратить в multi-Region.

> [!question]- 34. CloudWatch, CloudTrail и Config: на что отвечает каждый и в чём ловушка alarm?
> - **CloudWatch:** как оно работает? Метрики, логи, alarms.
> - **CloudTrail:** кто вызвал какой API, когда и откуда? Event history хранит 90 дней; для долгого хранения — organization trail.
> - **Config:** как выглядел ресурс и соответствует ли он требованиям?
>
> Ловушка alarm — **missing data**. Если приложение умерло и перестало публиковать метрику, alarm уходит в `INSUFFICIENT_DATA` или остаётся зелёным при `notBreaching`. Для heartbeat-метрик ставьте `breaching`. Для редких счётчиков ошибок правильно `notBreaching`.
>
> Для latency — percentiles, для healthy host count — `Minimum`, против flapping — «M из N», против шторма страниц — composite alarms.
>
> **Подвох:** log groups по умолчанию не истекают, а data events (уровень объектов S3) выключены, пока не включите.
>
> **Уточняющий вопрос:** *Как проверить путь уведомления alarm?* — Принудить через `set-alarm-state`.

> [!question]- 35. Опишите четыре стратегии disaster recovery.
> | Стратегия | В DR region | RPO | RTO | Цена |
> |---|---|---|---|---|
> | Backup and restore | Backups и IaC | Часы | От часов до суток | Низкая |
> | Pilot light | Живые данные, compute выключен | Секунды—минуты | Десятки минут | Средняя |
> | Warm standby | Полный stack в уменьшенном масштабе | Секунды—минуты | Минуты | Высокая |
> | Active-active | Полная capacity, обслуживает трафик | Почти ноль | Почти ноль | Максимальная |
>
> Выбирайте для каждого workload по бизнес-влиянию. Главное преимущество warm standby перед pilot light — region постоянно проверяется в работе, и отсутствующие права, сертификаты или параметры всплывают до катастрофы.
>
> **Подвох:** репликация копирует и порчу данных, и удаления. Всё равно нужны point-in-time и immutable backups (Backup Vault Lock). И проверьте квоты DR region: они начинаются с дефолтных.
>
> **Уточняющий вопрос:** *Самая частая ошибка active-active?* — Размер каждого region под половину пика; выжившему нужен весь.

## Глубже

> [!question]- 36. Как разрешить командам создавать IAM roles без эскалации прав?
> Требуйте **permissions boundary** на каждой создаваемой ими роли и контролируйте `iam:PassRole`.
>
> Эффективные права — пересечение identity policy и boundary. Boundary пишет platform-команда; команды получают право создавать роли только под условием:
>
> ```json
> {"Effect":"Allow",
>  "Action":["iam:CreateRole","iam:PutRolePolicy","iam:AttachRolePolicy"],
>  "Resource":"arn:aws:iam::123456789012:role/team-a/*",
>  "Condition":{"StringEquals":{"iam:PermissionsBoundary":
>    "arn:aws:iam::123456789012:policy/TeamBoundary"}}}
> ```
>
> Также запретите снимать boundary и редактировать её policy (`iam:CreatePolicyVersion`, `iam:SetDefaultPolicyVersion`).
>
> `iam:PassRole` — классическая эскалация: кто может передать admin-роль в свою Lambda или EC2, тот фактически admin. Ограничьте путём ролей команды и добавьте `iam:PassedToService`.
>
> **Уточняющий вопрос:** *Выдаёт ли boundary что-нибудь?* — Нет, только ограничивает.

> [!question]- 37. Что такое confused deputy и как его предотвратить?
> Доверенного посредника обманом заставляют использовать свой доступ в интересах того, кому доступ не положен.
>
> **Service principals:** если queue policy разрешает `sns.amazonaws.com` без условия, публиковать сможет topic из любого account. Зафиксируйте источник:
>
> ```json
> "Condition": {"ArnEquals": {"aws:SourceArn":
>   "arn:aws:sns:ap-southeast-1:111122223333:order-events"}}
> ```
>
> **Сторонний SaaS**, принимающий вашу роль: требуйте уникальный `sts:ExternalId` на клиента, чтобы другой клиент вендора не заставил его использовать вашу роль.
>
> **Внутри организации:** `aws:PrincipalOrgID` вместо перечисления accounts.
>
> **Подвохи:** `aws:SourceIp` отсутствует или приватный при вызовах через VPC endpoints и сервисы AWS, поэтому deny по IP их ломает. `aws:MultiFactorAuthPresent` отсутствует у долгоживущих ключей, поэтому в deny нужен `BoolIfExists`.

> [!question]- 38. Объясните association и propagation в TGW route tables. Как изолировать prod от non-prod?
> **Association** определяет, какая route table используется для трафика, пришедшего из attachment; у каждого она ровно одна. **Propagation** анонсирует CIDR attachment в route tables; их может быть много.
>
> Для изоляции: ассоциируйте prod VPC с `RT-PROD`, non-prod с `RT-NONPROD` и пропагируйте в каждую только CIDR своего окружения и shared services. Нет маршрута — нет пути, что бы ни говорили security groups.
>
> Статический маршрут `0.0.0.0/0` указывает на attachment egress VPC. Отключите default association и propagation на TGW, иначе каждый новый attachment попадёт в одну плоскую таблицу.
>
> **Подвохи:**
> - Для egress должны сходиться три route tables: spoke VPC, TGW и обратный маршрут egress VPC.
> - Широкий blackhole не блокирует более специфичный propagated маршрут: выигрывает longest prefix.
> - TGW peering требует статических маршрутов; через него ничего не пропагируется.

> [!question]- 39. Что такое TGW appliance mode и когда он нужен?
> Он нужен, когда stateful appliances стоят в inspection VPC за Transit Gateway.
>
> По умолчанию TGW старается держать трафик в AZ источника. Для flow между instances в разных AZ запрос идёт на appliance в AZ-a, а ответ — на appliance в AZ-b. Второй не видел SYN и отбрасывает пакет.
>
> Симптом — плавающие TCP-сбои, зависящие от размещения по AZ.
>
> ```bash
> aws ec2 modify-transit-gateway-vpc-attachment \
>   --transit-gateway-attachment-id tgw-attach-inspection \
>   --options ApplianceModeSupport=enable
> ```
>
> С ним оба направления flow закрепляются за одной AZ. Включайте только на **attachment inspection VPC**, не на spokes.
>
> **Подвох:** при централизованной inspection TGW обрабатывает трафик дважды — посчитайте стоимость. И создавайте TGW attachment subnet в каждой используемой AZ: workloads в AZ без неё не могут достучаться до TGW.

> [!question]- 40. Direct Connect против Site-to-Site VPN. Как спроектировать hybrid-связность?
> | | VPN | Direct Connect |
> |---|---|---|
> | Путь | IPsec через интернет | Выделенный канал |
> | Подключение | Минуты | Недели |
> | Bandwidth | 1.25 Gbps на стандартный tunnel (large: 5 Gbps) | До 400 Gbps |
> | Latency | Переменная | Стабильная |
> | Шифрование | Да | По умолчанию нет |
>
> Отказоустойчивый дизайн: два DX-соединения в двух локациях, VPN как backup, везде BGP. ECMP на TGW агрегирует VPN-туннели. Для шифрования поверх DX — MACsec или IPsec.
>
> Для одного и того же префикса AWS предпочитает Direct Connect перед VPN, а longest prefix бьёт всё.
>
> **Подвох:** анонс префиксов сверх лимита VIF (по умолчанию 100 на private и transit VIF, можно поднять до 1000) полностью роняет BGP-сессию. Суммаризируйте и мониторьте число префиксов.
>
> **Уточняющий вопрос:** *Как тестировать failover?* — Погасить BGP-сессию в плановое окно и проверить, что трафик ушёл на backup.

> [!question]- 41. Как масштабируются ALB и NLB и что ломается с DNS и cross-zone?
> ALB — это fleet нод за DNS-именем. Он масштабируется, меняя размер нод и добавляя новые, а DNS отдаёт новые IP с TTL 60 с. У NLB по ноде на AZ со стабильными адресами, и пики он держит гораздо лучше.
>
> Отсюда:
> - Никогда не хардкодьте IP ALB. Клиенты, кэширующие DNS навсегда (некоторые настройки JVM), продолжают бить в старые ноды.
> - ALB всё же масштабируется реактивно. Разгоняйте load tests постепенно; под известное крупное событие резервируйте capacity (LCU reservation).
>
> **Cross-zone:** у ALB включён по умолчанию, у NLB выключен. Без него трафик делится по нодам AZ, и одинокий target в своей AZ может получить 50%, а три в другой — примерно по 17%. Включение на NLB добавляет плату за inter-AZ трафик.
>
> **Уточняющий вопрос:** *Почему gRPC за NLB балансируется неравномерно?* — Все запросы идут по одному долгоживущему соединению.

> [!question]- 42. Как внутри работает target tracking?
> Он создаёт два CloudWatch alarm и ведёт себя как демпфированный регулятор. High alarm срабатывает примерно после 3 минутных datapoints; low alarm требует около 15, поэтому scale-in намеренно медленный.
>
> Новая capacity примерно пропорциональна:
>
> ```text
> desired ≈ ceil(current × metric / target)
> 10 instances при 80% CPU, target 50%  ->  16
> ```
>
> Это предполагает, что метрика падает при добавлении instances. CPU у stateless web — да; latency или сырая длина очереди — нет.
>
> **Instance warm-up** исключает загружающиеся instances из метрики и считает их capacity «в пути». Задайте на ASG default warm-up по измеренному времени до реальной работы instance. Слишком короткий даёт flapping, слишком длинный — overshoot.
>
> **Подвох:** не редактируйте и не удаляйте управляемые alarms. И target — это ваш запас: подняв его ради экономии, вы убираете буфер на время загрузки.

> [!question]- 43. Как раскатить новый AMI, ускорить scale-out и безопасно использовать Spot в ASG?
> **Instance refresh** заменяет instances партиями:
>
> ```bash
> aws autoscaling start-instance-refresh --auto-scaling-group-name web \
>   --preferences '{"MinHealthyPercentage":100,"MaxHealthyPercentage":150,"AutoRollback":true}'
> ```
>
> При max выше 100% сначала запускает, потом удаляет. Добавьте checkpoints и alarms; фиксируйте версию launch template, так как rollback нужна определённая конфигурация.
>
> **Warm pools** держат заранее инициализированные stopped или running instances для медленно стартующих приложений. Пересоздавайте их после смены template, иначе вернутся в работу старые образы.
>
> **Spot:** mixed instances policy, много типов instances и все AZ, `price-capacity-optimized`, On-Demand base и Capacity Rebalancing. Обрабатывайте 2-минутное уведомление: drain и checkpoint.
>
> **Уточняющий вопрос:** *Как защитить долгие jobs от scale-in?* — Scale-in protection, которую ставит сам worker на время работы. От прерывания Spot и замены по health она не спасает.

> [!question]- 44. Объясните storage quorum в Aurora.
> Данные разбиты на protection groups по 10 GiB, у каждой 6 копий, по две в каждой из 3 AZ. Записи требуют 4 из 6; чтения при восстановлении — 3 из 6.
>
> - Потеряли целую AZ: остаётся 4 копии, записи продолжаются.
> - AZ плюс ещё одна копия: остаётся 3, записи встают, но данные можно прочитать и восстановить.
> - 4 + 3 > 6, поэтому любой read quorum пересекается с последним write quorum.
>
> Writer отправляет только **redo log records**; storage nodes сами строят страницы. Обычные чтения не используют quorum: writer знает, какие сегменты актуальны, и читает один.
>
> Маленькие сегменты быстро восстанавливаются, что сужает окно для второго отказа.
>
> **Подвох:** того, что storage пережил потерю AZ, мало. Нужна replica в другой AZ для promotion, иначе восстановление — это создание нового instance.
>
> **Уточняющий вопрос:** *Какой reader повысят?* — С наименьшим promotion tier, затем самый большой. Задайте tiers так, чтобы маленький аналитический reader не выбирался.

> [!question]- 45. Как работает Aurora Global Database?
> Асинхронная репликация на уровне storage в read-only secondary clusters в других regions, обычный lag меньше секунды и малая нагрузка на writer.
>
> Две операции:
>
> - **Switchover:** плановый, ждёт, пока secondary догонит, без потери данных.
> - **Failover:** primary деградировал; вы соглашаетесь потерять lag.
>
> ```bash
> aws rds failover-global-cluster --global-cluster-identifier orders \
>   --target-db-cluster-identifier <secondary-arn> --allow-data-loss
> ```
>
> В runbook должны быть обе команды с ясным правилом выбора. Aurora PostgreSQL может ограничить RPO через `rds.global_db_rpo`: commits блокируются, когда secondaries слишком отстают, — доступность меняется на сохранность данных.
>
> **Подвох:** внутри region RPO для подтверждённых commits нулевой, между regions — нет. Продумайте и то, как приложения найдут новый writer: global writer endpoint или ваша смена DNS. Следите за `AuroraGlobalDBReplicationLag`.

> [!question]- 46. Почему DynamoDB троттлит при свободной capacity и как чинить hot partition?
> Лимиты действуют не только на таблицу, но и на partition: около 3000 RCU и 1000 WCU. Один горячий key попадает в одну partition.
>
> Типичные плохие ключи: низкая кардинальность (`STATUS#ACTIVE`), сегодняшняя дата, один очень популярный клиент или товар.
>
> Adaptive capacity и автоматическое разделение помогают при неравномерности, но не могут разделить одно значение ключа без разнообразия sort key.
>
> Решения:
> - Ключ с высокой кардинальностью, например device или user ID.
> - **Write sharding:** `key#0..N`, при чтении fan out. Суффикс, вычисляемый из известного атрибута, сохраняет дешёвое чтение одного item.
> - Кэшировать горячие чтения (DAX или cache).
> - On-demand для непредсказуемого общего объёма; потолок на ключ он не убирает.
>
> Ключ ищут через Contributor Insights. Метрики таблицы его усредняют.
>
> **Подвох:** partitions не объединяются. Временное огромное provisioned-значение оставляет после себя много partitions.

> [!question]- 47. Что такое single-table design и когда его не использовать?
> В DynamoDB нет joins, поэтому join делают заранее при записи: связанные items делят partition key, и один `Query` возвращает их все.
>
> Метод: сначала перечислить все access patterns, спроектировать `PK` и `SK` под самые нагруженные, добавить GSI под остальные и убедиться, что ни одному не нужен `Scan`.
>
> ```text
> PK=ORDER#9001  SK=#META
> PK=ORDER#9001  SK=ITEM#0001
> PK=CUST#1001   SK=ORDER#2026-11-29#9001
> ```
>
> Инструменты: составные sort keys, sparse indexes и overloaded GSI с общими `GSI1PK`/`GSI1SK`.
>
> Не используйте, когда access patterns ещё неизвестны, у сущностей разные жизненные циклы, команды или требования к backup, или это аналитика. Такие данные стримьте в S3 и запрашивайте там.
>
> **Подвох:** дублированные данные нужно обновлять вместе — transaction или проекция через Streams, иначе они тихо расходятся.

> [!question]- 48. Что гарантируют DynamoDB Streams, transactions и Global Tables?
> **Streams:** 24-часовой лог изменений, упорядоченный по ключу item. Consumers получают записи at-least-once. С Lambda ядовитая запись блокирует shard, поэтому задайте лимит retries, возраст записи, деление батча и failure destination, и alarm на `IteratorAge`.
>
> **Transactions:** до 100 items или 4 MB, всё или ничего в пределах одного region и account, по двойной цене capacity. Conditional write одного item уже атомарен и дешевле.
>
> **Global Tables:** multi-active репликация. В режиме eventual consistency (по умолчанию) одновременные записи в двух regions решаются по **last writer wins**, молча. Condition expressions проверяют только локальную replica. Более новая multi-Region strong consistency этого избегает ценой latency и ограничений.
>
> Практический ответ: дайте каждому клиенту home region или моделируйте изменения как добавляемые события.
>
> **Уточняющий вопрос:** *PITR восстанавливает на месте?* — Нет, в новую таблицу; настройки вроде auto scaling, streams, TTL и tags нужно вернуть заново.

> [!question]- 49. Как быстро масштабируется Lambda, чем отличаются event sources и что такое SnapStart?
> Каждая функция может добавлять 1000 одновременных executions каждые 10 секунд, до лимита account или reserved. Старый ответ «burst 3000, потом 500 в минуту» устарел.
>
> | Источник | При ошибке или throttle |
> |---|---|
> | Синхронный (API Gateway) | Вызывающий получает и решает сам |
> | Асинхронный (S3, SNS, EventBridge) | Ошибки функции: 2 retries; throttles: повторы до 6 ч |
> | SQS | Сообщение возвращается после visibility timeout |
> | Kinesis, DynamoDB Streams | Shard блокируется до успеха или истечения |
>
> Для SQS ограничивайте масштаб через `MaximumConcurrency` на event source mapping; только reserved concurrency даёт затроттленные получения и преждевременный уход в DLQ.
>
> **SnapStart** делает snapshot инициализированного environment при публикации версии и восстанавливает его при cold start.
>
> **Подвох:** random seeds, уникальные ID, соединения и credentials замораживаются в snapshot. Пересоздавайте их в after-restore hooks.

> [!question]- 50. Объясните SQS visibility timeout и семантику FIFO.
> Получение сообщения только скрывает его. Удаляет его `DeleteMessage`. Если обработка длится дольше visibility timeout (по умолчанию 30 с, максимум 12 ч), его получит другой consumer, и работа выполнится дважды.
>
> Решения: идемпотентные consumers, продление visibility через heartbeat (`ChangeMessageVisibility`) для долгих jobs, а для Lambda — timeout минимум в 6 раз больше function timeout. Включите `ReportBatchItemFailures`, чтобы одно плохое сообщение не возвращало весь батч.
>
> **FIFO** упорядочивает сообщения внутри `MessageGroupId`, это же единица параллелизма: одна константная группа означает один поток. Дедупликация действует только 5 минут, поэтому «exactly once» ограничено.
>
> Используйте long polling (20 с) против пустых получений и DLQ с `maxReceiveCount` около 3-5.
>
> **Подвох:** в standard queues срок хранения считается от исходной отправки, поэтому DLQ давайте все 14 дней.

> [!question]- 51. Как работают cache keys и TTL в CloudFront?
> **Cache policy** определяет cache key и границы TTL. **Origin request policy** передаёт дополнительные headers, cookies или query strings, не добавляя их в ключ.
>
> Каждое значение в ключе умножает число вариантов. Включайте только то, что меняет тело ответа.
>
> TTL: `s-maxage` или `max-age` от origin зажимается между `MinTTL` и `MaxTTL`; без header действует `DefaultTTL`.
>
> **Подвохи:**
> - `MinTTL > 0` заставляет CloudFront кэшировать даже ответы `private` или `no-store`, и один пользователь может увидеть страницу другого.
> - При отключённом кэшировании и без origin request policy `Authorization` и cookies не доходят до origin.
> - Ответы с ошибками по умолчанию кэшируются на 10 с.
>
> Деплойте файлы с хэшем в имени с долгим `max-age`, а HTML — с коротким TTL. Invalidation не чистит кэш браузера.
>
> **Уточняющий вопрос:** *Зачем CDN для некэшируемого API?* — TLS терминируется рядом с пользователем, а запросы идут по backbone AWS по переиспользуемым соединениям.

> [!question]- 52. Как работают health checks в Route 53, private endpoints и hybrid DNS?
> Checkers по всему миру проверяют независимо; endpoint healthy, если так считают больше 18%. Обнаружение — это interval (30 или 10 с) на threshold (по умолчанию 3). Потом клиенты ещё ждут TTL и держат старые соединения, так что реальный RTO дольше.
>
> Публичным checkers private IP недоступны. Используйте **private endpoint health checks** (из source в вашем VPC, с 2026-11) или health check на основе **CloudWatch alarm** с insufficient data = unhealthy там, где тишина должна вызывать failover.
>
> **Hybrid DNS:** on-prem форвардит на Resolver **inbound** endpoint; VPC достают on-prem зоны через **outbound** endpoint и forwarding rules, расшаренные через RAM.
>
> **Подвохи:**
> - Private zone `example.com` затеняет публичную: отсутствующие имена внутри VPC получают NXDOMAIN.
> - Изменение records зависит от control plane в us-east-1; для failover полагайтесь на заранее настроенные health checks или routing controls.
> - Лимит VPC resolver — 1024 пакета в секунду на ENI.

> [!question]- 53. Опишите multi-account landing zone и data perimeter.
> Под AWS Organizations: management account без workloads; Security OU с accounts **log archive** и **audit**; Infrastructure OU с network и shared services; Workloads, разделённые на prod и non-prod; OU sandbox, policy-staging и suspended. Accounts с baseline выдаёт Control Tower или ваш IaC.
>
> Log archive и audit разделены, потому что audit-инструменты используются ежедневно и имеют большую attack surface; доказательства должны пережить их компрометацию.
>
> Проектируйте OU по тому, какие policies нужны accounts, а не по оргструктуре.
>
> **Data perimeter:**
> - RCP: к моим ресурсам обращается только моя организация (`aws:PrincipalOrgID`).
> - SCP: мои principals обращаются только к моим ресурсам (`aws:ResourceOrgID`).
> - Сетевые условия: только из ожидаемых VPC или IP.
>
> Люди ходят через IAM Identity Center, а break-glass доступ не зависит от IdP.
>
> **Подвох:** непересекающиеся CIDR нужно планировать с первого дня, лучше через IPAM.

> [!question]- 54. Как работают S3 replication, Object Lock и масштабирование производительности?
> **Replication** (CRR/SRR) асинхронна и требует versioning. Покрывает только новые объекты; для существующих — Batch Replication. Удаления версий никогда не реплицируются, delete markers — только если включено, lifecycle rules не копируются. Replication Time Control даёт SLA 15 минут. Для SSE-KMS объектов нужны явная настройка и права на ключи.
>
> **Object Lock:** governance mode обходится специальным правом; compliance mode не может сократить никто, включая root; у legal hold нет даты окончания.
>
> **Производительность:** минимум 3500 записей и 11 000 чтений в секунду на prefix. Масштабирование постепенное, при резком всплеске возможен `503 SlowDown`; повторяйте с backoff и распределяйте по prefixes. Для больших объектов — multipart (обязателен свыше 5 GB, до 10 000 частей), и всегда добавляйте lifecycle rule на отмену незавершённых загрузок.
>
> **Уточняющий вопрос:** *Нужна ли ещё рандомизация ключей?* — Нет.

> [!question]- 55. Как контролировать стоимость CloudWatch metrics и спроектировать tracing?
> Каждая уникальная комбинация значений dimensions — отдельная платная метрика. Customer ID в dimension может породить миллионы.
>
> Держите dimensions ограниченными, а high-cardinality контекст — в логах. Помогает **Embedded Metric Format**: вы пишете JSON в лог, CloudWatch извлекает метрики по объявленным dimensions, остальные поля остаются доступными для запросов и метриками не становятся. Никаких вызовов `PutMetricData` в пути запроса.
>
> Задайте retention логов и помните, что Logs Insights берёт плату за просканированные GB. Минутные данные через 15 дней агрегируются.
>
> **Tracing:** sampling X-Ray по умолчанию — 1 запрос в секунду плюс 5%. Head sampling решает до того, как известно, упадёт ли запрос. OpenTelemetry (ADOT) с **tail sampling** сохраняет все ошибки и медленные traces.
>
> **Подвох:** tail sampling требует, чтобы все spans трейса попали в один collector, поэтому сначала маршрутизируйте по trace ID.

> [!question]- 56. Как провести Well-Architected review и какие рычаги экономии важнее всего?
> В framework шесть pillars: operational excellence, security, reliability, performance efficiency, cost optimization и sustainability.
>
> Разбирайте **один workload** на живом воркшопе с внешним фасилитатором, владельцами, дежурным инженером и product owner, который может принять риск. Просите доказательства: «покажите последний restore», а не «есть ли backups?». Ранжируйте находки по риску и трудозатратам, назначайте владельцев и кладите в обычный backlog.
>
> Основные рычаги:
> - Right-sizing и удаление простаивающих ресурсов.
> - Savings Plans на стабильный минимум, Spot на прерываемое.
> - Graviton, gp3, расписания выключения non-prod.
> - S3 lifecycle и retention логов.
> - Data transfer: gateway endpoints, cross-AZ трафик, NAT processing.
>
> Right-sizing делайте **до** commitment.
>
> **Подвох:** находки по cost легко измерить, и они вытесняют reliability. Оцените и там ожидаемые потери.

## Сценарии

> [!question]- 57. У роли admin identity policy, но она получает AccessDenied. Как отлаживать?
> Не начинайте с правки identity policy. Найдите слой, который запретил.
>
> 1. **Кто я?** `aws sts get-caller-identity`. Неверный профиль или откат на роль node — частый случай.
> 2. **Прочитайте сообщение.** Оно часто называет слой: «explicit deny in a service control policy», «resource control policy», «permissions boundary», «no VPC endpoint policy allows». EC2 может вернуть закодированное сообщение; используйте `decode-authorization-message`.
> 3. **CloudTrail:** `errorCode`, `errorMessage`, ARN principal, region, endpoint ID.
> 4. **Если SCP:** пройдите по предкам.
>
> ```bash
> aws organizations list-parents --child-id <account>
> aws organizations list-policies-for-target --target-id <ou> --filter SERVICE_CONTROL_POLICY
> ```
>
> 5. Иначе проверьте boundary, session policy, resource и key policies, endpoint policy. Проверьте условия: region, tags, MFA.
>
> Чините в том слое, который запрещает: ничто внутри account не переопределит SCP. Против повторов — тестировать SCP на canary OU.
>
> **Подвох:** policy simulator моделирует не все слои. Изменения IAM к тому же eventually consistent.

> [!question]- 58. Роль в account A не может прочитать SSE-KMS объект в account B, хотя bucket policy разрешает. Почему?
> Cross-account доступу к KMS нужны права с обеих сторон, а ошибка S3 может скрывать, что дело в KMS.
>
> Проверьте всё:
>
> 1. Identity policy роли A: `s3:GetObject` на ARN объекта.
> 2. Bucket policy в B: разрешает роль A.
> 3. Identity policy роли A: `kms:Decrypt` на ARN ключа в B.
> 4. Key policy в B: разрешает роль A.
> 5. SCP, RCP и VPC endpoint policy.
>
> Ищите в CloudTrail неуспешный `Decrypt` с `errorCode`.
>
> Если ключ — AWS managed `aws/s3`, остановитесь: его policy изменить нельзя, cross-account чтение не заработает. Перешифруйте customer managed key.
>
> На старых buckets проверьте ещё object ownership: при включённых ACL объект, записанный третьим account, может не принадлежать владельцу bucket.
>
> **Уточняющий вопрос:** *Почему 403 на несуществующий key?* — Без `s3:ListBucket` S3 скрывает факт существования.

> [!question]- 59. Приложение получает timeout при подключении к базе в peered VPC. Пройдите по шагам.
> Идите по пути слой за слоем, в обе стороны.
>
> 1. **DNS:** резолвится ли имя в private IP?
> 2. **Peering:** `active` ли он?
> 3. **Route table исходной subnet:** CIDR peer на `pcx-`?
> 4. **Route table целевой subnet:** есть ли обратный маршрут? Проверяйте таблицу, реально ассоциированную с subnet базы.
> 5. **Security group** базы: inbound от CIDR или SG приложения.
> 6. **NACL** в обе стороны, включая ephemeral ports.
> 7. **Listener** и firewall на хосте.
>
> Помогают flow logs: `ACCEPT` на входящий SYN при timeout у клиента указывает на обратный путь (маршрут или NACL), а не на stateful security group. `REJECT` — SG или NACL. Отсутствие записи на стороне назначения говорит, что пакет, вероятно, не дошёл.
>
> Reachability Analyzer проверяет маршруты, SG и NACL без отправки трафика.
>
> Профилактика: создавать маршруты во всех нужных таблицах из IaC.
>
> **Уточняющий вопрос:** *Работает только из двух AZ?* — Сравните route tables по AZ.

> [!question]- 60. Пользователи изредка получают 502 от ALB, а в логах приложения пусто. Ваши действия?
> Подозревайте keep-alive race.
>
> 1. **Метрики:** `HTTPCode_ELB_502_Count` растёт, `HTTPCode_Target_5XX_Count` ровный: ошибку породило не приложение.
> 2. **Access logs:** `target_status_code` равен `-`, сбой мгновенный, а не по timeout. Равномерные ошибки по всем targets означают конфигурацию, а не один плохой хост.
> 3. **Сравните timeouts:** idle timeout ALB по умолчанию 60 с. У Node.js keep-alive по умолчанию 5 с, у Gunicorn 2 с.
>
> Target закрывает простаивающее соединение ровно тогда, когда ALB его переиспользует.
>
> **Решение:** keep-alive backend больше idle timeout ALB.
>
> ```javascript
> server.keepAliveTimeout = 75000;
> server.headersTimeout = 80000;
> ```
>
> Проверьте и другие причины: падения или рестарты приложения, некорректные response headers, деплой без draining.
>
> Профилактика: задать оба значения явно в коде и IaC и alarm на `TargetConnectionErrorCount`. Правило действует на каждом hop, включая CloudFront — ALB.

> [!question]- 61. ASG постоянно заменяет instances, или desired растёт, а ничего не запускается. Что проверять?
> Начните со scaling activities — там указана причина.
>
> ```bash
> aws autoscaling describe-scaling-activities --auto-scaling-group-name web --max-items 20
> ```
>
> **Ничего не запускается:**
> - `VcpuLimitExceeded`: поднять квоту.
> - `InsufficientInstanceCapacity`: больше типов instances и AZ.
> - Нет свободных IP в subnets.
> - Плохой launch template или KMS key policy, блокирующая шифрованные тома (instance сразу завершается).
> - Приостановленные processes или desired уже на max.
>
> **Цикл замен:**
> - Проверьте reason codes target health.
> - Grace period меньше времени загрузки.
> - Неверный health path или port, либо security group не пускает ALB.
> - Падает user data: читайте console output и логи cloud-init.
>
> На время расследования можно приостановить `ReplaceUnhealthy`, чтобы сохранить instance для осмотра, и потом возобновить.
>
> Профилактика: alarm на разрыв между desired и in-service и неглубокие health checks.

> [!question]- 62. p99 latency резко выросла, p50 нет, и ни один alarm не сработал. Как расследовать?
> Ровный p50 при сильно выросшем p99 значит, что часть запросов идёт по медленному пути, а не общее исчерпание ресурсов.
>
> 1. **Метрики:** подтвердить по percentiles, найти время начала, проверить трафик, CPU и память.
> 2. **Сопоставить** с деплоями, изменениями конфигурации и feature flags.
> 3. **Traces:** отфильтровать медленные и сравнить с быстрыми, найти медленный hop.
> 4. **Логи:** сгруппировать медленные запросы по tenant, endpoint, размеру входа, flag, query.
> 5. **База:** план запроса и число просмотренных строк.
>
> Типичная находка: из-за flag часть клиентов шлёт гораздо большие запросы, и query без индекса превращается в scan.
>
> Сначала **митигируйте** (выключить flag или откатить), потом чините индекс или query.
>
> Профилактика: alarm на p99 или SLO burn rate по endpoint, а не на среднее; структурированные логи с нужными для разбиения полями; tail sampling.

> [!question]- 63. На распродаже в Lambda API придёт 2000 req/s по 2 с. Что произойдёт и что делать?
> Нужная concurrency — 2000 × 2 = **4000**. При квоте 1000 по умолчанию не хватает примерно трёх четвертей: клиенты получают throttling, и страдают все функции общего пула.
>
> До события:
> 1. Запросить повышение квоты concurrency с запасом.
> 2. Зарезервировать concurrency другим критичным функциям.
> 3. Запланировать provisioned concurrency заранее.
> 4. **Сократить duration.** При 0.5 с нужно всего 1000.
> 5. Увести неинтерактивную работу за SQS.
> 6. Проверить downstreams: соединения с базой (RDS Proxy), throttles API Gateway, третьи стороны.
> 7. Load test.
>
> Во время события следить за `Throttles`, `ConcurrentExecutions`, p99 и spillover invocations.
>
> **Уточняющий вопрос:** *Проблема ли скорость масштабирования?* — При 1000 за 10 с 4000 достигаются за 30-40 с; главный предел — квота.

> [!question]- 64. После 17-минутного отказа downstream тысячи заказов не обработаны, хотя ошибки вернулись к нулю. Что случилось и как чинить?
> Вероятный дизайн: SNS или EventBridge вызывает Lambda напрямую. Функция падала, async retries закончились за минуты, и без DLQ или on-failure destination события выброшены. Producer получил успех, поэтому с его стороны всё выглядело нормально.
>
> **Восстановление:** найти пробел, сверив источник истины (таблица заказов) с результатами, и переопубликовать идемпотентно. Archive в EventBridge позволил бы replay, если бы он был.
>
> **Исправление:**
> ```text
> producer -> SNS/EventBridge -> SQS на каждого consumer -> Lambda
>                                     -> DLQ
> ```
> Retention 14 дней, visibility минимум в 6 раз больше function timeout, `ReportBatchItemFailures` и ограничение concurrency, чтобы разбор очереди не завалил восстановившийся сервис. DLQ возвращают через `start-message-move-task`.
>
> **Профилактика:** alarm на `ApproximateAgeOfOldestMessage` и любую глубину DLQ, а не только на число ошибок. Outbox, если публикация может упасть после commit в базу.

> [!question]- 65. Записи в DynamoDB троттлятся, хотя consumed capacity сильно ниже provisioned. Диагностируйте.
> Средние по таблице скрывают причину.
>
> 1. **Какой ресурс троттлит?** Метрики throttle таблицы и каждого **GSI**. Маленький GSI давит на записи в базовую таблицу.
> 2. **Hot key?** Включить Contributor Insights. Один ключ ограничен примерно 1000 WCU.
> 3. **Короткие всплески?** Минутные средние прячут секундные пики; сравните `Sum` с capacity, умноженной на период.
> 4. **Недавние изменения:** bulk job, backfill нового индекса, ключ по дате, лимит auto scaling или медленное масштабирование.
> 5. **Квота account или таблицы**, особенно в on-demand при резком скачке далеко выше прежнего пика.
>
> Решения по причине: поднять capacity GSI или on-demand; шардировать или переделать горячий ключ; ограничить темп batch jobs; прогреть перед известным событием.
>
> Клиенты должны повторять с exponential backoff и jitter и обрабатывать `UnprocessedItems` в batch writes.
>
> Профилактика: alarms на throttle events по таблице и индексам.

> [!question]- 66. Aurora переключилась за 30 секунд, а приложение лежало 10 минут. Почему?
> База восстановилась, клиенты — нет.
>
> Проверьте:
> 1. `describe-events` — реальную хронологию failover.
> 2. Ошибки приложения: connection timeouts или `cannot execute INSERT in a read-only transaction` (пул всё ещё на старом writer).
> 3. Использовался ли **cluster endpoint**, а не instance endpoint?
> 4. DNS-кэш: JVM может кэшировать гораздо дольше TTL в 5 с.
> 5. Настройки пула: нет валидации, бесконечный lifetime, нет socket timeout. Мёртвое TCP-соединение на дефолтах ОС может висеть много минут.
>
> Решения: короткий DNS-кэш, `socketTimeout` и TCP keepalives, `maxLifetime` пула, выбрасывать соединения при read-only ошибках, topology-aware driver или RDS Proxy.
>
> Retries должны быть идемпотентными: `COMMIT` с timeout мог пройти.
>
> Профилактика: проверять через `aws rds failover-db-cluster` на game days.

> [!question]- 67. Pods в EKS зависли в ContainerCreating с «failed to assign an IP address». Что дальше?
> С VPC CNI каждый pod занимает IP из VPC, поэтому подозревайте исчерпание адресов или лимит на node.
>
> ```bash
> kubectl describe pod <pod>
> aws ec2 describe-subnets --query 'Subnets[].[SubnetId,AvailableIpAddressCount]'
> kubectl logs -n kube-system -l k8s-app=aws-node
> ```
>
> - **Subnet заполнена:** добавить pod subnets, secondary CIDR (`100.64.0.0/10`) с custom networking.
> - **Расточительный warm pool:** настроить `WARM_IP_TARGET` и `MINIMUM_IP_TARGET`.
> - **Лимит node** (обычно «Too many pods»): максимум ENIs × (IP на ENI − 1) + 2; включить prefix delegation или брать nodes побольше.
> - Prefix delegation требует непрерывных блоков /28, поэтому при фрагментации всё равно может не работать.
> - Нет IAM-прав у CNI или нездоров `aws-node`.
>
> Профилактика: размер subnets под пик pods (не nodes) и alarm на свободные IP.
>
> **Уточняющий вопрос:** *ECS tasks не могут скачать images?* — Проверить execution role и маршрут к ECR, S3 и logs (NAT или endpoints).

> [!question]- 68. Счёт за S3 растёт, хотя команда ежедневно удаляет данные. Найдите причину.
> Смотрите на то, что хранится, а не на вывод `aws s3 ls`.
>
> 1. **Versioning:** delete лишь добавляет marker; старые версии всё ещё оплачиваются.
> 2. **Незавершённые multipart uploads:** не видны в списке объектов.
> 3. **Экономика классов:** мелкие объекты в IA (минимум 128 KB), плата за раннее удаление.
> 4. **Запросы или трафик**, а не хранение; проверьте usage type в Cost Explorer.
>
> Используйте Storage Lens или S3 Inventory, а также:
>
> ```bash
> aws s3api list-object-versions --bucket b --max-items 100
> aws s3api list-multipart-uploads --bucket b
> ```
>
> **Решение:** lifecycle rules с `NoncurrentVersionExpiration`, очисткой expired delete markers и `AbortIncompleteMultipartUpload`. Перед удалением истории уточните требования к хранению.
>
> **Подвох:** `put-bucket-lifecycle-configuration` заменяет всю конфигурацию — включайте существующие правила.
>
> Профилактика: зашить эти правила в модуль bucket.

> [!question]- 69. У публичной страницы товара за CloudFront hit ratio 12%. Как чинить?
> Обычно слишком широкий cache key.
>
> 1. Проверьте behavior, который совпадает с path (первое совпадение выигрывает), и его cache policy.
> 2. Ищите в ключе все cookies, все query strings или headers вроде `User-Agent`. Аналитические cookies делают каждого посетителя уникальным.
> 3. Проверьте `Cache-Control` от origin: `private`, `no-store` или крошечный `max-age`.
> 4. По логам и `curl -sI` смотрите `X-Cache` и `Age`.
>
> Решение: в ключе только то, что меняет ответ; остальное передавать через origin request policy; убирать `utm_*` и нормализовать headers через CloudFront Function; рассмотреть Origin Shield.
>
> Перед расширением кэширования убедитесь, что страница действительно не персонализирована. Иначе пользователи увидят чужие данные. Если это уже происходит, отключите кэш для path и немедленно сделайте invalidation, затем обращайтесь с этим как с security incident.
>
> Профилактика: alarm на `CacheHitRate` и review изменений policy.

> [!question]- 70. Primary region отказывает. Как провести failover и что обычно ломается?
> Действуйте по проверенному runbook с заранее согласованным триггером, чтобы не потерять час на решение.
>
> 1. **Подтвердить и объявить:** свои сигналы и AWS Health. Убедиться, что DR region здоров.
> 2. **Проверить replication lag** и зафиксировать ожидаемую потерю данных.
> 3. **Изолировать (fence)** writers в primary, чтобы избежать split brain.
> 4. **Повысить данные:** Aurora global failover; Global Tables уже доступны на запись.
> 5. **Масштабировать compute** из IaC.
> 6. **Переключить трафик** механизмами data plane: health checks или ARC routing controls.
> 7. **Проверить** бизнес-потоки и сообщить.
>
> Что обычно ломается: низкие квоты, отсутствующие secrets или сертификаты, права на KMS key в DR region, Terraform state только в упавшем region, захардкоженные региональные ARN и объекты, не реплицированные, потому что созданы до правила репликации.
>
> Затем планируйте **failback**: обратная репликация и переезд в контролируемое окно.
>
> Профилактика: регулярные game days с измерением реальных RPO и RTO.
