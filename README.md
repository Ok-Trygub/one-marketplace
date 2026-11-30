# one-marketplace

Backend маркетплейсу на NestJS. Покупець поповнює гаманець через платіжного провайдера, оформлює замовлення з товарів продавців, система списує склад і баланс в одній транзакції, видає чек у фоні і повідомляє власника замовлення про зміну статусу наживо. Продавець веде каталог і змінює статуси замовлень.

## Курсовий проєкт

### Схема

```mermaid
flowchart LR
    client[Клієнт] -->|HTTP + JWT| api
    psp[Платіжний провайдер] -->|POST /webhooks/payments, HMAC над сирим тілом| api
    subgraph app[NestJS]
        api[api: контролер → сервіс → репозиторій]
        relay[relay: outbox → RabbitMQ]
        consumer[consumer: order.placed → чек]
    end
    api -->|checkout, outbox в одній транзакції| pgb[(PgBouncer → PostgreSQL)]
    relay -->|SKIP LOCKED| pgb
    relay -->|publisher confirms| mq[(RabbitMQ, DLX)]
    mq --> consumer
    consumer -->|inbox + receipts| pgb
    api --> redis[(Redis: кеш, ліміти, denylist, BullMQ)]
    api --> s3[(S3-сумісне сховище)]
    api -->|WebSocket, SSE| client
    api & relay & consumer -->|OTLP| jaeger[Jaeger]
    prom[Prometheus] -->|/metrics| api
    grafana[Grafana] --> prom
```

Модулі: `controllers` приймають HTTP і перекладають помилки в коди, `services` тримають бізнес-правила, `repositories` і `checkout.service` працюють з БД, `messaging` відповідає за outbox, relay і споживача, `auth` за токени, ролі й власність, `payments` за підпис вебхука і звірку суми, `observability` за логи, метрики й трейси. Межі модулів перевіряє dependency-cruiser у конвеєрі, правила в `.dependency-cruiser.cjs`.

### Головний контур

Сценарій купівлі: покупець створює поповнення гаманця, і воно чекає оплати в статусі `pending`. Провайдер підтверджує оплату підписаним вебхуком, поповнення переходить у `succeeded`, гроші зараховуються. Покупець оформлює замовлення, система списує склад і баланс, фоновий споживач видає чек. Покупець читає фінальний статус поповнення, чек і замовлення окремими запитами. `demo:contour` грає роль провайдера: підписує подію тим самим `PAYMENT_WEBHOOK_SECRET`.

| Ланка | Де в коді | Чим показати |
|---|---|---|
| 1. Клієнт викликає API | `POST /wallet/top-ups` у `src/controllers/wallet.controller.ts`, `POST /orders` у `src/controllers/orders.controller.ts` | `demo:contour`: `top-up-create-status=201`, `create-status=201` |
| 2. Валідація | `express-openapi-validator` за `openapi/openapi.yaml` у `src/http/configure-app.ts`, помилки в `application/problem+json` | `invalid-body-status=400`, `invalid-body-content-type=application/problem+json` |
| 3. Права доступу | `AuthGuard` і `RolesGuard` перевіряють хто ви, власність замовлення перевіряє контролер | `unauthorized-status=401`, `foreign-order-status=403`, `foreign-receipt-status=403` |
| 4. Бізнес-логіка | перехід поповнення `pending` → `succeeded` у `WalletService.applyEvent` лише після підпису і звірки суми; `src/services/checkout.service.ts`: атомарні `UPDATE ... WHERE stock >= $1` і `balance >= $1`, ключ ідемпотентності в `PlaceOrderService` | `replay-status=201`, `replay-header=true`, `replay-same-order=1`; `demo:race`: 50 паралельних checkout на 10 одиниць, продано 10, від'ємного залишку 0 |
| 5. Збереження | замовлення, рядки, задача і подія outbox пишуться в одній транзакції PostgreSQL, схема під міграціями TypeORM | `npm run migrate:show`; дані в томі `postgres-data` переживають `docker compose down` і `up` |
| 6. Фонова обробка | `relay` публікує outbox у RabbitMQ з підтвердженням, `consumer` видає чек з дедупом за `message_id` | `receipt-first-status=404`, потім `receipt-status=200` за `receipt-seconds` |
| 7. Повторне читання | `GET /wallet/top-ups/{id}`, `GET /orders/{id}/receipt` і `GET /orders/{id}` | `top-up-status-before=pending`, `top-up-status-after=succeeded`, `receipt-total-matches=1`, `final-status=paid` |
| 8. Логи й моніторинг | pino з `trace_id` і `layer`, trace context іде з запиту в outbox, з outbox у заголовок повідомлення і в споживача | `contour-trace-id` знаходить усі рядки контуру в логах api, relay і consumer; `trace-services=marketplace-api,marketplace-consumer,marketplace-relay` у Jaeger; `prometheus-orders-created` > 0 |
| 9. Автотест | `test/e2e/orders.e2e.spec.ts`, кейс `should pass the whole order contour from the request to the receipt issued by the consumer`; `test/e2e/wallet.e2e.spec.ts` для поповнення і вебхука | `npm run test:e2e` |
| 10. Розгорнуте середовище | Pulumi-програма `infra/index.ts` викочує api, relay і consumer у kind; конвеєр проганяє `demo:contour` і `demo:webhook` проти кластера після `demo:rollout` | ключі `contour=pass` і `webhook=pass` у `deploy.txt` артефакту `pipeline-evidence` |

Вивід `demo:contour` на локальному стеку з однієї команди лежить у `evidence/contour.txt`, рядки логів цього прогону за його `trace_id` лежать у `evidence/contour-logs.txt`. Скріншот того самого трейса в Jaeger — `evidence/contour-trace.jpg`: `outbox.relay publish` сервісу `marketplace-relay` і `order.placed consume` сервісу `marketplace-consumer` стоять дочірніми спанами під `POST /orders`. Дашборд RED для Grafana збережено файлом `observability/grafana/dashboards/marketplace-red.json`, маршрути контуру `/orders`, `/orders/:id` і `/orders/:id/receipt` видно на ньому окремими серіями.

Прогони конвеєра:
- зелений `pr` на PR #18: https://github.com/Ok-Trygub/one-marketplace/actions/runs/46425936623
- зелений `deploy` у main, викочування в kind у раннері: https://github.com/Ok-Trygub/one-marketplace/actions/runs/46427314289
- teardown AWS-стека з шістьма нулями: https://github.com/Ok-Trygub/one-marketplace/actions/runs/45804755994

### Край системи: вебхук платіжного провайдера

Поповнення гаманця йде через зовнішнього провайдера. `POST /wallet/top-ups` з `Idempotency-Key` створює намір і заморожує суму. Провайдер підтверджує оплату на `POST /webhooks/payments`.

- Підпис: `Payment-Signature: t=<секунди>,v1=<hex>`, де `v1` — HMAC-SHA256 ключем `PAYMENT_WEBHOOK_SECRET` над рядком `<t>.` і сирими байтами тіла. Сирі байти зберігає `json({ verify })` до розбору JSON, тому той самий JSON з іншими пробілами не проходить. Порівняння через `timingSafeEqual`, вікно часу 300 с у обидва боки. Будь-яка невдача дає 401 у `application/problem+json`.
- Дедуп: `event_id` — первинний ключ `payment_webhook_events`, рядок пишеться в тій самій транзакції, що й зарахування. Повтор тієї ж події, також десять одночасних, дає 200 з `Webhook-Duplicate: true` і не зараховує вдруге.
- Звірка суми: сума з події порівнюється із замороженою в `wallet_top_ups`. Розбіжність дає 422, баланс і статус наміру не змінюються.

`npm run demo:webhook` на запущеному сервісі:

```
tampered-body-status=401
foreign-secret-status=401
stale-timestamp-status=401
first-delivery-status=200
first-delivery-outcome=credited
repeat-deliveries=5
repeat-duplicates=5
balance-delta=12345
frozen-amount=12345
amount-mismatch-status=422
balance-delta-after-mismatch=0
settled-top-up-status=succeeded
mismatched-top-up-status=pending
webhook=pass
```

### Запуск

Одна команда піднімає все, що потрібно головному контуру: PostgreSQL з томом, PgBouncer, RabbitMQ, обидва Redis, сховище, одноразові `migrate` і `seed`, `api`, `relay` і `consumer`. Образ застосунку збирається з `docker/Dockerfile`: multi-stage, distroless без shell, користувач 65532, токен збірки приходить BuildKit-секретом і не лишається в шарах.

Без доступу до сховища, з чистого клону:

```bash
eval "$(node scripts/dev-secrets.mjs)"
docker compose up -d --wait
npm run demo:contour
npm run demo:webhook
```

`scripts/dev-secrets.mjs` при першому виклику генерує пару ключів JWT, pepper і секрет вебхука, зберігає їх у `.secrets/local.env` з правами 600 і друкує як `export`. Каталог `.secrets/` у `.gitignore`, тому в репозиторії цих значень немає, а повторний виклик у новій оболонці дає ті самі значення, що вже має запущений стек. `demo:contour` і `demo:webhook` написані на вбудованих модулях Node, тому для них не потрібен `npm ci`.

Зі сховищем секретів значення дає Infisical:

```bash
NPM_TOKEN=local-build bash scripts/with-secrets.sh dev docker compose up -d --wait
npm run demo:contour
```

Тести і решта демо:

```bash
npm ci
npm run test:unit
npm run test:integration && npm run test:integration
npm run test:e2e
npm run test:contract
```

Застосунок перевіряє конфіг схемою Zod на старті. Зламаний конфіг зупиняє процес з кодом 1 і називає змінну:

```bash
env -u PAYMENT_WEBHOOK_SECRET node dist/src/server.js; echo "exit=$?"
```

Процес пише один JSON-рядок рівня `error`, у ньому `err.message` = `Invalid environment configuration: PAYMENT_WEBHOOK_SECRET: Invalid input: expected string, received undefined`, і виходить з `exit=1`. Закороткий секрет дає `Too small: expected string to have >=32 characters` для тієї ж змінної.

Тести:

| Набір | Що перевіряє | Проти чого |
|---|---|---|
| `test:unit` | підпис вебхука і звірку суми окремо від HTTP | чисті функції |
| `test:integration` | checkout під конкуренцією, outbox, relay, споживача, репозиторії; два прогони поспіль зелені | PostgreSQL і RabbitMQ у testcontainers |
| `test:e2e` | весь контур замовлення до чека, гаманець і вебхук, realtime, 401 і 403 | застосунок Nest через supertest, справжні БД і брокер |
| `test:contract` | Pact-контракт споживача | Pact mock-сервер |
| `verify:provider` | верифікація провайдера за контрактом із брокера, далі can-i-deploy | Pact broker, застосунок на справжній БД |

### Докази за блоками оцінювання

Кожен рядок — властивість з розділу 11 ТЗ, команда з колонки «чим показати» і результат мого прогону 2026-11-30 на цьому коміті. Команди демо запускаються після `eval "$(node scripts/dev-secrets.mjs)"` і змінних підключення з `## Grading`; демо ДЗ 14 і ДЗ 15 — після `docker compose stop api relay consumer`, бо вони самі запускають relay і споживача.

