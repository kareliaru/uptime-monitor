# Uptime Monitoring

Этот проект отслеживает доступность сайтов:

- quickex.io
- revbit.net
- swapgate.io
- bitsz.io
- ybex.io
- marketexchange.io
- dxspot.io
- godbex.io
- coinxes.io

Проверка выполняется **каждую минуту**, всего **60 итераций** (1 час).

## Что делает мониторинг

1. Проверяет backend (HTTP 200/400/500)
2. Проверяет фронтенд (наличие `<div id="__nuxt">`)
3. Фиксирует время простоя
4. Если сайт падает **5 минут подряд** → отправляет аварийное сообщение
5. Через 60 минут отправляет **итоговый отчёт**
6. Сохраняет результаты в артефакты:
   - `uptime.log`
   - `hourly-summary.json`

## Запуск в CI

Проект содержит `.gitlab-ci.yml`.

Запуск:
- вручную через **Run pipeline**
- либо по расписанию

## Локальный запуск
```bash
#все три теста за раз 
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node uptime-monitor-A.js"
Start-Sleep -Seconds 20
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node uptime-monitor-B.js"
Start-Sleep -Seconds 20
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node uptime-monitor-C.js"

#отдельный проект
node uptime-monitor-socket.js
```
