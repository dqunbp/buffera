// The 16 taps and the celebration form one ascending C major scale.
const major = [0, 2, 4, 5, 7, 9, 11];
const limit = 16;

// Vertical offsets in the 64×58 viewBox. For each tap, the area inside #heart
// below the .juice wave is sqrt(score / 16). Recalibrate if either path changes.
export const fillOffsets = [
  52, 32.31, 27.77, 24.56, 21.98, 19.76, 17.78, 15.96, 14.27,
  12.67, 11.13, 9.64, 8.18, 6.71, 5.11, 3.06, -3,
];

export function nextScore(value) {
  const score = Number(value);
  if (score === limit) return null;
  return Number.isInteger(score) && score >= 0 && score < limit ? score + 1 : 1;
}

export function play(audio, score) {
  function chime(degree, delay, length, volume) {
    const step = major[degree % 7] + 12 * Math.floor(degree / 7);
    const start = audio.currentTime + delay;
    const hz = 261.63 * 2 ** (step / 12);
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    tone.frequency.setValueAtTime(hz * .68, start);
    tone.frequency.exponentialRampToValueAtTime(hz, start + .028);
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(volume, start + .012);
    gain.gain.exponentialRampToValueAtTime(.0001, start + length);
    tone.connect(gain).connect(audio.destination);
    tone.start(start);
    tone.stop(start + length);
  }
  chime(score - 1, 0, .31, .105);
  if (score === limit) {
    // Tap 16 lands on D. Finish the third octave from E to C.
    for (let i = 0; i < 6; i++) {
      chime(limit + i, .095 + i * .09, i === 5 ? .85 : .37, .065 - i * .006);
    }
  }
}

// Individual scale composes with the hover transform, even if the pointer leaves mid-tap.
export function animateHeart(icon, finale) {
  if (finale) sprinkle(icon);
  return icon.animate({ scale: ['1', '1.025', '1'] }, { duration: 180, easing: 'ease-in-out' });
}

function sprinkle(icon) {
  const { x, y, width, height } = icon.getBoundingClientRect();
  const colors = ['#a171e7', '#fc629f', '#8462fe', '#c0dc46', '#ffaf47', '#51cbd4'];
  const layer = document.createElement('div');
  layer.className = 'confetti';
  layer.setAttribute('aria-hidden', 'true');
  document.body.append(layer);
  const count = 88;
  for (let i = 0; i < count; i++) {
    const bit = document.createElement('i');
    bit.style.left = (x + width / 2) + 'px';
    bit.style.top = (y + height / 2) + 'px';
    bit.style.background = colors[i % colors.length];
    layer.append(bit);
    const angle = (i + Math.random()) / count * Math.PI * 2;
    const speed = Math.min(innerWidth * .49, 350) * (.55 + Math.random() * .55);
    const lift = 420;
    const spin = Math.random() * 720 - 360;
    // Sample the parabolic arc so the compositor can run it without a JS frame loop.
    const frames = Array.from({ length: 13 }, (_, frame) => {
      const t = frame / 12;
      const radius = 26 + speed * (1 - (1 - t) ** 2);
      const fall = 660 * t * t;
      return {
        transform: `translate(${Math.cos(angle) * radius}px,${Math.sin(angle) * radius - lift * t + fall}px) rotate(${spin * t}deg) scale(${1 - t ** 3})`,
        opacity: Math.min(1, 4 * (1 - t)),
      };
    });
    bit.animate(frames, {
      duration: 1400 * (.78 + Math.random() * .32),
      delay: Math.random() * 180,
      fill: 'backwards',
    }).onfinish = () => {
      bit.remove();
      if (!layer.childElementCount) layer.remove();
    };
  }
}

export function showReaction(scrollY, availableScroll) {
  return scrollY >= 48 || availableScroll <= 48;
}

