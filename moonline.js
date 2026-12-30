/* global THREE */

(() => {
  'use strict';

  const gameAssets = window.MOONLINE_ASSETS;
  const trackGameEvent = window.trackMoonlineEvent || (() => {});

  /**
   * @typedef {'apollo'|'pragyan'} MissionKind
   */

  /**
   * @typedef {object} MissionSite
   * @property {MissionKind} kind - The mission represented by this landmark.
   * @property {number} x - Route distance in meters.
   * @property {number} z - Lateral distance from the trail center.
   * @property {string} title - The HUD label for the site.
   * @property {string} briefing - Caption of the site’s radio narration.
   */

  /**
   * @typedef {object} RoverState
   * @property {number} distance - Meters covered this run.
   * @property {number} speed - Signed trail speed in meters per second, negative when rolling back.
   * @property {number} battery - Remaining charge as a percentage.
   * @property {number} count - Collected battery packs.
   * @property {'empty'|null} result - Why the run ended, or null while active.
   */

  /**
   * Find a required game element by its ID.
   * @param {string} id - The ID in the game markup.
   * @returns {HTMLElement} The game element.
   */
  const getGameElement = (id) => document.getElementById(id);
  const game = getGameElement('game');
  const throttle = getGameElement('throttle');
  const touchForward = getGameElement('touch-forward');
  const touchReverse = getGameElement('touch-reverse');
  const driveButtons = new Map([[throttle, 1], [touchForward, 1], [touchReverse, -1]]);
  let hasStarted = false;
  const touchLayout = matchMedia('(pointer: coarse)');
  const viewButton = getGameElement('view');
  const fullscreenButton = getGameElement('fullscreen');
  const settingsButton = getGameElement('settings');
  const settingsDialog = getGameElement('game-settings');
  const graphicsSelect = getGameElement('graphics-quality');
  const motionBlurControl = getGameElement('motion-blur');
  let sideView = true;

  function toggleCameraView() {
    sideView = !sideView;
    const label = sideView ? 'Switch to chase view' : 'Switch to side view';
    viewButton.setAttribute('aria-label', label);
    viewButton.title = label;
    resizeGameViewport();
  }
  viewButton.addEventListener('click', toggleCameraView);
  const hud = game.querySelector('.hud');
  const motionPreference = matchMedia('(prefers-reduced-motion: reduce)');
  const reducedMotion = motionPreference.matches;
  const chunkLength = 88;
  const meteorRegionLength = 174;
  const meteorAsset = window.MOONLINE_METEOR;
  const meteorCraters = new Map();
  /** @type {MissionSite[]} */
  const missionSites = [
    {
      kind: 'apollo', x: 119, z: -4.55, title: 'Apollo 11 · Neil Armstrong',
      briefing: 'Apollo 11 touched down in the Sea of Tranquility in 1969. Neil Armstrong became the first person to walk on the Moon.'
    },
    {
      kind: 'pragyan', x: 1544, z: -4.95, title: 'Chandrayaan-3 · ISRO Pragyan rover',
      briefing: 'India’s Chandrayaan-3 landed near the Moon’s south pole in 2023. Its rover, Pragyan, studied the elements in the lunar soil.'
    }
  ];
  /**
   * Find the landmark assigned to a terrain chunk.
   * @param {number} chunk - World chunk index.
   * @returns {MissionSite|undefined} The landmark, if present.
   */
  const getMissionSiteForChunk = (chunk) => missionSites.find((site) => Math.floor(site.x / chunkLength) === chunk);
  const apolloTrackDistance = 656;
  const lowGravityBriefingDistance = missionSites.find((site) => site.kind === 'apollo').x + 65;
  const lightCycle = {
    firstDusk: 390,
    duration: 5050,
    polarNights: [
      { dusk: 0, warning: 770, totalDark: 1090, dawn: 1570, daylight: 2250 },
      { dusk: 3160, warning: 3320, totalDark: 3470, dawn: 4140, daylight: 4740 }
    ],
    eclipse: { ingress: 2570, totality: 2810, egress: 3160, end: 3400 }
  };

  /**
   * Find the phase of the repeating route-lighting cycle.
   * @param {number} distance - Distance along the route in meters.
   * @returns {number} Meters into the current lighting cycle.
   */
  function getLightingPhase(distance) {
    return Math.max(0, distance - lightCycle.firstDusk) % lightCycle.duration;
  }

  function getPolarNight(phase) {
    const [first, second] = lightCycle.polarNights;
    return phase < second.dusk ? first : second;
  }

  /**
   * Fade into each South Pole stretch and back out at dawn.
   * @param {number} distance - Distance along the route in meters.
   * @returns {number} Polar shadow strength from 0 to 1.
   */
  function getPolarShadow(distance) {
    const phase = getLightingPhase(distance);
    const night = getPolarNight(phase);
    const dusk = THREE.MathUtils.smoothstep(phase, night.dusk, night.totalDark);
    const dawn = THREE.MathUtils.smoothstep(phase, night.dawn, night.daylight);
    return dusk * (1 - dawn);
  }

  /**
   * Sample the deepening and receding Earth shadow independently of polar darkness.
   * @param {number} phase - Meters into the current lighting cycle.
   * @returns {number} Eclipse strength from 0 to 1.
   */
  function getEclipseStrength(phase) {
    const { ingress, totality, egress, end } = lightCycle.eclipse;
    return THREE.MathUtils.smoothstep(phase, ingress, totality)
      * (1 - THREE.MathUtils.smoothstep(phase, egress, end));
  }
  const standbyDrain = 0.45;
  const chunks = new Map();
  /**
   * Pick a recurring background encounter by chunk index.
   * @param {number} index - World chunk index.
   * @returns {number} Encounter slot, or -1 behind the starting line.
   */
  const getEncounterType = (index) => index >= 0 ? index % 6 : -1;
  /**
   * Locate a battery pack along the endless route.
   * @param {number} index - Zero-based pack index.
   * @returns {number} Distance in meters.
   */
  function getBatteryPackDistance(index) {
    // The first stops are close together. Extra spacing approaches a fixed limit.
    const extra = 49 * (index - 10 * (1 - Math.exp(-index / 10)));
    return 72 + index * 91 + Math.round(extra + 9 * Math.sin(index * 2.399) + 5 * Math.sin(index * 0.87));
  }
  let activeChunk = null;
  /** @type {RoverState} */
  const state = { distance: 0, speed: 0, battery: 76, count: 0, result: null };
  // Saved distance and browser storage.
  const distanceKey = 'moonline-best-distance-m';
  let storedBest = 0;
  try {
    storedBest = parseSavedDistance(localStorage.getItem(distanceKey));
  } catch {
    // Keep a session record if this browser blocks local storage.
  }
  let bestDistance = storedBest;
  let runPeakDistance = 0;
  let reportedRunScore = 0;
  let lastSave = -Infinity;

  /**
   * Read a nonnegative whole-meter record from storage.
   * @param {string|null} value - Serialized local-storage value.
   * @returns {number} The valid record, or zero.
   */
  function parseSavedDistance(value) {
    const meters = Number(value);
    return Number.isSafeInteger(meters) && meters > 0 ? meters : 0;
  }

  /**
   * Keep the best distance, including the current run, in local storage.
   * @param {boolean} [force=false] - Bypass the write interval on exit or reset.
   */
  function saveDistanceRecord(force = false) {
    bestDistance = Math.max(bestDistance, Math.floor(runPeakDistance));
    const now = performance.now();
    if (bestDistance <= storedBest || (!force && now - lastSave < 750)) return;
    lastSave = now;
    try {
      const diskBest = parseSavedDistance(localStorage.getItem(distanceKey));
      bestDistance = Math.max(bestDistance, diskBest);
      if (bestDistance > diskBest) localStorage.setItem(distanceKey, String(bestDistance));
      storedBest = bestDistance;
    } catch {
      // A blocked write should never interrupt the run.
    }
  }

  window.addEventListener('storage', (event) => {
    if (event.key !== distanceKey) return;
    storedBest = parseSavedDistance(event.newValue);
    bestDistance = Math.max(bestDistance, storedBest);
  });
  /**
   * Report the farthest point of the current run when it advances past its last report.
   * @param {string} reason - Why this score was posted.
   */
  function reportScore(reason) {
    const score = Math.floor(runPeakDistance);
    if (score <= reportedRunScore) return;
    reportedRunScore = score;
    trackGameEvent('post_score', { score, battery_packs: state.count, reason });
  }

  function reportRunEnd(reason) {
    if (!hasStarted || state.result) return;
    reportScore(reason);
    trackGameEvent('game_end', { score: Math.floor(runPeakDistance), battery_packs: state.count, reason });
  }

  window.addEventListener('pagehide', () => {
    saveDistanceRecord(true);
    reportScore('page_hidden');
  });

  const tireSpinHapticPattern = [30, 24, 42, 28, 26];
  let hapticsLockedUntil = 0;

  /**
   * Play a short vibration pattern. A meteor impact takes priority over tire spin.
   * @param {number[]} pattern - Alternating vibration and pause durations in milliseconds.
   * @param {boolean} [priority=false] - Whether to interrupt the current vibration.
   */
  function playHaptic(pattern, priority = false) {
    if (reducedMotion || document.hidden || state.result || typeof navigator.vibrate !== 'function') return;
    if (navigator.userActivation?.hasBeenActive === false) return;
    const now = performance.now();
    if (!priority && now < hapticsLockedUntil) return;
    if (navigator.vibrate(pattern)) {
      hapticsLockedUntil = now + pattern.reduce((duration, pulse) => duration + pulse, 0) + 75;
    }
  }

  function stopHaptics() {
    if (performance.now() < hapticsLockedUntil) navigator.vibrate(0);
    hapticsLockedUntil = 0;
  }

  // Sound preferences, playback, and suspension cues.
  const audioButton = getGameElement('sound');
  const layerControls = {
    motor: { button: getGameElement('engine-sound'), label: 'Engine', key: 'moonline-motor-muted', muted: false },
    music: { button: getGameElement('music-sound'), label: 'Music', key: 'moonline-music-muted', muted: false }
  };
  const AudioEngine = window.AudioContext || window.webkitAudioContext;
  let audioContext = null;
  let masterGain;
  let muted = false;
  let audioFailed = false;
  let radioVoice = null;
  let radioCaption = '';
  let radioCaptionUntil = 0;
  let lowGravityAfter = 0;
  let lastSouthPoleWarning = -1;
  let lastEclipseBriefing = -1;
  const heardMissionBriefings = new Set();
  const scienceMessages = {
    lowGravity: 'Easy on the landing, Moonline. Gravity here is one-sixth of Earth’s. You’ll stay airborne longer than you’re used to.',
    apolloTracks: 'See those tracks? No wind or rain to sweep them away. Apollo 15’s tracks were still visible from orbit 39 years later.',
    lunarEclipse: 'Moonline, we’re entering Earth’s shadow. Earth blocks the direct sunlight, but its atmosphere bends some light around the planet. Blue light scatters away, and the red light that reaches the Moon gives it that copper glow.'
  };
  let fullRoverAirtime = 0;
  let gravityCall = 'ready';
  let apolloTracksCall = 'ready';
  const southPoleWarning = 'Moonline, you’re entering the lunar South Pole. Visibility is dropping. Take it slow and watch for crater rims.';
  const clips = new Map();
  const loopLayers = new Map();
  const loopCutoffs = new Map([['music', 32], ['nightMusic', 32], ['motor', 145], ['surface', 125]]);
  try {
    muted = localStorage.getItem('moonline-muted') === 'true';
    for (const control of Object.values(layerControls)) {
      control.muted = localStorage.getItem(control.key) === 'true';
    }
  } catch {
    // Storage may be unavailable when the game is opened as a local file.
  }

  function refreshAudioControls() {
    audioButton.disabled = audioFailed || !AudioEngine;
    const soundLabel = audioButton.disabled ? 'Sound unavailable' : (muted ? 'Turn on all sound' : 'Mute all sound');
    audioButton.setAttribute('aria-label', soundLabel);
    audioButton.title = soundLabel;
    audioButton.setAttribute('aria-pressed', String(muted));
    for (const control of Object.values(layerControls)) {
      control.button.disabled = audioButton.disabled;
      control.button.textContent = control.label + (control.muted ? ' off' : ' on');
      control.button.setAttribute('aria-pressed', String(control.muted));
    }
  }

  /**
   * Fade the master bus when muted or when the page is hidden.
   */
  function applyMasterMute() {
    if (!audioContext) return;
    const now = audioContext.currentTime;
    masterGain.gain.cancelScheduledValues(now);
    masterGain.gain.setTargetAtTime(muted || document.hidden ? 0 : 0.75, now, 0.025);
  }

  /**
   * Start a decoded loop silently so its level can follow gameplay.
   * @param {string} name - Audio layer identifier.
   * @param {AudioBuffer} buffer - The decoded loop.
   * @param {number} highpass - Filter cutoff in hertz.
   */
  function startAudioLoop(name, buffer, highpass) {
    const voice = audioContext.createBufferSource();
    const filter = audioContext.createBiquadFilter();
    const gain = audioContext.createGain();
    voice.buffer = buffer;
    voice.loop = true;
    filter.type = 'highpass';
    filter.frequency.value = highpass;
    gain.gain.value = 0;
    voice.connect(filter);
    filter.connect(gain);
    gain.connect(masterGain);
    voice.start();
    loopLayers.set(name, gain);
  }

  function startAvailableAudioLoops() {
    for (const [name, cutoff] of loopCutoffs) {
      const buffer = clips.get(name);
      if (buffer && !loopLayers.has(name)) startAudioLoop(name, buffer, cutoff);
    }
  }

  function disableAudioControls() {
    audioFailed = true;
    refreshAudioControls();
  }

  /**
   * Prepare the audio graph and decode the bundled sounds before the first gesture.
   * @returns {boolean} Whether the audio graph is ready to resume.
   */
  function prepareAudio() {
    if (muted || audioFailed || !AudioEngine) return false;
    if (audioContext) return true;
    try {
      audioContext = new AudioEngine();
      masterGain = audioContext.createGain();
      masterGain.gain.value = 0;
      const compressor = audioContext.createDynamicsCompressor();
      compressor.threshold.value = -11;
      compressor.ratio.value = 4;
      masterGain.connect(compressor);
      compressor.connect(audioContext.destination);
      audioContext.addEventListener('statechange', () => {
        if (audioContext.state !== 'running') return;
        startAvailableAudioLoops();
        applyMasterMute();
        updateAudioMix();
      });
      for (const [name, encoded] of Object.entries(gameAssets.audio)) {
        const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
        audioContext.decodeAudioData(bytes.buffer).then((buffer) => {
          clips.set(name, buffer);
          if (audioContext.state === 'running') startAvailableAudioLoops();
          updateAudioMix();
        }).catch((error) => console.warn('Could not decode rover audio sample:', name, error));
      }
      return true;
    } catch {
      disableAudioControls();
      return false;
    }
  }

  function initializeAudio() {
    if (document.hidden || !prepareAudio()) return;
    if (audioContext.state !== 'running') audioContext.resume().catch(() => {});
    else applyMasterMute();
  }

  /** @param {Event} event - A trusted input that can start playback. */
  function unlockAudioFromGesture(event) {
    if (!event.isTrusted || muted || document.hidden || audioContext?.state === 'running') return;
    initializeAudio();
    // Start the decoded loops inside touchend, when WebKit can unlock the context.
    if (event.type === 'touchend' && audioContext && !audioFailed) startAvailableAudioLoops();
  }

  /**
   * Toggle master mute and remember the preference for the next visit.
   */
  function toggleMasterMute() {
    if (audioButton.disabled) return;
    muted = !muted;
    try {
      localStorage.setItem('moonline-muted', String(muted));
    } catch {
      // Mute still applies to the current run.
    }
    refreshAudioControls();
    if (!muted) initializeAudio();
    applyMasterMute();
  }

  /**
   * Fade a loop to the requested gain.
   * @param {string} name - Audio layer identifier.
   * @param {number} level - Linear gain multiplier.
   * @param {number} now - Current time on the audio clock in seconds.
   */
  function updateSoundLayer(name, level, now) {
    const layer = loopLayers.get(name);
    if (layer) layer.gain.setTargetAtTime(level, now, 0.16);
  }

  /**
   * Mix vehicle audio and crossfade the soundtracks with the route lighting.
   */
  function updateAudioMix() {
    if (!audioContext || audioContext.state !== 'running') return;
    const speed = THREE.MathUtils.clamp(Math.abs(state.speed) / 16, 0, 1);
    const motor = state.result || !running ? 0 : Math.abs(ride.motor);
    const rolling = state.result || !running ? 0 : speed;
    const contact = Math.sqrt(ride.traction);
    const now = audioContext.currentTime;
    const motorLevel = 0.38 * Math.pow(motor, 0.82) + 0.023 * rolling * contact;
    updateSoundLayer('motor', layerControls.motor.muted ? 0 : motorLevel * 0.27, now);
    updateSoundLayer('surface', 0.32 * Math.pow(rolling, 0.83) * contact, now);
    const musicLevel = state.result || !running ? 0.15 : 0.40 + 0.12 * rolling;
    const ducking = radioVoice ? 0.40 : 1;
    const level = layerControls.music.muted ? 0 : musicLevel * ducking;
    const eclipse = getEclipseStrength(getLightingPhase(state.distance));
    const shadow = Math.max(getPolarShadow(state.distance), 0.62 * eclipse);
    const nightMix = THREE.MathUtils.smoothstep(shadow, 0.08, 0.92);
    const angle = nightMix * Math.PI / 2;
    updateSoundLayer('music', nightMix === 1 ? 0 : level * Math.cos(angle), now);
    updateSoundLayer('nightMusic', level * Math.sin(angle) * 1.4, now);
  }

  /**
   * Play a decoded one-shot through the master bus.
   * @param {string} name - Audio effect identifier.
   * @param {number} level - Linear gain multiplier.
   * @param {number} [delay=0] - Delay from the current audio time, in seconds.
   * @returns {AudioBufferSourceNode|undefined} The playing source if available.
   */
  function playSoundEffect(name, level, delay = 0) {
    if (muted || document.hidden || audioContext?.state !== 'running') return;
    const buffer = clips.get(name);
    if (!buffer) return;
    const voice = audioContext.createBufferSource();
    const volume = audioContext.createGain();
    voice.buffer = buffer;
    volume.gain.value = level;
    voice.connect(volume);
    volume.connect(masterGain);
    voice.onended = () => {
      voice.disconnect();
      volume.disconnect();
    };
    voice.start(audioContext.currentTime + delay);
    return voice;
  }

  /**
   * Play a radio transmission and hold its caption for the length of the clip.
   * @param {string} name - Audio clip key.
   * @param {string} caption - The words displayed on the HUD.
   * @param {number} now - Animation clock in milliseconds.
   */
  function playRadioMessage(name, caption, now) {
    radioCaption = caption;
    radioCaptionUntil = now + ((clips.get(name)?.duration ?? 10.36) + 0.5) * 1000;
    const voice = playSoundEffect(name, 0.90);
    if (!voice) return;
    radioVoice = voice;
    voice.addEventListener('ended', () => {
      if (radioVoice === voice) radioVoice = null;
    }, { once: true });
  }

  /**
   * Queue the low-gravity call after a sustained jump with both axles airborne.
   * @param {number} dt - Simulation step in seconds.
   */
  function updateJumpRadioCue(dt) {
    if (!hasStarted || gravityCall !== 'ready') return;
    if (support.every((axle) => axle.gap > 0.022)) {
      if (Math.abs(state.speed) >= 2.5) fullRoverAirtime += dt;
      return;
    }
    if (support.some((axle) => axle.gap <= 0.002 || axle.force > 0.1)) {
      if (fullRoverAirtime >= 0.22) gravityCall = 'pending';
      fullRoverAirtime = 0;
    }
  }

  /**
   * Play one transmission at a time, favoring location-specific calls.
   * @param {number} now - Animation clock in milliseconds.
   */
  function updateRadioMessages(now) {
    if (!hasStarted || state.result || depleted) return;
    const distance = state.distance;
    if (apolloTracksCall === 'ready' && Math.abs(distance - apolloTrackDistance) <= 6) {
      apolloTracksCall = 'pending';
    }
    if (now < radioCaptionUntil) return;

    const mission = missionSites.find((site) => !heardMissionBriefings.has(site.kind)
      && distance >= site.x - 14 && distance <= site.x + 18);
    if (mission) {
      heardMissionBriefings.add(mission.kind);
      trackGameEvent('mission_briefing', { mission: mission.kind, distance_m: Math.floor(distance) });
      playRadioMessage(mission.kind + 'Briefing', mission.briefing, now);
      if (mission.kind === 'apollo') lowGravityAfter = radioCaptionUntil + 2300;
      return;
    }

    const phase = getLightingPhase(distance);
    const cycle = Math.floor((distance - lightCycle.firstDusk) / lightCycle.duration);
    const { ingress, egress } = lightCycle.eclipse;
    if (phase >= ingress && phase < egress && cycle > lastEclipseBriefing) {
      lastEclipseBriefing = cycle;
      trackGameEvent('lunar_eclipse', { distance_m: Math.floor(distance) });
      playRadioMessage('lunarEclipse', scienceMessages.lunarEclipse, now);
      return;
    }

    const night = getPolarNight(phase);
    const passage = cycle * lightCycle.polarNights.length + lightCycle.polarNights.indexOf(night);
    if (phase >= night.warning && phase < night.totalDark && passage > lastSouthPoleWarning) {
      lastSouthPoleWarning = passage;
      trackGameEvent('south_pole_warning', { distance_m: Math.floor(distance) });
      playRadioMessage('southPoleWarning', southPoleWarning, now);
      return;
    }

    if (apolloTracksCall === 'pending') {
      apolloTracksCall = 'played';
      playRadioMessage('apolloTracks', scienceMessages.apolloTracks, now);
    } else if (gravityCall === 'pending' && distance >= lowGravityBriefingDistance && now >= lowGravityAfter) {
      gravityCall = 'played';
      playRadioMessage('lowGravity', scienceMessages.lowGravity, now);
    }
  }

  function stopRadioMessage() {
    radioCaptionUntil = 0;
    if (!radioVoice) return;
    radioVoice.stop();
    radioVoice = null;
  }

  /**
   * Play the touchdown sound and leave dust and fresh tracks for each axle.
   * @param {number} dt - Simulation step in seconds.
   * @param {number} audioDelay - Timing offset within the current frame.
   */
  function updateAxleLandings(dt, audioDelay) {
    // Each axle represents a pair of tyres sharing a suspension contact.
    for (const [index, axle] of support.entries()) {
      if (axle.gap > 0.016) {
        axle.airtime = Math.abs(state.speed) > 0.5 ? axle.airtime + dt : 0;
        continue;
      }
      if (axle.gap > 0.002) continue;
      if (axle.airtime >= 0.066) {
        const strength = THREE.MathUtils.clamp(axle.closingSpeed / 6.5, 0, 1);
        playSoundEffect('landing', 0.29 + 0.42 * strength, audioDelay);
        const x = state.distance + axlePositions[index] * Math.cos(ride.pitch);
        stampLandingTracks(x, strength);
        emitLandingDust(x, strength);
      }
      axle.airtime = 0;
    }
  }

  refreshAudioControls();
  audioButton.addEventListener('click', toggleMasterMute);
  for (const control of Object.values(layerControls)) {
    control.button.addEventListener('click', () => {
      control.muted = !control.muted;
      try {
        localStorage.setItem(control.key, String(control.muted));
      } catch {
        // The selected setting still applies for this session.
      }
      refreshAudioControls();
      updateAudioMix();
    });
  }

  // Vehicle simulation and renderer setup.
  const axlePositions = [-1.425, 1.425];
  const wheelTrack = 1.15;
  const wheelOffsets = [-wheelTrack, wheelTrack];
  const wheelRadius = 0.65;
  const springReach = 0.43;
  const suspensionGravity = 5.0;
  const springRate = 18;
  const restExtension = springReach - suspensionGravity / (2 * springRate);
  const ride = {
    y: 0, verticalSpeed: 0, pitch: 0, pitchSpeed: 0, roll: 0, rollSpeed: 0, motor: 0, traction: 1, slopePull: 0, looseDust: 0
  };
  const support = axlePositions.map(() => ({ force: 0, gap: 0, closingSpeed: 0, airtime: 0 }));
  let cameraHeight = 0;
  const driveKeys = new Map();
  const drivePointers = new Map();
  let firstTouchPedal = null;
  const driveKeyDirections = { Space: 1, ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 };
  const wheelMotion = { direction: 0, shiftTime: 0, slip: 0, angle: 0 };
  const antennaMotion = { angle: 0, velocity: 0 };
  let noticeUntil = 0;
  let depleted = false;
  let running = true;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch {
    setDriveControlsDisabled(true);
    viewButton.disabled = true;
    getGameElement('reset').disabled = true;
    getGameElement('status').textContent = 'WebGL is unavailable. Open Moonline in a browser with hardware acceleration enabled.';
    return;
  }

  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.65));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.22;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  game.prepend(renderer.domElement);
  renderer.domElement.setAttribute('aria-hidden', 'true');
  const scene = new THREE.Scene();
  renderer.setClearColor(0x080a11, 0);
  const clearFog = new THREE.Fog(0x697587, 104, 480);
  scene.fog = clearFog.clone();
  const camera = new THREE.PerspectiveCamera(47, 1, 0.1, 1400);
  const graphicsTiers = [
    { resolution: 1.00, shadowInterval: 0, beamSamples: 7, reflectionSize: 256, reflectionInterval: .033 },
    { resolution: 0.86, shadowInterval: .034, beamSamples: 5, reflectionSize: 192, reflectionInterval: .064 },
    { resolution: 0.73, shadowInterval: .050, beamSamples: 4, reflectionSize: 144, reflectionInterval: .092 },
    { resolution: 0.61, shadowInterval: .067, beamSamples: 3, reflectionSize: 112, reflectionInterval: .125 },
    { resolution: 0.51, shadowInterval: .084, beamSamples: 3, reflectionSize: 96, reflectionInterval: .158 }
  ];
  const graphicsPreferenceKey = 'moonline-graphics-quality';
  const motionBlurPreferenceKey = 'moonline-motion-blur';
  const graphicsPresets = new Map([['auto', null], ['low', 4], ['medium', 2], ['high', 0]]);
  let graphicsQuality = 'high';
  let motionBlurEnabled = false;
  try {
    const saved = localStorage.getItem(graphicsPreferenceKey);
    if (graphicsPresets.has(saved)) graphicsQuality = saved;
    motionBlurEnabled = localStorage.getItem(motionBlurPreferenceKey) === 'true';
  } catch {
    // A blocked storage read leaves the default available.
  }
  graphicsSelect.value = graphicsQuality;
  motionBlurControl.checked = motionBlurEnabled;
  let graphicsTier = graphicsPresets.get(graphicsQuality) ?? (touchLayout.matches ? 1 : 0);
  let averageFrameTime = 16.7;
  let slowFrameTime = 0;
  let fastFrameTime = 0;
  let graphicsWarmupUntil = performance.now() + 1600;
  let lastGraphicsUpgrade = -Infinity;
  let graphicsRetryAfter = 0;

  /** Trade GPU work for steadier frame delivery without changing simulation timing. */
  function updateGraphicsBudget(now, elapsedMs) {
    if (graphicsQuality !== 'auto' || now < graphicsWarmupUntil || elapsedMs <= 0 || !Number.isFinite(elapsedMs)) return;
    const frameTime = Math.min(elapsedMs, 60);
    averageFrameTime += (frameTime - averageFrameTime) * .095;
    slowFrameTime = averageFrameTime > 21.2 ? slowFrameTime + frameTime : 0;
    fastFrameTime = averageFrameTime < 17.7 ? fastFrameTime + frameTime : 0;
    const lastTier = graphicsTiers.length - 1;
    let nextTier = graphicsTier;
    if (slowFrameTime >= 900 && graphicsTier < lastTier) nextTier++;
    if (fastFrameTime >= 7000 && graphicsTier > 0 && now >= graphicsRetryAfter) nextTier--;
    if (nextTier === graphicsTier) return;

    if (nextTier < graphicsTier) lastGraphicsUpgrade = now;
    // Back off after a quality increase that immediately overloads the GPU again.
    if (nextTier > graphicsTier && now - lastGraphicsUpgrade < 5000) graphicsRetryAfter = now + 25000;
    graphicsTier = nextTier;
    averageFrameTime = 17.5;
    slowFrameTime = fastFrameTime = 0;
    graphicsWarmupUntil = now + (nextTier === lastTier ? 1400 : 950);
    applyGraphicsBudget();
  }

  /** Resize only rendering buffers; DOM layout and input coordinates stay in CSS pixels. */
  function applyGraphicsBudget() {
    const width = Math.max(1, game.clientWidth);
    const height = Math.max(1, game.clientHeight);
    const quality = graphicsTiers[graphicsTier];
    const nativeRatio = devicePixelRatio || 1;
    const highRatio = Math.min(nativeRatio, 2, renderer.capabilities.maxTextureSize / Math.max(width, height));
    const budgetedRatio = Math.min(nativeRatio, 1.65, Math.sqrt(2800000 / (width * height)));
    const pixelRatio = graphicsTier === 0 ? highRatio : budgetedRatio * quality.resolution;
    if (renderer.getPixelRatio() !== pixelRatio) renderer.setPixelRatio(pixelRatio);
    renderer.setSize(width, height, false);

    if (frameEffects) {
      const { target, uniforms } = frameEffects;
      const pixels = renderer.domElement.width * renderer.domElement.height;
      const sampleLimit = touchLayout.matches || pixels > 3700000 ? 2 : 4;
      const samples = graphicsTier === 0
        ? frameEffects.sampleCounts.find((count) => count <= sampleLimit) || 0
        : 0;
      if (target.samples !== samples) {
        target.dispose();
        target.samples = samples;
      }
      target.setSize(renderer.domElement.width, renderer.domElement.height);
      uniforms.frameTexel.value.set(1 / target.width, 1 / target.height);
      uniforms.roverAntialias.value = samples < 4;
      uniforms.beamSamples.value = quality.beamSamples;
      frameEffects.historyReady = false;
    }
    if (dockReflection) {
      const size = touchLayout.matches ? Math.min(160, quality.reflectionSize) : quality.reflectionSize;
      if (dockReflection.target.width !== size) {
        dockReflection.target.setSize(size, size);
        dockReflection.lastDraw = -Infinity;
      }
    }
    tireDustMaterial.uniforms.pixelRatio.value = pixelRatio;
    tireDustMaterial.uniforms.viewportHeight.value = renderer.domElement.height;
    stormMaterial.uniforms.pixelRatio.value = pixelRatio;
    meteorDebris.material.uniforms.pixelRatio.value = pixelRatio;
  }

  let lastSunShadow = -Infinity;

  /** Update distant and dynamic shadows on a budget; contact shading updates every frame. */
  function scheduleSunShadow(seconds) {
    if (sun.intensity < .025) return;
    const interval = graphicsTiers[graphicsTier].shadowInterval;
    if (seconds >= lastSunShadow && seconds - lastSunShadow < interval) return;
    sun.shadow.needsUpdate = true;
    lastSunShadow = seconds;
  }

  /**
   * Render the world in linear color before applying the grade and terrain motion blur.
   * @returns {object|null} The post-processing pass, when an HDR target is supported.
   */
  function createFrameEffects() {
    if (!renderer.capabilities.isWebGL2 || !renderer.extensions.has('EXT_color_buffer_float')) return null;

    const gl = renderer.getContext();
    const colorSamples = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES) || [];
    const depthSamples = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, gl.SAMPLES) || [];
    const sampleCounts = Array.from(colorSamples).filter((count) => depthSamples.includes(count))
      .sort((a, b) => b - a);
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
    target.depthTexture = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType);
    const uniforms = {
      frameColor: { value: target.texture },
      frameDepth: { value: target.depthTexture },
      frameTexel: { value: new THREE.Vector2(1, 1) },
      roverAntialias: { value: true },
      inverseCamera: { value: new THREE.Matrix4() },
      previousCamera: { value: new THREE.Matrix4() },
      sharpArea: { value: new THREE.Vector4() },
      pickupArea: { value: new THREE.Vector4() },
      shutter: { value: 0 },
      polar: { value: 0 },
      eclipse: { value: 0 },
      scatteringActive: { value: false },
      beamSamples: { value: 7 },
      viewOrigin: { value: new THREE.Vector3() },
      scatterSources: { value: Array.from({ length: 3 }, () => new THREE.Vector4()) },
      scatterAims: { value: Array.from({ length: 3 }, () => new THREE.Vector4()) },
      scatterLamps: { value: Array.from({ length: 3 }, () => new THREE.Vector4()) }
    };
    const material = new THREE.ShaderMaterial({
      uniforms,
      depthTest: false,
      depthWrite: false,
      vertexShader: `
        varying vec2 screenUv;
        void main() {
          screenUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D frameColor;
        uniform sampler2D frameDepth;
        uniform vec2 frameTexel;
        uniform bool roverAntialias;
        uniform mat4 inverseCamera;
        uniform mat4 previousCamera;
        uniform vec4 sharpArea;
        uniform vec4 pickupArea;
        uniform float shutter;
        uniform float polar;
        uniform float eclipse;
        uniform bool scatteringActive;
        uniform int beamSamples;
        uniform vec3 viewOrigin;
        uniform vec4 scatterSources[3];
        uniform vec4 scatterAims[3];
        uniform vec4 scatterLamps[3];
        varying vec2 screenUv;

        float outsideArea(vec2 uv, vec4 area) {
          vec2 edge = max(area.xy - uv, uv - area.zw);
          return smoothstep(.008, .062, max(edge.x, edge.y));
        }

        float blurMask(vec2 uv) {
          return min(outsideArea(uv, sharpArea), outsideArea(uv, pickupArea));
        }

        vec3 scatterBeam(vec3 eye, vec3 ray, float hitDistance, vec4 source, vec4 aim, vec4 lamp) {
          if (source.w <= 0.0) return vec3(0.0);
          vec3 center = source.xyz + aim.xyz * lamp.w * .54;
          vec3 toEye = eye - center;
          float b = dot(toEye, ray);
          float sphere = lamp.w * .65;
          float discriminant = b * b - dot(toEye, toEye) + sphere * sphere;
          if (discriminant <= 0.0) return vec3(0.0);
          float root = sqrt(discriminant);
          float from = max(0.0, -b - root);
          float to = min(hitDistance, -b + root);
          if (to <= from) return vec3(0.0);
          float stepSize = (to - from) / float(beamSamples);
          float light = 0.0;
          float phase = .62 + .38 * pow(max(dot(ray, aim.xyz), 0.0), 2.0);
          for (int i = 0; i < 7; i++) {
            if (i >= beamSamples) break;
            vec3 point = eye + ray * (from + (float(i) + .5) * stepSize);
            vec3 offset = point - source.xyz;
            float along = dot(offset, aim.xyz);
            float radius = length(offset);
            float cone = smoothstep(aim.w, mix(aim.w, 1.0, .61), along / max(radius, .01));
            float fade = smoothstep(.24, 1.5, along) * (1.0 - smoothstep(lamp.w * .32, lamp.w, along));
            float dust = .79 + .21 * sin(point.x * 2.5 + point.z * 1.8 + point.y * 3.3)
              * sin(point.z * .94 - point.y * 4.0);
            light += cone * fade * dust;
          }
          return lamp.rgb * (source.w * light * stepSize * phase);
        }

        float edgeLuma(vec3 color) {
          return sqrt(clamp(dot(color, vec3(.2126, .7152, .0722)), 0.0, 1.0));
        }

        vec4 antialiasRover(vec2 uv, vec4 centerColor) {
          vec2 pixel = frameTexel;
          float nw = edgeLuma(texture2D(frameColor, uv + pixel * vec2(-1, 1)).rgb);
          float ne = edgeLuma(texture2D(frameColor, uv + pixel * vec2(1, 1)).rgb);
          float sw = edgeLuma(texture2D(frameColor, uv + pixel * vec2(-1, -1)).rgb);
          float se = edgeLuma(texture2D(frameColor, uv + pixel * vec2(1, -1)).rgb);
          float mid = edgeLuma(centerColor.rgb);
          float low = min(mid, min(min(nw, ne), min(sw, se)));
          float high = max(mid, max(max(nw, ne), max(sw, se)));
          if (high - low < max(.035, high * .10)) return centerColor;

          vec2 edge = vec2((sw + se) - (nw + ne), (nw + sw) - (ne + se));
          float damping = max(.008, (nw + ne + sw + se) * .035);
          edge = clamp(edge / (min(abs(edge.x), abs(edge.y)) + damping), -4.0, 4.0) * pixel;
          vec4 nearEdge = .5 * (texture2D(frameColor, uv - edge * .167)
            + texture2D(frameColor, uv + edge * .167));
          vec4 alongEdge = .5 * nearEdge + .25 * (texture2D(frameColor, uv - edge * .5)
            + texture2D(frameColor, uv + edge * .5));
          float filtered = edgeLuma(alongEdge.rgb);
          if (filtered < low || filtered > high) return nearEdge;
          return alongEdge;
        }

        vec3 gradeColor(vec3 color) {
          color = clamp(color, 0.0, 1.0);
          float luma = dot(color, vec3(.2126, .7152, .0722));
          float highlights = smoothstep(.15, .76, luma);
          vec3 cool = mix(vec3(.965, 1.0, 1.055), vec3(.985, 1.01, 1.06), polar);
          vec3 warm = mix(vec3(1.035, 1.010, .966), vec3(1.012, 1.016, 1.028), polar);
          vec3 tint = mix(mix(cool, warm, highlights), vec3(1.036, 1.014, .988), eclipse);
          float saturation = mix(mix(.95, .88, polar), .97, eclipse);
          vec3 graded = mix(vec3(luma), color, saturation) * tint;
          return max(graded + .16 * (graded - .48) * graded * (1.0 - graded), 0.0);
        }

        void main() {
          vec4 base = texture2D(frameColor, screenUv);
          if (roverAntialias && outsideArea(screenUv, sharpArea) < .40) {
            base = antialiasRover(screenUv, base);
          }
          float depth = texture2D(frameDepth, screenUv).r;
          bool skyPixel = depth >= 1.0;
          float amount = shutter * blurMask(screenUv) * smoothstep(.0015, .0070, 1.0 - depth);
          vec4 world;
          if (scatteringActive || (!skyPixel && amount > .001)) {
            world = inverseCamera * vec4(screenUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
          }
          if (!skyPixel && amount > .001) {
            vec4 previous = previousCamera * world;
            if (previous.w > .00001) {
              vec2 velocity = (screenUv - (previous.xy / previous.w * .5 + .5)) * amount;
              velocity = clamp(velocity, vec2(-.012), vec2(.012));
              vec4 filtered = base;
              float weight = 1.0;
              for (int tap = -2; tap <= 2; tap++) {
                if (tap == 0) continue;
                vec2 uv = clamp(screenUv + velocity * float(tap) * .5, 0.0, 1.0);
                float sampleDepth = texture2D(frameDepth, uv).r;
                float threshold = (1.0 - depth) * .105 + .000018;
                float visible = (1.0 - smoothstep(threshold * .55, threshold, abs(depth - sampleDepth)))
                  * blurMask(uv);
                filtered += texture2D(frameColor, uv) * visible;
                weight += visible;
              }
              base = filtered / weight;
            }
          }

          if (scatteringActive) {
            vec3 offset = world.xyz / world.w - viewOrigin;
            float hitDistance = length(offset);
            vec3 ray = offset / max(hitDistance, .01);
            for (int beam = 0; beam < 3; beam++) {
              base.rgb += scatterBeam(viewOrigin, ray, hitDistance, scatterSources[beam], scatterAims[beam], scatterLamps[beam]);
            }
          }
          gl_FragColor = base;
          // The panorama is authored for display and sits at the far depth plane.
          if (!skyPixel) {
            #include <tonemapping_fragment>
          }
          gl_FragColor.rgb = gradeColor(gl_FragColor.rgb);
          #include <colorspace_fragment>
        }`
    });
    const screen = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    screen.add(quad);
    return { target, uniforms, screen, sampleCounts, camera: new THREE.Camera(), historyReady: false,
      currentCamera: new THREE.Matrix4(), projected: new THREE.Vector3(), focus: new THREE.Vector3() };
  }

  const frameEffects = createFrameEffects();

  const roverFocusExtent = new THREE.Vector3(3.4, 2.25, 2.05);
  const pickupFocusExtent = new THREE.Vector3(1.3, 1.35, 1.3);

  /**
   * Project the object's bounds to a region that stays sharp during motion blur.
   * @param {THREE.Vector4} bounds - Screen rectangle to update.
   * @param {THREE.Vector3} center - The center of the object's bounds in world space.
   * @param {THREE.Vector3} extent - Half-width, half-height and half-depth in meters.
   */
  function projectSharpArea(bounds, center, extent) {
    bounds.set(1, 1, 0, 0);
    const point = frameEffects.projected;
    if (point.copy(center).applyMatrix4(camera.matrixWorldInverse).z >= 0) return;

    for (const x of [-extent.x, extent.x]) {
      for (const y of [-extent.y, extent.y]) {
        for (const z of [-extent.z, extent.z]) {
          point.set(center.x + x, center.y + y, center.z + z).project(camera);
          const u = point.x * .5 + .5;
          const v = point.y * .5 + .5;
          bounds.set(Math.min(bounds.x, u), Math.min(bounds.y, v), Math.max(bounds.z, u), Math.max(bounds.w, v));
        }
      }
    }
  }

  /**
   * Finish the scene without affecting the DOM interface or accumulating old frames.
   * @param {number} dt - Elapsed render time in seconds.
   * @param {number} darkness - Polar shadow strength.
   * @param {number} eclipse - Earth shadow strength.
   */
  function drawWithFrameEffects(dt, darkness, eclipse) {
    renderer.toneMappingExposure = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(1.20, 1.29, eclipse), 1.30, darkness);
    if (!frameEffects) {
      renderer.render(scene, camera);
      return;
    }

    const { target, uniforms, currentCamera, focus } = frameEffects;
    camera.updateMatrixWorld();
    currentCamera.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const speedFade = THREE.MathUtils.smoothstep(Math.abs(state.speed), 3.2, 11.5);
    const canBlur = motionBlurEnabled && !motionPreference.matches && !state.result
      && frameEffects.historyReady && dt > 0 && dt < .08;
    uniforms.shutter.value = canBlur ? speedFade * Math.min(1.3, .017 / dt) : 0;
    if (uniforms.shutter.value > 0 || uniforms.scatteringActive.value) {
      uniforms.inverseCamera.value.copy(currentCamera).invert();
      uniforms.viewOrigin.value.copy(camera.position);
    }
    if (uniforms.shutter.value > 0 || uniforms.roverAntialias.value) {
      focus.set(rover.position.x, ride.y + .65, rover.position.z);
      projectSharpArea(uniforms.sharpArea.value, focus, roverFocusExtent);
    }
    if (uniforms.shutter.value > 0) {
      const nextPack = beacons[0].stand.position;
      uniforms.pickupArea.value.set(2, 2, -1, -1);
      if (Math.abs(nextPack.x - rover.position.x) < 55) {
        focus.copy(nextPack).y += 1.1;
        projectSharpArea(uniforms.pickupArea.value, focus, pickupFocusExtent);
      }
    }
    uniforms.polar.value = darkness;
    uniforms.eclipse.value = eclipse;
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(frameEffects.screen, frameEffects.camera);
    uniforms.previousCamera.value.copy(currentCamera);
    frameEffects.historyReady = true;
  }

  const daySunColor = new THREE.Color(0xfff3e1);
  const dayFillColor = new THREE.Color(0xdbe7ff);
  const daySkyColor = new THREE.Color(0xcbdcff);
  const dayGroundColor = new THREE.Color(0x888a96);
  const copperSunColor = new THREE.Color(0xff7b38);
  const copperFillColor = new THREE.Color(0xdc6842);
  const copperSkyColor = new THREE.Color(0xe97a4b);
  const copperGroundColor = new THREE.Color(0x904238);
  const sky = new THREE.HemisphereLight(daySkyColor, dayGroundColor, 1.03);
  const sun = new THREE.DirectionalLight(daySunColor, 3.32);
  const fill = new THREE.DirectionalLight(dayFillColor, 0.66);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.autoUpdate = false;
  Object.assign(sun.shadow.camera, {
    left: -13, right: 13, bottom: -13, top: 13, near: 0.5, far: 76
  });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.00022;
  sun.shadow.normalBias = 0.025;
  const headbeam = new THREE.SpotLight(0xe9f2ff, 0, 38, 0.53, 0.74, 1.48);
  const roverSideLights = [-2.90, 2.90].map((z) => ({
    light: new THREE.PointLight(0xe7edfa, 0, 6.2, 2),
    offset: new THREE.Vector3(-0.35, 1.35, z)
  }));
  const stationLight = new THREE.PointLight(0xffe9c0, 54, 15, 1.7);
  const beamOrigin = new THREE.Vector3();
  const dayFog = clearFog.color;
  const nightFog = new THREE.Color(0x111c36);
  const eclipseFog = new THREE.Color(0x73433a);
  scene.add(sky, sun, sun.target, fill, fill.target, headbeam, headbeam.target, stationLight);
  for (const { light } of roverSideLights) scene.add(light);
  const saucerSearchlights = Array.from({ length: 2 }, () => {
    const lamp = new THREE.SpotLight(0x92f3e8, 0, 27, 0.58, 0.74, 1.46);
    scene.add(lamp, lamp.target);
    return lamp;
  });
  const nearbySaucers = [];

  let seed = 83916;
  /**
   * Advance the deterministic scenery random sequence.
   * @returns {number} A value in the interval [0, 1).
   */
  function nextSceneryRandom() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  /**
   * Map distance to the gradual terrain difficulty curve.
   * @param {number} x - Route distance in meters.
   * @returns {number} Difficulty from 0 toward 1.
   */
  function getDifficultyAt(x) {
    const range = Math.max(0, x - 160);
    return range / (range + 1080);
  }

  /**
   * @typedef {object} RouteCrater
   * @property {number} x - Center of the bowl along the route.
   * @property {number} z - Center across the trail.
   * @property {number} entry - Radius toward the approach.
   * @property {number} exit - Radius toward the far side.
   * @property {number} width - Lateral radius.
   * @property {number} skew - Lateral shift per meter along the route.
   * @property {number} depth - Maximum depth in meters.
   * @property {number} rim - Rim height in meters.
   */

  const craterSectorLength = 168;
  let craterSector = -1;
  /** @type {RouteCrater|null} */
  let routeCrater = null;

  /**
   * Shape a traverse crater from world coordinates. Some sectors have no crater.
   * @param {number} x - Route distance in meters.
   * @returns {RouteCrater|null} Crater in the current sector.
   */
  function getRouteCrater(x) {
    if (x < 0) return null;
    const sector = Math.floor(x / craterSectorLength);
    if (sector === craterSector) return routeCrater;
    craterSector = sector;
    const difficulty = getDifficultyAt((sector + 0.5) * craterSectorLength);
    if (sector === 0) {
      routeCrater = { x: 100, z: -1.7, entry: 15.5, exit: 14.5, width: 15.5, skew: 0.11, depth: 2.75, rim: 0.73 };
    } else if (terrainCell(sector, 281) < 0.25 - 0.16 * difficulty) {
      routeCrater = null;
    } else {
      const center = sector * craterSectorLength + 54 + 60 * terrainCell(sector, 316);
      const entry = 11.5 + 16 * terrainCell(sector, 651) + 5 * difficulty;
      const exit = entry * (0.83 + 0.28 * terrainCell(sector, 438));
      const shorterRadius = Math.min(entry, exit);
      routeCrater = {
        x: center,
        z: 11 * (terrainCell(sector, 512) - 0.5),
        entry, exit,
        width: 11 + 13 * terrainCell(sector, 129),
        skew: 0.40 * (terrainCell(sector, 813) - 0.5),
        depth: shorterRadius * (0.115 + 0.045 * terrainCell(sector, 209) + 0.073 * difficulty),
        rim: shorterRadius * (0.025 + 0.028 * terrainCell(sector, 734) + 0.009 * difficulty)
      };
    }
    return routeCrater;
  }

  /**
   * Measure an offset from the crater center in elliptical radii.
   * @param {RouteCrater} crater - Crater being sampled.
   * @param {number} x - Route distance in meters.
   * @param {number} z - Lateral offset in meters.
   * @returns {number} Normalized distance from the center.
   */
  function getCraterRadiusAt(crater, x, z) {
    const offset = x - crater.x;
    const forward = offset / (offset < 0 ? crater.entry : crater.exit);
    if (Math.abs(forward) >= 1.18) return 1.18;
    const lateral = (z - crater.z - offset * crater.skew) / crater.width;
    return Math.sqrt(forward * forward + lateral * lateral);
  }

  /**
   * Measure loose regolith that collects inside the crater wall.
   * @param {number} x - Route distance in meters.
   * @param {number} [z=0] - Lateral offset from the trail center.
   * @returns {number} Loose-dust intensity from 0 to 1.
   */
  function getLooseDustAt(x, z = 0) {
    const crater = getRouteCrater(x);
    if (!crater) return 0;
    const strength = 0.66 + 0.34 * getDifficultyAt(x);
    return strength * (1 - THREE.MathUtils.smoothstep(getCraterRadiusAt(crater, x, z), 0.23, 0.85));
  }

  /**
   * Sample a continuous, seeded relief band without a recurring wave.
   * @param {number} x - Route distance divided by the relief scale.
   * @param {number} channel - Distinguishes independent relief bands.
   * @returns {number} Signed relief before scaling.
   */
  function getReliefBand(x, channel) {
    const cell = Math.floor(x);
    const t = x - cell;
    const u = t * t * t * (t * (t * 6 - 15) + 10);
    const before = (2 * terrainCell(cell, channel) - 1) * t;
    const after = (2 * terrainCell(cell + 1, channel) - 1) * (t - 1);
    return THREE.MathUtils.lerp(before, after, u);
  }

  /**
   * Combine broad ridges, small hills, and fine relief under the craters.
   * @param {number} x - Route distance in meters.
   * @returns {number} Base height in meters.
   */
  function getTrailBaseHeight(x) {
    const range = getDifficultyAt(x);
    const startingHill = 0.29 * x * Math.exp(-Math.pow(x / 18, 2));
    const relief = (10.2 + 4.8 * range) * getReliefBand((x + 48) / 107, 91)
      + (4.2 + 3.3 * range) * getReliefBand((x - 13) / 33, 134)
      + (0.8 + 0.98 * range) * getReliefBand((x + 7) / 12.8, 415)
      + 0.17 * getReliefBand(x / 4.7, 871);
    return startingHill + relief * THREE.MathUtils.smoothstep(Math.abs(x), 11, 48);
  }

  /**
   * Sample the raised rim and depression of an impact crater.
   * @param {number} radius - Position expressed in crater radii.
   * @param {number} depth - Depth below the surrounding terrain in meters.
   * @param {number} rim - Height above the surrounding terrain in meters.
   * @returns {number} Vertical displacement in meters.
   */
  function shapeCrater(radius, depth, rim) {
    if (radius >= 1.18) return 0;
    const bowl = 1 - THREE.MathUtils.smoothstep(radius, 0.20, 0.92);
    const lip = THREE.MathUtils.smoothstep(radius, 0.59, 0.95)
      * (1 - THREE.MathUtils.smoothstep(radius, 0.95, 1.18));
    return rim * lip - depth * bowl;
  }

  /**
   * Sample the trail under the rover, including any crater it crosses.
   * @param {number} x - Route distance in meters.
   * @returns {number} Height in meters.
   */
  function getTrailHeight(x) {
    const crater = getRouteCrater(x);
    const impact = crater ? shapeCrater(getCraterRadiusAt(crater, x, 0), crater.depth, crater.rim) : 0;
    return getTrailBaseHeight(x) + impact;
  }

  /**
   * Estimate the trail slope across the wheel contact area.
   * @param {number} x - Route distance in meters.
   * @returns {number} Rise per meter of forward travel.
   */
  function getTrailGrade(x) {
    return (getTrailHeight(x + 0.45) - getTrailHeight(x - 0.45)) / 0.9;
  }

  /**
   * Find the trail center as it bends across the landscape.
   * @param {number} x - Route distance in meters.
   * @returns {number} World Z position in meters.
   */
  function getTrailCenter(x) {
    return 4.4 * getReliefBand((x + 17) / 32, 293) + 5.2 * getReliefBand(x / 83, 753);
  }

  /**
   * Hash a terrain cell for stable terrain relief across streamed chunks.
   * @param {number} x - Grid column.
   * @param {number} z - Grid row.
   * @returns {number} Deterministic value from 0 to 1.
   */
  function terrainCell(x, z) {
    let h = Math.imul(x + 37, 0x45d9f3b) ^ Math.imul(z + 19, 0x119de1f3);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
  }

  /** Sample a smooth layer of terrain noise in world coordinates. */
  function terrainNoise(x, z) {
    const ix = Math.floor(x), iz = Math.floor(z);
    const dx = x - ix, dz = z - iz;
    const u = dx * dx * (3 - 2 * dx), v = dz * dz * (3 - 2 * dz);
    const low = THREE.MathUtils.lerp(terrainCell(ix, iz), terrainCell(ix + 1, iz), u);
    const high = THREE.MathUtils.lerp(terrainCell(ix, iz + 1), terrainCell(ix + 1, iz + 1), u);
    return 2 * THREE.MathUtils.lerp(low, high, v) - 1;
  }

  /**
   * Scatter different-sized impact basins around the route.
   * @param {number} x - World X position in meters.
   * @param {number} z - World Z position in meters.
   * @returns {number} Height offset in meters.
   */
  function craterRelief(x, z) {
    const cell = 52;
    const ix = Math.floor(x / cell), iz = Math.floor(z / cell);
    if (terrainCell(ix + 30, iz + 59) < 0.33) return 0;
    const cx = ix * cell + 18 + 16 * terrainCell(ix, iz);
    const cz = iz * cell + 18 + 16 * terrainCell(ix + 78, iz + 41);
    const radius = 4.9 + 10.2 * terrainCell(ix - 17, iz + 55);
    const side = 0.72 + 0.28 * terrainCell(ix + 73, iz - 15);
    const r = Math.hypot(x - cx, (z - cz) / side) / radius;
    return shapeCrater(r, 0.155 * radius, 0.056 * radius);
  }

  /**
   * Find the distance from a new impact center in crater radii.
   * @param {{x:number,z:number,radius:number}} crater - Recorded meteor impact.
   * @param {number} x - World X position in meters.
   * @param {number} z - World Z position in meters.
   * @returns {number} Normalized radius from the impact center.
   */
  function getMeteorCraterRadius(crater, x, z) {
    const dx = (x - crater.x) / crater.radius;
    const dz = (z - crater.z) / (crater.radius * 0.72);
    const radius = Math.hypot(dx, dz);
    const outline = meteorAsset?.profile.outline;
    if (!outline || radius > 1.31) return radius;
    const sector = (Math.atan2(dz, dx) / (2 * Math.PI) + 1) * outline.length;
    const index = Math.floor(sector);
    const edge = THREE.MathUtils.lerp(outline[index % outline.length],
      outline[(index + 1) % outline.length], sector - index);
    return radius / edge;
  }

  /**
   * Apply the sampled Blender crater profile to the streamed ground.
   * @param {{x:number,z:number,radius:number,depth:number,rim:number}} crater - Impact dimensions.
   * @param {number} x - World X position in meters.
   * @param {number} z - World Z position in meters.
   * @returns {number} Height displacement in meters.
   */
  function getMeteorCraterRelief(crater, x, z) {
    const radius = getMeteorCraterRadius(crater, x, z);
    if (radius >= 1.18) return 0;
    const heights = meteorAsset?.profile.heights;
    if (!heights) return shapeCrater(radius, crater.depth, crater.rim);
    const step = (heights.length - 1) * radius / 1.18;
    const index = Math.floor(step);
    const height = THREE.MathUtils.lerp(heights[index], heights[index + 1], step - index);
    return height * (height < 0 ? crater.depth : crater.rim);
  }

  /**
   * Sample the trail, tire ruts, and camera-side bank.
   * @param {number} x - Route distance in meters.
   * @param {number} z - Lateral offset from the trail center in meters.
   * @returns {number} Ground height in meters.
   */
  function getGroundHeight(x, z) {
    const offRoad = THREE.MathUtils.smoothstep(Math.abs(z), 2.9, 16);
    const rut = Math.exp(-Math.pow((Math.abs(z) - 1.16) / 0.21, 2));
    const roadY = getTrailBaseHeight(x);
    const crater = getRouteCrater(x);
    const radius = crater ? getCraterRadiusAt(crater, x, z) : 1.18;
    const impact = crater ? shapeCrater(radius, crater.depth, crater.rim) : 0;
    // Stagger the wheel paths so opposite corners meet bumps at different times.
    const trackBlend = THREE.MathUtils.smoothstep(Math.abs(z), 0.3, 0.95) * (1 - offRoad);
    const stagger = z < 0 ? 0 : 1.17;
    const articulation = trackBlend * THREE.MathUtils.smoothstep(x, 22, 44)
      * (0.39 * getReliefBand(x / 5.8 + stagger, 622) + 0.17 * getReliefBand(x / 2.75 + stagger, 897));
    if (offRoad === 0) return roadY + impact + articulation - 0.050 * rut;
    const worldZ = z + getTrailCenter(x);
    const warp = 6.5 * terrainNoise(x / 35, worldZ / 33);
    const ridge = 8.4 * terrainNoise((x + 523 + warp) / 45, (worldZ - 183) / 49);
    const crest = 1 - Math.abs(terrainNoise((x + 60 + warp) / 24 - worldZ / 65, worldZ / 31));
    const brokenGround = 4.6 * (crest * crest - 0.50)
      + 3.7 * terrainNoise(x / 18, worldZ / 22)
      + 1.60 * terrainNoise((x + 44) / 7.8, (worldZ + 31) / 9.2)
      + 0.46 * terrainNoise(x / 2.8, worldZ / 3.8);
    const highlands = 5.5 * THREE.MathUtils.smoothstep(Math.abs(z), 8, 68);
    const outlyingRelief = ridge + brokenGround + craterRelief(x, worldZ) + highlands - 1.4;
    const clearBowl = 0.36 + 0.64 * THREE.MathUtils.smoothstep(radius, 0.60, 1.22);
    const naturalGround = roadY + offRoad * outlyingRelief * clearBowl;
    const foreground = THREE.MathUtils.smoothstep(z, 2.9, 6.4);
    const bankCut = 1.75 * clearBowl;
    const lowBank = roadY - bankCut + 1.30 * terrainNoise(x / 12, worldZ / 7.3)
      + 0.42 * terrainNoise(x / 3.4, worldZ / 3.0);
    const sideBank = THREE.MathUtils.lerp(naturalGround, Math.min(naturalGround, lowBank), foreground);
    const meteorCrater = meteorCraters.get(Math.floor(x / meteorRegionLength));
    const meteorRelief = meteorCrater ? getMeteorCraterRelief(meteorCrater, x, worldZ) : 0;
    return sideBank + impact + meteorRelief + articulation - 0.050 * rut;
  }

  /**
   * Create a rough standard material with optional overrides.
   * @param {THREE.ColorRepresentation} color - Surface color.
   * @param {THREE.MeshStandardMaterialParameters} [extra] - Optional material settings.
   * @returns {THREE.MeshStandardMaterial} The material.
   */
  const createSurfaceMaterial = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.81, ...extra });
  /**
   * Create a mesh and attach it at local coordinates.
   * @param {THREE.BufferGeometry} geometry - The mesh geometry.
   * @param {THREE.Material} surface - The mesh material.
   * @param {THREE.Object3D} parent - The parent object.
   * @param {number} [x=0] - Local X coordinate.
   * @param {number} [y=0] - Local Y coordinate.
   * @param {number} [z=0] - Local Z coordinate.
   * @returns {THREE.Mesh} The attached mesh.
   */
  const addMesh = (geometry, surface, parent, x = 0, y = 0, z = 0) => {
    const object = new THREE.Mesh(geometry, surface);
    object.position.set(x, y, z);
    parent.add(object);
    return object;
  };
  /**
   * Attach a rectangular mesh for a vehicle or scenery detail.
   * @param {THREE.Object3D} parent - The parent object.
   * @param {THREE.Material} surface - Surface material.
   * @param {number} x - Local X coordinate.
   * @param {number} y - Local Y coordinate.
   * @param {number} z - Local Z coordinate.
   * @param {number} w - Width.
   * @param {number} h - Height.
   * @param {number} d - Depth.
   * @returns {THREE.Mesh} The attached box.
   */
  const addBox = (parent, surface, x, y, z, w, h, d) =>
    addMesh(new THREE.BoxGeometry(w, h, d), surface, parent, x, y, z);

  // Terrain materials and streamed scenery.
  const surfaceAssets = window.MOONLINE_LUNAR_SURFACE;
  const textureLoader = new THREE.TextureLoader();
  // Match the visible disc in the baked equatorial panorama.
  const earthLongitude = THREE.MathUtils.degToRad(-84.43);
  const earthLatitude = THREE.MathUtils.degToRad(-0.42);
  const earthBearing = new THREE.Vector3(Math.cos(earthLongitude) * Math.cos(earthLatitude),
    Math.sin(earthLatitude), Math.sin(earthLongitude) * Math.cos(earthLatitude));
  const skyReflectionMaterials = new Set();
  const reflectionTint = { value: new THREE.Color(0xffffff) };
  const clearReflectionTint = new THREE.Color(0xffffff);
  const polarReflectionTint = new THREE.Color(0x83a6e9);
  const eclipseReflectionTint = new THREE.Color(0xff9a60);
  let skyProbe = null;

  /** Bake indirect light from the panorama and the same sources used by the scene. */
  function buildSkyProbe(panorama) {
    if (!frameEffects) return;
    const input = new THREE.WebGLRenderTarget(512, 256, { type: THREE.HalfFloatType, depthBuffer: false });
    input.texture.mapping = THREE.EquirectangularReflectionMapping;
    const sampleMaterial = new THREE.ShaderMaterial({
      uniforms: { panorama: { value: panorama }, earth: { value: earthBearing } },
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      vertexShader: `
        varying vec2 probeUv;
        void main() {
          probeUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D panorama;
        uniform vec3 earth;
        varying vec2 probeUv;
        void main() {
          vec2 angles = (probeUv - .5) * vec2(6.2831853, 3.1415927);
          vec3 direction = vec3(cos(angles.x) * cos(angles.y), sin(angles.y), sin(angles.x) * cos(angles.y));
          vec2 skyUv = vec2(probeUv.x, probeUv.y * 2.0 - .5);
          float coverage = smoothstep(0.0, .035, skyUv.y) * (1.0 - smoothstep(.965, 1.0, skyUv.y));
          vec3 sky = texture2D(panorama, skyUv).rgb * coverage;
          float earthDisc = smoothstep(.994, .997, dot(direction, earth));
          float sunGlint = exp(120.0 * (dot(direction, normalize(vec3(19.0, 10.5, -13.0))) - 1.0));
          float ground = 1.0 - smoothstep(-.52, -.035, direction.y);
          vec3 radiance = sky * (0.85 + 2.8 * earthDisc)
            + sunGlint * vec3(5.7, 4.9, 3.9) + ground * vec3(.074, .069, .064);
          gl_FragColor = vec4(radiance, 1.0);
        }`
    });
    const probeScene = new THREE.Scene();
    const sampleQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), sampleMaterial);
    sampleQuad.frustumCulled = false;
    probeScene.add(sampleQuad);
    const generator = new THREE.PMREMGenerator(renderer);
    const restoreTarget = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(input);
      renderer.render(probeScene, new THREE.Camera());
      renderer.setRenderTarget(restoreTarget);
      skyProbe?.dispose();
      skyProbe = generator.fromEquirectangular(input.texture);
      for (const material of skyReflectionMaterials) {
        material.envMap = skyProbe.texture;
        material.needsUpdate = true;
      }
    } finally {
      renderer.setRenderTarget(restoreTarget);
      generator.dispose();
      input.dispose();
      sampleQuad.geometry.dispose();
      sampleMaterial.dispose();
    }
  }

  /** Give glass and exposed metal roughness-filtered reflections with the current light tint. */
  function addSkyReflections(material, intensity) {
    if (!frameEffects || !material?.isMeshStandardMaterial || skyReflectionMaterials.has(material)) return;
    skyReflectionMaterials.add(material);
    material.envMap = skyProbe?.texture ?? null;
    material.envMapIntensity = intensity;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.moonReflectionTint = reflectionTint;
      shader.fragmentShader = 'uniform vec3 moonReflectionTint;\n' + shader.fragmentShader.replace(
        '#include <envmap_physical_pars_fragment>',
        THREE.ShaderChunk.envmap_physical_pars_fragment.replaceAll(
          'envMapColor.rgb * envMapIntensity', 'envMapColor.rgb * moonReflectionTint * envMapIntensity'));
    };
    material.needsUpdate = true;
  }

  const skyMaterial = new THREE.ShaderMaterial({
    uniforms: {
      panorama: { value: null },
      brightness: { value: 1 },
      earthBearing: { value: earthBearing },
      eclipse: { value: 0 },
      eclipseVisibility: { value: 0 },
      sunOffset: { value: 0 }
    },
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    vertexShader: `
      varying vec3 skyDirection;
      void main() {
        skyDirection = position;
        gl_Position = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
        gl_Position.z = gl_Position.w;
      }`,
    fragmentShader: `
      uniform sampler2D panorama;
      uniform float brightness;
      uniform vec3 earthBearing;
      uniform float eclipse;
      uniform float eclipseVisibility;
      uniform float sunOffset;
      varying vec3 skyDirection;
      #include <common>

      vec3 drawEclipse(vec3 skyColor, vec3 direction, float facing) {
        vec3 east = normalize(cross(earthBearing, vec3(0.0, 1.0, 0.0)));
        vec3 north = cross(east, earthBearing);
        vec2 p = vec2(dot(direction, east), dot(direction, north)) / facing;
        float radius = length(p);
        const float earthRadius = 0.0960;
        float edge = max(fwidth(radius), 0.00035);
        float earth = 1.0 - smoothstep(earthRadius - edge, earthRadius + edge, radius);
        float earthlight = 1.0 - 0.998 * pow(eclipse, 0.45);
        vec3 color = mix(skyColor, skyColor * earthlight + vec3(.0017, .0009, .0008) * eclipse, earth);

        // The opaque Earth masks the solar disk and corona as they pass behind it.
        float solarRadius = length(p - vec2(sunOffset, .011));
        float solarDisk = 1.0 - smoothstep(.0115, .0130, solarRadius);
        float corona = .39 * exp(-solarRadius * 53.0) + .075 * exp(-solarRadius * 17.0);
        color += (1.0 - earth) * eclipseVisibility * (1.0 - .82 * eclipse)
          * vec3(1.0, .60, .27) * (solarDisk * 3.0 + corona);

        // The atmospheric layer is brightest near the limb facing the Sun.
        float angle = atan(p.y, p.x + .00001);
        float transmission = .85 + .17 * sin(9.0 * angle + .8)
          + .10 * sin(19.0 * angle + 1.3) + .035 * sin(71.0 * angle);
        float nearSun = exp(-abs(p.x - sunOffset) * 8.5);
        float outside = smoothstep(-edge, edge, radius - earthRadius);
        float limb = outside * exp(-abs(radius - earthRadius - .0008) * 630.0);
        float aureole = outside * exp(-max(0.0, radius - earthRadius) * 125.0);
        float rim = pow(eclipse, 1.55) * transmission * (.47 + .53 * nearSun);
        color += rim * (vec3(1.40, .40, .085) * limb + vec3(.31, .039, .008) * aureole);
        return color;
      }

      void main() {
        vec3 direction = normalize(skyDirection);
        vec2 uv = equirectUv(direction);
        // The Blender render covers latitude -45° to +45°.
        uv.y = uv.y * 2.0 - 0.5;
        float coverage = smoothstep(0.0, 0.035, uv.y) * (1.0 - smoothstep(0.965, 1.0, uv.y));
        vec3 color = mix(vec3(0.0013, 0.0018, 0.0042), texture2D(panorama, uv).rgb, coverage);
        float facing = dot(direction, earthBearing);
        if (eclipseVisibility > 0.0 && facing > .965) {
          color = mix(color, drawEclipse(color, direction, facing), smoothstep(.965, .982, facing));
        }
        gl_FragColor = vec4(color * brightness, 1.0);
        #include <colorspace_fragment>
      }`
  });
  const skyDome = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), skyMaterial);
  skyDome.name = 'Blender sky panorama';
  skyDome.frustumCulled = false;
  skyDome.visible = false;
  skyDome.renderOrder = -1;
  scene.add(skyDome);
  if (gameAssets.skyPanorama) {
    textureLoader.load(gameAssets.skyPanorama, (panorama) => {
      panorama.colorSpace = THREE.SRGBColorSpace;
      panorama.wrapS = THREE.RepeatWrapping;
      skyMaterial.uniforms.panorama.value = panorama;
      skyDome.visible = true;
      buildSkyProbe(panorama);
    });
  }
  const soilTexture = textureLoader.load(surfaceAssets?.albedo || gameAssets.regolith);
  soilTexture.colorSpace = THREE.SRGBColorSpace;
  soilTexture.wrapS = soilTexture.wrapT = THREE.RepeatWrapping;
  soilTexture.anisotropy = Math.min(6, renderer.capabilities.getMaxAnisotropy());

  const soilNormal = surfaceAssets ? textureLoader.load(surfaceAssets.normal) : null;
  if (soilNormal) {
    soilNormal.wrapS = soilNormal.wrapT = THREE.RepeatWrapping;
    soilNormal.anisotropy = soilTexture.anisotropy;
  }
  const terrainMaterial = createSurfaceMaterial(0xffffff, {
    vertexColors: true,
    map: soilTexture,
    normalMap: soilNormal,
    normalScale: new THREE.Vector2(1.30, 1.30),
    bumpMap: soilNormal ? null : soilTexture,
    bumpScale: 0.19,
    roughness: 0.985
  });
  // Layer the Blender maps at three scales in world space to break up tiled patterns.
  terrainMaterial.onBeforeCompile = (shader) => {
    shader.vertexShader = `attribute float trailOffset;
      varying float regolithTrailOffset;
    ` + shader.vertexShader.replace('#include <uv_vertex>', `#include <uv_vertex>
      regolithTrailOffset = trailOffset;
    `);
    const soilMap = THREE.ShaderChunk.map_fragment
      .replace('vec4 sampledDiffuseColor = texture2D( map, vMapUv );', `
        vec2 soilUv = regolithWarp(vMapUv);
        vec4 sampledDiffuseColor = texture2D(map, soilUv);
      `)
      .replace('diffuseColor *= sampledDiffuseColor;', `
        vec3 gravel = texture2D(map, regolithRotation * soilUv * 3.2 + vec2(.73, .31)).rgb;
        vec3 deposits = texture2D(map, regolithRotation * soilUv * .27 + vec2(.19, .53)).rgb;
        float beds = regolithNoise(vMapUv * .24 + vec2(12.3, 8.9));
        float gravelPatch = regolithNoise(vMapUv * .86 + vec2(7.1, 23.4));
        float depositMix = smoothstep(.18, .72, .55 * gravelPatch + .45 * deposits.r);
        float grains = regolithNoise(soilUv * 9.7);
        float grainFade = 1.0 - smoothstep(.035, .10, length(fwidth(soilUv)));
        float soilValue = (.80 + .30 * beds + .12 * gravelPatch) * (1.0 + .10 * (grains - .5) * grainFade);
        vec3 soil = mix(sampledDiffuseColor.rgb, gravel, .13 + .29 * depositMix) * (.58 + .83 * deposits);
        diffuseColor *= vec4(soil * soilValue, sampledDiffuseColor.a);
      `);
    const soilNormals = THREE.ShaderChunk.normal_fragment_maps
      .replace('vec3 mapN = texture2D( normalMap, vNormalMapUv )', 'vec3 mapN = texture2D(normalMap, soilUv)')
      .replace('mapN.xy *= normalScale;', `
        vec2 grit = texture2D(normalMap, regolithRotation * soilUv * 3.2 + vec2(.73, .31)).xy * 2.0 - 1.0;
        mapN.xy = (mapN.xy + (.27 + .30 * depositMix) * (grit * regolithRotation)) * normalScale;
      `);
    shader.fragmentShader = `varying float regolithTrailOffset;
      const mat2 regolithRotation = mat2(.80, .60, -.60, .80);

      float regolithHash(vec2 cell) {
        vec3 p = fract(cell.xyx * .1031);
        p += dot(p, p.yzx + 33.33);
        return fract((p.x + p.y) * p.z);
      }

      float regolithNoise(vec2 p) {
        vec2 cell = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(regolithHash(cell), regolithHash(cell + vec2(1, 0)), f.x),
          mix(regolithHash(cell + vec2(0, 1)), regolithHash(cell + 1.0), f.x), f.y);
      }

      vec2 regolithWarp(vec2 uv) {
        vec2 p = uv * .42;
        return uv + .40 * (vec2(regolithNoise(p), regolithNoise(p + vec2(8.2, 17.1))) - .5);
      }
    ` + shader.fragmentShader
      .replace('#include <normal_fragment_maps>', soilNormals)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        // Packed wheel tracks polish the dust slightly, while loose grit stays matte.
        float compacted = 1.0 - smoothstep(.10, .29, abs(abs(regolithTrailOffset) - 1.16));
        float mineral = deposits.r;
        roughnessFactor = clamp(roughnessFactor - .10 * compacted - .14 * mineral, .72, 1.0);
      `)
      .replace('#include <map_fragment>', soilMap + `
        float rut = 1.0 - smoothstep(.10, .28, abs(abs(regolithTrailOffset) - 1.16));
        float dustGray = dot(diffuseColor.rgb, vec3(.2126, .7152, .0722));
        diffuseColor.rgb = mix(vec3(dustGray), diffuseColor.rgb, .18) * (1.0 - .14 * rut);
      `);
  };
  const rockGeometry = new THREE.IcosahedronGeometry(1, 2);
  const rockVertices = rockGeometry.attributes.position;
  for (let i = 0; i < rockVertices.count; i++) {
    const x = rockVertices.getX(i), y = rockVertices.getY(i), z = rockVertices.getZ(i);
    const facet = 1 + 0.16 * Math.sin(x * 13.8 + y * 6.3) * Math.cos(z * 11.2 - y * 10.8);
    rockVertices.setXYZ(i, x * facet, Math.max(-0.69, y * facet + 0.12 * x), z * facet);
  }
  rockGeometry.computeVertexNormals();
  const rockVariants = [rockGeometry, rockGeometry.clone(), rockGeometry.clone()];

  /** Replace fallback geometry with the three Blender basalt profiles. */
  function loadBlenderTerrain() {
    if (!surfaceAssets?.rocks || typeof THREE.GLTFLoader !== 'function') return;
    const bytes = Uint8Array.from(atob(surfaceAssets.rocks), (char) => char.charCodeAt(0));
    new THREE.GLTFLoader().parse(bytes.buffer, '', ({ scene: rockModel }) => {
      const profiles = rockVariants.map((_, i) => rockModel.getObjectByName('Basalt_0' + (i + 1)));
      if (profiles.some((part) => !part?.isMesh)) {
        console.warn('The lunar rock library is incomplete.');
        return;
      }
      profiles.forEach((part, i) => {
        // Keep the same geometry object so existing instance batches update too.
        rockVariants[i].dispose();
        rockVariants[i].copy(part.geometry);
      });
      game.dataset.terrainModel = 'blender';
    }, (error) => console.warn('The Blender terrain rocks could not be loaded.', error));
  }

  const rockMaterial = createSurfaceMaterial(0x9b9ba0, { flatShading: true, roughness: 0.97 });
  rockMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.rockGrain = { value: soilTexture };
    shader.vertexShader = `varying vec3 rockSurface;\n` + shader.vertexShader
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        rockSurface = position;
      `);
    shader.fragmentShader = `uniform sampler2D rockGrain;
      varying vec3 rockSurface;
    ` + shader.fragmentShader.replace('#include <map_fragment>', `
      vec2 grainUv = rockSurface.xy * 1.65 + rockSurface.z * vec2(.62, .38);
      float grain = texture2D(rockGrain, grainUv).r;
      float seam = sin(rockSurface.y * 18.0 + rockSurface.x * 5.0 + rockSurface.z * 3.5 + grain * 12.0);
      float baseShade = mix(.69, 1.11, smoothstep(-.58, .20, rockSurface.y));
      diffuseColor.rgb *= baseShade * (.57 + .85 * grain - .10 * smoothstep(.83, 1.0, seam));
    `);
  };
  const sceneryObject = new THREE.Object3D();
  const terrainTint = new THREE.Color();
  const landscapeRows = [-138, -120, -104, -90, -76, -64, -54, -45, -37, -30, -24, -19,
    -15, -13.5, -12, -10.7, -9.5, -8.4, -7.5, -6, -4.8, -3.9, -3.3, -2.9, -2.5, -2.1, -1.7, -1.36, -1.1, -0.84,
    -0.4, 0, 0.4, 0.84, 1.1, 1.36, 1.7, 2.1, 2.5, 2.9, 3.3, 3.9, 4.8, 6, 7.5, 8.5, 9.5, 10.7, 12,
    13.5, 15, 19, 24, 30, 37, 45, 54, 64, 76, 90, 104, 120, 138];

  const terrainSlices = 128;
  const trackSampleStep = chunkLength / terrainSlices;
  const landingTrackMarks = new Map();
  const touchdownGrooveDepth = 0.064;
  const touchdownGrooveShade = 0.27;
  const landingTrackRows = landscapeRows.map((z) => {
    const offset = Math.abs(Math.abs(z) - wheelTrack);
    return offset < 0.46 ? Math.exp(-Math.pow(offset / 0.22, 2)) : 0;
  });
  const touchdownRows = landingTrackRows.map((weight, row) => ({ row, weight })).filter(({ weight }) => weight > 0);

  /**
   * Update a visible rut column in place, including both copies of a chunk seam.
   * @param {number} sample - Global longitudinal sample index.
   * @param {number} before - Previous touchdown strength.
   * @param {number} after - New touchdown strength.
   */
  function updateLandingTrackSample(sample, before, after) {
    const chunkIndex = Math.floor(sample / terrainSlices);
    const column = sample - chunkIndex * terrainSlices;
    const indexList = column === 0 ? [chunkIndex - 1, chunkIndex] : [chunkIndex];
    for (const index of indexList) {
      const geometry = chunks.get(index)?.terrain;
      if (!geometry) continue;
      const localColumn = index === chunkIndex ? column : terrainSlices;
      const { position, color } = geometry.attributes;
      for (const { row, weight } of touchdownRows) {
        const i = row * (terrainSlices + 1) + localColumn;
        const tint = (1 - after * weight * touchdownGrooveShade) / (1 - before * weight * touchdownGrooveShade);
        position.setY(i, position.getY(i) - (after - before) * weight * touchdownGrooveDepth);
        color.setXYZ(i, color.getX(i) * tint, color.getY(i) * tint, color.getZ(i) * tint);
      }
      position.needsUpdate = true;
      color.needsUpdate = true;
    }
  }

  /**
   * Press a short, tapered impression into both ruts near a touchdown.
   * @param {number} x - Route position of the landing axle.
   * @param {number} strength - Normalized touchdown force.
   */
  function stampLandingTracks(x, strength) {
    const direction = Math.sign(state.speed) || 1;
    const center = x + 0.50 * direction;
    const reach = 0.94 + 0.62 * strength + 0.028 * Math.abs(state.speed);
    const first = Math.ceil((center - reach) / trackSampleStep);
    const last = Math.floor((center + reach) / trackSampleStep);
    for (let sample = first; sample <= last; sample++) {
      const distance = Math.abs(sample * trackSampleStep - center);
      const fade = 1 - THREE.MathUtils.smoothstep(distance, reach * 0.24, reach);
      const before = landingTrackMarks.get(sample) || 0;
      const after = (0.32 + 0.68 * strength) * fade;
      if (after <= before) continue;
      landingTrackMarks.set(sample, after);
      updateLandingTrackSample(sample, before, after);
    }
  }

  function resetLandingTracks() {
    for (const [sample, strength] of landingTrackMarks) updateLandingTrackSample(sample, strength, 0);
    landingTrackMarks.clear();
  }
  /**
   * Build a lit terrain mesh from a grid of trail and bank samples.
   * @param {THREE.Group} group - Chunk-local parent.
   * @param {number} start - Route distance of the chunk origin.
   * @returns {THREE.BufferGeometry} Geometry to dispose when the chunk unloads.
   */
  function createTerrainChunk(group, start) {
    const slices = terrainSlices;
    const positions = [], normals = [], colors = [], uv = [], trailOffsets = [], indices = [];
    const roadColor = new THREE.Color(0xd4d3d4);
    const fieldColor = new THREE.Color(0xb8bcc5);
    const normal = new THREE.Vector3();
    for (const [row, z] of landscapeRows.entries()) {
      const edge = THREE.MathUtils.smoothstep(Math.abs(z), 2.35, 4.2);
      const rut = Math.exp(-Math.pow((Math.abs(z) - 1.16) / 0.255, 2));
      for (let col = 0; col <= slices; col++) {
        const localX = chunkLength * col / slices;
        const x = start + localX;
        const sample = Math.round(start / trackSampleStep) + col;
        const touchdown = landingTrackRows[row] * (landingTrackMarks.get(sample) || 0);
        const y = getGroundHeight(x, z) - touchdown * touchdownGrooveDepth;
        const bend = getTrailCenter(x);
        const worldZ = z + bend;
        const slopeX = getGroundHeight(x - 0.36, worldZ - getTrailCenter(x - 0.36))
          - getGroundHeight(x + 0.36, worldZ - getTrailCenter(x + 0.36));
        const slopeZ = getGroundHeight(x, z - 0.36) - getGroundHeight(x, z + 0.36);
        const exposedRock = edge * THREE.MathUtils.smoothstep(Math.hypot(slopeX, slopeZ), 0.22, 0.65);
        const sediment = 0.94 + 0.17 * terrainNoise((x + 90) / 14.7, worldZ / 12.2)
          + 0.092 * terrainNoise(x / 3.7, (worldZ + 12) / 3.3) - 0.20 * exposedRock;
        const dustPatch = getLooseDustAt(x, z);
        const strike = meteorCraters.get(Math.floor(x / meteorRegionLength));
        const freshDust = strike ? 1 - THREE.MathUtils.smoothstep(getMeteorCraterRadius(strike, x, worldZ), 0.18, 1.18) : 0;
        terrainTint.copy(roadColor).lerp(fieldColor, edge)
          .multiplyScalar((sediment - 0.105 * rut + 0.22 * dustPatch)
            * (1 - freshDust * 0.35) * (1 - touchdown * touchdownGrooveShade));
        positions.push(localX, y, z + bend);
        colors.push(terrainTint.r, terrainTint.g, terrainTint.b);
        uv.push(x / 4.1, worldZ / 4.1);
        trailOffsets.push(z);
        normal.set(slopeX, 0.72, slopeZ).normalize();
        normals.push(normal.x, normal.y, normal.z);
        if (row === landscapeRows.length - 1 || col === slices) continue;
        const a = row * (slices + 1) + col;
        const b = a + slices + 1;
        indices.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geometry.setAttribute('trailOffset', new THREE.Float32BufferAttribute(trailOffsets, 1));
    geometry.setIndex(indices);
    addMesh(geometry, terrainMaterial, group).receiveShadow = true;
    return geometry;
  }

  /**
   * Interpolate the rendered triangle to place scenery flush with the visible ground.
   * @param {number} x - Route distance in meters.
   * @param {number} z - Lateral offset from the trail.
   * @param {number} start - Route distance of the chunk origin.
   * @returns {number} Interpolated terrain height.
   */
  function getRenderedGroundHeight(x, z, start) {
    // Sample the rendered triangle so boulders sit on the visible terrain.
    const step = chunkLength / terrainSlices;
    const section = Math.floor((x - start) / step);
    const left = start + section * step;
    const right = left + step;
    const fx = (x - left) / step;
    const warpedZ = z + getTrailCenter(x) - THREE.MathUtils.lerp(getTrailCenter(left), getTrailCenter(right), fx);
    const row = landscapeRows.findIndex((lateral) => lateral >= warpedZ);
    if (row < 1) return getGroundHeight(x, z);
    const near = landscapeRows[row - 1], far = landscapeRows[row];
    const fz = (warpedZ - near) / (far - near);
    const b = getGroundHeight(left, far), c = getGroundHeight(right, near);
    return fx + fz <= 1
      ? getGroundHeight(left, near) * (1 - fx - fz) + b * fz + c * fx
      : b * (1 - fx) + c * (1 - fz) + getGroundHeight(right, far) * (fx + fz - 1);
  }

  /**
   * Place deterministic, instanced rocks around the route and clear landmark sightlines.
   * @param {THREE.Group} group - Chunk-local parent.
   * @param {number} start - Route distance of the chunk origin.
   * @param {number} index - World chunk index.
   * @returns {THREE.InstancedMesh[]} The basalt instance batches for this chunk.
   */
  function createChunkRocks(group, start, index) {
    const mission = getMissionSiteForChunk(index);
    const rockCount = 173 + Math.floor(82 * terrainCell(index, 924));
    const rocks = rockVariants.map((geometry, i) => new THREE.InstancedMesh(
      geometry, rockMaterial, Math.ceil((rockCount - i) / rockVariants.length)));
    rocks.forEach((batch) => {
      batch.receiveShadow = true;
      batch.castShadow = Math.abs(index - activeChunk) <= 1;
      group.add(batch);
    });
    let rockSeed = (Math.imul(index + 13, 0x9e3779b1) ^ 83916) >>> 0;
    function nextRockValue() {
      rockSeed = (Math.imul(rockSeed, 1664525) + 1013904223) >>> 0;
      return rockSeed / 4294967296;
    }
    for (let i = 0; i < rockCount; i++) {
      const x = nextRockValue() * chunkLength;
      const near = i > rockCount * 0.59;
      const z = (nextRockValue() < 0.51 ? -1 : 1) * (near
        ? 2.35 + nextRockValue() * 7 : 4.3 + nextRockValue() * 108);
      const size = near ? 0.035 + Math.pow(nextRockValue(), 2.4) * 0.46
        : 0.14 + Math.pow(nextRockValue(), 3.9) * 2.9;
      sceneryObject.position.set(x, getRenderedGroundHeight(x + start, z, start) + size * 0.12, z + getTrailCenter(x + start));
      sceneryObject.rotation.set(nextRockValue(), nextRockValue() * 6.3, nextRockValue());
      sceneryObject.scale.set(size, size * (0.43 + nextRockValue() * 0.54), size * (0.72 + nextRockValue() * 0.51));
      const explorerClearing = getEncounterType(index) === 0 && Math.abs(x - 26) < 5.25 && z > -7.5 && z < -1.9;
      const missionClearing = mission && Math.abs(x + start - mission.x) < 5.7 && z > -10 && z < -1.65;
      const strike = meteorCraters.get(Math.floor((x + start) / meteorRegionLength));
      const blastedGround = strike && getMeteorCraterRadius(strike, x + start, sceneryObject.position.z) < 0.72;
      if (explorerClearing || missionClearing || blastedGround) sceneryObject.scale.setScalar(0);
      sceneryObject.updateMatrix();
      const variant = rocks[i % rocks.length];
      const instance = Math.floor(i / rocks.length);
      variant.setMatrixAt(instance, sceneryObject.matrix);
      const pigment = nextRockValue();
      variant.setColorAt(instance, terrainTint.setRGB(0.48 + pigment * 0.48,
        0.50 + pigment * 0.46, 0.55 + pigment * 0.44));
    }
    return rocks;
  }

  const white = createSurfaceMaterial(0xe1e9ee);
  const dark = createSurfaceMaterial(0x252638);
  const metal = createSurfaceMaterial(0x798599, { metalness: 0.36 });
  const violet = createSurfaceMaterial(0x525bba);
  const glass = createSurfaceMaterial(0x2b416b, { roughness: 0.2, metalness: 0.3 });
  addSkyReflections(glass, 0.72);
  addSkyReflections(metal, 0.31);
  const lime = createSurfaceMaterial(0xd9ff74, { emissive: 0xa9ee3d, emissiveIntensity: 0.44 });
  const amber = createSurfaceMaterial(0xffb76e, { emissive: 0xfd872e, emissiveIntensity: 0.35 });

  // Rover chassis, tires, and suspension.
  const rover = new THREE.Group();
  const wheelContactShadows = [];
  const contactShadowGeometry = new THREE.PlaneGeometry(1.25, 0.85).rotateX(-Math.PI / 2);
  const contactShadowMaterial = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: { opacity: { value: 0 } },
    vertexShader: `
      varying vec2 contactUv;
      void main() {
        contactUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec2 contactUv;
      uniform float opacity;
      void main() {
        float falloff = 1.0 - smoothstep(.08, .49, length(contactUv - .5));
        gl_FragColor = vec4(.025, .020, .018, opacity * falloff * falloff);
      }`
  });
  const body = new THREE.Group();
  const rearBatteryMount = new THREE.Group();
  rearBatteryMount.position.set(-1.59, 1.21, 0);
  rearBatteryMount.scale.setScalar(0.55);
  body.add(rearBatteryMount);
  const roofCargo = [];
  const windshieldWipers = [];
  const windshieldSweepAxis = new THREE.Vector3(1, 0.43 / 0.517, 0).normalize();
  let wiperWait = 5.5;
  let wiperTime = -1;
  rover.add(body);
  scene.add(rover);
  const enamel = createSurfaceMaterial(0xe8d6bf, { metalness: 0.17, roughness: 0.51, roughnessMap: soilTexture });
  const copper = createSurfaceMaterial(0xe17538, { metalness: 0.20, roughness: 0.53 });
  const black = createSurfaceMaterial(0x151619);
  const brushed = createSurfaceMaterial(0x948679, { metalness: 0.53, roughness: 0.45 });
  const lamp = createSurfaceMaterial(0xdaf1fa, { emissive: 0xc4e9ff, emissiveIntensity: 2.4 });
  const addCylinder = (parent, surface, x, y, z, radius, depth, segments = 14) =>
    addMesh(new THREE.CylinderGeometry(radius, radius, depth, segments), surface, parent, x, y, z);

  /**
   * Extrude a rounded-edge box and attach it to its parent.
   */
  function addBeveledBox(parent, surface, x, y, z, width, height, depth, edge) {
    const hw = width / 2 - edge, hh = height / 2 - edge;
    const shape = new THREE.Shape().moveTo(-hw, -hh).lineTo(hw, -hh)
      .lineTo(hw, hh).lineTo(-hw, hh).closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: depth - edge * 2, bevelEnabled: true, bevelSegments: 2,
      bevelThickness: edge, bevelSize: edge, steps: 1
    }).translate(0, 0, -depth / 2 + edge);
    return addMesh(geometry, surface, parent, x, y, z);
  }

  // The simple backup remains usable if the model bundle cannot be decoded.
  const backupBody = new THREE.Group();
  body.add(backupBody);
  addBeveledBox(backupBody, enamel, 0, 0.39, 0, 4.15, 0.35, 1.62, 0.13);
  addBeveledBox(backupBody, enamel, -0.08, 0.96, 0, 1.56, 0.89, 1.40, 0.12);
  addBox(backupBody, glass, 0.12, 1.08, 0.72, 1.15, 0.32, 0.04);
  addBox(backupBody, glass, 0.12, 1.08, -0.72, 1.15, 0.32, 0.04);
  addBeveledBox(backupBody, glass, 0.765, 1.09, 0, 0.043, 0.49, 1.29, 0.016).rotation.z = 0.21;
  addBox(backupBody, copper, -0.05, 0.66, 0.74, 2.15, 0.11, 0.07);
  addBox(backupBody, copper, -0.05, 0.66, -0.74, 2.15, 0.11, 0.07);

  addBox(backupBody, brushed, -1.58, 0.89, 0, 0.94, 0.21, 0.65);
  for (const [x, y, width, height, surface] of [
    [-0.57, 1.79, 0.72, 0.33, copper],
    [0.22, 1.76, 0.50, 0.27, brushed]
  ]) {
    const bag = addBeveledBox(backupBody, surface, x, y, 0, width, height, 0.98, 0.06);
    registerRoofCargo(bag);
  }

  const haloCanvas = document.createElement('canvas');
  haloCanvas.width = haloCanvas.height = 64;
  const haloContext = haloCanvas.getContext('2d');
  const falloff = haloContext.createRadialGradient(32, 32, 2, 32, 32, 32);
  falloff.addColorStop(0, 'rgba(255, 190, 89, 0.87)');
  falloff.addColorStop(0.19, 'rgba(255, 134, 59, 0.45)');
  falloff.addColorStop(1, 'rgba(255, 85, 28, 0)');
  haloContext.fillStyle = falloff;
  haloContext.fillRect(0, 0, 64, 64);
  const haloMap = new THREE.CanvasTexture(haloCanvas);
  haloMap.colorSpace = THREE.SRGBColorSpace;
  const haloMaterial = new THREE.SpriteMaterial({ map: haloMap, blending: THREE.AdditiveBlending,
    depthWrite: false, transparent: true, opacity: 0.65 });
  for (const z of [-0.769, 0.769]) {
    const lampHalo = new THREE.Sprite(haloMaterial);
    lampHalo.position.set(-2.27, 0.627, z);
    lampHalo.scale.setScalar(0.40);
    body.add(lampHalo);
  }

  let antenna = new THREE.Group();
  antenna.position.set(-0.889, 1.845, -0.678);
  body.add(antenna);
  addBox(backupBody, black, -0.889, 1.801, -0.678, 0.16, 0.105, 0.13);
  const mastTip = new THREE.Vector3(-0.093, 0.720, -0.017);
  const mast = addCylinder(antenna, brushed, mastTip.x / 2, mastTip.y / 2, mastTip.z / 2, 0.014, mastTip.length());
  mast.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), mastTip.normalize());
  addBeveledBox(antenna, amber, -0.097, 0.780, -0.018, 0.104, 0.145, 0.107, 0.034);
  const antennaHalo = new THREE.Sprite(haloMaterial);
  antennaHalo.position.set(-0.097, 0.780, -0.018);
  antennaHalo.scale.setScalar(0.54);
  antenna.add(antennaHalo);

  const wheels = [];
  const fallbackTire = new THREE.CylinderGeometry(wheelRadius, wheelRadius, 0.59, 44).rotateX(Math.PI / 2);
  const fallbackDamper = new THREE.CylinderGeometry(0.046, 0.046, 1, 14);
  const armDirection = new THREE.Vector3();
  const armTop = new THREE.Vector3();
  const armBottom = new THREE.Vector3();
  const yAxis = new THREE.Vector3(0, 1, 0);
  for (const x of axlePositions) {
    for (const z of [-wheelTrack, wheelTrack]) {
      const wheel = new THREE.Group();
      const shock = new THREE.Group();
      rover.add(wheel, shock);
      wheel.position.set(x, 0, z);
      addMesh(fallbackTire, dark, wheel);
      addCylinder(wheel, copper, 0, 0, Math.sign(z) * 0.29, 0.33, 0.075, 32).rotation.x = Math.PI / 2;
      addMesh(fallbackDamper, brushed, shock);
      wheels.push({ wheel, shock, x, z });
    }
  }

  /**
   * Place a Blender part at its existing game mount without changing its rig.
   * @param {THREE.Group} modelPart - Origin-centered part exported from Blender.
   * @param {THREE.Group} mount - Live vehicle body, wheel or suspension mount.
   * @returns {THREE.Group} The mounted copy.
   */
  function mountBlenderPart(modelPart, mount) {
    const visual = modelPart.clone(true);
    visual.traverse((part) => {
      if (part.isMesh) {
        part.castShadow = true;
        part.receiveShadow = true;
      }
    });
    mount.add(visual);
    return visual;
  }

  /**
   * Save a roof bag's rest position and its spring response.
   * @param {THREE.Object3D} bag - Independent bag model attached to the roof.
   */
  function registerRoofCargo(bag) {
    const spring = roofCargo.length === 0 ? 110 : 142;
    roofCargo.push({ bag, restY: bag.position.y, spring, lift: 0, velocity: 0, tilt: 0 });
  }

  /**
   * Transfer chassis and pitch impulses to the roof bags.
   * @param {number} dt - Fixed simulation step in seconds.
   * @param {number} verticalChange - Chassis vertical velocity change in meters per second.
   * @param {number} pitchChange - Chassis angular velocity change in radians per second.
   * @param {boolean} airborne - Whether both axles are clear of the ground.
   * @param {boolean} wasAirborne - Whether both axles were clear on the preceding step.
   */
  function updateRoofCargo(dt, verticalChange, pitchChange, airborne, wasAirborne) {
    if (reducedMotion) return;
    const jumpStrength = airborne || wasAirborne
      ? THREE.MathUtils.smoothstep(Math.abs(state.speed), 2.5, 9.5)
      : 0;
    const liftTarget = airborne ? 0.086 * jumpStrength : 0;
    const takeoffImpulse = airborne && !wasAirborne ? 0.52 * jumpStrength : 0;
    const response = 0.54 + 0.70 * jumpStrength;
    const impulseLimit = 0.50 + 0.52 * jumpStrength;
    const tiltLimit = 0.084 + 0.072 * jumpStrength;
    for (const cargo of roofCargo) {
      const jolt = verticalChange + cargo.bag.position.x * pitchChange;
      cargo.velocity += takeoffImpulse - THREE.MathUtils.clamp(jolt * response, -impulseLimit, impulseLimit);
      cargo.velocity -= (cargo.spring * (cargo.lift - liftTarget) + 10.8 * cargo.velocity) * dt;
      const nextLift = cargo.lift + cargo.velocity * dt;
      cargo.lift = THREE.MathUtils.clamp(nextLift, -0.035, 0.17);
      if (nextLift !== cargo.lift) cargo.velocity *= -0.20;
      const pitchLag = ride.pitchSpeed * (0.15 + 0.09 * jumpStrength);
      const tilt = THREE.MathUtils.clamp(-pitchLag - cargo.velocity * 0.15, -tiltLimit, tiltLimit);
      cargo.tilt += (tilt - cargo.tilt) * Math.min(1, dt * 12);
    }
  }

  /** Decode the offline GLB and switch all vehicle visuals together. */
  function loadBlenderRover() {
    if (!window.MOONLINE_ROVER_GLB || typeof THREE.GLTFLoader !== 'function') return;
    const bytes = Uint8Array.from(atob(window.MOONLINE_ROVER_GLB), (char) => char.charCodeAt(0));
    new THREE.GLTFLoader().parse(bytes.buffer, '', ({ scene: parts }) => {
      const modelBody = parts.getObjectByName('RoverBody');
      const modelWheel = parts.getObjectByName('RoverWheel');
      const modelShock = parts.getObjectByName('RoverShock');
      const modelAntenna = parts.getObjectByName('RoverAntenna');
      if (!modelBody || !modelWheel || !modelShock || !modelAntenna) {
        console.warn('The Blender rover is missing a required rig part.');
        return;
      }
      parts.traverse((part) => {
        if (!part.isMesh) return;
        const materials = Array.isArray(part.material) ? part.material : [part.material];
        for (const material of materials) {
          if (material.roughness <= 0.31) addSkyReflections(material, 0.76);
          else if (material.metalness >= 0.20) addSkyReflections(material, 0.36);
        }
      });
      backupBody.removeFromParent();
      roofCargo.length = 0;
      mountBlenderPart(modelBody, body);
      antenna.removeFromParent();
      antenna = mountBlenderPart(modelAntenna, body);
      antenna.add(antennaHalo);
      for (const name of ['RoofExpeditionPack', 'RoofEquipmentPouch']) {
        const bag = parts.getObjectByName(name);
        if (bag) registerRoofCargo(mountBlenderPart(bag, body));
      }
      for (const [name, direction] of [['WindshieldWiperLeft', 1], ['WindshieldWiperRight', -1]]) {
        const part = parts.getObjectByName(name);
        if (part) windshieldWipers.push({ visual: mountBlenderPart(part, body), direction });
      }
      for (const { wheel, shock } of wheels) {
        wheel.clear();
        shock.clear();
        mountBlenderPart(modelWheel, wheel);
        mountBlenderPart(modelShock, shock);
      }
      game.dataset.roverModel = 'blender';
    }, (error) => console.warn('The Blender rover could not be loaded.', error));
  }

  /**
   * Bend the antenna under acceleration and let it spring back after suspension jolts.
   * @param {number} dt - Simulation step in seconds.
   * @param {number} acceleration - Signed trail acceleration in meters per second squared.
   * @param {number} verticalChange - Change in chassis vertical speed this step.
   * @param {number} pitchChange - Change in chassis pitch speed this step.
   */
  function updateAntenna(dt, acceleration, verticalChange, pitchChange) {
    if (reducedMotion) return;
    const target = THREE.MathUtils.clamp(0.028 * acceleration - 0.12 * ride.pitchSpeed, -0.20, 0.20);
    const jolt = THREE.MathUtils.clamp(0.26 * verticalChange - 0.64 * pitchChange, -1.2, 1.2);
    antennaMotion.velocity += jolt;
    antennaMotion.velocity += (105 * (target - antennaMotion.angle) - 7.5 * antennaMotion.velocity) * dt;
    const angle = antennaMotion.angle + antennaMotion.velocity * dt;
    antennaMotion.angle = THREE.MathUtils.clamp(angle, -0.34, 0.34);
    if (angle !== antennaMotion.angle) antennaMotion.velocity *= -0.18;
  }

  /** Park both windshield wipers and restart the interval between sweeps. */
  function resetWindshieldWipers() {
    wiperWait = 5.5;
    wiperTime = -1;
    for (const { visual } of windshieldWipers) visual.quaternion.identity();
  }

  /**
   * Wipe the windshield occasionally while driving and sooner in thick dust.
   * @param {number} dt - Elapsed frame time in seconds.
   */
  function updateWindshieldWipers(dt) {
    if (reducedMotion || windshieldWipers.length === 0) return;
    if (wiperTime < 0) {
      if (!hasStarted || state.result || Math.abs(state.speed) < 0.6) return;
      wiperWait -= dt * (getDustStormAt(state.distance) > 0.36 ? 2.25 : 1);
      if (wiperWait > 0) return;
      wiperTime = 0;
    }
    wiperTime += dt;
    const outward = THREE.MathUtils.smoothstep(wiperTime, 0, 0.38);
    const returning = THREE.MathUtils.smoothstep(wiperTime, 0.42, 0.87);
    const sweep = 1.17 * outward * (1 - returning);
    for (const { visual, direction } of windshieldWipers) {
      visual.quaternion.setFromAxisAngle(windshieldSweepAxis, sweep * direction);
    }
    if (wiperTime >= 0.87) {
      wiperWait = 13.5;
      wiperTime = -1;
    }
  }

  /**
   * Find the wheel center height that rests on the local slope.
   * @param {number} x - Axle position along the trail.
   * @param {number} [gradient=getTrailGrade(x)] - Grade at the axle.
   * @param {number} [z=0] - Lateral offset of the tire.
   * @returns {number} Wheel center height.
   */
  function getWheelContactHeight(x, gradient = getTrailGrade(x), z = 0) {
    return getGroundHeight(x, z) + wheelRadius * Math.hypot(1, gradient);
  }

  function getTireContact(x, center, lever, z, yawCosine, yawSine) {
    const trackX = x + lever * yawCosine + z * yawSine;
    const worldZ = center - lever * yawSine + z * yawCosine;
    const lateral = worldZ - getTrailCenter(trackX);
    const start = Math.floor(trackX / chunkLength) * chunkLength;
    const surface = getRenderedGroundHeight(trackX, lateral, start);
    const grade = getTrailGrade(trackX);
    return { trackX, worldZ, lateral, surface, grade, height: surface + wheelRadius * Math.hypot(1, grade) };
  }

  function resetSuspension() {
    const [rear, front] = axlePositions.map((axle) =>
      wheelOffsets.reduce((height, z) => height + getWheelContactHeight(axle, getTrailGrade(axle), z), 0) / wheelOffsets.length);
    const pitch = Math.atan2(front - rear, axlePositions[1] - axlePositions[0]);
    Object.assign(ride, {
      y: (rear + front) * 0.5 + restExtension, verticalSpeed: 0,
      pitch, pitchSpeed: 0, roll: 0, rollSpeed: 0, motor: 0, traction: 1
    });
    body.rotation.x = 0;
    cameraHeight = getTrailHeight(0);
    updateSuspension(0);
  }

  /**
   * Integrate the spring loads, chassis motion, and individual axle contacts.
   * @param {number} dt - Simulation step in seconds.
   */
  function updateSuspension(dt) {
    let force = 0;
    let torque = 0;
    let slopeLoad = 0;
    let dustLoad = 0;
    const x = state.distance;
    const center = getTrailCenter(x);
    const heading = Math.atan2(getTrailCenter(x + 0.6) - getTrailCenter(x - 0.6), 1.2);
    const yawCosine = Math.cos(heading), yawSine = -Math.sin(heading);
    let rollTorque = 0;
    let minimumY = -Infinity;
    const pitchSine = Math.sin(ride.pitch);
    const pitchCosine = Math.cos(ride.pitch);
    for (const [i, axle] of axlePositions.entries()) {
      const lever = axle * pitchCosine;
      const grade = getTrailGrade(x + lever);
      const axleHeight = axle * pitchSine;
      const axleSpeed = ride.verticalSpeed + lever * ride.pitchSpeed;
      const contactSpeed = state.speed - axleHeight * ride.pitchSpeed;
      let axleClosingSpeed = -Infinity;
      let axleLoad = 0;
      let gap = Infinity;
      for (const z of wheelOffsets) {
        const contact = getTireContact(x, center, lever, z, yawCosine, yawSine);
        const trackY = contact.height;
        const closingSpeed = contact.grade * contactSpeed - axleSpeed
          + z * Math.cos(ride.roll) * ride.rollSpeed;
        axleClosingSpeed = Math.max(axleClosingSpeed, closingSpeed);
        const mountHeight = axleHeight - z * Math.sin(ride.roll);
        const extension = ride.y + mountHeight - trackY;
        const compression = springReach - extension;
        gap = Math.min(gap, -compression);
        if (compression > 0) {
          const damping = closingSpeed > 0 ? 3.7 : 4.4;
          const bumpStop = Math.max(0, compression - springReach * 0.74);
          const load = THREE.MathUtils.clamp(springRate * compression + damping * closingSpeed
            + 38 * bumpStop * bumpStop, 0, 35) * 0.5;
          axleLoad += load;
          rollTorque -= z * load;
          dustLoad += load * getLooseDustAt(contact.trackX, contact.lateral);
        }
        minimumY = Math.max(minimumY, trackY - mountHeight + 0.045);
      }
      support[i].force = axleLoad;
      support[i].gap = gap;
      support[i].closingSpeed = axleClosingSpeed;
      force += axleLoad;
      torque += axleLoad * lever;
      slopeLoad -= axleLoad * grade / Math.hypot(1, grade);
    }
    ride.traction = THREE.MathUtils.clamp(force / suspensionGravity, 0, 1);
    ride.rollSpeed += (rollTorque / 1.65 - ride.rollSpeed * 1.8) * dt;
    const nextRoll = ride.roll + ride.rollSpeed * dt;
    ride.roll = THREE.MathUtils.clamp(nextRoll, -.30, .30);
    if (nextRoll !== ride.roll) ride.rollSpeed = 0;
    ride.slopePull = suspensionGravity * slopeLoad / Math.max(force, suspensionGravity);
    ride.looseDust = force > 0 ? dustLoad / force : 0;
    ride.verticalSpeed += (force - suspensionGravity) * dt;
    ride.y += ride.verticalSpeed * dt;
    ride.pitchSpeed += (torque / 1.85 - ride.pitchSpeed * 0.58) * dt;
    ride.pitch = THREE.MathUtils.clamp(ride.pitch + ride.pitchSpeed * dt, -0.95, 0.95);
    if (ride.y < minimumY) {
      ride.y = minimumY;
      ride.verticalSpeed = Math.max(0, ride.verticalSpeed);
      ride.pitchSpeed *= 0.76;
    }
  }

  rover.traverse((part) => {
    if (part.isMesh) {
      part.castShadow = true;
      part.receiveShadow = true;
    }
  });

  // The same particle pool carries soft regolith puffs and sharp ballistic grit.
  const dustCount = 448;
  const dustParticles = Array.from({ length: dustCount }, () => ({
    life: 0, age: 0, vx: 0, vy: 0, vz: 0, opacity: 0, size: 1, grain: false
  }));
  const dustPositions = new THREE.BufferAttribute(new Float32Array(dustCount * 3), 3);
  const dustOpacity = new THREE.BufferAttribute(new Float32Array(dustCount), 1);
  const dustSize = new THREE.BufferAttribute(new Float32Array(dustCount), 1);
  const dustGrain = new THREE.BufferAttribute(new Float32Array(dustCount), 1);
  const dustSeeds = Float32Array.from(dustParticles, (_, index) => terrainCell(index, 689));
  for (const attribute of [dustPositions, dustOpacity, dustSize, dustGrain]) {
    attribute.setUsage(THREE.DynamicDrawUsage);
  }
  const dustGeometry = new THREE.BufferGeometry();
  dustGeometry.setAttribute('position', dustPositions);
  dustGeometry.setAttribute('opacity', dustOpacity);
  dustGeometry.setAttribute('particleScale', dustSize);
  dustGeometry.setAttribute('grain', dustGrain);
  dustGeometry.setAttribute('seed', new THREE.BufferAttribute(dustSeeds, 1));
  const daylightDustColors = [new THREE.Color(0xece0d2), new THREE.Color(0x8e8a8d)];
  const eclipseDustColors = [new THREE.Color(0xe1a073), new THREE.Color(0x835047)];
  const tireDustMaterial = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    fog: true,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
      viewportHeight: { value: 1 },
      pixelRatio: { value: renderer.getPixelRatio() },
      daylight: { value: 1 },
      litDust: { value: daylightDustColors[0] },
      shadedDust: { value: daylightDustColors[1] },
      nightDust: { value: new THREE.Color(0x414b60) }
    }]),
    vertexShader: `
      attribute float opacity;
      attribute float particleScale;
      attribute float grain;
      attribute float seed;
      uniform float viewportHeight;
      uniform float pixelRatio;
      varying vec3 particle;
      #include <fog_pars_vertex>
      void main() {
        particle = vec3(opacity, grain, seed);
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        float pixels = .5 * viewportHeight * projectionMatrix[1][1] * particleScale / max(1.0, -mvPosition.z);
        gl_PointSize = opacity == 0.0 ? 1.0 : clamp(pixels, .9 * pixelRatio, mix(104.0, 4.2, grain) * pixelRatio);
        #include <fog_vertex>
      }`,
    fragmentShader: `
      uniform float daylight;
      uniform vec3 litDust;
      uniform vec3 shadedDust;
      uniform vec3 nightDust;
      varying vec3 particle;
      #include <fog_pars_fragment>

      float dustHash(vec2 p) {
        vec3 h = fract(p.xyx * .1031);
        h += dot(h, h.yzx + 33.33);
        return fract((h.x + h.y) * h.z);
      }

      float dustNoise(vec2 p) {
        vec2 cell = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(dustHash(cell), dustHash(cell + vec2(1, 0)), f.x),
          mix(dustHash(cell + vec2(0, 1)), dustHash(cell + 1.0), f.x), f.y);
      }

      void main() {
        if (particle.x <= 0.0) discard;
        vec2 uv = vec2(gl_PointCoord.x, 1.0 - gl_PointCoord.y) - .5;
        float density;
        float highlight;
        if (particle.y > .5) {
          density = 1.0 - smoothstep(.13, .49, length(uv * vec2(1.0, 1.20)));
          highlight = .49 + particle.z * .50;
        } else {
          vec2 st = uv + particle.z * vec2(47.0, 61.0);
          float billows = dustNoise(st * 5.5);
          float fineDust = dustNoise(st * 14.0);
          float radius = length((uv + vec2(.11, -.06) * (billows - .5)) * vec2(1.07, 1.38));
          float edge = 1.0 - smoothstep(.055, .36 + .13 * billows, radius);
          density = edge * (.35 + .45 * billows + .20 * fineDust);
          highlight = clamp(.49 + .70 * uv.y + .27 * uv.x + .27 * billows, 0.0, 1.0);
        }
        vec3 color = mix(nightDust, mix(shadedDust, litDust, highlight), daylight);
        gl_FragColor = vec4(color, particle.x * density);
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`
  });
  const dust = new THREE.Points(dustGeometry, tireDustMaterial);
  dust.visible = !reducedMotion;
  dust.frustumCulled = false;
  scene.add(dust);
  let dustIndex = 0;
  let dustBudget = 0;

  /** Clear the effect without reallocating its geometry. */
  function resetDustParticles() {
    for (const particle of dustParticles) particle.life = 0;
    dustOpacity.array.fill(0);
    dustOpacity.needsUpdate = true;
    dustBudget = 0;
    dustIndex = 0;
  }

  /**
   * Eject grit or a puff of regolith from a loaded tire's contact patch.
   * @param {number} axleX - Axle position on the route in meters.
   * @param {number} lateral - Tire offset from the trail center in meters.
   * @param {number} direction - Forward (1) or reverse (-1).
   * @param {number} strength - Extra kick from slip or impact.
   * @param {boolean} landing - Whether the tire has just touched down.
   */
  function emitTireDust(axleX, lateral, direction, strength, landing) {
    const grain = nextSceneryRandom() < 0.32 + 0.19 * strength;
    const x = axleX - direction * ((landing ? 0.12 : 0.37) + 0.40 * nextSceneryRandom());
    const z = lateral + (nextSceneryRandom() - 0.5) * wheelRadius * 0.65;
    const particle = dustParticles[dustIndex];
    dustPositions.setXYZ(dustIndex, x, getGroundHeight(x, z) + (grain ? 0.09 : 0.17), getTrailCenter(x) + z);
    dustGrain.setX(dustIndex, Number(grain));
    dustIndex = (dustIndex + 1) % dustCount;
    const spread = nextSceneryRandom();
    particle.age = 0;
    particle.grain = grain;
    particle.vx = -direction * (0.8 + spread * (2.55 + 2.1 * strength)) + state.speed * 0.10;
    particle.vy = grain ? 0.75 + spread * (1.65 + 0.98 * strength)
      : 0.58 + spread * (0.80 + 0.60 * strength);
    particle.vz = Math.sign(lateral) * (nextSceneryRandom() * (0.67 + 1.65 * strength) + 0.15);
    particle.life = grain ? 0.46 + 0.70 * spread : 0.80 + 0.90 * spread;
    particle.opacity = grain ? 0.73 + 0.24 * strength : 0.39 + 0.19 * strength;
    particle.size = grain ? 0.024 + nextSceneryRandom() * 0.058
      : 0.91 + nextSceneryRandom() * 1.42 + 0.51 * strength;
  }

  /**
   * Kick dust out under both tires as their axle lands.
   * @param {number} x - Landing axle position along the track.
   * @param {number} strength - Normalized impact force.
   */
  function emitLandingDust(x, strength) {
    if (reducedMotion) return;
    const direction = Math.sign(state.speed) || 1;
    const count = 14 + Math.round(15 * strength);
    for (const lateral of wheelOffsets) {
      for (let i = 0; i < count; i++) emitTireDust(x, lateral, direction, 0.30 + strength * 0.70, true);
    }
  }

  /**
   * Emit from loaded tires and follow lunar gravity until the regolith hits the ground.
   * @param {number} dt - Elapsed render time in seconds.
   */
  function updateDustParticles(dt) {
    if (reducedMotion) return;
    const slip = wheelMotion.slip;
    const direction = (slip > 0.05 ? wheelMotion.direction : Math.sign(state.speed)) || 1;
    const trailingAxle = direction > 0 ? 0 : 1;
    const trailingLoad = support[trailingAxle].force;
    const leadingLoad = support[1 - trailingAxle].force;
    const rollLoad = trailingLoad + 0.54 * leadingLoad;
    const totalLoad = trailingLoad + leadingLoad;
    const rolling = Math.min(1, rollLoad / suspensionGravity);
    const rollingDust = rolling * Math.max(0, Math.abs(state.speed) - 0.42)
      * (5.4 + Math.abs(ride.motor) * 2.6 + 2.3 * ride.looseDust);
    const spinDust = 162 * slip * Math.min(1, totalLoad / suspensionGravity);
    const emission = rollingDust + spinDust;
    dustBudget += dt * emission;
    while (dustBudget >= 1) {
      const spinning = nextSceneryRandom() * emission < spinDust;
      const axle = nextSceneryRandom() * (spinning ? totalLoad : rollLoad) < trailingLoad
        ? trailingAxle : 1 - trailingAxle;
      const lateral = wheelOffsets[nextSceneryRandom() < 0.5 ? 0 : 1];
      emitTireDust(state.distance + axlePositions[axle] * Math.cos(ride.pitch), lateral, direction,
        spinning ? 0.36 + 0.64 * slip : 0.05 + 0.16 * ride.looseDust, false);
      dustBudget--;
    }

    for (let i = 0; i < dustCount; i++) {
      const p = dustParticles[i];
      if (p.age >= p.life) {
        dustOpacity.setX(i, 0);
        continue;
      }
      p.age += dt;
      p.vy -= 1.62 * dt;
      const x = dustPositions.getX(i) + p.vx * dt;
      const y = dustPositions.getY(i) + p.vy * dt;
      const z = dustPositions.getZ(i) + p.vz * dt;
      if (y < getGroundHeight(x, z - getTrailCenter(x))) p.age = p.life;
      dustPositions.setXYZ(i, x, y, z);
      const progress = Math.min(1, p.age / p.life);
      const fadeIn = p.grain ? 1 : THREE.MathUtils.smoothstep(progress, 0, 0.11);
      const fadeOut = 1 - THREE.MathUtils.smoothstep(progress, 0.20, 1);
      dustOpacity.setX(i, p.opacity * fadeIn * fadeOut);
      dustSize.setX(i, p.size * (p.grain ? 1 : 0.64 + progress * 0.86));
    }
    dustPositions.needsUpdate = dustOpacity.needsUpdate = dustSize.needsUpdate = dustGrain.needsUpdate = true;
  }

  // Reuse a fixed number of pickup models as the next packs come into range.
  /**
   * Build the reusable pickup rig and its fallback visual.
   */
  function createBatteryBeacon() {
    const stand = new THREE.Group();
    const dock = new THREE.Group();
    const pack = new THREE.Group();
    pack.position.y = 1.15;
    stand.add(dock, pack);
    scene.add(stand);
    addBox(dock, dark, 0, 0.18, 0, 1.48, 0.36, 1.32);
    addBox(dock, copper, 0, 0.33, 0, 1.50, 0.10, 1.35);
    addBox(dock, metal, 0.38, 0.60, 0.39, 0.13, 0.92, 0.13);
    addBox(dock, lime, 0.38, 1.03, 0.39, 0.26, 0.17, 0.19);
    addBox(pack, dark, 0, 0, 0, 0.89, 1.17, 0.61);
    addBox(pack, lime, -0.461, 0.02, 0, 0.036, 0.77, 0.48);
    addBox(pack, dark, -0.49, 0.025, 0, 0.03, 0.12, 0.31);
    addBox(pack, dark, -0.49, 0.025, 0, 0.03, 0.40, 0.11);
    addBox(pack, lime, 0, 0.02, 0.323, 0.70, 0.43, 0.038);
    addBox(pack, metal, 0, 0.66, 0, 0.28, 0.17, 0.26);
    return { stand, dock, pack };
  }

  const beacons = Array.from({ length: 5 }, createBatteryBeacon);
  const pickupApproach = new THREE.Vector3();
  const pickupRotation = new THREE.Quaternion();
  let batteryPickup = null;

  function clearBatteryPickup() {
    if (!batteryPickup) return;
    batteryPickup.pack?.removeFromParent();
    batteryPickup.dock.removeFromParent();
    batteryPickup = null;
  }

  /**
   * @param {THREE.Group} pack - The case arriving from the charging dock.
   */
  function stowBattery(pack) {
    rearBatteryMount.clear();
    pack.position.set(0, 0, 0);
    pack.quaternion.identity();
    pack.scale.setScalar(1);
    rearBatteryMount.add(pack);
  }

  /**
   * Copy the collected pickup before its reusable stand moves down the trail.
   * @param {number} now - Animation clock in milliseconds.
   */
  function beginBatteryPickup(now) {
    clearBatteryPickup();
    rearBatteryMount.clear();
    const source = beacons[0];
    const dock = source.dock.clone(true);
    const pack = source.pack.clone(true);
    source.dock.getWorldPosition(dock.position);
    source.dock.getWorldQuaternion(dock.quaternion);
    source.pack.getWorldPosition(pack.position);
    source.pack.getWorldQuaternion(pack.quaternion);
    scene.add(dock);

    batteryPickup = {
      dock, pack, start: now / 1000, origin: pack.position.clone(), rotation: pack.quaternion.clone()
    };
    if (reducedMotion) {
      stowBattery(pack);
      batteryPickup.pack = null;
    } else {
      scene.add(pack);
    }
  }

  /**
   * Lift the pack, catch up to the rover, then slide along its rear rails.
   * @param {number} seconds - Animation clock in seconds.
   */
  function updateBatteryPickup(seconds) {
    if (!batteryPickup) return;
    const { dock, pack, start, origin, rotation } = batteryPickup;
    if (!pack) {
      if (Math.abs(state.distance - dock.position.x) > 42) clearBatteryPickup();
      return;
    }

    const elapsed = Math.max(0, seconds - start);
    const liftTime = 0.06;
    const glideEnd = 0.22;
    const slideEnd = 0.30;
    if (elapsed >= slideEnd) {
      stowBattery(pack);
      batteryPickup.pack = null;
      return;
    }
    const lift = THREE.MathUtils.smoothstep(elapsed, 0, liftTime);
    pack.position.copy(origin).y += 0.72 * lift;
    if (elapsed <= liftTime) return;

    const glide = THREE.MathUtils.smoothstep(elapsed, liftTime, glideEnd);
    const slide = THREE.MathUtils.smoothstep(elapsed, glideEnd, slideEnd);
    pickupApproach.set(
      THREE.MathUtils.lerp(-2.64, rearBatteryMount.position.x, slide),
      THREE.MathUtils.lerp(rearBatteryMount.position.y + 0.06, rearBatteryMount.position.y, slide),
      rearBatteryMount.position.z
    );
    body.localToWorld(pickupApproach);
    body.getWorldQuaternion(pickupRotation);
    pack.position.lerp(pickupApproach, glide);
    pack.position.y += Math.sin(Math.PI * glide) * 0.52;
    pack.quaternion.slerpQuaternions(rotation, pickupRotation, glide);
    pack.scale.setScalar(THREE.MathUtils.lerp(1, rearBatteryMount.scale.x, glide));
  }

  /** Install the Blender battery and dock on every existing pickup rig. */
  function loadBlenderBattery() {
    if (!window.MOONLINE_BATTERY_GLB || typeof THREE.GLTFLoader !== 'function') return;
    const bytes = Uint8Array.from(atob(window.MOONLINE_BATTERY_GLB), (char) => char.charCodeAt(0));
    new THREE.GLTFLoader().parse(bytes.buffer, '', ({ scene: parts }) => {
      const modelPack = parts.getObjectByName('BatteryPack');
      const modelDock = parts.getObjectByName('BatteryDock');
      if (!modelPack || !modelDock) {
        console.warn('The Blender battery is missing its case or dock.');
        return;
      }
      for (const { dock, pack } of beacons) {
        dock.clear();
        pack.clear();
        mountBlenderPart(modelDock, dock);
        mountBlenderPart(modelPack, pack);
      }
      if (batteryPickup?.pack) {
        batteryPickup.pack.clear();
        mountBlenderPart(modelPack, batteryPickup.pack);
      }
      const stowed = rearBatteryMount.children[0];
      if (stowed) {
        stowed.clear();
        mountBlenderPart(modelPack, stowed);
      }
      game.dataset.batteryModel = 'blender';
    }, (error) => console.warn('The Blender battery could not be loaded.', error));
  }
  function positionBatteryBeacons() {
    for (const [i, beacon] of beacons.entries()) {
      const index = state.count + i;
      const x = getBatteryPackDistance(index);
      const z = index % 2 ? -1.94 : 1.94;
      beacon.stand.position.set(x, getGroundHeight(x, z), getTrailCenter(x) + z);
      beacon.stand.rotation.z = Math.atan(getTrailGrade(x));
      beacon.stand.rotation.y = i % 2 ? 0.16 : -0.10;
    }
  }

  /**
   * Approximate subsurface transmission from the actual incident lights.
   * @param {THREE.MeshStandardMaterial} material - The material receiving transmitted light.
   * @param {number} thickness - Relative optical thickness at normal incidence.
   * @param {number} amount - Strength of the soft backlight.
   * @returns {THREE.MeshStandardMaterial} The material with its transmission lobe.
   */
  function addSubsurfaceScattering(material, thickness, amount) {
    material.onBeforeCompile = (shader) => {
      shader.uniforms.scatterThickness = { value: thickness };
      shader.uniforms.scatterAmount = { value: amount };
      const lighting = THREE.ShaderChunk.lights_fragment_begin.replaceAll(
        'RE_Direct( directLight,', `
          if (directLight.visible) {
            float backlight = max(dot(-geometryNormal, directLight.direction), 0.0);
            float facing = clamp(dot(geometryNormal, geometryViewDir), 0.0, 1.0);
            float path = scatterThickness * mix(.24, 1.0, facing);
            vec3 absorption = exp(-path * vec3(.53, 1.22, 1.75));
            reflectedLight.directDiffuse += directLight.color * material.diffuseColor
              * absorption * scatterAmount * (backlight * backlight) * RECIPROCAL_PI;
          }
          RE_Direct( directLight,
        `);
      shader.fragmentShader = 'uniform float scatterThickness;\nuniform float scatterAmount;\n'
        + shader.fragmentShader.replace('#include <lights_fragment_begin>', lighting);
    };
    return material;
  }

  /** Build one planar reflection for the polished edge of the nearest charger. */
  function createDockReflection() {
    if (!frameEffects) return null;
    const size = touchLayout.matches ? 160 : 256;
    const target = new THREE.WebGLRenderTarget(size, size, { type: THREE.HalfFloatType });
    const projection = new THREE.Matrix4();
    const surface = new THREE.Mesh(new THREE.PlaneGeometry(1.10, .065), new THREE.ShaderMaterial({
      uniforms: {
        reflectionMap: { value: target.texture },
        reflectionProjection: { value: projection }
      },
      vertexShader: `
        uniform mat4 reflectionProjection;
        varying vec4 reflectedPosition;
        varying vec3 worldPosition;
        void main() {
          vec4 world = modelMatrix * vec4(position, 1.0);
          worldPosition = world.xyz;
          reflectedPosition = reflectionProjection * world;
          gl_Position = projectionMatrix * viewMatrix * world;
        }`,
      fragmentShader: `
        uniform sampler2D reflectionMap;
        varying vec4 reflectedPosition;
        varying vec3 worldPosition;
        void main() {
          vec2 uv = .5 + .5 * reflectedPosition.xy / reflectedPosition.w;
          vec3 reflected = texture2D(reflectionMap, clamp(uv, .002, .998)).rgb;
          vec3 viewRay = normalize(cameraPosition - worldPosition);
          float fresnel = .16 + .50 * pow(1.0 - abs(viewRay.y), 3.0);
          gl_FragColor = vec4(vec3(.12, .112, .106) + min(reflected, vec3(2.0)) * fresnel, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`
    }));
    surface.rotation.x = -Math.PI / 2;
    surface.visible = false;
    return {
      target, projection, surface, view: new THREE.PerspectiveCamera(), point: new THREE.Vector3(),
      normal: new THREE.Vector3(), look: new THREE.Vector3(), clip: new THREE.Vector4(), q: new THREE.Vector4(),
      plane: new THREE.Plane(), lastDraw: -Infinity
    };
  }

  const dockReflection = createDockReflection();

  /**
   * Mirror the current camera about the dock and clip geometry below its surface.
   * @param {number} seconds - Render clock used to limit small reflection refreshes.
   */
  function updateDockReflection(seconds) {
    if (!dockReflection) return;

    const { surface, target, projection, view, point, normal, look, plane, clip, q } = dockReflection;
    const stand = beacons[0].stand;
    surface.visible = false;
    if (Math.abs(state.distance - stand.position.x) > 24) return;
    if (surface.parent !== stand) {
      stand.add(surface);
      dockReflection.lastDraw = -Infinity;
    }

    const side = stand.worldToLocal(look.copy(camera.position)).z < 0 ? -1 : 1;
    const deckY = game.dataset.batteryModel === 'blender' ? .755 : .384;
    const edge = side * .463;
    if (surface.position.y !== deckY || surface.position.z !== edge) {
      surface.position.set(0, deckY, edge);
      dockReflection.lastDraw = -Infinity;
    }
    surface.updateWorldMatrix(true, false);
    surface.getWorldPosition(point);
    normal.set(0, 0, 1).transformDirection(surface.matrixWorld);
    const height = look.subVectors(camera.position, point).dot(normal);
    if (height <= .08) return;

    camera.updateMatrixWorld();
    look.copy(point).project(camera);
    if (look.z >= 1 || Math.abs(look.x) > 1.12 || Math.abs(look.y) > 1.12) return;
    surface.visible = true;
    const reflectionInterval = Math.max(touchLayout.matches ? .064 : 0, graphicsTiers[graphicsTier].reflectionInterval);
    if (seconds >= dockReflection.lastDraw && seconds - dockReflection.lastDraw < reflectionInterval) return;

    view.position.copy(camera.position).addScaledVector(normal, -2 * height);
    view.up.set(0, 1, 0).applyQuaternion(camera.quaternion).reflect(normal);
    camera.getWorldDirection(look).reflect(normal);
    view.lookAt(look.add(view.position));
    view.updateMatrixWorld();
    view.projectionMatrix.copy(camera.projectionMatrix);
    const matrix = view.projectionMatrix.elements;
    plane.setFromNormalAndCoplanarPoint(normal, point).applyMatrix4(view.matrixWorldInverse);
    clip.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
    q.set((Math.sign(clip.x) + matrix[8]) / matrix[0], (Math.sign(clip.y) + matrix[9]) / matrix[5],
      -1, (1 + matrix[10]) / matrix[14]);
    const denominator = clip.dot(q);
    if (Math.abs(denominator) < .00001) {
      surface.visible = false;
      return;
    }
    clip.multiplyScalar(2 / denominator);
    matrix[2] = clip.x;
    matrix[6] = clip.y;
    matrix[10] = clip.z + .998;
    matrix[14] = clip.w;
    projection.multiplyMatrices(view.projectionMatrix, view.matrixWorldInverse);
    dockReflection.lastDraw = seconds;

    const previousTarget = renderer.getRenderTarget();
    const refreshShadows = renderer.shadowMap.autoUpdate;
    surface.visible = false;
    renderer.shadowMap.autoUpdate = false;
    try {
      renderer.setRenderTarget(target);
      renderer.render(scene, view);
    } finally {
      renderer.setRenderTarget(previousTarget);
      renderer.shadowMap.autoUpdate = refreshShadows;
      surface.visible = true;
    }
  }

  const explorerMint = addSubsurfaceScattering(createSurfaceMaterial(0x86cbb2, { roughness: 0.66 }), 1.20, 0.42);
  const explorerMintDark = createSurfaceMaterial(0x479985, { roughness: 0.68 });
  const explorerCream = createSurfaceMaterial(0xf0dac0, { roughness: 0.83 });
  const explorerOrange = createSurfaceMaterial(0xffa04a, { roughness: 0.64 });
  const explorerNavy = createSurfaceMaterial(0x2b3049, { roughness: 0.78 });
  const explorerEye = createSurfaceMaterial(0x151424, { roughness: 0.15, metalness: 0.0 });
  const cheekColor = createSurfaceMaterial(0xb778c4, { roughness: 0.78 });
  const antennaLight = createSurfaceMaterial(0xd3ff66, { emissive: 0xabf831, emissiveIntensity: 1.45, roughness: 0.42 });
  const paleGlint = createSurfaceMaterial(0xffefe5, { roughness: 0.41 });
  const eyeStar = new THREE.MeshBasicMaterial({ color: 0xd9ff51 });
  const visor = createSurfaceMaterial(0x85879e, { roughness: 0.24, metalness: 0.16 });
  const saucerShell = createSurfaceMaterial(0x69777d, { metalness: 0.72, roughness: 0.28 });
  const saucerGlow = createSurfaceMaterial(0x7996ac, { emissive: 0x73c7ef, emissiveIntensity: 1.4 });
  const sphere = new THREE.SphereGeometry(1, 20, 14);

  function addEllipsoid(group, skin, x, y, z, sx, sy, sz) {
    const part = addMesh(sphere, skin, group, x, y, z);
    part.scale.set(sx, sy, sz);
    return part;
  }

  function addCurvedTube(group, points, radius, surface) {
    const path = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p)));
    return addMesh(new THREE.TubeGeometry(path, 12, radius, 9, false), surface, group);
  }

  function createExplorer() {
    const explorer = new THREE.Group();
    addEllipsoid(explorer, explorerCream, 0, 0.74, 0, 0.35, 0.40, 0.25);
    addEllipsoid(explorer, explorerNavy, 0, 0.52, 0.045, 0.344, 0.087, 0.247);
    addBeveledBox(explorer, explorerOrange, 0, 0.52, 0.282, 0.135, 0.11, 0.061, 0.026);
    addBox(explorer, explorerNavy, 0, 0.52, 0.318, 0.057, 0.047, 0.012);
    addEllipsoid(explorer, explorerOrange, 0, 1.064, 0, 0.344, 0.079, 0.266);
    addBeveledBox(explorer, explorerCream, 0, 0.805, -0.263, 0.47, 0.49, 0.20, 0.076);
    addBeveledBox(explorer, explorerNavy, 0, 0.831, -0.38, 0.267, 0.19, 0.06, 0.026);
    addBeveledBox(explorer, antennaLight, 0, 0.831, -0.421, 0.173, 0.093, 0.024, 0.011);
    for (let i = -1; i <= 1; i++) {
      addBox(explorer, explorerNavy, i * 0.057, 0.831, -0.44, 0.018, 0.069, 0.007);
    }
    for (const side of [-1, 1]) {
      addEllipsoid(explorer, explorerOrange, side * 0.245, 0.78, -0.27, 0.090, 0.195, 0.11);
      addCurvedTube(explorer, [[side * 0.197, 0.58, 0.214], [side * 0.218, 0.83, 0.21],
        [side * 0.215, 1.02, 0.07], [side * 0.216, 0.98, -0.2]], 0.042, explorerNavy);
      addEllipsoid(explorer, explorerCream, side * 0.165, 0.323, 0, 0.151, 0.254, 0.166);
      addEllipsoid(explorer, explorerOrange, side * 0.164, 0.291, 0.128, 0.098, 0.080, 0.049);
      addBeveledBox(explorer, explorerNavy, side * 0.164, 0.076, 0.043, 0.302, 0.147, 0.354, 0.059);
      addEllipsoid(explorer, explorerOrange, side * 0.164, 0.132, 0.137, 0.118, 0.075, 0.116);
    }

    addEllipsoid(explorer, explorerNavy, 0, 0.816, 0.253, 0.106, 0.116, 0.028);
    addEllipsoid(explorer, explorerCream, -0.009, 0.797, 0.279, 0.059, 0.056, 0.015);
    addEllipsoid(explorer, explorerNavy, -0.025, 0.803, 0.292, 0.014, 0.012, 0.006);
    addEllipsoid(explorer, antennaLight, 0.042, 0.864, 0.282, 0.017, 0.017, 0.009);

    const head = new THREE.Group();
    head.name = 'explorer-head';
    head.position.set(0, 1.115, 0);
    explorer.add(head);
    addEllipsoid(head, explorerMint, 0, 0.414, 0.024, 0.540, 0.462, 0.433);
    const starShape = new THREE.Shape();
    for (let i = 0; i < 8; i++) {
      const angle = i * Math.PI / 4;
      const r = i % 2 ? 0.025 : 0.067;
      if (i === 0) starShape.moveTo(Math.cos(angle) * r, Math.sin(angle) * r);
      else starShape.lineTo(Math.cos(angle) * r, Math.sin(angle) * r);
    }
    starShape.closePath();
    const starGeometry = new THREE.ShapeGeometry(starShape);
    for (const side of [-1, 1]) {
      addEllipsoid(head, explorerMint, side * 0.507, 0.389, 0.010, 0.141, 0.153, 0.137);
      const eyeMount = new THREE.Group();
      eyeMount.position.set(side * 0.213, 0.491, 0.371);
      eyeMount.rotation.y = side * 0.20;
      head.add(eyeMount);
      addEllipsoid(eyeMount, paleGlint, 0, 0, 0, 0.173, 0.199, 0.075);
      addEllipsoid(eyeMount, explorerEye, side * -0.008, 0.007, 0.040, 0.149, 0.182, 0.064);
      addMesh(starGeometry, eyeStar, eyeMount, -0.02, -0.024, 0.104);
      addEllipsoid(eyeMount, paleGlint, 0.046, 0.080, 0.092, 0.031, 0.031, 0.016);
      for (let i = 0; i < 3; i++) {
        const freckles = [[0.287, 0.274, 0.378], [0.343, 0.246, 0.338], [0.385, 0.281, 0.319]][i];
        addEllipsoid(head, cheekColor, side * freckles[0], freckles[1], freckles[2],
          0.031 - i * 0.004, 0.027 - i * 0.003, 0.015);
      }
      addCurvedTube(head, [[side * 0.23, 0.788, 0.018], [side * 0.31, 0.962, 0.019],
        [side * 0.393, 1.061, 0.022]], 0.045, explorerMint);
      addEllipsoid(head, antennaLight, side * 0.404, 1.082, 0.028, 0.095, 0.096, 0.095);
    }
    addEllipsoid(head, explorerMintDark, -0.095, 0.814, 0.194, 0.072, 0.017, 0.047).rotation.x = 0.37;
    addEllipsoid(head, explorerMintDark, 0.039, 0.793, 0.214, 0.045, 0.018, 0.031).rotation.x = 0.42;
    addCurvedTube(head, [[-0.069, 0.329, 0.441], [-0.044, 0.302, 0.451], [0.002, 0.293, 0.454],
      [0.045, 0.305, 0.450], [0.068, 0.330, 0.442]], 0.011, explorerEye);

    const arm = new THREE.Group();
    arm.name = 'explorer-wave';
    arm.position.set(0.306, 0.925, 0.004);
    arm.rotation.z = 0.39;
    addEllipsoid(arm, explorerCream, 0, -0.12, 0, 0.13, 0.199, 0.143);
    addEllipsoid(arm, explorerOrange, 0, -0.236, 0.006, 0.128, 0.052, 0.135);
    addEllipsoid(arm, explorerMint, 0.005, -0.333, 0.014, 0.113, 0.118, 0.112);
    explorer.add(arm);

    addEllipsoid(explorer, explorerCream, -0.347, 0.835, 0.036, 0.143, 0.174, 0.142).rotation.z = -0.55;
    addEllipsoid(explorer, explorerOrange, -0.426, 0.764, 0.081, 0.119, 0.056, 0.12).rotation.z = -0.54;
    addEllipsoid(explorer, explorerMint, -0.488, 0.703, 0.112, 0.102, 0.119, 0.109);
    addEllipsoid(explorer, explorerCream, -0.495, 0.565, 0.179, 0.232, 0.229, 0.198);
    addEllipsoid(explorer, visor, -0.504, 0.582, 0.290, 0.188, 0.169, 0.124);
    addEllipsoid(explorer, paleGlint, -0.565, 0.658, 0.367, 0.045, 0.041, 0.019);
    addEllipsoid(explorer, explorerOrange, -0.495, 0.418, 0.240, 0.129, 0.036, 0.129);
    return explorer;
  }

  function createFlyingSaucer() {
    const ship = new THREE.Group();
    const section = new THREE.LatheGeometry([
      new THREE.Vector2(0, -0.32), new THREE.Vector2(1.41, -0.32),
      new THREE.Vector2(3.44, -0.10), new THREE.Vector2(3.87, 0.13),
      new THREE.Vector2(3.56, 0.31), new THREE.Vector2(1.53, 0.48), new THREE.Vector2(0, 0.49)
    ], 46);
    addMesh(section, saucerShell, ship);
    addEllipsoid(ship, glass, 0, 0.45, 0, 1.46, 0.81, 1.46);
    const ring = addMesh(new THREE.TorusGeometry(3.51, 0.061, 8, 56), saucerGlow, ship, 0, 0.02, 0);
    ring.rotation.x = Math.PI / 2;
    for (let i = 0; i < 12; i++) {
      const angle = i * Math.PI / 6;
      addEllipsoid(ship, i % 3 ? saucerGlow : amber, 3.57 * Math.cos(angle), 0.12,
        3.57 * Math.sin(angle), 0.118, 0.084, 0.118);
    }
    return ship;
  }

  /**
   * Paint a mission flag as an offline canvas texture.
   * @param {MissionKind} kind - The country flag associated with the mission.
   * @returns {THREE.CanvasTexture} The painted flag.
   */
  function createFlagTexture(kind) {
    const canvas = document.createElement('canvas');
    canvas.width = 420;
    canvas.height = 280;
    const ctx = canvas.getContext('2d');
    if (kind === 'apollo') {
      const stripe = canvas.height / 13;
      for (let row = 0; row < 13; row++) {
        ctx.fillStyle = row % 2 ? '#fff5ea' : '#b52036';
        ctx.fillRect(0, row * stripe, canvas.width, stripe + 0.6);
      }
      const fieldWidth = canvas.width * 0.405;
      const fieldHeight = stripe * 7;
      ctx.fillStyle = '#243761';
      ctx.fillRect(0, 0, fieldWidth, fieldHeight);
      ctx.fillStyle = '#fff5ea';
      for (let row = 0; row < 9; row++) {
        const count = row % 2 ? 5 : 6;
        for (let i = 0; i < count; i++) {
          const x = fieldWidth * (i + (row % 2 ? 1 : 0.5)) / 6;
          const y = fieldHeight * (row + 0.5) / 9;
          ctx.beginPath();
          for (let p = 0; p < 10; p++) {
            const angle = p * Math.PI / 5 - Math.PI / 2;
            const radius = p % 2 ? 2.1 : 4.8;
            if (p === 0) ctx.moveTo(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius);
            else ctx.lineTo(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius);
          }
          ctx.fill();
        }
      }
    } else {
      for (const [i, color] of ['#ff923e', '#fffbf2', '#138449'].entries()) {
        ctx.fillStyle = color;
        ctx.fillRect(0, canvas.height * i / 3, canvas.width, canvas.height / 3 + 1);
      }
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.strokeStyle = '#142e83';
      ctx.fillStyle = '#142e83';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(0, 0, 38, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, 5, 0, Math.PI * 2);
      ctx.fill();
      for (let i = 0; i < 24; i++) {
        ctx.rotate(Math.PI / 12);
        ctx.beginPath();
        ctx.moveTo(-1.6, 3);
        ctx.lineTo(0, 36.5);
        ctx.lineTo(1.6, 3);
        ctx.fill();
      }
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = Math.min(6, renderer.capabilities.getMaxAnisotropy());
    return tex;
  }

  const flags = {
    apollo: createFlagTexture('apollo'),
    pragyan: createFlagTexture('pragyan')
  };

  /**
   * Mount a slightly creased flag on a pole and crossbar.
   * @param {MissionKind} kind - The mission using the flag.
   * @returns {THREE.Group} The flag and support.
   */
  function createMissionFlag(kind) {
    const group = new THREE.Group();
    const flagWidth = 1.76, flagHeight = 1.04;
    addCylinder(group, brushed, 0, 1.47, 0, 0.029, 2.94, 12);
    addCylinder(group, brushed, flagWidth * 0.5, 2.86, 0, 0.018, flagWidth, 10).rotation.z = Math.PI / 2;
    addCylinder(group, metal, 0, 0.095, 0, 0.18, 0.17, 13);
    const fabricGeo = new THREE.PlaneGeometry(flagWidth, flagHeight, 18, 8);
    const fabricVerts = fabricGeo.attributes.position;
    for (let i = 0; i < fabricVerts.count; i++) {
      const u = (fabricVerts.getX(i) + flagWidth * 0.5) / flagWidth;
      const v = (fabricVerts.getY(i) + flagHeight * 0.5) / flagHeight;
      // Slight creases held by the bar. There is no wind animation.
      fabricVerts.setZ(i, 0.080 * Math.sin(u * 11 + v * 3.1) * u * (1 - 0.45 * v));
      fabricVerts.setY(i, fabricVerts.getY(i) - 0.12 * (1 - v) * u);
    }
    fabricGeo.computeVertexNormals();
    const fabric = createSurfaceMaterial(0xffffff, {
      map: flags[kind], side: THREE.DoubleSide, roughness: 0.93,
      emissive: kind === 'pragyan' ? 0x675935 : 0x292220, emissiveMap: flags[kind], emissiveIntensity: 0.30
    });
    addMesh(fabricGeo, addSubsurfaceScattering(fabric, 0.32, 0.61), group, flagWidth * 0.5, 2.33, 0);
    return group;
  }

  /**
   * Build a two-line plaque beside a mission display.
   * @param {string} title - Main heading.
   * @param {string} subtitle - Supporting text.
   * @returns {THREE.Group} The plaque and posts.
   */
  function createMissionPlaque(title, subtitle) {
    const sign = new THREE.Group();
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 184;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#202c42';
    ctx.fillRect(0, 0, 512, 184);
    ctx.fillStyle = '#ddff68';
    ctx.fillRect(0, 0, 9, 184);
    ctx.font = '700 48px system-ui';
    ctx.fillStyle = '#fff0dc';
    ctx.fillText(title, 28, 76);
    ctx.font = '650 29px system-ui';
    ctx.fillStyle = '#d6e3f0';
    ctx.fillText(subtitle, 28, 132);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    for (const x of [-0.69, 0.69]) addCylinder(sign, metal, x, 0.32, 0, 0.026, 0.65);
    addBeveledBox(sign, black, 0, 0.56, 0, 1.86, 0.65, 0.080, 0.029);
    addMesh(new THREE.PlaneGeometry(1.75, 0.60), new THREE.MeshBasicMaterial({ map: tex }), sign, 0, 0.56, 0.045);
    return sign;
  }

  function createApolloAstronaut() {
    const astronaut = new THREE.Group();
    const suitWhite = createSurfaceMaterial(0xece9dc, { roughness: 0.87 });
    const suitSeams = createSurfaceMaterial(0x888a8f);
    const helmetGold = createSurfaceMaterial(0xe6a447, { metalness: 0.43, roughness: 0.24,
      emissive: 0x41251a, emissiveIntensity: 0.26 });
    addEllipsoid(astronaut, suitWhite, 0, 1.02, 0, 0.335, 0.484, 0.222);
    addBeveledBox(astronaut, suitWhite, 0, 1.084, -0.239, 0.535, 0.668, 0.282, 0.067);
    addBeveledBox(astronaut, suitWhite, 0, 1.12, 0.241, 0.29, 0.25, 0.117, 0.029);
    addBox(astronaut, suitSeams, 0, 1.10, 0.31, 0.18, 0.080, 0.034);
    addBox(astronaut, copper, 0.054, 1.15, 0.316, 0.052, 0.047, 0.026);
    addEllipsoid(astronaut, suitSeams, 0, 1.414, 0, 0.240, 0.077, 0.216);
    addEllipsoid(astronaut, suitWhite, 0, 1.664, 0.002, 0.266, 0.284, 0.264);
    addEllipsoid(astronaut, suitSeams, 0, 1.661, 0.194, 0.216, 0.192, 0.11);
    addEllipsoid(astronaut, helmetGold, 0, 1.666, 0.225, 0.196, 0.158, 0.106);
    addEllipsoid(astronaut, paleGlint, 0.059, 1.747, 0.309, 0.064, 0.027, 0.016).rotation.z = -0.18;
    for (const side of [-1, 1]) {
      addEllipsoid(astronaut, suitWhite, side * 0.158, 0.433, 0, 0.156, 0.399, 0.155).rotation.z = side * 0.13;
      addEllipsoid(astronaut, suitSeams, side * 0.179, 0.377, 0.025, 0.149, 0.058, 0.148);
      addBeveledBox(astronaut, suitWhite, side * 0.194, 0.103, 0.077, 0.294, 0.18, 0.37, 0.059);
      addBeveledBox(astronaut, dark, side * 0.194, 0.038, 0.078, 0.29, 0.069, 0.37, 0.028);
      const arm = new THREE.Group();
      arm.position.set(side * 0.288, 1.264, 0.018);
      arm.rotation.z = side === 1 ? 1.47 : -0.29;
      arm.rotation.x = side === 1 ? -0.50 : 0;
      addEllipsoid(arm, suitWhite, 0, -0.133, 0, 0.117, 0.204, 0.129);
      addEllipsoid(arm, suitSeams, 0, -0.238, 0.006, 0.121, 0.061, 0.122);
      addEllipsoid(arm, suitWhite, 0, -0.330, 0.026, 0.098, 0.175, 0.098);
      addEllipsoid(arm, suitSeams, 0, -0.463, 0.035, 0.092, 0.096, 0.098);
      astronaut.add(arm);
      addCurvedTube(astronaut, [[side * 0.13, 1.14, 0.283], [side * 0.225, 0.947, 0.274],
        [side * 0.245, 0.901, 0.057], [side * 0.238, 0.999, -0.224]], 0.027, suitSeams);
    }
    addMesh(new THREE.PlaneGeometry(0.166, 0.10),
      createSurfaceMaterial(0xffffff,{ map: flags.apollo, side: THREE.DoubleSide, roughness: 0.8 }),
      astronaut, -0.343, 1.206, 0.133).rotation.z = -0.25;
    return astronaut;
  }

  function createPragyanRover() {
    const robot = new THREE.Group();
    const foil = createSurfaceMaterial(0xd7a958, { metalness: 0.53, roughness: 0.58 });
    const cells = createSurfaceMaterial(0x25395c, { metalness: 0.46, roughness: 0.36 });
    const cellGrid = createSurfaceMaterial(0x798db3, { metalness: 0.26, roughness: 0.56 });
    addBeveledBox(robot, foil, 0, 0.41, 0, 1.36, 0.38, 0.94, 0.055);
    addBox(robot, black, 0, 0.27, 0, 1.20, 0.093, 0.84);
    for (const z of [-0.55, 0.55]) {
      addBeveledBox(robot, brushed, 0, 0.316, z, 1.18, 0.093, 0.075, 0.025);
      for (const x of [-0.473, 0, 0.473]) {
        const wheel = new THREE.Group();
        wheel.position.set(x, 0.194, z);
        robot.add(wheel);
        addCylinder(wheel, dark, 0, 0, 0, 0.192, 0.18, 30).rotation.x = Math.PI / 2;
        addCylinder(wheel, brushed, 0, 0, Math.sign(z) * 0.10, 0.123, 0.04, 18).rotation.x = Math.PI / 2;
        addCylinder(wheel, foil, 0, 0, Math.sign(z) * 0.124, 0.063, 0.036, 14).rotation.x = Math.PI / 2;
        const grouserGeo = new THREE.BoxGeometry(0.063, 0.020, 0.182);
        for (let t = 0; t < 10; t++) {
          const angle = t * Math.PI * 0.2;
          addMesh(grouserGeo, dark, wheel, Math.sin(angle) * 0.192, Math.cos(angle) * 0.192, 0).rotation.z = -angle;
        }
      }
    }
    const array = new THREE.Group();
    array.position.set(-0.18, 1.12, 0);
    array.rotation.z = -0.96;
    robot.add(array);
    addBeveledBox(array, foil, 0, 0, 0, 1.14, 0.063, 1.32, 0.022);
    addBox(array, cells, 0, 0.046, 0, 1.11, 0.026, 1.28);
    for (let i = -3; i <= 3; i++) {
      addBox(array, cellGrid, i * 0.137, 0.062, 0, 0.008, 0.009, 1.28);
      addBox(array, cellGrid, 0, 0.062, i * 0.156, 1.10, 0.009, 0.010);
    }
    addCylinder(robot, metal, 0.46, 0.704, 0, 0.034, 0.43, 12);
    addBeveledBox(robot, black, 0.51, 0.956, 0, 0.19, 0.125, 0.37, 0.035);
    for (const z of [-0.10, 0.10]) {
      addCylinder(robot, glass, 0.618, 0.958, z, 0.040, 0.045, 12).rotation.z = Math.PI / 2;
    }
    addCylinder(robot, brushed, -0.20, 0.82, 0.46, 0.012, 0.63, 10);
    return robot;
  }

  const missionModels = {
    apollo: { flag: createMissionFlag('apollo'), vehicle: createApolloAstronaut(),
      plaque: createMissionPlaque('APOLLO 11', 'NEIL ARMSTRONG  /  1969') },
    pragyan: { flag: createMissionFlag('pragyan'), vehicle: createPragyanRover(),
      plaque: createMissionPlaque('CHANDRAYAAN-3', 'ISRO  /  PRAGYAN  /  2023') }
  };

  /**
   * Place a mission tribute and its flag at the designated stop.
   * @param {THREE.Group} group - Chunk-local parent.
   * @param {MissionSite|undefined} site - The landmark assigned to this chunk.
   * @param {number} start - Route distance of the chunk origin.
   */
  function populateMissionSite(group, site, start) {
    if (!site) return;
    function place(object, offsetX, offsetZ, angle) {
      const x = site.x + offsetX;
      const z = site.z + offsetZ;
      object.position.set(x - start, getRenderedGroundHeight(x, z, start), getTrailCenter(x) + z);
      object.rotation.y = angle;
      group.add(object);
    }
    const models = missionModels[site.kind];
    place(models.flag.clone(), -1.75, -0.15, -0.09);
    place(models.vehicle.clone(), 0.55, 0.46, site.kind === 'apollo' ? -0.24 : -0.50);
    place(models.plaque.clone(), 2.20, 0.90, -0.10);
    if (site.kind === 'pragyan') {
      const workStand = new THREE.Group();
      addCylinder(workStand, metal, 0, 0.55, 0, 0.045, 1.1);
      addCylinder(workStand, black, 0, 0.09, 0, 0.24, 0.12);
      addBeveledBox(workStand, enamel, 0, 1.14, 0, 0.42, 0.24, 0.20, 0.042);
      addBox(workStand, lamp, 0, 1.14, 0.112, 0.31, 0.155, 0.042);
      place(workStand, -3.05, 1.46, 0.23);
    }
  }

  const polarSite = missionSites.find((site) => site.kind === 'pragyan');
  stationLight.position.set(polarSite.x - 0.75, getGroundHeight(polarSite.x, polarSite.z) + 3.15,
    getTrailCenter(polarSite.x) + polarSite.z + 2.35);

  /**
   * Direct the reusable UFO lights at the terrain beneath the nearest saucers.
   * @param {number} distance - Rover distance along the route.
   * @param {number} darkness - Current shadow strength, from 0 to 1.
   */
  function updateSaucerSearchlights(distance, darkness) {
    const power = THREE.MathUtils.smoothstep(darkness, 0.18, 0.88);
    nearbySaucers.length = 0;
    if (power > 0) {
      for (const { encounter } of chunks.values()) {
        if (encounter?.saucer && Math.abs(encounter.x - distance) < 82) {
          nearbySaucers.push(encounter);
        }
      }
      nearbySaucers.sort((a, b) => Math.abs(a.x - distance) - Math.abs(b.x - distance));
    }
    for (const [i, light] of saucerSearchlights.entries()) {
      const encounter = nearbySaucers[i];
      if (!encounter) {
        light.intensity = 0;
        continue;
      }
      encounter.saucer.getWorldPosition(light.position);
      light.position.y -= 0.48;
      const { x, z } = light.position;
      light.target.position.set(x, getGroundHeight(x, z - getTrailCenter(x)), z);
      const distanceFade = 1 - THREE.MathUtils.smoothstep(Math.abs(encounter.x - distance), 49, 82);
      light.intensity = 154 * power * distanceFade;
    }
    saucerGlow.emissiveIntensity = 1.4 + 1.25 * power;
  }

  const stormTint = new THREE.Color();
  const dustDay = new THREE.Color(0xc3babc);
  const dustNight = new THREE.Color(0x475671);
  const dustEclipse = new THREE.Color(0xa56348);
  const stormCount = 172;
  const stormGeometry = new THREE.BufferGeometry();
  const stormCoords = new THREE.BufferAttribute(new Float32Array(stormCount * 3), 3);
  const stormSeeds = new Float32Array(stormCount);
  for (let i = 0; i < stormCount; i++) stormSeeds[i] = terrainCell(i, 940);
  stormCoords.setUsage(THREE.DynamicDrawUsage);
  stormGeometry.setAttribute('position', stormCoords);
  stormGeometry.setAttribute('seed', new THREE.BufferAttribute(stormSeeds, 1));
  const stormMaterial = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      strength: { value: 0 },
      pixelRatio: { value: renderer.getPixelRatio() },
      tint: { value: new THREE.Color(0xc3babc) }
    },
    vertexShader: `
      attribute float seed;
      uniform float pixelRatio;
      varying float softness;
      void main() {
        softness = seed;
        vec4 p = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * p;
        gl_PointSize = clamp((340.0 + 330.0 * seed) * pixelRatio / max(1.0, -p.z), 2.0, 96.0);
      }`,
    fragmentShader: `
      uniform float strength;
      uniform vec3 tint;
      varying float softness;
      void main() {
        vec2 uv = gl_PointCoord - vec2(.5);
        float shell = 1.0 - smoothstep(.10, .50, length(uv * vec2(1.04, 1.62)));
        float feather = 0.83 + .17 * sin(23.0 * uv.x + 13.0 * uv.y + softness * 29.0);
        gl_FragColor = vec4(tint, shell * shell * feather * strength * (.020 + .044 * softness));
        #include <colorspace_fragment>
      }`
  });
  const stormCloud = new THREE.Points(stormGeometry, stormMaterial);
  stormCloud.visible = false;
  stormCloud.frustumCulled = false;
  scene.add(stormCloud);

  /**
   * Sample occasional banks of suspended lunar dust by route distance.
   * @param {number} x - Route distance in meters.
   * @returns {number} Visibility loss from 0 to 1.
   */
  function getDustStormAt(x) {
    const interval = 830;
    const section = Math.floor(x / interval);
    const local = x - section * interval;
    const center = section === 0 ? 448 : 225 + 350 * terrainCell(section, 31);
    const radius = 52 + 30 * terrainCell(section, 58);
    return 1 - THREE.MathUtils.smoothstep(Math.abs(local - center), radius * 0.21, radius);
  }

  /** Apply localized fog and animate low drifts of dust across the route. */
  function updateDustStorm(distance, seconds, darkness, eclipse) {
    const strength = getDustStormAt(distance);
    scene.fog.near = THREE.MathUtils.lerp(clearFog.near, 9, strength);
    scene.fog.far = THREE.MathUtils.lerp(clearFog.far, 48, strength);
    stormTint.copy(dustDay).lerp(dustEclipse, eclipse).lerp(dustNight, darkness);
    scene.fog.color.lerp(stormTint, strength * 0.86);
    skyMaterial.uniforms.brightness.value = (1 - 0.36 * darkness) * (1 - 0.32 * strength);
    stormCloud.visible = strength > 0.01 && !reducedMotion;
    if (!stormCloud.visible) return;
    stormMaterial.uniforms.strength.value = strength;
    stormMaterial.uniforms.tint.value.copy(stormTint);
    for (let i = 0; i < stormCount; i++) {
      const forward = terrainCell(i, 735);
      const across = stormSeeds[i];
      const drift = ((across * 56 + seconds * (1.28 + 1.15 * forward)) % 56) - 26;
      const x = distance + (forward - 0.4) * 83 + Math.sin(seconds * .34 + i) * 2.5;
      const z = getTrailCenter(x) + drift;
      const y = getTrailHeight(x) + 0.29 + 2.95 * terrainCell(i, 512)
        + 0.48 * Math.sin(seconds * .9 + across * 33);
      stormCoords.setXYZ(i, x, y, z);
    }
    stormCoords.needsUpdate = true;
  }

  /**
   * Blend sunlight and local lights through the repeating daylight cycle.
   * @param {number} distance - Distance along the route.
   * @param {number} center - World Z position of the trail.
   * @param {number} phase - Meters into the current lighting cycle.
   * @param {number} darkness - Polar shadow strength.
   * @param {number} eclipse - Earth shadow strength.
   */
  function updateLunarLighting(distance, center, phase, darkness, eclipse) {
    const { ingress, end } = lightCycle.eclipse;
    const transit = THREE.MathUtils.smoothstep(phase, ingress, end);
    const eclipseSky = skyMaterial.uniforms;
    eclipseSky.eclipse.value = eclipse;
    eclipseSky.eclipseVisibility.value = THREE.MathUtils.smoothstep(phase, ingress, ingress + 50)
      * (1 - THREE.MathUtils.smoothstep(phase, end - 55, end));
    eclipseSky.sunOffset.value = THREE.MathUtils.lerp(-0.135, 0.135, transit);

    updateSaucerSearchlights(distance, darkness);
    sun.color.copy(daySunColor).lerp(copperSunColor, eclipse);
    fill.color.copy(dayFillColor).lerp(copperFillColor, eclipse);
    reflectionTint.value.copy(clearReflectionTint).lerp(eclipseReflectionTint, eclipse)
      .lerp(polarReflectionTint, darkness).multiplyScalar(1 - .67 * darkness - .20 * eclipse * (1 - darkness));
    sky.color.copy(daySkyColor).lerp(copperSkyColor, eclipse);
    sky.groundColor.copy(dayGroundColor).lerp(copperGroundColor, eclipse);
    sun.intensity = THREE.MathUtils.lerp(3.32, 1.08, eclipse) * (1 - darkness);
    fill.intensity = THREE.MathUtils.lerp(0.66, 0.38, eclipse) * (1 - darkness);
    sky.intensity = THREE.MathUtils.lerp(THREE.MathUtils.lerp(1.03, 0.80, eclipse), 0.21, darkness);
    scene.fog.color.copy(dayFog).lerp(eclipseFog, eclipse).lerp(nightFog, darkness);
    const dustLight = tireDustMaterial.uniforms;
    dustLight.daylight.value = 1 - darkness;
    dustLight.litDust.value.copy(daylightDustColors[0]).lerp(eclipseDustColors[0], eclipse);
    dustLight.shadedDust.value.copy(daylightDustColors[1]).lerp(eclipseDustColors[1], eclipse);

    const visibilityLoss = Math.max(darkness, eclipse * 0.23);
    headbeam.intensity = 162 * visibilityLoss * visibilityLoss;
    beamOrigin.set(2.03, 0.54, 0);
    headbeam.position.copy(body.localToWorld(beamOrigin));
    const beamX = distance + 11;
    headbeam.target.position.set(beamX, getTrailHeight(beamX) + 0.15, getTrailCenter(beamX));
    for (const { light, offset } of roverSideLights) {
      light.intensity = 18.5 * darkness;
      body.localToWorld(light.position.copy(offset));
    }
  }

  const scatteringLights = [headbeam, ...saucerSearchlights];
  const scatterDirection = new THREE.Vector3();

  /** Fill the light shafts only where dust is being kicked up or drifting. */
  function updateVolumetricLighting(distance) {
    if (!frameEffects) return;
    const { scatterSources, scatterAims, scatterLamps, scatteringActive } = frameEffects.uniforms;
    const storm = getDustStormAt(distance);
    const rollingDust = ride.traction * THREE.MathUtils.smoothstep(Math.abs(state.speed), 1.3, 12);
    const age = meteorEvent?.impacted ? meteorEvent.elapsed - meteorFlightTime : Infinity;
    const impactDust = age < meteorDebrisTime
      ? getMeteorImpactProximity(distance, meteorEvent.target.x) * (1 - age / meteorDebrisTime)
      : 0;

    scatteringActive.value = false;
    for (const [index, light] of scatteringLights.entries()) {
      const isHeadlight = index === 0;
      const dust = isHeadlight
        ? .010 * rollingDust + .035 * storm + .025 * impactDust
        : .0055 + .024 * storm + .012 * impactDust;
      const density = dust * light.intensity / (isHeadlight ? 162 : 154);
      const source = scatterSources.value[index];
      source.w = 0;
      if (density < .0008) continue;
      const { position, color } = light;
      scatterDirection.subVectors(light.target.position, position).normalize();
      source.set(position.x, position.y, position.z, density);
      scatterAims.value[index].set(scatterDirection.x, scatterDirection.y, scatterDirection.z, Math.cos(light.angle));
      scatterLamps.value[index].set(color.r, color.g, color.b, index === 0 ? 18 : 26);
      scatteringActive.value = true;
    }
  }

  const explorerTemplate = createExplorer();
  const saucerTemplate = createFlyingSaucer();
  /**
   * Place an explorer or a saucer in the current chunk.
   * @param {THREE.Group} group - Chunk-local parent.
   * @param {number} index - World chunk index.
   * @param {number} start - Route distance of the chunk origin.
   * @returns {object|null} The encounter to animate, if present.
   */
  function createBackgroundEncounter(group, index, start) {
    const type = getEncounterType(index);
    if (type === 0) {
      const x = start + 26;
      const z = -4.65;
      const explorer = explorerTemplate.clone();
      const baseY = getRenderedGroundHeight(x, z, start);
      explorer.position.set(x - start, baseY, getTrailCenter(x) + z);
      explorer.rotation.y = -0.33;
      group.add(explorer);
      const rock = addMesh(rockGeometry, rockMaterial, group, x - start + 1.05,
        getRenderedGroundHeight(x + 1.05, z - 1.16, start) + 0.12, getTrailCenter(x + 1.05) + z - 1.16);
      rock.scale.set(0.71, 0.49, 0.69);
      return { explorer, head: explorer.getObjectByName('explorer-head'),
        arm: explorer.getObjectByName('explorer-wave'), baseY, x };
    }
    if (type === 1 || type === 4) {
      const x = start + 43;
      const z = type === 1 ? -17 : 24;
      const saucer = saucerTemplate.clone();
      const baseY = getGroundHeight(x, z) + 9.5;
      saucer.position.set(x - start, baseY, getTrailCenter(x) + z);
      saucer.rotation.z = 0.09;
      saucer.scale.setScalar(0.80);
      group.add(saucer);
      return { saucer, z, x, baseY };
    }
    return null;
  }

  const tracksPlaque = createMissionPlaque('APOLLO 15', 'LUNAR ROVER TRACKS  /  1971');
  const oldTrackSurface = createSurfaceMaterial(0xffffff, {
    vertexColors: true, roughness: 1, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1
  });

  /**
   * Lay two weathered tracks and a historical marker over the existing terrain.
   * @param {THREE.Group} group - Chunk-local parent.
   * @param {number} start - Chunk origin in meters.
   * @returns {THREE.BufferGeometry|null} The track strip generated in this chunk.
   */
  function populateApolloTracks(group, start) {
    if (apolloTrackDistance < start || apolloTrackDistance >= start + chunkLength) return null;
    const positions = [], colors = [], indices = [];
    const segments = 148;
    const widths = [-0.31, -0.194, 0, 0.194, 0.31];
    for (const trackOffset of [-0.92, 0.92]) {
      const first = positions.length / 3;
      for (let row = 0; row <= segments; row++) {
        const t = row / segments;
        const x = apolloTrackDistance - 24 + 50 * t;
        const bend = getTrailCenter(x);
        const lane = 4.30 + 1.46 * Math.sin(t * Math.PI) + 0.46 * t + trackOffset;
        const fade = THREE.MathUtils.smoothstep(t, 0, 0.12)
          * (1 - THREE.MathUtils.smoothstep(t, 0.81, 1));
        for (const [column, lateral] of widths.entries()) {
          const z = lane + lateral;
          const groundY = getRenderedGroundHeight(x, z, start);
          const tread = Math.cos(row * 2.1 + Math.abs(lateral) * 8.5);
          const shade = 0.14 + 0.058 * tread + 0.026 * terrainNoise(x / 4.3, z / 2.2);
          const edge = 1 - THREE.MathUtils.smoothstep(Math.abs(lateral), 0.12, 0.31);
          positions.push(x - start, groundY + 0.042, bend + z);
          colors.push(shade, shade * 0.97, shade * 1.04, fade * edge * 0.83);
          if (row === segments || column === widths.length - 1) continue;
          const a = first + row * widths.length + column;
          const b = a + widths.length;
          indices.push(a, a + 1, b, a + 1, b + 1, b);
        }
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const tracks = addMesh(geometry, oldTrackSurface, group);
    tracks.receiveShadow = true;

    const marker = tracksPlaque.clone();
    const x = apolloTrackDistance, z = -4.6;
    marker.position.set(x - start, getRenderedGroundHeight(x, z, start), getTrailCenter(x) + z);
    marker.rotation.y = -0.14;
    group.add(marker);
    return geometry;
  }

  /**
   * Stream the nearby terrain and dispose GPU resources as chunks leave view.
   */
  function updateWorldChunks() {
    const current = Math.floor(state.distance / chunkLength);
    if (current === activeChunk) return;
    activeChunk = current;
    for (const [index, chunk] of chunks) {
      if (index >= current - 1 && index <= current + 5) {
        for (const rockBatch of chunk.rocks) rockBatch.castShadow = Math.abs(index - current) <= 1;
        continue;
      }
      scene.remove(chunk.group);
      chunk.terrain.dispose();
      chunk.tracks?.dispose();
      chunk.rocks.forEach((batch) => batch.dispose());
      chunks.delete(index);
    }
    for (let index = current - 1; index <= current + 5; index++) {
      if (chunks.has(index)) continue;
      const start = index * chunkLength;
      const group = new THREE.Group();
      group.position.x = start;
      const terrain = createTerrainChunk(group, start);
      const rocks = createChunkRocks(group, start, index);
      const encounter = createBackgroundEncounter(group, index, start);
      populateMissionSite(group, getMissionSiteForChunk(index), start);
      const tracks = populateApolloTracks(group, start);
      scene.add(group);
      chunks.set(index, { group, terrain, rocks, encounter, tracks });
    }
  }

  const meteorFlightTime = 1.70;
  const meteorDebrisTime = 6.3;
  let meteorEvent = null;

  const meteorCore = new THREE.Group();
  addMesh(new THREE.IcosahedronGeometry(0.71, 1),
    createSurfaceMaterial(0x412b23, { emissive: 0xcc4319, emissiveIntensity: 0.72, roughness: 0.88 }), meteorCore);
  const meteorFragments = [];
  const meteorTail = Array.from({ length: 18 }, (_, index) => {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: haloMap, color: index < 4 ? 0xffd996 : 0xff7740, transparent: true,
      blending: THREE.AdditiveBlending, depthWrite: false
    }));
    sprite.visible = false;
    scene.add(sprite);
    return sprite;
  });
  const meteorLight = new THREE.PointLight(0xffae73, 0, 35, 1.6);
  meteorCore.visible = false;
  scene.add(meteorCore, meteorLight);

  /** Load the offline Blender meteor and a reusable pool of impact fragments. */
  function loadBlenderMeteor() {
    if (!meteorAsset?.glb || typeof THREE.GLTFLoader !== 'function') return;
    const bytes = Uint8Array.from(atob(meteorAsset.glb), (char) => char.charCodeAt(0));
    new THREE.GLTFLoader().parse(bytes.buffer, '', ({ scene: model }) => {
      const core = model.getObjectByName('MeteorCore');
      const fragments = [0, 1, 2].map((index) => model.getObjectByName('MeteorFragment' + index));
      if (!core || fragments.some((part) => !part)) {
        console.warn('The Blender meteor is missing a rock or fragment.');
        return;
      }
      meteorCore.clear();
      const rock = mountBlenderPart(core, meteorCore);
      rock.scale.setScalar(0.86);
      for (let i = 0; i < 15; i++) {
        const fragment = new THREE.Group();
        mountBlenderPart(fragments[i % fragments.length], fragment);
        fragment.visible = false;
        scene.add(fragment);
        meteorFragments.push(fragment);
      }
      game.dataset.meteorModel = 'blender';
    }, (error) => console.warn('The Blender meteor could not be loaded.', error));
  }

  const meteorParticleCount = 144;
  const meteorDebrisGeometry = new THREE.BufferGeometry();
  const meteorDebrisPositions = new THREE.BufferAttribute(new Float32Array(meteorParticleCount * 3), 3);
  const meteorDebrisStyle = new THREE.BufferAttribute(new Float32Array(meteorParticleCount * 3), 3);
  meteorDebrisPositions.setUsage(THREE.DynamicDrawUsage);
  meteorDebrisStyle.setUsage(THREE.DynamicDrawUsage);
  meteorDebrisGeometry.setAttribute('position', meteorDebrisPositions);
  meteorDebrisGeometry.setAttribute('particleStyle', meteorDebrisStyle);
  const meteorDebris = new THREE.Points(meteorDebrisGeometry, new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { pixelRatio: { value: renderer.getPixelRatio() } },
    vertexShader: `
      attribute vec3 particleStyle;
      uniform float pixelRatio;
      varying vec2 style;
      void main() {
        style = particleStyle.xy;
        vec4 view = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * view;
        gl_PointSize = clamp(particleStyle.z * pixelRatio / max(1.0, -view.z), 1.0, 156.0);
      }`,
    fragmentShader: `
      varying vec2 style;
      void main() {
        vec2 uv = gl_PointCoord - vec2(0.5);
        float radius = length(uv * vec2(1.0, mix(1.16, 1.45, style.x)));
        float dustyEdge = radius + 0.035 * sin(23.0 * uv.x) * cos(19.0 * uv.y);
        float density = 1.0 - smoothstep(0.12, 0.49, mix(dustyEdge, radius, style.x));
        vec3 color = mix(vec3(0.34, 0.27, 0.24), vec3(1.0, 0.23 + 0.48 * density, 0.055), style.x);
        gl_FragColor = vec4(color, density * density * style.y);
        #include <colorspace_fragment>
      }`
  }));
  meteorDebris.visible = false;
  meteorDebris.frustumCulled = false;
  scene.add(meteorDebris);

  /**
   * Reload terrain and rocks only in the chunks touched by a new or reset crater.
   * @param {{x:number,radius:number}} crater - Impact footprint.
   */
  function refreshMeteorTerrain(crater) {
    const reach = crater.radius * 1.18 + 0.72;
    const first = Math.floor((crater.x - reach) / chunkLength);
    const last = Math.floor((crater.x + reach) / chunkLength);
    for (let index = first; index <= last; index++) {
      const chunk = chunks.get(index);
      if (!chunk) continue;
      const { group, terrain, rocks } = chunk;
      group.children.find((mesh) => mesh.geometry === terrain)?.removeFromParent();
      terrain.dispose();
      for (const batch of rocks) {
        batch.removeFromParent();
        batch.dispose();
      }
      chunk.terrain = createTerrainChunk(group, index * chunkLength);
      chunk.rocks = createChunkRocks(group, index * chunkLength, index);
    }
  }

  /**
   * Show one meteor falling near the route at a time.
   * @param {number} region - Index of the current stretch of terrain.
   * @param {number} x - World X position of the strike.
   */
  function beginMeteorStrike(region, x) {
    const nearLandmark = missionSites.some((site) => Math.abs(site.x - x) < 40);
    const nearOldTracks = Math.abs(apolloTrackDistance - x) < 40;
    const side = nearOldTracks || (!nearLandmark && getPolarShadow(x) > 0.86) ? -1 : 1;
    const lateral = side * (9.15 + 1.35 * terrainCell(region, 622));
    const z = getTrailCenter(x) + lateral;
    const y = getGroundHeight(x, lateral);
    const radius = 5.7 + 1.2 * terrainCell(region, 611);
    meteorEvent = {
      region, crater: { x, z, radius, depth: radius * 0.31, rim: radius * 0.12 },
      target: new THREE.Vector3(x, y, z),
      entry: new THREE.Vector3(x - 13.0, y + 29, z - 24.0),
      elapsed: 0, impacted: false,
      approachSound: playSoundEffect('meteorApproach', radioVoice ? 0.33 : 0.64), impactSound: null
    };
  }

  /**
   * Draw the incoming hot rock and its trail along the approach vector.
   * @param {object} event - Current meteor and animation time.
   */
  function drawMeteorApproach(event) {
    if (reducedMotion) return;
    const t = event.elapsed / meteorFlightTime;
    meteorCore.visible = true;
    meteorCore.position.lerpVectors(event.entry, event.target, t);
    meteorCore.rotation.set(event.elapsed * 4.2, event.elapsed * 6.4, event.elapsed * 3.1);
    meteorLight.position.copy(meteorCore.position);
    meteorLight.intensity = 15 * t;
    for (const [i, sprite] of meteorTail.entries()) {
      const lag = i * 0.014;
      sprite.visible = t > lag;
      if (!sprite.visible) continue;
      sprite.position.lerpVectors(event.entry, event.target, t - lag);
      sprite.position.x += i * Math.sin(i * 11.5 + t * 9.0) * 0.049;
      sprite.position.z += i * Math.cos(i * 9.6 - t * 7.0) * 0.064;
      sprite.scale.setScalar(1.63 + i * 0.23);
      sprite.material.opacity = (0.58 - 0.025 * i) * Math.sin(Math.PI * (0.28 + 0.65 * i / meteorTail.length));
    }
  }

  /**
   * Eject hot fragments and a brief cloud from the point of contact.
   * @param {object} event - Current meteor and elapsed time.
   */
  function drawMeteorDebris(event) {
    if (reducedMotion) return;
    const t = event.elapsed - meteorFlightTime;
    const spot = event.target;
    meteorDebris.visible = true;
    meteorLight.position.set(spot.x, spot.y + 2.0, spot.z);
    meteorLight.intensity = 225 * Math.exp(-t * 4.2);
    for (let i = 0; i < meteorParticleCount; i++) {
      const hot = i < 51;
      const angle = Math.PI * 2 * terrainCell(i, event.region + 770);
      const spread = terrainCell(i, event.region + 997);
      const power = terrainCell(i, event.region + 451);
      const speed = hot ? 3.0 + 7.5 * spread : 2.5 + 4.2 * spread;
      const upward = hot ? 3.9 + 9.6 * power : 2.5 + 5.6 * power;
      const life = hot ? 0.46 + 1.8 * power : 3.25 + 3.0 * power;
      const decay = Math.max(0, 1 - t / life);
      const horizontal = speed * t * (hot ? 1 : 1 / (1 + 0.38 * t));
      const vertical = hot
        ? Math.max(0, upward * t - 2.7 * t * t)
        : Math.max(0.1, upward * t / (1 + 0.42 * t) - 0.25 * t * t);
      const startRadius = hot ? 0.40 * spread : 0.54 + 1.14 * spread;
      const x = spot.x + Math.cos(angle) * (startRadius + horizontal);
      const z = spot.z + Math.sin(angle) * (startRadius + horizontal);
      meteorDebrisPositions.setXYZ(i, x, spot.y + 0.10 + vertical, z);
      const fragment = meteorFragments[i];
      if (fragment) {
        const ground = getGroundHeight(x, z - getTrailCenter(x));
        fragment.visible = decay > 0 && (vertical > 0 || t < 0.22);
        fragment.position.set(x, Math.max(ground + 0.18, spot.y + vertical), z);
        fragment.rotation.set(angle + t * (2.8 + power), t * (3.3 + spread), angle * 0.5 + t * 2.1);
        fragment.scale.setScalar(0.13 + power * 0.25);
      }
      const dustFade = 1 - THREE.MathUtils.smoothstep(t, 0.58, life);
      const opacity = hot ? decay * 0.96 : 0.29 * THREE.MathUtils.smoothstep(t, 0, 0.31) * dustFade * dustFade;
      const size = hot ? 90 + 92 * spread : 590 + 710 * power + 310 * t;
      meteorDebrisStyle.setXYZ(i, hot ? 1 : 0, opacity, size);
    }
    meteorDebrisPositions.needsUpdate = true;
    meteorDebrisStyle.needsUpdate = true;
  }

  function hideMeteorVisuals() {
    meteorCore.visible = false;
    meteorDebris.visible = false;
    meteorLight.intensity = 0;
    for (const sprite of meteorTail) sprite.visible = false;
    for (const fragment of meteorFragments) fragment.visible = false;
  }

  /** Clear impact craters and any unfinished strike when restarting. */
  function resetMeteorStrikes() {
    meteorEvent?.approachSound?.stop();
    meteorEvent?.impactSound?.stop();
    meteorEvent = null;
    hideMeteorVisuals();
    const formerCraters = [...meteorCraters.values()];
    meteorCraters.clear();
    formerCraters.forEach(refreshMeteorTerrain);
  }

  /**
   * Share the distance falloff between camera shake and impact vibration.
   * @param {number} roverX - Rover position along the route.
   * @param {number} impactX - Impact position along the route.
   * @returns {number} Impact proximity from 0 to 1.
   */
  function getMeteorImpactProximity(roverX, impactX) {
    return 1 - THREE.MathUtils.smoothstep(Math.abs(roverX - impactX), 16, 48);
  }

  /**
   * Time the approach, ground impact, and crater formation with gameplay.
   * @param {number} dt - Elapsed frame time in seconds.
   * @param {number} now - Animation clock in milliseconds.
   */
  function updateMeteorStrike(dt, now) {
    if (!meteorEvent) {
      if (!hasStarted || state.result || state.speed <= 0) return;
      const region = Math.floor(state.distance / meteorRegionLength);
      if (meteorCraters.has(region)) return;
      const x = region * meteorRegionLength + (region === 0 ? 87 : 62 + 51 * terrainCell(region, 102));
      const lead = 8 + Math.min(13, state.speed * 0.82);
      if (state.distance < x - lead || state.distance > x + 3) return;
      beginMeteorStrike(region, x);
    }
    const event = meteorEvent;
    event.elapsed += dt;
    if (event.elapsed < meteorFlightTime) {
      drawMeteorApproach(event);
      return;
    }
    if (!event.impacted) {
      event.impacted = true;
      trackGameEvent('meteor_impact', { distance_m: Math.floor(state.distance) });
      hideMeteorVisuals();
      meteorCraters.set(event.region, event.crater);
      refreshMeteorTerrain(event.crater);
      event.impactSound = playSoundEffect('meteorImpact', radioVoice ? 0.54 : 0.86);
      const proximity = getMeteorImpactProximity(state.distance, event.target.x);
      if (proximity > 0.08) {
        const thump = Math.round(65 + 90 * proximity);
        const rumble = Math.round(30 + 46 * proximity);
        const tail = Math.round(18 + 24 * proximity);
        playHaptic([thump, 42, rumble, 40, tail], true);
      }
      if (!state.result && state.battery > 0) {
        noticeUntil = now + 2700;
        setHudMessage('Meteor impact · fresh crater');
      }
    }
    if (event.elapsed < meteorFlightTime + meteorDebrisTime) {
      drawMeteorDebris(event);
    } else {
      hideMeteorVisuals();
      meteorEvent = null;
    }
  }

  /**
   * Animate explorer waves and saucer motion.
   * @param {number} seconds - Elapsed render clock in seconds.
   */
  function animateEncounters(seconds) {
    for (const { encounter } of chunks.values()) {
      if (!encounter || reducedMotion) continue;
      if (encounter.explorer) {
        const approach = state.distance - encounter.x;
        const near = 1 - THREE.MathUtils.smoothstep(Math.abs(approach), 4, 15);
        encounter.head.rotation.y = 0.18 + THREE.MathUtils.clamp(approach * 0.031, -0.33, 0.49);
        encounter.head.rotation.z = 0.032 * Math.sin(seconds * 1.95);
        encounter.arm.rotation.z = 0.39 + near * (1.74 + 0.25 * Math.sin(seconds * 5.8));
        encounter.explorer.position.y = encounter.baseY + 0.022 * Math.abs(Math.sin(seconds * 2.3));
      }
      if (encounter.saucer) {
        encounter.saucer.position.y = encounter.baseY + Math.sin(seconds * 0.95 + encounter.x) * 0.72;
        encounter.saucer.position.z = getTrailCenter(encounter.x) + encounter.z + 2.4 * Math.sin(seconds * 0.29 + encounter.x);
        encounter.saucer.rotation.y = seconds * 0.62;
      }
    }
  }

  /**
   * Read the newest held input, giving the keyboard priority over touch.
   * @returns {-1|0|1} Reverse, coast, or forward.
   */
  function getDriveDirection() {
    if (state.result) return 0;
    let direction = 0;
    for (const held of drivePointers.values()) direction = held;
    for (const held of driveKeys.values()) direction = held;
    return direction;
  }

  function syncThrottleIndicator() {
    const direction = getDriveDirection();
    for (const [button, pedalDirection] of driveButtons) {
      button.classList.toggle('pressed', direction === pedalDirection);
    }
  }

  function setDriveControlsDisabled(disabled) {
    for (const button of driveButtons.keys()) button.disabled = disabled;
  }

  /**
   * Switch between the introduction and compact driving layout.
   * @param {boolean} started - Whether a run has started.
   * @param {string} [inputMethod] - The input that started the run.
   */
  function setRunPresentation(started, inputMethod) {
    if (started === hasStarted) return;
    hasStarted = started;
    if (started) trackGameEvent('game_start', { input_method: inputMethod });
    if (started && driveButtons.has(document.activeElement)) game.focus({ preventScroll: true });
    game.classList.toggle('has-started', started);
    throttle.hidden = started;
  }

  /**
   * Find the browser's active fullscreen element, including older Safari.
   * @returns {Element|null} The current fullscreen element.
   */
  function getFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  /**
   * @returns {boolean} Whether the browser exposes a fullscreen request.
   */
  function isFullscreenAvailable() {
    return Boolean((game.requestFullscreen && document.fullscreenEnabled !== false)
      || (game.webkitRequestFullscreen && document.webkitFullscreenEnabled));
  }

  /** Match the button to the actual fullscreen state, including browser exits. */
  function updateFullscreenButton() {
    const active = getFullscreenElement() === game;
    const available = active || isFullscreenAvailable();
    const label = active ? 'Exit fullscreen' : available ? 'Enter fullscreen' : 'Fullscreen unavailable';
    fullscreenButton.disabled = !available;
    fullscreenButton.dataset.active = String(active);
    fullscreenButton.setAttribute('aria-label', label);
    fullscreenButton.title = label;
  }

  /**
   * @param {Function} onFailure - Handler for a refused fullscreen request.
   */
  function requestGameFullscreen(onFailure) {
    if (getFullscreenElement() || !isFullscreenAvailable()) return;
    try {
      if (game.requestFullscreen && document.fullscreenEnabled !== false) {
        game.requestFullscreen({ navigationUI: 'hide' }).catch(onFailure);
      } else {
        game.webkitRequestFullscreen();
      }
    } catch {
      onFailure();
    }
  }

  function toggleGameFullscreen() {
    if (getFullscreenElement() !== game) {
      requestGameFullscreen(() => {
        noticeUntil = performance.now() + 2800;
        setHudMessage('Fullscreen is unavailable in this browser window.');
        updateFullscreenButton();
      });
      return;
    }
    try {
      if (document.fullscreenElement === game && document.exitFullscreen) {
        document.exitFullscreen().catch(updateFullscreenButton);
      } else {
        document.webkitExitFullscreen?.();
      }
    } catch {
      updateFullscreenButton();
    }
  }

  fullscreenButton.addEventListener('click', () => {
    if (settingsDialog.open) settingsDialog.close();
    toggleGameFullscreen();
  });
  document.addEventListener('fullscreenchange', updateFullscreenButton);
  document.addEventListener('webkitfullscreenchange', updateFullscreenButton);
  updateFullscreenButton();

  /**
   * Release keyboard input and all captured touch or mouse input.
   */
  function releaseDriveInputs() {
    stopHaptics();
    driveKeys.clear();
    for (const pointerId of drivePointers.keys()) {
      if (game.hasPointerCapture(pointerId)) game.releasePointerCapture(pointerId);
    }
    drivePointers.clear();
    firstTouchPedal = null;
    game.classList.remove('touch-pedal-held');
    syncThrottleIndicator();
  }

  function getGameMidpointX() {
    const bounds = game.getBoundingClientRect();
    return bounds.left + bounds.width * 0.5;
  }

  // Safari can require the native touch release to start audible playback.
  for (const type of ['touchstart', 'pointerup', 'touchend', 'click']) {
    window.addEventListener(type, unlockAudioFromGesture, { capture: true, passive: true });
  }

  // Cancel Safari's native tap feedback for driving touches before it paints.
  game.addEventListener('touchstart', (event) => {
    if (settingsDialog.open || !touchLayout.matches || !running || state.result || !(event.target instanceof Element)) return;
    const control = event.target.closest('button, a');
    if (!control || driveButtons.has(control)) event.preventDefault();
  }, { passive: false });

  // Pointer and keyboard controls.
  game.addEventListener('pointerdown', (event) => {
    if (settingsDialog.open || !running || state.result || drivePointers.has(event.pointerId) || event.button !== 0) return;
    const control = event.target instanceof Element ? event.target.closest('button, a') : null;
    if (control && !driveButtons.has(control)) return;
    event.preventDefault();
    unlockAudioFromGesture(event);
    const touch = event.pointerType === 'touch';
    const splitScreen = touch || touchLayout.matches;
    const direction = driveButtons.get(control) ?? (splitScreen && event.clientX < getGameMidpointX() ? -1 : 1);
    drivePointers.set(event.pointerId, direction);
    if (!hasStarted && touch && (control === touchForward || control === touchReverse)) {
      // Keep the original hit target in place until the first hold ends.
      firstTouchPedal = event.pointerId;
      game.classList.add('touch-pedal-held');
    }
    if (!touch) game.setPointerCapture(event.pointerId);
    const inputMethod = event.pointerType || 'mouse';
    if (event.isTrusted) {
      trackGameEvent('game_click', {
        control: control?.id || (direction < 0 ? 'reverse_zone' : 'drive_zone'),
        input_method: inputMethod
      });
    }
    setRunPresentation(true, inputMethod);
    syncThrottleIndicator();
  });

  game.addEventListener('pointermove', (event) => {
    const heldDirection = drivePointers.get(event.pointerId);
    if (!heldDirection || (event.pointerType !== 'touch' && !touchLayout.matches)) return;
    const offset = event.clientX - getGameMidpointX();
    // Ignore small movements at the split so a resting thumb does not shift gears.
    if (Math.abs(offset) <= 10 || Math.sign(offset) === heldDirection) return;
    drivePointers.delete(event.pointerId);
    drivePointers.set(event.pointerId, Math.sign(offset));
    syncThrottleIndicator();
  });

  /** @param {PointerEvent} event - Pointer release, cancellation, or capture loss. */
  function handlePointerRelease(event) {
    if (!drivePointers.delete(event.pointerId)) return;
    syncThrottleIndicator();
    if (event.pointerId !== firstTouchPedal) return;
    requestAnimationFrame(() => {
      if (event.pointerId !== firstTouchPedal) return;
      firstTouchPedal = null;
      game.classList.remove('touch-pedal-held');
    });
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    game.addEventListener(name, handlePointerRelease);
  }
  /**
   * Return pointer users to the driving area after they use an HUD button.
   * Keyboard-generated clicks leave focus on the control for Tab navigation.
   * @param {MouseEvent} event - The button click.
   */
  function restoreDrivingFocus(event) {
    if (settingsDialog.open || event.detail === 0 || state.result || !(event.target instanceof Element)) return;
    const button = event.target.closest('button');
    if (button && !driveButtons.has(button) && !button.disabled) {
      game.focus({ preventScroll: true });
    }
  }

  game.addEventListener('click', restoreDrivingFocus);

  game.addEventListener('click', (event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const control = event.target.closest('button, a');
    if (!control || driveButtons.has(control)) return;
    const label = control.dataset.analyticsControl || control.id;
    if (label) {
      const inputMethod = event.detail === 0 ? 'keyboard' : event.pointerType || (touchLayout.matches ? 'touch' : 'mouse');
      trackGameEvent('game_click', { control: label, input_method: inputMethod });
    }
  }, { capture: true });

  window.addEventListener('keydown', (event) => {
    if (settingsDialog.open || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.code === 'KeyR' && !event.repeat) resetRun();
    if (event.code === 'KeyC' && !event.repeat) toggleCameraView();
    if (event.code === 'KeyM' && !event.repeat) toggleMasterMute();
    const activationKey = event.code === 'Space' || event.code === 'Enter';
    const control = event.target instanceof Element ? event.target.closest('button, a') : null;
    const pedalDirection = activationKey ? driveButtons.get(control) : undefined;
    if (!running || state.result || (activationKey && control && !pedalDirection)) return;
    const direction = pedalDirection ?? driveKeyDirections[event.code];
    if (direction !== 1 && direction !== -1) return;
    event.preventDefault();
    if (!driveKeys.has(event.code)) {
      unlockAudioFromGesture(event);
      driveKeys.set(event.code, direction);
      if (event.isTrusted) {
        trackGameEvent('game_click', {
          control: pedalDirection ? control.id : (direction < 0 ? 'reverse_keys' : 'drive_keys'),
          input_method: 'keyboard'
        });
      }
    }
    setRunPresentation(true, 'keyboard');
    syncThrottleIndicator();
  });
  window.addEventListener('keyup', (event) => {
    if (driveKeys.delete(event.code)) syncThrottleIndicator();
  });
  window.addEventListener('blur', releaseDriveInputs);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (frameEffects) frameEffects.historyReady = false;
      averageFrameTime = 16.7;
      slowFrameTime = fastFrameTime = 0;
      graphicsWarmupUntil = performance.now() + 1600;
      saveDistanceRecord(true);
      reportScore('page_hidden');
      releaseDriveInputs();
      applyMasterMute();
    } else {
      initializeAudio();
    }
  });
  getGameElement('reset').addEventListener('click', resetRun);
  getGameElement('retry').addEventListener('click', resetRun);

  settingsButton.addEventListener('click', () => {
    releaseDriveInputs();
    settingsDialog.showModal();
    settingsButton.setAttribute('aria-expanded', 'true');
  });
  getGameElement('close-settings').addEventListener('click', () => settingsDialog.close());
  settingsDialog.addEventListener('click', (event) => {
    if (event.target !== settingsDialog) return;
    settingsDialog.close();
    game.focus({ preventScroll: true });
  });
  settingsDialog.addEventListener('close', () => {
    settingsButton.setAttribute('aria-expanded', 'false');
  });

  graphicsSelect.addEventListener('change', () => {
    const selection = graphicsSelect.value;
    if (!graphicsPresets.has(selection) || selection === graphicsQuality) return;

    graphicsQuality = selection;
    graphicsTier = graphicsPresets.get(selection) ?? (touchLayout.matches ? 1 : 0);
    averageFrameTime = 16.7;
    slowFrameTime = fastFrameTime = 0;
    lastGraphicsUpgrade = -Infinity;
    graphicsRetryAfter = 0;
    graphicsWarmupUntil = performance.now() + 1600;
    applyGraphicsBudget();

    try {
      localStorage.setItem(graphicsPreferenceKey, selection);
    } catch {
      // The selected quality still applies to this visit.
    }
  });

  motionBlurControl.addEventListener('change', () => {
    motionBlurEnabled = motionBlurControl.checked;
    if (frameEffects) frameEffects.historyReady = false;
    try {
      localStorage.setItem(motionBlurPreferenceKey, String(motionBlurEnabled));
    } catch {
      // The selected setting still applies to this visit.
    }
  });

  function resizeGameViewport() {
    const width = game.clientWidth;
    const screenHeight = game.clientHeight;
    camera.aspect = width / screenHeight;
    const portrait = camera.aspect < 0.82;
    camera.fov = getDrivingFieldOfView(portrait);
    camera.zoom = touchLayout.matches ? 0.52 : 1;
    camera.updateProjectionMatrix();
    applyGraphicsBudget();
  }
  new ResizeObserver(resizeGameViewport).observe(game);
  touchLayout.addEventListener('change', resizeGameViewport);
  resizeGameViewport();

  /**
   * Update the status line only when the displayed message changes.
   * @param {string} message - HUD status text.
   */
  function setHudMessage(message) {
    const status = getGameElement('status');
    if (status.textContent !== message) status.textContent = message;
  }

  function finishRun() {
    saveDistanceRecord(true);
    reportRunEnd('battery_depleted');
    state.result = 'empty';
    if (settingsDialog.open) settingsDialog.close();
    stopRadioMessage();
    state.speed = 0;
    ride.motor = 0;
    wheelMotion.slip = 0;
    releaseDriveInputs();
    updateAudioMix();
    hud.inert = true;
    getGameElement('result-distance').textContent = formatDistance(runPeakDistance);
    getGameElement('result-best-distance').textContent = formatDistance(bestDistance);
    getGameElement('result-pack-count').textContent = state.count.toLocaleString();
    getGameElement('result').hidden = false;
    getGameElement('retry').focus({ preventScroll: true });
  }

  function resetRun() {
    lastSunShadow = -Infinity;
    if (frameEffects) frameEffects.historyReady = false;
    if (dockReflection) dockReflection.lastDraw = -Infinity;
    saveDistanceRecord(true);
    reportRunEnd('restart');
    const moveFocus = state.result || document.activeElement === getGameElement('reset');
    if (settingsDialog.open) settingsDialog.close();
    releaseDriveInputs();
    setRunPresentation(false);
    stopRadioMessage();
    lastSouthPoleWarning = -1;
    lastEclipseBriefing = -1;
    heardMissionBriefings.clear();
    fullRoverAirtime = 0;
    lowGravityAfter = 0;
    gravityCall = 'ready';
    apolloTracksCall = 'ready';
    Object.assign(state, { distance: 0, speed: 0, battery: 76, count: 0, result: null });
    runPeakDistance = 0;
    reportedRunScore = 0;
    Object.assign(wheelMotion, { direction: 0, shiftTime: 0, slip: 0, angle: 0 });
    Object.assign(antennaMotion, { angle: 0, velocity: 0 });
    resetSuspension();
    resetDustParticles();
    resetLandingTracks();
    resetMeteorStrikes();
    resetWindshieldWipers();
    clearBatteryPickup();
    rearBatteryMount.clear();
    for (const cargo of roofCargo) {
      cargo.lift = 0;
      cargo.velocity = 0;
      cargo.tilt = 0;
    }
    for (const axle of support) axle.airtime = 0;
    updateAudioMix();
    depleted = false;
    noticeUntil = 0;
    positionBatteryBeacons();
    updateWorldChunks();
    hud.inert = false;
    getGameElement('result').hidden = true;
    setHudMessage('Collect battery packs along the ridge.');
    updateHud();
    if (moveFocus) (touchLayout.matches ? touchForward : throttle).focus({ preventScroll: true });
  }

  /**
   * Integrate signed motion while making rolling resistance oppose either direction.
   * Static resistance holds a stopped rover on a level or very shallow grade.
   * @param {number} speed - Signed speed in meters per second.
   * @param {number} force - Signed drive and slope acceleration before resistance.
   * @param {number} resistance - Acceleration lost to rolling resistance.
   * @param {number} dt - Step duration in seconds.
   * @returns {number} Updated signed speed.
   */
  function integrateTrailVelocity(speed, force, resistance, dt) {
    const fromRest = Math.sign(force) * Math.max(0, Math.abs(force) - resistance);
    if (speed === 0) return fromRest * dt;
    const acceleration = force - Math.sign(speed) * resistance;
    const projected = speed + acceleration * dt;
    if (Math.sign(speed) * projected >= 0) return projected;
    // If this step crosses zero, apply the static threshold for the remaining time.
    const remaining = Math.max(0, dt + speed / acceleration);
    return fromRest * remaining;
  }

  /**
   * Bleed off horizontal speed during a coast, including when no tires are in contact.
   * @param {number} speed - Signed speed in meters per second.
   * @param {number} slopePull - Signed acceleration from the suspension contacts.
   * @param {number} drag - Resistance from the suspension contacts.
   * @param {number} dt - Simulation step in seconds.
   * @returns {number} Signed speed after slowing without crossing zero.
   */
  function getCoastingSpeed(speed, slopePull, drag, dt) {
    const direction = Math.sign(speed);
    const coastBrake = 0.38 + 0.008 * speed * speed;
    const deceleration = Math.max(coastBrake, drag - direction * slopePull);
    return direction * Math.max(0, Math.abs(speed) - deceleration * dt);
  }

  /**
   * Roll with the ground during normal driving and briefly spin toward the new direction on a reversal.
   * @param {number} dt - Simulation step in seconds.
   * @param {number} direction - Powered direction requested this step.
   * @param {number} travel - Signed distance the rover moved.
   * @param {number} previousSpeed - Signed speed at the start of the step.
   */
  function updateWheelSpin(dt, direction, travel, previousSpeed) {
    if (direction && direction !== wheelMotion.direction) {
      if (wheelMotion.direction || previousSpeed * direction < -0.6) {
        wheelMotion.shiftTime = 0.48;
        if (ride.traction > 0.08) playHaptic(tireSpinHapticPattern);
      }
      wheelMotion.direction = direction;
    }
    wheelMotion.shiftTime = Math.max(0, wheelMotion.shiftTime - dt * (direction ? 1 : 3));
    wheelMotion.slip = THREE.MathUtils.smoothstep(wheelMotion.shiftTime, 0, 0.48);
    const treadTravel = THREE.MathUtils.lerp(travel, wheelMotion.direction * 10.5 * dt, wheelMotion.slip);
    wheelMotion.angle = (wheelMotion.angle - treadTravel / wheelRadius) % (2 * Math.PI);
  }

  /**
   * Advance the fixed-step driving simulation, battery, and pickups.
   * @param {number} dt - Simulation step in seconds.
   * @param {number} now - Animation clock in milliseconds.
   * @param {number} audioDelay - Landing-audio offset within the frame, in seconds.
   */
  function advanceSimulation(dt, now, audioDelay) {
    if (state.result) return;
    state.battery = Math.max(0, state.battery - standbyDrain * dt);
    const direction = state.battery > 0 ? getDriveDirection() : 0;
    const powered = direction !== 0;
    const previousSpeed = state.speed;
    const braking = direction * previousSpeed < 0;
    if (ride.motor * direction < 0) ride.motor = 0;
    const motorResponse = powered && !braking ? 0.21 : 0.085;
    ride.motor += (direction - ride.motor) * (1 - Math.exp(-dt / motorResponse));
    const grade = getTrailGrade(state.distance);
    const looseDust = ride.looseDust;
    const drivenSpeed = Math.max(0, previousSpeed * Math.sign(ride.motor));
    const torque = Math.max(0, 4.95 - drivenSpeed * (ride.motor < 0 ? 0.52 : 0.064));
    const driveForce = ride.motor * torque * ride.traction * (1 - 0.16 * looseDust) * (1 - 0.20 * wheelMotion.slip);
    const contact = ride.traction;
    const staticResistance = (0.39 + 0.31 * looseDust) * contact;
    const drag = staticResistance + 0.0105 * state.speed * state.speed * contact * contact;
    const slopePull = ride.slopePull;
    if (powered) {
      const nextSpeed = integrateTrailVelocity(previousSpeed, driveForce + slopePull, drag, dt);
      state.speed = THREE.MathUtils.clamp(nextSpeed, -16, 16);
    } else {
      state.speed = getCoastingSpeed(previousSpeed, slopePull, drag, dt);
    }
    const priorDistance = state.distance;
    const delta = (previousSpeed + state.speed) * 0.5 * dt;
    state.distance = Math.max(0, state.distance + delta);
    if (state.distance === 0 && state.speed < 0) state.speed = 0;
    const travel = state.distance - priorDistance;
    runPeakDistance = Math.max(runPeakDistance, state.distance);
    updateWheelSpin(dt, direction, travel, previousSpeed);
    if (powered) {
      const uphillGrade = Math.max(0, grade * (Math.sign(travel) || direction));
      const load = 0.47 + 0.23 * uphillGrade + 0.012 * Math.abs(state.speed)
        + 0.135 * getDifficultyAt(state.distance) + 0.11 * looseDust;
      state.battery = Math.max(0, state.battery - Math.abs(ride.motor) * (0.21 * dt + Math.abs(travel) * load));
    }
    const priorVerticalSpeed = ride.verticalSpeed;
    const priorPitchSpeed = ride.pitchSpeed;
    const wasAirborne = support.every((axle) => axle.gap > 0.022);
    updateSuspension(dt);
    const airborne = support.every((axle) => axle.gap > 0.022);
    const verticalChange = ride.verticalSpeed - priorVerticalSpeed;
    const pitchChange = ride.pitchSpeed - priorPitchSpeed;
    updateRoofCargo(dt, verticalChange, pitchChange, airborne, wasAirborne);
    updateAntenna(dt, (state.speed - previousSpeed) / dt, verticalChange, pitchChange);
    updateAxleLandings(dt, audioDelay);
    updateJumpRadioCue(dt);
    if (state.distance >= getBatteryPackDistance(state.count)) {
      beginBatteryPickup(now);
      state.count++;
      trackGameEvent('battery_pack_collected', { distance_m: Math.floor(state.distance), battery_packs: state.count });
      const gain = Math.min(63, 100 - state.battery);
      state.battery += gain;
      positionBatteryBeacons();
      noticeUntil = now + 2300;
      playSoundEffect('pickup', 0.84);
      setHudMessage('Battery pack collected · +' + Math.round(gain) + '%');
    }
    if (state.battery <= 0 && !depleted) setHudMessage('Battery empty. Coast toward the next pack.');
    depleted = state.battery <= 0;
    if (noticeUntil && now > noticeUntil) noticeUntil = 0;
    if (depleted && Math.abs(state.speed) < 0.08 && (!hasStarted || state.distance <= 0 || !airborne)) {
      finishRun();
    }
  }

  /**
   * Format a route distance for the dashboard.
   * @param {number} distance - Distance in meters.
   * @returns {string} Meters or kilometers with a unit label.
   */
  function formatDistance(distance) {
    return distance < 1000 ? Math.floor(distance) + ' m' : (distance / 1000).toFixed(2) + ' km';
  }

  /**
   * Show the current readings, route progress, and context-sensitive messages.
   * @param {number} [now=performance.now()] - Animation clock in milliseconds.
   */
  function updateHud(now = performance.now()) {
    if (now < radioCaptionUntil && !depleted) {
      setHudMessage(radioCaption);
    } else if (hasStarted && !noticeUntil && !depleted) {
      const nearby = missionSites.find((site) => Math.abs(state.distance - site.x) < 19);
      const phase = getLightingPhase(state.distance);
      const shadow = getPolarShadow(state.distance);
      const eclipse = getEclipseStrength(phase);
      if (state.speed < -0.8) {
        setHudMessage(wheelMotion.direction < 0 ? 'Reversing.' : 'Rolling back downhill. Hold to climb.');
      } else if (nearby) setHudMessage(nearby.title);
      else if (eclipse >= 0.99) setHudMessage('Total lunar eclipse · Earth’s shadow.');
      else if (eclipse > 0.20) setHudMessage('Lunar eclipse · crossing Earth’s shadow.');
      else if (getDustStormAt(state.distance) > 0.43) setHudMessage('Dust storm · low visibility.');
      else if (ride.looseDust > 0.27) setHudMessage('Crater floor · loose regolith reduces traction.');
      else if (state.distance >= 320 && state.distance < 570) setHudMessage('Wider gaps between packs. Coast downhill to save charge.');
      else if (shadow >= 0.985) setHudMessage('Deep lunar shadow · headlights on.');
      else if (shadow > 0.23 && phase >= getPolarNight(phase).dawn) setHudMessage('Sunlight is returning.');
      else if (shadow > 0.23) setHudMessage('The light is fading. Headlights are coming on.');
      else setHudMessage('Coast down hills to conserve battery.');
    }
    const next = getBatteryPackDistance(state.count);
    const previous = state.count === 0 ? 0 : getBatteryPackDistance(state.count - 1);
    const progress = Math.round(100 * THREE.MathUtils.clamp((state.distance - previous) / (next - previous), 0, 1));
    getGameElement('charge').textContent = Math.ceil(state.battery) + '%';
    getGameElement('charge').classList.toggle('low', state.battery <= 20);
    getGameElement('battery-fill').style.width = state.battery.toFixed(1) + '%';
    getGameElement('battery-fill').classList.toggle('low', state.battery <= 20);
    getGameElement('speed').textContent = Math.round(Math.abs(state.speed) * 3.6);
    getGameElement('packs').textContent = state.count;
    getGameElement('next').textContent = Math.ceil(next - state.distance) + ' m';
    getGameElement('distance').textContent = formatDistance(state.distance);
    getGameElement('best-distance').textContent = formatDistance(bestDistance);
    getGameElement('progress').style.width = progress + '%';
    getGameElement('pack-progress').setAttribute('aria-valuenow', progress);
  }

  const cameraAim = new THREE.Vector3();

  /**
   * Get the field of view for the selected driving camera.
   * @param {boolean} portrait - Whether the viewport is narrow.
   * @returns {number} Vertical field of view in degrees.
   */
  function getDrivingFieldOfView(portrait) {
    return sideView ? (portrait ? 30.5 : 27) : (portrait ? 54 : 47);
  }

  /**
   * Hold a chase angle while the rover passes a landing site.
   * @param {number} offset - Rover distance relative to a mission site in meters.
   * @returns {number} Camera effect strength from 0 to 1.
   */
  function getMissionCameraWeight(offset) {
    const entering = THREE.MathUtils.smoothstep(offset, -54, -10);
    const leaving = THREE.MathUtils.smoothstep(offset, 11, 44);
    return entering * (1 - leaving);
  }

  /**
   * Orbit from the selected view into a rear three-quarter shot of a mission site.
   * @param {MissionSite} site - Landing site to frame.
   * @param {number} weight - Fraction of the orbit into the mission shot.
   * @param {boolean} portrait - Whether the viewport is narrow.
   * @param {number} x - Rover distance along the route.
   * @param {number} center - World Z position of the trail.
   * @param {number} craterViewLift - Extra camera clearance above a crater.
   */
  function frameMissionSite(site, weight, portrait, x, center, craterViewLift) {
    const position = camera.position;
    const fromX = position.x - cameraAim.x;
    const fromZ = position.z - cameraAim.z;
    const startAzimuth = Math.atan2(-fromX, fromZ);
    const turn = 1.04 - startAzimuth;
    const azimuth = startAzimuth + Math.atan2(Math.sin(turn), Math.cos(turn)) * weight;
    const radius = THREE.MathUtils.lerp(Math.hypot(fromX, fromZ), portrait ? 22 : 18.5, weight);
    const siteHeight = getGroundHeight(site.x, site.z);
    const siteZ = getTrailCenter(site.x) + site.z;
    const aimX = x + 0.68 * THREE.MathUtils.clamp(site.x - x, -15, 18);
    const aimY = THREE.MathUtils.lerp(cameraHeight + 1.35, siteHeight + 1.55, 0.64);
    const aimZ = THREE.MathUtils.lerp(center, siteZ, 0.57);

    cameraAim.x = THREE.MathUtils.lerp(cameraAim.x, aimX, weight);
    cameraAim.y = THREE.MathUtils.lerp(cameraAim.y, aimY, weight);
    cameraAim.z = THREE.MathUtils.lerp(cameraAim.z, aimZ, weight);
    const elevation = THREE.MathUtils.lerp(position.y, aimY + 5.95 + 0.24 * craterViewLift, weight);
    position.set(cameraAim.x - Math.sin(azimuth) * radius, elevation, cameraAim.z + Math.cos(azimuth) * radius);
  }

  const cameraSightlineSamples = [0.14, 0.22, 0.32, 0.42, 0.52, 0.63, 0.74, 0.85, 0.94];

  /**
   * Raise the orbit above ridges that would block the view of the rover.
   * @param {number} x - Rover distance along the route.
   * @param {number} center - World Z position of the trail.
   * @param {number} groundY - Ground height beneath the rover.
   * @returns {number} Minimum camera elevation along the sightline.
   */
  function getCameraSightlineHeight(x, center, groundY) {
    const sightY = Math.max(groundY + 0.38, ride.y - 0.50);
    let elevation = camera.position.y;
    for (const fraction of cameraSightlineSamples) {
      const sampleX = THREE.MathUtils.lerp(x, camera.position.x, fraction);
      const sampleZ = THREE.MathUtils.lerp(center, camera.position.z, fraction);
      const chunkStart = Math.floor(sampleX / chunkLength) * chunkLength;
      const surface = getRenderedGroundHeight(sampleX, sampleZ - getTrailCenter(sampleX), chunkStart);
      elevation = Math.max(elevation, sightY + (surface + 0.68 - sightY) / fraction);
    }
    return elevation;
  }

  /**
   * Follow the selected driving view through nightfall and landing-site flybys.
   * @param {number} x - Rover distance along the route.
   * @param {number} groundY - Ground height at the rover.
   * @param {number} center - World Z position of the trail.
   * @param {number} dt - Elapsed frame time in seconds.
   * @param {number} eclipse - Earth shadow strength.
   */
  function updateDrivingCamera(x, groundY, center, dt, eclipse) {
    const rideCameraY = ride.y - wheelRadius - restExtension;
    const lift = Math.max(0, rideCameraY - groundY);
    const cameraTarget = groundY + lift * 0.94;
    cameraHeight += (cameraTarget - cameraHeight) * (1 - Math.exp(-dt / (lift > 0.35 ? 0.11 : 0.24)));
    const portrait = camera.aspect < 0.82;
    const nightOrbit = sideView && !reducedMotion
      ? THREE.MathUtils.smoothstep(getPolarShadow(x), 0.50, 0.87)
      : 0;
    const rearView = Math.sin(Math.PI * nightOrbit);
    const crater = getRouteCrater(x);
    const craterViewLift = crater ? (1.4 + 0.96 * crater.depth)
      * (1 - THREE.MathUtils.smoothstep(getCraterRadiusAt(crater, x, 0), 0.30, 1.08)) : 0;

    if (sideView) {
      // Sweep behind the rover between two views across the axle pairs.
      const heading = rover.rotation.y;
      const azimuth = Math.PI * nightOrbit - heading;
      const across = THREE.MathUtils.lerp(portrait ? 32.0 : 31.0, portrait ? 20.0 : 17.0, rearView);
      const lookAhead = THREE.MathUtils.lerp(portrait ? 0.55 : 2.95, 1.4, rearView);
      const aimX = x + lookAhead * Math.cos(heading);
      const aimZ = center - lookAhead * Math.sin(heading);
      const aimHeight = THREE.MathUtils.lerp(portrait ? 2.20 : 2.65, 1.8, rearView);
      cameraAim.set(aimX, cameraHeight + aimHeight, aimZ);
      camera.position.set(aimX - across * Math.sin(azimuth),
        cameraHeight + 6.7 - 1.7 * rearView + craterViewLift, aimZ + across * Math.cos(azimuth));
    } else {
      const rise = portrait ? 3.28 : 2.66;
      camera.position.set(x - (portrait ? 11.6 : 9.65),
        cameraHeight + rise + craterViewLift * 0.25, center + (portrait ? 5.2 : 6.7));
      cameraAim.set(x + (portrait ? 2.5 : 2.9), cameraHeight + (portrait ? 1.6 : 1.75),
        center + (portrait ? -1.26 : -1.71));
    }

    const mission = reducedMotion ? null
      : missionSites.find((site) => getMissionCameraWeight(x - site.x) > 0);
    const missionWeight = mission ? getMissionCameraWeight(x - mission.x) : 0;
    const drivingFov = THREE.MathUtils.lerp(getDrivingFieldOfView(portrait), portrait ? 51 : 43, rearView);
    const eclipseView = sideView && !reducedMotion
      ? THREE.MathUtils.smoothstep(eclipse, 0.10, 0.74) * (1 - nightOrbit) * (1 - missionWeight)
      : 0;
    const fieldOfView = THREE.MathUtils.lerp(drivingFov, portrait ? 52 : 41, missionWeight)
      + (portrait ? 2 : 10) * eclipseView;
    if (camera.fov !== fieldOfView) {
      camera.fov = fieldOfView;
      camera.updateProjectionMatrix();
    }
    if (mission) {
      frameMissionSite(mission, missionWeight, portrait, x, center, craterViewLift);
    }
    const position = camera.position;
    position.y += 4.8 * eclipseView;
    const cameraFloor = getGroundHeight(position.x, position.z - getTrailCenter(position.x));
    position.y = Math.max(position.y, cameraFloor + (sideView ? 2.2 : 1.95));
    position.y = getCameraSightlineHeight(x, center, groundY);
    if (eclipseView > 0) {
      // Keep the rover in view while allowing room above the horizon for Earth's limb.
      const span = Math.hypot(cameraAim.x - position.x, cameraAim.z - position.z);
      const halfFov = THREE.MathUtils.degToRad(camera.getEffectiveFOV() * 0.5);
      const pitch = earthLatitude - Math.atan(0.40 * Math.tan(halfFov));
      const skyAim = position.y + span * Math.tan(pitch);
      const roverSpan = Math.hypot(x - position.x, center - position.z);
      const roverPitch = Math.atan2(ride.y + 0.38 - position.y, roverSpan);
      const roverLimit = position.y + span * Math.tan(roverPitch + Math.atan(0.68 * Math.tan(halfFov)));
      cameraAim.y += THREE.MathUtils.clamp(Math.min(skyAim, roverLimit) - cameraAim.y, 0, 8) * eclipseView;
    }
    applyMeteorCameraShake(x);
    camera.lookAt(cameraAim);
  }

  /**
   * Send a brief, damped jolt through the camera when a nearby meteor hits.
   * @param {number} x - Rover position along the route.
   */
  function applyMeteorCameraShake(x) {
    if (reducedMotion || !meteorEvent?.impacted) return;
    const age = meteorEvent.elapsed - meteorFlightTime;
    if (age >= 0.59) return;
    const proximity = getMeteorImpactProximity(x, meteorEvent.target.x);
    const decay = 1 - THREE.MathUtils.smoothstep(age, 0.04, 0.59);
    const amplitude = 0.43 * proximity * decay * decay;
    camera.position.x += amplitude * 0.56 * Math.sin(age * 63);
    camera.position.y += amplitude * Math.sin(age * 51);
    cameraAim.y -= amplitude * 0.36 * Math.sin(age * 51);
  }

  /**
   * Update the visible rover, camera, route, and lighting, then render once.
   * @param {number} seconds - Elapsed render clock in seconds.
   * @param {number} dt - Elapsed frame time in seconds.
   */
  function renderGameFrame(seconds, dt) {
    const x = state.distance;
    const y = getTrailHeight(x);
    const center = getTrailCenter(x);
    rover.position.set(x, 0, center);
    rover.rotation.y = -Math.atan2(getTrailCenter(x + 0.6) - getTrailCenter(x - 0.6), 1.2);
    body.position.y = ride.y;
    body.rotation.z = ride.pitch;
    antenna.rotation.z = antennaMotion.angle;
    updateWindshieldWipers(dt);
    for (const cargo of roofCargo) {
      cargo.bag.position.y = cargo.restY + cargo.lift;
      cargo.bag.rotation.z = cargo.tilt;
    }
    updateBatteryPickup(seconds);
    const pitchCosine = Math.cos(ride.pitch);
    const pitchSine = Math.sin(ride.pitch);
    const yawCosine = Math.cos(rover.rotation.y);
    const yawSine = Math.sin(rover.rotation.y);
    body.rotation.x = ride.roll;
    for (const [index, { wheel, x: offset, z }] of wheels.entries()) {
      const lever = offset * pitchCosine;
      const contact = getTireContact(x, center, lever, z, yawCosine, yawSine);
      const groundContact = contact.height;
      const suspensionReach = ride.y + offset * pitchSine - z * Math.sin(ride.roll) - springReach;
      wheel.position.set(lever, Math.max(groundContact, suspensionReach), z);
      wheel.rotation.z = wheelMotion.angle;

      let shadow = wheelContactShadows[index];
      if (!shadow) {
        shadow = addMesh(contactShadowGeometry, contactShadowMaterial.clone(), scene);
        wheelContactShadows[index] = shadow;
      }
      shadow.position.set(contact.trackX, contact.surface + .055, contact.worldZ);
      shadow.rotation.z = Math.atan(contact.grade);
      shadow.material.uniforms.opacity.value = .32 * (1 - THREE.MathUtils.smoothstep(
        wheel.position.y - groundContact, .03, .50));
    }
    for (const { wheel, shock, x: offset, z } of wheels) {
      armTop.set(offset - 0.14, 0.13, z * 0.68).applyEuler(body.rotation).add(body.position);
      armBottom.set(wheel.position.x + 0.12, wheel.position.y + 0.015, z * 0.83);
      armDirection.subVectors(armTop, armBottom);
      shock.position.copy(armTop).add(armBottom).multiplyScalar(0.5);
      shock.scale.y = armDirection.length();
      shock.quaternion.setFromUnitVectors(yAxis, armDirection.normalize());
    }
    updateWorldChunks();
    updateMeteorStrike(dt, seconds * 1000);
    animateEncounters(seconds);
    const phase = getLightingPhase(x);
    const darkness = getPolarShadow(x);
    const eclipse = getEclipseStrength(phase);
    sun.position.set(x + THREE.MathUtils.lerp(19, 27 * earthBearing.x, eclipse),
      y + THREE.MathUtils.lerp(10.5, 8.6, eclipse), center + THREE.MathUtils.lerp(-13, 27 * earthBearing.z, eclipse));
    sun.target.position.set(x, y, center);
    fill.position.set(x - 9, y + 5, center + 11);
    fill.target.position.set(x, y, center);
    updateLunarLighting(x, center, phase, darkness, eclipse);
    updateDustStorm(x, seconds, darkness, eclipse);
    updateVolumetricLighting(x);
    updateDrivingCamera(x, y, center, dt, eclipse);
    updateDustParticles(dt);
    updateDockReflection(seconds);
    scheduleSunShadow(seconds);
    drawWithFrameEffects(dt, darkness, eclipse);
  }

  renderer.domElement.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    running = false;
    releaseDriveInputs();
    updateAudioMix();
    setDriveControlsDisabled(true);
    setHudMessage('Graphics interrupted. Waiting for the scene to recover.');
  });
  renderer.domElement.addEventListener('webglcontextrestored', () => {
    lastSunShadow = -Infinity;
    if (frameEffects) {
      frameEffects.historyReady = false;
      if (dockReflection) dockReflection.lastDraw = -Infinity;
      const panorama = skyMaterial.uniforms.panorama.value;
      if (panorama) buildSkyProbe(panorama);
    }
    running = true;
    setDriveControlsDisabled(false);
    setHudMessage('Graphics restored. Hold to continue.');
  });

  // Frame scheduling.
  let previous = performance.now();
  let lastHUD = -1000;
  /**
   * Run fixed simulation steps between browser animation frames.
   * @param {number} now - Animation clock in milliseconds.
   */
  function animateFrame(now) {
    const elapsedMs = now - previous;
    let dt = THREE.MathUtils.clamp(elapsedMs / 1000, 0, 0.15);
    previous = now;
    if (running && !document.hidden) {
      updateGraphicsBudget(now, elapsedMs);
      const drawDelta = dt;
      while (dt > 0 && !state.result) {
        const tick = Math.min(dt, 1 / 120);
        advanceSimulation(tick, now, Math.min(0.06, drawDelta - dt));
        dt -= tick;
      }
      if (now - lastHUD > 85) {
        saveDistanceRecord();
        // Save a score every kilometer in case a browser closes without a final event.
        if (runPeakDistance >= (Math.floor(reportedRunScore / 1000) + 1) * 1000) reportScore('milestone');
        updateRadioMessages(now);
        updateHud(now);
        updateAudioMix();
        lastHUD = now;
      }
      renderGameFrame(now / 1000, drawDelta);
    }
    requestAnimationFrame(animateFrame);
  }
  resetRun();
  initializeAudio();
  loadBlenderRover();
  loadBlenderTerrain();
  loadBlenderBattery();
  loadBlenderMeteor();
  requestAnimationFrame(animateFrame);
})();
