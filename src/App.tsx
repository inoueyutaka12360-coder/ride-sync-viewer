import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Papa from "papaparse";
import {
  MapContainer,
  Marker,
  Polyline,
  TileLayer,
  useMap,
} from "react-leaflet";
import L from "leaflet";

// ─────────────────────────────────────────────────────────────────────────────
// 定数
// ─────────────────────────────────────────────────────────────────────────────
const MAX_CAMS = 4;
const VIDEO_EXTENSIONS = [".mp4", ".mov", ".webm", ".m4v"];
const MIXED_AUDIO_FILENAME = "final_mixed_audio.wav";
const ALIGNMENT_JSON_FILENAME = "gps_time_alignment.json";
const REQUIRED_CSV_COLS = [
  "timestamp_jst", "video_time", "latitude", "longitude",
  "altitude_m", "dop", "fix",
];
const TRACK_COLOR = "#2563eb";

/**
 * 同期戦略:
 *   - シーク補正は一切しない（デススパイラル防止）
 *   - スレーブビデオが「再生中であるべき」のに paused なら play() のみ呼ぶ
 *   - スレーブビデオが「停止すべき」のに playing なら pause() のみ呼ぶ
 *   - currentTime は user 操作とセグメント切替時のみ変更する
 */
/** スレーブ同期チェックの最小間隔 (ms) — onTimeUpdate から呼ばれる時のスロットル */
const SLAVE_SYNC_INTERVAL_MS = 400;

// ─────────────────────────────────────────────────────────────────────────────
// 型定義
// ─────────────────────────────────────────────────────────────────────────────
type TrackPoint = {
  timestamp_jst: string;
  video_time: string;
  latitude: number;
  longitude: number;
  altitude_m: number | null;
  dop: number | null;
  fix: number | null;
  seconds: number;
  gpsMs: number;
};

type VideoSegment = {
  filename: string;
  videoUrl: string;
  trackPoints: TrackPoint[];
  timelineOffsetSec: number;
  /** JSON から初期化、loadedmetadata で正確な値に更新 */
  duration: number;
};

type VideoSlot = {
  idx: number;
  cameraLabel: string;
  segments: VideoSegment[];
};

type DisplayMode = "pc" | "mobile";
type VideoLayout = "pinp" | "grid";

// gps_time_alignment.json の形式
type SyncSegmentJson = {
  filename: string;
  timeline_offset_sec?: number | null;
  duration_sec?: number | null;
  has_gps?: boolean;
  saved_csv_filename?: string | null;
};
type SyncGroupJson = {
  camera_group_id: string;
  camera_label?: string | null;
  camera_index?: number;
  segments?: SyncSegmentJson[];
};
type SyncFileJson = {
  filename: string;
  timeline_offset_sec?: number | null;
  delay_sec_on_timeline?: number | null;
  duration_sec?: number | null;
  has_gps?: boolean;
  saved_csv_filename?: string | null;
};
type SyncPayload = {
  timeline_anchor_jst?: string | null;
  map_available?: boolean;
  sync_audio_filename?: string | null;
  camera_groups?: SyncGroupJson[];
  video_files?: SyncFileJson[];
};

// ─────────────────────────────────────────────────────────────────────────────
// ユーティリティ
// ─────────────────────────────────────────────────────────────────────────────
function parseVideoTime(v: string): number {
  if (!v) return NaN;
  const p = v.trim().split(":");
  if (p.length !== 3) return NaN;
  const [h, m, s] = p.map(Number);
  if ([h, m, s].some(Number.isNaN)) return NaN;
  return h * 3600 + m * 60 + s;
}

function parseGpsMs(v: string): number {
  if (!v) return NaN;
  const s = v.trim();
  const dotIdx = s.lastIndexOf(".");
  const intPart = dotIdx >= 0 ? s.slice(0, dotIdx) : s;
  const baseMs = Date.parse(intPart.replace(" ", "T"));
  if (!Number.isFinite(baseMs)) return NaN;
  if (dotIdx < 0) return baseMs;
  const fracMs =
    parseInt(s.slice(dotIdx + 1).padEnd(6, "0").slice(0, 6), 10) / 1000;
  return baseMs + fracMs;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function haversineM(
  lat1: number, lon1: number, lat2: number, lon2: number,
): number {
  const R = 6371000;
  const r = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(r(lat2 - lat1) / 2) ** 2 +
    Math.cos(r(lat1)) * Math.cos(r(lat2)) *
    Math.sin(r(lon2 - lon1) / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getFileName(f: File): string {
  const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
  return rel?.trim() ? rel.split("/").pop()! : f.name;
}

function baseName(f: File): string {
  const n = getFileName(f);
  const d = n.lastIndexOf(".");
  return d > 0 ? n.slice(0, d) : n;
}

function findFile(files: File[], name: string | null | undefined): File | null {
  if (!name) return null;
  const t = name.toLowerCase();
  return files.find((f) => getFileName(f).toLowerCase() === t) ?? null;
}

function parseRows(raw: Record<string, string>[]): TrackPoint[] {
  return raw
    .map((row) => ({
      timestamp_jst: String(row.timestamp_jst ?? ""),
      video_time: String(row.video_time ?? ""),
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      altitude_m: row.altitude_m === "" ? null : Number(row.altitude_m),
      dop: row.dop === "" ? null : Number(row.dop),
      fix: row.fix === "" ? null : Number(row.fix),
      seconds: parseVideoTime(String(row.video_time ?? "")),
      gpsMs: parseGpsMs(String(row.timestamp_jst ?? "")),
    }))
    .filter(
      (p) =>
        Number.isFinite(p.seconds) &&
        Number.isFinite(p.latitude) &&
        Number.isFinite(p.longitude),
    )
    .sort((a, b) => a.seconds - b.seconds);
}

async function parseCsvFile(f: File): Promise<TrackPoint[]> {
  const text = await f.text();
  return new Promise((resolve, reject) => {
    Papa.parse<Record<string, string>>(text, {
      header: true,
      skipEmptyLines: true,
      complete: (result) => {
        const fields = result.meta.fields ?? [];
        const missing = REQUIRED_CSV_COLS.filter((c) => !fields.includes(c));
        if (missing.length) {
          reject(
            new Error(`${getFileName(f)}: 列不足 ${missing.join(", ")}`),
          );
          return;
        }
        const rows = parseRows(result.data);
        if (!rows.length) {
          reject(new Error(`${getFileName(f)}: 有効データなし`));
          return;
        }
        resolve(rows);
      },
      error: (e) => reject(new Error(`CSV解析失敗: ${e.message}`)),
    });
  });
}

function mergeTracks(tracks: TrackPoint[][]): TrackPoint[] {
  if (!tracks.length) return [];
  let merged = [...tracks[0]];
  for (let i = 1; i < tracks.length; i++) {
    const b = tracks[i];
    if (!b.length) continue;
    const minS = merged[0]?.seconds ?? Infinity;
    const maxS = merged[merged.length - 1]?.seconds ?? -Infinity;
    const extra = b.filter((p) => p.seconds < minS || p.seconds > maxS);
    merged = [...merged, ...extra].sort((a, b) => a.seconds - b.seconds);
  }
  return merged;
}

function findByTime(points: TrackPoint[], sec: number): TrackPoint | null {
  if (!points.length) return null;
  if (sec <= points[0].seconds) return points[0];
  if (sec >= points[points.length - 1].seconds)
    return points[points.length - 1];
  let lo = 0,
    hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].seconds < sec) lo = mid + 1;
    else hi = mid;
  }
  const b = points[lo - 1],
    a = points[lo];
  return Math.abs(b.seconds - sec) <= Math.abs(a.seconds - sec) ? b : a;
}

