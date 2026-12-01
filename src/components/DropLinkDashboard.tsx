"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  Dices,
  Download,
  Hash,
  Link2,
  Lock,
  Send,
  Users,
  X,
} from "lucide-react";
import {
  SignallingClient,
  type WakeServerProgress,
} from "@/lib/signalling/client";
import { DEVELOPER_BRANDING } from "@/lib/config/branding";
import {
  loadUserPreferences,
  randomizePeerDisplayName,
  saveUserPreferences,
} from "@/lib/storage/preferences";
import { setPendingRoomFiles } from "@/lib/transfer/pending-files";
import { formatBytes } from "@/lib/utils/format";
import { DiagnosticLogger } from "@/lib/utils/logger";
import { BrandLogo } from "./BrandLogo";
import { ConnectionCheckCard } from "./ConnectionCheckCard";
import { FileDropzone } from "./FileDropzone";
import { PeerSigil } from "./PeerSigil";
import { ServerWakeScreen } from "./ServerWakeScreen";
import { ThemedSelect } from "./ThemedControls";

const ROOM_SIZE_OPTIONS = [
  { value: 2, label: "2 people", hint: "1-on-1" },
  { value: 3, label: "3 people" },
  { value: 4, label: "4 people" },
  { value: 5, label: "5 people" },
  { value: 6, label: "6 people" },
  { value: 8, label: "8 people" },
  { value: 10, label: "10 people" },
];

export function parseDropLinkInput(rawInput: string): {
  roomId: string;
  joinToken: string;
} | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  try {
    const url = new URL(trimmed);
    const match = url.pathname.match(/\/room\/([A-Za-z0-9_-]+)/);
    const roomId = match?.[1] || "";
    const hashParams = new URLSearchParams(
      url.hash.startsWith("#") ? url.hash.slice(1) : url.hash
    );
    const token = hashParams.get("t") || url.searchParams.get("t") || "";
    if (roomId && token) {
      return { roomId, joinToken: token };
    }
  } catch {
    // not a URL
  }
  return null;
}

