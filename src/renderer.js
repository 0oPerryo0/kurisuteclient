const status = document.getElementById('status');
const controls = {
  pin: document.getElementById('pin'),
  gameOnly: document.getElementById('gameOnly'),
  fullscreen: document.getElementById('fullscreen'),
  mute: document.getElementById('mute'),
  zoom: document.getElementById('zoom'),
  fps: document.getElementById('fps'),
  speed: document.getElementById('speed'),
};
let lastMessage = null;

function update(state) {
  controls.pin.classList.toggle('active', state.pin);
  controls.gameOnly.classList.toggle('active', state.gameOnly);
  controls.fullscreen.classList.toggle('active', state.fullscreen);
  controls.mute.classList.toggle('active', state.mute);
  controls.zoom.value = String(state.zoom);
  controls.fps.value = String(state.fps);
  controls.speed.value = String(state.speed);
  const message = (state.status || '') + (state.speed > 1 ? ` · local clock ${state.speed}×` : '');
  if (message !== lastMessage) {
    lastMessage = message;
    status.textContent = message;
    status.title = message;
  }
}

window.client.onState(update);
document.querySelectorAll('button[data-command]').forEach((button) => {
  button.addEventListener('click', async () => {
    try { update(await window.client.command(button.dataset.command)); }
    catch (error) { status.textContent = error.message; }
  });
});
for (const id of ['zoom', 'fps', 'speed']) {
  controls[id].addEventListener('change', async (event) => {
    try { update(await window.client.command(id, Number(event.target.value))); }
    catch (error) { status.textContent = error.message; }
  });
}
window.client.command('state').then(update).catch((error) => { status.textContent = error.message; });
