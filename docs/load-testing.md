# Нагрузочные тесты

Используйте только отдельную локальную базу с вымышленными данными. Генератор создаёт предсказуемые сессии, поэтому сервер с этой базой должен слушать только `127.0.0.1`.

## Подготовка

В отдельном терминале PowerShell из корня проекта запустите временный PostgreSQL и создайте пустую базу. Сервис `postgres-test` использует временное хранилище.

```powershell
docker compose up -d --wait postgres-test
docker compose exec postgres-test createdb -U tasks tasks_load
$env:DATABASE_URL = 'postgres://tasks:dev@127.0.0.1:5433/tasks_load'
npm.cmd run db:migrate -w apps/server
npm.cmd run load:seed -w apps/server -- --tasks 10000
$env:HOST = '127.0.0.1'
$env:PORT = '3312'
$env:PUBLIC_URL = 'http://127.0.0.1:3312'
$env:TOTP_ENCRYPTION_KEY = node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
npm.cmd start -w apps/server
```

## Измерения

Запустите команды из корня проекта во втором терминале.

```powershell
npm.cmd run load:measure -w apps/server -- --base http://127.0.0.1:3312
npm.cmd run load:run -w apps/server -- --base http://127.0.0.1:3312 --clients 10 --seconds 60
```

Первая команда измеряет задержки отдельных запросов. Вторая имитирует параллельную работу пользователей. После проверки остановите сервер и только созданный для этого прогона сервис `postgres-test`. Не добавляйте отчёты и журналы в Git.
