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

// ─────────────────────────────────────────────
// 型定義
// ─────────────────────────────────────────────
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

type VideoSlot = {
  id: 1 | 2;
  videoUrl: string;
  trackPoints: TrackPoint[];
  startGpsMs: number;
  duration: number;
  /**
   * 共通タイムライン上でこの動画が始まるオフセット（秒）。
   * 2本のうち早い方が 0、遅い方が差分秒数になる。
   * スライダー値がこの値より小さい間は動画は先頭で待機。
   */
  timelineOffsetSec: number;
};

type DisplayMode = "pc" | "mobile";
type MainVideo = 1 | 2;
type VideoLayout = "pinp" | "side";

// ─────────────────────────────────────────────
// 定数
// ─────────────────────────────────────────────
const REQUIRED_COLUMNS = [
  "timestamp_jst",
  "video_time",
  "latitude",
  "longitude",
  "altitude_m",
  "dop",
  "fix",
];

const VIDEO_EXTENSIONS = [".mp4", ".mov", ".webm", ".m4v"];
const TRACK_COLOR = "#2563eb";
const SYNC2_INTERVAL_MS = 500;
const SYNC2_THRESHOLD_SEC = 1.0;

const currentIcon = L.divIcon({
  className: "",
  html: `
    <div style="position:relative;width:22px;height:22px;">
      <div style="position:absolute;inset:0;border-radius:9999px;background:rgba(239,68,68,0.22);"></div>
      <div style="position:absolute;left:5px;top:5px;width:12px;height:12px;border-radius:9999px;background:#ef4444;border:2px solid #ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.4);"></div>
    </div>`,
  iconSize: [22, 22],
  iconAnchor: [11, 11],
});

// ─────────────────────────────────────────────
// ユーティリティ
// ─────────────────────────────────────────────
function parseVideoTime(value: string): number {
  if (!value) return NaN;
  const parts = value.trim().split(":");
  if (parts.length !== 3) return NaN;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  const s = Number(parts[2]);
  if ([h, m, s].some((v) => Number.isNaN(v))) return NaN;
  return h * 3600 + m * 60 + s;
}

function trimTimestampToSeconds(value: string): string {
  if (!value) return "-";
  const dot = value.indexOf(".");
  return dot >= 0 ? value.slice(0, dot) : value;
}

function parseGpsMs(value: string): number {
  if (!value) return NaN;
  return Date.parse(value.trim().replace(" ", "T"));
}

function haversineMeters(
  lat1: number, lon1: number,
  lat2: number, lon2: number
): number {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) *
    Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function findClosestByGpsMs(points: TrackPoint[], ms: number): TrackPoint | null {
  if (!points.length) return null;
  let lo = 0, hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].gpsMs < ms) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return points[0];
  const b = points[lo - 1], a = points[lo];
  return Math.abs(b.gpsMs - ms) <= Math.abs(a.gpsMs - ms) ? b : a;
}

/**
 * 動画の currentTime（seconds）でトラック点を探す。
 * CSV の範囲外は先頭/末尾でクランプして停止（空白時間を詰めない）。
 */
function findPointByVideoTime(
  points: TrackPoint[],
  currentTimeSec: number
): TrackPoint | null {
  if (!points.length) return null;
  const first = points[0];
  const last = points[points.length - 1];
  if (currentTimeSec <= first.seconds) return first;
  if (currentTimeSec >= last.seconds) return last;
  let lo = 0, hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].seconds < currentTimeSec) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return points[0];
  const b = points[lo - 1], a = points[lo];
  return Math.abs(b.seconds - currentTimeSec) <= Math.abs(a.seconds - currentTimeSec) ? b : a;
}

// findClosestByGpsMs は mergeTrackPoints 内で将来使う可能性があるため残す
void findClosestByGpsMs;

function formatTime(sec: number): string {
  if (!Number.isFinite(sec)) return "--:--:--";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function getFileName(file: File): string {
  const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  if (rel?.trim()) return rel.split("/").pop()!;
  return file.name;
}

function baseName(file: File): string {
  const name = getFileName(file);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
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
        Number.isFinite(p.longitude) &&
        Number.isFinite(p.gpsMs)
    )
    .sort((a, b) => a.seconds - b.seconds);
}

function mergeTrackPoints(a: TrackPoint[], b: TrackPoint[]): TrackPoint[] {
  if (!a.length) return b;
  if (!b.length) return a;
  const longer = a.length >= b.length ? a : b;
  const shorter = a.length >= b.length ? b : a;
  const minSec = longer[0].seconds;
  const maxSec = longer[longer.length - 1].seconds;
  const extra = shorter.filter((p) => p.seconds < minSec || p.seconds > maxSec);
  return [...longer, ...extra].sort((x, y) => x.seconds - y.seconds);
}

