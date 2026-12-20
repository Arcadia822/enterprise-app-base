import type {
  ReportDataSnapshot,
  ReportRoutineRecord,
  ReportRunAnalysis,
} from '@local-bi/contracts';

export type ReportAiProviderKind = 'openai_compatible' | 'anthropic' | 'gemini';

export interface ResolvedReportAiProvider {
  readonly kind: ReportAiProviderKind;
  readonly providerLabel: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
}

export const REPORT_AI_ENV_VARS = [
  'REPORT_AI_API_KEY',
  'REPORT_AI_BASE_URL',
  'REPORT_AI_MODEL',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY',
] as const;

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

function readEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const val = env[key]?.trim();
  return val && val.length > 0 ? val : undefined;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function resolveModelForProvider(
  kind: ReportAiProviderKind,
  explicitModel: string | undefined,
  routineModel: string,
): string {
  if (explicitModel) {
    return explicitModel;
  }
  const normalizedRoutine = routineModel.trim();
  if (normalizedRoutine && normalizedRoutine !== 'auto' && normalizedRoutine !== 'default') {
    if (kind === 'anthropic' && normalizedRoutine.toLowerCase().includes('claude')) {
      return normalizedRoutine;
    }
    if (kind === 'gemini' && normalizedRoutine.toLowerCase().includes('gemini')) {
      return normalizedRoutine;
    }
    if (
      kind === 'openai_compatible' &&
      (normalizedRoutine.toLowerCase().includes('gpt') ||
        normalizedRoutine.toLowerCase().includes('o1') ||
        normalizedRoutine.toLowerCase().includes('o3'))
    ) {
      return normalizedRoutine;
    }
  }
  if (kind === 'anthropic') return 'claude-3-5-sonnet-latest';
  if (kind === 'gemini') return 'gemini-2.0-flash';
  return 'gpt-4o-mini';
}

export function resolveReportAiProviderConfig(
  env: Readonly<Record<string, string | undefined>>,
  routineModel: string,
): ResolvedReportAiProvider | null {
  const reportKey = readEnv(env, 'REPORT_AI_API_KEY');
  const explicitModel = readEnv(env, 'REPORT_AI_MODEL');
  const reportBaseUrl = readEnv(env, 'REPORT_AI_BASE_URL');

  if (reportKey) {
    const baseUrl = stripTrailingSlash(reportBaseUrl ?? DEFAULT_OPENAI_BASE_URL);
    const lowerUrl = baseUrl.toLowerCase();
    if (lowerUrl.includes('anthropic.com')) {
      return {
        kind: 'anthropic',
        providerLabel: 'anthropic',
        baseUrl,
        apiKey: reportKey,
        model: resolveModelForProvider('anthropic', explicitModel, routineModel),
      };
    }
    if (lowerUrl.includes('generativelanguage.googleapis.com')) {
      return {
        kind: 'gemini',
        providerLabel: 'gemini',
        baseUrl,
        apiKey: reportKey,
        model: resolveModelForProvider('gemini', explicitModel, routineModel),
      };
    }
    return {
      kind: 'openai_compatible',
      providerLabel: 'custom-openai',
      baseUrl,
      apiKey: reportKey,
      model: resolveModelForProvider('openai_compatible', explicitModel, routineModel),
    };
  }

  const openaiKey = readEnv(env, 'OPENAI_API_KEY');
  if (openaiKey) {
    return {
      kind: 'openai_compatible',
      providerLabel: 'openai',
      baseUrl: stripTrailingSlash(
        readEnv(env, 'OPENAI_BASE_URL') ?? reportBaseUrl ?? DEFAULT_OPENAI_BASE_URL,
      ),
      apiKey: openaiKey,
      model: resolveModelForProvider('openai_compatible', explicitModel, routineModel),
    };
  }

  const anthropicKey = readEnv(env, 'ANTHROPIC_API_KEY');
  if (anthropicKey) {
    return {
      kind: 'anthropic',
      providerLabel: 'anthropic',
      baseUrl: stripTrailingSlash(
        readEnv(env, 'ANTHROPIC_BASE_URL') ?? reportBaseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
      ),
      apiKey: anthropicKey,
      model: resolveModelForProvider('anthropic', explicitModel, routineModel),
    };
  }

  const geminiKey = readEnv(env, 'GEMINI_API_KEY');
  if (geminiKey) {
    return {
      kind: 'gemini',
      providerLabel: 'gemini',
      baseUrl: stripTrailingSlash(
        readEnv(env, 'GEMINI_BASE_URL') ?? reportBaseUrl ?? DEFAULT_GEMINI_BASE_URL,
      ),
      apiKey: geminiKey,
      model: resolveModelForProvider('gemini', explicitModel, routineModel),
    };
  }

  return null;
}

