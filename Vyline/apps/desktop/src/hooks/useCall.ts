/**
 * useCall — backend 通話セッション + WebSocket PCM ブリッジ
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { api, fetchCallWsTicket } from "@/api/client";
import { tr as uiText } from "@/i18n";
import { useStore } from "@/lib/store";
import type { ActiveCall, CallUiState } from "@/utils/callAllowlist";
import { readCallParticipants } from "@/utils/callAllowlist";

// 通話 WS はページを配信した同一オリジンへ接続する（本番は backend が
// frontend と WS を同一ポートで配信する。開発時は Vite の /line プロキシが
// backend へ中継する）。ポートを固定すると本番で接続先が存在せず、
// 音声・映像どちらの WS も確立しない。
const WS_BASE =
  typeof location !== "undefined"
    ? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`
    : "ws://localhost:3001";

const PCM_FRAME_BYTES = 1920; // 960 samples × 2 @ 48kHz mono 20ms

/**
 * PCM frames are 16-bit samples, so an odd byte length cannot be decoded:
 * `new Int16Array` throws RangeError on it. Short or truncated frames are
 * dropped instead of crashing the call WebSocket handler.
 */
export function isPlayablePcm(byteLength: number): boolean {
  return byteLength >= PCM_FRAME_BYTES / 4 && byteLength % 2 === 0;
}

function friendlyCallError(msg: string): string {
  if (msg.includes("PLANET reply timeout")) return "応答がありませんでした";
  if (msg.includes("SIP")) return `通話サーバー応答エラー: ${msg}`;
  return msg;
}

function mapState(s: string): CallUiState {
  if (
    s === "idle" ||
    s === "acquiring" ||
    s === "connecting" ||
    s === "ringing" ||
    s === "in-call" ||
    s === "ending" ||
    s === "ended" ||
    s === "failed"
  ) {
    return s;
  }
  return "failed";
}

