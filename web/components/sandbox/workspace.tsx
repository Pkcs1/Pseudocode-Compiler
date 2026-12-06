"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  Play,
  Square,
  Code2,
  FileText,
  Terminal as TerminalIcon,
  FlaskConical,
  Settings,
} from "lucide-react";
import Link from "next/link";
import { PseudocodeEditor, JumpRequest } from "./pseudocode-editor";
import { ResultsPane, TerminalEntry } from "./results-pane";
import { TestCasesPanel } from "./test-cases-panel";
import { EditorTabs, EditorTab, tabLabel } from "./editor-tabs";
import { runTestCase, TestCase, TestResult } from "@/lib/test-runner";
import { cn } from "@/lib/utils";
import { SettingsModal } from "./settings-modal";
import { SoundVolumeControl } from "./sound-volume-control";
import { useSoundVolume, setSoundVolume } from "@/lib/sound-volume";
import { InspectResult } from "@/lib/runner";
import { useAudioSprite } from "@/lib/use-audio";
import {
  inspectSource,
  executePseudocode,
  ExecutionHandle,
  VariableSnapshot,
  ExecutionTrace,
  Diagnostic,
} from "@/lib/engine";

/** Delay before re-checking the code after a keystroke (like Error Lens' delay). */
const INSPECT_DEBOUNCE_MS = 250;

let testCaseSeq = 0;
const newTestCase = (): TestCase => ({ id: `case-${++testCaseSeq}`, input: "", expected: "" });

const TABS_STORAGE_KEY = "pseudo-editor-tabs";

const newTabId = () => `tab-${crypto.randomUUID()}`;

/** Lowest unused "Untitled-N" name, like VS Code. */
function nextUntitledName(tabs: EditorTab[]): string {
  const used = new Set(tabs.map((t) => t.untitledName));
  let n = 1;
  while (used.has(`Untitled-${n}`)) n++;
  return `Untitled-${n}`;
}

const FIRST_TAB: EditorTab = { id: "tab-initial", untitledName: "Untitled-1", code: "" };
/** Tabs before anything is restored or edited; never written to storage. */
const INITIAL_TABS: EditorTab[] = [FIRST_TAB];

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Which pane is visible on small screens (below `lg`, panes are shown one at a time). */
type MobilePane = "code" | "results" | "tests";

