import { FullscreenController } from './fullscreen';
import {
  BufferingIndicator,
  type BufferingIndicatorOptions,
} from './buffering-indicator';
import { ControlExtras, type ControlExtrasOptions } from './control-extras';
import { applyControlLayout, type ControlLayout } from './control-layout';
import {
  PictureInPictureController,
  type PictureInPictureOptions,
} from './picture-in-picture';
import { VERSION } from '../version';

let keyboardOwner: HTMLElement | undefined;
export interface ControlsOptions {
  /** Format a media position for the toolbar, seek preview and accessible slider. */
  formatPosition?: (mediaSeconds: number) => string;
  /** Delayed chevrons during playback starvation; false disables the indicator. */
  buffering?: false | BufferingIndicatorOptions;
  /** Directional triangle wave on skip buttons; respects reduced motion. Default: true. */
  seekAnimation?: boolean;
  /** Seek while dragging the timeline, at most every 200 ms. Default: true. */
  scrubbing?: boolean;
  /** Render seekable marker dots with titles instead of passive range bars. */
  markerDots?: boolean;
  /** Called before a dot seeks, so hosts may switch editorial playback context. */
  onMarkerSeek?: (id: string) => void;
  layout?: ControlLayout;
  extras?: false | ControlExtrasOptions;
  /** PiP defaults to adaptive manual activation; false removes the control. */
  pictureInPicture?: false | PictureInPictureOptions;
  /** Idle delay in milliseconds; defaults to 1500. Zero keeps controls visible. */
  autoHideDelayMs?: number;
  /** Progressive surface taps reveal toolbar, then center controls. Default: progressive. */
  revealMode?: 'progressive' | 'all';
  /** Hide together, or hide the center before the toolbar. Default: all. */
  autoHideMode?: 'all' | 'center-first';
  /** Application localization; keys are HLS X-SKIP-CONTROL-LABEL-ID values. */
  skipLabels?: Readonly<Record<string, string>>;
  labels?: { skip?: string; insertedContent?: string };
}