// ─────────────────────────────────────────────
// 地図コントローラー
// ─────────────────────────────────────────────
function MapController({
  points, currentPoint, focusKey,
}: {
  points: TrackPoint[];
  currentPoint: TrackPoint | null;
  focusKey: string;
}) {
  const map = useMap();
  const initializedRef = useRef(false);
  const prevFocusKey = useRef("");

  useEffect(() => {
    if (!points.length || initializedRef.current) return;
    const bounds = L.latLngBounds(
      points.map((p) => [p.latitude, p.longitude] as [number, number])
    );
    map.fitBounds(bounds.pad(0.08));
    initializedRef.current = true;
  }, [map, points]);

  useEffect(() => {
    if (prevFocusKey.current === focusKey) return;
    prevFocusKey.current = focusKey;
    const t = window.setTimeout(() => {
      map.invalidateSize({ animate: false });
      if (currentPoint) {
        map.setView(
          [currentPoint.latitude, currentPoint.longitude],
          map.getZoom(),
          { animate: false }
        );
      }
    }, 280);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);

  return null;
}

// ─────────────────────────────────────────────
// ファイル検出
// ─────────────────────────────────────────────
type DetectResult = {
  slots: Array<{ videoFile: File; csvFile: File }>;
  errors: string[];
};

function detectFiles(files: File[]): DetectResult {
  const videos = files.filter((f) => {
    const lower = getFileName(f).toLowerCase();
    return VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
  });

  const errors: string[] = [];
  if (!videos.length) return { slots: [], errors: ["動画ファイルが見つかりません"] };
  if (videos.length > 2) {
    errors.push(
      `動画が3本以上あります。最初の2本を使用します（${videos.slice(0, 2).map(getFileName).join(", ")}）`
    );
  }

  const targetVideos = videos.slice(0, 2);
  const slots: Array<{ videoFile: File; csvFile: File }> = [];

  for (const v of targetVideos) {
    const base = baseName(v);
    const csvName = `${base}_gps_track.csv`;
    const csv = files.find(
      (f) => getFileName(f).toLowerCase() === csvName.toLowerCase()
    );
    if (!csv) {
      errors.push(`${csvName} が見つかりません`);
    } else {
      slots.push({ videoFile: v, csvFile: csv });
    }
  }

  return { slots, errors };
}

// ─────────────────────────────────────────────
// App
// ─────────────────────────────────────────────
export default function App() {
  const video1Ref = useRef<HTMLVideoElement | null>(null);
  const video2Ref = useRef<HTMLVideoElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const prevUrls = useRef<{ v1: string; v2: string }>({ v1: "", v2: "" });
  const lastSync2Ms = useRef<number>(0);

  const [slots, setSlots] = useState<VideoSlot[]>([]);
  const [mergedTrack, setMergedTrack] = useState<TrackPoint[]>([]);
  const [error, setError] = useState<string>("");
  const [status, setStatus] = useState<string>("フォルダを選択してください");
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("pc");
  const [focusPanel, setFocusPanel] = useState<"map" | "video">("video");
  const [mainVideo, setMainVideo] = useState<MainVideo>(1);
  const [videoLayout, setVideoLayout] = useState<VideoLayout>("pinp");

  // video1/2 の src（直接 state で管理し、slot が変わったときだけ更新）
  const [videoSrc1, setVideoSrc1] = useState<string>("");
  const [videoSrc2, setVideoSrc2] = useState<string>("");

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

  // ─── 計算値 ─────────────────────────────
  const isMobile = displayMode === "mobile";
  const hasTwo = slots.length >= 2;
  const videoPanelIsBig = focusPanel === "video";

  const summary = useMemo(() => {
    if (!mergedTrack.length) return { totalDistanceKm: 0, captureDateTime: "-" };
    let total = 0;
    for (let i = 1; i < mergedTrack.length; i++) {
      total += haversineMeters(
        mergedTrack[i - 1].latitude, mergedTrack[i - 1].longitude,
        mergedTrack[i].latitude, mergedTrack[i].longitude
      );
    }
    return {
      totalDistanceKm: total / 1000,
      captureDateTime: trimTimestampToSeconds(mergedTrack[0].timestamp_jst || "-"),
    };
  }, [mergedTrack]);

  const polylinePositions = useMemo(
    () => mergedTrack.map((p) => [p.latitude, p.longitude] as [number, number]),
    [mergedTrack]
  );

  const currentPoint = useMemo(() => {
    // slot id=1 のoffsetは常に0なので currentTime = 動画1内の再生秒数。
    // findPointByVideoTime は video_time(seconds) で検索する。
    return findPointByVideoTime(mergedTrack, currentTime);
  }, [mergedTrack, currentTime]);

  const focusKey = `${displayMode}-${focusPanel}-${videoLayout}`;

  /**
   * 動画2がまだ録画開始前の時間帯かどうか。
   * true のとき動画2エリアは黒画面表示（video は display:none）。
   */
  const video2Pending = useMemo(() => {
    if (!hasTwo) return false;
    const slot2 = slots.find((s) => s.id === 2);
    if (!slot2) return false;
    return currentTime < slot2.timelineOffsetSec;
  }, [hasTwo, slots, currentTime]);

  // 共通タイムラインの総時間 = max(offset + duration) の最大値
  const totalDuration = useMemo(() => {
    if (!slots.length) return 0;
    return Math.max(...slots.map((s) => s.timelineOffsetSec + (s.duration || 0)));
  }, [slots]);

  // ─── ファイル読み込み ─────────────────────
  function handleFolderChange(files: FileList | null) {
    setError("");
    if (!files || !files.length) return;

    const all = Array.from(files);
    const { slots: detected, errors } = detectFiles(all);

    if (errors.length) setError(errors.join(" / "));
    if (!detected.length) return;

    setStatus("読み込み中...");
    setSlots([]);
    setMergedTrack([]);
    setCurrentTime(0);
    setIsPlaying(false);

    // 前の objectURL を解放
    if (prevUrls.current.v1) URL.revokeObjectURL(prevUrls.current.v1);
    if (prevUrls.current.v2) URL.revokeObjectURL(prevUrls.current.v2);
    prevUrls.current = { v1: "", v2: "" };
    setVideoSrc1("");
    setVideoSrc2("");

    const pending: Array<{ id: 1 | 2; videoFile: File; points: TrackPoint[] }> = [];
    let completed = 0;

    detected.forEach(({ videoFile, csvFile }, i) => {
      const id = (i + 1) as 1 | 2;
      Papa.parse<Record<string, string>>(csvFile, {
        header: true,
        skipEmptyLines: true,
        complete: (result) => {
          try {
            const fields = result.meta.fields ?? [];
            const missing = REQUIRED_COLUMNS.filter((c) => !fields.includes(c));
            if (missing.length) {
              throw new Error(`[動画${id}のCSV] 必要な列が不足: ${missing.join(", ")}`);
            }
            const rows = parseRows(result.data);
            if (!rows.length) {
              throw new Error(`[動画${id}のCSV] 有効な位置データがありません`);
            }
            pending.push({ id, videoFile, points: rows });
          } catch (e) {
            setError((prev) => {
              const msg = e instanceof Error ? e.message : "CSV読み込み失敗";
              return prev ? `${prev} / ${msg}` : msg;
            });
          }
          completed++;
          if (completed === detected.length) finalize(pending);
        },
        error: (e) => {
          setError((prev) => {
            const msg = `CSV解析失敗: ${e.message}`;
            return prev ? `${prev} / ${msg}` : msg;
          });
          completed++;
          if (completed === detected.length) finalize(pending);
        },
      });
    });
  }

  function finalize(
    parsed: Array<{ id: 1 | 2; videoFile: File; points: TrackPoint[] }>
  ) {
    if (!parsed.length) return;

    // GPS開始時刻が早い方を必ず slot id=1（動画1=video1Ref）に割り当てる。
    // これにより動画1のoffsetは常に0になり、
    // handleTimeUpdate1 の「currentTime = video1.currentTime + offset1」が
    // 常に「currentTime = video1.currentTime」になってスライダーが0から動ける。
    parsed.sort((a, b) => a.points[0].gpsMs - b.points[0].gpsMs);

    // 最も早い録画開始GPS時刻 = parsed[0].points[0].gpsMs（ソート済みなので先頭）
    const earliestGpsMs = parsed[0].points[0].gpsMs;

    const newSlots: VideoSlot[] = parsed.map(({ videoFile, points }, index) => {
      // ソート順で id を振り直す（早い方=1、遅い方=2）
      const id = (index + 1) as 1 | 2;
      const url = URL.createObjectURL(videoFile);
      if (id === 1) { prevUrls.current.v1 = url; setVideoSrc1(url); }
      if (id === 2) { prevUrls.current.v2 = url; setVideoSrc2(url); }
      return {
        id,
        videoUrl: url,
        trackPoints: points,
        startGpsMs: points[0].gpsMs,
        // 共通タイムライン上でこの動画が始まるまでの待機秒数
        // 早い方は必ず 0 になる
        timelineOffsetSec: (points[0].gpsMs - earliestGpsMs) / 1000,
        duration: 0,
      };
    });

    setSlots(newSlots);

    const allPoints =
      newSlots.length >= 2
        ? mergeTrackPoints(newSlots[0].trackPoints, newSlots[1].trackPoints)
        : newSlots[0].trackPoints;

    setMergedTrack(allPoints);

    setMainVideo(1);
  }

  // ─── 動画操作 ───────────────────────────
  const handleLoadedMetadata = useCallback(
    (id: 1 | 2) => (e: React.SyntheticEvent<HTMLVideoElement>) => {
      const dur = e.currentTarget.duration;
      setSlots((prev) => prev.map((s) => (s.id === id ? { ...s, duration: dur } : s)));
    },
    []
  );

  /**
   * 再生/一時停止。
   * 動画1を先に再生し、onPlay イベント内で動画2を遅延起動する。
   * togglePlayback 自体は動画1の制御のみ担当し、動画2は handlePlay1 に委任。
   */
  async function togglePlayback() {
    const ref1 = video1Ref.current;
    const ref2 = video2Ref.current;

    // 再生中かどうかは動画1で判断（動画1が必ず存在する前提）
    const playing = ref1 ? !ref1.paused : false;

    if (!playing) {
      // ─ 再生開始 ─
      // 動画1を再生（常に存在）
      if (ref1) {
        try { await ref1.play(); } catch {
          setError("再生できませんでした。");
          return;
        }
      }
      // 動画2：オフセット分が経過していれば再生、まだなら待機（syncVideo2が自動起動する）
      if (ref2 && slots.length >= 2) {
        const slot1 = slots.find((s) => s.id === 1) ?? slots[0];
        const slot2 = slots.find((s) => s.id === 2);
        if (slot2) {
          const timelineSec = (ref1?.currentTime ?? 0) + slot1.timelineOffsetSec;
          const videoSec2 = timelineSec - slot2.timelineOffsetSec;
          if (videoSec2 >= 0) {
            setTimeout(() => { ref2.play().catch(() => {}); }, 200);
          }
          // videoSec2 < 0 の場合は syncVideo2 が監視して自動起動する
        }
      }
      setIsPlaying(true);
    } else {
      // ─ 一時停止 ─
      ref1?.pause();
      ref2?.pause();
      setIsPlaying(false);
    }
  }

  function seekAll(sec: number) {
    const clamped = Math.max(0, sec);
    setCurrentTime(clamped);

    for (const slot of slots) {
      const ref = slot.id === 1 ? video1Ref.current : video2Ref.current;
      if (!ref) continue;
      // 共通タイムライン上の sec を動画内の再生位置に変換
      const videoSec = clamped - slot.timelineOffsetSec;
      if (videoSec < 0) {
        // この動画の録画開始前：先頭で待機
        ref.currentTime = 0;
      } else {
        ref.currentTime = Math.min(videoSec, slot.duration || videoSec);
      }
    }
  }

  function handleReset() {
    // 動画を停止・先頭に戻す
    video1Ref.current?.pause();
    video2Ref.current?.pause();
    if (video1Ref.current) video1Ref.current.currentTime = 0;
    if (video2Ref.current) video2Ref.current.currentTime = 0;
    // ビュー設定をリセット（読み込みデータは保持）
    setCurrentTime(0);
    setIsPlaying(false);
    setFocusPanel("video");
    setMainVideo(1);
    setVideoLayout("pinp");
    setDisplayMode(window.innerWidth <= 1100 ? "mobile" : "pc");
    setError("");
    // データが残っていればステータスは変えない
    if (!videoSrc1) setStatus("フォルダを選択してください");
  }

  const handleTimeUpdate1 = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      // slot id=1 は GPS開始が最も早い動画なので timelineOffsetSec=0 が保証されている。
      // よって 動画1の currentTime = 共通タイムライン値 をそのまま使う。
      setCurrentTime(e.currentTarget.currentTime);
    },
    []
  );

  const syncVideo2 = useCallback(() => {
    const now = performance.now();
    if (now - lastSync2Ms.current < SYNC2_INTERVAL_MS) return;
    lastSync2Ms.current = now;

    const slot1 = slots.find((s) => s.id === 1);
    const slot2 = slots.find((s) => s.id === 2);
    const ref1 = video1Ref.current;
    const ref2 = video2Ref.current;
    if (!slot1 || !slot2 || !ref1 || !ref2) return;

    // 動画1の現在位置 → 共通タイムライン → 動画2の再生位置
    const timelineSec = ref1.currentTime + slot1.timelineOffsetSec;
    const targetSec2 = timelineSec - slot2.timelineOffsetSec;

    if (targetSec2 < 0) {
      // 動画2の録画開始前：先頭で待機（黒画面）
      if (ref2.currentTime !== 0) ref2.currentTime = 0;
      return;
    }

    // 動画2のオフセットに到達した瞬間、動画1が再生中なら自動再生開始
    if (ref2.paused && !ref1.paused) {
      ref2.currentTime = Math.max(0, targetSec2);
      ref2.play().catch(() => {});
      return;
    }

    // 通常の同期補正（ずれが閾値超えのときのみ）
    if (!ref2.paused && Math.abs(ref2.currentTime - targetSec2) > SYNC2_THRESHOLD_SEC) {
      ref2.currentTime = Math.max(0, targetSec2);
    }
  }, [slots]);

  /**
   * 動画1の onPlay:
   * 動画2を 200ms 遅延で再生する。
   * togglePlayback からの直接 play() は呼ばない（二重起動防止）。
   */
  const handlePlay1 = useCallback(() => {
    setIsPlaying(true);
  }, []);

  const handlePause1 = useCallback(() => {
    setIsPlaying(false);
    video2Ref.current?.pause();
  }, []);

  const handleEnded1 = useCallback(() => {
    setIsPlaying(false);
    video2Ref.current?.pause();
  }, []);

  const handleSliderChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => { seekAll(Number(e.target.value)); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [slots]
  );

  // ─── レイアウト ─────────────────────────
  const headerHeight = isMobile ? 72 : 64;
  const sliderHeight = 44;
  const errorHeight = error ? 39 : 0;
  const contentHeight = `calc(100% - ${headerHeight + sliderHeight + errorHeight}px)`;

  const layoutStyle = useMemo<React.CSSProperties>(() => {
    const videoFocusCols = isMobile ? "26% 74%" : "20% 80%";
    const mapFocusCols = isMobile ? "74% 26%" : "80% 20%";
    return {
      display: "grid",
      gridTemplateColumns: focusPanel === "video" ? videoFocusCols : mapFocusCols,
      width: "100%",
      height: "100%",
      transition: "grid-template-columns 0.24s ease",
    };
  }, [isMobile, focusPanel]);

  // ─────────────────────────────────────────────
  // video要素はここで1回だけ定義し、JSXツリーに常駐させる。
  // レイアウト変更時も再マウントされないよう CSS で表示制御する。
  // ─────────────────────────────────────────────

  /**
   * video1/2 の表示スタイルを計算する。
   *
   * PinP モード:
   *   - mainVideo=1 → video1 が全面メイン、video2 が右下サブ（小）
   *   - mainVideo=2 → video2 が全面メイン、video1 が右下サブ（小）
   *
   * side モード:
   *   - video1 が上半分、video2 が下半分（固定）
   *
   * 地図大モード（videoPanelIsBig=false）:
   *   - 全動画を非表示（デコード負荷軽減）
   */
  const videoStyles = useMemo(() => {
    if (!videoPanelIsBig) {
      // 地図大：mainVideo（CAM1優先）のみ小さく表示、もう一方は非表示
      // video要素は常駐させたまま display:none で制御
      const singleVid: React.CSSProperties = {
        width: "100%", height: "100%",
        objectFit: "contain", display: "block", background: "#000",
      };
      // 地図大モード: mainVideo の動画のみ全面表示。もう一方は非表示。
      // ただし枠（wrapper）自体は消さない（将来の拡張のため）
      if (mainVideo === 1 || !hasTwo) {
        return {
          v1: singleVid,
          v2: { display: "none" } as React.CSSProperties,
          v1Wrapper: { position: "absolute", inset: 0 } as React.CSSProperties,
          v2Wrapper: { display: "none" } as React.CSSProperties,
        };
      } else {
        return {
          v1: { display: "none" } as React.CSSProperties,
          v2: singleVid,
          v1Wrapper: { display: "none" } as React.CSSProperties,
          v2Wrapper: { position: "absolute", inset: 0 } as React.CSSProperties,
        };
      }
    }

    if (!hasTwo) {
      // 1動画のみ: video1 が全面
      return {
        v1: { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", display: "block", background: "#000" } as React.CSSProperties,
        v2: { display: "none" } as React.CSSProperties,
        v1Wrapper: { position: "absolute", inset: 0 } as React.CSSProperties,
        v2Wrapper: { display: "none" } as React.CSSProperties,
      };
    }

    if (videoLayout === "side") {
      // 上下分割
      const sideVid: React.CSSProperties = { width: "100%", height: "100%", objectFit: "contain", display: "block", background: "#000" };
      return {
        v1: sideVid,
        v2: video2Pending ? { display: "none" } as React.CSSProperties : sideVid,
        v1Wrapper: { position: "absolute", top: 0, left: 0, right: 0, bottom: "50%", overflow: "hidden", borderBottom: "1px solid rgba(255,255,255,0.10)" } as React.CSSProperties,
        // オフセット前でも wrapper は表示して黒画面を見せる（background:#000）
        v2Wrapper: { position: "absolute", top: "50%", left: 0, right: 0, bottom: 0, overflow: "hidden", background: "#000" } as React.CSSProperties,
      };
    }

    // PinP
    const isV1Main = mainVideo === 1;
    const mainStyle: React.CSSProperties = {
      position: "absolute", inset: 0,
      width: "100%", height: "100%",
      objectFit: "contain", display: "block", background: "#000",
    };
    const subWrapStyle: React.CSSProperties = {
      position: "absolute",
      right: 12, bottom: 48,
      width: "32%", aspectRatio: "16/9",
      border: "2px solid rgba(255,255,255,0.30)",
      borderRadius: 8, overflow: "hidden",
      zIndex: 800, background: "#000",
      boxShadow: "0 4px 16px rgba(0,0,0,0.5)",
      cursor: "pointer",
    };
    const subStyle: React.CSSProperties = {
      width: "100%", height: "100%",
      objectFit: "contain", display: "block", background: "#000",
    };

    if (isV1Main) {
      return {
        v1: mainStyle,
        // video2Pending のとき video 要素だけ非表示。wrapper(黒背景)は常に表示。
        v2: video2Pending ? { display: "none" } as React.CSSProperties : subStyle,
        v1Wrapper: { position: "absolute", inset: 0 } as React.CSSProperties,
        v2Wrapper: subWrapStyle,  // 常に表示（黒背景が見える）
      };
    } else {
      return {
        v1: video2Pending ? { display: "none" } as React.CSSProperties : subStyle,
        v2: mainStyle,
        v1Wrapper: subWrapStyle,  // 常に表示
        v2Wrapper: { position: "absolute", inset: 0 } as React.CSSProperties,
      };
    }
  }, [videoPanelIsBig, hasTwo, videoLayout, mainVideo, video2Pending]);

  // ─── JSX ───────────────────────────────
  return (
    <div style={rootStyle}>
      <div style={{ width: "100%", height: "100%", padding: isMobile ? 8 : 10, boxSizing: "border-box" }}>
        <div style={cardStyle}>

          {/* ── ヘッダー ─────────────────── */}
          <div style={{
            height: headerHeight,
            display: "grid",
            gridTemplateColumns: "auto 1fr auto",
            alignItems: "center",
            gap: 10,
            padding: isMobile ? "8px 10px" : "8px 12px",
            borderBottom: "1px solid rgba(255,255,255,0.08)",
            background: "linear-gradient(180deg,rgba(17,24,39,0.96),rgba(15,23,42,0.92))",
            flexShrink: 0,
          }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 11, color: "#94a3b8", fontWeight: 700, letterSpacing: 0.9 }}>RIDE SYNC VIEWER</div>
              <div style={{ fontSize: isMobile ? 16 : 18, fontWeight: 800, marginTop: 2 }}>走行ビューア</div>
            </div>

            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "repeat(4,minmax(0,1fr))" : "repeat(8,auto)",
              gap: 8,
              alignItems: "center",
              justifyContent: isMobile ? "stretch" : "center",
            }}>
              <div style={headerChipStyle}>
                <span style={headerChipLabelStyle}>撮影日時</span>
                <span style={headerChipValueStyle}>{summary.captureDateTime}</span>
              </div>
              <div style={headerChipStyle}>
                <span style={headerChipLabelStyle}>総距離</span>
                <span style={headerChipValueStyle}>{summary.totalDistanceKm.toFixed(2)} km</span>
              </div>
              <button onClick={() => setFocusPanel("map")} style={focusPanel === "map" ? activeHeaderButtonStyle : headerButtonStyle}>地図大</button>
              <button onClick={() => setFocusPanel("video")} style={focusPanel === "video" ? activeHeaderButtonStyle : headerButtonStyle}>動画大</button>
              {hasTwo && (
                <>
                  <button onClick={() => setVideoLayout("pinp")} style={videoLayout === "pinp" ? activeHeaderButtonStyle : headerButtonStyle}>PinP</button>
                  <button onClick={() => setVideoLayout("side")} style={videoLayout === "side" ? activeHeaderButtonStyle : headerButtonStyle}>並べる</button>
                </>
              )}
              <button onClick={() => setDisplayMode("mobile")} style={isMobile ? activeHeaderButtonStyle : headerButtonStyle}>スマホ/タブレット</button>
              <button onClick={() => setDisplayMode("pc")} style={!isMobile ? activeHeaderButtonStyle : headerButtonStyle}>PC</button>
            </div>

            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center" }}>
              <label style={primaryButtonStyle}>
                フォルダを選択
                <input ref={folderInputRef} type="file" style={{ display: "none" }} onChange={(e) => handleFolderChange(e.target.files)} />
              </label>
              <button onClick={handleReset} style={headerButtonStyle}>リセット</button>
            </div>
          </div>

          {/* エラー */}
          {error && (
            <div style={{
              padding: "8px 12px",
              borderBottom: "1px solid rgba(255,255,255,0.08)",
              background: "rgba(127,29,29,0.18)",
              color: "#fecaca",
              fontSize: 13,
              flexShrink: 0,
            }}>
              {error}
            </div>
          )}

          {/* ── 2ペインエリア ───────────── */}
          <div style={{ width: "100%", height: contentHeight }}>
            <div style={layoutStyle}>

              {/* 地図パネル */}
              <div style={{
                width: "100%", height: "100%",
                background: "#111827", overflow: "hidden",
                position: "relative",
                borderRight: "1px solid rgba(255,255,255,0.08)",
              }}>
                <div style={panelTagStyle}>MAP</div>
                {mergedTrack.length > 0 ? (
                  <MapContainer
                    center={[mergedTrack[0].latitude, mergedTrack[0].longitude]}
                    zoom={16}
                    style={{ height: "100%", width: "100%" }}
                  >
                    <TileLayer
                      attribution="&copy; OpenStreetMap contributors"
                      url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                    />
                    <MapController points={mergedTrack} currentPoint={currentPoint} focusKey={focusKey} />
                    <Polyline
                      positions={polylinePositions}
                      pathOptions={{ color: TRACK_COLOR, weight: 5, opacity: 0.95 }}
                      eventHandlers={{
                        click: (e) => {
                          const slot1 = slots.find((s) => s.id === 1) ?? slots[0];
                          if (!slot1) return;
                          let minD = Infinity, target = mergedTrack[0];
                          for (const p of mergedTrack) {
                            const d = haversineMeters(e.latlng.lat, e.latlng.lng, p.latitude, p.longitude);
                            if (d < minD) { minD = d; target = p; }
                          }
                          // seconds ベースでシーク
                          seekAll(target.seconds);
                        },
                      }}
                    />
                    {currentPoint && (
                      <Marker position={[currentPoint.latitude, currentPoint.longitude]} icon={currentIcon} />
                    )}
                  </MapContainer>
                ) : (
                  <div style={emptyPanelStyle}>フォルダを選択するとここに軌跡が表示されます</div>
                )}
              </div>

              {/* 動画パネル */}
              <div
                onClick={() => setFocusPanel("video")}
                style={{
                  width: "100%", height: "100%",
                  background: "#000", overflow: "hidden",
                  position: "relative",
                  cursor: focusPanel === "video" ? "default" : "pointer",
                }}
              >
                <div style={panelTagStyle}>VIDEO</div>

                {/* 再生ボタン */}
                <button
                  onClick={(e) => { e.stopPropagation(); void togglePlayback(); }}
                  style={playPauseButtonStyle}
                  title={isPlaying ? "一時停止" : "再生"}
                >
                  {isPlaying ? "❚❚" : "▶"}
                </button>

                {/* ─ video1（常駐・位置はCSSで制御） ─ */}
                <div
                  style={videoStyles.v1Wrapper}
                  onClick={(e) => {
                    e.stopPropagation();
                    // PinP でサブ表示中のときクリックでメインに切替
                    if (hasTwo && videoLayout === "pinp" && mainVideo !== 1) {
                      setMainVideo(1);
                    }
                  }}
                >
                  <video
                    ref={video1Ref}
                    src={videoSrc1}
                    playsInline
                    controls={false}
                    preload="metadata"
                    style={videoStyles.v1}
                    onPlay={handlePlay1}
                    onPause={handlePause1}
                    onEnded={handleEnded1}
                    onTimeUpdate={(e) => { handleTimeUpdate1(e); syncVideo2(); }}
                    onSeeked={handleTimeUpdate1}
                    onLoadedMetadata={handleLoadedMetadata(1)}
                  />
                  {/* side モード: CAM1 ラベル */}
                  {hasTwo && videoLayout === "side" && videoPanelIsBig && (
                    <div style={camLabelStyle}>
                      CAM 1&nbsp;<span style={{ color: "#94a3b8", fontWeight: 400 }}>{currentPoint?.video_time ?? "--:--:--"}</span>
                    </div>
                  )}
                  {/* PinP サブ表示中: 切替ラベル */}
                  {hasTwo && videoLayout === "pinp" && mainVideo !== 1 && videoPanelIsBig && (
                    <div style={pinpSubLabelStyle}>CAM 1 — タップで切替</div>
                  )}
                </div>

                {/* ─ video2（常駐・位置はCSSで制御） ─ */}
                {hasTwo && (
                  <div
                    style={videoStyles.v2Wrapper}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (videoLayout === "pinp" && mainVideo !== 2) {
                        setMainVideo(2);
                      }
                    }}
                  >
                    <video
                      ref={video2Ref}
                      src={videoSrc2}
                      playsInline
                      controls={false}
                      preload="metadata"
                      style={videoStyles.v2}
                      onTimeUpdate={syncVideo2}
                      onLoadedMetadata={handleLoadedMetadata(2)}
                    />
                    {/* side モード: CAM2 ラベル */}
                    {videoLayout === "side" && videoPanelIsBig && (
                      <div style={camLabelStyle}>CAM 2</div>
                    )}
                    {/* PinP サブ表示中: 切替ラベル */}
                    {videoLayout === "pinp" && mainVideo !== 2 && videoPanelIsBig && (
                      <div style={pinpSubLabelStyle}>CAM 2 — タップで切替</div>
                    )}
                  </div>
                )}

                {/* 動画未ロード時のメッセージ */}
                {!videoSrc1 && (
                  <div style={emptyPanelStyle}>フォルダを選択すると動画を表示します</div>
                )}

                {/* CAMラベル（PinP メイン / 1動画） */}
                {videoSrc1 && videoPanelIsBig && videoLayout === "pinp" && (
                  <div style={{
                    position: "absolute", left: 12, bottom: 12, zIndex: 700,
                    background: "rgba(15,23,42,0.72)", color: "#e2e8f0",
                    fontSize: 11, fontWeight: 800, padding: "4px 10px",
                    borderRadius: 8, pointerEvents: "none",
                  }}>
                    CAM {mainVideo}&nbsp;
                    <span style={{ color: "#94a3b8", fontWeight: 400 }}>
                      {currentPoint?.video_time ?? "--:--:--"}
                    </span>
                  </div>
                )}

                {/* ステータス */}
                <div style={{
                  position: "absolute", left: 50, top: 14, zIndex: 700,
                  background: "rgba(15,23,42,0.72)", color: "#94a3b8",
                  fontSize: 11, fontWeight: 700, padding: "6px 10px",
                  borderRadius: 8, pointerEvents: "none",
                }}>
                  {status}
                </div>
              </div>
            </div>
          </div>

          {/* ── 共通スライダー ───────────── */}
          <div
            style={{
              height: sliderHeight,
              display: "flex", alignItems: "center", gap: 10,
              padding: "0 14px",
              borderTop: "1px solid rgba(255,255,255,0.08)",
              background: "rgba(15,23,42,0.92)",
              flexShrink: 0,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <span style={sliderTimeLabelStyle}>{formatTime(currentTime)}</span>
            <input
              type="range"
              min={0}
              max={totalDuration || 1}
              step={0.1}
              value={currentTime}
              onChange={handleSliderChange}
              style={sliderStyle}
            />
            <span style={sliderTimeLabelStyle}>{formatTime(totalDuration)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────
// スタイル定数
// ─────────────────────────────────────────────
const rootStyle: React.CSSProperties = {
  width: "100vw", height: "100dvh",
  background: "#0b1220", color: "#e5e7eb",
  overflow: "hidden",
  fontFamily: "Inter, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
};
const cardStyle: React.CSSProperties = {
  width: "100%", height: "100%",
  background: "#0f172a",
  border: "1px solid rgba(255,255,255,0.08)",
  borderRadius: 18, overflow: "hidden",
  boxShadow: "0 16px 40px rgba(0,0,0,0.24)",
  display: "flex", flexDirection: "column",
};
const headerChipStyle: React.CSSProperties = {
  display: "inline-flex", alignItems: "center", gap: 8,
  padding: "8px 10px", borderRadius: 12,
  background: "rgba(255,255,255,0.05)",
  border: "1px solid rgba(255,255,255,0.06)",
  minWidth: 0, whiteSpace: "nowrap",
};
const headerChipLabelStyle: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: "#94a3b8" };
const headerChipValueStyle: React.CSSProperties = { fontSize: 13, fontWeight: 800, color: "#f8fafc" };
const headerButtonStyle: React.CSSProperties = {
  background: "rgba(255,255,255,0.04)", color: "#e2e8f0",
  border: "1px solid rgba(255,255,255,0.10)",
  borderRadius: 12, padding: "10px 12px",
  fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap",
};
const activeHeaderButtonStyle: React.CSSProperties = {
  background: "rgba(59,130,246,0.16)", color: "#bfdbfe",
  border: "1px solid rgba(59,130,246,0.36)",
  borderRadius: 12, padding: "10px 12px",
  fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap",
};
const primaryButtonStyle: React.CSSProperties = {
  background: "#2563eb", color: "#ffffff",
  borderRadius: 12, padding: "10px 14px",
  fontSize: 12, fontWeight: 800, cursor: "pointer",
  display: "inline-flex", alignItems: "center",
  whiteSpace: "nowrap", border: "none",
};
const panelTagStyle: React.CSSProperties = {
  position: "absolute", left: 12, top: 12, zIndex: 600,
  background: "rgba(15,23,42,0.78)", color: "#e2e8f0",
  fontSize: 12, fontWeight: 800, letterSpacing: 0.8,
  padding: "8px 10px", borderRadius: 10,
  border: "1px solid rgba(255,255,255,0.10)",
  pointerEvents: "none",
};
const playPauseButtonStyle: React.CSSProperties = {
  position: "absolute", right: 14, top: 14, zIndex: 700,
  width: 52, height: 52, borderRadius: 9999,
  border: "2px solid rgba(255,255,255,0.30)",
  background: "rgba(37,99,235,0.82)", color: "#ffffff",
  fontSize: 20, fontWeight: 800, cursor: "pointer",
  display: "flex", alignItems: "center", justifyContent: "center",
  boxShadow: "0 4px 16px rgba(37,99,235,0.50)",
  backdropFilter: "blur(4px)",
};
const emptyPanelStyle: React.CSSProperties = {
  width: "100%", height: "100%",
  display: "flex", alignItems: "center", justifyContent: "center",
  color: "#94a3b8", fontSize: 15, textAlign: "center", padding: 24,
};
const camLabelStyle: React.CSSProperties = {
  position: "absolute", left: 8, bottom: 8, zIndex: 10,
  background: "rgba(15,23,42,0.78)", color: "#e2e8f0",
  fontSize: 11, fontWeight: 800, padding: "3px 8px",
  borderRadius: 6, pointerEvents: "none",
};
const pinpSubLabelStyle: React.CSSProperties = {
  position: "absolute", left: 6, top: 6, zIndex: 10,
  background: "rgba(15,23,42,0.82)", color: "#e2e8f0",
  fontSize: 10, fontWeight: 800, padding: "3px 7px",
  borderRadius: 6, pointerEvents: "none",
};
const sliderTimeLabelStyle: React.CSSProperties = {
  fontSize: 12, color: "#94a3b8", fontWeight: 700,
  whiteSpace: "nowrap", minWidth: 60, textAlign: "center",
};
const sliderStyle: React.CSSProperties = {
  flex: 1, height: 4, accentColor: "#2563eb", cursor: "pointer",
};