function findByGpsMs(points: TrackPoint[], ms: number): TrackPoint | null {
  if (!points.length) return null;
  if (ms <= points[0].gpsMs) return points[0];
  if (ms >= points[points.length - 1].gpsMs) return points[points.length - 1];
  let lo = 0,
    hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].gpsMs < ms) lo = mid + 1;
    else hi = mid;
  }
  const b = points[lo - 1],
    a = points[lo];
  return Math.abs(b.gpsMs - ms) <= Math.abs(a.gpsMs - ms) ? b : a;
}

function slotEnd(slot: VideoSlot): number {
  return slot.segments.reduce(
    (m, s) => Math.max(m, s.timelineOffsetSec + s.duration),
    0,
  );
}

/**
 * タイムライン上でアクティブなセグメントの index を返す（なければ -1）。
 * duration=0（未ロード）はオフセット以降すべてアクティブとみなす。
 */
function findActiveSeg(slot: VideoSlot, timelineSec: number): number {
  for (let i = 0; i < slot.segments.length; i++) {
    const seg = slot.segments[i];
    if (timelineSec < seg.timelineOffsetSec) continue;
    const end = seg.timelineOffsetSec + seg.duration;
    if (seg.duration > 0 && timelineSec >= end) continue;
    return i;
  }
  return -1;
}

// ─────────────────────────────────────────────────────────────────────────────
// Leaflet アイコン
// ─────────────────────────────────────────────────────────────────────────────
const currentIcon = L.divIcon({
  className: "",
  html: `<div style="position:relative;width:22px;height:22px;">
    <div style="position:absolute;inset:0;border-radius:9999px;background:rgba(239,68,68,0.22);"></div>
    <div style="position:absolute;left:5px;top:5px;width:12px;height:12px;border-radius:9999px;background:#ef4444;border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.4);"></div>
  </div>`,
  iconSize: [22, 22],
  iconAnchor: [11, 11],
});

