/**
 * Production compatibility-matrix snapshot for the isolated direct pilot.
 *
 * The fixed 40-row model matches scripts/direct-pilot/matrix.py. Production
 * has no admitted samples here, so every cell stays unknown. Local experiment
 * results are deliberately not promoted into this payload.
 */

export const DIRECT_MATRIX_KEY_DIMENSIONS = [
  "source_version",
  "content_entry",
  "device_family",
  "playback_engine",
] as const;

export const DIRECT_MATRIX_STATUSES = [
  "passed",
  "partial",
  "blocked",
  "failed",
  "unknown",
] as const;

export type DirectMatrixStatus = (typeof DIRECT_MATRIX_STATUSES)[number];

export interface DirectMatrixSource {
  readonly id: string;
  readonly label: string;
  readonly source_version: string;
  readonly content_entry: string;
}

export interface DirectMatrixTerminal {
  readonly id: string;
  readonly label: string;
  readonly device_family: string;
  readonly playback_engine: string;
}

export interface DirectMatrixAction {
  readonly id: string;
  readonly label: string;
}

export interface DirectMatrixRow {
  readonly row_key: string;
  readonly key_parts: {
    readonly source_version: string;
    readonly content_entry: string;
    readonly device_family: string;
    readonly playback_engine: string;
  };
  readonly source_id: string;
  readonly source_label: string;
  readonly terminal_id: string;
  readonly terminal_label: string;
  readonly status: DirectMatrixStatus;
  readonly stored_status: DirectMatrixStatus;
  readonly reason_code: string;
  readonly reason: string;
  readonly freshness: "none";
  readonly actions: readonly DirectMatrixAction[];
  readonly samples: null;
  readonly observed_at: null;
  readonly expires_at: null;
  readonly evidence: readonly [];
  readonly legacy: {
    readonly status: "unknown";
    readonly sampled: false;
    readonly note: string;
  };
}

export interface DirectMatrixSummary {
  readonly fixed_denominator: number;
  readonly status_counts: Record<DirectMatrixStatus, number>;
  readonly direct: {
    readonly sample_covered: number;
    readonly sample_coverage_pct: number;
    readonly passed: number;
    readonly passed_pct: number;
    readonly partial: number;
    readonly blocked: number;
    readonly failed: number;
    readonly unknown: number;
    readonly unknown_pct: number;
    readonly conclusion_known: number;
  };
  readonly legacy: {
    readonly denominator: number;
    readonly sampled: number;
    readonly unknown: number;
    readonly coverage_pct: number;
    readonly unknown_pct: number;
  };
}

export interface DirectMatrixAdminPayload {
  readonly view: "admin";
  readonly generated_at: string;
  readonly key_dimensions: readonly string[];
  readonly fixed_denominator: number;
  readonly policy: {
    readonly ttl_hours: null;
    readonly local_demo_only: false;
    readonly expired_effect: "unknown";
    readonly unknown_time_effect: "unknown";
    readonly future_time_effect: "unknown";
    readonly date_only_semantics: "utc_start_of_day";
  };
  readonly sources: readonly DirectMatrixSource[];
  readonly terminals: readonly DirectMatrixTerminal[];
  readonly summary: DirectMatrixSummary;
  readonly filter: {
    readonly source: "all";
    readonly terminal: "all";
    readonly visible_count: number;
  };
  readonly rows: readonly DirectMatrixRow[];
  readonly load_errors: readonly [];
  readonly notes: readonly string[];
}

export const DIRECT_MATRIX_SOURCES: readonly DirectMatrixSource[] = [
  {
    id: "live-public",
    label: "公开预登记直播",
    source_version: "unregistered",
    content_entry: "live",
  },
  {
    id: "pilot-r1",
    label: "v2 直连直播试点",
    source_version: "pilot/r1",
    content_entry: "live",
  },
  {
    id: "maccms",
    label: "普通 MacCMS 点播",
    source_version: "unregistered",
    content_entry: "vod",
  },
  {
    id: "music-lx-mf",
    label: "音乐 · LX / MusicFree",
    source_version: "unregistered",
    content_entry: "music",
  },
  {
    id: "radio-public",
    label: "公开预登记电台",
    source_version: "unregistered",
    content_entry: "radio",
  },
  {
    id: "hpp",
    label: "HPP",
    source_version: "unregistered",
    content_entry: "hpp",
  },
  {
    id: "hghub",
    label: "HGhub",
    source_version: "unregistered",
    content_entry: "hghub",
  },
  {
    id: "private",
    label: "私密来源",
    source_version: "unregistered",
    content_entry: "private",
  },
];

