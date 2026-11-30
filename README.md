Запуск
# локально, только эта машина:
# npm run dev
# https://localhost:5173/
#
# снаружи, роутер WAN 4917 → 192.168.8.33:5173. Без --host сервер слушает только localhost, и проброс получает отказ.
# Сертификат самоподписанный — на телефоне предупреждение нужно принять.
# npm run dev -- --host 0.0.0.0 --port 5173 --strictPort
# https://91.228.31.47:4917/
# sudo kill -9 $(sudo lsof -t -i:5173)

# ./build_apk.sh сборка апк
# pm2 start "serve -s /var/www/SkyFi_front/dist -l 5173" --name skyfi-front
# pm2 status
# pm2 logs skyfi-front
# pm2 restart skyfi-front
# pm2 stop skyfi-front

ТЕСТЫ

• npm run test:unit — интерактивный режим (перезапускает при правках);                                                                                                                                                          
• npm run test:unit:run — один прогон (для проверки перед коммитом). 