/** Drag handle between two panes (LeetCode style). Double-click resets the split. */
function ResizeHandle({
  axis,
  containerRef,
  onResize,
  onReset,
  className,
}: {
  axis: "x" | "y";
  containerRef: React.RefObject<HTMLDivElement | null>;
  onResize: (pct: number) => void;
  onReset: () => void;
  className?: string;
}) {
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (e: React.PointerEvent) => {
    const container = containerRef.current;
    if (!container) return;
    e.preventDefault();
    const rect = container.getBoundingClientRect();
    setDragging(true);
    const move = (ev: PointerEvent) => {
      const pct =
        axis === "x"
          ? ((ev.clientX - rect.left) / rect.width) * 100
          : ((ev.clientY - rect.top) / rect.height) * 100;
      onResize(clamp(pct, 20, 80));
    };
    const up = () => {
      setDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = axis === "x" ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      title="Geser untuk mengubah ukuran (klik dua kali untuk reset)"
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      className={cn(
        "group shrink-0 items-center justify-center touch-none",
        axis === "x" ? "w-2 cursor-col-resize" : "h-2 cursor-row-resize",
        className
      )}
    >
      <div
        className={cn(
          "rounded-full transition-colors",
          axis === "x" ? "w-[3px] h-10" : "h-[3px] w-10",
          dragging
            ? "bg-[#5b45ff] dark:bg-sky-400"
            : "bg-[#d4d4cf] group-hover:bg-[#5b45ff] dark:bg-neutral-700 dark:group-hover:bg-sky-400"
        )}
      />
    </div>
  );
}

export function Workspace() {
  // Editor tabs: each tab holds its own program; `code` is the active tab's text.
  const [tabs, setTabs] = useState<EditorTab[]>(INITIAL_TABS);
  const [activeTabId, setActiveTabId] = useState<string>(FIRST_TAB.id);
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const code = activeTab.code;
  const setCode = useCallback(
    (value: string) => {
      setTabs((prev) => prev.map((t) => (t.id === activeTabId ? { ...t, code: value } : t)));
    },
    [activeTabId]
  );
  const [entries, setEntries] = useState<TerminalEntry[]>([]);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [isWaitingInput, setIsWaitingInput] = useState<boolean>(false);
  const [inspectData, setInspectData] = useState<InspectResult | null>(null);
  const [variableSnapshot, setVariableSnapshot] = useState<VariableSnapshot | null>(null);
  const [trace, setTrace] = useState<ExecutionTrace | null>(null);
  const [lastExecutionMs, setLastExecutionMs] = useState<number | null>(null);
  // Error raised while the program was running (shown inline until the code changes).
  // Tagged with the code it came from, so it disappears as soon as the code is edited.
  const [runtimeError, setRuntimeError] = useState<{ diag: Diagnostic; code: string } | null>(null);
  const [jumpTo, setJumpTo] = useState<JumpRequest | null>(null);
  const [mobilePane, setMobilePane] = useState<MobilePane>("code");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  // Test cases (run the program against fixed input/expected output)
  const [testCases, setTestCases] = useState<TestCase[]>(() => [newTestCase()]);
  const [testResults, setTestResults] = useState<Record<string, TestResult | undefined>>({});
  const [runningTests, setRunningTests] = useState<Set<string>>(() => new Set());

  // LeetCode-style split sizes (percent) & macOS window mode
  const DEFAULT_LEFT = 52;
  const DEFAULT_TOP = 55;
  const [leftPct, setLeftPct] = useState(DEFAULT_LEFT);
  const [topPct, setTopPct] = useState(DEFAULT_TOP);
  const [editorMode, setEditorMode] = useState<"normal" | "minimized" | "maximized">("normal");
  const mainRef = useRef<HTMLDivElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);
  const soundVolume = useSoundVolume();

  const runnerHandleRef = useRef<ExecutionHandle | null>(null);
  const { down: soundDown, up: soundUp, playClickPreview } = useAudioSprite(
    soundVolume > 0,
    soundVolume
  );

  const handleVolumeChange = setSoundVolume;

  // Ctrl/Cmd + , opens the settings popup from anywhere (like VS Code).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === ",") {
        e.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Restore tabs saved in an earlier visit (after mount, to avoid a hydration mismatch).
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(TABS_STORAGE_KEY) ?? "null");
      if (saved && Array.isArray(saved.tabs) && saved.tabs.length > 0) {
        const restored: EditorTab[] = saved.tabs
          .filter((t: unknown): t is EditorTab => {
            const o = t as EditorTab;
            return !!o && typeof o.id === "string" && typeof o.code === "string" && typeof o.untitledName === "string";
          })
          .map((t: EditorTab) => ({ id: t.id, untitledName: t.untitledName, code: t.code }));
        if (restored.length > 0) {
          // Reading storage must wait until after hydration, so this runs in an effect.
          // eslint-disable-next-line react-hooks/set-state-in-effect
          setTabs(restored);
          setActiveTabId(
            restored.some((t) => t.id === saved.activeId) ? saved.activeId : restored[0].id
          );
        }
      }
    } catch {
      // ignore corrupt storage
    }
  }, []);

  // Persist tabs so work survives a reload. The untouched starting tab is skipped,
  // so it can't overwrite saved tabs before they are restored.
  useEffect(() => {
    if (tabs === INITIAL_TABS) return;
    try {
      localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify({ tabs, activeId: activeTabId }));
    } catch {
      // storage full / unavailable
    }
  }, [tabs, activeTabId]);

  const selectTab = useCallback(
    (id: string) => {
      if (id === activeTabId) return;
      const target = tabs.find((t) => t.id === id);
      if (!target) return;
      soundDown("Enter");
      setActiveTabId(id);
      // Show the new tab's diagnostics right away instead of after the debounce.
      try {
        setInspectData(target.code.trim() ? inspectSource(target.code) : null);
      } catch {
        setInspectData(null);
      }
      // Focus the editor of the newly opened tab.
      setJumpTo({ line: 1, col: 1, nonce: Date.now() });
      setMobilePane("code");
      setEditorMode((m) => (m === "minimized" ? "normal" : m));
    },
    [activeTabId, tabs, soundDown]
  );

  const newTab = useCallback(() => {
    soundDown("Enter");
    const tab: EditorTab = { id: newTabId(), untitledName: nextUntitledName(tabs), code: "" };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
    setInspectData(null);
    setJumpTo({ line: 1, col: 1, nonce: Date.now() });
    setMobilePane("code");
    setEditorMode((m) => (m === "minimized" ? "normal" : m));
  }, [tabs, soundDown]);

  const closeTab = useCallback(
    (id: string) => {
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx < 0) return;
      const tab = tabs[idx];
      if (
        tab.code.trim() &&
        !window.confirm(`Tutup "${tabLabel(tab)}"? Kode di tab ini akan hilang.`)
      ) {
        return;
      }
      soundDown("Backspace");
      const remaining = tabs.filter((t) => t.id !== id);
      if (remaining.length === 0) {
        // Closing the last tab leaves a fresh empty one.
        const fresh: EditorTab = { id: newTabId(), untitledName: "Untitled-1", code: "" };
        setTabs([fresh]);
        setActiveTabId(fresh.id);
        setInspectData(null);
        return;
      }
      setTabs(remaining);
      if (id === activeTabId) {
        // Like VS Code: open the tab to the right, else the one to the left.
        const next = remaining[Math.min(idx, remaining.length - 1)];
        setActiveTabId(next.id);
        try {
          setInspectData(next.code.trim() ? inspectSource(next.code) : null);
        } catch {
          setInspectData(null);
        }
      }
    },
    [tabs, activeTabId, soundDown]
  );

  // Alt + N: new tab, Alt + W: close tab, Alt + → / ←: next / previous tab.
  // (Ctrl + T / W / Tab are reserved by browsers.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const step = (dir: number) => {
        const idx = tabs.findIndex((t) => t.id === activeTabId);
        selectTab(tabs[(idx + dir + tabs.length) % tabs.length].id);
      };
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        newTab();
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "w") {
        e.preventDefault();
        closeTab(activeTabId);
      } else if (e.altKey && !e.ctrlKey && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        e.preventDefault();
        step(e.key === "ArrowRight" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tabs, activeTabId, selectTab, newTab, closeTab]);

  // Live in-browser inspection (lexer + parser + checker + lint) on code changes
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        setInspectData(code.trim() ? inspectSource(code) : null);
      } catch {
        // ignore
      }
    }, INSPECT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [code]);

  // Static diagnostics + the runtime error from the last run (if not already listed).
  const diagnostics = useMemo<Diagnostic[]>(() => {
    if (!code.trim()) return [];
    const list = inspectData?.diagnostics ?? [];
    const rt = runtimeError?.code === code ? runtimeError.diag : null;
    if (rt && !list.some((d) => d.line === rt.line && d.message === rt.message)) {
      return [...list, rt].sort((a, b) => a.line - b.line || a.col - b.col);
    }
    return list;
  }, [code, inspectData, runtimeError]);

  const handleJumpToDiagnostic = useCallback((line: number, col: number) => {
    setJumpTo({ line, col, nonce: Date.now() });
    setMobilePane("code");
    setEditorMode((m) => (m === "minimized" ? "normal" : m));
  }, []);

  const toggleEditorMinimize = useCallback(() => {
    soundDown("Enter");
    setEditorMode((m) => (m === "minimized" ? "normal" : "minimized"));
  }, [soundDown]);

  const toggleEditorMaximize = useCallback(() => {
    soundDown("Enter");
    setEditorMode((m) => (m === "maximized" ? "normal" : "maximized"));
  }, [soundDown]);

  const runTests = async (ids: string[]) => {
    if (runningTests.size > 0 || ids.length === 0) return;
    soundDown("Enter");
    setMobilePane("tests");
    const source = code;
    const byId = new Map(testCases.map((tc) => [tc.id, tc]));
    setTestResults((prev) => {
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });
    setRunningTests(new Set(ids));
    for (const id of ids) {
      const tc = byId.get(id);
      if (!tc) continue;
      const result = await runTestCase(source, tc);
      setTestResults((prev) => ({ ...prev, [id]: result }));
      setRunningTests((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const runAllTests = () => runTests(testCases.map((tc) => tc.id));

  const updateTestCase = (id: string, patch: Partial<Pick<TestCase, "input" | "expected">>) => {
    setTestCases((prev) => prev.map((tc) => (tc.id === id ? { ...tc, ...patch } : tc)));
    // The old result no longer matches what's in the row.
    setTestResults((prev) => ({ ...prev, [id]: undefined }));
  };

  const addTestCase = () => setTestCases((prev) => [...prev, newTestCase()]);

  const removeTestCase = (id: string) => {
    setTestCases((prev) => prev.filter((tc) => tc.id !== id));
    setTestResults((prev) => ({ ...prev, [id]: undefined }));
  };

  const stopExecution = useCallback(() => {
    if (runnerHandleRef.current) {
      runnerHandleRef.current.stop();
      runnerHandleRef.current = null;
    }

    setIsRunning(false);
    setIsWaitingInput(false);
    setEntries((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        type: "system",
        text: "[Eksekusi program dihentikan pengguna]",
      },
    ]);
  }, []);

  const runCode = () => {
    if (isRunning) {
      stopExecution();
      return;
    }

    soundDown("Enter");
    setMobilePane("results");
    setRuntimeError(null);
    setIsRunning(true);
    setIsWaitingInput(false);
    setTrace(null);

    // Add command banner
    setEntries((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        type: "command",
        text: `pseudo run ${tabLabel(activeTab).replace(/\.pseudo$/, "")}.pseudo`,
      },
    ]);

    // Inspect
    setInspectData(inspectSource(code));

    try {
      const handle = executePseudocode(code, {
        onStdout: (text) => {
          setEntries((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              type: "stdout",
              text,
            },
          ]);
        },
        onNeedInput: () => {
          setIsWaitingInput(true);
        },
        onVariablesSnapshot: (snap) => {
          setVariableSnapshot(snap);
        },
        onTrace: (t) => {
          setTrace(t);
        },
        onError: (err, durationMs) => {
          setIsWaitingInput(false);
          setIsRunning(false);
          setLastExecutionMs(durationMs);
          if (err.line) {
            setRuntimeError({
              code,
              diag: {
                severity: "error",
                category: err.category,
                message: err.message,
                line: err.line,
                col: err.col,
                length: 0,
              },
            });
          }
          setEntries((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              type: "error",
              error: err,
              durationMs,
            },
          ]);
        },
        onExit: (codeNum, durationMs, snap) => {
          setIsWaitingInput(false);
          setIsRunning(false);
          setLastExecutionMs(durationMs);
          if (snap) {
            setVariableSnapshot(snap);
          }
          setEntries((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              type: "exit",
              code: codeNum,
              durationMs,
            },
          ]);
        },
      });

      runnerHandleRef.current = handle;
    } catch (err: unknown) {
      setIsRunning(false);
      setIsWaitingInput(false);
      const msg = err instanceof Error ? err.message : String(err);
      setEntries((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          type: "error",
          error: {
            category: "kesalahan eksekusi",
            message: msg,
            line: 1,
            col: 1,
            formatted: `Gagal menjalankan program: ${msg}`,
          },
        },
      ]);
    }
  };

  const handleSendInput = (val: string) => {
    soundDown("Enter");
    setIsWaitingInput(false);

    // Append to console history
    setEntries((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        type: "input-echo",
        text: val,
      },
    ]);

    if (runnerHandleRef.current) {
      runnerHandleRef.current.sendInput(val);
    }
  };

  return (
    <div className="flex flex-col w-full h-dvh gap-2 p-2 select-text overflow-hidden">
      {/* Top Navigation & App Header */}
      <header className="relative z-40 flex items-center justify-between gap-2 px-3 sm:px-4 py-2 rounded-xl border border-[#e5e5df] bg-[#fbfbfa]/95 shadow-sm text-[#0f172a] backdrop-blur-md dark:border-neutral-800 dark:bg-[#0d0f12]/95 dark:text-white transition-colors">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center justify-center shrink-0 w-7 h-7 rounded-lg bg-[#ede9fe] border border-[#ddd6fe] text-[#5b45ff] dark:bg-purple-500/10 dark:border-purple-500/30 dark:text-purple-400">
            <Code2 className="w-4 h-4" />
          </div>
          <span className="font-bold text-sm tracking-tight text-[#0f172a] dark:text-white font-mono truncate">
            <span className="sm:hidden">Pseudocode</span>
            <span className="hidden sm:inline">Pseudocode Compiler</span>
          </span>
          <span className="hidden sm:inline px-1.5 py-0.5 rounded bg-[#edeef0] border border-[#e2e2dc] text-[#475569] dark:bg-neutral-800 dark:border-neutral-700 dark:text-neutral-300 text-[10px] font-mono">
            v1.0
          </span>
          <span className="hidden md:flex text-[11px] text-[#16a34a] dark:text-emerald-400 items-center gap-1 font-medium font-mono">
            <span className="w-1.5 h-1.5 rounded-full bg-[#16a34a] dark:bg-emerald-400 inline-block" />
            client engine online
          </span>
        </div>
        {/* Global Controls */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {/* Run / Stop Button */}
          {isRunning ? (
            <button
              type="button"
              onClick={stopExecution}
              title="Hentikan program"
              className="inline-flex items-center gap-1.5 px-3 sm:px-4 py-1.5 rounded-xl font-medium text-xs bg-rose-600 hover:bg-rose-500 text-white shadow-md transition-all cursor-pointer font-mono"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span className="hidden sm:inline">Hentikan</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={runCode}
              title="Jalankan pseudocode (Ctrl + Enter)"
              className="inline-flex items-center gap-1.5 px-3 sm:px-4 py-1.5 rounded-xl font-semibold text-xs bg-[#5b45ff] hover:bg-[#4f46e5] text-white shadow-sm dark:bg-emerald-600 dark:hover:bg-emerald-500 transition-all cursor-pointer font-mono"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span className="hidden sm:inline">Jalankan</span>
            </button>
          )}

          {/* Documentation page */}
          <Link
            href="/docs"
            title="Buka dokumentasi bahasa pseudocode"
            className="group inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl border border-[#e2e2dc] bg-[#fbfbfa] hover:bg-[#edeef0] text-[#475569] hover:text-[#0f172a] dark:border-neutral-700/80 dark:bg-neutral-800/80 dark:text-neutral-300 dark:hover:bg-emerald-600 dark:hover:border-emerald-500 dark:hover:text-white text-xs font-mono font-medium transition-all"
          >
            <FileText className="w-3.5 h-3.5 text-[#5b45ff] dark:text-sky-400 dark:group-hover:text-white transition-colors" />
            <span className="hidden sm:inline">Dokumentasi</span>
          </Link>

          {/* Sound Volume Control */}
          <SoundVolumeControl
            volume={soundVolume}
            onVolumeChange={handleVolumeChange}
            onPreviewClick={(v) => playClickPreview(v)}
          />

          {/* Settings (theme, indentation, indent rainbow) */}
          <button
            type="button"
            onClick={() => {
              soundDown("Enter");
              setSettingsOpen(true);
            }}
            title="Pengaturan (Ctrl + ,)"
            aria-label="Pengaturan"
            className="inline-flex items-center justify-center w-8 h-8 rounded-xl border border-[#e2e2dc] bg-[#fbfbfa] hover:bg-[#edeef0] text-[#475569] hover:text-[#0f172a] transition-all cursor-pointer dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-emerald-600 dark:hover:border-emerald-500 dark:hover:text-white"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Mobile pane switcher (below lg only one pane is visible at a time) */}
      <nav
        aria-label="Pilih panel"
        className="lg:hidden grid grid-cols-3 gap-1 p-1 rounded-xl border border-[#e5e5df] bg-[#f1f1ee] dark:border-neutral-800 dark:bg-neutral-900/80 font-mono text-xs"
      >
        {(
          [
            { id: "code", label: "Kode", icon: <Code2 className="w-3.5 h-3.5" /> },
            {
              id: "results",
              label: "Hasil",
              icon: <TerminalIcon className="w-3.5 h-3.5" />,
              badge: diagnostics.length || (isRunning ? "•" : null),
            },
            { id: "tests", label: "Tes", icon: <FlaskConical className="w-3.5 h-3.5" /> },
          ] as { id: MobilePane; label: string; icon: React.ReactNode; badge?: number | string | null }[]
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setMobilePane(tab.id)}
            aria-pressed={mobilePane === tab.id}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 py-1.5 rounded-lg font-medium transition-all cursor-pointer",
              mobilePane === tab.id
                ? "bg-white text-[#0f172a] shadow-xs dark:bg-neutral-800 dark:text-white"
                : "text-[#64748b] dark:text-neutral-400"
            )}
          >
            {tab.icon}
            <span>{tab.label}</span>
            {tab.badge ? (
              <span className="min-w-4 px-1 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400 text-[10px] font-semibold leading-4">
                {tab.badge}
              </span>
            ) : null}
          </button>
        ))}
      </nav>

      {/* MAIN: LeetCode-style split — editor | (test cases / results) */}
      <div
        ref={mainRef}
        className={cn(
          "flex flex-col flex-1 min-h-0",
          editorMode === "minimized" ? "gap-2" : "lg:flex-row"
        )}
        style={{ "--left": `${leftPct}%`, "--top": `${topPct}%` } as React.CSSProperties}
      >
        {/* Left: Code Editor */}
        <section
          className={cn(
            "relative z-10 min-h-0 lg:min-w-0",
            editorMode === "minimized"
              ? "shrink-0 block"
              : editorMode === "maximized"
                ? "flex-1 block"
                : cn(
                    "flex-1 lg:flex-none lg:block lg:w-[var(--left)]",
                    mobilePane === "code" ? "block" : "hidden"
                  )
          )}
        >
          <PseudocodeEditor
            key={activeTab.id}
            fileName={tabLabel(activeTab)}
            tabBar={
              <EditorTabs
                tabs={tabs}
                activeId={activeTab.id}
                onSelect={selectTab}
                onClose={closeTab}
                onNew={newTab}
              />
            }
            code={code}
            onChange={setCode}
            onRun={runCode}
            onRunTests={runAllTests}
            isRunning={isRunning}
            onStop={stopExecution}
            diagnostics={diagnostics}
            jumpTo={jumpTo}
            onKeyDownSound={soundDown}
            onKeyUpSound={soundUp}
            lastExecutionMs={lastExecutionMs}
            windowMode={editorMode}
            onToggleMinimize={toggleEditorMinimize}
            onToggleMaximize={toggleEditorMaximize}
          />
        </section>

        {editorMode === "normal" && (
          <ResizeHandle
            axis="x"
            containerRef={mainRef}
            onResize={setLeftPct}
            onReset={() => setLeftPct(DEFAULT_LEFT)}
            className="hidden lg:flex"
          />
        )}

        {/* Right: Problems / Terminal / Kamus (top) + Test cases (bottom) */}
        <div
          ref={rightRef}
          className={cn(
            "flex-col flex-1 min-h-0 lg:min-w-0",
            editorMode === "maximized"
              ? "hidden"
              : editorMode === "minimized"
                ? "flex"
                : cn("lg:flex", mobilePane === "code" ? "hidden" : "flex")
          )}
        >
          <section
            className={cn(
              "flex-1 min-h-0 lg:flex-none lg:block lg:h-[var(--top)]",
              mobilePane === "results" ? "block" : "hidden"
            )}
          >
            <ResultsPane
              entries={entries}
              isRunning={isRunning}
              isWaitingInput={isWaitingInput}
              onSendInput={handleSendInput}
              onClear={() => setEntries([])}
              inspectData={inspectData}
              variableSnapshot={variableSnapshot}
              trace={trace}
              lastExecutionMs={lastExecutionMs}
              onKeyDownSound={soundDown}
              onKeyUpSound={soundUp}
              diagnostics={diagnostics}
              onJumpTo={handleJumpToDiagnostic}
              code={code}
            />
          </section>

          <ResizeHandle
            axis="y"
            containerRef={rightRef}
            onResize={setTopPct}
            onReset={() => setTopPct(DEFAULT_TOP)}
            className="hidden lg:flex"
          />

          <section
            className={cn(
              "flex-1 min-h-0 lg:block",
              mobilePane === "tests" ? "block" : "hidden"
            )}
          >
            <TestCasesPanel
              cases={testCases}
              results={testResults}
              running={runningTests}
              onChangeCase={updateTestCase}
              onAddCase={addTestCase}
              onRemoveCase={removeTestCase}
              onRunCase={(id) => runTests([id])}
              onRunAll={runAllTests}
              onJumpToLine={(line) => handleJumpToDiagnostic(line, 1)}
            />
          </section>
        </div>
      </div>

      <SettingsModal open={settingsOpen} onClose={closeSettings} onSound={() => soundDown("Enter")} />
    </div>
  );
}
