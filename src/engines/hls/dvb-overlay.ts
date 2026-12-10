import type { DvbParser } from 'libbitsub/pkg';
import type { PreparedSegment } from './media-lane';
import { unwrap, type InbandTrack } from './transport-stream';

type Packet = { time: number; pid: number; data: Uint8Array };
type Batch = { start: number; stop: number; packets: Packet[] };

// Keep only the selected composition and its ancillary page when a PID carries multiple services.
export function dvbPage(data: Uint8Array, track: InbandTrack) {
  if (data[0] !== 0x20 || data.length < 2) return;
  const parts: Uint8Array[] = [];
  for (let at = 2; at + 6 <= data.length && data[at] === 15; ) {
    const page = (data[at + 2] << 8) | data[at + 3];
    const end = at + 6 + (data[at + 4] << 8) + data[at + 5];
    if (end > data.length) return;
    if (page === track.page || page === track.ancillary)
      parts.push(data.subarray(at, end));
    at = end;
  }
  if (!parts.length) return;
  const out = new Uint8Array(3 + parts.reduce((n, p) => n + p.length, 0));
  out.set(data.subarray(0, 2));
  let at = 2;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  out[at] = 255;
  return out;
}

export class DvbOverlay {
  private batches: Batch[] = [];
  private epoch?: number;
  private refresh?: () => void;
  private release?: () => void;
  private revision = 0;
  private generation = 0;

  remember(p: PreparedSegment, offset: number) {
    if (
      this.epoch !== p.segment.discontinuity ||
      (this.batches.length &&
        Math.abs(p.segment.start - this.batches.at(-1)!.stop) > 1)
    ) {
      this.batches = [];
    }
    this.epoch = p.segment.discontinuity;
    const packets: Packet[] = [];
    for (const pes of p.inband?.subtitles ?? []) {
      if (pes.pts === undefined || pes.pid === undefined) continue;
      packets.push({
        pid: pes.pid,
        time: unwrap(pes.pts, p.rawStart * 90000) / 90000 + offset,
        data: pes.data,
      });
    }
    this.batches.push({
      start: p.segment.start,
      stop: p.segment.start + p.segment.duration,
      packets,
    });
    while (
      this.batches.length > 64 ||
      (this.batches.length > 1 && p.segment.start - this.batches[0].start > 120)
    )
      this.batches.shift();
    this.revision++;
    this.refresh?.();
  }

  async open(video: HTMLVideoElement, track: InbandTrack) {
    const generation = this.generation;
    const wasm = await import('libbitsub/pkg');
    await wasm.default();
    if (generation !== this.generation || !video.parentElement) return;
    const canvas = document.createElement('canvas');
    canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none';
    video.after(canvas);
    const ctx = canvas.getContext('2d')!;
    let parser: DvbParser = new wasm.DvbParser(),
      revision = -1,
      last = -2,
      base = 0;
    const draw = () => {
      if (revision !== this.revision) {
        parser.reset();
        base = Math.floor(this.batches[0]?.start ?? 0) - 1;
        for (const b of this.batches)
          for (const packet of b.packets) {
            if (packet.pid !== track.pid || packet.time < base) continue;
            const page = dvbPage(packet.data, track);
            if (!page) continue;
            const frame = new Uint8Array(10 + page.length);
            frame.set([68, 86]);
            const v = new DataView(frame.buffer);
            v.setUint32(2, Math.round((packet.time - base) * 90000));
            v.setUint32(6, page.length);
            frame.set(page, 10);
            parser.feed(frame);
          }
        parser.finishFeed();
        revision = this.revision;
        last = -2;
      }
      const time = (video.currentTime - base) * 1000;
      const found = parser.findIndexAtTimestamp(time);
      const idx =
        found >= 0 &&
        found < parser.count &&
        time >= parser.getCueStartTime(found) &&
        time < parser.getCueEndTime(found)
          ? found
          : -1;
      if (idx === last) return;
      last = idx;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (
        idx < 0 ||
        idx >= parser.count ||
        time < parser.getCueStartTime(idx) ||
        time >= parser.getCueEndTime(idx)
      )
        return;
      const frame = parser.renderAtIndex(idx);
      if (!frame) return;
      try {
        if (
          !frame.width ||
          !frame.height ||
          frame.width > 4096 ||
          frame.height > 2160
        )
          return;
        canvas.width = frame.width;
        canvas.height = frame.height;
        for (let i = 0; i < frame.compositionCount; i++) {
          const part = frame.getComposition(i);
          if (!part) continue;
          try {
            if (part.width && part.height)
              ctx.putImageData(
                new ImageData(
                  new Uint8ClampedArray(part.getRgba()),
                  part.width,
                  part.height,
                ),
                part.x,
                part.y,
              );
          } finally {
            part.free();
          }
        }
      } finally {
        frame.free();
      }
    };
    this.release = () => {
      video.removeEventListener('timeupdate', draw);
      video.removeEventListener('seeked', draw);
      canvas.remove();
      parser.free();
    };
    this.refresh = draw;
    video.addEventListener('timeupdate', draw);
    video.addEventListener('seeked', draw);
    draw();
  }
  close() {
    this.generation++;
    this.refresh = undefined;
    this.release?.();
    this.release = undefined;
  }
}