export function DropLinkDashboard({
  initialMode = "home",
}: {
  initialMode?: "home" | "send" | "join";
}) {
  const router = useRouter();
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [peerName, setPeerName] = useState("");
  const [password, setPassword] = useState("");
  const [maxParticipants, setMaxParticipants] = useState<number>(2);
  const [creating, setCreating] = useState(false);
  const [wakeProgress, setWakeProgress] = useState<WakeServerProgress | null>(
    null
  );
  const [createError, setCreateError] = useState<string | null>(null);
  const createAbortRef = useRef<AbortController | null>(null);

  const [joinLinkInput, setJoinLinkInput] = useState("");
  const [joinRoomIdInput, setJoinRoomIdInput] = useState("");
  const [joinTokenInput, setJoinTokenInput] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);

  useEffect(() => {
    const prefs = loadUserPreferences();
    if (prefs.displayName) {
      queueMicrotask(() => setPeerName(prefs.displayName));
    }
  }, []);

  const totalBytes = selectedFiles.reduce((acc, f) => acc + f.size, 0);

  const handleFilesAdded = (files: File[]) => {
    setSelectedFiles((prev) => [...prev, ...files]);
    setCreateError(null);
  };

  const removeFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleCreateTransfer = async () => {
    if (creating) return;
    setCreating(true);
    setWakeProgress(null);
    setCreateError(null);
    const abortController = new AbortController();
    createAbortRef.current = abortController;
    const logger = new DiagnosticLogger(50);
    const signalling = new SignallingClient(logger);

    try {
      const effectiveName =
        peerName.trim() || loadUserPreferences().displayName;
      const created = await signalling.createRoom({
        peerName: effectiveName,
        password: password || undefined,
        maxParticipants,
        signal: abortController.signal,
        onWakeProgress: (p) => {
          if (p.phase === "waking" || p.phase === "ready") {
            setWakeProgress((prev) =>
              p.phase === "waking" || prev ? p : null
            );
          }
        },
      });

      try {
        sessionStorage.setItem(
          `droplink-session:${created.roomId}`,
          JSON.stringify({
            roomId: created.roomId,
            joinToken: created.joinToken,
            reconnectToken: created.reconnectToken,
            role: "host",
            peerName: effectiveName,
            password: password || undefined,
            maxParticipants: created.maxParticipants,
          })
        );
      } catch {
        // ignore storage restrictions
      }

      if (selectedFiles.length > 0) {
        setPendingRoomFiles(created.roomId, {
          files: selectedFiles,
          peerName: effectiveName,
          password: password || undefined,
        });
      }

      signalling.destroy();
      router.push(`/room/${created.roomId}#t=${created.joinToken}`);
    } catch (err) {
      signalling.destroy();
      if ((err as Error).name !== "AbortError") {
        setCreateError(
          err instanceof Error
            ? err.message
            : "Could not start the transfer session. Please try again."
        );
      }
      setWakeProgress(null);
    } finally {
      createAbortRef.current = null;
      setCreating(false);
    }
  };

  const handleCancelCreate = () => {
    createAbortRef.current?.abort();
    createAbortRef.current = null;
    setWakeProgress(null);
    setCreating(false);
  };

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setJoinError(null);

    if (joinLinkInput.trim()) {
      const parsed = parseDropLinkInput(joinLinkInput);
      if (!parsed) {
        setJoinError("Invalid DropLink URL");
        return;
      }
      router.push(`/room/${parsed.roomId}#t=${parsed.joinToken}`);
      return;
    }

    if (joinRoomIdInput.trim() && joinTokenInput.trim()) {
      router.push(
        `/room/${joinRoomIdInput.trim()}#t=${joinTokenInput.trim()}`
      );
      return;
    }

    setJoinError("Paste a DropLink URL or enter Room ID and Access token");
  };

  if (initialMode === "join") {
    return (
      <div className="mx-auto w-full max-w-3xl flex-1 py-4 sm:py-6">
        <div className="animate-fade-up mb-6">
          <div className="flex items-center gap-2.5">
            <Users className="h-6 w-6 text-emerald-600 dark:text-[#4ade80]" />
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              Join Transfer
            </h1>
          </div>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-[#8ba396]">
            Join a room to send or receive files with a link and access token.
          </p>
        </div>

        <form
          onSubmit={handleJoinSubmit}
          className="droplink-card animate-fade-up space-y-4 rounded-2xl p-5 sm:p-6"
        >
          <div className="droplink-input flex items-center gap-3 rounded-xl px-4 py-3">
            <Link2 className="h-4 w-4 shrink-0 text-slate-500 dark:text-[#7a9184]" />
            <input
              type="text"
              value={joinLinkInput}
              onChange={(e) => setJoinLinkInput(e.target.value)}
              placeholder="Paste DropLink URL (e.g. https://...)"
              className="w-full bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400 dark:text-white dark:placeholder:text-[#6f8579]"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="droplink-input flex items-center gap-3 rounded-xl px-4 py-3">
              <Hash className="h-4 w-4 shrink-0 text-slate-500 dark:text-[#7a9184]" />
              <input
                type="text"
                value={joinRoomIdInput}
                onChange={(e) => setJoinRoomIdInput(e.target.value)}
                placeholder="Room ID"
                className="w-full bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400 dark:text-white dark:placeholder:text-[#6f8579]"
              />
            </div>
            <div className="droplink-input flex items-center gap-3 rounded-xl px-4 py-3">
              <Lock className="h-4 w-4 shrink-0 text-slate-500 dark:text-[#7a9184]" />
              <input
                type="text"
                value={joinTokenInput}
                onChange={(e) => setJoinTokenInput(e.target.value)}
                placeholder="Access token"
                className="w-full bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400 dark:text-white dark:placeholder:text-[#6f8579]"
              />
            </div>
          </div>

          {joinError && (
            <p className="text-xs font-medium text-rose-500">{joinError}</p>
          )}

          <div className="pt-1">
            <button
              type="submit"
              className="btn-emerald group inline-flex items-center gap-2 rounded-xl px-6 py-2.5 text-sm font-semibold"
            >
              Join
              <ArrowRight className="h-4 w-4 transition-transform duration-200 group-hover:translate-x-0.5" />
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (creating && wakeProgress) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center py-6">
        <ServerWakeScreen
          progress={wakeProgress}
          mode="create"
          onCancel={handleCancelCreate}
        />
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center py-4 sm:py-8">
      <div className="animate-fade-up text-center">
        <div className="mb-4 flex justify-center">
          <a
            href={DEVELOPER_BRANDING.portfolioUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="DropLink creator homepage"
            className="inline-flex items-center gap-2 rounded-full border border-emerald-500/25 bg-emerald-500/[0.07] px-3 py-1 text-xs font-medium text-slate-700 transition hover:border-emerald-500/45 hover:bg-emerald-500/[0.12] dark:border-[#4ade80]/25 dark:bg-[#4ade80]/[0.06] dark:text-[#c7ddd1]"
          >
            <BrandLogo size="xs" />
            <span>
              <strong className="font-semibold text-slate-900 dark:text-white">
                {DEVELOPER_BRANDING.appName}
              </strong>{" "}
              {DEVELOPER_BRANDING.brandByline}
            </span>
            <span className="text-slate-400 dark:text-[#6f8579]">|</span>
            <span className="font-semibold text-emerald-700 dark:text-[#4ade80]">
              {DEVELOPER_BRANDING.domainLabel}
            </span>
          </a>
        </div>
        <h1 className="text-3xl font-bold tracking-tight text-slate-900 dark:text-white sm:text-5xl">
          Send files.{" "}
          <span className="text-emerald-600 dark:text-[#4ade80]">
            Not uploads.
          </span>
        </h1>
        <p className="mt-2.5 text-sm text-slate-600 dark:text-[#8ba396] sm:text-base">
          Files move between devices, not through a cloud drive.
        </p>

        {/* Action Pills */}
        <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              document
                .getElementById("send-dropzone")
                ?.scrollIntoView({ behavior: "smooth" });
            }}
            className="btn-emerald inline-flex items-center gap-2 rounded-full px-5 py-2.5 text-xs font-semibold sm:text-sm"
          >
            <Send className="h-3.5 w-3.5" />
            Send Files
          </button>

          <Link
            href="/receive"
            className="btn-ghost-pill inline-flex items-center gap-2 rounded-full px-5 py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 sm:text-sm"
          >
            <Download className="h-3.5 w-3.5" />
            Receive Files
          </Link>

          <Link
            href="/join"
            className="btn-ghost-pill inline-flex items-center gap-2 rounded-full px-5 py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 sm:text-sm"
          >
            <Users className="h-3.5 w-3.5" />
            Join Transfer
          </Link>
        </div>
      </div>

      {/* Main Dropzone */}
      <div id="send-dropzone" className="animate-fade-up mt-8">
        <FileDropzone onFilesSelected={handleFilesAdded} />
      </div>

      {/* Staged File Pills */}
      {selectedFiles.length > 0 && (
        <div className="animate-fade-up mt-4 space-y-2">
          <div className="flex items-center justify-between px-1 text-xs font-medium text-slate-600 dark:text-[#8ba396]">
            <span className="tabular-nums">
              {selectedFiles.length}{" "}
              {selectedFiles.length === 1 ? "file" : "files"} ·{" "}
              {formatBytes(totalBytes)}
            </span>
            <button
              type="button"
              onClick={() => setSelectedFiles([])}
              className="font-medium transition hover:text-rose-500"
            >
              Clear
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {selectedFiles.map((file, idx) => (
              <div
                key={`${file.name}-${file.size}-${idx}`}
                className="inline-flex max-w-full items-center gap-2 rounded-full border border-emerald-500/25 bg-emerald-500/[0.08] py-1 pl-3 pr-2 text-xs"
              >
                <span className="max-w-[200px] truncate font-medium text-slate-900 dark:text-white">
                  {file.name}
                </span>
                <span className="tabular-nums text-slate-500 dark:text-[#8ba396]">
                  {formatBytes(file.size)}
                </span>
                <button
                  type="button"
                  onClick={() => removeFile(idx)}
                  aria-label={`Remove ${file.name}`}
                  className="rounded-full p-0.5 text-slate-400 transition hover:bg-rose-500/20 hover:text-rose-400"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Bottom Control Row */}
      <div className="animate-fade-up mt-4 grid gap-2.5 sm:grid-cols-[1fr_1fr_150px_auto]">
        <div className="droplink-input flex items-center gap-2 rounded-full py-1.5 pl-2.5 pr-2">
          <PeerSigil
            name={peerName || "Alden Brightcloak"}
            size="sm"
            className="rounded-full"
          />
          <input
            type="text"
            aria-label="Your Display Name"
            value={peerName}
            onChange={(e) => {
              const nextName = e.target.value;
              setPeerName(nextName);
              if (nextName.trim()) {
                const current = loadUserPreferences();
                saveUserPreferences({
                  ...current,
                  displayName: nextName.trim(),
                });
              }
            }}
            maxLength={64}
            placeholder="My Computer"
            className="min-w-0 flex-1 bg-transparent text-xs font-medium text-slate-900 outline-none placeholder:text-slate-400 dark:text-white dark:placeholder:text-[#6f8579] sm:text-sm"
          />
          <button
            type="button"
            onClick={() => {
              const next = randomizePeerDisplayName();
              setPeerName(next.displayName);
            }}
            aria-label="Randomize peer name"
            title="Roll new random name & crest"
            data-testid="reroll-name-btn"
            className="rounded-full p-1.5 text-slate-500 transition hover:bg-emerald-500/15 hover:text-emerald-700 dark:text-[#8ba396] dark:hover:text-[#4ade80]"
          >
            <Dices className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="droplink-input flex items-center gap-2.5 rounded-full px-4 py-2.5">
          <Lock className="h-4 w-4 shrink-0 text-slate-500 dark:text-[#7a9184]" />
          <input
            type="password"
            aria-label="Optional Session Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            maxLength={128}
            placeholder="Link-token only"
            className="w-full bg-transparent text-xs font-medium text-slate-900 outline-none placeholder:text-slate-400 dark:text-white dark:placeholder:text-[#6f8579] sm:text-sm"
          />
        </div>

        <ThemedSelect
          value={maxParticipants}
          options={ROOM_SIZE_OPTIONS}
          testId="room-capacity-select"
          onChange={(val) => setMaxParticipants(val)}
        />

        <button
          type="button"
          onClick={() => void handleCreateTransfer()}
          disabled={creating}
          data-testid="create-transfer-btn"
          className="btn-emerald group inline-flex items-center justify-center gap-2 rounded-full px-6 py-2.5 text-xs font-semibold disabled:opacity-60 sm:text-sm"
        >
          {creating ? "Creating..." : "Create Transfer"}
          <ArrowRight className="h-4 w-4 transition-transform duration-200 group-hover:translate-x-0.5" />
        </button>
      </div>

      {createError && (
        <div className="mt-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs font-medium text-rose-600 dark:text-rose-300">
          {createError}
        </div>
      )}

      <div className="mt-5">
        <ConnectionCheckCard hasLargeFiles={totalBytes >= 256 * 1024 * 1024} />
      </div>
    </div>
  );
}
