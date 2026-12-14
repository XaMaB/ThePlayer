import { DvbOverlay } from './dvb-overlay';
import {
  createMediaSource,
  mediaSourceConstructor,
  supportsMediaType,
  releaseMediaSource,
} from '../../core/media-source';
import { ImageThumbnails } from './thumbnails';
import { IFrameThumbnails } from './iframe-thumbnails';
import { DateRangeTimeline, type TimedDateRange } from './date-ranges';
import {
  parseInterstitial,
  resolveInterstitial,
  interstitialResume,
  interstitialMarker,
  snapInterstitial,
  type Interstitial,
} from './interstitials';
import { InterstitialSession } from './interstitial-session';
import { DateRangePreloads } from './date-range-preloads';
import type { ResourceResponse } from './network';
import { retryable } from './recovery';
import { ContentSteering } from './steering';
import { videoRenditions } from './video-renditions';
import {
  pathwayLadder,
  pathwayQuality,
  matchingRendition,
} from './steering-selection';
import { EmeController, type DrmOptions } from './eme';
import { playlistInitData } from './drm-init';
import { decryptSamplePes } from './sample-aes';
import { Cea708Timeline } from './cea708-timeline';
import { Cea708Renderer } from './cea708-renderer';
import type { P16Encoding } from './cea708-packets';
import { TtmlRenderer } from './ttml-renderer';
import { parseTtml } from './ttml';
import { textMetadata, textSamples } from './text-mp4';
import { PlaylistLoader } from './playlist-reload';
import { LiveProgress, reconcileLive, timelineDifference } from './live';
import { Cea608Timeline } from './cea608-timeline';
import { Cea608Renderer } from './cea608-renderer';
import { row608Text, cea608Styles } from './cea608';
import type { Track } from './mp4';
import { fragmentMetadata, fragmentSamples } from './fragment-samples';
import { selectRendition } from './selection';
import { AbrController, EmergencySwitch, type AbrOptions } from './abr';
import { bufferedAhead, nextGapPosition, declaredGapPosition } from './buffer';
import { SubtitleCounters } from '../../subtitles/cues.mjs';
import {
  parsePlaylist,
  alignPlaylist,
  shiftPlaylist,
  independentIndex,
  holdBack,
  type Playlist,
  type Segment,
  type Resource,
  type Key,
} from './playlist';
import { ResourceClient, delay, type NetworkOptions } from './network';
import { MediaLane, type PreparedSegment } from './media-lane';
import {
  browserVariants,
  hasVideo,
  alignRendition,
  segmentAt,
  switchBoundary,
  NoSwitchBoundary,
} from './renditions';
import {
  nativeCue,
  parseVtt,
  vttHeaders,
  WebVttStyles,
  type VttRegionData,
} from './subtitles';