export function useCall(accountId: string | null) {
  const [call, setCall] = useState<ActiveCall | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const playbackTimeRef = useRef(0);
  const mutedRef = useRef(false);
  const playbackBusRef = useRef<GainNode | null>(null);
  const recordingMixRef = useRef<GainNode | null>(null);
  const beforeMediaCleanupRef = useRef<(() => void) | null>(null);

  const micStartedRef = useRef(false);

  const getPlaybackBus = useCallback((ctx: AudioContext): GainNode => {
    if (!playbackBusRef.current || playbackBusRef.current.context !== ctx) {
      const bus = ctx.createGain();
      bus.connect(ctx.destination);
      playbackBusRef.current = bus;
    }
    return playbackBusRef.current;
  }, []);

  const cleanupMedia = useCallback(() => {
    beforeMediaCleanupRef.current?.();
    playbackBusRef.current = null;
    recordingMixRef.current = null;
    micStartedRef.current = false;
    micProcessorRef.current?.disconnect();
    micProcessorRef.current = null;
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    wsRef.current?.close();
    wsRef.current = null;
    void audioCtxRef.current?.close();
    audioCtxRef.current = null;
    playbackTimeRef.current = 0;
  }, []);

  const endCall = useCallback(async () => {
    const sessionId = call?.sessionId;
    cleanupMedia();
    if (sessionId) {
      try {
        await api.line.callEnd(accountId!, sessionId);
      } catch {
        /* */
      }
    }
    setCall(null);
  }, [accountId, call?.sessionId, cleanupMedia]);

  const startMicPipeline = useCallback((ws: WebSocket) => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setCall((prev) => (prev ? { ...prev, error: uiText("マイクを使用できません") } : prev));
      return;
    }
    void (async () => {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      micStreamRef.current = stream;
      const ctx = audioCtxRef.current ?? new AudioContext({ sampleRate: 48000 });
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      micProcessorRef.current = processor;
      processor.onaudioprocess = (ev) => {
        if (ws.readyState !== WebSocket.OPEN || mutedRef.current) return;
        const input = ev.inputBuffer.getChannelData(0);
        const out = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i] ?? 0));
          out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        ws.send(out.buffer);
      };
      source.connect(processor);
      processor.connect(ctx.destination);
    })().catch((error) => {
      // マイク権限の拒否を無言で飲み込まず、通話画面に理由を表示する
      const denied = error instanceof DOMException && error.name === "NotAllowedError";
      setCall((prev) =>
        prev
          ? {
              ...prev,
              error: denied
                ? uiText("マイクの使用が許可されていません")
                : uiText("マイクを開始できませんでした"),
            }
          : prev,
      );
    });
  }, []);

  const playRemotePcm = useCallback(
    (buf: ArrayBuffer) => {
      const ctx = audioCtxRef.current;
      if (!ctx) return;
      const samples = new Int16Array(buf);
      const floats = new Float32Array(samples.length);
      for (let i = 0; i < samples.length; i++) {
        floats[i] = (samples[i] ?? 0) / 0x8000;
      }
      const audioBuf = ctx.createBuffer(1, floats.length, 48000);
      audioBuf.copyToChannel(floats, 0);
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(getPlaybackBus(ctx));
      const t = Math.max(ctx.currentTime, playbackTimeRef.current);
      src.start(t);
      playbackTimeRef.current = t + audioBuf.duration;
    },
    [getPlaybackBus],
  );

  const connectWs = useCallback(
    (sessionId: string, accId: string) => {
      void (async () => {
        // サブデバイス接続では WS に認証ヘッダーを付けられないため、
        // ワンタイムチケットを取得してクエリで渡す（所有者接続では不要）。
        const ticket = await fetchCallWsTicket(accId, sessionId, "audio");
        const url = `${WS_BASE}/line/${encodeURIComponent(accId)}/call/ws?sessionId=${encodeURIComponent(sessionId)}${ticket ? `&ticket=${encodeURIComponent(ticket)}` : ""}`;
        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        wsRef.current = ws;
        ws.onmessage = (ev) => {
          if (typeof ev.data === "string") {
            try {
              const j = JSON.parse(ev.data) as {
                type?: string;
                state?: string;
                error?: string;
                transport?: string;
                participants?: unknown;
              };
              if (j.type === "state" && j.state) {
                const nextState = mapState(j.state);
                const transport =
                  j.transport === "planet" ||
                  j.transport === "andromeda" ||
                  j.transport === "unknown"
                    ? j.transport
                    : undefined;
                const participants = readCallParticipants(j.participants);
                setCall((prev) =>
                  prev
                    ? {
                        ...prev,
                        state: nextState,
                        ...(transport ? { transport } : {}),
                        ...(participants ? { participants } : {}),
                        ...(j.error ? { error: friendlyCallError(j.error) } : {}),
                      }
                    : prev,
                );
                if (nextState === "in-call" && !micStartedRef.current) {
                  micStartedRef.current = true;
                  startMicPipeline(ws);
                }
              }
            } catch {
              /* */
            }
            return;
          }
          if (ev.data instanceof ArrayBuffer && isPlayablePcm(ev.data.byteLength)) {
            playRemotePcm(ev.data);
          }
        };
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "ping" }));
          // マイク権限の要求を通話開始直後に行い、許可ダイアログを早めに出す
          if (!micStartedRef.current) {
            micStartedRef.current = true;
            startMicPipeline(ws);
          }
        };
      })();
    },
    [playRemotePcm, startMicPipeline],
  );

  const startCall = useCallback(
    async (to: string, kind: "voice" | "video", joinOnly = false) => {
      if (!accountId) return { ok: false as const, error: "not logged in" };
      setCall({
        sessionId: "",
        to,
        kind,
        state: "starting",
      });
      const callType = kind === "video" ? "VIDEO" : "AUDIO";
      const res = await api.line.callStart(accountId, to, callType, joinOnly);
      if (!res.ok || !("session" in res) || !res.session) {
        const errMsg = !res.ok && "error" in res ? res.error : "call start failed";
        setCall({
          sessionId: "",
          to,
          kind,
          state: "failed",
          error: errMsg ? friendlyCallError(errMsg) : "call start failed",
        });
        return { ok: false as const, error: errMsg };
      }
      const active: ActiveCall = {
        sessionId: res.session.sessionId,
        to,
        kind,
        state: mapState(res.session.state),
        transport: res.session.transport,
        participants: readCallParticipants(res.session.participants),
        error: res.session.error ? friendlyCallError(res.session.error) : undefined,
      };
      setCall(active);
      audioCtxRef.current = new AudioContext({ sampleRate: 48000 });
      connectWs(res.session.sessionId, accountId);
      return { ok: true as const, session: res.session };
    },
    [accountId, connectWs],
  );

  const answerCall = useCallback(
    async (callMid: string, callerMid: string, kind: "voice" | "video") => {
      if (!accountId) return { ok: false as const, error: "not logged in" };
      useStore.getState().dismissIncomingCall();
      setCall({
        sessionId: "",
        to: callerMid,
        kind,
        state: "starting",
      });
      const res = await api.line
        .callAnswer(accountId, callMid)
        .catch(() => ({ ok: false as const, error: uiText("応答に失敗しました") }));
      if (!res.ok || !("session" in res) || !res.session) {
        const errMsg = !res.ok && "error" in res ? res.error : "call answer failed";
        setCall(null);
        return { ok: false as const, error: errMsg };
      }
      const active: ActiveCall = {
        sessionId: res.session.sessionId,
        to: callerMid,
        kind,
        state: mapState(res.session.state),
        transport: res.session.transport,
        error: res.session.error ? friendlyCallError(res.session.error) : undefined,
      };
      setCall(active);
      audioCtxRef.current = new AudioContext({ sampleRate: 48000 });
      connectWs(res.session.sessionId, accountId);
      return { ok: true as const, session: res.session };
    },
    [accountId, connectWs],
  );

  const setMuted = useCallback((muted: boolean) => {
    mutedRef.current = muted;
  }, []);

  const getRecordingAudioTap = useCallback(() => {
    if (recordingMixRef.current) throw new Error(uiText("既に音声を記録中です"));
    const ctx = (audioCtxRef.current ??= new AudioContext({ sampleRate: 48000 }));
    const mix = ctx.createGain();
    mix.gain.value = 0.5; // Headroom for microphone + the remote playback mix.
    const destination = ctx.createMediaStreamDestination();
    destination.channelCount = 1;
    destination.channelCountMode = "explicit";
    mix.connect(destination);
    recordingMixRef.current = mix;
    const bus = getPlaybackBus(ctx);
    bus.connect(mix);
    const micSource = micStreamRef.current
      ? ctx.createMediaStreamSource(micStreamRef.current)
      : null;
    micSource?.connect(mix);
    return {
      stream: destination.stream,
      release() {
        // A finalized old recording must never disconnect a new call's graph.
        if (recordingMixRef.current === mix) {
          recordingMixRef.current = null;
          try {
            micSource?.disconnect(mix);
          } catch {
            /* Already disconnected on hangup. */
          }
          try {
            bus.disconnect(mix);
          } catch {
            /* Already disconnected on hangup. */
          }
        }
        try {
          mix.disconnect();
        } catch {
          /* Already disconnected on hangup. */
        }
        destination.stream.getTracks().forEach((track) => track.stop());
      },
    };
  }, [getPlaybackBus]);

  useEffect(() => () => cleanupMedia(), [cleanupMedia]);

  return {
    call,
    startCall,
    answerCall,
    endCall,
    setMuted,
    getRecordingAudioTap,
    beforeMediaCleanupRef,
    isInCall: call?.state === "in-call",
  };
}