export function buildStructuredFallbackAnalysis(
  routine: ReportRoutineRecord,
  snapshot: ReportDataSnapshot,
  options?: { readonly aiEnabled?: boolean },
): ReportRunAnalysis {
  const aiEnabled = options?.aiEnabled !== false;
  const totalRows = Object.values(snapshot.rowCounts).reduce((sum, count) => sum + count, 0);
  const title = `${routine.name} · ${snapshot.capturedAt.slice(0, 10)}`;

  const highlights: string[] = [];
  for (const metric of snapshot.metrics.slice(0, 6)) {
    const detailSuffix = metric.detail ? `（${metric.detail}）` : '';
    highlights.push(`${metric.label.zh}: ${metric.formattedValue}${detailSuffix}`);
  }
  for (const section of snapshot.sections.slice(0, 2)) {
    if (section.rows.length > 0) {
      highlights.push(`${section.title.zh}: 共 ${section.rows.length} 条分组明细已归档`);
    }
  }
  if (highlights.length === 0) {
    highlights.push(`当前权限范围内查询数据源 ${snapshot.sourcesQueried.length} 个，命中记录 ${totalRows} 条。`);
  }

  const summaryParts = snapshot.metrics
    .slice(0, 3)
    .map((m) => `${m.label.zh} ${m.formattedValue}`);
  const summaryPrefix = aiEnabled ? '结构化快照诊断（未配置 LLM）' : '结构化数据快照';
  const summary =
    summaryParts.length > 0
      ? `${summaryPrefix}：${summaryParts.join(' · ')}`
      : `${summaryPrefix}：共采集 ${totalRows} 条授权记录`;

  const fallbackNotice = aiEnabled
    ? ({
        zh: '当前运行环境未配置大语言模型 API Key，本次报告由真实湖仓指标自动生成确定性结构化诊断（未调用 LLM）。配置 REPORT_AI_API_KEY（或 OPENAI_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY）后将启用 AI 深度分析。',
        en: 'No LLM API key is configured in this environment. This report is a deterministic structured diagnostic generated strictly from the verified lakehouse snapshot (no LLM was invoked). Configure REPORT_AI_API_KEY (or OPENAI_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY) to enable AI synthesis.',
        envVars: [
          'REPORT_AI_API_KEY',
          'REPORT_AI_BASE_URL',
          'REPORT_AI_MODEL',
          'OPENAI_API_KEY',
          'GEMINI_API_KEY',
          'ANTHROPIC_API_KEY',
        ],
      } as const)
    : undefined;

  const lines: string[] = [
    title,
    ...highlights.map((item) => `- ${item}`),
    `数据版本 ${snapshot.dataVersion} · 授权范围：${snapshot.scopeSummary.zh}。`,
    ...(fallbackNotice ? [`说明：${fallbackNotice.zh}`] : []),
  ];

  return {
    title,
    summary,
    markdown: lines.join('\n'),
    highlights,
    provider: null,
    model: null,
    aiMode: 'structured_fallback',
    ...(fallbackNotice ? { fallbackNotice } : {}),
  };
}