export interface HlsSource {
  [key: string]: unknown;
  protocol: 'hls';
  url: string;
  network?: NetworkOptions;
  /** Opt in to bounded, URL-redacted live reset history. Default: false. */
  debug?: boolean;
  targetBuffer?: number;
  liveStallTimeoutMs?: number;
  liveRecoveryTimeoutMs?: number;
  embeddedAudioPid?: number;
  resumeSubtitle?: string;
  autoplay?: boolean;
  quality?: 'auto' | number;
  abr?: AbrOptions;
  media?: 'video' | 'audio';
  startTime?: number;
  audioLanguage?: string;
  videoRendition?: string;
  subtitleLanguage?: string;
  preferredLanguages?: string[];
  captionEncodings?: Record<number, P16Encoding>;
  drm?: DrmOptions;
  interstitials?: boolean;
  /** Internal asset validation: interstitial media must be VOD. */
  interstitialAsset?: boolean;
}
/** Original baseline HLS engine; no hls.js, VHS or Shaka code/dependency. */
export class HlsEngine extends EventTarget {
  readonly protocol = 'hls';
  readonly stack = 'ThePlayer HLS';
  readonly diagnostics = {
    steering: {} as Record<string, unknown>,
    interstitial: {} as Record<string, unknown>,
    state: 'idle',
    version: 'baseline',
    objects: 0,
    bytes: 0,
    requests: 0,
    retries: 0,
    declaredGaps: 0,
    audioClockRebases: 0,
    renditionSwitchWaits: 0,
    topologySwitches: 0,
    live: {
      stale: false,
      unchangedMs: 0,
      restarts: 0,
      reason: '',
      resetHistory: undefined as
        | undefined
        | {
            reason: string;
            role: string;
            quality: number;
            difference: ReturnType<typeof timelineDifference>;
          }[],
      lanes: {} as Record<string, { unchangedMs: number; stale: boolean }>,
    },
    recovery: {} as Record<string, unknown>,
    playlistReload: {} as Record<string, unknown>,
    preload: {} as Record<string, unknown>,
    bandwidth: 0,
    quality: {} as Record<string, unknown>,
    abrWarning: '',
    abrRecovery: {
      aborted: 0,
      failovers: 0,
      quarantined: [] as { index: number; until: number; reason: string }[],
    },
    unsupportedCaptions: [] as { id: number; format: string }[],
    captions608: { packets: 0, parityErrors: 0, events: 0, warning: '' },
    captions708: { packets: 0, errors: 0, events: 0 },
    switches: [] as { kind: string; name: string; effectiveAt: number }[],
    startup: { firstFrameMs: null as number | null },
    buffer: {} as Record<string, unknown>,
  };
  catalog: any = { profile: 'hls', tracks: [], subtitles: [] };
  isLive = false;
  mediaMode: 'video' | 'audio' = 'video';
  availableMediaModes: ('video' | 'audio')[] = [];
  videoTracks: any[] = [];
  selectedVideoTrack = '';
  private videoName?: string;
  private dvb = new DvbOverlay();
  audioTracks: any[] = [];
  subtitleTracks: any[] = [];
  selectedAudioTrack = '';
  qualityLevels: any[] = [];
  selectedQuality = 0;
  autoQuality = true;
  private abr: AbrController;
  private qualityTimeline = [{ at: 0, id: 0 }];
  get currentQuality() {
    return (
      this.qualityTimeline.findLast(
        (item) => item.at <= this.video.currentTime + 0.02,
      )?.id ?? this.selectedQuality
    );
  }
  private abrRetryAt = 0;
  private abrRecovering = false;
  private liveProgress = new LiveProgress();
  private restartTimes: number[] = [];
  private resumeAfterReset?: boolean;
  private resumePosition?: number;
  private resumeSeekDeadline = 0;
  private interstitialActive = false;
  private interstitialQueue: Interstitial[] = [];
  private interstitialSession?: InterstitialSession;
  private interstitialPlayer?: HlsEngine;
  private primarySession = crypto.randomUUID();
  private preRollDone = false;
  private postRollEnded = false;
  private interstitialAutoplay = true;
  private interstitialResumeBatch?: { start: number; resume: number };
  private interstitialRanges = new Map<string, Interstitial>();
  private primaryPosition = 0;
  private pendingJump?: number;
  private interstitialEnd?: Record<string, unknown>;
  private gaps: { start: number; end: number }[] = [];
  private abort = new AbortController();
  private client: ResourceClient;
  private dateRangePreloads: DateRangePreloads;
  private playlistLoader: PlaylistLoader;
  private get playlist() {
    return this.main?.playlist;
  }
  private master?: Playlist;
  private thumbnails?: ImageThumbnails | IFrameThumbnails;
  private dateRanges = new DateRangeTimeline(
    (name, detail) => {
      this.emit(name, detail);
      if (name === 'daterangeremove')
        this.interstitialRanges.delete((detail as { id: string }).id);
      if (
        (name === 'daterange' || name === 'daterangecue') &&
        this.source.interstitials !== false
      ) {
        const range = detail as TimedDateRange & {
          initial?: boolean;
          cause?: string;
          position?: number;
        };
        if (range.class === 'com.apple.hls.interstitial') {
          try {
            const event = parseInterstitial(
              range,
              this.main?.playlist.url ?? this.source.url,
            );
            this.interstitialRanges.set(range.id, event);
            if (
              name === 'daterangecue' &&
              !this.interstitialQueue.some((e) => e.range.id === range.id)
            ) {
              if (!this.interstitialQueue.length)
                this.interstitialAutoplay = range.cue.includes('PRE')
                  ? this.source.autoplay !== false
                  : range.cue.includes('POST') || !this.video.paused;
              this.interstitialQueue.push({
                ...event,
                startOffset:
                  this.main?.playlist.live &&
                  (range.initial || range.cause === 'seek') &&
                  (range.position ?? range.start) > range.start
                    ? range.position! - range.start
                    : undefined,
              });
              this.video.pause();
            }
          } catch (error) {
            this.emit('interstitialwarning', {
              id: range.id,
              message: String(error),
            });
          }
        }
      }
    },
    (range) =>
      range.class === 'com.apple.hls.interstitial' &&
      range.attributes['X-SNAP']?.split(',').includes('OUT')
        ? snapInterstitial(
            range.start,
            this.lanes().map((l) => l.playlist),
            'OUT',
          )
        : range.start,
  );
  private steering?: ContentSteering;
  private appliedPathway = '';
  private captions608 = new Cea608Timeline();
  private captions708: Cea708Timeline;
  private renderer608?: Cea608Renderer;
  private renderer708?: Cea708Renderer;
  private captions708Seen = new Map<string, number>();
  private captions608Seen = new Map<string, number>();
  private media?: MediaSource;
  private mediaUrl?: string;
  private main?: MediaLane;
  private audio?: MediaLane;
  private generation = 0;
  private initial = true;
  private started = false;
  private ended = false;
  private failed = false;
  private subtitleAbort?: AbortController;
  private textTrack?: TextTrack;
  private ttmlRenderer?: TtmlRenderer;
  private vttStyles?: WebVttStyles;
  private selectedSubtitle = '';
  private subtitleManual = false;
  private subtitleCounters = new SubtitleCounters();
  private keys = new Map<string, Promise<CryptoKey>>();
  private eme?: EmeController;
  private identityKeys = new Map<string, Promise<Uint8Array>>();
  private prefetchedKeys = new Map<string, Promise<CryptoKey>>();
  private loadTime = 0;
  private offsets = new Map<number, number>();
  private switches: {
    kind: 'audio' | 'quality' | 'video';
    index: number;
    videoName?: string;
    resolve: () => void;
    reject: (error: unknown) => void;
  }[] = [];
  private get timelineOffset() {
    return this.main
      ? (this.offsets.get(this.main.discontinuity) ?? this.main.offset)
      : 0;
  }
  constructor(
    readonly video: HTMLVideoElement,
    readonly source: HlsSource,
    prefetched?: (resource: Resource) => ResourceResponse | undefined,
  ) {
    super();
    this.abr = new AbrController(source.abr);
    if (source.debug === true) this.diagnostics.live.resetHistory = [];
    for (const [service, encoding] of Object.entries(
      source.captionEncodings ?? {},
    ))
      if (
        !Number.isInteger(+service) ||
        +service < 1 ||
        +service > 63 ||
        !['unicode', 'euc-kr', 'gbk', 'big5'].includes(encoding)
      )
        throw new Error('Invalid CEA-708 service encoding');
    this.captions708 = new Cea708Timeline(source.captionEncodings);
    const url = new URL(source.url);
    if (!['http:', 'https:'].includes(url.protocol))
      throw new Error('HLS requires an HTTP(S) URL');
    if (
      source.targetBuffer != null &&
      (!Number.isFinite(source.targetBuffer) ||
        source.targetBuffer < 2 ||
        source.targetBuffer > 120)
    )
      throw new Error('HLS targetBuffer must be between 2 and 120 seconds');
    if (source.media != null && !['video', 'audio'].includes(source.media))
      throw new Error('Unknown HLS media mode');
    if (
      source.startTime != null &&
      (!Number.isFinite(source.startTime) || source.startTime < 0)
    )
      throw new Error('Invalid HLS startTime');
    for (const value of [
      source.liveStallTimeoutMs,
      source.liveRecoveryTimeoutMs,
    ])
      if (value != null && (!Number.isFinite(value) || value < 1000))
        throw new Error('Live recovery timeouts must be at least 1000 ms');
    if (
      source.liveRecoveryTimeoutMs != null &&
      source.liveRecoveryTimeoutMs < (source.liveStallTimeoutMs ?? 30000)
    )
      throw new Error(
        'Live recovery timeout must not precede the stale threshold',
      );
    if (source.drm)
      this.eme = new EmeController(video, source.drm, (error) =>
        this.fail(error),
      );
    this.client = new ResourceClient(
      source.network ?? {},
      this.abort.signal,
      prefetched,
    );
    this.dateRangePreloads = new DateRangePreloads(
      this.client,
      this.primarySession,
      (message) => this.emit('interstitialwarning', { message }),
    );
    this.playlistLoader = new PlaylistLoader(
      this.client,
      () => this.master?.variables ?? {},
    );
    this.diagnostics.recovery = this.client.recovery;
    video.addEventListener('playing', () => this.state('playing'), {
      signal: this.abort.signal,
    });
    video.addEventListener(
      'waiting',
      () => {
        if (this.started && !video.paused) this.state('buffering');
      },
      { signal: this.abort.signal },
    );
    video.addEventListener(
      'timeupdate',
      () => {
        if (!this.interstitialActive)
          this.dateRangePreloads.tick(video.currentTime);
        if (!this.interstitialActive && !this.initial && !this.interstitialEnd)
          this.dateRanges.tick(video.currentTime, video.seeking);
        if (!this.interstitialActive && !this.initial && !video.seeking)
          this.primaryPosition = video.currentTime;
      },
      { signal: this.abort.signal },
    );
    video.addEventListener(
      'seeked',
      () => {
        if (!this.interstitialActive && !this.initial && !this.interstitialEnd)
          this.dateRanges.tick(video.currentTime, true);
      },
      { signal: this.abort.signal },
    );
    video.addEventListener(
      'ended',
      () => {
        if (this.interstitialActive || this.initial) return;
        this.dateRanges.phase('POST');
        this.state('ended');
      },
      {
        signal: this.abort.signal,
      },
    );
    video.addEventListener('seeking', () => this.onSeek(), {
      signal: this.abort.signal,
    });
    video.addEventListener(
      'error',
      () => {
        if (!this.interstitialActive)
          this.fail(new Error(video.error?.message ?? 'HLS decoder error'));
      },
      { signal: this.abort.signal },
    );
  }
  get targetBuffer() {
    return this.source.targetBuffer ?? 12;
  }
  private emit(name: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }
  private state(state: string) {
    this.diagnostics.state = state;
    this.emit('statechange', state);
  }
  private fail(error: unknown) {
    if (!this.abort.signal.aborted) {
      this.failed = true;
      for (const request of this.switches.splice(0)) request.reject(error);
      this.state('error');
      this.emit(
        'error',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }
  private readPlaylist(url: string, recoveryWindowMs?: number) {
    return this.playlistLoader.read(url, recoveryWindowMs);
  }
  private lane(p: Playlist, role: 'main' | 'audio', codecs?: string) {
    return new MediaLane(
      p,
      role,
      async (r) => {
        const hinted = await this.playlistLoader.preload.take(r);
        if (hinted) return hinted;
        const active =
          role === 'main' &&
          this.autoQuality &&
          this.selectedQuality > 0 &&
          this.main?.playlist.url === p.url &&
          !this.initial &&
          'duration' in r;
        return this.client.get(r, {
          recoveryWindowMs:
            this.steering || active || this.abrRecovering ? 0 : undefined,
          retries: this.steering ? 0 : undefined,
          onProgress: active
            ? (progress) => {
                if (
                  !this.autoQuality ||
                  this.video.paused ||
                  this.main?.playlist.url !== p.url
                )
                  return;
                const index = this.abr.emergency(
                  this.qualityLevels,
                  this.selectedQuality,
                  progress,
                  this.ahead(),
                  Number((r as { duration: number }).duration),
                  performance.now(),
                );
                if (index !== undefined) {
                  this.abr.observe(progress.loaded, progress.elapsedMs);
                  throw new EmergencySwitch(index);
                }
              }
            : undefined,
        });
      },
      (data, key, sequence) => this.decrypt(data, key, sequence),
      codecs
        ?.split(',')
        .find((codec) => codec.trim().startsWith('mp4a.'))
        ?.trim(),
      async (pes, key, sequence) => {
        if (pes.some((p) => p.type === 0x24))
          throw new Error('SAMPLE-AES TS supports AVC/AAC/AC-3 only');
        const imported = await this.importKey(key);
        const iv = key.iv ?? new Uint8Array(16);
        if (!key.iv) new DataView(iv.buffer).setBigUint64(8, BigInt(sequence));
        return decryptSamplePes(pes, imported, iv);
      },
    );
  }
  async init() {
    this.state('connecting');
    this.loadTime = performance.now();
    this.videoName = this.source.videoRendition;
    mediaSourceConstructor();
    let p = await this.readPlaylist(this.source.url);
    if (p.variants.length) {
      if (p.steering) {
        this.steering = new ContentSteering(p, this.client);
        await this.steering.refresh(0);
        p = this.steering.catalog();
        this.appliedPathway = this.steering.diagnostics.pathway;
        this.diagnostics.steering = this.steering.diagnostics;
      }
      this.master = p;
      for (const key of (p.sessionKeys ?? []).slice(0, 32))
        if (
          key.format === 'identity' &&
          ['AES-128', 'AES-256-GCM'].includes(key.method) &&
          (key.versions ?? [1]).includes(1)
        ) {
          const promise = this.importKey(key);
          this.prefetchedKeys.set(
            JSON.stringify([key.url, key.method]),
            promise,
          );
          void promise.catch(() => {
            const id = JSON.stringify([key.url, key.method]);
            if (this.prefetchedKeys.get(id) === promise)
              this.prefetchedKeys.delete(id);
          });
        }
      let usable = browserVariants(p.variants, (mime) =>
        supportsMediaType(mime),
      );
      this.availableMediaModes = [];
      if (usable.some(hasVideo)) this.availableMediaModes.push('video');
      if (usable.some((v) => !hasVideo(v)))
        this.availableMediaModes.push('audio');
      this.mediaMode =
        this.source.media ?? (p.variants.some(hasVideo) ? 'video' : 'audio');
      usable = usable.filter(
        (v) => hasVideo(v) === (this.mediaMode === 'video'),
      );
      if (!usable.length)
        throw new Error(
          'No supported ' + this.mediaMode + ' rendition for this browser',
        );
      usable.sort((a, b) => a.bandwidth - b.bandwidth);
      let variant = usable[0];
      // Restrict switches to one audio/subtitle group until cross-group transitions are implemented.
      this.qualityLevels = usable
        .filter(
          (v) => v.audio === variant.audio && v.subtitles === variant.subtitles,
        )
        .map((v, id) => ({
          ...v,
          id,
          label: v.resolution
            ? `${v.resolution.split('x')[1]}p · ${(v.bandwidth / 1e6).toFixed(2)} Mb/s`
            : `${(v.bandwidth / 1e6).toFixed(2)} Mb/s`,
        }));
      if (typeof this.source.quality === 'number') {
        if (
          !Number.isInteger(this.source.quality) ||
          !this.qualityLevels[this.source.quality]
        )
          throw new Error('Unknown initial HLS quality');
        this.autoQuality = false;
        this.selectedQuality = this.source.quality;
        this.qualityTimeline = [{ at: 0, id: this.selectedQuality }];
        variant = this.qualityLevels[this.selectedQuality];
      }
      if (this.autoQuality) {
        this.selectedQuality = this.abr.initialIndex(this.qualityLevels);
        this.qualityTimeline = [{ at: 0, id: this.selectedQuality }];
        variant = this.qualityLevels[this.selectedQuality];
      }
      for (;;) {
        try {
          p = await this.readPlaylist(
            videoRenditions(this.master, variant, this.videoName).url,
            this.steering ? 0 : undefined,
          );
          break;
        } catch (error) {
          if (!this.steering || !retryable(error)) throw error;
          const before = this.steering.diagnostics.pathway;
          this.steering.penalize();
          if (before === this.steering.diagnostics.pathway) throw error;
          const catalog = this.steering.catalog();
          const replacement = pathwayLadder(
            catalog.variants,
            variant,
            this.mediaMode,
            (mime) => supportsMediaType(mime),
          );
          this.qualityLevels = replacement.levels;
          this.selectedQuality = replacement.index;
          this.qualityTimeline = [{ at: 0, id: replacement.index }];
          variant = this.qualityLevels[this.selectedQuality];
          this.master = catalog;
          this.appliedPathway = this.steering.diagnostics.pathway;
          this.emit('pathwaychange', { pathway: this.appliedPathway });
        }
      }
      this.publishVideo(variant);
      this.audioTracks = this.master.renditions
        .filter((r) => r.type === 'AUDIO' && r.group === variant.audio && r.url)
        .map((r, index) => ({
          ...r,
          name: 'hls-audio-' + index,
          label: r.name,
        }));
      this.subtitleTracks = this.master.renditions
        .filter(
          (r) =>
            r.type === 'SUBTITLES' && r.group === variant.subtitles && r.url,
        )
        .map((r, index) => ({
          ...r,
          name: 'hls-sub-' + index,
          language: r.language,
          label: r.name,
          format: 'webvtt',
          url: r.url,
        }));
    }
    if (p.iframesOnly)
      throw new Error('Use an I-frame rendition through seek previews');
    if (p.imagesOnly)
      throw new Error(
        'Image playlists are for seek previews, not primary playback',
      );
    if (this.source.interstitialAsset && p.live)
      throw new Error('Interstitial assets must be VOD');
    this.main = this.lane(
      p,
      'main',
      this.qualityLevels[this.selectedQuality]?.codecs,
    );
    this.main.audioPid = this.source.embeddedAudioPid;
    this.isLive = p.live;
    this.main.next = this.startIndex(p);
    const audioTrack = selectRendition(this.audioTracks, 'audio', {
      language: this.source.audioLanguage,
      systemLanguages: this.source.preferredLanguages ?? navigator.languages,
    });
    if (this.audioTracks.length && !audioTrack)
      throw new Error('No automatic audio rendition; specify audioLanguage');
    if (audioTrack) {
      this.audio = this.lane(
        alignRendition(await this.readPlaylist(audioTrack.url), p),
        'audio',
        this.qualityLevels[this.selectedQuality]?.codecs,
      );
      this.audio.next = segmentAt(
        this.audio.playlist,
        p.segments[this.main.next].start,
      );
      this.selectedAudioTrack = audioTrack.name;
    }
    this.state('buffering');
    this.media = createMediaSource(this.video);
    this.mediaUrl = URL.createObjectURL(this.media);
    const opened = this.event(this.media, 'sourceopen');
    this.video.src = this.mediaUrl;
    await opened;
    this.media.duration = p.live ? Infinity : p.duration;
    this.emit('streamchange', { live: this.isLive });
    this.emit('subtitletracks', this.subtitleTracks);
    this.emit('qualitylevels', this.qualityLevels);
    this.emit('audiochange', audioTrack ?? null);
    void this.run().catch((error) => this.fail(error));
  }
  private startIndex(p: Playlist) {
    const offset = this.source.startTime ?? p.startOffset;
    const time =
      offset != null
        ? offset < 0
          ? Math.max(0, p.duration + offset)
          : offset
        : p.live
          ? Math.max(0, p.duration - holdBack(p))
          : 0;
    return independentIndex(p, segmentAt(p, time));
  }
  private lanes() {
    return [this.main, this.audio].filter((lane): lane is MediaLane => !!lane);
  }
  private onSeek() {
    if (this.interstitialActive || this.initial || !this.main) return;
    if (!this.interstitialQueue.length) {
      const crossing = [...this.interstitialRanges.values()].find(
        (e) =>
          e.restrict.includes('JUMP') &&
          this.primaryPosition < e.range.start &&
          this.video.currentTime > e.range.start,
      );
      if (crossing) {
        this.pendingJump = this.video.currentTime;
        this.interstitialAutoplay = !this.video.paused;
        this.interstitialQueue.push(crossing);
        this.video.pause();
        return;
      }
    }
    if (
      this.lanes().every((lane) => lane.ahead(this.video.currentTime) >= 0.1)
    ) {
      this.ended = false;
      return;
    }
    this.generation++;
    for (const lane of this.lanes())
      if (lane.ahead(this.video.currentTime) < 0.1)
        // Seeking exactly to duration still needs the last segment. Otherwise
        // endOfStream() can shorten the duration to the buffered prefix.
        lane.next = independentIndex(
          lane.playlist,
          segmentAt(lane.playlist, this.video.currentTime),
        );
    if (
      this.main.ahead(this.video.currentTime) < 0.1 &&
      this.subtitleTracks.some((t) => ['cea-608', 'cea-708'].includes(t.format))
    ) {
      this.captions608.reset();
      this.captions708.reset();
      this.renderer708?.set([]);
      this.renderer608?.set([]);
      this.main.next = Math.max(0, this.main.next - 3);
      if (!this.subtitleManual) this.selectAutomaticSubtitles();
      if (this.selectedSubtitle.startsWith('hls-608-')) this.render608();
    }
    this.ended = false;
  }
  private ahead() {
    return bufferedAhead(this.video.buffered, this.video.currentTime);
  }

  private async refresh(lane: MediaLane) {
    const p = lane.playlist;
    if (!p.live) return;
    const age = performance.now() - lane.refreshedAt;
    const blocking = this.playlistLoader.blocking(p);
    if (
      blocking
        ? age < 100 ||
          (lane.next < p.segments.length &&
            lane.ahead(this.video.currentTime) < this.targetBuffer)
        : age < p.targetDuration * 1000
    )
      return;
    const token = this.generation,
      nextSequence =
        p.segments[lane.next]?.sequence ?? p.segments.at(-1)!.sequence + 1;
    const nextTime =
      p.segments[lane.next]?.start ??
      p.segments.at(-1)!.start + p.segments.at(-1)!.duration;
    const incoming = await this.playlistLoader.reload(
      p,
      performance.now() - lane.refreshedAt,
    );
    const unchanged = this.liveProgress.observe(incoming, performance.now());
    const staleAfter =
      this.source.liveStallTimeoutMs ??
      Math.max(30000, p.targetDuration * 3000);
    this.diagnostics.live.lanes[lane.role] = {
      unchangedMs: unchanged,
      stale: incoming.live && unchanged >= staleAfter,
    };
    this.diagnostics.live.stale = Object.values(
      this.diagnostics.live.lanes,
    ).some((l) => l.stale);
    this.diagnostics.live.unchangedMs = Math.max(
      ...Object.values(this.diagnostics.live.lanes).map((l) => l.unchangedMs),
    );
    if (
      incoming.live &&
      unchanged >=
        (this.source.liveRecoveryTimeoutMs ?? Math.max(120000, staleAfter * 2))
    )
      throw new Error(
        'HLS live playlist stopped advancing beyond recovery timeout',
      );
    const result = reconcileLive(incoming, p, nextSequence);
    if (result.restart) {
      const history = this.diagnostics.live.resetHistory;
      if (history) {
        history.push({
          reason: result.reason,
          role: lane.role,
          quality: this.selectedQuality,
          difference: timelineDifference(incoming, p),
        });
        if (history.length > 4) history.shift();
      }
      await this.restartLive(
        lane === this.main ? incoming : undefined,
        result.reason,
      );
      return;
    }
    const updated = result.playlist;
    lane.playlist = updated;
    if (lane === this.main) {
      this.dateRanges.update(updated);
      if (this.source.interstitials !== false)
        this.dateRangePreloads.update(updated, this.video.currentTime);
      for (const warning of updated.metadataWarnings ?? [])
        this.emit('metadatawarning', { type: 'daterange', message: warning });
    }
    lane.refreshedAt = performance.now();
    lane.next =
      token === this.generation
        ? segmentAt(updated, nextTime)
        : segmentAt(updated, this.video.currentTime);
    if (lane.next < 0) lane.next = updated.segments.length;
  }
  private async restartLive(incoming: Playlist | undefined, reason: string) {
    const now = performance.now();
    this.restartTimes = this.restartTimes.filter((at) => now - at < 60000);
    if (this.restartTimes.length >= 3)
      throw new Error('HLS live source repeatedly reset its timeline');
    this.restartTimes.push(now);
    const main = incoming ?? (await this.readPlaylist(this.main!.playlist.url));
    const audio = this.audio
      ? alignRendition(await this.readPlaylist(this.audio.playlist.url), main)
      : undefined;
    // Fetch and validate both playlists before releasing the old presentation.
    const play = !this.video.paused;
    this.initial = true;
    this.resumeAfterReset = play;
    this.generation++;
    this.subtitleAbort?.abort();
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    if (this.mediaUrl) URL.revokeObjectURL(this.mediaUrl);
    this.offsets.clear();
    this.keys.clear();
    this.identityKeys.clear();
    this.prefetchedKeys.clear();
    this.gaps = [];
    this.captions608.reset();
    this.captions708.reset();
    this.renderer708?.set([]);
    this.renderer608?.set([]);
    this.captions608Seen.clear();
    this.captions708Seen.clear();
    this.liveProgress.reset();
    this.ended = false;
    this.main = this.lane(
      main,
      'main',
      this.qualityLevels[this.selectedQuality]?.codecs,
    );
    this.main.next = independentIndex(
      main,
      segmentAt(
        main,
        Math.max(
          main.segments[0].start,
          main.segments.at(-1)!.start +
            main.segments.at(-1)!.duration -
            holdBack(main),
        ),
      ),
    );
    this.audio = audio ? this.lane(audio, 'audio') : undefined;
    if (this.audio)
      this.audio.next = segmentAt(audio!, main.segments[this.main.next].start);
    this.isLive = main.live;
    this.diagnostics.live.restarts++;
    this.diagnostics.live.reason = reason;
    this.diagnostics.live.stale = false;
    this.diagnostics.live.lanes = {};
    this.qualityTimeline = [{ at: 0, id: this.selectedQuality }];
    this.media = createMediaSource(this.video);
    this.mediaUrl = URL.createObjectURL(this.media);
    const opened = this.event(this.media, 'sourceopen');
    this.video.src = this.mediaUrl;
    await opened;
    this.media.duration = main.live ? Infinity : main.duration;
    this.state('buffering');
    this.emit('streamchange', { live: this.isLive });
    await this.prime();
  }
  async getThumbnail(time: number) {
    if (this.interstitialActive || !this.main) return;
    if (!this.thumbnails) {
      const images = this.master?.images
        ?.filter((v) => v.codecs === 'jpeg')
        .sort((a, b) => a.bandwidth - b.bandwidth);
      const iframe = this.master?.iframes
        ?.slice()
        .sort((a, b) => a.bandwidth - b.bandwidth)[0];
      if (!images?.length && !iframe) return;
      if (!images?.length) {
        this.thumbnails = new IFrameThumbnails(
          iframe!,
          this.client,
          () => this.main!.playlist,
          () => this.master?.variables ?? {},
          (data, key, sequence) => this.decrypt(data, key, sequence),
          (key) => this.importKey({ ...key, method: 'SAMPLE-AES' }),
          async (pes, key, sequence) => {
            if (pes.some((p) => p.type === 0x24))
              throw new Error('SAMPLE-AES TS supports AVC/AAC/AC-3 only');
            const imported = await this.importKey(key);
            const iv = key.iv ?? new Uint8Array(16);
            if (!key.iv)
              new DataView(iv.buffer).setBigUint64(8, BigInt(sequence));
            return decryptSamplePes(pes, imported, iv);
          },
        );
      } else
        this.thumbnails = new ImageThumbnails(
          images[0],
          this.client,
          () => this.main!.playlist,
          async (data, segment) => {
            if (!segment.key) return data;
            if (
              !['AES-128', 'AES-256-GCM'].includes(segment.key.method) ||
              segment.key.format !== 'identity'
            )
              throw new Error('Unsupported image encryption');
            return this.decrypt(data, segment.key, segment.sequence);
          },
          () => this.master?.variables ?? {},
        );
    }
    return this.thumbnails.get(time);
  }
  skipInterstitial() {
    return this.interstitialSession?.skipNow() ?? false;
  }
  get presentation(): HlsEngine | null | undefined {
    return this.interstitialActive
      ? (this.interstitialPlayer ?? null)
      : undefined;
  }
  get selectedSubtitleTrack() {
    return this.selectedSubtitle;
  }
  get timelineMarkers() {
    return [
      ...this.dateRanges.markers,
      ...[...this.interstitialRanges.values()].map((event) =>
        interstitialMarker(event, this.main?.playlist.duration ?? 0),
      ),
    ];
  }
  private async playInterstitial(event: Interstitial) {
    const primary = this.main!.playlist;
    const oldAudio = this.audio?.playlist;
    const rate = this.video.playbackRate;
    const post = event.range.cue.includes('POST');
    let scheduled = event.range.cue.includes('PRE')
      ? this.video.currentTime
      : event.range.start;
    if (post) scheduled = this.video.duration;
    if (this.interstitialResumeBatch?.start === event.range.start)
      scheduled = this.interstitialResumeBatch.resume;
    if (event.snap.includes('OUT'))
      scheduled = snapInterstitial(
        scheduled,
        this.lanes().map((l) => l.playlist),
        'OUT',
      );
    this.interstitialActive = true;
    this.generation++;
    this.subtitleAbort?.abort();
    this.renderer708?.set([]);
    this.renderer608?.set([]);
    this.ttmlRenderer?.destroy();
    this.ttmlRenderer = undefined;
    if (this.textTrack) this.textTrack.mode = 'disabled';
    let played = 0,
      cancelled = false,
      skipped = false;
    this.diagnostics.interstitial = {
      active: true,
      id: event.range.id,
      skippable: false,
    };
    this.emit('interstitialstart', {
      id: event.range.id,
      scheduled,
      occupies: event.occupies,
      style: event.style,
    });
    try {
      const resolved = await resolveInterstitial(
        event,
        this.client,
        this.primarySession,
        event.startOffset,
        (url) => this.dateRangePreloads.take(event.range.id, url),
      );
      await this.eme?.destroy();
      this.eme = undefined;
      this.interstitialSession = new InterstitialSession(
        this.video,
        event,
        resolved.skip,
        this.abort.signal,
        (name, detail) => {
          if (name === 'interstitialprogress')
            Object.assign(this.diagnostics.interstitial, detail);
          this.emit(name, detail);
        },
      );
      ({ played, cancelled, skipped } = await this.interstitialSession.run(
        resolved.assets,
        (url) => {
          this.interstitialPlayer = new HlsEngine(
            this.video,
            {
              protocol: 'hls',
              url,
              network: {
                recoveryWindowMs: 5000,
                retries: 1,
                ...this.source.network,
              },
              drm: this.source.drm,
              abr: this.source.abr,
              autoplay: this.interstitialAutoplay,
              interstitials: false,
              interstitialAsset: true,
              targetBuffer: this.targetBuffer,
              audioLanguage: this.source.audioLanguage,
              subtitleLanguage: this.source.subtitleLanguage,
            },
            (resource) =>
              resource.range || resource.rangeStart !== undefined
                ? undefined
                : this.dateRangePreloads.take(event.range.id, resource.url),
          );
          for (const type of [
            'catalog',
            'audiochange',
            'videochange',
            'videotracks',
            'qualitylevels',
            'qualitychange',
            'subtitletracks',
            'subtitlechange',
            'subtitlemetrics',
            'caption',
            'captionwarning',
            'metadata',
            'metadatawarning',
          ]) {
            const child = this.interstitialPlayer;
            child.addEventListener(
              type,
              (event) => this.emit(type, (event as CustomEvent).detail),
              { signal: child.abort.signal },
            );
          }
          return this.interstitialPlayer;
        },
      ));
    } catch (error) {
      this.abort.signal.throwIfAborted();
      cancelled = true;
      this.emit('interstitialwarning', {
        id: event.range.id,
        message: String(error),
      });
    } finally {
      this.interstitialSession = undefined;
      this.interstitialPlayer = undefined;
    }
    this.abort.signal.throwIfAborted();
    let resume =
      this.pendingJump ??
      interstitialResume(event, scheduled, played, cancelled);
    this.pendingJump = undefined;
    this.interstitialResumeBatch = this.interstitialQueue.length
      ? { start: event.range.start, resume }
      : undefined;
    const main = primary.live
      ? alignRendition(await this.readPlaylist(primary.url), primary)
      : primary;
    const audio = oldAudio
      ? oldAudio.live
        ? alignRendition(await this.readPlaylist(oldAudio.url), main)
        : oldAudio
      : undefined;
    if (event.snap.includes('IN'))
      resume = snapInterstitial(
        resume,
        [main, ...(audio ? [audio] : [])],
        'IN',
      );
    const end = main.segments.at(-1)!.start + main.segments.at(-1)!.duration;
    resume = Math.max(main.segments[0].start, Math.min(resume, end - 0.001));
    this.initial = true;
    this.resumeAfterReset = !post && this.interstitialAutoplay;
    this.postRollEnded = post;
    this.resumePosition = resume;
    this.primaryPosition = resume;
    this.dateRanges.reposition(resume);
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    if (this.mediaUrl) URL.revokeObjectURL(this.mediaUrl);
    this.video.playbackRate = rate;
    this.offsets.clear();
    this.captions608.reset();
    this.captions708.reset();
    this.captions608Seen.clear();
    this.captions708Seen.clear();
    this.gaps = [];
    this.ended = false;
    this.main = this.lane(
      main,
      'main',
      this.qualityLevels[this.selectedQuality]?.codecs,
    );
    this.main.next = independentIndex(main, segmentAt(main, resume));
    this.audio = audio
      ? this.lane(
          audio,
          'audio',
          this.qualityLevels[this.selectedQuality]?.codecs,
        )
      : undefined;
    if (this.audio)
      this.audio.next = independentIndex(
        audio!,
        segmentAt(audio!, main.segments[this.main.next].start),
      );
    if (this.source.drm)
      this.eme = new EmeController(this.video, this.source.drm, (error) =>
        this.fail(error),
      );
    this.media = createMediaSource(this.video);
    this.mediaUrl = URL.createObjectURL(this.media);
    const opened = this.event(this.media, 'sourceopen');
    this.video.src = this.mediaUrl;
    await opened;
    this.media.duration = main.live ? Infinity : end;
    await this.prime();
    this.interstitialActive = false;
    this.publishCatalog();
    this.diagnostics.interstitial = { active: false };
    this.interstitialEnd = {
      id: event.range.id,
      played,
      resume,
      cancelled,
      skipped,
    };
  }
  private assertLayout(
    prepared: PreparedSegment,
    lane: MediaLane,
    externalAudio = !!this.audio,
  ) {
    if (
      lane.role === 'main' &&
      externalAudio &&
      prepared.tracks.some((t) => t.kind === 'audio')
    )
      throw new Error('External audio requires a video-only main rendition');
    if (
      lane.role === 'main' &&
      this.source.media === 'audio' &&
      prepared.tracks.some((t) => t.kind === 'video')
    )
      throw new Error('Audio-only mode requires an audio-only rendition');
    if (
      lane.role === 'main' &&
      this.master &&
      this.mediaMode === 'video' &&
      !prepared.tracks.some((t) => t.kind === 'video')
    )
      throw new Error('Video rendition contains no supported video track');
    const codecs = prepared.tracks.map((t) => t.codec).join(',');
    if (
      !supportsMediaType(
        prepared.mime ??
          `${prepared.tracks.some((t) => t.kind === 'video') ? 'video' : 'audio'}/mp4; codecs="${codecs}"`,
      )
    )
      throw new Error('Unsupported browser codec: ' + codecs);
  }
  private async ensureProtection(
    prepared: PreparedSegment,
    capabilities = prepared.tracks,
  ) {
    const protectedTracks = prepared.tracks.filter((t) => t.encryption);
    if (!protectedTracks.length) return;
    const retain = async () => {
      const starts = this.lanes().map((lane) =>
        lane.buffer?.buffered.length ? lane.buffer.buffered.start(0) : 0,
      );
      await this.eme!.retainKeys(
        protectedTracks,
        prepared.segment.start + prepared.segment.duration,
        Math.min(...starts, prepared.segment.start),
      );
    };
    if (this.source.drm) {
      await retain();
      await this.eme!.ensure(capabilities);
      const init = playlistInitData(
        prepared.segment.keys ?? [],
        this.source.drm.keySystem,
      );
      if (init) await this.eme!.requestInitData(init);
      return;
    }
    const key = prepared.segment.key;
    if (
      !key ||
      key.format !== 'identity' ||
      !(key.versions ?? [1]).includes(1) ||
      !key.url ||
      !['SAMPLE-AES', 'SAMPLE-AES-CTR'].includes(key.method)
    )
      throw new Error(
        'Encrypted fMP4 requires DRM configuration or an identity key',
      );
    const id = JSON.stringify([key.url, key.scope, key.method]);
    let pending = this.identityKeys.get(id);
    if (!pending) {
      pending = this.client.get({ url: key.url }).then((result) => {
        if (result.data.length !== 16)
          throw new Error('Sample encryption identity key must be 16 bytes');
        return result.data;
      });
      if (this.identityKeys.size >= 32)
        this.identityKeys.delete(this.identityKeys.keys().next().value!);
      this.identityKeys.set(id, pending);
      void pending.catch(() => {
        if (this.identityKeys.get(id) === pending) this.identityKeys.delete(id);
      });
    }
    const raw = await pending;
    const hex = (bytes: Uint8Array) =>
      Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('');
    const clearKeys = Object.fromEntries(
      protectedTracks.map((t) => [hex(t.encryption!.kid), hex(raw)]),
    );
    if (!this.eme)
      this.eme = new EmeController(
        this.video,
        { keySystem: 'org.w3.clearkey', clearKeys },
        (error) => this.fail(error),
      );
    else this.eme.addClearKeys(clearKeys);
    await retain();
    await this.eme.ensure(capabilities);
    await this.eme.requestKeyIds(protectedTracks);
  }
  private async appendPrepared(lane: MediaLane, prepared: PreparedSegment) {
    if (lane.role === 'main')
      this.diagnostics.unsupportedCaptions = prepared.ignoredCaptions.filter(
        (t) => !['c608', 'c708'].includes(t.format),
      );
    this.assertLayout(prepared, lane);
    await this.ensureProtection(prepared);
    lane.configure(this.media!, prepared);
    let offset =
      lane.role === 'audio'
        ? lane.discontinuity === prepared.segment.discontinuity
          ? lane.offset
          : this.offsets.get(prepared.segment.discontinuity)
        : lane.discontinuity !== prepared.segment.discontinuity
          ? prepared.segment.start - prepared.rawStart
          : lane.offset;
    if (offset === undefined)
      throw new Error('Audio discontinuity has no video clock anchor');
    if (
      lane.role === 'audio' &&
      lane.discontinuity !== prepared.segment.discontinuity &&
      Math.abs(prepared.rawStart + offset - prepared.segment.start) >
        Math.max(1, lane.playlist.targetDuration)
    ) {
      // Rendition playlists have already been aligned by PDT or sequence. A
      // different raw clock must not turn all audio timestamps negative after reset.
      offset = prepared.segment.start - prepared.rawStart;
      this.diagnostics.audioClockRebases++;
    }
    if (
      lane.role === 'main' &&
      !this.offsets.has(prepared.segment.discontinuity)
    )
      this.offsets.set(prepared.segment.discontinuity, offset);
    await lane.append(prepared, offset, (buffer, action) =>
      this.operation(buffer, action),
    );
    if (lane === this.main && prepared.inband) {
      const inventory = prepared.inband.tracks;
      if (!this.master && inventory.some((t) => t.format === 'aac')) {
        const tracks = inventory
          .filter((t) => t.format === 'aac')
          .map((t) => ({
            ...t,
            name: 'ts-audio-' + t.pid,
            embeddedAudioPid: t.pid,
            label: 'AAC',
          }));
        const chosen =
          tracks.find((t) => t.pid === lane.audioPid) ??
          (lane.audioPid === undefined ? tracks[0] : undefined);
        if (!chosen)
          throw new Error('Selected audio PID is missing in this segment');
        if (JSON.stringify(this.audioTracks) !== JSON.stringify(tracks)) {
          this.audioTracks = tracks;
          this.selectedAudioTrack = chosen.name;
          this.emit('audiotracks', tracks);
          this.emit('audiochange', chosen);
        }
      }
      const dvbTracks = inventory
        .filter((t) => t.format === 'dvb')
        .map((t) => ({
          ...t,
          name: 'ts-dvb-' + t.pid + '-' + t.page,
          label: t.language.toUpperCase(),
        }));
      if (
        JSON.stringify(
          this.subtitleTracks.filter((t) => t.format === 'dvb'),
        ) !== JSON.stringify(dvbTracks)
      ) {
        this.subtitleTracks = [
          ...this.subtitleTracks.filter((t) => t.format !== 'dvb'),
          ...dvbTracks,
        ];
        this.emit('subtitletracks', this.subtitleTracks);
      }
      this.dvb.remember(prepared, offset);
      if (this.source.resumeSubtitle !== undefined && !this.subtitleManual) {
        const name = this.source.resumeSubtitle;
        if (!name || this.subtitleTracks.some((t) => t.name === name))
          this.selectSubtitleTrack(name);
      }
    }
    if (prepared.metadataError)
      this.emit('metadatawarning', prepared.metadataError);
    for (const item of prepared.metadata)
      this.emit('metadata', {
        ...item,
        time: item.time + offset,
        lane: lane.role,
      });
    if (lane.role === 'main') {
      this.captions608.update(
        prepared.captionPackets,
        offset,
        prepared.segment.start,
        prepared.segment.start + prepared.segment.duration,
        prepared.segment.discontinuity,
        this.video.currentTime,
        lane !== this.main,
      );
      this.diagnostics.captions608.packets += prepared.captionPackets.length;
      this.diagnostics.captions608.parityErrors = this.captions608.parityErrors;
      this.diagnostics.captions608.events = this.captions608.events.filter(
        (e) => e.rows.length && !e.checkpoint,
      ).length;
      this.diagnostics.captions608.warning = prepared.captionError ?? '';
      for (const service of [1, 2, 3, 4]) {
        const name = 'hls-608-' + service;
        if (this.subtitleTracks.some((t) => t.name === name)) continue;
        const group = this.qualityLevels[this.selectedQuality]?.closedCaptions;
        const metadata = this.master?.renditions.find(
          (r) =>
            r.type === 'CLOSED-CAPTIONS' &&
            r.group === group &&
            r.instreamId === 'CC' + service,
        );
        if (
          !metadata &&
          !this.captions608.events.some(
            (e) => e.service === service && e.rows.length,
          )
        )
          continue;
        this.subtitleTracks.push({
          name,
          format: 'cea-608',
          service,
          language: metadata?.language ?? 'und',
          label: (metadata?.name ? metadata.name + ' · ' : '') + 'CC' + service,
          default: metadata?.default ?? false,
          autoselect: metadata?.autoselect ?? false,
          forced: false,
        });
        this.emit('subtitletracks', this.subtitleTracks);
      }
      if (!this.subtitleManual) this.selectAutomaticSubtitles();
      if (this.selectedSubtitle.startsWith('hls-608-')) this.render608();
    }
    if (lane.role === 'main') {
      this.captions708.update(
        prepared.digitalPackets,
        offset,
        prepared.segment.start,
        prepared.segment.start + prepared.segment.duration,
        prepared.segment.discontinuity,
        this.video.currentTime,
        lane !== this.main,
      );
      this.diagnostics.captions708.packets += prepared.digitalPackets.length;
      this.diagnostics.captions708.errors = this.captions708.errors;
      this.diagnostics.captions708.events = this.captions708.events.length;
      const services = new Set(this.captions708.events.map((e) => e.service));
      for (const service of services) {
        const name = 'hls-708-' + service;
        if (this.subtitleTracks.some((t) => t.name === name)) continue;
        const group = this.qualityLevels[this.selectedQuality]?.closedCaptions;
        const metadata = this.master?.renditions.find(
          (r) =>
            r.type === 'CLOSED-CAPTIONS' &&
            r.group === group &&
            r.instreamId === 'SERVICE' + service,
        );
        this.subtitleTracks.push({
          name,
          format: 'cea-708',
          service,
          language: metadata?.language ?? 'und',
          label: metadata?.name ?? 'Service ' + service,
          default: metadata?.default ?? false,
          autoselect: metadata?.autoselect ?? false,
          forced: false,
        });
        this.emit('subtitletracks', this.subtitleTracks);
      }
      if (!this.subtitleManual) this.selectAutomaticSubtitles();
      this.render708();
    }
    this.diagnostics.objects++;
    if (lane.role === 'main') {
      this.abr.observe(prepared.bytes, prepared.elapsed);
      this.diagnostics.bandwidth = this.abr.estimate;
    }
  }
  private skipDeclaredGaps(lane: MediaLane) {
    while (lane.playlist.segments[lane.next]?.gap) {
      const segment = lane.playlist.segments[lane.next++];
      const gap = {
        start: segment.start,
        end: segment.start + segment.duration,
      };
      if (!this.gaps.some((g) => g.start === gap.start && g.end === gap.end)) {
        this.gaps.push(gap);
        this.diagnostics.declaredGaps++;
      }
    }
    this.gaps = this.gaps.filter((g) => g.end >= this.video.currentTime - 35);
  }
  private async prime(
    preloaded?: { lane: MediaLane; prepared: PreparedSegment }[],
  ) {
    for (const lane of this.lanes()) this.skipDeclaredGaps(lane);
    // Install every SourceBuffer before appending media, preserving shared A/V ownership.
    let first: { lane: MediaLane; prepared: PreparedSegment }[] =
      preloaded ?? [];
    for (; !first.length; ) {
      try {
        first = await Promise.all(
          this.lanes().map(async (lane) => ({
            lane,
            prepared: await lane.prepare(),
          })),
        );
        break;
      } catch (error) {
        if (!retryable(error) || !(await this.steerAfterFailure())) throw error;
      }
    }
    for (const { prepared } of first)
      await this.ensureProtection(
        prepared,
        first.flatMap((item) => item.prepared.tracks),
      );
    for (const { lane, prepared } of first) {
      this.assertLayout(prepared, lane);
      lane.configure(this.media!, prepared);
    }
    for (const { lane, prepared } of first) {
      await this.appendPrepared(lane, prepared);
      lane.next++;
    }
    this.dateRanges.update(this.main!.playlist);
    if (this.source.interstitials !== false)
      this.dateRangePreloads.update(
        this.main!.playlist,
        this.video.currentTime,
      );
    for (const warning of this.main!.playlist.metadataWarnings ?? [])
      this.emit('metadatawarning', { type: 'daterange', message: warning });
    this.publishCatalog();
    if (this.subtitleManual)
      this.selectSubtitleTrack(this.selectedSubtitle, true);
    else this.selectAutomaticSubtitles();
    for (const lane of this.lanes())
      this.liveProgress.observe(lane.playlist, performance.now());
  }
  private async run() {
    await this.prime();
    while (!this.abort.signal.aborted && !this.failed) {
      if (this.interstitialQueue.length) {
        if (this.interstitialEnd) {
          this.emit('interstitialend', this.interstitialEnd);
          this.interstitialEnd = undefined;
        }
        await this.playInterstitial(this.interstitialQueue.shift()!);
        continue;
      }
      if (this.steering && !this.initial) {
        await this.steering.refresh(this.abr.estimate);
        await this.applySteering();
      }
      if (this.switches.length) {
        const request = this.switches.shift()!;
        try {
          const index =
            request.kind === 'video'
              ? this.videoTracks.findIndex(
                  (track) => track.name === request.videoName,
                )
              : request.index;
          await this.switchRendition(request.kind, index);
          request.resolve();
        } catch (error) {
          request.reject(error);
        }
        continue;
      }
      for (const lane of this.lanes()) {
        try {
          await this.refresh(lane);
        } catch (error) {
          if (retryable(error) && (await this.steerAfterFailure())) break;
          throw error;
        }
        if (lane !== this.main && lane !== this.audio) break;
        this.skipDeclaredGaps(lane);
      }
      if (
        this.autoQuality &&
        !this.initial &&
        !this.video.paused &&
        performance.now() >= this.abrRetryAt
      ) {
        const next = this.abr.choose(
          this.qualityLevels,
          this.selectedQuality,
          this.ahead(),
          this.targetBuffer,
          performance.now(),
        );
        if (next !== this.selectedQuality) {
          try {
            await this.switchRendition('quality', next);
          } catch (error) {
            this.diagnostics.abrWarning =
              error instanceof Error ? error.message : String(error);
            this.abr.quarantine(
              next,
              performance.now(),
              this.diagnostics.abrWarning,
            );
            this.abrRetryAt = performance.now() + 1000;
          }
        }
      }
      const p = this.main!.playlist;
      if (this.isLive !== p.live) {
        this.isLive = p.live;
        this.emit('streamchange', { live: p.live });
        if (!p.live)
          this.media!.duration =
            p.segments.at(-1)!.start + p.segments.at(-1)!.duration;
      }
      // Seek inside a fresh GOP only after its first picture is decoded. A
      // boundary seek can establish that initial picture for non-zero windows.
      const awaitInitialPicture =
        this.initial &&
        this.resumePosition !== undefined &&
        this.video.buffered.length > 0 &&
        this.resumePosition > this.video.buffered.start(0) + 0.1 &&
        this.video.readyState < 2;
      if (
        awaitInitialPicture &&
        this.video.buffered.start(0) > 0.1 &&
        this.video.currentTime < this.video.buffered.start(0)
      )
        this.video.currentTime = this.video.buffered.start(0) + 0.001;
      if (
        this.initial &&
        !awaitInitialPicture &&
        this.video.buffered.length &&
        (this.resumePosition === undefined ||
          this.video.buffered.end(this.video.buffered.length - 1) >=
            this.resumePosition)
      ) {
        const startPosition = Math.max(
          this.video.buffered.start(0) + 0.001,
          Math.min(
            this.resumeAfterReset !== undefined
              ? (this.resumePosition ?? 0)
              : (this.source.startTime ?? 0),
            this.video.buffered.end(0) - 0.001,
          ),
        );
        // A new presentation already starts at zero. Avoid racing a frame-sized
        // initial seek against the first play request.
        if (
          startPosition > 0.1 ||
          this.video.currentTime > 0.1 ||
          (this.source.startTime ?? 0) > 0 ||
          (this.resumePosition ?? 0) > 0
        ) {
          const restored =
            this.resumePosition !== undefined
              ? this.event(this.video, 'seeked')
              : undefined;
          this.video.currentTime = startPosition;
          if (restored) {
            // Keep pumping media while the decoder seeks. Waiting here can
            // starve browsers that need another appended fragment to finish.
            this.resumeSeekDeadline = performance.now() + 250;
            void restored
              .then(() => {
                if (this.abort.signal.aborted) return;
                this.resumeSeekDeadline = 0;
                if (this.interstitialEnd) {
                  this.emit('interstitialend', this.interstitialEnd);
                  this.interstitialEnd = undefined;
                }
              })
              .catch((error) => this.fail(error));
          }
        }
        if (this.interstitialEnd && !this.resumeSeekDeadline) {
          this.emit('interstitialend', this.interstitialEnd);
          this.interstitialEnd = undefined;
        }
        this.mediaMode = this.main!.tracks.some((t) => t.kind === 'video')
          ? 'video'
          : 'audio';
        if (!this.availableMediaModes.length)
          this.availableMediaModes = [this.mediaMode];
        this.initial = false;
        const autoplay =
          this.resumeAfterReset ?? this.source.autoplay !== false;
        this.resumeAfterReset = undefined;
        this.resumePosition = undefined;
        if (!this.preRollDone) {
          this.preRollDone = true;
          this.dateRanges.phase('PRE');
        }
        if (this.interstitialQueue.length) continue;
        if (autoplay) void this.play();
        else if (this.postRollEnded) this.state('ended');
      }
      if (!this.video.paused && this.video.readyState < 3) {
        const position =
          declaredGapPosition(
            this.video.buffered,
            this.video.currentTime,
            this.gaps,
          ) ?? nextGapPosition(this.video.buffered, this.video.currentTime);
        if (position !== undefined) this.video.currentTime = position;
      }
      this.updateDiagnostics();
      if (this.media?.readyState === 'open' && p.live) {
        const last = p.segments.at(-1)!;
        // Rendition alignment may place older advertised segments before the
        // presentation's zero. Preserve those timestamps for synchronization,
        // but MSE only accepts a nonnegative seekable range.
        this.media.setLiveSeekableRange(
          Math.max(0, p.segments[0].start),
          Math.max(0, last.start + last.duration),
        );
      }
      const candidates = this.lanes()
        .filter(
          (lane) =>
            lane.next < lane.playlist.segments.length &&
            lane.ahead(this.video.currentTime) < this.targetBuffer,
        )
        .sort(
          (a, b) =>
            a.ahead(this.video.currentTime) - b.ahead(this.video.currentTime),
        );
      let lane = candidates[0];
      if (
        lane?.role === 'audio' &&
        !this.offsets.has(lane.playlist.segments[lane.next].discontinuity)
      ) {
        if (this.main!.next < this.main!.playlist.segments.length)
          lane = this.main!;
        else throw new Error('Audio/video discontinuities do not match');
      }
      if (!lane) {
        if (
          !p.live &&
          this.lanes().every(
            (l) => !l.playlist.live && l.next >= l.playlist.segments.length,
          ) &&
          !this.ended &&
          this.media?.readyState === 'open' &&
          (!this.video.seeking || performance.now() >= this.resumeSeekDeadline)
        ) {
          this.media.endOfStream();
          this.ended = true;
        }
        await delay(150, this.abort.signal);
        continue;
      }
      const token = this.generation;
      try {
        const prepared = await lane.prepare();
        if (token !== this.generation) continue;
        await this.appendPrepared(lane, prepared);
        if (token === this.generation) lane.next++;
      } catch (error) {
        this.abort.signal.throwIfAborted();
        if (token !== this.generation) continue;
        if (
          (retryable(error) || error instanceof EmergencySwitch) &&
          (await this.steerAfterFailure())
        )
          continue;
        if (
          lane.role !== 'main' ||
          !this.autoQuality ||
          this.selectedQuality <= 0
        )
          throw error;
        await this.recoverQuality(error);
        continue;
      }
      const cutoff = this.video.currentTime - 30;
      if (
        cutoff > 0 &&
        lane.buffer!.buffered.length &&
        lane.buffer!.buffered.start(0) < cutoff
      )
        await this.operation(lane.buffer!, () =>
          lane.buffer!.remove(0, cutoff),
        );
    }
  }

  /** Preflight all media before replacing incompatible SourceBuffer ownership. */
  private async replaceTopology(
    main: Playlist,
    audio: Playlist | undefined,
    audioName: string,
    subtitleName: string,
  ) {
    const resume = Math.max(
      main.segments[0].start,
      Math.min(
        this.video.currentTime,
        main.segments.at(-1)!.start + main.segments.at(-1)!.duration - 0.001,
      ),
    );
    const codec = this.qualityLevels[this.selectedQuality]?.codecs;
    const mainLane = this.lane(main, 'main', codec);
    mainLane.next = independentIndex(main, segmentAt(main, resume));
    const audioLane = audio ? this.lane(audio, 'audio', codec) : undefined;
    if (audioLane)
      audioLane.next = independentIndex(
        audio!,
        segmentAt(audio!, main.segments[mainLane.next].start),
      );
    const first = await Promise.all(
      [mainLane, ...(audioLane ? [audioLane] : [])].map(async (lane) => ({
        lane,
        prepared: await lane.prepare(),
      })),
    );
    for (const { lane, prepared } of first)
      this.assertLayout(prepared, lane, !!audioLane);
    const play = this.initial
      ? (this.resumeAfterReset ?? this.source.autoplay !== false)
      : !this.video.paused;
    const rate = this.video.playbackRate;
    this.generation++;
    this.initial = true;
    this.resumeAfterReset = play;
    this.resumePosition = resume;
    this.primaryPosition = resume;
    this.dateRanges.reposition(resume);
    this.subtitleAbort?.abort();
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    if (this.mediaUrl) URL.revokeObjectURL(this.mediaUrl);
    this.video.playbackRate = rate;
    this.offsets.clear();
    this.captions608.reset();
    this.captions708.reset();
    this.captions608Seen.clear();
    this.captions708Seen.clear();
    this.renderer708?.set([]);
    this.renderer608?.set([]);
    this.gaps = [];
    this.liveProgress.reset();
    this.ended = false;
    this.main = mainLane;
    this.audio = audioLane;
    this.selectedAudioTrack = audioName;
    this.selectedSubtitle = subtitleName;
    this.qualityTimeline = [{ at: 0, id: this.selectedQuality }];
    this.media = createMediaSource(this.video);
    this.mediaUrl = URL.createObjectURL(this.media);
    const opened = this.event(this.media, 'sourceopen');
    this.video.src = this.mediaUrl;
    await opened;
    this.media.duration = main.live ? Infinity : main.duration;
    this.diagnostics.topologySwitches++;
    this.state('buffering');
    await this.prime(first);
  }
  private async steerAfterFailure() {
    if (!this.steering) return false;
    this.steering.penalize();
    return this.applySteering();
  }
  private async applySteering() {
    const steering = this.steering;
    if (!steering || steering.diagnostics.pathway === this.appliedPathway)
      return false;
    const catalog = steering.catalog();
    const previous = {
      master: this.master,
      quality: this.qualityLevels,
      audio: this.audioTracks,
      subtitles: this.subtitleTracks,
      main: this.main,
      audioLane: this.audio,
      selectedQuality: this.selectedQuality,
      videoTracks: this.videoTracks,
      selectedVideo: this.selectedVideoTrack,
      videoName: this.videoName,
      selectedAudio: this.selectedAudioTrack,
      selectedSubtitle: this.selectedSubtitle,
      qualityTimeline: this.qualityTimeline,
      media: this.media,
    };
    try {
      const replacement = pathwayLadder(
        catalog.variants,
        this.qualityLevels[this.selectedQuality],
        this.mediaMode,
        (mime) => supportsMediaType(mime),
      );
      const selected = replacement.levels[replacement.index];
      const oldAudio = this.audioTracks.find(
        (t) => t.name === this.selectedAudioTrack,
      );
      const oldSubtitle = this.subtitleTracks.find(
        (t) => t.name === this.selectedSubtitle,
      );
      const audio = catalog.renditions.filter(
        (r) => r.type === 'AUDIO' && r.group === selected.audio && r.url,
      );
      const subtitles = catalog.renditions.filter(
        (r) =>
          r.type === 'SUBTITLES' && r.group === selected.subtitles && r.url,
      );
      const nextAudio =
        matchingRendition(audio, oldAudio) ??
        selectRendition(audio, 'audio', {
          language: oldAudio?.language ?? this.source.audioLanguage,
          systemLanguages:
            this.source.preferredLanguages ?? navigator.languages,
        });
      if (audio.length && !nextAudio)
        throw new Error(
          'Steering pathway has no automatically selectable audio',
        );
      const topologyChanged = !!this.audio !== !!nextAudio;
      const nextSubtitle =
        matchingRendition(subtitles, oldSubtitle) ??
        (!this.subtitleManual
          ? selectRendition(subtitles, 'subtitles', {
              language: this.source.subtitleLanguage,
              systemLanguages:
                this.source.preferredLanguages ??
                (nextAudio?.language
                  ? [nextAudio.language]
                  : navigator.languages),
            })
          : undefined);
      this.qualityLevels = replacement.levels;
      this.audioTracks = audio.map((r, i) => ({
        ...r,
        name: 'hls-audio-' + i,
        label: r.name,
      }));
      this.subtitleTracks = [
        ...subtitles.map((r, i) => ({
          ...r,
          name: 'hls-sub-' + i,
          label: r.name,
          format: 'webvtt',
        })),
        ...this.subtitleTracks.filter((t) => !t.url),
      ];
      const audioIndex = nextAudio ? audio.indexOf(nextAudio) : -1;
      const subtitleName = nextSubtitle
        ? 'hls-sub-' + subtitles.indexOf(nextSubtitle)
        : oldSubtitle && !oldSubtitle.url
          ? oldSubtitle.name
          : '';
      this.selectedQuality = replacement.index;
      this.qualityTimeline = this.qualityTimeline.map((item) => ({
        ...item,
        id: pathwayQuality(
          this.qualityLevels,
          previous.quality[item.id] ??
            previous.quality[previous.selectedQuality],
        ),
      }));
      for (const item of this.switches.splice(0))
        item.reject(
          new Error(
            'Rendition inventory changed; choose from the updated tracks',
          ),
        );
      this.master = catalog;
      if (topologyChanged) {
        const main = alignRendition(
          await this.readPlaylist(
            videoRenditions(this.master, selected, this.videoName).url,
            0,
          ),
          this.main!.playlist,
        );
        const audioPlaylist = nextAudio
          ? alignRendition(await this.readPlaylist(nextAudio.url!, 0), main)
          : undefined;
        const selectedAudio = nextAudio
          ? this.audioTracks[audioIndex].name
          : '';
        await this.replaceTopology(
          main,
          audioPlaylist,
          selectedAudio,
          subtitleName,
        );
        this.publishVideo(selected);
        this.appliedPathway = steering.diagnostics.pathway;
        for (const level of this.qualityLevels) this.abr.clear(level.id);
        this.emit('qualitylevels', this.qualityLevels);
        this.emit('audiotracks', this.audioTracks);
        this.emit('audiochange', this.audioTracks[audioIndex] ?? null);
        this.emit('subtitletracks', this.subtitleTracks);
        this.emit('pathwaychange', { pathway: this.appliedPathway });
        return true;
      }
      if (!this.main?.buffer) {
        const old = this.main!;
        const playlist = alignRendition(
          await this.readPlaylist(
            videoRenditions(this.master, selected, this.videoName).url,
            0,
          ),
          old.playlist,
        );
        this.main = this.lane(playlist, 'main', selected.codecs);
        this.main.next = independentIndex(
          playlist,
          segmentAt(playlist, old.playlist.segments[old.next]?.start ?? 0),
        );
        if (this.audio) {
          const track = this.audioTracks[audioIndex];
          this.selectedAudioTrack = track.name;
          const audio = alignRendition(
            await this.readPlaylist(track.url, 0),
            playlist,
          );
          this.audio = this.lane(audio, 'audio', selected.codecs);
          this.audio.next = independentIndex(
            audio,
            segmentAt(audio, playlist.segments[this.main.next].start),
          );
        }
        this.publishVideo(selected);
        this.appliedPathway = steering.diagnostics.pathway;
        this.selectSubtitleTrack(subtitleName, true);
        for (const level of this.qualityLevels) this.abr.clear(level.id);
        this.emit('qualitylevels', this.qualityLevels);
        this.emit('audiotracks', this.audioTracks);
        this.emit('subtitletracks', this.subtitleTracks);
        this.emit('pathwaychange', { pathway: this.appliedPathway });
        return true;
      }
      await this.switchRendition('quality', this.selectedQuality, true);
      if (this.audio) {
        await this.switchRendition('audio', audioIndex, true);
      }
      this.appliedPathway = steering.diagnostics.pathway;
      this.selectSubtitleTrack(subtitleName, true);
      for (const level of this.qualityLevels) this.abr.clear(level.id);
      this.emit('qualitylevels', this.qualityLevels);
      this.emit('audiotracks', this.audioTracks);
      this.emit('subtitletracks', this.subtitleTracks);
      this.emit('pathwaychange', { pathway: this.appliedPathway });
      this.publishCatalog();
      return true;
    } catch (error) {
      this.abort.signal.throwIfAborted();
      // A committed MSE replacement cannot safely reuse the detached old buffers.
      if (this.media !== previous.media) throw error;
      if (!previous.main?.buffer) {
        this.main = previous.main;
        this.audio = previous.audioLane;
      } else if (
        this.main !== previous.main ||
        this.audio !== previous.audioLane
      )
        this.appliedPathway = '!pending';
      this.master = previous.master;
      this.qualityLevels = previous.quality;
      this.audioTracks = previous.audio;
      this.subtitleTracks = previous.subtitles;
      this.selectedQuality = previous.selectedQuality;
      this.videoTracks = previous.videoTracks;
      this.selectedVideoTrack = previous.selectedVideo;
      this.videoName = previous.videoName;
      this.selectedAudioTrack = previous.selectedAudio;
      this.selectedSubtitle = previous.selectedSubtitle;
      this.qualityTimeline = previous.qualityTimeline;
      steering.diagnostics.warning =
        error instanceof Error ? error.message : String(error);
      steering.penalize();
      return false;
    }
  }
  private async recoverQuality(error: unknown) {
    const previous = this.selectedQuality;
    const reason = error instanceof Error ? error.message : String(error);
    this.abr.quarantine(previous, performance.now(), reason);
    if (error instanceof EmergencySwitch)
      this.diagnostics.abrRecovery.aborted++;
    let index =
      error instanceof EmergencySwitch
        ? error.index
        : this.abr.fallback(this.qualityLevels, previous, performance.now());
    this.abrRecovering = true;
    try {
      while (index !== undefined) {
        const token = this.generation;
        try {
          const choice = this.qualityLevels[index];
          const parsed = await this.playlistLoader.rendition(
            videoRenditions(this.master, choice, this.videoName).url,
            this.main!.playlist,
            0,
          );
          const playlist = alignRendition(parsed, this.main!.playlist);
          const next = this.main!.playlist.segments[this.main!.next];
          const boundary = Math.max(
            this.video.currentTime,
            next?.start ?? this.video.currentTime,
          );
          const lane = this.lane(playlist, 'main', choice.codecs);
          lane.next = Math.min(
            independentIndex(playlist, segmentAt(playlist, boundary)),
            playlist.segments.length - 1,
          );
          this.skipDeclaredGaps(lane);
          const prepared = await lane.prepare();
          if (token !== this.generation) return;
          this.assertLayout(prepared, lane);
          lane.inheritBuffer(this.main!);
          if (lane.buffer!.buffered.length) {
            const end = lane.buffer!.buffered.end(
              lane.buffer!.buffered.length - 1,
            );
            if (end > prepared.segment.start)
              await this.operation(lane.buffer!, () =>
                lane.buffer!.remove(prepared.segment.start, end),
              );
          }
          if (token !== this.generation) return;
          await this.appendPrepared(lane, prepared);
          if (token !== this.generation) return;
          lane.next++;
          this.main = lane;
          this.selectedQuality = index;
          this.publishVideo(choice);
          this.qualityTimeline.push({ at: prepared.segment.start, id: index });
          this.abr.switched(performance.now());
          this.diagnostics.abrRecovery.failovers++;
          this.diagnostics.abrWarning = reason;
          this.emit('qualitychange', {
            ...choice,
            effectiveAt: prepared.segment.start,
            auto: true,
          });
          this.publishCatalog();
          return;
        } catch (failure) {
          this.abort.signal.throwIfAborted();
          this.abr.quarantine(
            index,
            performance.now(),
            failure instanceof Error ? failure.message : String(failure),
          );
          index = this.abr.fallback(
            this.qualityLevels,
            index,
            performance.now(),
          );
        }
      }
      throw error;
    } finally {
      this.abrRecovering = false;
    }
  }
  private publishVideo(variant: any, preferred = this.videoName) {
    const video = videoRenditions(this.master, variant, preferred);
    this.videoTracks = video.tracks;
    this.selectedVideoTrack = video.selected?.name ?? '';
    this.videoName = video.selected?.label;
    this.emit('videotracks', this.videoTracks);
    this.emit('videochange', video.selected ?? null);
  }
  async selectVideoTrack(name: string) {
    const index = this.videoTracks.findIndex((t) => t.name === name);
    if (index < 0) throw new Error('Unknown HLS video rendition');
    if (name === this.selectedVideoTrack) return;
    await this.enqueueSwitch('video', index);
  }
  private publishCatalog() {
    this.catalog = {
      profile: 'hls',
      tracks: this.lanes().flatMap((lane) =>
        lane.tracks.map((t) => ({ ...t, role: t.kind })),
      ),
      subtitles: this.subtitleTracks,
    };
    this.emit('catalog', this.catalog);
    if (!this.started) {
      this.started = true;
      if (this.catalog.tracks.some((t: Track) => t.kind === 'video'))
        this.video.requestVideoFrameCallback(() => {
          if (!this.abort.signal.aborted)
            this.diagnostics.startup.firstFrameMs =
              performance.now() - this.loadTime;
        });
    }
  }
  private enqueueSwitch(kind: 'audio' | 'quality' | 'video', index: number) {
    if (this.abort.signal.aborted || this.failed)
      return Promise.reject(new Error('HLS engine is not active'));
    return new Promise<void>((resolve, reject) => {
      this.switches.push({
        kind,
        index,
        resolve,
        reject,
        videoName: kind === 'video' ? this.videoTracks[index]?.name : undefined,
      });
    });
  }
  private async switchRendition(
    kind: 'audio' | 'quality' | 'video',
    index: number,
    force = false,
  ) {
    const old = kind === 'audio' ? this.audio : this.main;
    if (!old) throw new Error('Rendition is not ready');
    if (
      !force &&
      ((kind === 'quality' && index === this.selectedQuality) ||
        (kind === 'audio' &&
          this.audioTracks[index].name === this.selectedAudioTrack))
    )
      return;
    const choice =
      kind === 'audio'
        ? this.audioTracks[index]
        : this.qualityLevels[kind === 'video' ? this.selectedQuality : index];
    const nextVideo =
      kind !== 'audio'
        ? videoRenditions(
            this.master,
            choice,
            kind === 'video' ? this.videoTracks[index]?.label : this.videoName,
          )
        : undefined;
    if (kind === 'video' && !this.videoTracks[index])
      throw new Error('Unknown video rendition');
    let p = await this.playlistLoader.rendition(
      nextVideo?.url ?? choice.url,
      old.playlist,
    );
    const lane = this.lane(
      p,
      old.role,
      kind !== 'audio'
        ? choice.codecs
        : this.qualityLevels[this.selectedQuality]?.codecs,
    );
    let nativeOffset: number | undefined;
    const alignTarget = async (incoming: Playlist): Promise<Playlist> => {
      nativeOffset = undefined;
      const useMediaClock =
        incoming.live &&
        old.playlist.live &&
        kind !== 'audio' &&
        old.tracks.some((track) => track.kind === 'video') &&
        !incoming.segments.some((s) => s.programDateTime) &&
        !old.playlist.segments.some((s) => s.programDateTime);
      if (!useMediaClock) return alignRendition(incoming, old.playlist);
      // Media sequence numbers are local to a rendition. Probe its native video
      // clock rather than equating sequence N in two independently segmented streams.
      const candidates = incoming.segments
        .map((segment, index) => ({ segment, index }))
        .filter(
          ({ segment }) =>
            !segment.gap && segment.discontinuity === old.discontinuity,
        );
      const probe = candidates[Math.floor(candidates.length / 2)];
      if (!probe) return alignRendition(incoming, old.playlist);
      const probeLane = this.lane(incoming, old.role, choice.codecs);
      const media = await probeLane.prepare(probe.index);
      const samples = fragmentSamples(
        media.data,
        fragmentMetadata(media.init),
        media.resourceOffset ?? 0,
      ).filter((sample) => sample.track.video);
      if (!samples.length)
        throw new Error('Target rendition has no video timestamp anchor');
      const videoStart = samples.reduce(
        (start, sample) => Math.min(start, sample.time),
        Infinity,
      );
      const wrap = media.timestampWrap;
      const rollover = wrap
        ? Math.round(
            (this.video.currentTime - old.offset - videoStart) / wrap,
          ) * wrap
        : 0;
      nativeOffset = old.offset + rollover;
      return shiftPlaylist(
        incoming,
        videoStart + nativeOffset - probe.segment.start,
      );
    };
    p = await alignTarget(p);
    lane.playlist = p;
    let prepared: PreparedSegment | undefined,
      boundary = 0;
    const switchDeadline =
      performance.now() +
      Math.min(30000, Math.max(10000, p.targetDuration * 3000));
    for (let attempt = 0; attempt < 3; attempt++) {
      const lead =
        !this.video.paused && this.abr.estimate && choice.bandwidth
          ? Math.min(
              10,
              ((choice.bandwidth * p.targetDuration) / this.abr.estimate) *
                1.25,
            )
          : 0;
      const bufferedEnd =
        this.video.currentTime + old.ahead(this.video.currentTime);
      // Do not schedule beyond the media we can play while prefetching. A long
      // lead at low bandwidth would otherwise leave an unfilled segment hole.
      try {
        boundary = switchBoundary(
          p,
          Math.max(
            this.video.currentTime,
            Math.min(this.video.currentTime + lead, bufferedEnd - 0.26),
          ),
        );
      } catch (error) {
        if (!(error instanceof NoSwitchBoundary) || !p.live) throw error;
        if (performance.now() >= switchDeadline)
          throw new Error(
            'Target live rendition did not publish a switching boundary in time; current rendition retained',
          );
        this.diagnostics.renditionSwitchWaits++;
        // Switching runs inside the scheduler. Keep both active lanes fed while
        // waiting for a slower rendition, rather than draining their buffers.
        for (const active of this.lanes()) {
          await this.refresh(active);
          if (old !== (kind === 'audio' ? this.audio : this.main))
            throw new Error(
              'Presentation changed while waiting for a rendition',
            );
          this.skipDeclaredGaps(active);
          if (
            active.next < active.playlist.segments.length &&
            active.ahead(this.video.currentTime) < this.targetBuffer
          ) {
            const generation = this.generation;
            const bridge = await active.prepare();
            if (generation !== this.generation) continue;
            await this.appendPrepared(active, bridge);
            active.next++;
          }
        }
        this.updateDiagnostics();
        await delay(
          Math.min(
            1000,
            Math.max(100, (p.partTarget ?? p.targetDuration) * 500),
          ),
          this.abort.signal,
        );
        p = await alignTarget(await this.playlistLoader.reload(p, 0));
        lane.playlist = p;
        attempt--; // Publication waits have a time budget, not the media-race budget.
        continue;
      }
      // Segment starts are rounded in playlists while AAC ends fall on frame
      // boundaries. Never drop the old lane with an unfilled interval before
      // the chosen switch, including switches across differently sized segments.
      const token = this.generation;
      while (
        old.next < old.playlist.segments.length &&
        this.video.currentTime + old.ahead(this.video.currentTime) <
          boundary - 0.05
      ) {
        const bridge = await old.prepare();
        if (token !== this.generation) break;
        await this.appendPrepared(old, bridge);
        old.next++;
      }
      if (token !== this.generation) continue;
      lane.next = segmentAt(p, boundary);
      prepared = await lane.prepare();
      this.assertLayout(prepared, lane);
      if (
        token === this.generation &&
        (this.video.currentTime < boundary - 0.03 ||
          (this.video.readyState < 3 &&
            this.video.currentTime <= boundary + 0.1))
      )
        break;
      prepared = undefined;
    }
    if (!prepared)
      throw new Error('Playback advanced beyond the switching boundary; retry');
    this.abort.signal.throwIfAborted();
    lane.inheritBuffer(old);
    lane.offset = nativeOffset ?? old.offset;
    lane.discontinuity =
      nativeOffset !== undefined || kind === 'audio' ? old.discontinuity : -1;
    // Let MSE replace overlapping samples in the switching segment. Removing at
    // the playlist boundary first can erase the last old frame before the new
    // rendition's first presentation timestamp (DTS and PTS may differ).
    await this.operation(old.buffer!, () =>
      old.buffer!.remove(boundary + prepared!.segment.duration, Infinity),
    );
    await this.appendPrepared(lane, prepared);
    lane.next++;
    this.ended = false;
    if (kind === 'audio') {
      this.audio = lane;
      this.selectedAudioTrack = choice.name;
      this.emit('audiochange', { ...choice, effectiveAt: boundary });
      if (!this.subtitleManual) this.selectAutomaticSubtitles();
    } else {
      this.main = lane;
      this.dateRanges.update(lane.playlist);
      if (this.source.interstitials !== false)
        this.dateRangePreloads.update(lane.playlist, this.video.currentTime);
      if (kind === 'quality') this.selectedQuality = index;
      this.publishVideo(choice, nextVideo?.selected?.label);
      this.qualityTimeline = this.qualityTimeline.filter(
        (item) => item.at < boundary,
      );
      this.qualityTimeline.push({ at: boundary, id: this.selectedQuality });
      this.abr.switched(performance.now());
      this.emit('qualitychange', { ...choice, effectiveAt: boundary });
    }
    this.diagnostics.switches.push({
      kind,
      name: kind === 'audio' ? choice.name : String(index),
      effectiveAt: boundary,
    });
    this.diagnostics.switches = this.diagnostics.switches.slice(-20);
    this.publishCatalog();
  }
  async selectQuality(index: number) {
    if (index === -1) {
      this.autoQuality = true;
      this.abrRetryAt = 0;
      this.emit('qualitychange', { auto: true });
      return;
    }
    if (!Number.isInteger(index) || !this.qualityLevels[index])
      throw new Error('Unknown HLS quality');
    this.autoQuality = false;
    this.abr.clear(index);
    this.emit('qualitychange', { auto: false });
    await this.enqueueSwitch('quality', index);
  }
  private updateDiagnostics() {
    this.diagnostics.playlistReload = this.playlistLoader.diagnostics;
    this.diagnostics.preload = this.playlistLoader.preload.diagnostics;
    this.diagnostics.quality = {
      mode: this.autoQuality ? 'auto' : 'manual',
      current: this.currentQuality,
      scheduled: this.selectedQuality,
      bandwidthEstimate: this.abr.estimate,
      abr: this.abr.options,
    };
    this.diagnostics.abrRecovery.quarantined = this.abr.quarantined(
      performance.now(),
    );
    this.diagnostics.bytes = this.client.bytes;
    this.diagnostics.requests = this.client.requests;
    this.diagnostics.retries = this.client.retries;
    this.diagnostics.buffer = {
      target: this.targetBuffer,
      mode: this.playlist?.partTarget ? 'll-hls-part' : 'hls-segment',
      holdBack:
        this.isLive && this.playlist ? holdBack(this.playlist) : undefined,
      latency:
        this.isLive && this.playlist
          ? Math.max(
              0,
              this.playlist.segments.at(-1)!.start +
                this.playlist.segments.at(-1)!.duration -
                this.video.currentTime,
            )
          : undefined,
      ahead: this.ahead(),
      live: this.isLive,
    };
  }
  private async decrypt(
    data: Uint8Array,
    key: Key | undefined,
    sequence: number,
  ) {
    if (!key) return data;
    if (key.method === 'SAMPLE-AES' || key.method === 'SAMPLE-AES-CTR') {
      throw new Error(
        'Sample encryption requires a sample decoder or DRM configuration',
      );
    }
    const imported = await this.importKey(key);
    if (key.method === 'AES-256-GCM') {
      if (data.length < 32) throw new Error('Truncated AES-256-GCM resource');
      try {
        return new Uint8Array(
          await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: data.subarray(0, 16) as BufferSource,
              tagLength: 128,
            },
            imported,
            data.subarray(16) as BufferSource,
          ),
        );
      } catch {
        throw new Error('HLS AES-256-GCM authentication failed');
      }
    }
    const iv = key.iv ?? new Uint8Array(16);
    if (!key.iv) new DataView(iv.buffer).setBigUint64(8, BigInt(sequence));
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-CBC', iv: iv as BufferSource },
        imported,
        data as BufferSource,
      ),
    );
  }
  private async importKey(key: Key): Promise<CryptoKey> {
    if (
      !['AES-128', 'AES-256-GCM', 'SAMPLE-AES'].includes(key.method) ||
      key.format !== 'identity' ||
      !(key.versions ?? [1]).includes(1) ||
      !key.url
    )
      throw new Error(`Unsupported HLS encryption ${key.method}/${key.format}`);
    if (!globalThis.crypto?.subtle)
      throw new Error('HLS encryption requires a secure context');
    const id = JSON.stringify([key.url, key.method, key.scope]);
    let promise = this.keys.get(id);
    if (!promise) {
      const warmId = JSON.stringify([key.url, key.method]);
      const warm = this.prefetchedKeys.get(warmId);
      this.prefetchedKeys.delete(warmId);
      promise =
        warm ??
        (async () => {
          const bytes = (await this.client.get({ url: key.url! })).data;
          const length = key.method === 'AES-256-GCM' ? 32 : 16;
          if (bytes.length !== length)
            throw new Error(`${key.method} key must be ${length} bytes`);
          return crypto.subtle.importKey(
            'raw',
            bytes as BufferSource,
            key.method === 'AES-256-GCM' ? 'AES-GCM' : 'AES-CBC',
            false,
            key.method === 'SAMPLE-AES' ? ['encrypt', 'decrypt'] : ['decrypt'],
          );
        })();
      if (this.keys.size >= 32)
        this.keys.delete(this.keys.keys().next().value!);
      this.keys.set(id, promise);
      void promise.catch(() => {
        if (this.keys.get(id) === promise) this.keys.delete(id);
      });
    }
    return promise;
  }

  private event(target: EventTarget, name: string) {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        target.removeEventListener(name, ok);
        target.removeEventListener('error', bad);
        this.abort.signal.removeEventListener('abort', stop);
      };
      const ok = () => {
          cleanup();
          resolve();
        },
        bad = () => {
          cleanup();
          reject(new Error('HLS media operation failed'));
        },
        stop = () => {
          cleanup();
          reject(this.abort.signal.reason);
        };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('HLS media operation timed out'));
      }, 15000);
      target.addEventListener(name, ok, { once: true });
      target.addEventListener('error', bad, { once: true });
      this.abort.signal.addEventListener('abort', stop, { once: true });
      if (this.abort.signal.aborted) stop();
    });
  }
  private operation(buffer: SourceBuffer, action: () => void) {
    this.abort.signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        buffer.removeEventListener('updateend', done);
        buffer.removeEventListener('error', bad);
        this.abort.signal.removeEventListener('abort', stop);
      };
      const done = () => {
          cleanup();
          resolve();
        },
        bad = () => {
          cleanup();
          reject(new Error('HLS SourceBuffer operation failed'));
        },
        stop = () => {
          cleanup();
          reject(this.abort.signal.reason);
        };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('HLS SourceBuffer timeout'));
      }, 15000);
      buffer.addEventListener('updateend', done, { once: true });
      buffer.addEventListener('error', bad, { once: true });
      this.abort.signal.addEventListener('abort', stop, { once: true });
      try {
        action();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }
  async play() {
    if (this.interstitialActive && !this.interstitialPlayer) return;
    if (!this.interstitialActive && (this.postRollEnded || this.video.ended)) {
      this.postRollEnded = false;
      this.video.currentTime = this.playlist?.segments[0]?.start ?? 0;
      this.dateRanges.restartPass();
      this.dateRanges.phase('PRE');
      this.interstitialAutoplay = true;
      if (this.interstitialQueue.length) return;
    }
    try {
      await this.video.play();
    } catch (error) {
      if (this.abort.signal.aborted) return;
      if ((error as Error).name === 'NotAllowedError')
        this.emit('autoplayblocked', null);
      else if ((error as Error).name !== 'AbortError') this.fail(error);
    }
  }
  async selectAudioTrack(name: string) {
    const index = this.audioTracks.findIndex((t) => t.name === name);
    if (index < 0) throw new Error('Unknown HLS audio track');
    await this.enqueueSwitch('audio', index);
  }
  private selectAutomaticSubtitles() {
    const audio = this.audioTracks.find(
      (t) => t.name === this.selectedAudioTrack,
    );
    const track = selectRendition(this.subtitleTracks, 'subtitles', {
      language: this.source.subtitleLanguage,
      systemLanguages:
        this.source.preferredLanguages ??
        (audio?.language ? [audio.language] : navigator.languages),
    });
    if ((track?.name ?? '') !== this.selectedSubtitle)
      this.selectSubtitleTrack(track?.name ?? '', true);
  }
  selectSubtitleTrack(name: string, automatic = false) {
    if (!automatic) this.subtitleManual = true;
    this.dvb.close();
    const track = this.subtitleTracks.find((t) => t.name === name);
    if (name && !track) throw new Error('Unknown HLS subtitle track');
    this.subtitleAbort?.abort();
    this.subtitleAbort = undefined;
    this.renderer708?.destroy();
    this.renderer708 = undefined;
    this.renderer608?.destroy();
    this.renderer608 = undefined;
    this.ttmlRenderer?.destroy();
    this.ttmlRenderer = undefined;
    this.vttStyles?.destroy();
    this.vttStyles = undefined;
    this.selectedSubtitle = name;
    if (this.textTrack) {
      this.textTrack.mode = 'disabled';
      for (const cue of Array.from(this.textTrack.cues ?? []))
        this.textTrack.removeCue(cue);
    }
    this.subtitleCounters.present(null, false);
    this.emit('subtitlechange', track ?? null);
    if (!track) return;
    if (track.format === 'dvb') {
      void this.dvb.open(this.video, track).catch((error) => {
        if (this.selectedSubtitle === name) this.emit('subtitlewarning', error);
      });
      return;
    }
    const abort = (this.subtitleAbort = new AbortController());
    const stop = () => abort.abort();
    this.abort.signal.addEventListener('abort', stop, { once: true });
    this.textTrack ??= this.video.addTextTrack('subtitles', 'ThePlayer HLS');
    const textTrack = this.textTrack;
    textTrack.mode = 'showing';
    const update = () => {
      if (this.ttmlRenderer || this.renderer708 || this.renderer608) return;
      const text = Array.from(textTrack.activeCues ?? [])
        .map((c) => (c as VTTCue).text)
        .join('\n');
      this.subtitleCounters.present(text ? { text, rects: [] } : null, !!text);
      this.emit('subtitlemetrics', {
        received: this.subtitleCounters.received,
        displayed: this.subtitleCounters.displayed,
      });
    };
    textTrack.addEventListener('cuechange', update, { signal: abort.signal });

    if (track.format === 'cea-708') {
      textTrack.mode = 'hidden';
      this.renderer708 = new Cea708Renderer(this.video, (text) => {
        this.subtitleCounters.present(
          text ? { text, rects: [] } : null,
          !!text,
        );
        this.emit('subtitlemetrics', {
          received: this.subtitleCounters.received,
          displayed: this.subtitleCounters.displayed,
        });
      });
      abort.signal.addEventListener(
        'abort',
        () => this.abort.signal.removeEventListener('abort', stop),
        { once: true },
      );
      this.render708();
      return;
    }
    if (track.format === 'cea-608') {
      if (!CSS.supports('selector(::cue(.cea608))')) {
        this.textTrack.mode = 'hidden';
        this.renderer608 = new Cea608Renderer(this.video, (text) =>
          this.subtitleCounters.present(
            text ? { text, rects: [] } : null,
            !!text,
          ),
        );
      }
      this.vttStyles ??= new WebVttStyles(this.video);
      this.vttStyles.add(cea608Styles());
      abort.signal.addEventListener(
        'abort',
        () => this.abort.signal.removeEventListener('abort', stop),
        { once: true },
      );
      this.render608();
      return;
    }
    void (async () => {
      const client = new ResourceClient(
        this.source.network ?? {},
        abort.signal,
      );
      const seen = new Map<string, number>();
      const seenCues = new Map<string, number>();
      let initialization:
        | { key: string; metadata: ReturnType<typeof textMetadata> }
        | undefined;
      let p: Playlist | undefined,
        refreshedAt = 0;
      while (!abort.signal.aborted) {
        if (
          !p ||
          (p.live && performance.now() - refreshedAt >= p.targetDuration * 1000)
        ) {
          const response = await client.get({ url: track.url });
          const updated = parsePlaylist(
            new TextDecoder().decode(response.data),
            response.url,
            this.master?.variables,
          );
          p = p && updated.live ? alignPlaylist(updated, p) : updated;
          refreshedAt = performance.now();
        }
        const time = this.video.currentTime;
        for (const segment of p.segments) {
          const id = segment.url + JSON.stringify(segment.range);
          if (
            segment.gap ||
            seen.has(id) ||
            segment.start + segment.duration < time - 5 ||
            segment.start > time + this.targetBuffer
          )
            continue;
          const response = await client.get(segment);
          let data = response.data;
          if (segment.key)
            data = await this.decrypt(data, segment.key, segment.sequence);
          abort.signal.throwIfAborted();
          const offset =
            this.offsets.get(segment.discontinuity) ?? this.timelineOffset;
          let regions = new Map<string, VttRegionData>();
          let cues: ReturnType<typeof parseVtt> = [],
            documents: ReturnType<typeof parseTtml>[] = [];
          if (segment.map) {
            const key = JSON.stringify(segment.map);
            if (initialization?.key !== key) {
              let bytes = (await client.get(segment.map)).data;
              if (segment.map.key) {
                if (segment.map.key.method === 'AES-128' && !segment.map.key.iv)
                  throw new Error(
                    'Encrypted subtitle initialization requires an explicit IV',
                  );
                bytes = await this.decrypt(
                  bytes,
                  segment.map.key,
                  segment.sequence,
                );
              }
              initialization = { key, metadata: textMetadata(bytes) };
            }
            const format =
              initialization.metadata[0].format === 'stpp' ? 'ttml' : 'webvtt';
            if (track.format !== format) {
              track.format = format;
              this.emit('subtitletracks', this.subtitleTracks);
              this.emit('subtitlechange', track);
            }
            ({ cues, documents } = textSamples(
              data,
              initialization.metadata,
              offset,
              segment.range?.offset ?? 0,
            ));
          } else {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
            if (text.trimStart().startsWith('<'))
              documents = [
                parseTtml(
                  text,
                  segment.start,
                  segment.start + segment.duration,
                  0,
                ),
              ];
            else {
              cues = parseVtt(text, offset, this.video.currentTime);
              const headers = vttHeaders(text);
              regions = headers.regions;
              if (headers.styles.length) {
                this.vttStyles ??= new WebVttStyles(this.video);
                for (const style of headers.styles) this.vttStyles.add(style);
              }
            }
          }
          abort.signal.throwIfAborted();
          for (const doc of documents) {
            textTrack.mode = 'hidden';
            this.ttmlRenderer ??= new TtmlRenderer(this.video, (text) => {
              this.subtitleCounters.present(
                text ? { text, rects: [] } : null,
                !!text,
              );
              this.emit('subtitlemetrics', {
                received: this.subtitleCounters.received,
                displayed: this.subtitleCounters.displayed,
              });
            });
            this.ttmlRenderer.add(doc);
            for (const paragraph of doc.paragraphs) {
              if (paragraph.runs.some((run) => run.text.trim()))
                this.subtitleCounters.receive();
            }
          }
          for (const cue of cues) {
            const key = JSON.stringify(cue);
            if (seenCues.has(key)) continue;
            seenCues.set(key, cue.end);
            textTrack.addCue(nativeCue(cue, regions));
            this.subtitleCounters.receive();
          }
          for (const [key, end] of seenCues)
            if (end < this.video.currentTime - 30) seenCues.delete(key);
          update();
          seen.set(id, segment.start + segment.duration);
        }
        for (const cue of Array.from(textTrack.cues ?? []))
          if (cue.endTime < this.video.currentTime - 30)
            textTrack.removeCue(cue);
        for (const [id, end] of seen)
          if (end < this.video.currentTime - 30) seen.delete(id);
        await delay(500, abort.signal);
      }
    })()
      .catch((error) => {
        if (!abort.signal.aborted) this.emit('captionwarning', error);
      })
      .finally(() => this.abort.signal.removeEventListener('abort', stop));
  }
  private render708() {
    const service = Number(this.selectedSubtitle.replace('hls-708-', ''));
    if (!this.renderer708) return;
    const events = this.captions708.events.filter((e) => e.service === service);
    for (const [key, time] of this.captions708Seen)
      if (time < this.video.currentTime - 35) this.captions708Seen.delete(key);
    for (const event of events) {
      const key = service + ':' + event.time;
      if (
        !event.checkpoint &&
        !this.captions708Seen.has(key) &&
        event.windows.some((w) =>
          w.cells.some((r) => r.some((c) => c?.text.trim())),
        )
      ) {
        this.subtitleCounters.receive();
        this.captions708Seen.set(key, event.time);
      }
    }
    this.renderer708.set(events);
  }
  private render608() {
    if (!this.textTrack) return;
    const service = Number(this.selectedSubtitle.replace('hls-608-', ''));
    const events = this.captions608.events.filter((e) => e.service === service);
    this.renderer608?.set([
      ...events,
      { time: this.captions608.horizon, service, rows: [] },
    ]);
    for (const cue of Array.from(this.textTrack.cues ?? []))
      this.textTrack.removeCue(cue);
    for (const [key, time] of this.captions608Seen)
      if (time < this.video.currentTime - 35) this.captions608Seen.delete(key);
    for (let i = 0; i < events.length; i++) {
      const event = events[i],
        end = events[i + 1]?.time ?? this.captions608.horizon;
      if (end <= Math.max(0, event.time) || end < this.video.currentTime - 35)
        continue;
      const key = JSON.stringify(event);
      if (!event.checkpoint && !this.captions608Seen.has(key)) {
        this.subtitleCounters.receive();
        this.captions608Seen.set(key, event.time);
      }
      for (const row of event.rows) {
        const cue = new VTTCue(Math.max(0, event.time), end, row608Text(row));
        cue.id = 'cea608';
        cue.snapToLines = false;
        cue.line = 10 + (row.row * 80) / 15;
        cue.lineAlign = 'start';
        cue.position = 10 + (row.column * 80) / 32;
        cue.positionAlign = 'line-left';
        cue.align = 'left';
        cue.size = ((32 - row.column) * 80) / 32;
        this.textTrack.addCue(cue);
      }
    }
  }
  seekToLive() {
    if (!this.isLive || !this.playlist) return;
    const p = this.playlist,
      last = p.segments.at(-1)!;
    this.video.currentTime = Math.max(
      p.segments[0].start,
      last.start + last.duration - holdBack(p),
    );
    void this.play();
  }
  async destroy() {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    this.dateRangePreloads.clear();
    this.thumbnails?.destroy();
    await this.interstitialPlayer?.destroy();
    for (const request of this.switches.splice(0))
      request.reject(new DOMException('Player closed', 'AbortError'));
    this.subtitleAbort?.abort();
    this.dvb.close();
    this.renderer708?.destroy();
    this.renderer708 = undefined;
    this.renderer608?.destroy();
    this.renderer608 = undefined;
    this.ttmlRenderer?.destroy();
    this.ttmlRenderer = undefined;
    this.vttStyles?.destroy();
    this.vttStyles = undefined;
    if (this.textTrack) {
      this.textTrack.mode = 'disabled';
      for (const cue of Array.from(this.textTrack.cues ?? []))
        this.textTrack.removeCue(cue);
    }
    this.video.pause();
    this.video.playbackRate = 1;
    if (this.media && this.media.readyState !== 'closed') {
      for (const buffer of Array.from(this.media.sourceBuffers)) {
        if (buffer.updating && this.media.readyState === 'open') buffer.abort();
        this.media.removeSourceBuffer(buffer);
      }
    }
    this.video.removeAttribute('src');
    this.video.load();
    releaseMediaSource(this.video);
    if (this.mediaUrl) URL.revokeObjectURL(this.mediaUrl);
    this.keys.clear();
    this.identityKeys.clear();
    this.prefetchedKeys.clear();
    await this.eme?.destroy();
    this.eme = undefined;
    this.state('closed');
  }
}