// ─────────────────────────────────────────────────────────────────────────────
// MapController
// ─────────────────────────────────────────────────────────────────────────────
function MapController({
  points,
  currentPoint,
  focusKey,
}: {
  points: TrackPoint[];
  currentPoint: TrackPoint | null;
  focusKey: string;
}) {
  const map = useMap();
  const initialized = useRef(false);
  const prevKey = useRef("");

  useEffect(() => {
    if (!points.length || initialized.current) return;
    map.fitBounds(
      L.latLngBounds(
        points.map((p) => [p.latitude, p.longitude] as [number, number]),
      ).pad(0.08),
    );
    initialized.current = true;
  }, [map, points]);

  useEffect(() => {
    if (prevKey.current === focusKey) return;
    prevKey.current = focusKey;
    const t = setTimeout(() => {
      map.invalidateSize({ animate: false });
      if (currentPoint) {
        map.setView(
          [currentPoint.latitude, currentPoint.longitude],
          map.getZoom(),
          { animate: false },
        );
      }
    }, 280);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);

  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// App
// ─────────────────────────────────────────────────────────────────────────────
export default function App() {
  // ─── Refs ───────────────────────────────────────────────────────────────────

  /**
   * キーは slotIdx（整数）。
   * 1スロット = 1 <video> 要素で管理する。
   * セグメント切替時は src を入れ替えるだけで要素は使い回す。
   * → 同時デコーダー数 = カメラ数（最大4）に抑えられるため安定する。
   */
  const videoRefs = useRef<Record<number, HTMLVideoElement | null>>({});
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const currentTimeRef = useRef(0);
  const isPlayingRef = useRef(false);
  const slotsRef = useRef<VideoSlot[]>([]);
  const hasMasterAudioRef = useRef(false);

  /**
   * 現在各スロットがどのセグメントを表示しているか（コマンド的に管理）。
   * slotIdx → segmentIndex
   */
  const activeSegIdxRef = useRef<Record<number, number>>({});

  /** スレーブ同期スロットル用の最終実行時刻 */
  const lastSlaveSyncMsRef = useRef(0);

  /** syncSlavesPlay の前方参照（定義順の都合） */
  const syncSlavesPlayRef = useRef<() => void>(() => {});

  // ─── State ──────────────────────────────────────────────────────────────────
  const [slots, setSlots] = useState<VideoSlot[]>([]);
  const [mergedTrack, setMergedTrack] = useState<TrackPoint[]>([]);
  const [timelineAnchorMs, setTimelineAnchorMs] = useState<number | null>(null);
  const [audioSrc, setAudioSrc] = useState("");
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [endedSet, setEndedSet] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [displayMode, setDisplayMode] = useState<DisplayMode>("pc");
  const [focusPanel, setFocusPanel] = useState<"map" | "video">("video");
  const [mainIdx, setMainIdx] = useState(0);
  const [videoLayout, setVideoLayout] = useState<VideoLayout>("pinp");

  /**
   * React のレンダリングを駆動するためのセグメント状態。
   * activeSegIdxRef と常に同値にする。
   */
  const [slotSegState, setSlotSegState] = useState<Record<number, number>>({});

  // ─── Ref 同期 ────────────────────────────────────────────────────────────────
  useEffect(() => { currentTimeRef.current = currentTime; }, [currentTime]);
  useEffect(() => { isPlayingRef.current = isPlaying; }, [isPlaying]);
  useEffect(() => { slotsRef.current = slots; }, [slots]);

  const hasMasterAudio = Boolean(audioSrc);
  useEffect(() => {
    hasMasterAudioRef.current = hasMasterAudio;
  }, [hasMasterAudio]);

  // ─── 初期化 ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    const el = folderInputRef.current;
    if (!el) return;
    el.setAttribute("webkitdirectory", "");
    el.setAttribute("directory", "");
    el.setAttribute("multiple", "");
  }, []);

  useEffect(() => {
    const onResize = () =>
      setDisplayMode(window.innerWidth <= 1100 ? "mobile" : "pc");
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // ─── objectURL クリーンアップ ────────────────────────────────────────────────
  const prevVideoUrls = useRef<string[]>([]);
  const prevAudioUrl = useRef("");

  useEffect(() => {
    const next = slots.flatMap((s) => s.segments.map((seg) => seg.videoUrl));
    const prev = prevVideoUrls.current;
    prevVideoUrls.current = next;
    return () => {
      prev.forEach((u) => u && URL.revokeObjectURL(u));
    };
  }, [slots]);

  useEffect(() => {
    const prev = prevAudioUrl.current;
    prevAudioUrl.current = audioSrc;
    return () => {
      if (prev) URL.revokeObjectURL(prev);
    };
  }, [audioSrc]);

  // ─── 算出値 ──────────────────────────────────────────────────────────────────
  const isMobile = displayMode === "mobile";
  const hasMap = mergedTrack.length > 0;
  const videoPanelIsBig = focusPanel === "video";
  const camCount = slots.length;

  const totalDuration = useMemo(
    () => slots.reduce((m, s) => Math.max(m, slotEnd(s)), 0),
    [slots],
  );

  const polylinePositions = useMemo(
    () => mergedTrack.map((p) => [p.latitude, p.longitude] as [number, number]),
    [mergedTrack],
  );

  const currentPoint = useMemo(() => {
    if (!mergedTrack.length) return null;
    if (timelineAnchorMs !== null) {
      return findByGpsMs(mergedTrack, timelineAnchorMs + currentTime * 1000);
    }
    return findByTime(mergedTrack, currentTime);
  }, [mergedTrack, currentTime, timelineAnchorMs]);

  const summary = useMemo(() => {
    if (!mergedTrack.length) return { km: 0, date: "-" };
    let total = 0;
    for (let i = 1; i < mergedTrack.length; i++) {
      total += haversineM(
        mergedTrack[i - 1].latitude,
        mergedTrack[i - 1].longitude,
        mergedTrack[i].latitude,
        mergedTrack[i].longitude,
      );
    }
    const dt = mergedTrack[0].timestamp_jst || "-";
    const d = dt.indexOf(".");
    return { km: total / 1000, date: d >= 0 ? dt.slice(0, d) : dt };
  }, [mergedTrack]);

  const focusKey = `${displayMode}-${focusPanel}-${videoLayout}`;

  // ─────────────────────────────────────────────────────────────────────────────
  // セグメント切替（コマンド）
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * 指定スロットのアクティブセグメントを変更する。
   * activeSegIdxRef + slotSegState を同時に更新する。
   * React の再レンダリングにより renderVideoEl が新しい src を video に設定する。
   * → video は同一要素を再利用しつつ src だけ変わる（デコーダーは使い回さない）。
   */
  const setActiveSeg = useCallback((slotIdx: number, si: number) => {
    activeSegIdxRef.current[slotIdx] = si;
    setSlotSegState((prev) => ({ ...prev, [slotIdx]: si }));
  }, []);

  // ─────────────────────────────────────────────────────────────────────────────
  // ファイル読み込み
  // ─────────────────────────────────────────────────────────────────────────────
  const resetState = useCallback(() => {
    Object.values(videoRefs.current).forEach((ref) => {
      if (!ref) return;
      ref.pause();
      ref.removeAttribute("src");
      ref.load();
    });
    audioRef.current?.pause();
    videoRefs.current = {};
    slotsRef.current = [];
    activeSegIdxRef.current = {};
    currentTimeRef.current = 0;
    isPlayingRef.current = false;
    hasMasterAudioRef.current = false;
    setSlots([]);
    setMergedTrack([]);
    setTimelineAnchorMs(null);
    setAudioSrc("");
    setCurrentTime(0);
    setIsPlaying(false);
    setEndedSet(new Set());
    setSlotSegState({});
  }, []);

  const handleFolderChange = useCallback(
    async (files: FileList | null) => {
      setError("");
      if (!files?.length) return;

      const allFiles = Array.from(files);
      const videoFiles = allFiles.filter((f) => {
        const l = getFileName(f).toLowerCase();
        return VIDEO_EXTENSIONS.some((e) => l.endsWith(e));
      });

      if (!videoFiles.length) {
        setError("動画ファイルが見つかりません");
        return;
      }

      resetState();
      const loadErrors: string[] = [];

      try {
        const alignmentJson = findFile(allFiles, ALIGNMENT_JSON_FILENAME);
        const mixedAudioFile = findFile(allFiles, MIXED_AUDIO_FILENAME);

        if (alignmentJson) {
          // ── gps_time_alignment.json ────────────────────────────────────────
          const payload = JSON.parse(await alignmentJson.text()) as SyncPayload;
          const audioFile =
            mixedAudioFile ??
            findFile(allFiles, payload.sync_audio_filename) ??
            null;

          const groups: SyncGroupJson[] = payload.camera_groups?.length
            ? payload.camera_groups
            : (payload.video_files ?? []).map((v, i) => ({
                camera_group_id: `legacy:${i}`,
                camera_label: `CAM ${i + 1}`,
                camera_index: i + 1,
                segments: [
                  {
                    filename: v.filename,
                    timeline_offset_sec:
                      v.timeline_offset_sec ?? v.delay_sec_on_timeline ?? 0,
                    duration_sec: v.duration_sec ?? 0,
                    has_gps: v.has_gps,
                    saved_csv_filename: v.saved_csv_filename,
                  },
                ],
              }));

          const visibleGroups = groups.slice(0, MAX_CAMS);
          if (groups.length > MAX_CAMS) {
            loadErrors.push(
              `カメラが${MAX_CAMS}系統を超えています。最初の${MAX_CAMS}系統を表示します。`,
            );
          }

          const anchorText = payload.timeline_anchor_jst ?? null;
          const anchorMs = anchorText ? parseGpsMs(anchorText) : NaN;

          const parsedSlots: VideoSlot[] = [];
          const allGpsTracks: TrackPoint[][] = [];
          const initSegState: Record<number, number> = {};

          for (let gi = 0; gi < visibleGroups.length; gi++) {
            const group = visibleGroups[gi];
            const segs = group.segments ?? [];
            const parsedSegs: VideoSegment[] = [];

            for (const seg of segs) {
              const videoFile = findFile(videoFiles, seg.filename);
              if (!videoFile) {
                loadErrors.push(`${seg.filename} が見つかりません`);
                continue;
              }

              const offsetSec =
                typeof seg.timeline_offset_sec === "number"
                  ? seg.timeline_offset_sec
                  : 0;
              const durSec =
                typeof seg.duration_sec === "number" && seg.duration_sec > 0
                  ? seg.duration_sec
                  : 0;

              let points: TrackPoint[] = [];
              if (seg.has_gps !== false) {
                const csvFile =
                  findFile(allFiles, seg.saved_csv_filename) ??
                  findFile(
                    allFiles,
                    `${baseName(videoFile)}_gps_track.csv`,
                  );
                if (csvFile) {
                  try {
                    const rawPts = await parseCsvFile(csvFile);
                    points = rawPts.map((p) => ({
                      ...p,
                      seconds: p.seconds + offsetSec,
                    }));
                    allGpsTracks.push(points);
                  } catch (e) {
                    loadErrors.push(
                      e instanceof Error ? e.message : "CSV読込失敗",
                    );
                  }
                } else if (seg.has_gps) {
                  loadErrors.push(
                    `${seg.filename} の GPS CSV が見つかりません`,
                  );
                }
              }

              parsedSegs.push({
                filename: seg.filename,
                videoUrl: URL.createObjectURL(videoFile),
                trackPoints: points,
                timelineOffsetSec: offsetSec,
                duration: durSec,
              });
            }

            if (parsedSegs.length) {
              parsedSlots.push({
                idx: gi,
                cameraLabel:
                  group.camera_label ||
                  `CAM ${group.camera_index ?? gi + 1}`,
                segments: parsedSegs.sort(
                  (a, b) => a.timelineOffsetSec - b.timelineOffsetSec,
                ),
              });
              initSegState[gi] = 0;
            }
          }

          if (!parsedSlots.length) {
            throw new Error("同期 JSON に一致する動画が見つかりません");
          }

          slotsRef.current = parsedSlots;
          activeSegIdxRef.current = { ...initSegState };
          setSlots(parsedSlots);
          setSlotSegState(initSegState);
          setMergedTrack(mergeTracks(allGpsTracks));
          setTimelineAnchorMs(
            Number.isFinite(anchorMs) ? anchorMs : null,
          );
          setMainIdx(0);
          if (audioFile) {
            hasMasterAudioRef.current = true;
            setAudioSrc(URL.createObjectURL(audioFile));
          }
        } else {
          // ── JSON なし: 動画 + CSV を直接読み込み ──────────────────────────
          const visible = videoFiles.slice(0, MAX_CAMS);
          if (videoFiles.length > MAX_CAMS) {
            loadErrors.push(
              `動画が${MAX_CAMS}本を超えています。最初の${MAX_CAMS}本を使用します。`,
            );
          }

          type RawEntry = {
            videoFile: File;
            points: TrackPoint[];
            startGpsMs: number | null;
          };
          const rawEntries: RawEntry[] = [];

          for (const videoFile of visible) {
            const csvFile = findFile(
              allFiles,
              `${baseName(videoFile)}_gps_track.csv`,
            );
            let points: TrackPoint[] = [];
            let startGpsMs: number | null = null;
            if (csvFile) {
              try {
                points = await parseCsvFile(csvFile);
                if (points.length) {
                  const estimates = points
                    .map((p) => p.gpsMs - p.seconds * 1000)
                    .filter(Number.isFinite);
                  estimates.sort((a, b) => a - b);
                  const mid = Math.floor(estimates.length / 2);
                  startGpsMs =
                    estimates.length % 2 === 0
                      ? (estimates[mid - 1] + estimates[mid]) / 2
                      : estimates[mid];
                }
              } catch (e) {
                loadErrors.push(
                  e instanceof Error ? e.message : "CSV読込失敗",
                );
              }
            }
            rawEntries.push({ videoFile, points, startGpsMs });
          }

          rawEntries.sort(
            (a, b) =>
              (a.startGpsMs ?? Infinity) - (b.startGpsMs ?? Infinity),
          );
          const earliestMs = rawEntries[0]?.startGpsMs ?? 0;

          const parsedSlots: VideoSlot[] = [];
          const allGpsTracks: TrackPoint[][] = [];
          const initSegState: Record<number, number> = {};

          for (let i = 0; i < rawEntries.length; i++) {
            const { videoFile, points, startGpsMs } = rawEntries[i];
            const offsetSec =
              startGpsMs !== null ? (startGpsMs - earliestMs) / 1000 : 0;
            const tPts = points.map((p) => ({
              ...p,
              seconds: p.seconds + offsetSec,
            }));
            if (tPts.length) allGpsTracks.push(tPts);

            parsedSlots.push({
              idx: i,
              cameraLabel: `CAM ${i + 1}`,
              segments: [
                {
                  filename: getFileName(videoFile),
                  videoUrl: URL.createObjectURL(videoFile),
                  trackPoints: tPts,
                  timelineOffsetSec: offsetSec,
                  duration: 0,
                },
              ],
            });
            initSegState[i] = 0;
          }

          if (!parsedSlots.length) {
            throw new Error("動画を読み込めませんでした");
          }

          slotsRef.current = parsedSlots;
          activeSegIdxRef.current = { ...initSegState };
          setSlots(parsedSlots);
          setSlotSegState(initSegState);
          setMergedTrack(mergeTracks(allGpsTracks));
          setTimelineAnchorMs(earliestMs || null);
          setMainIdx(0);
          if (mixedAudioFile) {
            hasMasterAudioRef.current = true;
            setAudioSrc(URL.createObjectURL(mixedAudioFile));
          }
        }

        if (loadErrors.length) setError(loadErrors.join(" / "));
      } catch (e) {
        const msg = e instanceof Error ? e.message : "読込失敗";
        setError([...loadErrors, msg].join(" / "));
      }
    },
    [resetState],
  );

  // ─────────────────────────────────────────────────────────────────────────────
  // 再生制御ヘルパー
  // ─────────────────────────────────────────────────────────────────────────────

  /** 再生終了処理 */
  const finishPlayback = useCallback(() => {
    Object.values(videoRefs.current).forEach((ref) => {
      ref?.pause();
    });
    audioRef.current?.pause();
    isPlayingRef.current = false;
    setIsPlaying(false);
    const end = slotsRef.current.reduce(
      (m, s) => Math.max(m, slotEnd(s)),
      0,
    );
    if (end > 0) {
      currentTimeRef.current = end;
      setCurrentTime(end);
    }
    setEndedSet(new Set(slotsRef.current.map((s) => s.idx)));
  }, []);

  /**
   * 全スロットのビデオをタイムライン位置に合わせてシークする。
   * セグメントが切り替わるスロットは src を変更し、
   * onLoadedMetadata でシーク + 再開する。
   */
  const seekAllVideos = useCallback(
    (timelineSec: number) => {
      slotsRef.current.forEach((slot) => {
        const newSi = findActiveSeg(slot, timelineSec);
        const currentSi = activeSegIdxRef.current[slot.idx] ?? 0;
        const video = videoRefs.current[slot.idx];
        if (!video) return;

        if (newSi < 0) {
          // ギャップ中 or まだ開始前
          if (!video.paused) video.pause();
          return;
        }

        if (newSi !== currentSi) {
          // セグメント切替 → src を変えて onLoadedMetadata でシーク
          setActiveSeg(slot.idx, newSi);
          // src は renderVideoEl が次のレンダリングで更新する
          // (その後 onLoadedMetadata が発火してシーク + 必要なら play)
          return;
        }

        // 同じセグメント内でのシーク
        const seg = slot.segments[newSi];
        const localSec = Math.max(0, timelineSec - seg.timelineOffsetSec);
        const target =
          seg.duration > 0 ? Math.min(localSec, seg.duration) : localSec;
        if (Math.abs(video.currentTime - target) > 0.02) {
          video.currentTime = target;
        }
      });
    },
    [setActiveSeg],
  );

  /** 再生 / 一時停止 */
  const togglePlayback = useCallback(async () => {
    if (!slotsRef.current.length) return;

    if (isPlayingRef.current) {
      Object.values(videoRefs.current).forEach((ref) => {
        ref?.pause();
      });
      audioRef.current?.pause();
      isPlayingRef.current = false;
      setIsPlaying(false);
      return;
    }

    const target = currentTimeRef.current;

    // audio シーク
    if (audioRef.current) {
      const audio = audioRef.current;
      const clamp =
        audio.duration > 0 ? Math.min(target, audio.duration) : target;
      audio.currentTime = Math.max(0, clamp);
    }

    // 全動画シーク（位置を合わせるが play はまだしない）
    seekAllVideos(target);

    isPlayingRef.current = true;
    setIsPlaying(true);
    setEndedSet(new Set());
    lastSlaveSyncMsRef.current = 0; // 同期スロットルをリセット

    // ── マスターのみ play() を呼ぶ ─────────────────────────────────────
    // スレーブはマスターの onTimeUpdate（syncSlavesPlay）が順次起動する。
    // → 4本同時 play() による I/O 競合を回避し、起動を分散する。
    if (audioRef.current) {
      try {
        await audioRef.current.play();
      } catch {
        /* ignore */
      }
    }
    // audio がなければ slot 0 がマスター
    if (!hasMasterAudioRef.current) {
      const slot0 = slotsRef.current.find((s) => s.idx === 0);
      if (slot0) {
        const si0 = findActiveSeg(slot0, target);
        if (si0 >= 0) {
          const v0 = videoRefs.current[0];
          if (v0) {
            try {
              await v0.play();
            } catch {
              /* ignore */
            }
          }
        }
      }
    } else {
      // audio がマスターでも、可視性のため slot 0 は早めに play
      const slot0 = slotsRef.current.find((s) => s.idx === 0);
      if (slot0) {
        const si0 = findActiveSeg(slot0, target);
        if (si0 >= 0) {
          const v0 = videoRefs.current[0];
          if (v0) v0.play().catch(() => {});
        }
      }
    }
  }, [seekAllVideos]);

  /** スライダー / 地図クリックによるシーク */
  const seekAll = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(sec, totalDuration || sec));
      currentTimeRef.current = clamped;
      setCurrentTime(clamped);
      setEndedSet(new Set());
      lastSlaveSyncMsRef.current = 0;

      if (audioRef.current) {
        const audio = audioRef.current;
        audio.currentTime = Math.max(
          0,
          audio.duration > 0 ? Math.min(clamped, audio.duration) : clamped,
        );
      }

      seekAllVideos(clamped);

      // 再生中ならマスターのみ即 play、スレーブは syncSlavesPlay に任せる
      if (isPlayingRef.current) {
        if (audioRef.current) audioRef.current.play().catch(() => {});
        const slot0 = slotsRef.current.find((s) => s.idx === 0);
        if (slot0) {
          const si0 = findActiveSeg(slot0, clamped);
          if (si0 >= 0) {
            const v0 = videoRefs.current[0];
            if (v0) v0.play().catch(() => {});
          }
        }
      }
    },
    [totalDuration, seekAllVideos],
  );

  const handleReset = useCallback(() => {
    Object.values(videoRefs.current).forEach((ref) => {
      if (!ref) return;
      ref.pause();
      ref.currentTime = 0;
    });
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    currentTimeRef.current = 0;
    isPlayingRef.current = false;
    setCurrentTime(0);
    setIsPlaying(false);
    setEndedSet(new Set());
    setFocusPanel("video");
    setMainIdx(0);
    setVideoLayout("pinp");
    setDisplayMode(window.innerWidth <= 1100 ? "mobile" : "pc");
    setError("");
  }, []);

  // ─────────────────────────────────────────────────────────────────────────────
  // Video イベントハンドラ
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * loadedmetadata:
   * src が変わった（セグメント切替 or 初期ロード）後に発火する。
   * ここで正しい位置にシークし、再生中だった場合は再開する。
   */
  const handleLoadedMetadata = useCallback(
    (slotIdx: number) =>
      (e: React.SyntheticEvent<HTMLVideoElement>) => {
        const video = e.currentTarget;
        const dur = video.duration;

        // セグメント切替 or 初期ロード後のシーク
        const slot = slotsRef.current.find((s) => s.idx === slotIdx);
        const si = activeSegIdxRef.current[slotIdx] ?? 0;
        const seg = slot?.segments[si];
        if (!seg) return;

        // duration を slots state に反映（既知なら setSlots しない = 再レンダー回避）
        if (Number.isFinite(dur) && dur > 0 && seg.duration === 0) {
          setSlots((prev) =>
            prev.map((s) => {
              if (s.idx !== slotIdx) return s;
              return {
                ...s,
                segments: s.segments.map((sg, i) =>
                  i === si ? { ...sg, duration: dur } : sg,
                ),
              };
            }),
          );
        }

        const expectedLocal = currentTimeRef.current - seg.timelineOffsetSec;
        const target = Math.max(
          0,
          dur > 0 ? Math.min(expectedLocal, dur) : expectedLocal,
        );
        if (Math.abs(video.currentTime - target) > 0.05) {
          video.currentTime = target;
        }

        // 再生中かつタイムライン上でこのセグメントが有効な時刻なら再開
        // （ただし無理に play しない: スレーブはマスターの onTimeUpdate で起動される）
        if (isPlayingRef.current && video.paused && expectedLocal >= 0 && slotIdx === 0) {
          video.play().catch(() => {});
        }
      },
    [],
  );

  /**
   * セグメント終了:
   * 次のセグメントがある → setActiveSeg で src を切替（onLoadedMetadata が再開）。
   * 最後のセグメント → ended としてマーク。全スロット終了なら finishPlayback。
   */
  const handleSegmentEnded = useCallback(
    (slotIdx: number) => {
      const slot = slotsRef.current.find((s) => s.idx === slotIdx);
      if (!slot) return;

      const currentSi = activeSegIdxRef.current[slotIdx] ?? 0;
      const nextSi = currentSi + 1;

      if (nextSi < slot.segments.length) {
        // 次セグメントへ切替（onLoadedMetadata でシーク + 再開）
        setActiveSeg(slotIdx, nextSi);
        return;
      }

      // 最後のセグメント終了
      setEndedSet((prev) => {
        const next = new Set(prev).add(slotIdx);
        if (
          !hasMasterAudioRef.current &&
          next.size >= slotsRef.current.length
        ) {
          setTimeout(finishPlayback, 50);
        }
        return next;
      });
    },
    [setActiveSeg, finishPlayback],
  );

  // ─── マスタークロック ────────────────────────────────────────────────────────

  /** audio がある場合: audio.onTimeUpdate で currentTime を駆動 + スレーブ同期 */
  const handleAudioTimeUpdate = useCallback(
    (e: React.SyntheticEvent<HTMLAudioElement>) => {
      const t = e.currentTarget.currentTime;
      currentTimeRef.current = t;
      setCurrentTime(t);
      syncSlavesPlayRef.current();
    },
    [],
  );

  /**
   * audio がない場合: slot 0 の video.onTimeUpdate で currentTime を駆動 + スレーブ同期。
   * activeSegIdxRef[0] と一致するセグメントのみ更新する。
   */
  const handleBaseVideoTimeUpdate = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      if (hasMasterAudioRef.current) return;
      const slot0 = slotsRef.current.find((s) => s.idx === 0);
      if (!slot0) return;
      const si = activeSegIdxRef.current[0] ?? 0;
      const seg = slot0.segments[si];
      if (!seg) return;
      const t = e.currentTarget.currentTime + seg.timelineOffsetSec;
      currentTimeRef.current = t;
      setCurrentTime(t);
      syncSlavesPlayRef.current();
    },
    [],
  );

  // ─────────────────────────────────────────────────────────────────────────────
  // スレーブ同期（onTimeUpdate から呼ばれる軽量版）
  //
  // - シークは一切しない（デススパイラル防止の鉄則）
  // - 「再生すべき」なのに paused な video → play() のみ
  // - 「再生すべきでない」のに playing な video → pause() のみ
  // - セグメント切替は onEnded に任せる（タイムラインがセグメント末尾に達した場合のみ
  //   保険としてここで切替）
  // - スロットル: SLAVE_SYNC_INTERVAL_MS
  // ─────────────────────────────────────────────────────────────────────────────
  // syncSlavesPlay は下で定義してから ref に登録する（前方参照のため）
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const syncSlavesPlay = useCallback(() => {
    if (!isPlayingRef.current) return;

    const now = performance.now();
    if (now - lastSlaveSyncMsRef.current < SLAVE_SYNC_INTERVAL_MS) return;
    lastSlaveSyncMsRef.current = now;

    const masterTime = currentTimeRef.current;

    slotsRef.current.forEach((slot) => {
      const video = videoRefs.current[slot.idx];
      if (!video) return;

      const si = findActiveSeg(slot, masterTime);
      const currentSi = activeSegIdxRef.current[slot.idx] ?? 0;

      // 範囲外（pending or ended or gap）→ pause のみ
      if (si < 0) {
        if (!video.paused) video.pause();
        return;
      }

      // セグメントが想定と違うなら切替（保険）
      if (si !== currentSi) {
        setActiveSeg(slot.idx, si);
        return;
      }

      // 範囲内 → paused なら play()。currentTime は触らない。
      if (video.paused) {
        video.play().catch(() => {});
      }
    });
  }, [setActiveSeg]);

  // 前方参照用の ref に登録
  useEffect(() => {
    syncSlavesPlayRef.current = syncSlavesPlay;
  }, [syncSlavesPlay]);

  // 全体終了の監視（軽量、最小限）
  useEffect(() => {
    if (!isPlaying || totalDuration <= 0) return;
    const timer = setInterval(() => {
      if (currentTimeRef.current >= totalDuration - 0.1) {
        finishPlayback();
      }
    }, 500);
    return () => clearInterval(timer);
  }, [isPlaying, totalDuration, finishPlayback]);

  // ─────────────────────────────────────────────────────────────────────────────
  // レンダリングヘルパー
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * 1スロットにつき video 要素を1つだけ描画する。
   * slotSegState[slotIdx] が変わるとその行が更新され、
   * video の src が新しいセグメントの URL に差し替わる。
   * → ブラウザのハードウェアデコーダーはカメラ数分（最大4）しか使わない。
   */
  function renderVideoEl(slotIdx: number, isSub: boolean) {
    const slot = slots.find((s) => s.idx === slotIdx);
    if (!slot?.segments.length) return null;

    // slotSegState を参照して描画するセグメントを決定
    const si = slotSegState[slotIdx] ?? 0;
    const seg = slot.segments[Math.min(si, slot.segments.length - 1)];
    if (!seg) return null;

    const isBase = slotIdx === 0;

    return (
      <video
        ref={(el) => {
          videoRefs.current[slotIdx] = el;
        }}
        src={seg.videoUrl}
        playsInline
        controls={false}
        preload={isBase ? "auto" : "metadata"}
        muted
        style={{
          width: "100%",
          height: "100%",
          objectFit: "contain",
          display: "block",
          background: "#000",
          cursor: isSub ? "pointer" : "default",
          position: "absolute",
          inset: 0,
        }}
        onClick={
          isSub
            ? (e) => {
                e.stopPropagation();
                setMainIdx(slotIdx);
              }
            : (e) => e.stopPropagation()
        }
        onLoadedMetadata={handleLoadedMetadata(slotIdx)}
        onTimeUpdate={isBase && !hasMasterAudio ? handleBaseVideoTimeUpdate : undefined}
        onEnded={() => handleSegmentEnded(slotIdx)}
      />
    );
  }

  function renderVideoPanelContent() {
    if (!slots.length) {
      return (
        <div style={emptyPanelStyle}>フォルダを選択すると動画を表示します</div>
      );
    }

    const existingIdx = new Set(slots.map((s) => s.idx));

    function wrapStyle(idx: number): React.CSSProperties {
      // 存在しないスロットは非表示にしつつ DOM には残す（width:0 でデコーダー保持）
      if (!existingIdx.has(idx)) {
        return {
          position: "absolute",
          width: 1,
          height: 1,
          left: -9999,
          top: -9999,
          opacity: 0,
          pointerEvents: "none",
        };
      }

      if (!videoPanelIsBig) {
        // 地図大モード: メイン以外も DOM に残し画面外へ退避（unmount しない）
        if (idx === mainIdx) {
          return { position: "absolute", inset: 0, zIndex: 1 };
        }
        return {
          position: "absolute",
          width: 1,
          height: 1,
          left: -9999,
          top: -9999,
          opacity: 0,
          pointerEvents: "none",
        };
      }

      if (videoLayout === "grid") {
        const list = [...existingIdx].sort((a, b) => a - b);
        const pos = list.indexOf(idx);
        const cols = camCount <= 2 ? 1 : 2;
        const rows = Math.ceil(camCount / cols);
        const col = pos % cols;
        const row = Math.floor(pos / cols);
        return {
          position: "absolute",
          left: `${col * (100 / cols)}%`,
          top: `${row * (100 / rows)}%`,
          width: `${100 / cols}%`,
          height: `${100 / rows}%`,
          overflow: "hidden",
          background: "#000",
          cursor: idx !== mainIdx ? "pointer" : "default",
          boxSizing: "border-box",
          border:
            idx === mainIdx
              ? "2px solid rgba(59,130,246,0.6)"
              : "1px solid rgba(255,255,255,0.08)",
        };
      }

      // PinP
      if (idx === mainIdx) {
        return {
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: camCount > 1 ? "28%" : 0,
          zIndex: 1,
        };
      }
      const subList = [0, 1, 2, 3].filter(
        (i) => i !== mainIdx && existingIdx.has(i),
      );
      const subPos = subList.indexOf(idx);
      const subCount = subList.length;
      const subW =
        subCount > 0
          ? `calc((100% - ${(subCount - 1) * 4}px) / ${subCount})`
          : "100%";
      const subLeft = `calc(${subPos} * (${subW} + 4px))`;
      return {
        position: "absolute",
        bottom: 0,
        left: subLeft,
        width: subW,
        height: "28%",
        zIndex: 800,
        overflow: "hidden",
        background: "#000",
        cursor: "pointer",
        border: "2px solid rgba(255,255,255,0.25)",
        borderRadius: 6,
        boxShadow: "0 2px 8px rgba(0,0,0,0.4)",
      };
    }

    return (
      <>
        {[0, 1, 2, 3].map((idx) => {
          const ws = wrapStyle(idx);
          const slot = slots.find((s) => s.idx === idx);
          // スロット未割り当ては offscreen wrapper のみで終了（video は描画しない）
          if (!slot) {
            return <div key={idx} style={ws} />;
          }
          const isMain = idx === mainIdx;
          const isSub = !isMain;
          const si = findActiveSeg(slot, currentTime);
          const pending =
            currentTime < (slot.segments[0]?.timelineOffsetSec ?? 0);
          const ended =
            endedSet.has(idx) || currentTime >= slotEnd(slot);
          const gap = !pending && !ended && si < 0;

          return (
            <div
              key={idx}
              style={ws}
              onClick={
                isSub
                  ? (e) => {
                      e.stopPropagation();
                      setMainIdx(idx);
                    }
                  : undefined
              }
            >
              {renderVideoEl(idx, isSub)}
              {/* 再生前・ギャップ・終了後は黒画面オーバーレイ */}
              {(pending || gap || ended) && (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    background: "#000",
                    zIndex: 5,
                  }}
                />
              )}
              {/* CAM ラベル（時間表示なし） */}
              <div
                style={{
                  position: "absolute",
                  left: 6,
                  bottom: 6,
                  zIndex: 10,
                  background: "rgba(15,23,42,0.82)",
                  color: isMain ? "#fff" : "#94a3b8",
                  fontSize: isSub ? 10 : 11,
                  fontWeight: 800,
                  padding: "3px 8px",
                  borderRadius: 6,
                  pointerEvents: "none",
                }}
              >
                {slot.cameraLabel}
                {isSub && (
                  <span
                    style={{
                      color: "#4ade80",
                      fontWeight: 400,
                      marginLeft: 4,
                    }}
                  >
                    ↑切替
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </>
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // JSX
  // ─────────────────────────────────────────────────────────────────────────────
  const headerH = isMobile ? 72 : 64;
  const sliderH = 44;
  const errorH = error ? 39 : 0;
  const contentH = `calc(100% - ${headerH + sliderH + errorH}px)`;

  const layoutStyle = useMemo<React.CSSProperties>(
    () => ({
      display: hasMap ? "grid" : "block",
      gridTemplateColumns: hasMap
        ? focusPanel === "video"
          ? isMobile
            ? "26% 74%"
            : "20% 80%"
          : isMobile
            ? "74% 26%"
            : "80% 20%"
        : undefined,
      width: "100%",
      height: "100%",
      transition: "grid-template-columns 0.24s ease",
    }),
    [hasMap, isMobile, focusPanel],
  );

  return (
    <div style={rootStyle}>
      <div
        style={{
          width: "100%",
          height: "100%",
          padding: isMobile ? 8 : 10,
          boxSizing: "border-box",
        }}
      >
        <div style={cardStyle}>

          {/* ヘッダー */}
          <div
            style={{
              height: headerH,
              display: "grid",
              gridTemplateColumns: "auto 1fr auto",
              alignItems: "center",
              gap: 10,
              padding: isMobile ? "8px 10px" : "8px 12px",
              borderBottom: "1px solid rgba(255,255,255,0.08)",
              background:
                "linear-gradient(180deg,rgba(17,24,39,0.96),rgba(15,23,42,0.92))",
              flexShrink: 0,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: 11,
                  color: "#94a3b8",
                  fontWeight: 700,
                  letterSpacing: 0.9,
                }}
              >
                RIDE SYNC VIEWER
              </div>
              <div
                style={{
                  fontSize: isMobile ? 16 : 18,
                  fontWeight: 800,
                  marginTop: 2,
                }}
              >
                走行ビューア
              </div>
            </div>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 8,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {hasMap && mergedTrack.length > 0 && (
                <>
                  <div style={chipStyle}>
                    <span style={chipLabelStyle}>撮影日時</span>
                    <span style={chipValStyle}>{summary.date}</span>
                  </div>
                  <div style={chipStyle}>
                    <span style={chipLabelStyle}>総距離</span>
                    <span style={chipValStyle}>
                      {summary.km.toFixed(2)} km
                    </span>
                  </div>
                </>
              )}
              {hasMap && (
                <button
                  onClick={() => setFocusPanel("map")}
                  style={focusPanel === "map" ? activeBtnStyle : btnStyle}
                >
                  地図大
                </button>
              )}
              <button
                onClick={() => setFocusPanel("video")}
                style={
                  focusPanel === "video" || !hasMap
                    ? activeBtnStyle
                    : btnStyle
                }
              >
                動画大
              </button>
              <button
                onClick={() => {
                  setVideoLayout("pinp");
                  setFocusPanel("video");
                }}
                style={
                  videoLayout === "pinp" && focusPanel === "video"
                    ? activeBtnStyle
                    : btnStyle
                }
              >
                メイン+小窓
              </button>
              <button
                onClick={() => {
                  setVideoLayout("grid");
                  setFocusPanel("video");
                }}
                style={
                  videoLayout === "grid" && focusPanel === "video"
                    ? activeBtnStyle
                    : btnStyle
                }
              >
                分割表示
              </button>
              <button
                onClick={() => setDisplayMode("mobile")}
                style={isMobile ? activeBtnStyle : btnStyle}
              >
                タブレット
              </button>
              <button
                onClick={() => setDisplayMode("pc")}
                style={!isMobile ? activeBtnStyle : btnStyle}
              >
                PC
              </button>
            </div>

            <div
              style={{
                display: "flex",
                gap: 8,
                justifyContent: "flex-end",
                alignItems: "center",
              }}
            >
              <label style={primaryBtnStyle}>
                フォルダを選択
                <input
                  ref={folderInputRef}
                  type="file"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    void handleFolderChange(e.target.files);
                  }}
                />
              </label>
              <button onClick={handleReset} style={btnStyle}>
                リセット
              </button>
            </div>
          </div>

          {/* エラー */}
          {error && (
            <div
              style={{
                padding: "8px 12px",
                borderBottom: "1px solid rgba(255,255,255,0.08)",
                background: "rgba(127,29,29,0.18)",
                color: "#fecaca",
                fontSize: 13,
                flexShrink: 0,
              }}
            >
              {error}
            </div>
          )}

          {/* コンテンツ */}
          <div style={{ width: "100%", height: contentH }}>
            <div style={layoutStyle}>

              {/* 地図パネル（GPS がある場合のみ） */}
              {hasMap && (
                <div
                  style={{
                    width: "100%",
                    height: "100%",
                    background: "#111827",
                    overflow: "hidden",
                    position: "relative",
                    borderRight: "1px solid rgba(255,255,255,0.08)",
                  }}
                >
                  <div style={panelTagStyle}>MAP</div>
                  <MapContainer
                    center={[
                      mergedTrack[0].latitude,
                      mergedTrack[0].longitude,
                    ]}
                    zoom={16}
                    style={{ height: "100%", width: "100%" }}
                  >
                    <TileLayer
                      attribution="&copy; OpenStreetMap contributors"
                      url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                    />
                    <MapController
                      points={mergedTrack}
                      currentPoint={currentPoint}
                      focusKey={focusKey}
                    />
                    <Polyline
                      positions={polylinePositions}
                      pathOptions={{
                        color: TRACK_COLOR,
                        weight: 5,
                        opacity: 0.95,
                      }}
                    />
                    <Polyline
                      positions={polylinePositions}
                      pathOptions={{
                        color: "transparent",
                        weight: 24,
                        opacity: 0,
                      }}
                      eventHandlers={{
                        click: (e: any) => {
                          let minD = Infinity;
                          let target = mergedTrack[0];
                          for (const p of mergedTrack) {
                            const d = haversineM(
                              e.latlng.lat,
                              e.latlng.lng,
                              p.latitude,
                              p.longitude,
                            );
                            if (d < minD) {
                              minD = d;
                              target = p;
                            }
                          }
                          seekAll(target.seconds);
                        },
                      }}
                    />
                    {currentPoint && (
                      <Marker
                        position={[
                          currentPoint.latitude,
                          currentPoint.longitude,
                        ]}
                        icon={currentIcon}
                      />
                    )}
                  </MapContainer>
                </div>
              )}

              {/* 動画パネル */}
              <div
                onClick={() => setFocusPanel("video")}
                style={{
                  width: "100%",
                  height: "100%",
                  background: "#000",
                  overflow: "hidden",
                  position: "relative",
                  cursor: focusPanel === "video" ? "default" : "pointer",
                }}
              >
                <div style={panelTagStyle}>VIDEO</div>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    void togglePlayback();
                  }}
                  style={playBtnStyle}
                  title={isPlaying ? "一時停止" : "再生"}
                >
                  {isPlaying ? "❚❚" : "▶"}
                </button>
                {renderVideoPanelContent()}
              </div>
            </div>
          </div>

          {/* 合成音声（非表示・ループなし） */}
          {audioSrc && (
            <audio
              ref={audioRef}
              src={audioSrc}
              preload="auto"
              style={{ display: "none" }}
              onTimeUpdate={handleAudioTimeUpdate}
              onEnded={() => finishPlayback()}
            />
          )}

          {/* スライダー */}
          <div
            style={{
              height: sliderH,
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "0 10px",
              borderTop: "1px solid rgba(255,255,255,0.08)",
              background: "rgba(15,23,42,0.92)",
              flexShrink: 0,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              onClick={(e) => {
                e.stopPropagation();
                void togglePlayback();
              }}
              style={sliderPlayBtnStyle}
              title={isPlaying ? "一時停止" : "再生"}
            >
              {isPlaying ? "❚❚" : "▶"}
            </button>
            <span style={sliderLabelStyle}>{formatTime(currentTime)}</span>
            <input
              type="range"
              min={0}
              max={totalDuration || 1}
              step={0.1}
              value={currentTime}
              onChange={(e) => seekAll(Number(e.target.value))}
              style={sliderStyle}
            />
            <span style={sliderLabelStyle}>{formatTime(totalDuration)}</span>
          </div>

        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// スタイル定数
// ─────────────────────────────────────────────────────────────────────────────
const rootStyle: React.CSSProperties = {
  width: "100vw",
  height: "100dvh",
  background: "#0b1220",
  color: "#e5e7eb",
  overflow: "hidden",
  fontFamily:
    "Inter, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
};
const cardStyle: React.CSSProperties = {
  width: "100%",
  height: "100%",
  background: "#0f172a",
  border: "1px solid rgba(255,255,255,0.08)",
  borderRadius: 18,
  overflow: "hidden",
  boxShadow: "0 16px 40px rgba(0,0,0,0.24)",
  display: "flex",
  flexDirection: "column",
};
const chipStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  padding: "8px 10px",
  borderRadius: 12,
  background: "rgba(255,255,255,0.05)",
  border: "1px solid rgba(255,255,255,0.06)",
  whiteSpace: "nowrap",
};
const chipLabelStyle: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  color: "#94a3b8",
};
const chipValStyle: React.CSSProperties = {
  fontSize: 13,
  fontWeight: 800,
  color: "#f8fafc",
};
const btnStyle: React.CSSProperties = {
  background: "rgba(255,255,255,0.04)",
  color: "#e2e8f0",
  border: "1px solid rgba(255,255,255,0.10)",
  borderRadius: 12,
  padding: "10px 12px",
  fontSize: 12,
  fontWeight: 700,
  cursor: "pointer",
  whiteSpace: "nowrap",
};
const activeBtnStyle: React.CSSProperties = {
  ...btnStyle,
  background: "rgba(59,130,246,0.16)",
  color: "#bfdbfe",
  border: "1px solid rgba(59,130,246,0.36)",
};
const primaryBtnStyle: React.CSSProperties = {
  background: "#2563eb",
  color: "#fff",
  borderRadius: 12,
  padding: "10px 14px",
  fontSize: 12,
  fontWeight: 800,
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  whiteSpace: "nowrap",
  border: "none",
};
const panelTagStyle: React.CSSProperties = {
  position: "absolute",
  left: 12,
  top: 12,
  zIndex: 600,
  background: "rgba(15,23,42,0.78)",
  color: "#e2e8f0",
  fontSize: 12,
  fontWeight: 800,
  letterSpacing: 0.8,
  padding: "8px 10px",
  borderRadius: 10,
  border: "1px solid rgba(255,255,255,0.10)",
  pointerEvents: "none",
};
const playBtnStyle: React.CSSProperties = {
  position: "absolute",
  right: 14,
  top: 14,
  zIndex: 700,
  width: 52,
  height: 52,
  borderRadius: 9999,
  border: "2px solid rgba(255,255,255,0.30)",
  background: "rgba(37,99,235,0.82)",
  color: "#fff",
  fontSize: 20,
  fontWeight: 800,
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  boxShadow: "0 4px 16px rgba(37,99,235,0.50)",
  backdropFilter: "blur(4px)",
};
const emptyPanelStyle: React.CSSProperties = {
  width: "100%",
  height: "100%",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "#94a3b8",
  fontSize: 15,
  textAlign: "center",
  padding: 24,
};
const sliderPlayBtnStyle: React.CSSProperties = {
  width: 32,
  height: 32,
  borderRadius: 9999,
  border: "1px solid rgba(255,255,255,0.20)",
  background: "rgba(37,99,235,0.70)",
  color: "#fff",
  fontSize: 13,
  fontWeight: 800,
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
};
const sliderLabelStyle: React.CSSProperties = {
  fontSize: 12,
  color: "#94a3b8",
  fontWeight: 700,
  whiteSpace: "nowrap",
  minWidth: 50,
  textAlign: "center",
};
const sliderStyle: React.CSSProperties = {
  flex: 1,
  height: 4,
  accentColor: "#2563eb",
  cursor: "pointer",
};