function buildLlmPrompts(
  routine: ReportRoutineRecord,
  snapshot: ReportDataSnapshot,
): { readonly system: string; readonly user: string } {
  const system = [
    'You are an analytical reporting assistant.',
    'Generate a concise, factual business report grounded strictly in the provided JSON data snapshot.',
    'Never fabricate numbers, departments, projects, or metrics that do not exist in the snapshot.',
    'Format the output with: first line as a short report title, followed by "- " bullet points for key findings and a brief concluding takeaway line.',
    'Match the language of the routine instruction (Chinese if Chinese, English if English).',
  ].join(' ');

  const user = [
    `Routine Name: ${routine.name}`,
    `Instruction: ${routine.instruction}`,
    `Data Version: ${snapshot.dataVersion}`,
    `Captured At: ${snapshot.capturedAt}`,
    `Snapshot JSON:`,
    JSON.stringify({
      scopeSummary: snapshot.scopeSummary,
      sourcesQueried: snapshot.sourcesQueried,
      rowCounts: snapshot.rowCounts,
      metrics: snapshot.metrics,
      sections: snapshot.sections.map((section) => ({
        key: section.key,
        title: section.title,
        columns: section.columns,
        rows: section.rows.slice(0, 15),
      })),
      notes: snapshot.notes ?? [],
    }),
  ].join('\n');

  return { system, user };
}

function parseLlmTextToAnalysis(
  rawText: string,
  routine: ReportRoutineRecord,
  provider: ResolvedReportAiProvider,
): ReportRunAnalysis {
  const cleaned = rawText.trim();
  const lines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const title = (lines[0] ?? routine.name).replace(/^#+\s*/, '').trim() || routine.name;
  const highlights = lines
    .slice(1)
    .filter((line) => /^[-*•]\s+/.test(line))
    .map((line) => line.replace(/^[-*•]\s+/, '').trim())
    .slice(0, 8);
  const summarySource = highlights[0] ?? lines[1] ?? title;
  const summary =
    summarySource.length > 140 ? `${summarySource.slice(0, 137)}...` : summarySource;

  return {
    title,
    summary,
    markdown: cleaned || title,
    highlights,
    provider: provider.providerLabel,
    model: provider.model,
    aiMode: 'llm',
  };
}

export function redactReportSecrets(
  text: string,
  secretValues: readonly (string | undefined)[] = [],
): string {
  let out = text;
  for (const raw of secretValues) {
    const secret = raw?.trim();
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out
    .replace(/([?&]key=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(x-(?:goog-)?api-key\s*[:=]\s*)[^\s,;'"<>]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  return out;
}

async function callLlmProvider(
  provider: ResolvedReportAiProvider,
  prompts: { readonly system: string; readonly user: string },
  fetchImpl: typeof fetch,
  timeoutMs = 30_000,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const redact = (msg: string) => redactReportSecrets(msg, [provider.apiKey]);

  try {
    if (provider.kind === 'anthropic') {
      const endpoint = provider.baseUrl.endsWith('/messages')
        ? provider.baseUrl
        : `${provider.baseUrl}/messages`;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': provider.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: provider.model,
          max_tokens: 1024,
          system: prompts.system,
          messages: [{ role: 'user', content: prompts.user }],
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const errText = redact(await response.text().catch(() => ''));
        throw new Error(
          `LLM provider (${provider.providerLabel}) HTTP ${response.status}: ${errText.slice(0, 200)}`,
        );
      }
      const payload = (await response.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const text = (payload.content ?? [])
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text!)
        .join('\n')
        .trim();
      if (!text) {
        throw new Error(`LLM provider (${provider.providerLabel}) returned empty content`);
      }
      return text;
    }

    if (provider.kind === 'gemini') {
      const endpoint = provider.baseUrl.includes(':generateContent')
        ? provider.baseUrl
        : `${provider.baseUrl}/models/${encodeURIComponent(provider.model)}:generateContent`;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': provider.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: prompts.system }],
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: prompts.user }],
            },
          ],
          generationConfig: {
            temperature: 0.2,
          },
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const errText = redact(await response.text().catch(() => ''));
        throw new Error(
          `LLM provider (${provider.providerLabel}) HTTP ${response.status}: ${errText.slice(0, 200)}`,
        );
      }
      const payload = (await response.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = (payload.candidates?.[0]?.content?.parts ?? [])
        .map((part) => (typeof part.text === 'string' ? part.text : ''))
        .join('\n')
        .trim();
      if (!text) {
        throw new Error(`LLM provider (${provider.providerLabel}) returned empty content`);
      }
      return text;
    }

    const endpoint = provider.baseUrl.endsWith('/chat/completions')
      ? provider.baseUrl
      : `${provider.baseUrl}/chat/completions`;
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({
        model: provider.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: prompts.system },
          { role: 'user', content: prompts.user },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const errText = redact(await response.text().catch(() => ''));
      throw new Error(
        `LLM provider (${provider.providerLabel}) HTTP ${response.status}: ${errText.slice(0, 200)}`,
      );
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    const text = payload.choices?.[0]?.message?.content?.trim() ?? '';
    if (!text) {
      throw new Error(`LLM provider (${provider.providerLabel}) returned empty content`);
    }
    return text;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(redact(rawMsg));
  } finally {
    clearTimeout(timer);
  }
}

export interface SynthesizeReportAnalysisInput {
  readonly routine: ReportRoutineRecord;
  readonly snapshot: ReportDataSnapshot;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly aiEnabled?: boolean;
}

function parseOptionalReportAiBooleanEnv(raw: string | undefined): boolean | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  return undefined;
}

