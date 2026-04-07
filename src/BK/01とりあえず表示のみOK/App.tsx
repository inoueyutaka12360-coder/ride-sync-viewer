import React, { useEffect, useMemo, useRef, useState } from "react";
import Papa from "papaparse";
import {
  MapContainer,
  Marker,
  Polyline,
  TileLayer,
  Tooltip,
  useMap,
  CircleMarker,
} from "react-leaflet";
import L from "leaflet";

type TrackPoint = {
  timestamp_jst: string;
  video_time: string;
  latitude: number;
  longitude: number;
  altitude_m: number | null;
  dop: number | null;
  fix: number | null;
  seconds: number;
};

const REQUIRED_COLUMNS = [
  "timestamp_jst",
  "video_time",
  "latitude",
  "longitude",
  "altitude_m",
  "dop",
  "fix",
];

const currentIcon = L.divIcon({
  className: "",
  html: `
    <div style="position:relative;width:22px;height:22px;">
      <div style="
        position:absolute;
        inset:0;
        border-radius:9999px;
        background:rgba(37,99,235,0.18);
      "></div>
      <div style="
        position:absolute;
        left:5px;
        top:5px;
        width:12px;
        height:12px;
        border-radius:9999px;
        background:#2563eb;
        border:2px solid #ffffff;
        box-shadow:0 2px 8px rgba(0,0,0,0.25);
      "></div>
    </div>
  `,
  iconSize: [22, 22],
  iconAnchor: [11, 11],
});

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