| Рядок | Команда | Результат |
|---|---|---|
| 11.1 домен, trade-offs, журнал | `### Архітектурна записка` | 8 питань перевірки домену, усі «так»; 8 trade-offs у формі «обрала X, бо Y, інакше Z»; журнал з 2026-08-28 до 2026-11-30 |
| 11.1 шари | `evidence/contour-logs.txt` | один `trace_id`, поле `layer`: `http`, `orders.controller`, `orders.service`, `orders.repo`, `outbox.relay`, `orders.consumer`; `demo:logs`: `layers=4` |
| 11.1 конфіг падає на старті | `env -u PAYMENT_WEBHOOK_SECRET node dist/src/server.js` | `exit=1`, у виводі `PAYMENT_WEBHOOK_SECRET` |
| 11.1 документація | `### Схема`, `openapi/openapi.yaml`, `### Запуск` | Mermaid-схема, OpenAPI 3.0.3, runbook запуску |
| 11.1 OWASP, додатково | `### OWASP Top 10:2025` | 10 категорій |
| 11.2 контур | `npm run demo:contour` | `top-up-status-before=pending`, `top-up-status-after=succeeded`, `create-status=201`, `receipt-status=200`, `final-status=paid`, `contour=pass` |
| 11.2 конкуренція | `npm run demo:race` | `attempts: 50`, `succeeded: 10`, `final stock: 0`, `rows with negative stock: 0`, exit 0; захист — `UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1` у `src/services/checkout.service.ts` |
| 11.2 контракт | `npx @redocly/cli lint openapi/openapi.yaml`; `npm run test:contract` | exit 0; Pact 2 з 2. `GET /orders` і `GET /products` віддають `next_cursor`, курсор перевіряє e2e-кейс `should page orders with an opaque cursor and refuse a forged cursor with 400`; запит без `Idempotency-Key` дає 400 у `application/problem+json`, кейс `should refuse an order without Idempotency-Key with 400 in problem+json` |
| 11.2 повтор без другого ефекту | `npm run demo:outbox`; `npm run demo:webhook` | `requests=2 replays=1 orders=1 outbox=1 effect=1`; друга оплата того самого поповнення з новим id події: `second-event-same-top-up-outcome=already_settled`, `balance-delta-after-second-event=0` |
| 11.3 дані, схема, міграції, seed | `npm run migrate:revert && npm run migrate:revert && npm run migrate`; `npm run seed` двічі | обидва відкати і повтор зелені; після двох seed 62 користувачі і 9 товарів, як і до; дані пережили `docker compose down` і `up` |
| 11.3 продуктивність | `npm run demo:nplus1` | naive 9 запитів на N=3 і 20 на N=7, `relations` 1 і 1 |
| 11.3 пулер і бекап | `bash scripts/restore-drill.sh`; `SHOW POOLS` | `MATCH`; `pool_mode = transaction`; RTO до 1 хвилини, RPO до 24 годин, `RESTORE-DRILL.md` |
| 11.3 кеш | `npm run demo:cache` | `concurrent=50 db-calls=1 db-calls-warm=0 cache-lru=1` |
| 11.3 файли | `npm run demo:upload`; `npm run demo:cdn` | `put-offline=200`; `direct=403` |
| 11.4 автентифікація | `npm run demo:reuse` | `r1-reuse=401 r2-after-reuse=401 family-revoked=2`, у лозі `refresh token reuse detected ... family revoked`; `algorithms: ['ES256']` у `src/auth/auth.module.ts` |
| 11.4 авторизація | `npm run demo:rbac`; `node scripts/realtime-demo.mjs` | `anon=401 own=200 foreign=403 role-denied=403 tampered=401`; `A_RECEIVED=1 B_RECEIVED=0` |
| 11.4 валідація | `demo:contour` | `invalid-body-status=400`, `application/problem+json` |
| 11.4 секрети | `git check-ignore -v .env .secrets/local.env .npm_token`; `npm run demo:image` | усі три ігноруються; `token-in-history=0 token-in-config=0 token-in-layers=0` |
| 11.4 край | `npm run demo:ratelimit`; `npm run demo:webhook` | `status=429 retry-after-seconds=10`; `accepted=1 rejected-signature=3 amount-mismatch=1 duplicates=1` |
| 11.4 сховище і ротація, додатково | `bash scripts/with-secrets.sh dev printenv PAYMENT_WEBHOOK_SECRET` і те саме з `prod`; лог старту | різні значення, коли в Infisical для `prod` задано власні значення, а не копії `dev`; на старті `[config] <змінна> fp=<12 hex>` для `JWT_PRIVATE_KEY`, `REFRESH_TOKEN_PEPPER`, `PAYMENT_WEBHOOK_SECRET`, `STORAGE_SECRET_KEY`, після ротації змінюється лише відбиток ротованої змінної |
| 11.5 фон | `demo:contour` | `receipt-first-status=404`, потім `receipt-status=200` |
| 11.5 доставка | `npm run demo:crash-write`; `demo:crash-relay`; `demo:duplicate`; `demo:publish` | `write-failed=1 outbox=0 deliveries=0`; `deliveries=2 effect=1`; `deliveries=2 effect=1 skipped=1`; `prefetch=10` |
| 11.5 конкурентна обробка | `npm run demo:workers`; `demo:dlq` | `оброблено двічі: 0`; `work=0 dlq=1 dlq-reason=rejected` |
| 11.5 realtime | `node scripts/realtime-demo.mjs`, `--same-room` | `A_RECEIVED=1 B_RECEIVED=0`; `B_RECEIVED=1` |
| 11.6 локальний запуск | чиста копія, порожнє оточення: `eval "$(node scripts/dev-secrets.mjs)"; docker compose up -d --wait` | `compose-exit=0`, `contour=pass`, `webhook=pass`; сервіси чекають `service_healthy` і `service_completed_successfully` |
| 11.6 образ | `npm run demo:image`; `demo:gates` | `stages=2 shell-inside=0 runtime-uid=65532 token-in-layers=0`; `scan-ok=0 scan-broken=1` |
| 11.6 розгортання кодом | `npm run up`, `demo:rollout`, `demo:pdb` у kind | api 2 з 2, relay 1 з 1, consumer 1 з 1; `requests=6029 ok=6029 failed=0`; `evict-1=201 evict-2=429`; контур і вебхук проти кластера `pass` |
| 11.6 поза локальною машиною | прогін `deploy` у main | https://github.com/Ok-Trygub/one-marketplace/actions/runs/46427314289; teardown із шістьма нулями: https://github.com/Ok-Trygub/one-marketplace/actions/runs/45804755994 |
| 11.7 health-check | `curl /healthz`, `curl /readyz`, потім SIGTERM | 200 і 200; після SIGTERM `healthz=200 readyz=503` |
| 11.7 логи | `npm run demo:logs` | `distinct-trace-ids=1 burst-uneven=0 secret-in-logs=0` |
| 11.7 моніторинг | `npm run demo:trace`; `demo:contour` з `TRACE_API_URL` і `PROMETHEUS_URL` | `trace-matches-log=1 server-span-route=1`; `trace-services=marketplace-api,marketplace-consumer,marketplace-relay`; дашборд `observability/grafana/dashboards/marketplace-red.json` |
| 11.7 тести | `npm run test:integration && npm run test:integration`; `test:e2e`; `test:unit` | 24 з 24 двічі; 33 з 33; 11 з 11 |
| 11.7 pipeline | прогін `pr`; `npm run demo:gates` | https://github.com/Ok-Trygub/one-marketplace/actions/runs/46425936623; `types-broken=2 contract-broken=1 arch-broken=1 scan-broken=1` при `-ok=0` |

### Архітектурна записка

**Домен.** Маркетплейс з трьома ролями: покупець, продавець, адміністратор. Основна сутність — замовлення. Воно народжується в checkout, який конкурує за склад і баланс, далі живе в станах `pending`, `paid`, `cancelled` і породжує подію `order.placed`, з якої фоновий споживач видає чек. Гроші заходять у систему лише через підписаний вебхук провайдера.

**Перевірка домену.**

| Питання | Відповідь для цього домену |
|---|---|
| Чи є в сутності стан, а не лише CRUD | так: `pending`, `paid`, `cancelled` з дозволеними переходами в `OrderStatusService`, намір поповнення `pending` → `succeeded` |
| Чи є незворотна або обмежена операція | так: checkout списує склад і баланс, зарахування вебхука збільшує баланс |
| Чи є конкуренція за спільний ресурс | так: останні одиниці товару і баланс покупця, `demo:race` дає 50 запитів на 10 одиниць |
| Чи є повтор того самого запиту | так: `Idempotency-Key` на замовленні, поповненні й товарі, `event_id` на вебхуку, `message_id` у споживача |
| Чи є асинхронна частина | так: outbox → relay → RabbitMQ → споживач → чек |
| Чи є зовнішня система, якій не можна вірити | так: платіжний провайдер, перевіряється підпис, дедуп і сума |
| Чи потрібні різні права | так: роль перевіряє гард, власність перевіряє запит |
| Чи потрібен результат наживо | так: статус замовлення через WebSocket і SSE лише власнику |

**Trade-offs.**

- Обрала атомарний `UPDATE ... WHERE stock >= $1 RETURNING` замість `SELECT ... FOR UPDATE`, бо перевірка, зміна і блокування рядка стають одним оператором. Інакше коштувало б зайвого round trip і довшого утримання блокування під 50 паралельними checkout.
- Обрала transactional outbox замість публікації в брокер після коміту, бо подія і замовлення комітяться разом. Інакше падіння процесу між комітом і публікацією губило б подію, а повтор публікації до коміту давав би подію про замовлення, якого немає.
- Обрала ідемпотентність у БД з унікальним індексом замість Map у пам'яті, бо ключ має пережити рестарт і другий інстанс. Інакше повтор після рестарту створив би друге замовлення або другий товар. Так і було з `POST /products` до курсової, Map замінено таблицею `idempotency_keys`.
- Обрала HMAC над сирими байтами вебхука замість підпису над розібраним JSON, бо JSON.parse і JSON.stringify не зберігають байти. Інакше підпис або ламався б на чесних запитах, або приймав би змінене тіло з іншим порядком полів.
- Обрала PgBouncer у transaction mode замість прямих з'єднань, бо кілька процесів і реплік ділять обмежену кількість з'єднань PostgreSQL. Інакше коштувало б усього, що живе довше за транзакцію: налаштувань сесії, іменованих prepared statements, advisory-блокувань. Тому вся робота йде всередині `dataSource.transaction`, а PgBouncer тримає `max_prepared_statements` і `server_reset_query = DISCARD ALL`.
- Обрала ES256 access-токени на 10 хвилин з ротацією refresh і відкликанням сім'ї при повторі замість довгих сесійних токенів, бо вкрадений токен має скінченне життя. Інакше коштувало б Redis-denylist на кожен запит, тому при недоступному Redis запит отримує 503, а не пропуск.
- Обрала distroless-образ і kind з Pulumi замість образу з shell і ручного `kubectl apply`, бо в образі немає чим скористатися після проникнення, а стан кластера описаний кодом. Інакше коштувало б healthcheck без shell, тому перевірка в compose йде через `/nodejs/bin/node`.
- Обрала власний гейт OIDC з перевіркою підпису по `jwks_uri` замість хмарної ролі, бо платного акаунта немає. Інакше коштувало б картки й ризику рахунку, як показав AWS-стек, знесений teardown-прогоном.

**Журнал рішень.**

| Дата | Що змінилось | Чому |
|---|---|---|
| 2026-08-28 | NestJS-заготовка, контролери, сервіси | старт курсового |
| 2026-09-02 | конфіг через Zod, падіння на старті | зламаний конфіг має зупиняти процес, а не жити до першого запиту |
| 2026-09-10 | PostgreSQL, таблиці, індекси | дані мають переживати рестарт, запити каталогу мають іти по індексах |
| 2026-09-16 | TypeORM, міграції, гроші в цілих центах | `numeric` приходив рядком і ламав арифметику |
| 2026-09-18 | транзакційний checkout, воркери на `SKIP LOCKED`, повтор на `40001` і `40P01` | без цього 50 паралельних checkout продавали більше, ніж є на складі |
| 2026-09-22 | PgBouncer, `backup.sh`, restore-drill | бекап без доведеного відновлення нічого не гарантує |
| 2026-09-24 | testcontainers, e2e, Pact і can-i-deploy | моки БД не ловлять помилок SQL, а зміну контракту має ловити машина |
| 2026-10-05 | realtime через WebSocket і SSE | власник має бачити статус без опитування |
| 2026-10-08 | RabbitMQ з DLX і ідемпотентним споживачем | важка робота після checkout не має тримати HTTP-запит |
| 2026-10-21 | outbox, inbox, ключ ідемпотентності замовлення в БД | публікація після коміту губила події, Map губила ключі |
| 2026-10-23 | Redis: кеш, single-flight, ліміти, BullMQ | каталог під навантаженням бив по БД, край не мав ліміту |
| 2026-11-02 | JWT з ротацією refresh і відкликанням сім'ї | сесійні токени жили довше, ніж потрібно |
| 2026-11-05 | файли напряму в S3-сумісне сховище | файли через API тримали з'єднання і пам'ять |
| 2026-11 | distroless, kind, Pulumi, викочування з failed=0 | розгортання має бути кодом і переживати оновлення під навантаженням |
| 2026-11 | pino з trace_id, RED-метрики, OpenTelemetry, дашборд файлом | без корелятора неможливо зібрати один запит з логів |
| 2026-11 | AWS-стек на LocalStack з teardown у CI | інфраструктура, яку не знесли, коштує грошей |
| 2026-11 | конвеєр з чотирма двобічними гейтами, OIDC, promote за digest | гейт, який не вміє сказати «ні», лише звіт |
| 2026-11-30 | вебхук провайдера для гаманця, чек через API, trace context через outbox, повний стек у compose, relay і consumer у кластері | контур мав пройти від запиту до фонового результату і бути видимим у логах і трейсах як один сценарій |
| 2026-11-30 | справжня курсорна пагінація `GET /orders` і `GET /products`, ідемпотентність товарів у БД, відбитки секретів на старті, `scripts/dev-secrets.mjs` | `next_cursor` завжди був `null`, Map не переживала рестарт, ротацію треба показувати без розкриття значення, запуск з чистого клону не мав вимагати ручної генерації ключів |

### Блоки: шлях курсу чи власний