function mount(rail) {
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  const origin = local ? 'http://' + location.hostname + ':47863' : 'https://likes.buffera.app';
  const endpoint = origin + '/likes/' + rail.dataset.post;
  const button = rail.querySelector('.like');
  const icon = button.querySelector('svg');
  const sound = document.querySelector('.site-sound');
  const scoreLabel = button.querySelector('#score');
  const delta = button.querySelector('.like-delta');
  const maximum = button.querySelector('.like-limit');
  const reset = rail.querySelector('.like-reset');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let score = 0;
  let audio;
  const label = button.getAttribute('aria-label');
  const format = new Intl.NumberFormat(document.documentElement.lang);
  let total = null;
  let confirmed = 0;
  let busy = false;
  let failed = false;
  let pulse;
  let rise;
  let maxRise;
  let resetting = false;

  const face = icon.querySelector('.face');
  button.addEventListener('pointermove', event => {
    if (event.pointerType !== 'mouse' || motion.matches) return;
    const rect = button.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width - .5;
    const y = (event.clientY - rect.top) / rect.height - .5;
    face.style.transform = `translate(${x * 6}px,${y * 5}px)`;
  });
  button.addEventListener('pointerleave', () => { face.style.transform = ''; });

  function render() {
    reset.hidden = !local || !confirmed;
    reset.disabled = busy;
    const full = score === limit;
    button.classList.toggle('full', full);
    const action = failed ? button.dataset.retry : full ? button.dataset.limitReached : label;
    button.setAttribute('aria-label', action);
    button.title = action + ' · ' + score + ' / ' + limit;
    const count = total === null ? '…' : format.format(total + score - confirmed);
    scoreLabel.textContent = failed ? button.dataset.retry : count;
    icon.querySelector('.juice').style.transform = `translateY(${fillOffsets[score]}px)`;
  }

  function request(target) {
    const suffix = target ? '?count=' + target : '';
    return fetch(endpoint + suffix, {
      method: target ? 'POST' : 'GET', credentials: 'include',
      keepalive: !!target, signal: AbortSignal.timeout(8000),
    });
  }

  // At most one in-flight request. Clicks remain immediate, even on a slow connection.
  async function sync(resetMine = false) {
    if (busy) return;
    busy = true;
    resetting = resetMine;
    failed = false;
    render();
    try {
      do {
        const target = total !== null && score > confirmed ? score : 0;
        const response = await request(resetMine ? 'reset' : target);
        if (!response.ok) throw new Error('Likes unavailable');
        const data = await response.json();
        if (!Number.isSafeInteger(data.total) || !Number.isInteger(data.mine) ||
            data.mine < target || data.mine > limit || data.total < data.mine) throw new Error('Invalid tally');
        if (resetMine) {
          if (data.mine !== 0) throw new Error('Reset failed');
          score = 0;
          rise?.cancel();
          maxRise?.cancel();
          pulse?.cancel();
        }
        const pending = score > confirmed;
        total = data.total;
        confirmed = data.mine;
        score = pending ? Math.max(score, confirmed) : confirmed;
      } while (score > confirmed);
    } catch {
      failed = true;
    } finally {
      resetting = false;
      busy = false;
      render();
    }
  }

  sound.addEventListener('mute', () => {
    audio?.close().catch(() => {});
    audio = null;
  });

  if (local) reset.addEventListener('click', () => sync(true));

  function floatLabel(element, delay = 0) {
    return element.animate({
      opacity: [1, 1, 0],
      transform: motion.matches ? 'none' : ['translateY(0)', 'translateY(-12px)', 'translateY(-34px)'],
    }, { duration: 720, delay, easing: 'ease-out' });
  }

  button.addEventListener('click', () => {
    if (resetting) return;
    if (failed) return sync();
    if (total === null) return;
    rise?.cancel();
    maxRise?.cancel();
    const next = nextScore(score);
    if (next === null) {
      if (maximum.animate) maxRise = floatLabel(maximum);
      return;
    }
    score = next;
    const finale = score === limit;
    sync();
    render();
    if (delta.animate) {
      rise = floatLabel(delta);
      if (finale) maxRise = floatLabel(maximum, 680);
    }
    if (sound.getAttribute('aria-pressed') === 'true' && window.AudioContext) {
      try {
        audio ??= new AudioContext();
        if (audio.state === 'suspended') audio.resume().catch(() => {});
        play(audio, score);
      } catch { sound.hidden = true; }
    }
    if (!motion.matches && icon.animate) {
      pulse?.cancel();
      pulse = animateHeart(icon, finale);
    }
  });

  window.addEventListener('pageshow', event => { if (event.persisted) sync(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sync();
    else if (score > confirmed) request(score).catch(() => {});
  });
  // Keep the focusable control available to keyboard readers before the first scroll.
  function reveal() {
    rail.classList.toggle('visible', showReaction(window.scrollY, document.documentElement.scrollHeight - innerHeight));
  }
  rail.hidden = false;
  if (location.hash === '#like') document.getElementById('like').scrollIntoView({ behavior: 'instant' });
  reveal();
  window.addEventListener('scroll', reveal, { passive: true });
  window.addEventListener('resize', reveal);
  sync();
}

if (typeof document !== 'undefined') {
  const rail = document.querySelector('.reactions');
  if (rail) mount(rail);
}