function formatSeconds(total: number): string {
  if (!Number.isFinite(total)) return "--:--:--";
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);

  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(
    s
  ).padStart(2, "0")}`;
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function FitBounds({ points }: { points: TrackPoint[] }) {
  const map = useMap();

  useEffect(() => {
    if (!points.length) return;

    const bounds = L.latLngBounds(
      points.map((p) => [p.latitude, p.longitude] as [number, number])
    );

    map.fitBounds(bounds.pad(0.08));
  }, [map, points]);

  return null;
}

export default function App() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const animationRef = useRef<number | null>(null);

  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string>("");
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [trackPoints, setTrackPoints] = useState<TrackPoint[]>([]);
  const [error, setError] = useState<string>("");
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [selectedPoint, setSelectedPoint] = useState<TrackPoint | null>(null);

  useEffect(() => {
    return () => {
      if (videoUrl) {
        URL.revokeObjectURL(videoUrl);
      }
      if (animationRef.current !== null) {
        cancelAnimationFrame(animationRef.current);
      }
    };
  }, [videoUrl]);

  const summary = useMemo(() => {
    if (trackPoints.length === 0) {
      return {
        count: 0,
        start: "-",
        end: "-",
        totalDistanceKm: 0,
      };
    }

    let totalDistanceMeters = 0;
    for (let i = 1; i < trackPoints.length; i += 1) {
      totalDistanceMeters += haversineMeters(
        trackPoints[i - 1].latitude,
        trackPoints[i - 1].longitude,
        trackPoints[i].latitude,
        trackPoints[i].longitude
      );
    }

    return {
      count: trackPoints.length,
      start: trackPoints[0].video_time,
      end: trackPoints[trackPoints.length - 1].video_time,
      totalDistanceKm: totalDistanceMeters / 1000,
    };
  }, [trackPoints]);

  const currentPoint = useMemo(() => {
    if (trackPoints.length === 0) return null;

    let closest = trackPoints[0];
    let minDiff = Math.abs(trackPoints[0].seconds - currentTime);

    for (const p of trackPoints) {
      const diff = Math.abs(p.seconds - currentTime);
      if (diff < minDiff) {
        minDiff = diff;
        closest = p;
      }
    }

    return closest;
  }, [trackPoints, currentTime]);

  const polylinePositions = useMemo(() => {
    return trackPoints.map(
      (p) => [p.latitude, p.longitude] as [number, number]
    );
  }, [trackPoints]);

  function handleVideoChange(file: File | null) {
    setError("");
    if (!file) return;

    if (videoUrl) {
      URL.revokeObjectURL(videoUrl);
    }

    const url = URL.createObjectURL(file);
    setVideoFile(file);
    setVideoUrl(url);
    setCurrentTime(0);
    setDuration(0);
  }

  function handleCsvChange(file: File | null) {
    setError("");
    if (!file) return;

    setCsvFile(file);

    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (result) => {
        try {
          const fields = result.meta.fields ?? [];
          const missing = REQUIRED_COLUMNS.filter((col) => !fields.includes(col));

          if (missing.length > 0) {
            throw new Error(`CSVに必要な列が不足しています: ${missing.join(", ")}`);
          }

          const rows = (result.data as Record<string, string>[])
            .map((row) => {
              const point: TrackPoint = {
                timestamp_jst: String(row.timestamp_jst ?? ""),
                video_time: String(row.video_time ?? ""),
                latitude: Number(row.latitude),
                longitude: Number(row.longitude),
                altitude_m: row.altitude_m === "" ? null : Number(row.altitude_m),
                dop: row.dop === "" ? null : Number(row.dop),
                fix: row.fix === "" ? null : Number(row.fix),
                seconds: parseVideoTime(String(row.video_time ?? "")),
              };
              return point;
            })
            .filter(
              (p) =>
                Number.isFinite(p.seconds) &&
                Number.isFinite(p.latitude) &&
                Number.isFinite(p.longitude)
            )
            .sort((a, b) => a.seconds - b.seconds);

          if (rows.length === 0) {
            throw new Error("有効な位置データを読み込めませんでした。");
          }

          setTrackPoints(rows);
          setSelectedPoint(rows[0]);
        } catch (e) {
          setTrackPoints([]);
          setSelectedPoint(null);
          setError(e instanceof Error ? e.message : "CSVの読み込みに失敗しました。");
        }
      },
      error: (e) => {
        setTrackPoints([]);
        setSelectedPoint(null);
        setError(`CSVの解析に失敗しました: ${e.message}`);
      },
    });
  }

  function handleReset() {
    if (videoRef.current) {
      videoRef.current.currentTime = 0;
      videoRef.current.pause();
    }
    setCurrentTime(0);
    if (trackPoints.length > 0) {
      setSelectedPoint(trackPoints[0]);
    }
  }

  function handleSeek(point: TrackPoint) {
    if (!videoRef.current) return;

    videoRef.current.currentTime = Math.max(0, point.seconds);
    setCurrentTime(point.seconds);
    setSelectedPoint(point);
  }

  function syncLoop() {
    const video = videoRef.current;
    if (!video) return;

    setCurrentTime(video.currentTime);
    animationRef.current = requestAnimationFrame(syncLoop);
  }

  function startSync() {
    if (animationRef.current !== null) {
      cancelAnimationFrame(animationRef.current);
    }
    animationRef.current = requestAnimationFrame(syncLoop);
  }

  function stopSync() {
    if (animationRef.current !== null) {
      cancelAnimationFrame(animationRef.current);
      animationRef.current = null;
    }
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#f3f5f9",
        color: "#111827",
        fontFamily:
          "Inter, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      }}
    >
      <div
        style={{
          maxWidth: 1320,
          margin: "0 auto",
          padding: 24,
        }}
      >
        <div
          style={{
            background: "#ffffff",
            borderRadius: 24,
            padding: 28,
            boxShadow: "0 14px 40px rgba(15,23,42,0.08)",
            marginBottom: 24,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: 20,
              alignItems: "flex-start",
              flexWrap: "wrap",
            }}
          >
            <div>
              <h1 style={{ margin: 0, fontSize: 34, fontWeight: 800 }}>
                Ride Sync Viewer
              </h1>
              <p
                style={{
                  marginTop: 12,
                  color: "#6b7280",
                  lineHeight: 1.8,
                  fontSize: 15,
                }}
              >
                ローカルの動画ファイルとGPS CSVを読み込み、地図上の軌跡と動画再生を同期表示します。
                軌跡上の地点をクリックすると、その時刻に動画をジャンプできます。
              </p>
            </div>

            <div
              style={{
                background: "#eef2ff",
                color: "#3730a3",
                borderRadius: 9999,
                padding: "10px 16px",
                fontSize: 13,
                fontWeight: 700,
              }}
            >
              Standalone Web App
            </div>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 18,
              marginTop: 24,
            }}
          >
            <div
              style={{
                border: "1px solid #e5e7eb",
                borderRadius: 18,
                padding: 18,
                background: "#fafafa",
              }}
            >
              <div style={{ fontWeight: 800, marginBottom: 12, fontSize: 18 }}>
                動画ファイル
              </div>
              <input
                type="file"
                accept="video/*"
                onChange={(e) => handleVideoChange(e.target.files?.[0] ?? null)}
              />
              <div style={{ marginTop: 10, fontSize: 13, color: "#6b7280" }}>
                {videoFile ? videoFile.name : "動画ファイルを選択してください"}
              </div>
            </div>

            <div
              style={{
                border: "1px solid #e5e7eb",
                borderRadius: 18,
                padding: 18,
                background: "#fafafa",
              }}
            >
              <div style={{ fontWeight: 800, marginBottom: 12, fontSize: 18 }}>
                GPS CSV
              </div>
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => handleCsvChange(e.target.files?.[0] ?? null)}
              />
              <div style={{ marginTop: 10, fontSize: 13, color: "#6b7280" }}>
                {csvFile ? csvFile.name : "CSVファイルを選択してください"}
              </div>
            </div>
          </div>

          <div
            style={{
              marginTop: 18,
              display: "flex",
              gap: 12,
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <button
              onClick={handleReset}
              style={{
                background: "#0f172a",
                color: "#ffffff",
                border: "none",
                borderRadius: 14,
                padding: "11px 18px",
                cursor: "pointer",
                fontWeight: 700,
              }}
            >
              リセット
            </button>

            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #e5e7eb",
                borderRadius: 14,
                padding: "10px 14px",
                fontSize: 13,
                color: "#475569",
              }}
            >
              データはブラウザ内でのみ処理されます
            </div>
          </div>

          {error && (
            <div
              style={{
                marginTop: 16,
                background: "#fef2f2",
                color: "#991b1b",
                border: "1px solid #fecaca",
                borderRadius: 14,
                padding: 14,
              }}
            >
              {error}
            </div>
          )}
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1.25fr 0.75fr",
            gap: 24,
            alignItems: "start",
          }}
        >
          <div style={{ display: "grid", gap: 24 }}>
            <div
              style={{
                background: "#ffffff",
                borderRadius: 24,
                overflow: "hidden",
                boxShadow: "0 14px 40px rgba(15,23,42,0.08)",
              }}
            >
              <div
                style={{
                  padding: "20px 22px",
                  borderBottom: "1px solid #f1f5f9",
                  background: "#ffffff",
                }}
              >
                <div style={{ fontSize: 24, fontWeight: 800 }}>Map</div>
                <div style={{ marginTop: 6, color: "#64748b", fontSize: 14 }}>
                  軌跡クリックで該当時刻へジャンプ
                </div>
              </div>

              <div style={{ height: 520, background: "#e5e7eb" }}>
                {trackPoints.length > 0 ? (
                  <MapContainer
                    center={[trackPoints[0].latitude, trackPoints[0].longitude]}
                    zoom={16}
                    style={{ height: "100%", width: "100%" }}
                  >
                    <TileLayer
                      attribution="&copy; OpenStreetMap contributors"
                      url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                    />
                    <FitBounds points={trackPoints} />
                    <Polyline
                      positions={polylinePositions}
                      pathOptions={{
                        color: "#2563eb",
                        weight: 5,
                        opacity: 0.9,
                      }}
                    />

                    {trackPoints.map((point, idx) => (
                      <CircleMarker
                        key={`${idx}-${point.seconds}`}
                        center={[point.latitude, point.longitude]}
                        radius={6}
                        pathOptions={{
                          color: "#2563eb",
                          weight: 1,
                          fillColor: "#2563eb",
                          fillOpacity: 0.001,
                          opacity: 0.001,
                        }}
                        eventHandlers={{
                          click: () => handleSeek(point),
                        }}
                      >
                        <Tooltip>
                          <div style={{ fontSize: 12, lineHeight: 1.6 }}>
                            <div style={{ fontWeight: 700 }}>{point.video_time}</div>
                            <div>{point.timestamp_jst}</div>
                          </div>
                        </Tooltip>
                      </CircleMarker>
                    ))}

                    {currentPoint && (
                      <Marker
                        position={[currentPoint.latitude, currentPoint.longitude]}
                        icon={currentIcon}
                      >
                        <Tooltip direction="top" offset={[0, -10]} permanent>
                          <div style={{ fontSize: 12, fontWeight: 700 }}>
                            現在位置 {currentPoint.video_time}
                          </div>
                        </Tooltip>
                      </Marker>
                    )}
                  </MapContainer>
                ) : (
                  <div
                    style={{
                      height: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "#64748b",
                      fontSize: 15,
                    }}
                  >
                    CSVを読み込むとここに軌跡が表示されます
                  </div>
                )}
              </div>
            </div>

            <div
              style={{
                background: "#ffffff",
                borderRadius: 24,
                overflow: "hidden",
                boxShadow: "0 14px 40px rgba(15,23,42,0.08)",
              }}
            >
              <div
                style={{
                  padding: "20px 22px",
                  borderBottom: "1px solid #f1f5f9",
                  background: "#ffffff",
                }}
              >
                <div style={{ fontSize: 24, fontWeight: 800 }}>Video</div>
                <div style={{ marginTop: 6, color: "#64748b", fontSize: 14 }}>
                  地図と同期して再生
                </div>
              </div>

              <div style={{ padding: 20 }}>
                <div
                  style={{
                    background: "#000000",
                    borderRadius: 18,
                    overflow: "hidden",
                  }}
                >
                  {videoUrl ? (
                    <video
                      ref={videoRef}
                      src={videoUrl}
                      controls
                      playsInline
                      style={{ width: "100%", display: "block" }}
                      onLoadedMetadata={(e) =>
                        setDuration(e.currentTarget.duration || 0)
                      }
                      onPlay={startSync}
                      onPause={stopSync}
                      onEnded={stopSync}
                      onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                      onSeeked={(e) => setCurrentTime(e.currentTarget.currentTime)}
                    />
                  ) : (
                    <div
                      style={{
                        aspectRatio: "16 / 9",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "#9ca3af",
                      }}
                    >
                      動画ファイルを選択するとここに表示されます
                    </div>
                  )}
                </div>

                <div
                  style={{
                    marginTop: 18,
                    border: "1px solid #e5e7eb",
                    borderRadius: 18,
                    padding: 18,
                    background: "#fafafa",
                  }}
                >
                  <div style={{ fontWeight: 800, marginBottom: 12, fontSize: 18 }}>
                    再生情報
                  </div>
                  <div style={{ lineHeight: 2 }}>
                    <div>現在時刻: {formatSeconds(currentTime)}</div>
                    <div>動画長: {formatSeconds(duration)}</div>
                    <div>対応 video_time: {currentPoint?.video_time ?? "-"}</div>
                    <div>対応 timestamp_jst: {currentPoint?.timestamp_jst ?? "-"}</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div style={{ display: "grid", gap: 24 }}>
            <div
              style={{
                background: "#ffffff",
                borderRadius: 24,
                padding: 22,
                boxShadow: "0 14px 40px rgba(15,23,42,0.08)",
              }}
            >
              <h2 style={{ marginTop: 0, marginBottom: 18, fontSize: 24 }}>
                CSV Summary
              </h2>

              <div style={{ display: "grid", gap: 14 }}>
                <div
                  style={{
                    border: "1px solid #e5e7eb",
                    borderRadius: 18,
                    padding: 18,
                    background: "#fafafa",
                  }}
                >
                  <div style={{ color: "#6b7280", fontSize: 13 }}>点数</div>
                  <div style={{ fontSize: 30, fontWeight: 800, marginTop: 8 }}>
                    {summary.count}
                  </div>
                </div>

                <div
                  style={{
                    border: "1px solid #e5e7eb",
                    borderRadius: 18,
                    padding: 18,
                    background: "#fafafa",
                  }}
                >
                  <div style={{ color: "#6b7280", fontSize: 13 }}>開始時刻</div>
                  <div style={{ fontWeight: 800, marginTop: 8 }}>{summary.start}</div>
                </div>

                <div
                  style={{
                    border: "1px solid #e5e7eb",
                    borderRadius: 18,
                    padding: 18,
                    background: "#fafafa",
                  }}
                >
                  <div style={{ color: "#6b7280", fontSize: 13 }}>終了時刻</div>
                  <div style={{ fontWeight: 800, marginTop: 8 }}>{summary.end}</div>
                </div>

                <div
                  style={{
                    border: "1px solid #e5e7eb",
                    borderRadius: 18,
                    padding: 18,
                    background: "#fafafa",
                  }}
                >
                  <div style={{ color: "#6b7280", fontSize: 13 }}>総距離</div>
                  <div style={{ fontWeight: 800, marginTop: 8 }}>
                    {summary.totalDistanceKm.toFixed(2)} km
                  </div>
                </div>

                <div
                  style={{
                    border: "1px solid #e5e7eb",
                    borderRadius: 18,
                    padding: 18,
                    background: "#fafafa",
                  }}
                >
                  <div style={{ color: "#6b7280", fontSize: 13 }}>現在位置</div>
                  <div
                    style={{
                      fontWeight: 800,
                      marginTop: 8,
                      fontSize: 14,
                      lineHeight: 1.8,
                    }}
                  >
                    {currentPoint
                      ? `${currentPoint.latitude.toFixed(6)}, ${currentPoint.longitude.toFixed(6)}`
                      : "-"}
                  </div>
                </div>

                <div
                  style={{
                    border: "1px solid #e5e7eb",
                    borderRadius: 18,
                    padding: 18,
                    background: "#fafafa",
                  }}
                >
                  <div style={{ color: "#6b7280", fontSize: 13 }}>選択中の点</div>
                  <div style={{ marginTop: 8, lineHeight: 1.8, fontSize: 14 }}>
                    <div>video_time: {selectedPoint?.video_time ?? "-"}</div>
                    <div>timestamp: {selectedPoint?.timestamp_jst ?? "-"}</div>
                    <div>
                      fix: {selectedPoint?.fix ?? "-"} / dop:{" "}
                      {selectedPoint?.dop ?? "-"}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div
              style={{
                background: "#ffffff",
                borderRadius: 24,
                padding: 22,
                boxShadow: "0 14px 40px rgba(15,23,42,0.08)",
              }}
            >
              <h2 style={{ marginTop: 0, marginBottom: 16, fontSize: 24 }}>
                操作ガイド
              </h2>
              <div style={{ color: "#475569", lineHeight: 1.9, fontSize: 14 }}>
                <div>1. 動画ファイルを選択します</div>
                <div>2. GPS CSV を選択します</div>
                <div>3. 動画を再生すると地図上の現在位置が移動します</div>
                <div>4. 軌跡上の地点をクリックすると、その時刻へ移動します</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}