| Блок | Реалізовано | Шлях | Чим замінено і чому |
|---|---|---|---|
| Архітектурна записка, ДЗ 0 | так | курсу | |
| Docker, ДЗ 2 | так | курсу | |
| API і OpenAPI, ДЗ 6 | так | курсу | спека `openapi/openapi.yaml`, валідатор запитів, oasdiff у конвеєрі |
| Конфігурація і секрети, ДЗ 7 | так | курсу | Infisical, `scripts/with-secrets.sh` |
| PostgreSQL, ДЗ 8 | так | курсу | |
| ORM, ДЗ 9 | так | курсу | TypeORM |
| Транзакції, ДЗ 10 | так | курсу | |
| Pooling, бекапи, ДЗ 11 | так | курсу | PgBouncer, `backup.sh`, restore-drill |
| Тестування, ДЗ 12 | так | курсу | testcontainers, supertest, Pact |
| Realtime, ДЗ 13 | так | курсу | WebSocket і SSE |
| RabbitMQ, ДЗ 14 | так | курсу | |
| Saga, outbox, idempotency, ДЗ 15 | так | курсу і власний | outbox, inbox і ключі в БД як у курсі; платіжний вебхук закриває поповнення гаманця, а не оплату замовлення, бо checkout платить з балансу і ця модель вже доведена `demo:race` |
| Redis, ДЗ 16 | так | курсу | ioredis, BullMQ |
| Автентифікація й авторизація, ДЗ 17 | так | курсу | `@nestjs/jwt` з ES256 |
| Файли, ДЗ 18 | так | курсу | S3 API на versitygw замість MinIO, бо образів MinIO більше немає в Docker Hub, властивість та сама: presigned URL, multipart, приватний бакет |
| Docker Advanced і Kubernetes, ДЗ 19 | так | курсу | Pulumi, kind |
| Observability, ДЗ 20 | так | курсу | pino, prom-client, OpenTelemetry, Jaeger, Grafana |
| AWS Core, ДЗ 21 | так | запасна смуга | LocalStack замість AWS, бо без платіжної картки |
| CI/CD, ДЗ 22 | так | курсу і власний | хмарний OIDC замінено власним гейтом з перевіркою підпису, бо хмарного акаунта немає |

### Змінні оточення

| Змінна | Джерело | Навіщо |
|---|---|---|
| `PORT` | compose, Pulumi-програма | порт HTTP |
| `DATABASE_URL` | сховище | PgBouncer з паролем; у compose збирається з `DB_PASSWORD` |
| `DB_URL`, `DB_PASSWORD_FILE` | `.env` розробника і файл `secrets/db_password` поза git | старий шлях без `DATABASE_URL` |
| `DB_PASSWORD` | сховище | пароль БД для compose і скриптів міграцій |
| `BROKER_URL` | сховище | RabbitMQ |
| `REDIS_URL` | сховище | Redis кешу |
| `REDIS_QUEUE_URL` | сховище | Redis denylist і BullMQ |
| `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`, `JWT_KID` | сховище | підпис і перевірка access-токенів |
| `JWT_PREVIOUS_KID`, `JWT_PREVIOUS_PUBLIC_KEY` | сховище, лише під час ротації ключа | перевірка токенів, підписаних попереднім ключем |
| `REFRESH_TOKEN_PEPPER` | сховище | HMAC refresh-токенів |
| `PAYMENT_WEBHOOK_SECRET` | сховище | HMAC вебхука провайдера, не коротше 32 символів |
| `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_BUCKET` | сховище | об'єктне сховище |
| `LOG_LEVEL`, `TIMEOUT_MS`, `STARTUP_DELAY_MS`, `SHUTDOWN_DRAIN_MS` | значення за замовчуванням у схемі, Pulumi-програма | рівень логів, таймаут пулу, затримка готовності, вікно дренажу |
| `OTEL_SERVICE_NAME` | compose, Pulumi-програма | ім'я сервісу в трейсах і логах: api, relay, consumer |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | сховище; у compose з `COMPOSE_OTLP_ENDPOINT` | куди відправляти спани |
| `NPM_TOKEN` | оточення збірки | BuildKit-секрет образу, у шари не потрапляє |

Значення в `docker-compose.yml` для PostgreSQL, RabbitMQ і сховища — локальні початкові паролі стенда розробника. `rotate.sh` змінює пароль БД на живій системі, див. `### Password rotation`. Ключ підпису JWT ротується через пару `JWT_PREVIOUS_KID` і `JWT_PREVIOUS_PUBLIC_KEY`: новий ключ підписує, старий ще перевіряє, поки не спливуть видані ним токени.

### OWASP Top 10:2025

| Категорія | Застосовна | Що зроблено або чому не робимо |
|---|---|---|
| A01 Broken Access Control | так | роль перевіряє `RolesGuard`, власність замовлення, чека й поповнення перевіряє запит, realtime віддає подію лише власнику; e2e перевіряють 401 і 403 |
| A02 Security Misconfiguration | так | конфіг перевіряється схемою на старті, distroless без shell, процес не від root, у кластері `allowPrivilegeEscalation: false` |
| A03 Software Supply Chain Failures | так | `npm ci` з lock-файлом, екшени запінені за SHA, образ сканується trivy з порогом, деплоїться той самий digest, що зібрано |
| A04 Cryptographic Failures | так | ES256 для токенів, refresh зберігається HMAC-хешем з pepper, паролі через scrypt, порівняння підписів через `timingSafeEqual` |
| A05 Injection | так | SQL лише з параметрами, тіла запитів проходять OpenAPI-валідацію з `additionalProperties: false` |
| A06 Insecure Design | так | незворотні операції ідемпотентні, сума вебхука звіряється із замороженою, ліміт запитів зі спільним сховищем |
| A07 Authentication Failures | так | короткий access-токен, ротація refresh, відкликання сім'ї при повторі, logout через denylist |
| A08 Software or Data Integrity Failures | так | вебхук приймається лише з підписом над сирим тілом і в межах вікна часу, події дедуплікуються |
| A09 Security Logging and Alerting Failures | частково | структурні логи з trace_id, токени й паролі редагуються; алертингу немає, бо немає чергового, який би на нього реагував |
| A10 Mishandling of Exceptional Conditions | так | усі помилки віддаються в `application/problem+json` без стеку, при недоступному Redis запит отримує 503, а не пропуск, relay переживає тимчасову помилку БД |

## Configuration

| Variable | Source | Purpose |
|---|---|---|
| `PORT` | Infisical, `.env` for a local run | port the HTTP server listens on |
| `DB_URL` | Infisical, `.env` for a local run | PgBouncer host, port, database and user, without a password |
| `DATABASE_URL` | Infisical | full connection string through PgBouncer for `scripts/backup.sh` and `scripts/restore-drill.sh` |
| `DB_PASSWORD_FILE` | `.env`, default `secrets/db_password` | path to the file with the database password |
| `BROKER_URL` | Infisical, `.env` for a local run | AMQP address of RabbitMQ with the dev credentials from `docker-compose.yml` |
| `LOG_LEVEL` | `.env`, default `info` | minimum log level |
| `TIMEOUT_MS` | `.env`, default `5000` | database connection timeout |

`.env.example` is the configuration contract with fake values. The real `.env` and `secrets/db_password` are not committed. The database password is never read from the environment.

### Environment variables

Application configuration is validated on startup using Zod through NestJS `ConfigModule`.

```env
PORT=5001
DB_URL=postgres://app_user@localhost:5432/marketplace
DB_PASSWORD_FILE=secrets/db_password
BROKER_URL=amqp://app_user:first-pass@localhost:5672
LOG_LEVEL=info
TIMEOUT_MS=5000
```

`PORT` is required. `DB_URL` provides the host, port, database and user; the password comes from the secret file. When `DATABASE_URL` is set, for example by a testcontainer in the test suites, it takes precedence over `DB_URL` and the password file. Use `localhost` when running on the host and `postgres` when running through Compose.

`DB_PASSWORD_FILE` is the path to the file with the database password, resolved from the working directory.

Default: `secrets/db_password`.

`LOG_LEVEL` accepts only:

* `debug`
* `info`
* `warn`
* `error`

Default: `info`.

`TIMEOUT_MS` must be a positive integer.

Default: `5000`.

Invalid configuration causes the application to fail during startup.

Check that `.env.example` matches the Zod schema:

```bash
npm run check:env
```

### PostgreSQL and PgBouncer

Start the database stack:

```bash
docker compose up -d --wait
```

This starts Postgres and PgBouncer in front of it. The application, TypeORM and every demo connect to PgBouncer on port `6432`; Postgres on port `5432` stays published for backups and debugging.

```text
Database: marketplace
User: app_user
PgBouncer: 127.0.0.1:6432
Postgres: 127.0.0.1:5432
```

PgBouncer config lives in `pgbouncer/pgbouncer.ini`, the user list in `pgbouncer/userlist.txt`. The user list holds the development password from `docker-compose.yml`; in production it is generated from the vault at deploy time. After editing either file run `docker compose restart pgbouncer`. Admin console:

```bash
PGPASSWORD=first-pass psql -h 127.0.0.1 -p 6432 -U app_user -d pgbouncer -c "SHOW POOLS"
```

The database password for the HTTP application is stored in:

```text
secrets/db_password
```

The `secrets/` directory is excluded from Git and Docker build context. The development credentials of the Postgres container itself stay in `docker-compose.yml`, so a fresh clone can start the database without any secret.

**Why transaction mode.** `pool_mode = transaction` hands a server connection to a client only for the duration of one transaction, so 200 clients share 10 server connections and the pool survives many application instances. The price is everything that lives longer than a transaction: session settings such as `SET search_path` or `SET timezone` do not carry over to the next transaction, named prepared statements are bound to a connection the client no longer has, `LISTEN`/`NOTIFY` subscriptions and session-level advisory locks stay on a connection that is handed to someone else, and `WITH HOLD` cursors and temporary tables disappear with the session. This project survives it because all work runs inside `dataSource.transaction`, the `pg` driver does not name its prepared statements, `max_prepared_statements = 200` lets PgBouncer track the rest, and `server_reset_query = DISCARD ALL` cleans a connection before reuse.

### Application

Start the application together with PostgreSQL:

```bash
docker compose --profile app up -d --build
```

The application connects to PostgreSQL over the Docker network, so it runs inside Compose rather than on the host.

The development image with a bind mount and file watching lives in a separate Compose file and is not picked up automatically:

```bash
docker compose --profile app -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```

The application listens on port `5001`.

Check the health endpoint:

```bash
curl http://localhost:5001/health
```

Expected response:

```json
{
  "status": "ok",
  "database": true,
  "uptime": 39.67
}
```

### Password rotation

Database password rotation is performed by:

```bash
bash rotate.sh
```

The script:

1. changes the PostgreSQL password using `ALTER ROLE`;
2. updates `secrets/db_password`;
3. terminates existing connections for `app_user`.

The application process is not restarted: `uptime` in `/health` keeps growing after rotation.

After rotation, verify the database connection:

```bash
curl http://localhost:5001/health
```

The expected response remains:

```json
{
  "status": "ok",
  "database": true,
  "uptime": 39.67
}
```

The script also rewrites `pgbouncer/userlist.txt` and restarts PgBouncer, so the pooler keeps accepting the application; keep the development password in the committed file. The TypeORM data layer and the backup scripts need the new password too: update `DB_PASSWORD` and `DATABASE_URL` in Infisical, or export them in the shell together with `SKIP_VAULT=1`.

### Infisical

Application configuration is stored in an Infisical project, so a local run does not need `.env` at all:

```bash
infisical run -- npm run start
```

The project holds `PORT`, `DB_URL` and `DB_PASSWORD`.

The database password is never read from the environment by the application. It is read from `secrets/db_password` on every new connection, and that is what makes rotation without a restart possible.

On a fresh checkout the secret file can be materialised from Infisical:

```bash
npm run secrets:seed
```

The script refuses to overwrite an existing `secrets/db_password`: after a rotation the file holds the current password while Infisical may still hold the previous one. Pass `--force` to reset it deliberately.

### Docker

Build the application image:

```bash
docker build -t myapp .
```

Local secrets are excluded from the Docker build context through `.dockerignore`.

The image must not contain:

```text
.env
secrets/
```

Verify that `.env` is absent:

```bash
docker run --rm myapp sh -c 'cat /app/.env' 2>&1
```

Verify that no database password is present in image environment variables:

```bash
docker inspect --format '{{.Config.Env}}' myapp
```

Verify that no password is present in Docker build history:

```bash
docker history --no-trunc myapp | grep -i password
```

## Database

Main table: `orders`. Search table: `products`.

Bring up the database on a fresh clone:

```bash
docker compose down -v && docker compose up -d --wait postgres
```

Connect to it:

```bash
docker compose exec postgres psql -U app_user -d marketplace
```

Run all steps in the grader order. Each SQL file is passed to `psql` inside the container through stdin:

```bash
docker compose exec -T postgres psql -U app_user -d marketplace -v ON_ERROR_STOP=1 < db/schema.sql
docker compose exec -T postgres psql -U app_user -d marketplace -v ON_ERROR_STOP=1 < db/seed.sql
(echo "EXPLAIN (ANALYZE, BUFFERS)"; cat db/queries/q1.sql) | docker compose exec -T postgres psql -U app_user -d marketplace
docker compose exec -T postgres psql -U app_user -d marketplace -v ON_ERROR_STOP=1 < db/indexes.sql
docker compose exec -T postgres psql -U app_user -d marketplace -c "ANALYZE;"
(echo "EXPLAIN (ANALYZE, BUFFERS)"; cat db/queries/q1.sql) | docker compose exec -T postgres psql -U app_user -d marketplace
```

