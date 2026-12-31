export type Provider = 'claude' | 'codex' | 'opencode-go' | 'agy';

export type Account = {
  id: string;
  provider: Provider;
  home: string;
  bin?: string;
  provides?: string[];
  // User overrides only. Detected capabilities are read from the provider's config.
  disabledCapabilities?: string[];
  overageOffConfirmed?: boolean;
  riskAccepted?: boolean;
};

export type Route = { account: string; model: string; effort: string | null };
export type Group = { name: string; accounts: string[]; mode?: 'manual' | 'auto' };
export type GroupRoute = { group: string; model: string; effort: string | null };
export type Seat = Route | GroupRoute;
/** One lead does the work. Members and the reviewer are held to read-only. */
export type Fusion =
  | { mode: 'panel'; lead: Seat; members: [Seat, Seat] }
  | { mode: 'review'; lead: Seat; reviewer: Seat };
export type ToolServer =
  | { name: string; type: 'http'; url: string }
  | { name: string; type: 'stdio'; command: string; args?: string[]; cwd?: string };
export type ToolSet = { name: string; servers: string[] };
/** `server` may be `<server>` (whole server) or `<server>/<app>` (one app of an HTTP tool server). */
export type ToolRef = { server: string } | { set: string };
export type Class = {
  name: string;
  requires?: string[];
  safeCommands?: string[];
  requiredHostTools?: string[];
  tools?: ToolRef[];
  routes: Seat[];
  /** Absent means Off. */
  fusion?: Fusion;
};
export type Config = {
  version: 1; accounts: Account[]; classes: Class[]; groups?: Group[];
  toolServers?: ToolServer[]; toolSets?: ToolSet[];
};
export type Comparison = { exactModel: string; ordered: string[]; confirmable: boolean };
export type Basis = 'requested' | 'confirmed';
export type Signal = { kind: 'thinking' | 'output'; tokens: number };
export type TrialIssue = 'version_changed' | 'version_unknown' | 'override' | 'signal' | 'signal_changed' | 'rejected' | 'contradiction' | 'model';
export type CatalogFacts = { cliVersion?: string; effortOverride?: boolean; setting?: string };
export type Model = CatalogFacts & { id: string; label: string; efforts: string[]; comparison?: Comparison };
export type UsageFailure = 'extra_usage_unverified' | 'paid_usage_enabled';
export type ClaudeRefusalKind = 'overage_on' | 'spend_on' | 'unreadable' | 'signed_out' | 'identity_mismatch'
  | 'usage_cap' | 'route_policy';
export type ClaudeSettingsRefusal =
  | { source: 'project'; key?: 'hooks' | 'mcpServers' | 'enableAllProjectMcpServers' |
      'enabledMcpjsonServers' | 'disabledMcpjsonServers';
      path?: '.claude/settings.json' | '.claude/settings.local.json' |
        '~/.claude/settings.json' | '~/.claude/settings.local.json' }
  | { source: 'shared_account'; key: 'hooks'; path: '~/.claude/settings.json';
      context?: { host: 'openbot'; agentName?: string; className?: string } };
export type Failure = {
  outcome: 'cap' | 'outage' | 'other';
  reason: string;
  resetAt?: string;
  capScope?: string;
  alarm?: boolean;
  blockProvider?: boolean;
  terminalPreflight?: boolean;
  watchdogTimeout?: true;
  claudeRefusalKind?: ClaudeRefusalKind;
  claudeSettingsRefusal?: ClaudeSettingsRefusal;
  /** The refused settings are in the home folder, so they reach every project under it. Never logged. */
  claudeHomeSettings?: true;
  claudeUsageDiagnostic?: string;
  usageFailure?: UsageFailure;
};

export type ToolEvent = {
  id?: string;
  name: string;
  input?: unknown;
  command?: string;
  providerKind?: string;
  verifiedCompletion?: boolean;
  output?: string;
};
export type ToolResult = {
  id: string;
  status: 'completed' | 'failed' | 'declined' | 'interrupted';
  output?: unknown;
  timelineOutput?: string;
  durationMs?: number;
};
export type HostToolCause = 'sign-in required' | 'timed out while starting' | 'connection closed'
  | 'request failed' | 'command not found' | 'failed to start' | 'unsupported by this provider' | 'name conflict' | `HTTP ${number}`;