export const DIRECT_MATRIX_TERMINALS: readonly DirectMatrixTerminal[] = [
  {
    id: "desktop-mse",
    label: "桌面 Chrome · MSE/脚本 HLS",
    device_family: "desktop-chrome",
    playback_engine: "mse-script-hls",
  },
  {
    id: "desktop-htmlmedia",
    label: "桌面 Chrome · HTMLMedia 音频",
    device_family: "desktop-chrome",
    playback_engine: "html-media",
  },
  {
    id: "safari-ios-native",
    label: "Safari / iOS · 原生 HLS",
    device_family: "safari-ios",
    playback_engine: "native-hls",
  },
  {
    id: "android-pwa",
    label: "Android Chrome / PWA 独立窗",
    device_family: "android-chrome-pwa",
    playback_engine: "unregistered",
  },
  {
    id: "native-official",
    label: "原生客户端 / 官方播放器",
    device_family: "native-official",
    playback_engine: "unregistered",
  },
];

export const DIRECT_MATRIX_FIXED_DENOMINATOR =
  DIRECT_MATRIX_SOURCES.length * DIRECT_MATRIX_TERMINALS.length;

const UNKNOWN_ACTIONS: readonly DirectMatrixAction[] = [
  { id: "refresh", label: "重新读取状态" },
  { id: "reset", label: "查看全部来源" },
  { id: "terminal", label: "更换终端条件" },
  { id: "support", label: "查看支持条件" },
];

function generatedAtIso(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function unknownRow(
  source: DirectMatrixSource,
  terminal: DirectMatrixTerminal,
): DirectMatrixRow {
  return {
    row_key: [
      source.source_version,
      source.content_entry,
      terminal.device_family,
      terminal.playback_engine,
    ].join("|"),
    key_parts: {
      source_version: source.source_version,
      content_entry: source.content_entry,
      device_family: terminal.device_family,
      playback_engine: terminal.playback_engine,
    },
    source_id: source.id,
    source_label: source.label,
    terminal_id: terminal.id,
    terminal_label: terminal.label,
    status: "unknown",
    stored_status: "unknown",
    reason_code: "not_tested",
    reason: "该组合尚无可用采样，无法判断。",
    freshness: "none",
    actions: UNKNOWN_ACTIONS,
    samples: null,
    observed_at: null,
    expires_at: null,
    evidence: [],
    legacy: {
      status: "unknown",
      sampled: false,
      note: "旧路径无真实采样记录；A1–A3 静态基线不计为样本。",
    },
  };
}

function buildUnknownRows(): DirectMatrixRow[] {
  const rows: DirectMatrixRow[] = [];
  for (const source of DIRECT_MATRIX_SOURCES) {
    for (const terminal of DIRECT_MATRIX_TERMINALS) {
      rows.push(unknownRow(source, terminal));
    }
  }
  return rows;
}

export function buildDirectMatrixPayload(
  now: Date = new Date(),
): DirectMatrixAdminPayload {
  const rows = buildUnknownRows();
  const denominator = rows.length;
  return {
    view: "admin",
    generated_at: generatedAtIso(now),
    key_dimensions: [...DIRECT_MATRIX_KEY_DIMENSIONS],
    fixed_denominator: DIRECT_MATRIX_FIXED_DENOMINATOR,
    policy: {
      ttl_hours: null,
      local_demo_only: false,
      expired_effect: "unknown",
      unknown_time_effect: "unknown",
      future_time_effect: "unknown",
      date_only_semantics: "utc_start_of_day",
    },
    sources: DIRECT_MATRIX_SOURCES,
    terminals: DIRECT_MATRIX_TERMINALS,
    summary: {
      fixed_denominator: DIRECT_MATRIX_FIXED_DENOMINATOR,
      status_counts: {
        passed: 0,
        partial: 0,
        blocked: 0,
        failed: 0,
        unknown: denominator,
      },
      direct: {
        sample_covered: 0,
        sample_coverage_pct: 0,
        passed: 0,
        passed_pct: 0,
        partial: 0,
        blocked: 0,
        failed: 0,
        unknown: denominator,
        unknown_pct: 100,
        conclusion_known: 0,
      },
      legacy: {
        denominator,
        sampled: 0,
        unknown: denominator,
        coverage_pct: 0,
        unknown_pct: 100,
      },
    },
    filter: {
      source: "all",
      terminal: "all",
      visible_count: denominator,
    },
    rows,
    load_errors: [],
    notes: [
      "固定组合分母为 8 个来源版本/入口行 × 5 个终端配置 = 40；筛选不改变总分母。",
      "生产证据当前无可用采样；全部组合按未知统计，实验或本地示范结论不计入生产。",
      "旧路径没有真实生产采样，全部按未知统计；静态基线不计作样本。",
      "未知组合不表示不支持或失败；未知占比不参与通过判断。",
    ],
  };
}
