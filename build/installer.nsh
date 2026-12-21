; Программа сама добавляет себя в автозагрузку через реестр
; (HKCU\...\Run), когда включён тумблер "Запускать при старте Windows"
; (electron app.setLoginItemSettings). Стандартный NSIS-деинсталлятор
; удаляет только файлы/ярлыки, которые сам поставил, и ничего не знает про
; эту запись — поэтому при удалении программы через "Установка и удаление
; программ" запись в автозагрузке оставалась висеть (и плодилась при
; переустановках в другую папку). Явно чистим её при удалении.
; Чистим под обоими возможными именами записи (product name и internal
; package name — заранее не угадать, какое из них реально использовал
; electron на конкретной версии) и в обоих вариантах HKCU/HKLM, плюс
; возможный ярлык в папке автозагрузки (если когда-то был добавлен не
; через реестр, а руками/другим способом).
!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Floor Lamp"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "torsher-control"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "Floor Lamp"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "torsher-control"
  ; "electron.app.Floor Lamp" — служебное имя, которое Electron подставляет
  ; при запуске НЕПАКОВАННОЙ версии (напрямую из исходников, electron .),
  ; а не через поставленный инсталлятором .exe.
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.Floor Lamp"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.Floor Lamp"
  Delete "$SMSTARTUP\Floor Lamp.lnk"
!macroend