export type HostTools = {
  forwarded: string[];
  unavailable?: { name: string; cause: HostToolCause; required?: true }[];
};
export type NormEvent =
  | { type: 'tool'; tool: ToolEvent }
  | { type: 'tool_start'; tool: ToolEvent }
  | { type: 'tool_end'; id: string; ok: boolean; output?: string }
  | { type: 'tool_result'; result: ToolResult }
  | { type: 'host_tool_unavailable'; name: string; cause: HostToolCause; required: boolean; source?: 'class' }
  | { type: 'text'; text: string }
  | { type: 'claude'; raw: Record<string, unknown> };

export type Origin = { agentName?: string; agentId?: string; taskId?: string; issueId?: string; url?: string };
export type Session = { account: string; provider: Provider; id: string; class: string };
export type Job = {
  prompt: string;
  cwd: string;
  platform: 'cli' | 'multica' | 'acp';
  origin?: Origin;
  signal?: AbortSignal;
  runId?: string;
  noTools?: true;
  /** A Fusion member or reviewer. The adapter must hold the provider to read-only or refuse to start. */
  readOnly?: true;
  omitContent?: true;
  claudeArgs?: string[];
  claudeInput?: Record<string, unknown>;
  mcpServers?: import('./mcp.js').McpServer[];
  hostMcpServers?: import('./mcp.js').McpServer[];
  classMcpServers?: import('./mcp.js').McpServer[];
  classReplaced?: string[];
  classAppResources?: string[];
  originalMcpServers?: import('./mcp.js').McpServer[];
  hostMcpSkipped?: string[];
  requiredHostTools?: string[];
  resume?: Session;
  /** Reads what the prompt only points to, for Fusion members that can't fetch it themselves. Never logged. */
  background?: () => Promise<string | undefined>;
  /** The prompt holds text that must stay out of logs. A provider error can quote any part of it, so its wording is dropped. */
  privatePrompt?: boolean;
  /** Asks the lead to leave delivery steps for after a review. An ordering request, not a permission limit. */
  holdDelivery?: string;
  /** The lead's second turn in a reviewed run. It starts on the route that finished the first one. */
  fusionPass?: 'finish';
  /** Replaces `prompt` on a route that can't resume the lead's conversation. */
  freshPrompt?: string;
  /** The host asked for a specific thinking level. Adaptive Thinking leaves such jobs alone. */
  effortOverride?: true;
  requestedVersion?: string;
};

export type Preflight = (
  | (CatalogFacts & {
    ok: true;
    model?: string;
    windows?: Window[];
    /** The full meter if windows were filtered to the route's model. */
    accountWindows?: Window[];
    binding?: import('./adapters/claude.js').ClaudeBinding;
    /** Thinking levels the provider's catalog lists for the route's model. */
    efforts?: string[];
    comparison?: Comparison;
  })
  | ({ ok: false; kind: Failure['outcome']; subscription?: boolean; windows?: Window[]; capacityUnknown?: boolean } & Omit<Failure, 'outcome'>)
) & { claudeAccountEmail?: string };

export type Window = {
  name: string;
  resetAt?: string;
  remainingPercent?: number;
  appliesTo?: { model: string; alternate?: string } | { family: string } | { pool: string };
};

export type TokenCounts = {
  inputTokens?: number;
  outputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
};

export type AttemptUsage = TokenCounts & {
  source: 'final' | 'partial' | 'none';
  promptBytes?: number;
  requestCount?: number;
  requestIds?: string[];
  generationCalls?: number;
  agy?: Record<string, number>;
  agyScope?: 'session';
};

export type Attempt = (Failure | { outcome: 'ok'; reason: string }) & {
  signal?: Signal;
  trialIssue?: TrialIssue;
  setting?: string;
  reportedVersion?: string;
  reportedModel?: string;
  conflict?: 'models' | 'tokens' | 'levels';
  modelRan?: string;
  effortRan?: string;
  /** The provider reported these values for the turn, rather than Switchboard inferring them. */
  modelConfirmed?: boolean;
  effortConfirmed?: boolean;
  providerSession?: string;
  apiKeySource?: string;
  sideEffects: 'none' | 'local' | 'uncertain';
  uncertainActions: string[];
  finalText?: string;
  claudeResult?: Record<string, unknown>;
  usage?: AttemptUsage;
  hostTools?: HostTools;
};

export interface Adapter {
  listModels(account: Account): Promise<Model[]>;
  preflight(account: Account, route: Route, job?: Job): Promise<Preflight>;
  run(account: Account, route: Route, job: Job, emit: (event: NormEvent) => void,
    observeSession?: (id: string) => void, binding?: import('./adapters/claude.js').ClaudeBinding): Promise<Attempt>;
}
