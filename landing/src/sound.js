const sound = document.querySelector('.site-sound');
const soundKey = 'buffera:likes:sound';

function update(enabled) {
  sound.setAttribute('aria-pressed', String(enabled));
  if (!enabled) sound.dispatchEvent(new Event('mute'));
}

function sync() {
  try { update(localStorage.getItem(soundKey) !== 'off'); } catch { /* Session only. */ }
}

if (sound && window.AudioContext) {
  update(true);
  sync();
  sound.hidden = false;
  sound.addEventListener('click', () => {
    const enabled = sound.getAttribute('aria-pressed') !== 'true';
    update(enabled);
    try { localStorage.setItem(soundKey, enabled ? 'on' : 'off'); } catch { /* Session only. */ }
  });
  window.addEventListener('storage', event => { if (event.key === soundKey) sync(); });
  window.addEventListener('pageshow', sync);
}
