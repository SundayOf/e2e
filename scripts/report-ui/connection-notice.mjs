const toast = document.querySelector('#connection-notice');
const disconnected = new Set();
let timer;

export function connectionStatus(source, online) {
  if (online === false) {
    if (disconnected.has(source)) return;
    disconnected.add(source);
  } else {
    if (!disconnected.delete(source) || disconnected.size) return;
    if (online === null) {
      clearTimeout(timer);
      toast.hidePopover();
      return;
    }
  }
  clearTimeout(timer);
  const offline = disconnected.size > 0;
  toast.textContent = offline ? 'Нет связи с сервером' : 'Связь восстановлена';
  if (toast.matches(':popover-open')) toast.hidePopover();
  toast.showPopover();
  if (!offline) timer = setTimeout(() => toast.hidePopover(), 4000);
}

window.addEventListener('pagehide', () => {
  clearTimeout(timer);
  disconnected.clear();
  toast.hidePopover();
});