export function resolveReportAiEnabledFlag(input: {
  readonly explicitAiEnabled?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly domainExtension?: {
    readonly aiEnabled?: boolean;
    readonly features?: { readonly ai?: boolean; readonly aiEnabled?: boolean };
  };
}): boolean {
  if (typeof input.explicitAiEnabled === 'boolean') {
    return input.explicitAiEnabled;
  }
  const env = input.env;
  if (env) {
    const platformFlag = parseOptionalReportAiBooleanEnv(env.PLATFORM_AI_ENABLED);
    if (platformFlag !== undefined) {
      return platformFlag;
    }
    const aiFlag = parseOptionalReportAiBooleanEnv(env.AI_ENABLED);
    if (aiFlag !== undefined) {
      return aiFlag;
    }
  }
  const ext = input.domainExtension;
  if (typeof ext?.features?.aiEnabled === 'boolean') {
    return ext.features.aiEnabled;
  }
  if (typeof ext?.features?.ai === 'boolean') {
    return ext.features.ai;
  }
  if (typeof ext?.aiEnabled === 'boolean') {
    return ext.aiEnabled;
  }
  return true;
}

export async function synthesizeReportAnalysis(
  input: SynthesizeReportAnalysisInput,
): Promise<ReportRunAnalysis> {
  const env = input.env ?? process.env;
  const aiEnabled = resolveReportAiEnabledFlag({
    explicitAiEnabled: input.aiEnabled,
    env,
  });
  if (!aiEnabled) {
    return buildStructuredFallbackAnalysis(input.routine, input.snapshot, { aiEnabled: false });
  }
  const provider = resolveReportAiProviderConfig(env, input.routine.model);
  if (!provider) {
    return buildStructuredFallbackAnalysis(input.routine, input.snapshot, { aiEnabled: true });
  }
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const prompts = buildLlmPrompts(input.routine, input.snapshot);
  const rawText = await callLlmProvider(provider, prompts, fetchImpl, input.timeoutMs);
  return parseLlmTextToAnalysis(rawText, input.routine, provider);
}