Repeat the two `EXPLAIN` lines for `q2.sql`, `q3.sql` and `q4.sql`. Run `q4.sql` two or three times after the indexes, the first run is cold.

Files:

```text
db/schema.sql        tables, constraints, generated tsvector column
db/seed.sql          5,000 users, 126,000 products, 200,000 orders, ~400,000 order items, VACUUM (ANALYZE)
db/indexes.sql       composite, partial, expression and GIN indexes plus two foreign key indexes on order_items
db/queries/q1..q4    real API queries, one statement per file
db/OPTIMIZATIONS.md  EXPLAIN plans before and after, foreign key indexes, morphology section
```

## TypeORM

`synchronize: false` in `src/data-source.ts`; the schema is created by the migration in `src/migrations/`. Connection values `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` come from `process.env`, injected by `scripts/with-secrets.sh` from Infisical.

```bash
npm run build
npm run migrate
npm run migrate:show
npm run migrate:revert
npm run seed
npm run demo:nplus1
npm run report
```

### onDelete

| Foreign key | onDelete | Why |
|---|---|---|
| `orders.user_id` → `users` | `RESTRICT` | order history must survive; a user with orders cannot be deleted |
| `order_items.product_id` → `products` | `RESTRICT` | a receipt keeps the product it refers to |
| `order_items.order_id` → `orders` | `CASCADE` | lines have no meaning without their order |

### Indexes

Five of the six indexes from `db/indexes.sql` are declared on the entities; `orders (user_id, created_at)` is unique. The expression index `users (lower(email))` is replaced by the check constraint `email = lower(email)`: TypeORM cannot declare expression indexes, so emails are stored lowercased and `WHERE email = lower($1)` is served by the unique index on `email`. `@Index` cannot express `DESC` either, so the two `created_at` indexes are ascending; a B-tree is scanned backwards at the same cost.

### Seed

`npm run seed` is idempotent, including two runs in parallel. Every natural key is backed by a unique constraint: `users.email`, `products.name`, `orders (user_id, created_at)`. Rows are inserted with `ON CONFLICT DO NOTHING`, and an order is inserted together with its items in one transaction. Row counts after any number of runs:

```bash
docker compose exec postgres psql -U app_user -d marketplace -c "SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM products) AS products, (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM order_items) AS order_items"
```

```text
 users | products | orders | order_items
-------+----------+--------+-------------
     6 |        8 |      7 |          12
```

### N+1

Graph `order → items → product`, queries counted by a custom `Logger` with `logging: ['query']`:

| Strategy | N = 3 | N = 7 |
|---|---|---|
| naive, query per element in a loop | 9 | 20 |
| `relations` / LEFT JOIN | 1 | 1 |
| `relationLoadStrategy: 'query'` | 4 | 4 |

Naive is `1 + N + M` where `M` is the number of order items. The fixed variants do not depend on `N`. The `query` strategy issues one query per relation level plus one service query in which TypeORM maps items back to their orders, hence 4 instead of 3, within the `1 + 2 × levels` bound.

### Repository vs QueryBuilder

`npm run report` prints revenue per product across paid orders through `createQueryBuilder().getRawMany()` with `JOIN`, `SUM` and `GROUP BY`. `Repository` is used whenever the result is a set of entities: reading, writing and loading relations. `QueryBuilder` is used whenever the result is not an entity: aggregates, grouping, raw rows. `SUM` comes back as a `bigint` string, so the report formats money through `BigInt` and never through `Number`.

## Конкурентність

```bash
npm run demo:race
npm run demo:workers
npm run demo:retry
```

| Demo | My run |
|---|---|
| `demo:race` | 50 parallel checkouts on `stock = 10`: 10 succeeded, final stock 0, rows with negative stock 0 |
| `demo:workers` | own queue per run: 20 regular jobs and 1 poison job, 4 workers, 5 each, processed twice 0, poison job marked `failed` after 3 attempts while all workers keep running, 539 ms against 2000 ms sequentially |
| `demo:retry` | 3 concurrent debits under `REPEATABLE READ`: 3 caught `40001`, each retried, final balance 970000 as expected |

**Atomic UPDATE vs pessimistic lock.** Checkout uses `UPDATE ... SET stock = stock - $1 WHERE id = $2 AND stock >= $1 RETURNING`. The check, the change and the row lock are one statement, so there is no window between reading and writing; zero returned rows means sold out and the transaction rolls back as a whole. `SELECT ... FOR UPDATE` is equally safe but costs an extra round trip, holds the lock longer and leaves application code between the read and the write. Checkout does not need the row data to decide, so the atomic form is used.

**Why retry catches only 40001 and 40P01.** Serialization failure and deadlock mean the transaction lost a timing race while data and code are correct, so running it again from the start, reads included, is expected to succeed. Any other error is deterministic or ambiguous: a constraint violation fails the same way again, and after a broken connection a blind retry could apply the change twice.

## Data layer ops

```text
scripts/backup.sh          pg_dump -Fc through PgBouncer into backups/<db>-<date>.dump, verified with pg_restore --list
scripts/restore-drill.sh   restores the latest dump into a new empty postgres:17 container, compares control values, prints MATCH
backup.cron                nightly schedule at 03:00, adjust the repository path for the target host
RESTORE-DRILL.md           drill protocol with measured RTO and RPO
```

Both scripts take the connection from `DATABASE_URL`, which `scripts/with-secrets.sh` injects from the vault. Only the user, password and database name are used: the dump runs inside the `postgres` container and reaches PgBouncer as `pgbouncer:6432`.

Backup:

```bash
bash scripts/with-secrets.sh dev bash scripts/backup.sh
```

Prints the dump path and size. The last 7 dumps are kept, the directory `backups/` is outside Git.

Restore drill:

```bash
bash scripts/with-secrets.sh dev bash scripts/restore-drill.sh
```

Takes the latest dump, restores it into a fresh container, compares row counts of every table and `count | sum(total)` of `orders`, prints `MATCH` or exits with code 1, and removes the container. Run it right after a backup: a drill compares against the live database, so writes in between produce an honest `MISMATCH`.

Restore into the real database, for example after `docker compose down -v`:

```bash
docker compose up -d --wait
docker compose exec -T postgres pg_restore --no-owner --no-privileges -U app_user -d marketplace < backups/<file>.dump
```

The host `pg_restore` may be older than the server, so archive inspection and restores run inside the container.

## Тестування

```bash
npm run test:integration   # repositories against postgres:16-alpine started by testcontainers
npm run test:e2e           # full Nest application through supertest, database from a testcontainer
npm run test:contract      # Pact consumer test, writes pacts/marketplace-frontend-marketplace-api.json
npm run verify:provider    # Pact provider verification of the real application
```

Docker must be running: every suite starts its own Postgres container from the test code. Tests are compiled by `tsc` together with the application and run from `dist/test`; `jest.config.js` sets `reporters: ['default']` and `maxWorkers: 1`.

**Isolation.** Every test file starts its own container and runs the migrations, and `TRUNCATE ... RESTART IDENTITY CASCADE` clears all tables before each test. A transaction-with-rollback strategy would not work here: checkout and the worker open their own transactions through `dataSource.transaction`, and TypeORM would commit them independently of the test transaction. Truncating five small tables costs milliseconds, and a fresh container per file keeps files independent, so the suite is green on any number of consecutive runs. Test data comes from builders in `test/integration/testkit/builders.ts` (`aUser`, `aProduct`, `anOrder`) with unique defaults.

**Contract.** The consumer `marketplace-frontend` describes two interactions of `marketplace-api`: `GET /orders/{id}` under the state `order with id 1 exists` and `GET /products` under `products exist`. Both paths come from `openapi/openapi.yaml`. The generated contract in `pacts/` is committed. `verify:provider` starts the real application on a random port with a testcontainer database, seeds the provider states with `INSERT ... ON CONFLICT DO NOTHING` and verifies every interaction. Without `PACT_BROKER_URL` it reads the local pact file; with it, it fetches the contract from the broker and publishes the result (`publishVerificationResult: true`). The code reads only `process.env.PACT_BROKER_URL` and `process.env.PACT_BROKER_TOKEN`; the token is sent only when set, the local broker has no authentication.

Two ways to run the verification against the broker:

```bash
bash scripts/with-secrets.sh dev npm run verify:provider          # primary: PACT_BROKER_URL comes from the vault
PACT_BROKER_URL=http://127.0.0.1:9292 npm run verify:provider     # grader form: the value is passed directly
```

**Broker locally.** `docker compose up -d --wait` starts `pact-broker` on `http://127.0.0.1:9292` next to Postgres and PgBouncer; it keeps its data in an SQLite file inside the container. The gate sequence, run for version `5d8984d` (the git short sha, used for both pacticipants):

```bash
export PACT_BROKER_URL=http://127.0.0.1:9292
export PACT_VERSION=$(git rev-parse --short HEAD)
curl -X PUT "$PACT_BROKER_URL/pacts/provider/marketplace-api/consumer/marketplace-frontend/version/$PACT_VERSION" -H 'Content-Type: application/json' --data-binary @pacts/marketplace-frontend-marketplace-api.json
npm run verify:provider
curl "$PACT_BROKER_URL/can-i-deploy?pacticipant=marketplace-frontend&version=$PACT_VERSION&to=prod"
curl -X PUT "$PACT_BROKER_URL/pacticipants/marketplace-api/versions/$PACT_VERSION/tags/prod" -H 'Content-Type: application/json'
curl "$PACT_BROKER_URL/can-i-deploy?pacticipant=marketplace-frontend&version=$PACT_VERSION&to=prod"
```

can-i-deploy before the `prod` tag:

```json
{"summary":{"deployable":null,"reason":"There is no verified pact between version 5d8984d of marketplace-frontend and the latest version of marketplace-api with tag prod (no such version exists)","success":0,"failed":0,"unknown":1}}
```

can-i-deploy after the `prod` tag:

```json
{"summary":{"deployable":true,"reason":"All required verification results are published and successful","success":1,"failed":0,"unknown":0}}
```

**CI.** `.github/workflows/contract.yml` runs the job `contract` on every push and pull request: broker and `redis-queue` from compose, the second one because the guard on `GET /orders/{id}` checks the token denylist, `test:contract`, publish, `verify:provider` with `PACT_VERSION=${{ github.sha }}`, then a can-i-deploy step that queries the broker matrix for both pacticipant versions and fails the job unless `deployable` is `true`. `PACT_BROKER_URL` and `PACT_BROKER_TOKEN` come from GitHub secrets, with the local compose address as the default.

## Realtime

A status change of an order reaches connected clients at once, over two transports fed by one bus.

```
PATCH /orders/:id/status → OrderStatusService → OrderEventsService
                                                   ├─ OrdersGateway   → room orders:<id>
                                                   └─ GET /orders/:id/events
```

- `src/services/order-status.service.ts` changes the status with one atomic `UPDATE` and publishes the event. Allowed transitions: `pending ⇄ paid`, `pending → cancelled`, `paid → cancelled`; anything else is `409`.
- `src/services/order-events.service.ts` is the bus: an RxJS `Subject` plus an in-memory buffer of the last 100 events per order, kept for at most 1000 orders with the least recently changed order evicted first. Event numbers grow per order, starting from 1.
- `src/gateways/orders.gateway.ts` is the socket.io gateway. The client sends `join` with `{ orderId }` and gets an ack. The socket enters the room `orders:<id>` only when the access token in `auth.token` of the handshake is valid and belongs to the owner of the order; otherwise the ack is `UNAUTHORIZED`, `UNAVAILABLE`, `FORBIDDEN` or `ORDER_NOT_FOUND`. The event `order.status` goes only to that room.
- `GET /orders/:id/events` is the SSE stream of the same events with `id:`, `event:` and `data:`. It needs `Authorization: Bearer <access token>`: without a valid token the answer is `401`, for a buyer who does not own the order it is `403`. A new connection receives only new events; with `Last-Event-ID: N` it first receives the buffered events with a number greater than `N`. The stream ends after logout and at the token `exp`.