/** In-video controls shared by the playground and standalone embed. No timeline for live TV. */
export function mountControls(
  screen: HTMLElement,
  video: HTMLVideoElement,
  getPlayer: () => any,
  report: (message: string) => void,
  config: ControlsOptions = {},
) {
  const autoHideDelayMs = config.autoHideDelayMs ?? 1500;
  if (
    !Number.isFinite(autoHideDelayMs) ||
    autoHideDelayMs < 0 ||
    autoHideDelayMs > 2147483647
  )
    throw new RangeError(
      'autoHideDelayMs must be between 0 and 2147483647 milliseconds',
    );
  const revealMode = config.revealMode ?? 'progressive';
  const autoHideMode = config.autoHideMode ?? 'all';
  if (!['progressive', 'all'].includes(revealMode))
    throw new RangeError('revealMode must be progressive or all');
  if (!['all', 'center-first'].includes(autoHideMode))
    throw new RangeError('autoHideMode must be all or center-first');
  // The existing ThePlayer mark, inline so embeds do not need an asset URL.
  const brand =
    '<span class="player-brand"><svg viewBox="0 0 256 256" aria-hidden="true"><path d="M42 48h148v32h-58v128H98V80H42zM150 100l70 44-70 44z" fill="currentColor"/><path d="M42 112h28m-28 32h18m-18 32h28" stroke="currentColor" stroke-width="8" stroke-linecap="round" opacity=".55"/></svg><strong>ThePlayer</strong></span>';
  const version = `<small class="player-version">v${VERSION}</small>`;
  const originalChildren = new Set(screen.children);
  const buffering =
    config.buffering === false
      ? undefined
      : new BufferingIndicator(screen, video, config.buffering);
  const abort = new AbortController();
  let documentAbort = new AbortController();
  const documentBindings: [string, (event: any) => void][] = [];
  const listen = (
    target: EventTarget,
    type: string,
    handler: (event: any) => void,
  ) => {
    if (target === document) {
      documentBindings.push([type, handler]);
      screen.ownerDocument.addEventListener(type, handler, {
        signal: documentAbort.signal,
      });
    } else target.addEventListener(type, handler, { signal: abort.signal });
  };
  listen(screen, 'theplayerdocumentchange', () => {
    documentAbort.abort();
    documentAbort = new AbortController();
    for (const [type, handler] of documentBindings)
      screen.ownerDocument.addEventListener(type, handler, {
        signal: documentAbort.signal,
      });
  });
  const icons = {
    quality:
      '<rect class="stroke" x="1" y="5" width="22" height="14" rx="3"/><text id="quality-badge" x="12" y="15" text-anchor="middle" class="quality-badge">—</text>',
    back: '<g transform="translate(48 0) scale(-1 1)"><path class="skip-trail" d="M23 4 44 16 23 28Z"/><path class="skip-face" d="M4 3 31 16 4 29Z"/></g><text x="36" y="18.6" text-anchor="middle" class="skip-number">10<tspan class="skip-unit">s</tspan></text>',
    forward:
      '<path class="skip-trail" d="M23 4 44 16 23 28Z"/><path class="skip-face" d="M4 3 31 16 4 29Z"/><text x="12" y="18.6" text-anchor="middle" class="skip-number">10<tspan class="skip-unit">s</tspan></text>',
    audio:
      '<path class="stroke" d="M4 14v-3a8 8 0 0 1 16 0v3M4 12H2v7h5v-7zm16 0h2v7h-5v-7z"/>',
    play: '<path d="m9 5 11 7-11 7z"/>',
    pause: '<path d="M7 5h3v14H7zM14 5h3v14h-3z"/>',
    volume:
      '<path d="m11 5-6 4H2v6h3l6 4z"/><path class="stroke" d="M15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>',
    muted:
      '<path d="m11 5-6 4H2v6h3l6 4z"/><path class="stroke" d="m16 9 6 6m0-6-6 6"/>',
    pip: '<rect class="stroke" x="2" y="4" width="20" height="16" rx="2"/><rect x="12" y="11" width="8" height="7" rx="1"/>',
    fullscreen:
      '<path class="stroke" d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6"/>',
    cc: '<rect class="stroke" x="2" y="5" width="20" height="14" rx="3"/><path class="stroke" d="M10 9H7v6h3m8-6h-3v6h3"/>',
    more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  };
  const svg = (name: keyof typeof icons) =>
    `<svg viewBox="${name === 'back' || name === 'forward' ? '0 0 48 32' : '0 0 24 24'}" aria-hidden="true">${icons[name]}</svg>`;
  screen.insertAdjacentHTML(
    'beforeend',
    `
  <button id="live-button" hidden class="live-indicator" title="Return to live" aria-label="Return to live"><span></span>LIVE</button>
  <button id="interstitial-skip" class="interstitial-skip" hidden aria-label="Skip inserted content">Skip</button>
  <div id="interstitial-label" class="interstitial-label" hidden role="status">Inserted content</div>
  <div id="seek-preview" class="seek-preview" hidden><canvas></canvas><span></span></div>
  <div id="audio-only-label" class="audio-only-label" hidden>Audio only</div>
  <div class="center-controls" role="group" aria-label="Quick playback controls">
   <button id="skip-back" class="icon-button center-button" title="Back 10 seconds (←)" aria-label="Back 10 seconds">${svg('back')}</button>
   <button id="center-play" class="icon-button center-button center-play" title="Play / Pause (Space)" aria-label="Play">${svg('play')}</button>
   <button id="skip-forward" class="icon-button center-button" title="Forward 10 seconds (→)" aria-label="Forward 10 seconds">${svg('forward')}</button>
   <span id="seek-feedback" class="seek-feedback" role="status" aria-live="polite"></span>
  </div>
  <div class="video-controls" role="group" aria-label="Playback controls">
   <button id="play-toggle" class="icon-button" title="Play (K)" aria-label="Play">${svg('play')}</button>
   <button id="mute-toggle" class="icon-button" title="Unmute (M)" aria-label="Unmute">${svg('muted')}</button>
   <input id="volume" class="volume-slider" type="range" min="0" max="1" step="0.05" value="1" aria-label="Volume">
   <span id="playback-time" class="playback-time" hidden></span><input id="seek-bar" class="seek-bar" type="range" min="0" max="0" step="any" value="0" aria-label="Playback position" hidden/><div id="timeline-markers" class="timeline-markers" aria-hidden="true" hidden></div><span id="control-spacer" class="control-spacer"></span>
   <button id="quality-toggle" class="icon-button" title="Quality" aria-label="Quality" aria-expanded="false" aria-controls="quality-menu" disabled>${svg('quality')}<span class="quality-copy"><span id="quality-mode">Auto</span><span id="quality-resolution">—</span></span></button>
   <button id="audio-toggle" class="icon-button" title="Audio language" aria-label="Audio language" aria-expanded="false" aria-controls="audio-menu" disabled>${svg('audio')}</button>
   <button id="cc-toggle" class="icon-button" title="Subtitles (C)" aria-label="Subtitles" aria-expanded="false" aria-controls="cc-menu" disabled>${svg('cc')}</button>
   <button id="info-toggle" class="icon-button" title="Player options" aria-label="Player options" aria-haspopup="menu" aria-expanded="false">${svg('more')}</button>
   <button id="pip-toggle" class="icon-button" title="Picture-in-Picture" aria-label="Picture-in-Picture" aria-pressed="false" hidden>${svg('pip')}</button>
   <button id="fullscreen" class="icon-button" title="Fullscreen (F)" aria-label="Fullscreen">${svg('fullscreen')}</button>
  </div>
  <div id="cc-menu" class="video-popup track-menu" hidden><strong>Subtitles</strong><select id="subtitle-select" hidden aria-hidden="true"><option value="">Off</option></select><div class="track-options" role="menu" aria-label="Subtitle tracks"></div></div>
  <div id="quality-menu" class="video-popup track-menu" hidden><strong>Quality</strong><div class="track-options" role="menu" aria-label="Quality levels"></div></div>
  <div id="audio-menu" class="video-popup track-menu" hidden><strong>Audio language</strong><div class="track-options" role="menu" aria-label="Audio tracks"></div></div>
  <div id="player-menu" class="video-popup context-menu" role="menu" aria-label="Player options" hidden><div class="context-brand">${brand}${version}<button id="options-close" type="button" aria-label="Close player options" title="Close">×</button></div><button id="stats-toggle" role="menuitemcheckbox" aria-checked="false">mediainfo</button></div>
  <section id="stats-overlay" class="stats-overlay" aria-label="mediainfo" hidden>
   <div class="stats-title">${brand}${version}<span>mediainfo</span><button id="stats-close" aria-label="Close stats" title="Close stats">×</button></div>
   <dl><dt>Quality</dt><dd id="stats-quality">—</dd><dt>Resolution</dt><dd id="stats-resolution">—</dd><dt>Frames / dropped</dt><dd><span id="frames">0</span> / <span id="dropped">0</span></dd>
   <dt>Buffer health</dt><dd><span id="buffer">0.00</span> s <span id="buffer-detail">· cache reserve</span></dd>
   <dt>Received payload</dt><dd><span id="bitrate">—</span> Mb/s</dd><dt>First picture</dt><dd id="stats-first-picture">—</dd><dt>4 s reserve ready</dt><dd id="stats-reserve-ready">—</dd><dt>Media objects</dt><dd id="stats-objects">0</dd>
   <dt title="Received subtitle messages, including clears, refreshes and cached events. Counters reset on channel connect.">Received events</dt><dd id="cue-count">0</dd><dt title="Nonempty subtitle appearances drawn on the video. Unchanged refreshes and redraws are not counted again.">Displayed subtitles</dt><dd id="subtitle-displayed">0</dd><dt>Transport</dt><dd id="stats-transport">—</dd>
   <dt>Playback</dt><dd id="stats-state">idle</dd><dt>Codecs</dt><dd id="stats-codecs">—</dd><dt>Source</dt><dd id="stats-namespace">—</dd></dl><pre id="details" hidden></pre>
  </section>`,
  );
  applyControlLayout(screen, config.layout ?? {});
  const extras =
    config.extras === false
      ? undefined
      : new ControlExtras(screen, video, getPlayer, report, config.extras);
  const el = (id: string) => screen.querySelector<HTMLElement>('#' + id)!;
  const play = el('play-toggle'),
    mute = el('mute-toggle'),
    volume = el('volume') as HTMLInputElement,
    cc = el('cc-toggle'),
    ccMenu = el('cc-menu'),
    menu = el('player-menu'),
    options = el('info-toggle'),
    stats = el('stats-overlay');
  const audio = el('audio-toggle'),
    audioMenu = el('audio-menu');
  const quality = el('quality-toggle'),
    qualityMenu = el('quality-menu');
  const pipButton = el('pip-toggle') as HTMLButtonElement;
  const updatePip = () => {
    if (!pip) return;
    pipButton.hidden = !pip.supported;
    pipButton.disabled =
      !pip.active && (!video.videoWidth || video.readyState < 1);
    pipButton.setAttribute('aria-pressed', String(pip.active));
    pipButton.classList.toggle('selected', pip.active);
    pipButton.title = pip.active
      ? 'Exit Picture-in-Picture'
      : 'Picture-in-Picture';
    pipButton.setAttribute('aria-label', pipButton.title);
  };
  const pip =
    config.pictureInPicture === false
      ? undefined
      : new PictureInPictureController(
          screen,
          video,
          config.pictureInPicture,
          updatePip,
        );
  pipButton.onclick = () => {
    void pip?.toggle().catch((error) => report(error.message));
  };
  updatePip();
  let hideTimer: ReturnType<typeof setTimeout>;
  const activePointers = new Set<number>();
  const toolbar = screen.querySelector<HTMLElement>('.video-controls')!;
  const center = screen.querySelector<HTMLElement>('.center-controls')!;
  let visibility: 'hidden' | 'toolbar' | 'all' = 'hidden';
  let surfaceStep = 0;
  let keyboardFocus = false;
  let surfacePointer: number | undefined;
  let previous: any = null;
  let feedbackTimer: ReturnType<typeof setTimeout>;
  let seekAnimations: Animation[] = [];
  keyboardOwner ??= screen;
  screen.tabIndex = 0;
  screen.setAttribute('aria-label', 'Video player');
  const closeMenus = () => {
    const wasOpen =
      !qualityMenu.hidden ||
      !ccMenu.hidden ||
      !audioMenu.hidden ||
      !menu.hidden;
    qualityMenu.hidden = true;
    quality.setAttribute('aria-expanded', 'false');
    ccMenu.hidden = true;
    audioMenu.hidden = true;
    audio.setAttribute('aria-expanded', 'false');
    menu.hidden = true;
    cc.setAttribute('aria-expanded', 'false');
    options.setAttribute('aria-expanded', 'false');
    if (wasOpen) showControls();
  };
  function setVisibility(next: 'hidden' | 'toolbar' | 'all') {
    visibility = next;
    screen.classList.toggle('controls-hidden', next === 'hidden');
    screen.classList.toggle('controls-toolbar-only', next === 'toolbar');
    toolbar.inert = next === 'hidden';
    center.inert = next !== 'all';
    center.setAttribute('aria-hidden', String(next !== 'all'));
    if (next === 'hidden') surfaceStep = 0;
  }
  function scheduleHide() {
    clearTimeout(hideTimer);
    if (autoHideDelayMs === 0) return;
    hideTimer = setTimeout(() => {
      if (
        video.paused ||
        screen.querySelector('.marker-dot:hover') ||
        activePointers.size > 0 ||
        !ccMenu.hidden ||
        !audioMenu.hidden ||
        !qualityMenu.hidden ||
        !menu.hidden ||
        (keyboardFocus &&
          screen.querySelector(
            '.video-controls:focus-within, .center-controls:focus-within, .live-indicator:focus-visible',
          ))
      )
        return;
      if (autoHideMode === 'center-first' && visibility === 'all') {
        surfaceStep = 1;
        setVisibility('toolbar');
        scheduleHide();
      } else setVisibility('hidden');
    }, autoHideDelayMs);
  }
  function showControls(expand = false) {
    // Hover reveals the toolbar without counting as the first surface tap.
    if (screen.classList.contains('controls-hidden')) {
      visibility = 'hidden';
      surfaceStep = 0;
    }
    const all = expand || revealMode === 'all' || visibility === 'all';
    setVisibility(all ? 'all' : 'toolbar');
    if (expand) surfaceStep = 2;
    scheduleHide();
  }
  function revealSurface() {
    surfaceStep = Math.min(2, surfaceStep + 1);
    showControls(surfaceStep === 2);
  }
  async function togglePlay() {
    try {
      if (video.paused) {
        if (getPlayer()) await getPlayer().play();
        else await video.play();
      } else {
        buffering?.reset();
        video.pause();
      }
    } catch (e: any) {
      report(e.message);
    }
  }
  function sync() {
    play.innerHTML = svg(video.paused ? 'play' : 'pause');
    play.setAttribute('aria-label', video.paused ? 'Play' : 'Pause');
    play.title = video.paused ? 'Play (Space / K)' : 'Pause (Space / K)';
    el('center-play').innerHTML = svg(video.paused ? 'play' : 'pause');
    el('center-play').setAttribute(
      'aria-label',
      video.paused ? 'Play' : 'Pause',
    );
    mute.innerHTML = svg(
      video.muted || video.volume === 0 ? 'muted' : 'volume',
    );
    mute.setAttribute('aria-label', video.muted ? 'Unmute' : 'Mute');
    mute.title = video.muted ? 'Unmute (M)' : 'Mute (M)';
    volume.value = String(video.muted ? 0 : video.volume);
    showControls();
  }
  el('interstitial-skip').onclick = () => getPlayer()?.skipInterstitial();
  play.onclick = () => void togglePlay();
  el('center-play').onclick = () => void togglePlay();
  const isSurface = (target: EventTarget | null) =>
    !(target as Element)?.closest(
      'button,input,select,textarea,a,.video-popup,.stats-overlay,.video-controls,.center-controls,[contenteditable="true"]',
    );
  screen.addEventListener(
    'click',
    (event: MouseEvent) => {
      const revealGesture = surfacePointer !== undefined && event.detail > 0;
      surfacePointer = undefined;
      if (!revealGesture) return;
      // Compatibility mouse events may hit a toolbar button that was hidden at
      // pointerdown. Consume that click before it can activate the new target.
      event.preventDefault();
      event.stopImmediatePropagation();
      screen.focus({ preventScroll: true });
      revealSurface();
    },
    { capture: true, signal: abort.signal },
  );
  listen(screen, 'click', (event: MouseEvent) => {
    if (!isSurface(event.target)) return;
    screen.focus({ preventScroll: true });
    revealSurface();
  });
  mute.onclick = () => {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 1;
  };
  volume.oninput = () => {
    video.volume = Number(volume.value);
    video.muted = video.volume === 0;
  };
  for (const e of ['play', 'pause', 'volumechange']) listen(video, e, sync);
  const select = el('subtitle-select') as HTMLSelectElement;
  let subtitleMenuSignature = '';
  let boundPlayer: EventTarget | undefined;
  let playerEvents: AbortController | undefined;
  function bindPlayer() {
    const player = getPlayer();
    if (boundPlayer !== player) {
      playerEvents?.abort();
      boundPlayer = player;
      playerEvents = new AbortController();
      player?.addEventListener(
        'statechange',
        (event: any) =>
          buffering?.setEngineState(event.detail, player.protocol),
        { signal: playerEvents.signal },
      );
      player?.addEventListener('error', () => buffering?.reset(), {
        signal: playerEvents.signal,
      });
      for (const event of ['catalog', 'subtitletracks', 'subtitlechange'])
        player?.addEventListener(event, syncSubtitles, {
          signal: playerEvents.signal,
        });
    }
    syncSubtitles();
  }
  for (const event of ['loadstart', 'loadedmetadata', 'play', 'emptied'])
    listen(video, event, bindPlayer);
  function syncSubtitles() {
    const p = getPlayer(),
      tracks = p?.subtitleTracks ?? [];
    const selected = p?.selectedSubtitleTrack ?? '';
    const signature = JSON.stringify([
      selected,
      tracks.map((t: any) => [t.name, t.label, t.language, t.format, t.inband]),
    ]);
    if (signature !== subtitleMenuSignature) {
      subtitleMenuSignature = signature;
      const choices = [new Option('Off', '')];
      for (const track of tracks) {
        let language = track.language ?? 'und';
        try {
          language =
            new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ??
            language;
        } catch {}
        const label =
          track.inband && track.language && track.language !== 'und'
            ? language + ' · ' + track.label
            : (track.label ?? language);
        const choice = new Option(label, track.name);
        choice.dataset.format = track.format ?? '';
        choices.push(choice);
      }
      select.replaceChildren(...choices);
      select.value = selected;
    }
    cc.classList.toggle('selected', !!selected);
  }
  function option(
    container: HTMLElement,
    value: string,
    label: string,
    checked: boolean,
    choose: () => void,
    format?: string,
  ) {
    const button = document.createElement('button');
    button.type = 'button';
    button.role = 'menuitemradio';
    button.dataset.track = value;
    button.setAttribute('aria-checked', String(checked));
    const mark = document.createElement('span');
    mark.className = 'track-check';
    mark.textContent = checked ? '✓' : '';
    const text = document.createElement('span');
    text.textContent = label;
    if (container.closest('#quality-menu')) {
      text.className = 'quality-option-label';
      const [primary, secondary] = label.split(' · ');
      const first = document.createElement('span'),
        second = document.createElement('span');
      first.className = value === '-1' ? 'quality-mode' : 'quality-resolution';
      second.className =
        value === '-1' ? 'quality-resolution' : 'quality-bitrate';
      first.textContent = primary;
      second.textContent = secondary ?? '';
      text.replaceChildren(first, second);
    }
    button.append(mark, text);
    if (format) {
      const badge = document.createElement('span');
      badge.className = 'caption-format';
      const names: Record<string, string> = {
        dvb: 'DVB bitmap subtitles',
        teletext: 'Teletext subtitles',
        'cea-708': 'CEA-708 closed captions',
        'cea-608': 'CEA-608 closed captions',
      };
      badge.title = names[format] ?? format;
      badge.setAttribute('aria-label', badge.title);
      const glyph =
        format === 'dvb'
          ? 'DVB'
          : format === 'teletext'
            ? 'TXT'
            : format === 'webvtt'
              ? 'VTT'
              : 'CC';
      const inner = `<text x="16" y="15" text-anchor="middle" fill="currentColor" font-family="sans-serif" font-size="${glyph === 'CC' ? 12 : 9}" font-weight="700">${glyph}</text>`;
      badge.innerHTML = `<svg viewBox="0 0 32 22" aria-hidden="true"><rect x="1" y="1" width="30" height="20" rx="4" fill="none" stroke="currentColor" stroke-width="1.5"/>${inner}</svg>`;
      button.append(badge);
    }
    button.onclick = choose;
    container.append(button);
  }
  function renderSubtitles() {
    syncSubtitles();
    const list = ccMenu.querySelector<HTMLElement>('.track-options')!;
    list.replaceChildren();
    for (const o of select.options)
      option(
        list,
        o.value,
        o.text,
        select.value === o.value,
        () => {
          select.value = o.value;
          select.dispatchEvent(new Event('change'));
          renderSubtitles();
        },
        o.dataset.format,
      );
  }
  const observer = new MutationObserver(renderSubtitles);
  observer.observe(select, {
    childList: true,
    subtree: true,
  });
  listen(select, 'change', () => {
    try {
      getPlayer()?.selectSubtitleTrack(select.value);
    } catch (error: any) {
      report(error.message);
    }
    cc.classList.toggle('selected', !!select.value);
    closeMenus();
    cc.focus();
  });
  cc.onclick = () => {
    const open = ccMenu.hidden;
    closeMenus();
    renderSubtitles();
    ccMenu.hidden = !open;
    cc.setAttribute('aria-expanded', String(open));
    showControls();
    if (open)
      ccMenu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  };
  function renderAudio() {
    const p = getPlayer(),
      list = audioMenu.querySelector<HTMLElement>('.track-options')!;
    list.replaceChildren();
    for (const t of p?.audioTracks ?? []) {
      let language = t.language ?? 'und';
      try {
        language =
          new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ??
          language;
      } catch {}
      const peers = p.audioTracks.filter(
        (other: any) =>
          other.language === t.language && other.label === t.label,
      );
      const suffix = peers.length > 1 ? ' ' + (peers.indexOf(t) + 1) : '';
      const label = `${language === 'und' ? 'Unknown' : language}${suffix}${t.label ? ' · ' + t.label : ''}`;
      option(list, t.name, label, p.selectedAudioTrack === t.name, async () => {
        for (const b of list.querySelectorAll('button')) b.disabled = true;
        try {
          await p.selectAudioTrack(t.name);
          closeMenus();
          audio.focus();
        } catch (e: any) {
          if (p === getPlayer()) report(e.message);
        } finally {
          renderAudio();
        }
      });
    }
  }
  audio.onclick = () => {
    const open = audioMenu.hidden;
    closeMenus();
    renderAudio();
    audioMenu.hidden = !open;
    audio.setAttribute('aria-expanded', String(open));
    showControls();
    if (open)
      audioMenu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  };
  const qualityName = (p: any) => {
    const level = p?.qualityLevels?.[p.currentQuality];
    return level?.resolution
      ? `${level.resolution.split('x')[1]}p`
      : (level?.label ?? '—');
  };
  quality.onclick = () => {
    const open = qualityMenu.hidden;
    closeMenus();
    const p = getPlayer(),
      list = qualityMenu.querySelector<HTMLElement>('.track-options')!;
    list.replaceChildren();
    for (const level of [...(p?.qualityLevels ?? [])].sort(
      (a, b) =>
        (Number(b.resolution?.split('x')[1]) || 0) -
          (Number(a.resolution?.split('x')[1]) || 0) ||
        b.bandwidth - a.bandwidth,
    ))
      option(
        list,
        String(level.id),
        level.label,
        !p.autoQuality && p.selectedQuality === level.id,
        async () => {
          for (const button of list.querySelectorAll('button'))
            button.disabled = true;
          try {
            await p.selectQuality(level.id);
            syncQuality();
            closeMenus();
            quality.focus();
          } catch (e: any) {
            if (p === getPlayer()) report(e.message);
            closeMenus();
          }
        },
      );
    if (p?.qualityLevels?.length)
      option(
        list,
        '-1',
        `Auto · ${qualityName(p)}`,
        p.autoQuality,
        async () => {
          await p.selectQuality(-1);
          syncQuality();
          closeMenus();
          quality.focus();
        },
      );
    if (p?.videoTracks?.length > 1) {
      const heading = document.createElement('div');
      heading.className = 'track-section-label';
      heading.textContent = 'Video angle';
      list.append(heading);
      for (const track of p.videoTracks)
        option(
          list,
          track.name,
          track.label,
          p.selectedVideoTrack === track.name,
          async () => {
            for (const button of list.querySelectorAll('button'))
              button.disabled = true;
            try {
              await p.selectVideoTrack(track.name);
            } catch (error: any) {
              if (p === getPlayer()) report(error.message);
            }
            closeMenus();
            quality.focus();
          },
        );
    }
    for (const mode of p?.availableMediaModes ?? []) {
      if (mode === p.mediaMode) continue;
      option(
        list,
        'media-' + mode,
        mode === 'audio' ? 'Audio only' : 'Video',
        false,
        async () => {
          for (const button of list.querySelectorAll('button'))
            button.disabled = true;
          try {
            await p.selectMediaMode(mode);
          } catch (e: any) {
            report(e.message);
          }
          closeMenus();
        },
      );
    }
    qualityMenu.hidden = !open;
    quality.setAttribute('aria-expanded', String(open));
    showControls();
    if (open)
      qualityMenu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  };
  for (const panel of [ccMenu, audioMenu, qualityMenu])
    listen(panel, 'keydown', (e) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'].includes(e.key))
        return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        closeMenus();
        (panel === qualityMenu
          ? quality
          : panel === ccMenu
            ? cc
            : audio
        ).focus();
        return;
      }
      const buttons = Array.from(
        panel.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
      );
      const index = buttons.indexOf(
        screen.ownerDocument.activeElement as HTMLButtonElement,
      );
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? buttons.length - 1
            : (index + (e.key === 'ArrowUp' ? -1 : 1) + buttons.length) %
              buttons.length;
      buttons[next]?.focus();
    });
  function openMenu(x?: number, y?: number) {
    closeMenus();
    menu.hidden = false;
    menu.style.left =
      x == null
        ? 'auto'
        : Math.max(8, Math.min(x, screen.clientWidth - menu.offsetWidth - 8)) +
          'px';
    menu.style.top =
      y == null
        ? 'auto'
        : Math.max(
            8,
            Math.min(y, screen.clientHeight - menu.offsetHeight - 8),
          ) + 'px';
    menu.style.right = x == null ? '48px' : 'auto';
    menu.style.bottom = y == null ? '60px' : 'auto';
    options.setAttribute('aria-expanded', 'true');
    showControls();
    el('stats-toggle').focus();
  }
  options.onclick = () => {
    if (menu.hidden) openMenu();
    else closeMenus();
  };
  listen(screen, 'contextmenu', (e) => {
    if ((e.target as HTMLElement).closest('input,select')) return;
    e.preventDefault();
    const box = screen.getBoundingClientRect();
    openMenu(e.clientX - box.left, e.clientY - box.top);
  });
  function showStats(show: boolean) {
    stats.hidden = !show;
    el('stats-toggle').setAttribute('aria-checked', String(show));
    closeMenus();
  }
  el('stats-toggle').onclick = () => {
    showStats(stats.hidden === true);
    screen.focus();
  };
  el('stats-close').onclick = () => showStats(false);
  el('options-close').onclick = () => {
    closeMenus();
    options.focus();
  };
  const fullscreen = new FullscreenController(screen, video);
  const fullscreenButton = el('fullscreen') as HTMLButtonElement;
  const syncFullscreen = () => {
    fullscreenButton.hidden = !fullscreen.supported;
    fullscreenButton.disabled = !fullscreen.available;
    fullscreenButton.setAttribute('aria-pressed', String(fullscreen.active));
    fullscreenButton.setAttribute(
      'aria-label',
      fullscreen.active ? 'Exit fullscreen' : 'Fullscreen',
    );
    fullscreenButton.title = fullscreen.active
      ? 'Exit fullscreen (F)'
      : fullscreen.available
        ? 'Fullscreen (F)'
        : 'Fullscreen unavailable until video is ready or allowed by the browser';
  };
  fullscreenButton.onclick = () => {
    void fullscreen
      .toggle()
      .catch((error) => report(error?.message ?? String(error)));
  };
  listen(fullscreen, 'change', syncFullscreen);
  syncFullscreen();
  listen(document, 'pointerdown', (e) => {
    if (
      !(e.target as HTMLElement).closest(
        '#quality-menu,#quality-toggle,#cc-menu,#cc-toggle,#audio-menu,#audio-toggle,#player-menu,#info-toggle',
      )
    )
      closeMenus();
  });
  listen(screen, 'pointerenter', (event: PointerEvent) => {
    keyboardOwner = screen;
    if (event.pointerType === 'mouse') showControls();
  });
  listen(screen, 'pointerdown', (event: PointerEvent) => {
    keyboardOwner = screen;
    keyboardFocus = false;
    screen.classList.remove('controls-keyboard-focus');
    surfacePointer = isSurface(event.target) ? event.pointerId : undefined;
    activePointers.add(event.pointerId);
    showControls();
  });
  const finishPointer = (event: PointerEvent) => {
    if (
      event.type === 'pointercancel' ||
      (event.type === 'pointerup' && !screen.contains(event.target as Node))
    )
      surfacePointer = undefined;
    if (activePointers.delete(event.pointerId)) showControls();
  };
  listen(document, 'pointerup', finishPointer);
  listen(document, 'pointercancel', finishPointer);
  listen(screen, 'lostpointercapture', finishPointer);
  listen(screen, 'pointermove', (event: PointerEvent) => {
    if (event.pointerType === 'mouse' || activePointers.has(event.pointerId))
      showControls();
  });
  listen(screen, 'focusin', () => {
    keyboardOwner = screen;
    showControls(keyboardFocus);
  });
  listen(screen, 'focusout', () => {
    if (visibility !== 'hidden') scheduleHide();
  });
  listen(document, 'keydown', (event: KeyboardEvent) => {
    if (
      event.key !== 'Tab' &&
      !screen.contains(screen.ownerDocument.activeElement)
    )
      return;
    keyboardFocus = true;
    screen.classList.add('controls-keyboard-focus');
    if (screen.contains(screen.ownerDocument.activeElement)) showControls(true);
  });
  // Pointer exit does not bypass the idle delay (including touch finger lift).
  listen(document, 'keydown', (e) => {
    if (
      keyboardOwner !== screen ||
      !getPlayer() ||
      e.defaultPrevented ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey
    )
      return;
    const target = e.target as HTMLElement;
    if (target !== screen.ownerDocument.body && !screen.contains(target))
      return;
    if (
      target.closest(
        'input,select,textarea,[contenteditable="true"],[role="textbox"]',
      )
    )
      return;
    if (
      target.closest('.video-popup') &&
      [' ', 'Enter', 'ArrowLeft', 'ArrowRight'].includes(e.key)
    )
      return;
    if (e.key === 'Escape') {
      closeMenus();
      showStats(false);
      return;
    }
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      openMenu();
      return;
    }
    if (target.closest('.marker-dot') && [' ', 'Enter'].includes(e.key)) return;
    if (e.target !== screen && e.key === 'Enter') return;
    switch (e.key.toLowerCase()) {
      case ' ':
      case 'k':
        e.preventDefault();
        if (!e.repeat) void togglePlay();
        break;
      case 'arrowleft':
        e.preventDefault();
        skipBy(-10);
        break;
      case 'arrowright':
        e.preventDefault();
        skipBy(10);
        break;
      case 'm':
        mute.click();
        break;
      case 'f':
        el('fullscreen').click();
        break;
      case 'c':
        if (!cc.hasAttribute('disabled')) cc.click();
        break;
    }
  });
  function seekBounds() {
    const p = getPlayer();
    if (!p || !video.readyState) return;
    if (!p.isLive && Number.isFinite(video.duration))
      return { start: 0, end: video.duration };
    const ranges = ['hls', 'dash'].includes(p.protocol)
      ? video.seekable
      : video.buffered;
    if (!ranges.length) return;
    const start = ranges.start(0),
      end = ranges.end(ranges.length - 1) - 0.1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
      return;
    return { start, end };
  }
  function skipBy(seconds: number) {
    const bounds = seekBounds();
    if (!bounds) return;
    const target = Math.max(
      bounds.start,
      Math.min(bounds.end, video.currentTime + seconds),
    );
    const delta = target - video.currentTime;
    for (const animation of seekAnimations) animation.cancel();
    seekAnimations = [];
    if (
      delta &&
      config.seekAnimation !== false &&
      !screen.ownerDocument.defaultView?.matchMedia(
        '(prefers-reduced-motion: reduce)',
      ).matches
    ) {
      const button = el(seconds < 0 ? 'skip-back' : 'skip-forward');
      // The back icon's SVG group mirrors both the shapes and their motion.
      for (const [index, selector] of ['.skip-face', '.skip-trail'].entries()) {
        const path = button.querySelector(selector)!;
        seekAnimations.push(
          path.animate(
            [
              { transform: 'translateX(0)', fill: '#69a6ff', opacity: 0.45 },
              {
                transform: 'translateX(3px)',
                fill: '#b293ff',
                opacity: 1,
                offset: 0.45,
              },
              { transform: 'translateX(0)', opacity: 0.65 },
            ],
            { duration: 480, delay: index * 100, easing: 'ease-out' },
          ),
        );
      }
    }
    video.currentTime = target;
    el('seek-feedback').textContent =
      `${delta < 0 ? '−' : '+'}${Math.abs(delta).toFixed(Math.abs(delta) < 9.9 ? 1 : 0)} s`;
    el('seek-feedback').classList.add('visible');
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(
      () => el('seek-feedback').classList.remove('visible'),
      900,
    );
    showControls();
  }
  el('skip-back').onclick = () => skipBy(-10);
  el('skip-forward').onclick = () => skipBy(10);
  const seek = el('seek-bar') as HTMLInputElement;
  const preview = el('seek-preview');
  const previewCanvas = preview.querySelector('canvas')!;
  const previewLabel = preview.querySelector('span')!;
  let previewToken = 0;
  let previewTimer: ReturnType<typeof setTimeout>;
  let previewHideTimer: ReturnType<typeof setTimeout>;
  let scrubbing = false;
  let scrubPointer: number | undefined;
  let scrubTimer: ReturnType<typeof setTimeout> | undefined;
  let scrubLastSeek = -Infinity;
  let scrubPending: number | undefined;
  let scrubPlayer: any;
  const applyScrub = () => {
    clearTimeout(scrubTimer);
    scrubTimer = undefined;
    if (
      !scrubbing ||
      scrubPending === undefined ||
      scrubPlayer !== getPlayer() ||
      getPlayer()?.diagnostics?.interstitial?.active ||
      !seekBounds()
    )
      return;
    // Do not restart an unfinished seek: the newest target wins on seeked.
    if (video.seeking) return;
    const delay = 200 - (performance.now() - scrubLastSeek);
    if (delay > 0) {
      scrubTimer = setTimeout(applyScrub, delay);
      return;
    }
    const target = scrubPending;
    scrubPending = undefined;
    scrubLastSeek = performance.now();
    video.currentTime = target;
  };
  listen(video, 'seeked', applyScrub);
  let previewTime = 0;
  const clock = (seconds: number) => {
    const n = Math.max(0, Math.floor(seconds));
    const minutes = Math.floor(n / 60);
    return n >= 3600
      ? `${Math.floor(n / 3600)}:${String(minutes % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`
      : `${minutes}:${String(n % 60).padStart(2, '0')}`;
  };
  const positionLabel = config.formatPosition ?? clock;
  const hidePreview = () => {
    previewToken++;
    clearTimeout(previewTimer);
    clearTimeout(previewHideTimer);
    preview.hidden = true;
    previewCanvas.hidden = true;
  };
  const positionPreview = () => {
    const bounds = seek.getBoundingClientRect();
    const screenBounds = screen.getBoundingClientRect();
    const scale = screen.clientWidth / screenBounds.width;
    // Match the range's thumb-center travel, including both end positions.
    const fraction = Math.max(0, Math.min(1, previewTime / Number(seek.max)));
    const x =
      (bounds.left +
        8 +
        fraction * Math.max(0, bounds.width - 16) -
        screenBounds.left) *
      scale;
    const width = preview.offsetWidth;
    const left = Math.max(
      8,
      Math.min(screen.clientWidth - width - 8, x - width / 2),
    );
    preview.style.left = left + 'px';
    preview.style.bottom =
      (screenBounds.bottom - bounds.top) * scale + 10 + 'px';
    preview.style.setProperty(
      '--seek-tip-left',
      Math.max(10, Math.min(width - 10, x - left)) + 'px',
    );
  };
  const showPreview = (time: number) => {
    const p = getPlayer();
    if (
      !p ||
      seek.hidden ||
      !Number.isFinite(video.duration) ||
      video.duration <= 0 ||
      p.diagnostics?.interstitial?.active
    )
      return hidePreview();
    previewTime = Math.max(0, Math.min(video.duration, time));
    previewLabel.textContent = positionLabel(previewTime);
    previewCanvas.hidden = true;
    preview.hidden = false;
    positionPreview();
    const token = ++previewToken;
    clearTimeout(previewTimer);
    clearTimeout(previewHideTimer);
    // Time is immediate and independent of optional, asynchronous thumbnails.
    if (!p.getThumbnail) return;
    previewTimer = setTimeout(async () => {
      try {
        const thumbnail = await p.getThumbnail(
          Math.min(previewTime, video.duration - 0.001),
        );
        if (token !== previewToken || p !== getPlayer() || !thumbnail) return;
        const image = new Image();
        image.src = thumbnail.url;
        await image.decode();
        if (token !== previewToken || p !== getPlayer()) return;
        previewCanvas.width = Math.min(240, thumbnail.width);
        previewCanvas.height = Math.round(
          (previewCanvas.width * thumbnail.height) / thumbnail.width,
        );
        previewCanvas
          .getContext('2d')!
          .drawImage(
            image,
            thumbnail.x,
            thumbnail.y,
            thumbnail.width,
            thumbnail.height,
            0,
            0,
            previewCanvas.width,
            previewCanvas.height,
          );
        previewCanvas.hidden = false;
        positionPreview();
      } catch {
        // A missing or failed thumbnail must not remove the seek destination.
      }
    }, 100);
  };
  seek.oninput = () => {
    showPreview(Number(seek.value));
    seek.setAttribute('aria-valuetext', positionLabel(Number(seek.value)));
    if (!scrubbing) {
      video.currentTime = Number(seek.value);
      previewHideTimer = setTimeout(hidePreview, 1200);
    }
    showControls();
  };
  const pointerTime = (event: PointerEvent) => {
    const bounds = seek.getBoundingClientRect();
    return Math.max(
      0,
      Math.min(
        video.duration,
        ((event.clientX - bounds.left - 8) / Math.max(1, bounds.width - 16)) *
          video.duration,
      ),
    );
  };
  const moveScrub = (event: PointerEvent) => {
    seek.value = String(pointerTime(event));
    seek.setAttribute('aria-valuetext', positionLabel(Number(seek.value)));
    showPreview(Number(seek.value));
    if (config.scrubbing !== false) {
      scrubPending = Number(seek.value);
      applyScrub();
    }
  };
  listen(seek, 'pointerdown', (event: PointerEvent) => {
    if (event.button !== 0 || scrubbing || !seekBounds()) return;
    // Own captured pointer movement consistently across WebKit and Chromium;
    // keyboard range behavior remains native.
    event.preventDefault();
    seek.focus({ preventScroll: true });
    scrubbing = true;
    scrubPlayer = getPlayer();
    scrubLastSeek = -Infinity;
    scrubPointer = event.pointerId;
    seek.setPointerCapture(event.pointerId);
    moveScrub(event);
  });
  const finishScrub = (commit: boolean) => {
    if (!scrubbing) return;
    scrubbing = false;
    clearTimeout(scrubTimer);
    scrubPending = undefined;
    const pointer = scrubPointer;
    scrubPointer = undefined;
    if (
      commit &&
      scrubPlayer === getPlayer() &&
      !getPlayer()?.diagnostics?.interstitial?.active &&
      seekBounds()
    )
      video.currentTime = Number(seek.value);
    else seek.value = String(video.currentTime);
    if (pointer !== undefined && seek.hasPointerCapture(pointer))
      seek.releasePointerCapture(pointer);
    hidePreview();
    showControls();
  };
  listen(seek, 'pointerup', (event: PointerEvent) => {
    if (event.pointerId === scrubPointer) finishScrub(true);
  });
  listen(seek, 'pointercancel', () => finishScrub(false));
  listen(seek, 'lostpointercapture', () => finishScrub(false));
  listen(seek, 'blur', () => {
    finishScrub(false);
    hidePreview();
  });
  listen(seek, 'pointerleave', () => {
    if (!scrubbing) hidePreview();
  });
  for (const event of ['emptied', 'loadstart'])
    listen(video, event, () => {
      finishScrub(false);
      hidePreview();
    });
  listen(seek, 'pointermove', (event: PointerEvent) => {
    if (scrubbing) {
      if (event.pointerId === scrubPointer) moveScrub(event);
      return;
    }
    showPreview(pointerTime(event));
  });

  function syncQuality() {
    const p = getPlayer();
    el('audio-only-label').hidden = p?.mediaMode !== 'audio';
    const qualityLabel = p?.qualityLevels?.length
      ? `${p.autoQuality ? 'Auto · ' : ''}${qualityName(p)}`
      : '—';
    el('stats-quality').textContent = qualityLabel;
    quality.classList.toggle('unavailable', !p?.qualityLevels?.length);
    el('quality-mode').textContent = p?.autoQuality ? 'Auto' : 'Quality';
    el('quality-resolution').textContent = p?.qualityLevels?.length
      ? qualityName(p)
      : '—';
    const level = p?.qualityLevels?.[p.currentQuality];
    const height =
      video.videoHeight || Number(level?.resolution?.split('x')[1]) || 0;
    el('quality-badge').textContent =
      p?.mediaMode === 'audio'
        ? '♪'
        : height >= 4320
          ? '8K'
          : height >= 2160
            ? '4K'
            : height >= 1440
              ? 'QHD'
              : height >= 1080
                ? 'FHD'
                : height >= 720
                  ? 'HD'
                  : height > 0
                    ? 'SD'
                    : '—';
    quality.title = `Quality: ${qualityLabel}`;
    const autoOption =
      qualityMenu.querySelector<HTMLElement>('[data-track="-1"]');
    if (autoOption) {
      autoOption.querySelector('.quality-resolution')!.textContent =
        qualityName(p);
      autoOption.setAttribute('aria-checked', String(p?.autoQuality));
      autoOption.firstElementChild!.textContent = p?.autoQuality ? '✓' : '';
    }
  }
  let lastInserted = false;
  const statsTimer = setInterval(() => {
    extras?.refresh();
    (quality as HTMLButtonElement).disabled =
      (getPlayer()?.qualityLevels?.length ?? 0) < 2 &&
      (getPlayer()?.availableMediaModes?.length ?? 0) < 2 &&
      (getPlayer()?.videoTracks?.length ?? 0) < 2;
    (audio as HTMLButtonElement).disabled = !getPlayer()?.audioTracks?.length;
    const p = getPlayer(),
      q = video.getVideoPlaybackQuality(),
      d = p?.diagnostics;
    const inserted = !!d?.interstitial?.active;
    (cc as HTMLButtonElement).disabled = !p?.subtitleTracks?.length;
    bindPlayer();
    el('interstitial-label').hidden = !inserted;
    const insertedLabel = config.labels?.insertedContent || 'Inserted content';
    if (el('interstitial-label').textContent !== insertedLabel)
      el('interstitial-label').textContent = insertedLabel;
    el('interstitial-skip').hidden = !inserted || !d.interstitial.skippable;
    const labelId = d?.interstitial?.label;
    const label =
      typeof labelId === 'string' &&
      config.skipLabels &&
      Object.hasOwn(config.skipLabels, labelId)
        ? config.skipLabels[labelId]
        : undefined;
    const skipLabel = label || config.labels?.skip || 'Skip';
    if (el('interstitial-skip').textContent !== skipLabel)
      el('interstitial-skip').textContent = skipLabel;
    el('interstitial-skip').setAttribute(
      'aria-label',
      label || config.labels?.skip || 'Skip inserted content',
    );
    if (inserted !== lastInserted) closeMenus();
    lastInserted = inserted;
    syncQuality();
    const bounds = seekBounds();
    (el('skip-back') as HTMLButtonElement).disabled =
      !bounds || video.currentTime <= bounds.start + 0.1;
    (el('skip-forward') as HTMLButtonElement).disabled =
      !bounds || video.currentTime >= bounds.end - 0.1;
    audio.title = p?.audioTracks?.length
      ? 'Audio language'
      : 'No alternate audio tracks';
    cc.title = p?.subtitleTracks?.length
      ? 'Subtitles (C)'
      : 'No subtitles available';
    el('live-button').hidden = !p?.isLive || inserted;
    seek.hidden = !p || p.isLive;
    el('playback-time').hidden = seek.hidden;
    el('control-spacer').hidden = !seek.hidden;
    if (seek.hidden || inserted) {
      finishScrub(false);
      hidePreview();
    }
    if (!seek.hidden) {
      seek.max = String(Number.isFinite(video.duration) ? video.duration : 0);
      if (!scrubbing) seek.value = String(video.currentTime);
      seek.setAttribute('aria-valuetext', positionLabel(Number(seek.value)));
      el('playback-time').textContent = config.formatPosition
        ? positionLabel(scrubbing ? Number(seek.value) : video.currentTime)
        : `${clock(video.currentTime)} / ${clock(Number.isFinite(video.duration) ? video.duration : 0)}`;
    }
    const markers = el('timeline-markers');
    if (config.markerDots) markers.removeAttribute('aria-hidden');
    markers.hidden =
      seek.hidden ||
      inserted ||
      !Number.isFinite(video.duration) ||
      video.duration <= 0;
    if (!markers.hidden) {
      markers.style.left = seek.offsetLeft + 8 + 'px';
      markers.style.top = seek.offsetTop + seek.clientHeight / 2 + 'px';
      markers.style.width = Math.max(0, seek.clientWidth - 16) + 'px';
      const items = (p?.timelineMarkers ?? []).filter(
        (m: any) =>
          Number.isFinite(m.time) && m.time >= 0 && m.time <= video.duration,
      );
      const signature = JSON.stringify([video.duration, items]);
      if (markers.dataset.signature !== signature) {
        markers.dataset.signature = signature;
        markers.replaceChildren(
          ...items.map((m: any) => {
            if (config.markerDots) {
              const dot = document.createElement('button');
              dot.type = 'button';
              dot.className = 'timeline-marker marker-dot';
              dot.dataset.id = m.id;
              dot.style.left = (m.time / video.duration) * 100 + '%';
              dot.setAttribute('aria-label', m.label);
              const tip = document.createElement('span');
              tip.className = 'marker-bubble';
              tip.textContent = m.label;
              dot.append(tip);
              const place = () => {
                const box = screen.getBoundingClientRect();
                const mark = dot.getBoundingClientRect();
                const half = tip.offsetWidth / 2;
                const x = mark.left + mark.width / 2;
                const center = Math.max(
                  box.left + half + 4,
                  Math.min(box.right - half - 4, x),
                );
                tip.style.marginLeft = center - x + 'px';
                hidePreview();
              };
              dot.onpointerenter = dot.onfocus = place;
              dot.onpointerleave = scheduleHide;
              dot.onclick = () => {
                config.onMarkerSeek?.(m.id);
                video.currentTime = m.time;
                showControls();
              };
              return dot;
            }
            const item = document.createElement('span');
            item.className =
              'timeline-marker ' +
              (m.style === 'primary' ? 'primary' : 'highlight');
            item.style.left = (m.time / video.duration) * 100 + '%';
            const end = Number.isFinite(m.end)
              ? Math.min(video.duration, Math.max(m.time, m.end))
              : m.time;
            if (end > m.time)
              item.style.width = ((end - m.time) / video.duration) * 100 + '%';
            item.dataset.id = m.id;
            item.title = m.label;
            return item;
          }),
        );
      }
    }
    el('frames').textContent =
      p?.mediaMode === 'audio'
        ? '—'
        : q.totalVideoFrames.toLocaleString('en-US');
    el('dropped').textContent =
      p?.mediaMode === 'audio' ? '—' : String(q.droppedVideoFrames);
    el('stats-resolution').textContent = video.videoWidth
      ? `${video.videoWidth} × ${video.videoHeight}`
      : '—';
    let ahead = 0;
    for (let i = 0; i < video.buffered.length; i++)
      if (
        video.currentTime >= video.buffered.start(i) &&
        video.currentTime <= video.buffered.end(i)
      )
        ahead = video.buffered.end(i) - video.currentTime;
    el('buffer').textContent = ahead.toFixed(2);
    el('buffer-detail').textContent = d?.buffer?.target
      ? `· target ${d.buffer.target.toFixed(1)} s${d.buffer.gop != null ? ' · GOP ' + d.buffer.gop.toFixed(1) + ' s' : ''}`
      : '';
    el('stats-first-picture').textContent =
      d?.startup?.firstFrameMs != null
        ? (d.startup.firstFrameMs / 1000).toFixed(2) + ' s'
        : '—';
    el('stats-reserve-ready').textContent =
      d?.startup?.reserveReadyMs != null
        ? (d.startup.reserveReadyMs / 1000).toFixed(2) + ' s'
        : '—';
    el('stats-objects').textContent = (d?.objects ?? 0).toLocaleString('en-US');
    el('stats-state').textContent =
      video.paused && d?.state === 'playing' ? 'paused' : (d?.state ?? 'idle');
    el('stats-transport').textContent =
      p?.protocol === 'moq'
        ? `${d?.transport === 'websocket' ? 'WebSocket' : 'WebTransport'} · ${d?.version ?? 'MoQ'}`
        : (p?.protocol ?? '—');
    el('stats-codecs').textContent =
      p?.catalog?.tracks?.map((t: any) => t.codec).join(' / ') ?? '—';
    el('stats-namespace').textContent =
      p?.source?.namespace ?? p?.source?.url ?? '—';
    const now = performance.now(),
      bytes = d?.bytes ?? 0;
    if (
      previous &&
      previous.player === p &&
      bytes >= previous.bytes &&
      now - previous.at >= 2000
    ) {
      el('bitrate').textContent = (
        ((bytes - previous.bytes) * 8) /
        (now - previous.at) /
        1000
      ).toFixed(2);
      previous = { player: p, bytes, at: now };
    }
    if (!previous || previous.player !== p) {
      previous = { player: p, bytes, at: now };
      el('bitrate').textContent = '—';
    }
  }, 500);
  bindPlayer();
  sync();
  return {
    pictureInPicture: pip,
    fullscreen,
    extras,
    configureLayout: (layout: ControlLayout) =>
      applyControlLayout(screen, layout),
    destroy() {
      fullscreen.destroy();
      buffering?.destroy();
      pip?.destroy();
      extras?.destroy();
      documentAbort.abort();
      abort.abort();
      playerEvents?.abort();
      observer.disconnect();
      clearTimeout(hideTimer);
      clearTimeout(feedbackTimer);
      for (const animation of seekAnimations) animation.cancel();
      finishScrub(false);
      hidePreview();
      clearTimeout(hideTimer);
      if (keyboardOwner === screen) keyboardOwner = undefined;
      clearInterval(statsTimer);
      for (const child of Array.from(screen.children))
        if (!originalChildren.has(child)) child.remove();
      screen.classList.remove(
        'controls-hidden',
        'controls-toolbar-only',
        'controls-keyboard-focus',
      );
    },
  };
}
