// Логика окна-меню трея. Состояние (онлайн/вкл) запрашиваем каждый раз,
// когда главный процесс показывает окно (см. main.js), а не держим его
// в памяти — меню открывается редко, актуальность важнее.
async function refresh() {
  const { online, isOn } = await window.trayMenuApi.getState();
  const toggleItem = document.getElementById('toggleItem');
  toggleItem.textContent = isOn ? 'Выключить лампу' : 'Включить лампу';
  toggleItem.classList.toggle('disabled', !online);
}

document.querySelectorAll('.item').forEach((item) => {
  item.addEventListener('click', () => {
    if (item.classList.contains('disabled')) return;
    window.trayMenuApi.action(item.dataset.action);
  });
});

refresh();