Both channels verify the same access token as the HTTP API, see [Auth](#auth). A browser `EventSource` cannot set headers, so a browser client would carry the token in a cookie.

Start the application on port 3000, after the database is up, migrated and seeded as in [Grading](#grading):

```bash
npm run build
PORT=3000 node dist/src/server.js
```

Demo of room isolation. It logs in as two seeded buyers and the seeded seller, takes an order of each buyer, connects two socket.io clients with the buyers' tokens, changes the status of order A as the seller and prints what each client received:

```bash
node scripts/realtime-demo.mjs; echo "exit=$?"               # different rooms: A_RECEIVED=1, B_RECEIVED=0, exit=0
node scripts/realtime-demo.mjs --same-room; echo "exit=$?"   # both clients in the room of order A: A_RECEIVED=1, B_RECEIVED=1, exit=0
```

SSE by hand, as the seeded buyer and the seeded seller, with the id of an order of that buyer that is not cancelled:

```bash
login() { curl -s -X POST http://localhost:3000/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$1\",\"password\":\"marketplace-dev\"}" | node -pe "JSON.parse(require('fs').readFileSync(0)).access_token"; }
BUYER=$(login olena.shevchenko@gmail.com)
SELLER=$(login taras.oliinyk@outlook.com)
curl -sN -H "Authorization: Bearer $BUYER" http://localhost:3000/orders/1/events &
curl -s -X PATCH http://localhost:3000/orders/1/status -H 'Content-Type: application/json' -H "Authorization: Bearer $SELLER" -d '{"status":"pending"}'
curl -sN --max-time 2 -H "Authorization: Bearer $BUYER" -H 'Last-Event-ID: 3' http://localhost:3000/orders/1/events
```

**Two instances.** With two instances behind a load balancer a status change handled by the first instance reaches only the clients connected to the first one, because the rooms and the event buffer live in the memory of one process, and a restart empties the buffer; the cure is the socket.io Redis adapter for the rooms and a shared bus such as Redis Pub/Sub for the SSE stream and its buffer.

## Trade-offs: WebSocket vs SSE

| Criterion | WebSocket, socket.io | SSE |
|---|---|---|
| Channel direction | Two-way: the client sends `join` and gets an ack over the same connection | One-way, server to client; the client speaks through ordinary HTTP requests |
| Reconnect and recovery | socket.io reconnects by itself, but the room is lost: the client must send `join` again, and events missed while offline are not replayed | The browser `EventSource` reconnects by itself after `retry: 1000` and sends `Last-Event-ID`; the server replays the missed events from the buffer |
| Infrastructure | Proxies and load balancers must pass the Upgrade handshake; the polling fallback needs sticky sessions; several instances need the Redis adapter | Plain HTTP, works through any proxy that does not buffer the response; HTTP/1.1 limits a browser to about six streams per domain; several instances need a shared bus |
| Cost per event | A frame of a few bytes on an open connection, plus heartbeat packets of socket.io | A text block of `id`, `event` and `data`, some tens of bytes more than a frame; one open HTTP response per watched order |

For order status notifications in production I would keep SSE. The flow is one-way, the reconnect with `Last-Event-ID` gives recovery of missed events for free, and it needs nothing from the infrastructure beyond plain HTTP. WebSocket earns its price only when the client has to send data often, for example in a chat.

## Async-події через RabbitMQ

```
POST /orders → PlaceOrderService → checkout + outbox, COMMIT → relay → publisher → [shop.events] topic
                                                                                         │ binding order.placed
                                                                                         ▼
                                                                               (shop.order-placed) quorum, x-delivery-limit 3
                                                                                         │ consumer: prefetch 10, manual ack
                                                                                         ├─ processed_messages + receipts ON CONFLICT DO NOTHING, one transaction → ack
                                                                                         └─ poison or delivery limit → [shop.dlx] → (shop.dlq)
```

- `src/messaging/topology.ts` declares the exchange `shop.events`, the quorum queue `shop.order-placed` bound to `order.placed`, and the dead-letter contour `shop.dlx` with the queue `shop.dlq`. The consumer and the demos declare it; the publisher asserts only the exchange and knows nothing about queues.
- `src/messaging/order-placed.event.ts` is the event contract: `eventId`, `type`, `occurredAt` and `data` with the order id, buyer, total and items. `eventId` is `order.placed:<order id>`, stable across republishes.
- `src/services/place-order.service.ts` runs the checkout transaction, which writes the event into `outbox`; the relay publishes it, see «Outbox та ідемпотентність». `src/messaging/order-placed.publisher.ts` publishes on a confirm channel with `mandatory: true` and waits for the confirm; a message the broker returns as unroutable becomes an error.
- `src/messaging/order-placed.consumer.ts` consumes with `noAck: false` and `prefetch 10`; the effect is one `INSERT` into `receipts` with a unique `event_id` and `ON CONFLICT DO NOTHING`, the ack comes after it. A message that is not valid JSON or does not match the contract is rejected without requeue; a database failure requeues it, and the quorum queue dead-letters it after 3 deliveries.
- `src/consumer.ts` runs the consumer as a separate process: `npm run consume`. Start it before the API on a fresh broker, because it declares the topology.
- RabbitMQ `4.2.9-management` in `docker-compose.yml`, the LTS series; `BROKER_URL` lives in Infisical next to the database connection.

```bash
npm run demo:publish
npm run demo:dlq
npm run demo:duplicate
```

| Demo | My run |
|---|---|
| `demo:publish` | 5 orders placed through `PlaceOrderService`: `published=5 delivered=5 effect=5 acked=5 work=0 dlq=0 prefetch=10` |
| `demo:dlq` | one message that is not an `order.placed` event: `rejected=1 work=0 dlq=1 dlq-reason=rejected effect=0`, the reason is read from the `x-first-death-reason` header |
| `demo:duplicate` | consumer killed with `SIGKILL` after the effect and before the ack, a second consumer receives the redelivery: `deliveries=2 effect=1 skipped=1` |

Every demo resets its own state first: the demo buyer and product are upserted, their orders and receipts from earlier runs are deleted, both queues are purged. Each demo checks its invariant and exits with code 1 when it is violated.

**prefetch = 10.** The effect is one `INSERT` of a few milliseconds, so `10 × 5 ms = 50 ms` is far below the stock `consumer_timeout` of 30 minutes, while 10 is small enough that a second consumer still gets its share of the queue; `prefetch = 1` would cost a broker round trip per message for a 5 ms job.

**At-least-once, not exactly-once.** RabbitMQ delivers at least once: a consumer that dies between the effect and the ack gets the same message again, `demo:duplicate` shows this with `deliveries=2`. The delivery itself is never exactly-once, nothing can make it so. What makes the result happen once is the idempotent effect: the receipt is inserted by a natural key, the `eventId`, with `ON CONFLICT DO NOTHING`, so the second delivery inserts nothing and is acked as a duplicate. The dedup store is the `receipts` table, not process memory, so it survives a restart and is shared by every consumer instance. The duplicate is produced by `kill -9` of a child consumer process whose ack is delayed by `CONSUMER_ACK_DELAY_MS`, which is how a crash looks to the broker: the connection drops and the unacked message is requeued.

**Producer gap.** Before the outbox the event was published after `COMMIT`, and a crash between the two left an order without an event. The outbox below closes this gap.

**DLQ.** `x-dead-letter-exchange` is set as a queue argument of `shop.order-placed`; a poison message is rejected with `requeue=false` and arrives in `shop.dlq` with `x-first-death-reason: rejected`, a message that keeps failing arrives with `delivery_limit` after the third delivery. The dead-letter strategy is the default `at-most-once`: `at-least-once` needs `overflow: reject-publish` on the source queue and silently falls back otherwise.

## Outbox та ідемпотентність

The checkout transaction writes the order and the `outbox` row in one `COMMIT`. The relay `npm run relay` selects unpublished rows with `FOR UPDATE SKIP LOCKED`, publishes each with `messageId` equal to the outbox id and then sets `published_at`. The consumer writes the `processed_messages` mark and the receipt in one transaction: the inbox stops a repeated `messageId`, and `receipts.order_id` with `ON CONFLICT DO NOTHING` stops the same order under a new one. `Idempotency-Key` is stored in `orders` with a unique index on `user_id, idempotency_key`; a concurrent second request gets `23505` and returns the existing order.

| Demo | My run |
|---|---|
| `demo:outbox` | `requests=2 replays=1 orders=1 outbox=1 published=1 deliveries=1 effect=1 processed=1` |
| `demo:crash-write` | `write-failed=1 orders=0 outbox=0 published=0 deliveries=0 effect=0` |
| `demo:crash-relay` | `crashes=1 published=1 deliveries=2 applied=1 duplicates=1 effect=1 processed=1` |

**Crash method.** A modelled crash: an exception thrown by the hook `afterOutboxWrite` in checkout and by the hook `afterPublish` in the relay, between the publish and `UPDATE published_at`. The exception rolls back the open transaction, which is what Postgres does when the process is killed.

**Why publish and `UPDATE published_at` cannot swap.** If the row is marked first and the process dies before the publish, the row is marked as published but the broker never got it, nothing retries it, and the event is lost. In the order publish then `UPDATE` the same crash leaves the row unmarked and the next pass publishes it again. The choice is between a duplicate and a loss: the idempotent consumer removes the duplicate, nothing repairs the loss.

**Outbox cleanup.** `npm run relay` calls `cleanupOutbox` once an hour: it deletes rows with `published_at` older than 7 days in batches of 1000; unpublished rows are never deleted.

**Relay failures.** Each row is published and marked in its own transaction, so a crash keeps the rows already marked. A row the broker returns as unroutable gets `attempts + 1` and is skipped until the next pass, so it does not block the rows behind it; after 10 attempts the relay stops picking it up until `attempts` is reset. Any other publish error is a broker failure: the relay stops without spending an attempt.

## Redis: кеш, сесії, ліміти, черга

Two instances: the cache `redis-cache` needs `allkeys-lru` with `maxmemory`, BullMQ needs `noeviction`, and one process has one `maxmemory-policy`; the queue instance `redis-queue` also runs AOF `everysec`.

Sessions are stored in `redis-queue`, because `allkeys-lru` in the cache instance would evict an active session.

`POST /sessions` with `X-Session-Token` stays the demonstration of Redis sessions with a rolling TTL: it trusts `user_id` from the body and grants no access to orders or products, which require the access token, see [Auth](#auth).

Rate limit is a sliding window, because bursts are not allowed: a fixed window lets 2 × limit through at the window edge. The limit is counted per client IP; a header such as `X-User-Id` is not trusted, because a client could send a new value with every request.

| Demo | My run |
|---|---|
| `demo:cache` | `cache-lru=1 cache-maxmemory=1 warmed=50 ttl-distinct=32 concurrent=50 db-calls=1 db-calls-warm=0` |
| `demo:session` | `requests=3 sessions=1 in-redis=1 ttl-renewed=1` |
| `demo:ratelimit` | `instances=2 limit=10 requests=20 allowed=10 blocked=10 status=429 retry-after=1` |
| `demo:queue` | `queue-noeviction=1 attempts=3 completed=1 added=2 queued=1 schedulers=1 scheduled-runs=2` |

**If the stampede lock breaks**, for example its TTL expires while the owner is paused, two readers load the same product card from the database and both write the same value to the cache. The cost is one extra read; no state is corrupted, because the card is derived data and the database stays the source of truth.

## Auth

| Змінна | Джерело | Навіщо |
|---|---|---|
| `JWT_PRIVATE_KEY` | сховище (#11) | ES256 private key, PKCS#8 PEM in base64, signs access tokens |
| `JWT_PUBLIC_KEY` | сховище (#11) | ES256 public key, SPKI PEM in base64, verifies access tokens |
| `JWT_KID` | сховище (#11) | key id written into the token header |
| `REFRESH_TOKEN_PEPPER` | сховище (#11) | HMAC key for `refresh_tokens.token_hash`, at least 32 characters |
| `JWT_PREVIOUS_KID` | Infisical (#11), only during a key rotation | `kid` of the retired key whose tokens are still accepted |
| `JWT_PREVIOUS_PUBLIC_KEY` | Infisical (#11), only during a key rotation | public key of the retired pair, SPKI PEM in base64 |

The schema in `src/config/env.schema.ts` has no defaults for the first four variables and checks that the keys parse as P-256 keys. The two `JWT_PREVIOUS_*` variables are optional, come together or not at all, and the previous `kid` must differ from `JWT_KID`. `ConfigModule` validates the environment while the modules load, before the database pool is created, so a bare `npm run start` without them exits with code 1 and names the missing variable.

| Endpoint | Result |
|---|---|
| `POST /auth/login` | email and password ──► `200` with an access and a refresh token, a new token family |
| `POST /auth/refresh` | refresh token ──► `200` with a new pair; the presented token is spent |
| `POST /auth/logout` | access token ──► `204`; the family and the access token are revoked |
| `GET /auth/me` | access token ──► `200` with `id` and `role` |

**Tokens.** The access token is an ES256 JWT for 10 minutes with `sub`, `role`, `sid` (the token family), `jti`, `iss` and `aud`. The refresh token is 32 random bytes in base64url for 7 days; the table `refresh_tokens` keeps only `HMAC-SHA256(token, REFRESH_TOKEN_PEPPER)`, so a dump of the table holds no usable session. Passwords are hashed with scrypt from `node:crypto`.

**Why ES256.** OWASP marks RS256 as not recommended; ES256 gives the same asymmetric split with a 256-bit key and a short signature. Verification pins `algorithms: ['ES256']` together with `iss` and `aud` (RFC 8725 §3.1), so `alg: none` and an HS256 token signed with the public key are rejected.

**Rotation with reuse detection.** One refresh is one transaction: `UPDATE refresh_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now() AND NOT EXISTS (a revoked row in the same family)` and the insert of the next token into the same `family_id`. The family condition covers a refresh that races a logout: the logout `UPDATE` does not see the row inserted by the concurrent refresh, but that row belongs to a family with a revoked row and can never be refreshed. When a spent token comes back, the whole family gets `revoked_at` in the same transaction, the log gets `refresh token reuse detected: user=… family=…`, and `auth:revoked-sid:<family>` goes to the denylist, so the access tokens already issued to the thief and to the honest client stop working too; both get `401`. The revocation is committed in Postgres before Redis is touched, so a failed Redis write loses nothing: `refresh_tokens.revoked_at` is the outbox. The denylist marks itself out of sync on a failed write or a dropped connection, and the guard answers `503` until `AuthMaintenance` has copied every family revoked in the last 600 seconds into Redis; the copy runs on start, on every Redis reconnect and every 5 seconds, and uses the partial index `refresh_tokens_revoked_at_idx`. This is rotation with detection from RFC 9700 §4.14.2, and `family_id` is the link that makes the revocation possible. A refresh does not see the previous access token, so that token stays valid until its `exp`, at most 10 minutes. Two parallel refreshes with one token look like a reuse, so the client serializes refresh behind one shared promise; there is no grace window, because a grace window would answer `200` to a replayed token.

**Why logout is two actions.** The refresh token is a row in Postgres, so it is enough to set `revoked_at` on its family. The access token is self-contained and stays valid until `exp`, so its `jti` goes to the denylist in `redis-queue` with TTL = `exp − now`. The same `MULTI` writes `auth:revoked-sid:<sid>` for 600 seconds, the longest access token lifetime, because the session may hold an older access token issued before the last refresh; the guard checks both keys with one `EXISTS`. Postgres and Redis are two stores and the writes are not atomic: logout writes Postgres first and Redis second, and any failure answers `503`; a repeated logout is safe, because the family update matches nothing and the denylist write is retried. If the client never repeats it, the revoked family in Postgres still reaches the denylist through the same `AuthMaintenance` copy. The denylist lives in `redis-queue` because `noeviction` never drops a key, while `allkeys-lru` in the cache would bring a revoked token back to life. When Redis is unavailable the guard answers `503` instead of letting the token through.

**401 and 403.** No token, a malformed, expired, tampered or revoked token is `401`. A valid token without the right is `403`: a buyer on `POST /products` or `PATCH /orders/{id}/status`, a buyer reading another buyer's order.

**Where the ownership check lives.** `AuthGuard` establishes who the caller is and `RolesGuard` checks the role from the token, both before the controller. Ownership needs the order itself, which a guard does not have, so `OrdersController` loads the order once and compares `order.userId` with the token subject; the SSE stream and the socket.io `join` compare the owner from `findOwnerId` in the same way. Both check the token again before every event: after logout, after a reuse revoked the family or after `exp`, the SSE response ends and the socket is disconnected instead of receiving the next event. The SSE stream also ends at `exp` on its own, so the client reconnects with a fresh token.

**Role in the token is a cache.** A demoted admin or seller keeps the old role until the access token expires, at most 10 minutes; the next refresh reads the role from the database. To cut it sooner, set `revoked_at` on the user's token families and put their `sid` into the denylist.

**Key rotation and `kid`.** Every token carries `kid` in its header, and `TokenService` picks the public key by that `kid` from the map built in `src/auth/verification-keys.ts`; a token with an unknown `kid` is `401`. An overlap rotation takes three deploys without dropping a session:

1. Generate a new pair and keep the old public key and its `kid`.
2. Put the new pair into `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY` and `JWT_KID`, and the old values into `JWT_PREVIOUS_KID` and `JWT_PREVIOUS_PUBLIC_KEY`. New tokens are signed with the new key, and tokens issued before the deploy are still accepted.
3. After 10 minutes, the access token lifetime, remove both `JWT_PREVIOUS_*` variables.

Refresh tokens do not depend on the signing key, so a rotation never logs anyone out.

**Cleanup of `refresh_tokens`.** Every rotation adds a row, so `AuthMaintenance` deletes expired rows once an hour in batches of 1000, using `refresh_tokens_expires_at_idx`. It deletes a row only when every row of its family has expired. A spent row of a live family has to stay, because the reuse check finds the family through it.

| Environment | `JWT_KID` | Public key fingerprint, SHA-256 of SPKI DER, first 16 hex |
|---|---|---|
| dev | `dev-2026-11` | `22eb8c121798916d` |
| prod | `prod-2026-11` | `0c36e52fa6f24f78` |

```bash
bash scripts/with-secrets.sh dev node -e 'const c=require("node:crypto");const pub=c.createPublicKey(Buffer.from(process.env.JWT_PUBLIC_KEY,"base64").toString());console.log(c.createHash("sha256").update(pub.export({type:"spki",format:"der"})).digest("hex").slice(0,16))'
```

**Domain.** `orders` is the resource with an owner, `products` is the resource only a `seller` or an `admin` writes. Seed users have the password `marketplace-dev`; `taras.oliinyk@outlook.com` is the seller. The demos create their own users `auth-demo-*@example.com` and remove their tokens and orders on every run.

| Demo | My run |
|---|---|
| `demo:auth` | `login=200 no-token=401 with-token=200 refresh=200 logout=204 after-logout=401 refresh-after-logout=401 old-access-after-logout=401` |
| `demo:reuse` | `login=200 r1-refresh=200 r1-reuse=401 r2-after-reuse=401 access-after-reuse=401 family-tokens=2 family-revoked=2` |
| `demo:rbac` | `anon=401 own=200 foreign=403 role-denied=403 role-allowed=201 tampered=401` |

## Files

| Змінна | Джерело | Навіщо |
|---|---|---|
| `STORAGE_ENDPOINT` | сховище (#11) | S3 API address; empty means AWS S3 |
| `STORAGE_REGION` | сховище (#11) | region in the SigV4 signature |
| `STORAGE_ACCESS_KEY` | сховище (#11) | storage access key of the API, the edge and the demos |
| `STORAGE_SECRET_KEY` | сховище (#11) | secret of that key |
| `STORAGE_BUCKET` | сховище (#11) | bucket name |
| `EDGE_PORT` | environment of `npm run edge`, default `8080` | port of the cache layer, not a secret |

**Presigned PUT lives 300 seconds.** A product photo or an avatar is uploaded from a form right after the user picks the file, and five minutes cover a slow mobile link for any file below the multipart threshold. A presigned URL cannot be revoked, so a short lifetime is the only limit on a leaked link. `demo:upload` signs a URL for the same key with a one-second lifetime and gets `403` after it expires.

**Downloads and content check.** `GET /files/{id}` checks the token and the owner on every request and answers `302` to a presigned GET that lives 60 seconds, so the service stays on the authorization path but not on the data path. Commit reads the first 16 bytes with a `Range` request and compares them with the signature of the declared type; a file declared as `image/png` that does not start with the PNG signature gets `409`.

**Multipart threshold is 10 MiB, part size is `max(5 MiB, ceil(size / 10 000) rounded up to MiB)`.** S3 allows at most 10 000 parts, so a part must be at least `size / 10 000`, and every part except the last must be at least 5 MiB. The threshold is two minimal parts: below it there would be one part, and resuming one part is the same as uploading again. A 15 MiB file is 3 × 5 MiB, a 5 GiB file is 1024 × 5 MiB. Part URLs live 900 seconds; after a break a new process calls `GET /uploads/{id}/parts`, the server asks `ListParts` and signs only the missing parts.

**CDN form: a local edge**, `src/edge.ts`, started with `npm run edge`. The bucket is private, an anonymous request to it gets `403`. The edge fetches objects with its own storage credentials, keeps them in memory and answers with `X-Cache: MISS` or `X-Cache: HIT`; it caches only objects whose `Cache-Control` allows it. `HEAD` gets the same status and headers as `GET` without a body. Public assets are named after the content hash, `assets/app.15c42ab7.css`, and uploaded with `Cache-Control: public, max-age=31536000, immutable`, so new content gets a new URL and nothing is invalidated.

**Bucket policy for CloudFront with Origin Access Control.** Without the `AWS:SourceArn` condition any CloudFront distribution in any account could read the bucket.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowCloudFrontServicePrincipalReadOnly",
      "Effect": "Allow",
      "Principal": { "Service": "cloudfront.amazonaws.com" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::marketplace-files/assets/*",
      "Condition": {
        "StringEquals": {
          "AWS:SourceArn": "arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE"
        }
      }
    }
  ]
}
```

| Demo | My run |
|---|---|
| `demo:upload` | `intent=200 key-from-server=1 api-alive=0 put-offline=200 commit=200 commit-without-bytes=409 tampered=403 expired=403` |
| `demo:multipart`, run 1 and run 2 | `head-before-complete=404 resumed-parts=1 complete=200 size-match=1 etag-multipart=1` |
| `demo:cdn` | `direct=403 edge-miss=200 edge-hit=200 cache-hit=1 new-name=1 new-url=200 content-changed=1` |

## Kubernetes

| Змінна | Джерело | Навіщо |
|---|---|---|
| `DATABASE_URL` | сховище (#11) | PgBouncer connection string with the password, goes into the K8s Secret |
| `BROKER_URL` | сховище (#11) | RabbitMQ address with the password, goes into the K8s Secret |
| `REDIS_URL` | сховище (#11) | cache Redis, goes into the K8s Secret |
| `REDIS_QUEUE_URL` | сховище (#11) | Redis for the denylist and BullMQ, goes into the K8s Secret |
| `JWT_PRIVATE_KEY` | сховище (#11) | access token signing key, goes into the K8s Secret |
| `JWT_PUBLIC_KEY` | сховище (#11) | access token verification key, goes into the K8s Secret |
| `JWT_KID` | сховище (#11) | key id, goes into the K8s Secret |
| `REFRESH_TOKEN_PEPPER` | сховище (#11) | HMAC key for refresh tokens, goes into the K8s Secret |
| `STORAGE_ENDPOINT` | сховище (#11) | object storage address, goes into the K8s Secret |
| `STORAGE_REGION` | сховище (#11) | object storage region, goes into the K8s Secret |
| `STORAGE_ACCESS_KEY` | сховище (#11) | object storage access key, goes into the K8s Secret |
| `STORAGE_SECRET_KEY` | сховище (#11) | object storage secret, goes into the K8s Secret |
| `STORAGE_BUCKET` | сховище (#11) | bucket name, goes into the K8s Secret |
| `PAYMENT_WEBHOOK_SECRET` | сховище (#11) | HMAC key of the payment provider webhook, goes into the K8s Secret |
| `PULUMI_CONFIG_PASSPHRASE` | сховище (#11) | encryption key of the Pulumi state |

The program in `infra/` checks these variables before it touches the cluster and fails with their names if any is missing. It creates the namespace `marketplace`, the Secret `marketplace-api-env`, and the Deployment, Service, PodDisruptionBudget and HorizontalPodAutoscaler named `marketplace-api`. The same image runs the Deployments `marketplace-relay` and `marketplace-consumer` with `dist/src/relay.js` and `dist/src/consumer.js` as arguments, one replica each, so the background part of the main contour also runs in the cluster. Pods reach the Compose services by name: `npm run cluster:up` attaches `pgbouncer`, `rabbitmq`, `redis-cache`, `redis-queue` and `storage` to the `kind` network, and the program rewrites `127.0.0.1:<port>` in the values by the `dependencies` map in `infra/Pulumi.dev.yaml`.

**Cluster:** kind 0.33.0, one node, Docker Desktop with 3.8 GiB of memory; the node with two API pods takes about 1.15 GiB, the Compose services about 0.4 GiB.

**`replicas` and the HPA.** The HPA is `autoscaling/v2` with 2 to 4 replicas on 70 % CPU, but kind has no metrics-server, so it shows `cpu: <unknown>/70%` and scales nothing; that is why the Deployment still declares `spec.replicas: 2`. In a cluster with metrics-server both the program and the HPA write `spec.replicas`: the HPA sets the number it computed, the next `pulumi up` writes 2 back, and with server-side apply the two field managers keep overriding each other. There the program has to drop `replicas` and leave the field to the HPA.

**ESO and CSI.** Here the values come from Infisical through `scripts/with-secrets.sh` into the program, which writes the Secret, so they also sit in the Pulumi state encrypted with `PULUMI_CONFIG_PASSPHRASE`. In production the cluster fetches them itself: the External Secrets Operator syncs an Infisical secret into a K8s Secret and refreshes it, or the Secrets Store CSI driver mounts the value into the pod as a file without a Secret object.

## Observability

| Змінна | Джерело | Навіщо |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Infisical (#11) | OTLP HTTP address of the trace collector, spans go to `/v1/traces` |
| `PROMETHEUS_URL` | Infisical (#11) | Prometheus API, `demo:metrics` checks that the demo server is scraped |
| `TRACE_API_URL` | Infisical (#11) | Jaeger query API, `demo:trace` reads the trace by its id |
| `GRAFANA_ADMIN_PASSWORD` | Infisical (#11) | Grafana admin password of the stand |

`observability/docker-compose.yml` runs Prometheus on 22901, Jaeger on 22904 with OTLP on 22918 and Grafana on 22900. Prometheus scrapes `/metrics` of the API on host ports 22950, where the demos start the server, and 5001. Grafana provisions both datasources and the dashboard `observability/grafana/dashboards/marketplace-red.json`.

| Panel | RED question | PromQL |
|---|---|---|
| Rate | How many requests per second does each route serve? | `sum by (route) (rate(http_requests_total[1m]))` |
| Errors | Which share of requests on each route ends in 5xx? | `sum by (route) (rate(http_requests_total{status=~"5.."}[1m])) / sum by (route) (rate(http_requests_total[1m]))` |
| Duration | How long do the slowest 5 % of requests take? | `histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket[1m])))` |

**Buckets** of `http_request_duration_seconds` are 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10 and 30 seconds. The worst real case is a request that waits for a database connection: the pool gives up after `TIMEOUT_MS` = 5 s, and checkout repeats the whole transaction on a serialization conflict. The top finite bound of 30 s stays above that, so `histogram_quantile` never flattens at the edge, and `demo:metrics` checks `above-top-bucket=0`. The lower bounds start at 5 ms because most reads answer in a few milliseconds. `route` is the Express route template, so `/orders/123` and `/orders/124` are one series.

| Demo | Run 1, run 2, run 3 |
|---|---|
| `demo:logs` | `non-json-lines=0 layers=4 distinct-trace-ids=1 trace-id-matches-header=1 burst=8 burst-trace-ids=8 burst-uneven=0 secret-req-logged=1 secret-in-logs=0`, the same in all three runs |
| `demo:metrics` | `sent-ok=100 sent-fail=5 counter-delta=105 errors-delta=5 above-top-bucket=0 series-before=4 series-after=4`, the same in all three runs |
| `demo:trace` | `spans=6 orphan-spans=0 trace-matches-header=1 trace-matches-log=1 span-status-error=1`, the same in all three runs |

## AWS

смуга: запасна (LocalStack)
teardown-run: https://github.com/Ok-Trygub/one-marketplace/actions/runs/45804755994
регіон: eu-central-1

Pulumi-програми лежать в `infra/base` і `infra/demo`, у кожній свій `package.json`. Скрипти `up:base`, `up:demo`, `destroy:demo`, `destroy:base`, `demo:failover`, `demo:nat`, `demo:alb` описані в кореневому `package.json`, усі через `scripts/with-secrets.sh`.

AWS-акаунт під це ДЗ не відкривався. Стенд працює в `localstack/localstack:4.14.0` на порту 23166 з `ENFORCE_IAM=1`. Ціна піна: «pinning to a prior version will opt you out of any future updates or security patches».

| Змінна | Джерело | Навіщо |
|---|---|---|
| `AWS_ENDPOINT_URL` | Infisical (#11) | адреса LocalStack для AWS CLI |
| `AWS_ACCESS_KEY_ID` | Infisical (#11) | ключ для LocalStack, у CI замість нього OIDC |
| `AWS_SECRET_ACCESS_KEY` | Infisical (#11) | секрет для LocalStack, у CI замість нього OIDC |
| `PULUMI_CONFIG_PASSPHRASE` | Infisical (#11) | шифрування стану Pulumi |
| `DEMO_DB_PASSWORD` | Infisical (#11) | пароль RDS, у стані лежить як secret |

### Погодинна ставка

Ставки взяті з AWS Price List API для eu-central-1, місяць 730 годин.

| Рядок | Ставка | За 730 год | Прайс-лист, дата публікації |
|---|---|---|---|
| ALB | $0,02700/год | $19,71 | AWSELB, 2026-11-11T15:36:21Z |
| RDS db.t4g.micro PostgreSQL, Multi-AZ instance | $0,03700/год | $27,01 | AmazonRDS, 2026-11-17T22:55:03Z |
| gp3 20 ГіБ, Multi-AZ | $0,274/ГіБ-міс × 20 | $5,48 | AmazonRDS, 2026-11-17T22:55:03Z |
| Public IPv4 × 2 під ALB | $0,00500/год × 2 | $7,30 | AmazonVPC, 2026-11-17T01:14:03Z |
| LCU | припущення про навчальне навантаження | $0,29 | AWSELB, ставка $0,008/LCU-год |
| Разом | $0,08191/год | $59,79 | |

Похідні: 4 години — $0,33, доба — $1,97. NAT у ставку не входить, бо стоїть за прапорцем `hw31:withNat`. Його $0,052/год узята з тексту завдання: прайс-лист AmazonEC2 на 434 МБ я не завантажувала.

### IAM-роль для teardown

Trust policy ролі `hw31-teardown`: `Principal.Federated` на OIDC-провайдер `token.actions.githubusercontent.com`, `StringEquals` на `aud` = `sts.amazonaws.com`, `StringLike` на `sub` = `repo:Ok-Trygub/one-marketplace:*` або `repo:Ok-Trygub@*/one-marketplace@*:*`. Другий рядок потрібен, бо репозиторій створений після 15.07.2026, і GitHub пише в `sub` власника й репозиторій разом з їхніми ID. Політика дозволів охоплює знесення стека demo, `Resource` = `*`, у `Action` жодної зірочки.

- `rds:DescribeDBInstances` — Pulumi читає інстанс перед видаленням і чекає, поки він зникне.
- `rds:DeleteDBInstance` — видалення RDS.
- `rds:DescribeDBSubnetGroups` — читання subnet group перед видаленням.
- `rds:DeleteDBSubnetGroup` — видалення subnet group.
- `rds:ListTagsForResource` — провайдер читає теги RDS разом зі станом ресурсу.
- `elasticloadbalancing:DescribeLoadBalancers` — читання ALB і очікування його видалення.
- `elasticloadbalancing:DeleteLoadBalancer` — видалення ALB, разом з ним AWS звільняє його Public IPv4.
- `elasticloadbalancing:DescribeListeners` — читання listener перед видаленням.
- `elasticloadbalancing:DeleteListener` — видалення listener.
- `elasticloadbalancing:DescribeTargetGroups` — читання target group.
- `elasticloadbalancing:DeleteTargetGroup` — видалення target group.
- `elasticloadbalancing:DescribeTargetHealth` — провайдер перевіряє, що ціль знята з групи.
- `elasticloadbalancing:DeregisterTargets` — зняття Lambda з target group.
- `elasticloadbalancing:DescribeTags` — провайдер читає теги ALB і target group.
- `ec2:DescribeNatGateways` — читання NAT і очікування стану deleted.
- `ec2:DeleteNatGateway` — видалення NAT.
- `ec2:DescribeAddresses` — читання Elastic IP.
- `ec2:ReleaseAddress` — звільнення Elastic IP, щоб не платити за idle-адресу.
- `ec2:DisassociateAddress` — відвʼязка адреси перед звільненням.
- `lambda:GetFunction` — читання Lambda-цілі ALB.
- `lambda:DeleteFunction` — видалення Lambda.
- `lambda:RemovePermission` — видалення дозволу ALB викликати Lambda.
- `iam:GetRole` — читання ролі виконання Lambda.
- `iam:DeleteRole` — видалення ролі виконання Lambda.
- `iam:ListAttachedRolePolicies` — IAM не видаляє роль із привʼязаними політиками, їх треба знайти.
- `iam:DetachRolePolicy` — відвʼязка `AWSLambdaBasicExecutionRole` від ролі Lambda.
- `tag:GetResources` — перевірка `tagged-resources-left` після знесення.

`simulate-principal-policy`, обидва прогони на LocalStack 4.14.0:

```text
sim-allowed=unavailable    rds:DeleteDBInstance, LocalStack відповів InternalError
sim-denied=unavailable     iam:CreateUser, LocalStack відповів InternalError
```

LocalStack цю політику не застосовує. Я не перевіряла її локально, бо перевірити локально неможливо. Транскрипт у `evidence/localstack-iam.txt`: користувач з явним Deny на все створює бакет і кладе обʼєкт з кодом 200, вигаданий ключ читає цей обʼєкт з кодом 200, у лозі контейнера немає жодного рядка про заборону.

У CI LocalStack щоразу стартує порожнім, тому джоба спершу піднімає обидва стеки, а потім зносить. На LocalStack це проходить, бо IAM не перевіряється. На справжньому AWS ця роль знесла б лише demo, а base зі своєю роллю зношу локально після здачі.

### RDS Multi-AZ проти мого стека з #15

У #15 у мене один primary PostgreSQL 17 у Docker, PgBouncer у transaction mode, нічний `pg_dump` через `backup.sh` і `restore-drill.sh` з RTO до хвилини та RPO до 24 годин. RDS забирає на себе standby в іншій AZ із синхронною реплікацією і автоматичним failover, якого в мене немає зовсім, автоматичні бекапи з point-in-time recovery в межах retention, що зменшує RPO до хвилин, а ще патчі рушія і шифрування сховища. Мені лишається пулінг зʼєднань, бо PgBouncer або платний RDS Proxy все одно потрібні, перевірка відновлення з бекапу, логічні дампи для виїзду з AWS, міграції й індекси, а також retry у застосунку, бо під час failover зʼєднання рвуться. Standby не читається, тож читання він не масштабує: для цього потрібна окрема read replica.

### KMS

KMS не замінює Infisical з #11. Сховище доставляє секрети в процеси і тримає їх версії, а KMS — шар під ним: у ньому живе ключ, яким шифрується `ENCRYPTION_KEY` самого сховища, і цей ключ ніколи не залишає KMS. RDS тут шифрується AWS-managed ключем `aws/rds`. Власний customer-managed key я не створювала: він тарифікується щомісяця, а видалити його можна не раніше ніж через 7 днів після запиту, тому destroy того ж дня його не прибирає.

### Бекенд стану

На #28 стан лежав у `file://`-бекенді на ноутбуці, і цього вистачало, бо кластер kind теж живе на ноутбуці. Тут локальний стан лежить у `.pulumi-aws`, а джоба в CI не бачить мою машину. На запасній смузі `file://` дозволений: CI піднімає стенд у власному LocalStack, зносить його і перевіряє шість нулів в одному прогоні, стан живе в робочій теці джоби. На основній смузі для цього потрібен Pulumi Cloud або S3-бекенд в акаунті, бо стан має пережити прогін.

### Що показує LocalStack

`evidence/preview-demo.txt` — `pulumi preview --json` стека demo з `aws:rds/instance:Instance`. `evidence/501.txt` — вивід `pulumi up`, який зупиняється на 501 для RDS і ELBv2. LocalStack 4.14.0 пише цю відмову так: «The API for service rds is either not included in your current license plan or has not yet been emulated by LocalStack». Тому `demo:failover` і `demo:alb` на цій смузі не мають з чим працювати, і їхніх ключів у `evidence/demos.txt` немає. Budgets у LocalStack теж немає, тому в `Pulumi.base.yaml` стоїть `withBudget: "false"`, а бюджет створюється першим ресурсом, коли прапорець увімкнений. `demo:nat` піднімає і зносить NAT: `nat-minutes=1`, `nat-billed-hours=1`.

## CI/CD

Два воркфлоу. `.github/workflows/pr.yml` біжить на кожному pull request і є умовою злиття. `.github/workflows/deploy.yml` біжить на push у `main` і через `workflow_dispatch`. Спільні кроки винесені в composite actions `.github/actions/oidc-gate` і `.github/actions/deploy-kind`. Кожен `uses:` запінений за SHA коміту, тег стоїть у коментарі поруч.

```text
pr.yml
  gates ──┬── build ── scan ──┐
          │                   ├── deploy ── evidence
          └── oidc ───────────┤
  pact ───────────────────────┘

deploy.yml
  resolve ──┐
            ├── deploy
  oidc ─────┘
```

| Джоба | Що робить | Чим каже «ні» |
|---|---|---|
| `gates` | actionlint, сходинка 1 `tsc --noEmit` + ESLint, сходинка 2 oasdiff проти спеки базової гілки, сходинка 3 dependency-cruiser | ненульовий код будь-якого інструмента |
| `pact` | контракт споживача, верифікація провайдера, can-i-deploy з #16 | `deployable=false` |
| `build` | єдина збірка образу через `scripts/ci-build.sh`, push у GHCR з тегом `github.sha`, digest у `outputs`; скрипт сам дописує рядок у `build.log` на кожен свій виклик | помилка збірки |
| `scan` | сходинка 4, `npm run scan` з #28 по образу за digest, `SCAN_MAX=20` | `gate=fail` |
| `oidc` | просить ID-токен GitHub, перевіряє підпис по `jwks_uri` і `oidc/policy.json` | `policy-allow=0` |
| `deploy` | kind у раннері, `pulumi preview --json`, гейт вартості, `pulumi up` з digest для api, relay і consumer, `demo:rollout`, потім `demo:contour` і `demo:webhook` проти кластера | `gate=fail` без лейбла, `failed≠0`, секрет у маніфесті, `contour=fail`, `webhook=fail` |
| `evidence` | збирає артефакт `pipeline-evidence`, `if: always()` | не гейт, лише звіт |

Сходинка 3 перевіряє правила з `.dependency-cruiser.cjs`: контролери й гейтвеї імпортує лише `app.module.ts`, `entities` не залежать від інших шарів, `observability` не знає домену, продакшн-код не імпортує `src/demo`. Тобто модулі не лізуть один в одного.

Образ збирається один раз, у джобі `build`. `deploy` бере digest з її `outputs`, а Pulumi отримує `image=ghcr.io/ok-trygub/one-marketplace@sha256:…`. `deploy.yml` не збирає нічого: він знаходить образ за тегом `pr-head-<sha голови PR>`, тобто за другим батьком merge-коміту, або бере digest з входу `workflow_dispatch`, і викочує той самий digest. Пакет `ghcr.io/ok-trygub/one-marketplace` публічний, тому kind тягне його без ключа.

### Середовища

| Середовище | Де | Коли |
|---|---|---|
| `pr` | одноразовий кластер kind у раннері джоби `deploy` в `pr.yml` | кожен pull request |
| `prod` | одноразовий кластер kind у раннері джоби `deploy` в `deploy.yml`, GitHub environment `prod` | push у `main` або ручний запуск |

Обидва кластери живуть рівно стільки, скільки джоба. Стан Pulumi лежить у файловому бекенді `file://…/.pulumi-ci` у робочій теці раннера, конвеєр не логіниться в Pulumi Cloud.

### OIDC

Умова довіри лежить у `oidc/policy.json`: `iss` = `https://token.actions.githubusercontent.com`, `aud` = `one-marketplace-deploy`, `sub` — два точні рядки для цього репозиторію у форматі з ID: `…:pull_request` для `pr.yml` і `…:environment:prod` для `deploy.yml`. Гейт `scripts/oidc-gate.mjs` тягне `/.well-known/openid-configuration`, з нього `jwks_uri`, перевіряє підпис RS256 ключем з тим самим `kid`, потім `iss`, `aud`, `sub`, `exp`. Друкує `iss`, `aud`, `sub`, `sig-verified`, `policy-allow`, сам токен не друкує, а файл з ним видаляється одразу після перевірки. Без підпису `policy-allow` завжди 0. `iss`, `aud` і файл умови приходять параметрами, тому `demo:oidc` проганяє той самий код зі своїм JWKS. Хмарного акаунта немає: гейт стоїть перед `deploy` і сам вирішує, пускати її чи ні.

### Секрети конвеєра

| Імʼя | Навіщо |
|---|---|
| `GITHUB_TOKEN` | push образу в GHCR з `packages: write` лише в джобі `build`, читання в `scan` і `resolve` |
| `INFISICAL_UNIVERSAL_AUTH_CLIENT_ID` | доступ до сховища #11: machine identity, якою `scripts/with-secrets.sh` входить у Infisical у джобі `deploy` |
| `INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET` | доступ до сховища #11: пара до client id |
| `PACT_BROKER_URL` | адреса зовнішнього Pact-брокера з #16, без нього джоба `pact` піднімає локальний |
| `PACT_BROKER_TOKEN` | токен зовнішнього Pact-брокера з #16, без нього запити йдуть без авторизації |

Ключів хмари й реєстру в секретах немає: реєстр відкриває `GITHUB_TOKEN` на час джоби, хмари немає, а `id-token: write` стоїть лише на джобах `oidc`.

### Змінні застосунку

Значення живуть у сховищі #11 і зʼявляються в момент `pulumi up`, а не збірки. Програма з `infra/` кладе їх у Secret `marketplace-api-env`, под отримує їх через `envFrom.secretRef`. Конвеєр рахує, скільки разів значення цього Secret трапляються в `deployment.json` і `plan.json`, і падає, якщо хоч раз.

| Змінна | Джерело | Навіщо |
|---|---|---|
| `DATABASE_URL` | сховище #11 | PgBouncer з паролем |
| `BROKER_URL` | сховище #11 | RabbitMQ з паролем |
| `REDIS_URL` | сховище #11 | Redis кешу |
| `REDIS_QUEUE_URL` | сховище #11 | Redis denylist і BullMQ |
| `JWT_PRIVATE_KEY` | сховище #11 | ключ підпису access-токенів |
| `JWT_PUBLIC_KEY` | сховище #11 | ключ перевірки access-токенів |
| `JWT_KID` | сховище #11 | id ключа |
| `REFRESH_TOKEN_PEPPER` | сховище #11 | HMAC-ключ refresh-токенів |
| `STORAGE_ENDPOINT` | сховище #11 | адреса обʼєктного сховища |
| `STORAGE_REGION` | сховище #11 | регіон обʼєктного сховища |
| `STORAGE_ACCESS_KEY` | сховище #11 | ключ обʼєктного сховища |
| `STORAGE_SECRET_KEY` | сховище #11 | секрет обʼєктного сховища |
| `STORAGE_BUCKET` | сховище #11 | бакет |
| `PAYMENT_WEBHOOK_SECRET` | сховище #11 | HMAC вебхука провайдера |
| `PULUMI_CONFIG_PASSPHRASE` | сховище #11 | шифрування стану Pulumi |

### Межа маскування

GitHub замінює на `***` лише точне входження значення, яке він знає як секрет. Він не впізнає те саме значення в base64, у URL-кодуванні, розрізане на частини, у JSON з екрануванням або надруковане інструментом у власному форматі. Тому захист тут не маскування, а відсутність місць друку: жодного `echo` секрета, `env`, `printenv` чи `set -x` у кроках, які бачать секрет. Секрети сховища потрапляють лише в процеси під `scripts/with-secrets.sh`, а `pulumi preview --json` показує Secret як `[secret]`. Це шосте місце витоку з #11 після git-історії, лога застосунку, шару образу, `docker inspect` і `docker history`.

### Гейт вартості

`src/mapping.ts` бере з `plan.json` кожен Deployment і StatefulSet, множить `resources.requests` контейнерів на `replicas` і на 730 годин. Ставки — AWS Fargate, Linux x86, eu-central-1, з [прайс-листа AmazonECS](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonECS/current/eu-central-1/index.json), опублікованого 2026-11-11T23:46:23Z; сторінка — [aws.amazon.com/fargate/pricing](https://aws.amazon.com/fargate/pricing/).

| Ресурс | Ставка |
|---|---|
| vCPU | $0,04656 за vCPU-годину |
| памʼять | $0,00511 за GB-годину |

Поточний план: api 2 репліки по 100m CPU і 128Mi, relay і consumer по 1 репліці з 50m CPU і 128Mi, разом $12,06 на місяць, це `COST_BASELINE_USD` у воркфлоу. До появи relay і consumer у кластері план був $7,73, різниця $4,33 менша за поріг $10, тому гейт її пропустив. Гейт реагує на зміну, а не на суму: бюджет = baseline + більше з $10 і 20 %, зараз $22,06. `COST_BUDGET_USD` задає бюджет напряму. Вердикт друкується рядком `gate=pass` або `gate=fail`, на `fail` код виходу 1. Обхід — лейбл на pull request:

cost-gate-bypass-label: cost-approved

## Grading

```bash
export GRAFANA_ADMIN_PASSWORD=grader-grafana
docker compose -f observability/docker-compose.yml up -d --wait
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:22918
export PROMETHEUS_URL=http://127.0.0.1:22901
export TRACE_API_URL=http://127.0.0.1:22904
export DB_HOST=127.0.0.1 DB_PORT=6432 DB_USER=app_user DB_PASSWORD=first-pass DB_NAME=marketplace
export DATABASE_URL=postgres://app_user:first-pass@127.0.0.1:6432/marketplace
export BROKER_URL=amqp://app_user:first-pass@127.0.0.1:5672
export REDIS_URL=redis://127.0.0.1:6390
export REDIS_QUEUE_URL=redis://127.0.0.1:6391
export PORT=5001
export SKIP_VAULT=1    # у грейдера немає доступу до сховища
node -e 'const {generateKeyPairSync}=require("node:crypto");
const k=generateKeyPairSync("ec",{namedCurve:"P-256",
  privateKeyEncoding:{type:"pkcs8",format:"pem"},
  publicKeyEncoding:{type:"spki",format:"pem"}});
const fs=require("node:fs");
fs.writeFileSync("/tmp/priv.b64",Buffer.from(k.privateKey).toString("base64"));
fs.writeFileSync("/tmp/pub.b64",Buffer.from(k.publicKey).toString("base64"));'
export JWT_KID=grader
export JWT_PRIVATE_KEY="$(cat /tmp/priv.b64)"
export JWT_PUBLIC_KEY="$(cat /tmp/pub.b64)"
export REFRESH_TOKEN_PEPPER="$(openssl rand -base64 32)"
export STORAGE_ENDPOINT=http://127.0.0.1:7070
export STORAGE_REGION=us-east-1
export STORAGE_ACCESS_KEY=app_user
export STORAGE_SECRET_KEY=first-pass-storage
export STORAGE_BUCKET=marketplace-files
export PAYMENT_WEBHOOK_SECRET="$(openssl rand -base64 32)"
export NPM_TOKEN=dummy-npm-token
export COMPOSE_OTLP_ENDPOINT=http://host.docker.internal:22918
docker compose up -d --wait
npm ci
npm run build
npm run demo:contour; echo "exit=$?"
npm run demo:webhook; echo "exit=$?"
npm run test:unit
docker compose stop api relay consumer
npm run migrate
npm run seed
npm run demo:race
npm run demo:workers
npm run demo:retry
npm run demo:publish; echo "exit=$?"
npm run demo:dlq; echo "exit=$?"
npm run demo:duplicate; echo "exit=$?"
npm run demo:outbox; echo "exit=$?"
npm run demo:crash-write; echo "exit=$?"
npm run demo:crash-relay; echo "exit=$?"
npm run demo:cache; echo "exit=$?"
npm run demo:session; echo "exit=$?"
npm run demo:ratelimit; echo "exit=$?"
npm run demo:queue; echo "exit=$?"
npm run demo:auth; echo "exit=$?"
npm run demo:reuse; echo "exit=$?"
npm run demo:rbac; echo "exit=$?"
npm run demo:upload; echo "exit=$?"
npm run demo:multipart; echo "exit=$?"
npm run demo:multipart; echo "exit=$?"
npm run demo:cdn; echo "exit=$?"
bash scripts/with-secrets.sh dev bash scripts/backup.sh
bash scripts/with-secrets.sh dev bash scripts/restore-drill.sh
npm run test:integration
npm run test:e2e
npm run test:contract
export PACT_BROKER_URL=http://127.0.0.1:9292
export PACT_VERSION=$(git rev-parse --short HEAD)
curl -X PUT "$PACT_BROKER_URL/pacts/provider/marketplace-api/consumer/marketplace-frontend/version/$PACT_VERSION" -H 'Content-Type: application/json' --data-binary @pacts/marketplace-frontend-marketplace-api.json
bash scripts/with-secrets.sh dev npm run verify:provider
curl "$PACT_BROKER_URL/can-i-deploy?pacticipant=marketplace-frontend&version=$PACT_VERSION&to=prod"
curl -X PUT "$PACT_BROKER_URL/pacticipants/marketplace-api/versions/$PACT_VERSION/tags/prod" -H 'Content-Type: application/json'
curl "$PACT_BROKER_URL/can-i-deploy?pacticipant=marketplace-frontend&version=$PACT_VERSION&to=prod"
PORT=3000 node dist/src/server.js &
SERVER_PID=$!
until curl -sf http://localhost:3000/health > /dev/null; do sleep 1; done
node scripts/realtime-demo.mjs; echo "exit=$?"
node scripts/realtime-demo.mjs --same-room; echo "exit=$?"
login() { curl -s -X POST http://localhost:3000/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$1\",\"password\":\"marketplace-dev\"}" | node -pe "JSON.parse(require('fs').readFileSync(0)).access_token"; }
BUYER=$(login olena.shevchenko@gmail.com)
SELLER=$(login taras.oliinyk@outlook.com)
ORDER_ID=$(curl -s -H "Authorization: Bearer $BUYER" 'http://localhost:3000/orders?limit=100' | node -pe "JSON.parse(require('fs').readFileSync(0)).items.find((order) => order.status !== 'cancelled').id")
curl -sN --max-time 2 -D - -o /dev/null -H "Authorization: Bearer $BUYER" http://localhost:3000/orders/$ORDER_ID/events | grep -i '^content-type'
curl -sN --max-time 5 -H "Authorization: Bearer $BUYER" http://localhost:3000/orders/$ORDER_ID/events &
STREAM_PID=$!
sleep 1
for STATUS in pending paid pending paid pending; do curl -s -o /dev/null -X PATCH http://localhost:3000/orders/$ORDER_ID/status -H 'Content-Type: application/json' -H "Authorization: Bearer $SELLER" -d "{\"status\":\"$STATUS\"}"; done
wait $STREAM_PID
curl -sN --max-time 2 -H "Authorization: Bearer $BUYER" -H 'Last-Event-ID: 3' http://localhost:3000/orders/$ORDER_ID/events | grep '^id:' | head -1
kill $SERVER_PID
export PULUMI_BACKEND_URL="file://$PWD/.pulumi"
export PULUMI_CONFIG_PASSPHRASE=hw28-grading
npm --prefix infra ci
printf 'dummy-npm-token' > .npm_token
npm run image:build
npm run cluster:up
npm run up
npm run demo:gates
npm run demo:oidc
PLAN_JSON=/tmp/hw32/plan.json COST_BUDGET_USD=0 npm run gate:cost
```
