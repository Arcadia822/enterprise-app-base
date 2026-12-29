import { Database, MessageSquareText, ShieldCheck } from 'lucide-react';
import type { Locale } from '@local-bi/contracts';
import { CopyButton } from '@local-bi/ui-kit/arc/copy-button/copy-button.tsx';
import { Dialog, DialogContent } from '@local-bi/ui-kit/arc/dialog/dialog.tsx';
import styles from './AgentAccessDialog.module.css';

export function resolveAgentOrigin(explicitOrigin?: string): string {
  const candidate =
    explicitOrigin?.trim() ||
    (typeof window !== 'undefined' &&
    window.location?.origin &&
    window.location.origin !== 'null'
      ? window.location.origin
      : '');
  if (candidate) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      return 'https://app.example.com';
    }
  }
  return 'https://app.example.com';
}

export function buildAgentAccessPrompt(origin: string, locale: Locale): string {
  const normalized = resolveAgentOrigin(origin);
  const guideUrl = `${normalized}/agent-guide/mcp.md`;
  return locale === 'zh'
    ? `请阅读 ${guideUrl} ，按文档步骤帮我完成连接与授权，之后即可通过它帮我查询和分析数据。`
    : `Please read ${guideUrl} and follow the steps to connect and authorize access so you can help me query and analyze data.`;
}

export interface AgentAccessDialogValueItem {
  readonly title: string;
  readonly desc: string;
}

export interface AgentAccessDialogCopy {
  readonly title: string;
  readonly heroTitle: string;
  readonly heroLead: string;
  readonly values: readonly AgentAccessDialogValueItem[];
  readonly promptInstruction: string;
  readonly copyPrompt: string;
  readonly copied: string;
}

const AGENT_VALUE_ICONS = [MessageSquareText, Database, ShieldCheck] as const;

function buildDefaultCopy(locale: Locale, brandName: string): AgentAccessDialogCopy {
  if (locale === 'zh') {
    return {
      title: `通过 AI 助手接入 ${brandName}`,
      heroTitle: `让你的 AI 助手直接读懂 ${brandName} 的业务数据`,
      heroLead: '连接后无需手动导出表格，随时在对话中查数、看趋势、核对口径。',
      values: [
        {
          title: '像聊天一样随时查数',
          desc: '直接用日常语言提问，快速获取数据汇总、趋势对比与明细结果。',
        },
        {
          title: '指标口径与工作台一致',
          desc: '沿用系统统一的业务指标定义与统计规则，避免手工整理带来的口径偏差。',
        },
        {
          title: '遵循你本人的数据范围',
          desc: '仅查看你当前账号有权访问的业务数据，随时可在个人设置中取消连接。',
        },
      ],
      promptInstruction: '复制下面这句话发给你的 AI 助手，即可按指引完成连接',
      copyPrompt: '复制接入提示词',
      copied: '已复制',
    };
  }
  return {
    title: `Connect Your AI Assistant to ${brandName}`,
    heroTitle: `Let your AI assistant work directly with ${brandName} data`,
    heroLead: 'Skip manual exports. Ask questions, compare trends, and check definitions right from your assistant.',
    values: [
      {
        title: 'Ask in plain language',
        desc: 'Get instant summaries, period comparisons, and breakdowns just by asking.',
      },
      {
        title: 'Same trusted definitions',
        desc: 'Uses the exact same business metrics and calculation rules as the web workspace.',
      },
      {
        title: 'Matches your own access',
        desc: 'Only sees data your account is allowed to view, and you can disconnect anytime in Settings.',
      },
    ],
    promptInstruction: 'Copy and send this message to your AI assistant to get connected',
    copyPrompt: 'Copy prompt',
    copied: 'Copied',
  };
}

export interface AgentAccessDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly locale: Locale;
  readonly origin?: string;
  readonly brandName?: string;
  /** Kept for API compatibility; authorization scope details are omitted from business UI. */
  readonly supportsWriteScope?: boolean;
  readonly copy?: AgentAccessDialogCopy;
}

export function AgentAccessDialog({
  open,
  onOpenChange,
  locale,
  origin,
  brandName = 'Workspace',
  copy,
}: AgentAccessDialogProps) {
  const resolvedCopy = copy ?? buildDefaultCopy(locale, brandName);
  const promptText = buildAgentAccessPrompt(resolveAgentOrigin(origin), locale);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={resolvedCopy.title} className={styles.agentDialog}>
        <div className={styles.agentDialogBody}>
          <div className={styles.agentHero}>
            <h3 className={styles.agentHeroTitle}>{resolvedCopy.heroTitle}</h3>
            <p className={styles.agentHeroLead}>{resolvedCopy.heroLead}</p>
          </div>

          <ul className={styles.agentValueList} data-testid="agent-value-list">
            {resolvedCopy.values.map((item, idx) => {
              const Icon = AGENT_VALUE_ICONS[idx % AGENT_VALUE_ICONS.length]!;
              return (
                <li
                  key={item.title}
                  className={styles.agentValueItem}
                  data-testid="agent-value-item"
                >
                  <span className={styles.agentValueIcon} aria-hidden="true">
                    <Icon size={15} strokeWidth={1.75} />
                  </span>
                  <div className={styles.agentValueCopy}>
                    <p className={styles.agentValueTitle}>{item.title}</p>
                    <p className={styles.agentValueDesc}>{item.desc}</p>
                  </div>
                </li>
              );
            })}
          </ul>

          <div className={styles.agentConnectSection}>
            <p className={styles.agentReminder}>{resolvedCopy.promptInstruction}</p>
            <div className={styles.agentPromptBox} data-agent-prompt="">
              <div className={styles.agentPromptCopyWrap}>
                <CopyButton
                  iconOnly
                  variant="plain"
                  value={promptText}
                  label={resolvedCopy.copyPrompt}
                  copiedLabel={resolvedCopy.copied}
                  className={styles.agentPromptCopyBtn}
                  data-testid="agent-prompt-copy-btn"
                />
              </div>
              <p className={styles.agentPromptText}>{promptText}</p>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
